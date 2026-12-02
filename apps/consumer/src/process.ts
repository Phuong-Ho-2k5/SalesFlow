import { MAX_FILE_BYTES, processSnapshot } from "@salesflow/core";
import { parseImportMessage } from "./message.ts";
import { claimJob, commitJob, readJob, releaseForRetry } from "./state.ts";
import { writeArtifacts } from "./artifacts.ts";
import { faultApplies } from "./faults.ts";
import type { ClaimedJob, ConsumerEnv } from "./types.ts";

class SourceIntegrityError extends Error {}
async function readSource(env: ConsumerEnv, job: ClaimedJob): Promise<Uint8Array<ArrayBuffer>> {
  const object = await env.FILES.get(job.source_key);
  if (!object || object.size !== job.size_bytes || object.size > MAX_FILE_BYTES) throw new SourceIntegrityError();
  const reader = object.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > job.size_bytes || size > MAX_FILE_BYTES) {
        await reader.cancel();
        throw new SourceIntegrityError();
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (size !== job.size_bytes) throw new SourceIntegrityError();
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
  if (sha !== job.source_sha256) throw new SourceIntegrityError();
  return bytes;
}

/** A failed request may have committed; consult durable state before deciding delivery disposition. */
async function afterFailure(env: ConsumerEnv, job: ClaimedJob, errorCode: string): Promise<"ack" | "retry"> {
  try {
    const row = await readJob(env.DB, job.id), now = Date.now();
    if (!row || row.generation !== job.generation || ["DONE", "REJECTED", "DEAD_LETTER", "UPLOAD_FAILED"].includes(row.status)) return "ack";
    if (row.status === "PROCESSING" && row.lease_token !== job.lease_token && row.lease_until_ms !== null && row.lease_until_ms > now) return "ack";
    await releaseForRetry(env.DB, job, errorCode, now);
  } catch { /* Retry is still required if durable state is temporarily unavailable. */ }
  return "retry";
}
export async function processImport(env: ConsumerEnv, body: unknown, queueMessageId: string): Promise<"ack" | "retry"> {
  const message = parseImportMessage(body);
  if (!message) {
    console.warn(JSON.stringify({ event: "INVALID_QUEUE_MESSAGE", environment: env.ENV_NAME }));
    return "retry";
  }
  let job: ClaimedJob | undefined;
  try {
    const claim = await claimJob(env.DB, message, queueMessageId, Date.now());
    if (claim.kind === "skip") return "ack";
    if (claim.kind === "retry") return "retry";
    job = claim.job;
    if (await faultApplies(env, job, "before_process", Date.now())) throw new Error("INJECTED_FAILURE");
    const bytes = await readSource(env, job);
    const outcome = processSnapshot(bytes, { source_id: job.source_id, report_date: job.report_date, currency: job.currency, business_timezone: job.business_timezone });
    const output = await writeArtifacts(env.FILES, job, outcome);
    if (await faultApplies(env, job, "after_output_before_commit", Date.now())) return "retry";
    if (!await commitJob(env.DB, job, output, Date.now())) return afterFailure(env, job, "LEASE_LOST");
    console.info(JSON.stringify({ event: "SNAPSHOT_COMMITTED", job_id: job.id, generation: job.generation, attempt: job.attempt_count, status: output.status }));
    if (await faultApplies(env, job, "after_commit_before_ack", Date.now())) return "retry";
    return "ack";
  } catch (cause) {
    const code = cause instanceof SourceIntegrityError ? "SOURCE_INTEGRITY_ERROR" : "PIPELINE_SERVICE_FAILURE";
    console.warn(JSON.stringify({ event: code, job_id: message.job_id, generation: message.generation }));
    return job ? afterFailure(env, job, code) : "retry";
  }
}
