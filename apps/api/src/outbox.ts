import type { ImportMessageV1 } from "@salesflow/core";
import type { Env } from "./http.ts";
import type { JobRow } from "./jobs.ts";

/** Sending twice is allowed; the future Consumer must deduplicate by job/generation. */
export async function publishPending(env: Env, job: JobRow): Promise<void> {
  if (!["QUEUED", "RETRY_PENDING"].includes(job.status)) return;
  const pending = await env.DB.prepare(`SELECT state FROM outbox WHERE job_id=? AND generation=?`).bind(job.id, job.generation).first<{ state: string }>();
  if (pending?.state !== "PENDING") return;
  try {
    await env.DB.prepare(`UPDATE outbox SET publish_attempts=publish_attempts+1 WHERE job_id=? AND generation=? AND state='PENDING'`).bind(job.id, job.generation).run();
    const message: ImportMessageV1 = { schema_version: 1, job_id: job.id, generation: job.generation };
    await env.IMPORT_QUEUE.send(message);
    await env.DB.prepare(`UPDATE outbox SET state='SENT',last_published_at_ms=?,last_error=NULL WHERE job_id=? AND generation=? AND state='PENDING'`).bind(Date.now(), job.id, job.generation).run();
  } catch {
    // Never retain SDK error text, headers or credentials in the audit field.
    try { await env.DB.prepare(`UPDATE outbox SET last_error='PUBLISH_UNCONFIRMED' WHERE job_id=? AND generation=? AND state='PENDING'`).bind(job.id, job.generation).run(); }
    catch { /* Acceptance was already durable; a later retry/reconciler can publish. */ }
  }
}
