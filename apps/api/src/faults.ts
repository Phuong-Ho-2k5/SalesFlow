import { ApiError, json, readBytes } from "./http.ts";
import type { Env } from "./http.ts";
import { getJob } from "./jobs.ts";

function staging(env: Env) {
  if (env.ENV_NAME !== "staging") throw new ApiError(403, "FORBIDDEN", "Fault injection is available only on staging.");
}
export async function setFault(request: Request, env: Env, jobId: string, requestId: string): Promise<Response> {
  staging(env);
  const job = await getJob(env.DB, jobId), now = Date.now();
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new ApiError(422, "VALIDATION_ERROR", "Use application/json.");
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readBytes(request, 4096))); }
  catch (cause) { if (cause instanceof ApiError) throw cause; throw new ApiError(400, "BAD_REQUEST", "Body must be UTF-8 JSON."); }
  const rule = value as Record<string, unknown> | null;
  const keys = ["generation", "run_id", "stage", "mode", "expires_in_seconds", "fail_until_attempt"];
  if (!rule || Array.isArray(rule) || typeof rule !== "object" || Object.keys(rule).some(k => !keys.includes(k))
    || !Number.isSafeInteger(rule.generation) || Number(rule.generation) < 0
    || typeof rule.run_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(rule.run_id)
    || typeof rule.stage !== "string" || !["before_process", "after_output_before_commit", "after_commit_before_ack"].includes(rule.stage)
    || typeof rule.mode !== "string" || !["fail_first_n", "always_fail"].includes(rule.mode)
    || !Number.isInteger(rule.expires_in_seconds) || Number(rule.expires_in_seconds) < 1 || Number(rule.expires_in_seconds) > 600
    || ((rule.mode === "fail_first_n" || rule.fail_until_attempt !== undefined)
      && (!Number.isInteger(rule.fail_until_attempt) || Number(rule.fail_until_attempt) < 1 || Number(rule.fail_until_attempt) > 100))) {
    throw new ApiError(422, "VALIDATION_ERROR", "Invalid fault rule or TTL.");
  }
  if (job.generation !== rule.generation) throw new ApiError(409, "STALE_GENERATION", "Read the current job generation.");
  const result = await env.DB.prepare(`INSERT INTO fault_rules(job_id,generation,run_id,stage,mode,fail_until_attempt,created_at_ms,expires_at_ms)
    SELECT id,generation,?,?,?,?,?,? FROM jobs WHERE id=? AND generation=?
    ON CONFLICT(job_id,generation) DO UPDATE SET run_id=excluded.run_id,stage=excluded.stage,mode=excluded.mode,
      fail_until_attempt=excluded.fail_until_attempt,created_at_ms=excluded.created_at_ms,expires_at_ms=excluded.expires_at_ms`)
    .bind(rule.run_id, rule.stage, rule.mode, rule.fail_until_attempt ?? null, now, now + Number(rule.expires_in_seconds) * 1000, jobId, job.generation).run();
  if (result.meta.changes !== 1) throw new ApiError(409, "STALE_GENERATION", "The job generation changed.");
  return json(rule, 200, requestId);
}
export async function deleteFault(request: Request, env: Env, jobId: string, requestId: string): Promise<Response> {
  staging(env);
  const raw = new URL(request.url).searchParams.get("generation");
  if (!raw || !/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new ApiError(400, "BAD_REQUEST", "Use a valid generation query.");
  const job = await getJob(env.DB, jobId);
  if (job.generation !== Number(raw)) throw new ApiError(409, "STALE_GENERATION", "Read the current generation.");
  await env.DB.prepare(`DELETE FROM fault_rules WHERE job_id=? AND generation=? AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND generation=?)`)
    .bind(jobId, job.generation, jobId, job.generation).run();
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store", "X-Request-ID": requestId } });
}
