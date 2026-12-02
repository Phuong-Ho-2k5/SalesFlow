import type { ImportMessageV1 } from "@salesflow/core";
import type { ClaimedJob, ConsumerJob, TerminalOutput } from "./types.ts";

export type ClaimResult = { kind: "claimed"; job: ClaimedJob }
  | { kind: "skip"; reason: "missing" | "stale" | "terminal" | "busy" | "not_accepted" }
  | { kind: "retry"; reason: "expired_lease" };
const OWNER = "id=? AND generation=? AND status='PROCESSING' AND lease_token=? AND lease_until_ms>?";
const ownerValues = (job: ClaimedJob, nowMs: number) => [job.id, job.generation, job.lease_token, nowMs];

export async function readJob(db: D1Database, id: string): Promise<ConsumerJob | null> {
  return db.prepare("SELECT * FROM jobs WHERE id=?").bind(id).first<ConsumerJob>();
}
export async function claimJob(db: D1Database, message: ImportMessageV1, queueMessageId: string, nowMs: number): Promise<ClaimResult> {
  const token = crypto.randomUUID();
  const result = await db.batch<ConsumerJob>([
    db.prepare(`UPDATE jobs SET status='PROCESSING',lease_token=?,lease_until_ms=?,attempt_count=attempt_count+1,
      started_at_ms=COALESCE(started_at_ms,?),updated_at_ms=?,last_error_code=NULL,last_error_message=NULL
      WHERE id=? AND generation=? AND status IN ('QUEUED','RETRY_PENDING') AND source_uploaded_at_ms IS NOT NULL AND accepted_at_ms IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM dead_letters d WHERE d.job_id=jobs.id AND d.generation=jobs.generation)`)
      .bind(token, nowMs + 120000, nowMs, nowMs, message.job_id, message.generation),
    db.prepare(`INSERT INTO job_attempts (id,job_id,generation,attempt_no,queue_message_id,lease_token,started_at_ms,outcome)
      SELECT ?,id,generation,attempt_count,?,?,?,'ACTIVE' FROM jobs WHERE id=? AND generation=? AND lease_token=? AND status='PROCESSING'`)
      .bind(crypto.randomUUID(), queueMessageId, token, nowMs, message.job_id, message.generation, token),
    db.prepare("SELECT * FROM jobs WHERE id=?").bind(message.job_id),
  ]);
  // Return the claimed row in the confirmed transaction; a second read can fail after ownership was acquired.
  const row = result[2].results[0] ?? null;
  if (result[0].meta.changes === 1 && row?.lease_token === token) return { kind: "claimed", job: row as ClaimedJob };
  if (!row) return { kind: "skip", reason: "missing" };
  if (row.generation !== message.generation) return { kind: "skip", reason: "stale" };
  if (["DONE", "REJECTED", "UPLOAD_FAILED", "DEAD_LETTER"].includes(row.status)) return { kind: "skip", reason: "terminal" };
  if (row.status === "PROCESSING") return row.lease_until_ms !== null && row.lease_until_ms > nowMs
    ? { kind: "skip", reason: "busy" } : { kind: "retry", reason: "expired_lease" };
  return { kind: "skip", reason: "not_accepted" };
}

function finishAttempt(db: D1Database, job: ClaimedJob, outcome: string, errorCode: string | null, nowMs: number) {
  return db.prepare(`UPDATE job_attempts SET outcome=?,finished_at_ms=?,error_code=?
    WHERE job_id=? AND generation=? AND lease_token=? AND outcome='ACTIVE' AND EXISTS (SELECT 1 FROM jobs WHERE ${OWNER})`)
    .bind(outcome, nowMs, errorCode, job.id, job.generation, job.lease_token, ...ownerValues(job, nowMs));
}
const AUDIT = "EXISTS (SELECT 1 FROM job_attempts WHERE job_id=jobs.id AND generation=jobs.generation AND lease_token=? AND outcome=? AND finished_at_ms=?)";

export async function commitJob(db: D1Database, job: ClaimedJob, output: TerminalOutput, nowMs: number): Promise<boolean> {
  const done = output.status === "DONE", outcome = done ? "COMMITTED" : "REJECTED";
  const errorCode = done ? null : output.errorCode;
  const updated = await db.batch([
    finishAttempt(db, job, outcome, errorCode, nowMs),
    db.prepare(`UPDATE jobs SET status=?,result_json=?,total_revenue_pence=?,row_count=?,total_quantity=?,
      report_json_key=?,report_csv_key=?,errors_csv_key=?,finished_at_ms=?,updated_at_ms=?,last_error_code=?,last_error_message=NULL,
      lease_token=NULL,lease_until_ms=NULL WHERE ${OWNER} AND ${AUDIT}`)
      .bind(output.status, done ? JSON.stringify(output.result) : null, done ? output.result.total_revenue_pence : null,
        done ? output.result.row_count : null, done ? output.result.total_quantity : null,
        done ? output.reportJsonKey : null, done ? output.reportCsvKey : null, done ? null : output.errorsCsvKey,
        nowMs, nowMs, errorCode, ...ownerValues(job, nowMs), job.lease_token, outcome, nowMs),
  ]);
  return updated[1].meta.changes === 1;
}
export async function releaseForRetry(db: D1Database, job: ClaimedJob, errorCode: string, nowMs: number): Promise<boolean> {
  const updated = await db.batch([
    finishAttempt(db, job, "RETRY", errorCode, nowMs),
    db.prepare(`UPDATE jobs SET status='RETRY_PENDING',lease_token=NULL,lease_until_ms=NULL,updated_at_ms=?,last_error_code=?,last_error_message=NULL
      WHERE ${OWNER} AND ${AUDIT}`)
      .bind(nowMs, errorCode, ...ownerValues(job, nowMs), job.lease_token, "RETRY", nowMs),
  ]);
  return updated[1].meta.changes === 1;
}
