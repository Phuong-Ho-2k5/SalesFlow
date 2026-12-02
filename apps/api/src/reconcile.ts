import type { Env } from "./http.ts";
import { acceptSource, getJob } from "./jobs.ts";
import type { JobRow } from "./jobs.ts";
import { publishPending } from "./outbox.ts";
import { sourceIntegrity } from "./source-integrity.ts";
import { finalizeDeadLetter } from "../../consumer/src/dlq.ts";

const HAS_DLQ = "EXISTS(SELECT 1 FROM dead_letters d WHERE d.job_id=jobs.id AND d.generation=jobs.generation)";
async function recoverLease(env: Env, job: JobRow, now: number): Promise<boolean> {
  if (job.auto_recovery_count >= 2) {
    await env.DB.prepare(`UPDATE jobs SET last_error_code='RECOVERY_EXHAUSTED',last_error_message=NULL
      WHERE id=? AND generation=? AND status='PROCESSING' AND lease_token=? AND lease_until_ms<=? AND auto_recovery_count=2`)
      .bind(job.id, job.generation, job.lease_token, now).run();
    return false;
  }
  const owner = `id=? AND generation=? AND status='PROCESSING' AND lease_token=? AND lease_until_ms<=?
    AND auto_recovery_count=? AND NOT ${HAS_DLQ}`;
  const values = [job.id, job.generation, job.lease_token, now, job.auto_recovery_count];
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE job_attempts SET outcome='ABANDONED',finished_at_ms=?,error_code='LEASE_EXPIRED'
      WHERE job_id=? AND generation=? AND lease_token=? AND outcome='ACTIVE' AND EXISTS(SELECT 1 FROM jobs WHERE ${owner})`)
      .bind(now, job.id, job.generation, job.lease_token, ...values),
    env.DB.prepare(`UPDATE jobs SET status='RETRY_PENDING',lease_token=NULL,lease_until_ms=NULL,
      auto_recovery_count=auto_recovery_count+1,updated_at_ms=?,last_error_code='LEASE_EXPIRED',last_error_message=NULL
      WHERE ${owner} AND EXISTS(SELECT 1 FROM job_attempts a WHERE a.job_id=jobs.id AND a.generation=jobs.generation
        AND a.lease_token=? AND a.outcome='ABANDONED' AND a.finished_at_ms=?)`)
      .bind(now, ...values, job.lease_token, now),
    env.DB.prepare(`INSERT INTO outbox(job_id,generation,created_at_ms,dispatch_epoch)
      SELECT id,generation,?,auto_recovery_count FROM jobs WHERE id=? AND generation=? AND status='RETRY_PENDING'
        AND updated_at_ms=? AND auto_recovery_count=? AND EXISTS(SELECT 1 FROM job_attempts a WHERE a.job_id=jobs.id
        AND a.generation=jobs.generation AND a.lease_token=? AND a.outcome='ABANDONED' AND a.finished_at_ms=?)
      ON CONFLICT(job_id,generation) DO UPDATE SET state='PENDING',dispatch_epoch=excluded.dispatch_epoch,
        auto_publish_attempts=0,next_publish_at_ms=0,publish_token=NULL,publish_lease_until_ms=NULL,last_error=NULL
      WHERE outbox.dispatch_epoch<excluded.dispatch_epoch`)
      .bind(now, job.id, job.generation, now, job.auto_recovery_count + 1, job.lease_token, now),
  ]);
  return results[1].meta.changes === 1;
}

export async function reconcile(env: Env, options: { nowMs: number }): Promise<{ scanned: number; republished: number; recovered: number; errors: string[] }> {
  const now = options.nowMs, summary = { scanned: 0, republished: 0, recovered: 0, errors: [] as string[] };
  const candidates = await env.DB.prepare(`SELECT j.* FROM jobs j LEFT JOIN outbox o ON o.job_id=j.id AND o.generation=j.generation
    WHERE j.reconcile_after_ms<=? AND (
      (j.status='UPLOADING' AND j.updated_at_ms<?)
      OR (j.status='PROCESSING' AND j.lease_until_ms<=?)
      OR (j.status IN ('QUEUED','RETRY_PENDING') AND (
        EXISTS(SELECT 1 FROM dead_letters d WHERE d.job_id=j.id AND d.generation=j.generation)
        OR (o.state='PENDING' AND o.auto_publish_attempts<3 AND o.next_publish_at_ms<=? AND (o.publish_token IS NULL OR o.publish_lease_until_ms<=?))
        OR j.updated_at_ms<?)))
    ORDER BY j.reconcile_after_ms,j.id LIMIT 10`).bind(now, now - 120000, now, now, now, now - 900000).all<JobRow>();
  for (const candidate of candidates.results) {
    // A scan claim prevents overlapping invocations repeatedly inspecting the same rows.
    summary.scanned++;
    try {
      const claim = await env.DB.prepare(`UPDATE jobs SET reconcile_after_ms=? WHERE id=? AND generation=? AND status=? AND reconcile_after_ms=? AND reconcile_after_ms<=?`)
        .bind(now + 300000, candidate.id, candidate.generation, candidate.status, candidate.reconcile_after_ms, now).run();
      if (claim.meta.changes !== 1) continue;
      let job = await getJob(env.DB, candidate.id);
      if (job.generation !== candidate.generation) continue;
      if (job.status === "UPLOADING") {
        const integrity = await sourceIntegrity(env.FILES, job);
        if (integrity === "valid") await acceptSource(env.DB, job, now);
        else if (integrity === "invalid" || now - job.updated_at_ms > 900000) {
          await env.DB.prepare(`UPDATE jobs SET status='UPLOAD_FAILED',finished_at_ms=?,updated_at_ms=?,last_error_code=?,last_error_message=NULL
            WHERE id=? AND generation=? AND status='UPLOADING' AND source_key=? AND source_sha256=? AND updated_at_ms=?`)
            .bind(now, now, integrity === "invalid" ? "SOURCE_INTEGRITY_ERROR" : "UPLOAD_TIMEOUT", job.id, job.generation, job.source_key, job.source_sha256, job.updated_at_ms).run();
        }
      } else if (["QUEUED", "RETRY_PENDING", "PROCESSING"].includes(job.status)) {
        if (await finalizeDeadLetter(env.DB, job.id, job.generation, now)) continue;
        if (job.status === "PROCESSING" && job.lease_until_ms !== null && job.lease_until_ms <= now) {
          if (await recoverLease(env, job, now)) summary.recovered++;
          else summary.errors.push(`${job.id}:RECOVERY_EXHAUSTED_OR_STALE`);
        } else if (now - job.updated_at_ms > 900000) {
          console.warn(JSON.stringify({ event: "STALE_JOB", job_id: job.id, generation: job.generation }));
        }
      }
      job = await getJob(env.DB, candidate.id);
      if (job.generation !== candidate.generation) continue;
      const published = await publishPending(env, job, { trigger: "reconcile", nowMs: now });
      if (published.kind === "sent") summary.republished++;
      if (published.kind === "pending" || published.kind === "exhausted") summary.errors.push(`${job.id}:${published.kind === "exhausted" ? "AUTO_PUBLISH_EXHAUSTED" : "PUBLISH_UNCONFIRMED"}`);
    } catch {
      summary.errors.push(`${candidate.id}:RECONCILE_SERVICE_FAILURE`);
    }
  }
  return summary;
}
