import { MAX_FILE_BYTES } from "@salesflow/core";
import { ApiError, json, readBytes } from "./http.ts";
import type { Env } from "./http.ts";
import { acceptSource, detail, getJob } from "./jobs.ts";
import { publishPending } from "./outbox.ts";
import { generationFrom } from "./validation.ts";

async function sha256(bytes: Uint8Array<ArrayBuffer> | ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
}
export async function uploadSource(request: Request, env: Env, id: string, requestId: string): Promise<Response> {
  const generation = generationFrom(request);
  const row = await getJob(env.DB, id);
  if (row.generation !== generation) throw new ApiError(409, "STALE_GENERATION", "Read the current job generation before retrying.");
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "text/csv") throw new ApiError(422, "VALIDATION_ERROR", "Use text/csv source bytes.");
  const bytes = await readBytes(request, MAX_FILE_BYTES);
  if (bytes.byteLength !== row.size_bytes) throw new ApiError(422, "VALIDATION_ERROR", "Source size does not match the job metadata.");
  if (await sha256(bytes) !== row.source_sha256) throw new ApiError(422, "CHECKSUM_MISMATCH", "Source SHA-256 does not match the job metadata.");
  let accepted = false;
  if (row.status === "UPLOADING") {
    // A conditional write also protects against simultaneous PUTs and an orphan from a failed D1 batch.
    const written = await env.FILES.put(row.source_key, bytes, { onlyIf: { etagDoesNotMatch: "*" }, sha256: row.source_sha256,
      httpMetadata: { contentType: "text/csv; charset=utf-8" }, customMetadata: { job_id: id, generation: String(generation), sha256: row.source_sha256 } });
    if (!written) {
      const existing = await env.FILES.get(row.source_key);
      if (!existing || existing.size !== row.size_bytes || await sha256(await existing.arrayBuffer()) !== row.source_sha256) {
        throw new ApiError(409, "SNAPSHOT_CONFLICT", "An incompatible immutable source already exists.");
      }
    }
    accepted = await acceptSource(env.DB, row);
  } else if (row.source_uploaded_at_ms === null || row.status === "UPLOAD_FAILED") {
    throw new ApiError(409, "INVALID_JOB_STATE", "The job cannot accept a source in its current state.");
  }
  const canonical = await getJob(env.DB, id);
  if (canonical.generation !== generation) throw new ApiError(409, "STALE_GENERATION", "The job generation changed during upload.");
  if (canonical.source_uploaded_at_ms === null) throw new ApiError(409, "INVALID_JOB_STATE", "The job changed during upload.");
  const outbox = await env.DB.prepare(`SELECT state FROM outbox WHERE job_id=? AND generation=?`).bind(id, generation).first();
  if (!outbox) throw new Error("Source acceptance has no durable outbox.");
  await publishPending(env, canonical);
  return json(await detail(env.DB, await getJob(env.DB, id)), accepted ? 202 : 200, requestId);
}
