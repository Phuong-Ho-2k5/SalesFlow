import type { ImportMessageV1 } from "@salesflow/core";
import type { Env } from "./http.ts";
import type { JobRow } from "./jobs.ts";

export type PublishResult = { kind: "sent" | "pending" | "busy" | "skipped" | "exhausted" };

/** Delivery is repeatable; only this dispatch's confirmed publisher may mark it SENT. */
export async function publishPending(env: Env, job: JobRow, options: { trigger?: "direct" | "reconcile"; nowMs?: number } = {}): Promise<PublishResult> {
  const now = options.nowMs ?? Date.now(), automatic = options.trigger === "reconcile", token = crypto.randomUUID();
  let epoch: number | undefined;
  try {
    const box = await env.DB.prepare("SELECT * FROM outbox WHERE job_id=? AND generation=?").bind(job.id, job.generation)
      .first<{ state: string; dispatch_epoch: number; auto_publish_attempts: number; next_publish_at_ms: number }>();
    if (!box || box.state !== "PENDING") return { kind: "skipped" };
    epoch = box.dispatch_epoch;
    if (automatic && box.auto_publish_attempts >= 3) return { kind: "exhausted" };
    const claim = await env.DB.prepare(`UPDATE outbox SET publish_attempts=publish_attempts+1,
      auto_publish_attempts=auto_publish_attempts+?,publish_token=?,publish_lease_until_ms=?,next_publish_at_ms=?
      WHERE job_id=? AND generation=? AND state='PENDING' AND dispatch_epoch=?
      AND (publish_token IS NULL OR publish_lease_until_ms<=?)
      AND (?=0 OR (auto_publish_attempts<3 AND next_publish_at_ms<=?))
      AND EXISTS(SELECT 1 FROM jobs j WHERE j.id=outbox.job_id AND j.generation=outbox.generation
        AND j.status IN ('QUEUED','RETRY_PENDING') AND j.accepted_at_ms IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM dead_letters d WHERE d.job_id=outbox.job_id AND d.generation=outbox.generation)`)
      .bind(automatic ? 1 : 0, token, now + 30000, now + 300000, job.id, job.generation, epoch, now, automatic ? 1 : 0, now).run();
    if (claim.meta.changes !== 1) return { kind: "busy" };
    const message: ImportMessageV1 = { schema_version: 1, job_id: job.id, generation: job.generation };
    await env.IMPORT_QUEUE.send(message);
    const sent = await env.DB.prepare(`UPDATE outbox SET state='SENT',last_published_at_ms=?,last_error=NULL,publish_token=NULL,publish_lease_until_ms=NULL
      WHERE job_id=? AND generation=? AND state='PENDING' AND dispatch_epoch=? AND publish_token=? AND publish_lease_until_ms>?`)
      .bind(options.nowMs ?? Date.now(), job.id, job.generation, epoch, token, options.nowMs ?? Date.now()).run();
    return { kind: sent.meta.changes === 1 ? "sent" : "pending" };
  } catch {
    // A failed response can hide a successful send. Keep acceptance durable and retries safe.
    try {
      await env.DB.prepare(`UPDATE outbox SET last_error=CASE WHEN auto_publish_attempts>=3 THEN 'AUTO_PUBLISH_EXHAUSTED' ELSE 'PUBLISH_UNCONFIRMED' END,
        publish_token=NULL,publish_lease_until_ms=NULL
        WHERE job_id=? AND generation=? AND state='PENDING' AND dispatch_epoch=? AND publish_token=?`)
        .bind(job.id, job.generation, epoch ?? -1, token).run();
    } catch { /* Expired publisher lease permits a later bounded retry. */ }
    return { kind: "pending" };
  }
}
