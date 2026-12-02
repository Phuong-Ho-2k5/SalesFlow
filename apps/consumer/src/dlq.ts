import { parseImportMessage } from "./message.ts";
import type { ConsumerEnv } from "./types.ts";

/** Shared by the DLQ handler and reconciliation of an audit received during a live lease. */
export async function finalizeDeadLetter(db: D1Database, id: string, generation: number, nowMs: number): Promise<boolean> {
  const eligible = `id=? AND generation=? AND status IN ('QUEUED','RETRY_PENDING','PROCESSING')
    AND (lease_until_ms IS NULL OR lease_until_ms<=?)
    AND EXISTS(SELECT 1 FROM dead_letters d WHERE d.job_id=jobs.id AND d.generation=jobs.generation)`;
  const results = await db.batch([
    db.prepare(`UPDATE job_attempts SET outcome='ABANDONED',finished_at_ms=?,error_code='DLQ_RECEIVED'
      WHERE job_id=? AND generation=? AND outcome='ACTIVE' AND EXISTS(SELECT 1 FROM jobs WHERE ${eligible} AND lease_token=job_attempts.lease_token)`)
      .bind(nowMs, id, generation, id, generation, nowMs),
    db.prepare(`UPDATE jobs SET status='DEAD_LETTER',lease_token=NULL,lease_until_ms=NULL,updated_at_ms=?,finished_at_ms=?,last_error_code='DLQ_RECEIVED',last_error_message=NULL
      WHERE ${eligible}`).bind(nowMs, nowMs, id, generation, nowMs),
  ]);
  return results[1].meta.changes === 1;
}

export async function processDeadLetter(env: ConsumerEnv, body: unknown, queueMessageId: string, nowMs: number): Promise<"ack" | "retry"> {
  try {
    const message = parseImportMessage(body);
    const job = message ? await env.DB.prepare("SELECT id,generation FROM jobs WHERE id=?").bind(message.job_id).first<{ id: string; generation: number }>() : null;
    if (!message || !job || message.generation > job.generation) {
      await env.DB.prepare(`INSERT INTO queue_anomalies(queue_name,queue_message_id,received_at_ms,reason) VALUES(?,?,?,?)
        ON CONFLICT(queue_name,queue_message_id) DO NOTHING`)
        .bind(env.DLQ_QUEUE_NAME, queueMessageId, nowMs, message && !job ? "UNKNOWN_JOB" : "INVALID_ENVELOPE").run();
    } else {
      await env.DB.prepare(`INSERT INTO dead_letters(job_id,generation,queue_message_id,received_at_ms,payload_json) VALUES(?,?,?,?,?)
        ON CONFLICT(job_id,generation) DO NOTHING`).bind(message.job_id, message.generation, queueMessageId, nowMs, JSON.stringify(message)).run();
      await finalizeDeadLetter(env.DB, message.job_id, message.generation, nowMs);
    }
    return "ack";
  } catch {
    console.warn(JSON.stringify({ event: "DLQ_AUDIT_FAILURE", queue_message_id: queueMessageId, environment: env.ENV_NAME }));
    return "retry";
  }
}
