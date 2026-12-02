import { MAX_FILE_BYTES } from "@salesflow/core";
import { ApiError, json, readBytes } from "./http.ts";
import type { Env } from "./http.ts";
import { getJob, detail } from "./jobs.ts";
import type { JobRow } from "./jobs.ts";
import { generationFrom } from "./validation.ts";
import { sourceIntegrity } from "./source-integrity.ts";
import { publishPending } from "./outbox.ts";

async function current(request: Request, env: Env, id: string): Promise<JobRow> {
  const generation = generationFrom(request), job = await getJob(env.DB, id);
  if (job.generation !== generation) throw new ApiError(409, "STALE_GENERATION", "Read the current job generation before retrying.");
  if (generation === Number.MAX_SAFE_INTEGER) throw new ApiError(409, "INVALID_JOB_STATE", "Generation limit reached.");
  return job;
}
const RESET = `lease_token=NULL,lease_until_ms=NULL,attempt_count=0,auto_recovery_count=0,reconcile_after_ms=0,
  started_at_ms=NULL,finished_at_ms=NULL,last_error_code=NULL,last_error_message=NULL,result_json=NULL,
  total_revenue_pence=NULL,row_count=NULL,total_quantity=NULL,report_json_key=NULL,report_csv_key=NULL,errors_csv_key=NULL`;

export async function replayJob(request: Request, env: Env, jobId: string, requestId: string): Promise<Response> {
  const job = await current(request, env, jobId), now = Date.now();
  if (job.status !== "DEAD_LETTER") throw new ApiError(409, "INVALID_JOB_STATE", "Only audited dead letter jobs can be replayed.");
  const audit = await env.DB.prepare("SELECT job_id FROM dead_letters WHERE job_id=? AND generation=?").bind(jobId, job.generation).first();
  const fault = await env.DB.prepare("SELECT job_id FROM fault_rules WHERE job_id=? AND generation=? AND expires_at_ms>?").bind(jobId, job.generation, now).first();
  if (!audit || fault) throw new ApiError(409, "INVALID_JOB_STATE", "A DLQ audit and cleared fault rule are required for replay.");
  if (await sourceIntegrity(env.FILES, job) !== "valid") throw new ApiError(503, "SERVICE_UNAVAILABLE", "The immutable replay source is unavailable or invalid.");
  const result = await env.DB.batch([
    env.DB.prepare(`UPDATE jobs SET generation=generation+1,status='QUEUED',updated_at_ms=?,accepted_at_ms=?,${RESET}
      WHERE id=? AND generation=? AND status='DEAD_LETTER'
      AND EXISTS(SELECT 1 FROM dead_letters d WHERE d.job_id=jobs.id AND d.generation=jobs.generation)
      AND NOT EXISTS(SELECT 1 FROM fault_rules f WHERE f.job_id=jobs.id AND f.generation=jobs.generation AND f.expires_at_ms>?)`)
      .bind(now, now, jobId, job.generation, now),
    env.DB.prepare(`INSERT INTO outbox(job_id,generation,created_at_ms)
      SELECT id,generation,? FROM jobs WHERE id=? AND generation=? AND status='QUEUED' AND accepted_at_ms=?
      ON CONFLICT(job_id,generation) DO NOTHING`).bind(now, jobId, job.generation + 1, now),
    env.DB.prepare(`UPDATE dead_letters SET replayed_at_ms=? WHERE job_id=? AND generation=? AND replayed_at_ms IS NULL
      AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND generation=? AND status='QUEUED' AND accepted_at_ms=?)`)
      .bind(now, jobId, job.generation, jobId, job.generation + 1, now),
  ]);
  if (result[0].meta.changes !== 1) throw new ApiError(409, "STALE_GENERATION", "The job changed before replay. Read its current state.");
  await publishPending(env, await getJob(env.DB, jobId));
  return json(await detail(env.DB, await getJob(env.DB, jobId)), 202, requestId);
}

export async function reviseJob(request: Request, env: Env, jobId: string, requestId: string): Promise<Response> {
  const job = await current(request, env, jobId);
  if (!["REJECTED", "UPLOAD_FAILED"].includes(job.status)) throw new ApiError(409, "INVALID_JOB_STATE", "Only rejected or failed uploads can be revised.");
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new ApiError(422, "VALIDATION_ERROR", "Use application/json.");
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readBytes(request, 4096))); }
  catch (cause) { if (cause instanceof ApiError) throw cause; throw new ApiError(400, "BAD_REQUEST", "Body must be UTF-8 JSON."); }
  const input = value as Record<string, unknown> | null;
  if (!input || Array.isArray(input) || typeof input !== "object" || Object.keys(input).length !== 3
    || !["filename", "size_bytes", "sha256"].every(k => Object.hasOwn(input, k))
    || typeof input.filename !== "string" || !input.filename.trim() || Array.from(input.filename).length > 120 || /[\u0000\uD800-\uDFFF]/u.test(input.filename)
    || !Number.isSafeInteger(input.size_bytes) || Number(input.size_bytes) < 1 || Number(input.size_bytes) > MAX_FILE_BYTES
    || typeof input.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.sha256)) throw new ApiError(422, "VALIDATION_ERROR", "Invalid revision source metadata.");
  const now = Date.now();
  const result = await env.DB.prepare(`UPDATE jobs SET generation=generation+1,status='UPLOADING',filename=?,size_bytes=?,source_sha256=?,source_key=?,updated_at_ms=?,
    source_uploaded_at_ms=NULL,accepted_at_ms=NULL,${RESET} WHERE id=? AND generation=? AND status IN ('REJECTED','UPLOAD_FAILED')`)
    .bind(input.filename, input.size_bytes, input.sha256, `incoming/${jobId}/g${job.generation + 1}/source.csv`, now, jobId, job.generation).run();
  if (result.meta.changes !== 1) throw new ApiError(409, "STALE_GENERATION", "The job changed before revision. Read its current state.");
  return json(await detail(env.DB, await getJob(env.DB, jobId)), 200, requestId);
}
