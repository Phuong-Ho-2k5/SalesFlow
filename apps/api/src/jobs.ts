import { JOB_STATUSES } from "@salesflow/core";
import type { CreateJobInput, JobStatus } from "@salesflow/core";
import { ApiError, json } from "./http.ts";
import type { Env } from "./http.ts";
import { METADATA_KEYS, NAMESPACE_PATTERN, SOURCE_PATTERN, UUID_PATTERN, parseCreateJob, validDate } from "./validation.ts";

export interface JobRow extends Omit<CreateJobInput, "sha256"> {
  id: string; generation: number; status: JobStatus; source_key: string; source_sha256: string;
  pipeline_version: string; csv_schema_version: number; filter_version: string;
  created_at_ms: number; updated_at_ms: number; source_uploaded_at_ms: number | null;
  accepted_at_ms: number | null; started_at_ms: number | null; finished_at_ms: number | null;
  attempt_count: number; result_json: string | null; last_error_code: string | null;
  last_error_message: string | null; publish_pending: number;
  report_json_key: string | null; report_csv_key: string | null; errors_csv_key: string | null;
  lease_token: string | null; lease_until_ms: number | null;
  auto_recovery_count: number; reconcile_after_ms: number;
}
const SELECT_JOB = `SELECT j.*, COALESCE((SELECT o.state='PENDING' FROM outbox o WHERE o.job_id=j.id AND o.generation=j.generation),0) AS publish_pending FROM jobs j`;
const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();

export function projectJob(row: JobRow) {
  return {
    id: row.id, generation: row.generation, status: row.status,
    dataset_namespace: row.dataset_namespace, dataset_id: row.dataset_id, cohort_id: row.cohort_id,
    manifest_hash: row.manifest_hash, source_id: row.source_id, source_label: row.source_label,
    report_date: row.report_date, currency: row.currency, business_timezone: row.business_timezone,
    filename: row.filename, size_bytes: row.size_bytes, sha256: row.source_sha256,
    pipeline_version: row.pipeline_version, csv_schema_version: row.csv_schema_version, filter_version: row.filter_version,
    created_at: iso(row.created_at_ms), updated_at: iso(row.updated_at_ms), source_uploaded_at: iso(row.source_uploaded_at_ms),
    accepted_at: iso(row.accepted_at_ms), started_at: iso(row.started_at_ms), finished_at: iso(row.finished_at_ms),
    attempt_count: row.attempt_count, publish_pending: Boolean(row.publish_pending),
    result: row.result_json === null ? null : JSON.parse(row.result_json), last_error_code: row.last_error_code,
  };
}

export async function getJob(db: D1Database, id: string): Promise<JobRow> {
  if (!UUID_PATTERN.test(id)) throw new ApiError(400, "BAD_REQUEST", "Invalid job ID.");
  const job = await db.prepare(`${SELECT_JOB} WHERE j.id=?`).bind(id).first<JobRow>();
  if (!job) throw new ApiError(404, "NOT_FOUND", "Job not found.");
  return job;
}

export async function detail(db: D1Database, row: JobRow) {
  const attempts = await db.prepare(`SELECT generation,attempt_no,outcome,started_at_ms,finished_at_ms,error_code FROM job_attempts WHERE job_id=? ORDER BY generation,attempt_no`).bind(row.id).all<{
    generation: number; attempt_no: number; outcome: string; started_at_ms: number; finished_at_ms: number | null; error_code: string | null;
  }>();
  const deadLetters = await db.prepare("SELECT generation,received_at_ms,replayed_at_ms FROM dead_letters WHERE job_id=? ORDER BY generation").bind(row.id)
    .all<{ generation: number; received_at_ms: number; replayed_at_ms: number | null }>();
  return { ...projectJob(row), attempts: attempts.results.map(a => ({ generation: a.generation, attempt_no: a.attempt_no, outcome: a.outcome, started_at: iso(a.started_at_ms), finished_at: iso(a.finished_at_ms), error_code: a.error_code })),
    dead_letters: deadLetters.results.map(d => ({ generation: d.generation, received_at: iso(d.received_at_ms), replayed_at: iso(d.replayed_at_ms) })) };
}

export async function createJob(request: Request, env: Env, requestId: string): Promise<Response> {
  const input = await parseCreateJob(request);
  const id = crypto.randomUUID(), now = Date.now();
  const inserted = await env.DB.prepare(`INSERT INTO jobs
    (id,dataset_namespace,dataset_id,cohort_id,manifest_hash,source_id,source_label,report_date,currency,business_timezone,filename,source_key,source_sha256,size_bytes,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dataset_namespace,source_id,report_date) DO NOTHING`)
    .bind(id, input.dataset_namespace, input.dataset_id, input.cohort_id, input.manifest_hash, input.source_id, input.source_label, input.report_date, input.currency, input.business_timezone, input.filename, `incoming/${id}/g0/source.csv`, input.sha256, input.size_bytes, now, now).run();
  const row = await env.DB.prepare(`${SELECT_JOB} WHERE j.dataset_namespace=? AND j.source_id=? AND j.report_date=?`).bind(input.dataset_namespace, input.source_id, input.report_date).first<JobRow>();
  if (!row) throw new Error("Missing canonical snapshot after insertion.");
  if (!METADATA_KEYS.every(k => input[k] === (k === "sha256" ? row.source_sha256 : row[k]))) {
    throw new ApiError(409, "SNAPSHOT_CONFLICT", "A snapshot with different immutable metadata already exists.");
  }
  const created = inserted.meta.changes === 1;
  return json(await detail(env.DB, row), created ? 201 : 200, requestId, created ? { Location: `/api/jobs/${row.id}` } : {});
}

export async function listJobs(url: URL, env: Env, requestId: string): Promise<Response> {
  const namespace = url.searchParams.get("dataset_namespace") ?? "demo";
  const source = url.searchParams.get("source_id"), date = url.searchParams.get("report_date"), status = url.searchParams.get("status");
  const rawLimit = url.searchParams.get("limit") ?? "25";
  if (!NAMESPACE_PATTERN.test(namespace) || (source !== null && !SOURCE_PATTERN.test(source)) || (date !== null && !validDate(date))
    || (status !== null && !JOB_STATUSES.includes(status as JobStatus)) || !/^[1-9]\d*$/.test(rawLimit) || Number(rawLimit) > 100) {
    throw new ApiError(400, "BAD_REQUEST", "Invalid list filter or limit.");
  }
  const limit = Number(rawLimit);
  const scope = JSON.stringify([namespace, source, date, status]);
  const clauses = ["j.dataset_namespace=?"], values: (string | number)[] = [namespace];
  if (source !== null) { clauses.push("j.source_id=?"); values.push(source); }
  if (date !== null) { clauses.push("j.report_date=?"); values.push(date); }
  if (status !== null) { clauses.push("j.status=?"); values.push(status); }
  const rawCursor = url.searchParams.get("cursor");
  if (rawCursor !== null) {
    try {
      if (rawCursor.length > 2048 || !/^[A-Za-z0-9+/]*={0,2}$/.test(rawCursor)) throw new Error();
      const c: unknown = JSON.parse(atob(rawCursor));
      if (!Array.isArray(c) || c.length !== 3 || c[0] !== scope || !Number.isSafeInteger(c[1]) || c[1] < 0 || typeof c[2] !== "string" || !UUID_PATTERN.test(c[2])) throw new Error();
      clauses.push("(j.created_at_ms>? OR (j.created_at_ms=? AND j.id>?))"); values.push(c[1], c[1], c[2]);
    } catch { throw new ApiError(400, "BAD_REQUEST", "Invalid cursor for these filters."); }
  }
  const rows = await env.DB.prepare(`${SELECT_JOB} WHERE ${clauses.join(" AND ")} ORDER BY j.created_at_ms,j.id LIMIT ?`).bind(...values, limit + 1).all<JobRow>();
  const page = rows.results.slice(0, limit), last = page.at(-1);
  const next = rows.results.length > limit && last ? btoa(JSON.stringify([scope, last.created_at_ms, last.id])) : null;
  return json({ items: page.map(projectJob), next_cursor: next }, 200, requestId);
}

/** Both statements execute in one D1 transaction; no accepted job without its outbox. */
export async function acceptSource(db: D1Database, row: JobRow, now = Date.now()): Promise<boolean> {
  const results = await db.batch([
    db.prepare(`UPDATE jobs SET status='QUEUED',source_uploaded_at_ms=?,accepted_at_ms=?,updated_at_ms=?,last_error_code=NULL,last_error_message=NULL
      WHERE id=? AND generation=? AND status='UPLOADING'`).bind(now, now, now, row.id, row.generation),
    db.prepare(`INSERT INTO outbox(job_id,generation,created_at_ms)
      SELECT id,generation,? FROM jobs WHERE id=? AND generation=? AND status='QUEUED' AND source_uploaded_at_ms IS NOT NULL
      ON CONFLICT(job_id,generation) DO NOTHING`).bind(now, row.id, row.generation),
  ]);
  return results[0].meta.changes === 1;
}
