import { MAX_FILE_BYTES } from "@salesflow/core";
import type { CreateJobInput } from "@salesflow/core";
import { ApiError, readBytes } from "./http.ts";

export const NAMESPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
export const SOURCE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,95}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const METADATA_KEYS = ["dataset_namespace", "dataset_id", "cohort_id", "manifest_hash", "source_id", "source_label", "report_date", "currency", "business_timezone", "filename", "size_bytes", "sha256"] as const;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function text(value: unknown, max: number): value is string {
  // In Unicode mode the surrogate range matches lone surrogates, while valid pairs remain one code point.
  return typeof value === "string" && value.trim().length > 0 && !/[\u0000\uD800-\uDFFF]/u.test(value) && Array.from(value).length <= max;
}
export async function parseCreateJob(request: Request): Promise<CreateJobInput> {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new ApiError(422, "VALIDATION_ERROR", "Use application/json metadata.");
  }
  const bytes = await readBytes(request, MAX_FILE_BYTES);
  let input: unknown;
  try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)); }
  catch { throw new ApiError(400, "BAD_REQUEST", "Body must be valid UTF-8 JSON."); }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ApiError(422, "VALIDATION_ERROR", "Metadata must be an object.");
  const m = input as Record<string, unknown>;
  const valid = Object.keys(m).length === METADATA_KEYS.length && METADATA_KEYS.every(k => Object.hasOwn(m, k))
    && text(m.dataset_namespace, 64) && NAMESPACE_PATTERN.test(m.dataset_namespace)
    && ["uci-online-retail", "synthetic-fixture"].includes(m.dataset_id as string)
    && text(m.cohort_id, 96) && typeof m.manifest_hash === "string" && HASH_PATTERN.test(m.manifest_hash)
    && text(m.source_id, 96) && SOURCE_PATTERN.test(m.source_id) && text(m.source_label, 120)
    && validDate(m.report_date) && m.currency === "GBP" && m.business_timezone === "Europe/London"
    && text(m.filename, 120) && Number.isSafeInteger(m.size_bytes) && Number(m.size_bytes) >= 1 && Number(m.size_bytes) <= MAX_FILE_BYTES
    && typeof m.sha256 === "string" && HASH_PATTERN.test(m.sha256);
  if (!valid) throw new ApiError(422, "VALIDATION_ERROR", "Metadata does not match the create-job schema.");
  return m as unknown as CreateJobInput;
}

export function generationFrom(request: Request): number {
  const raw = request.headers.get("X-Job-Generation");
  if (raw === null || !/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new ApiError(400, "BAD_REQUEST", "X-Job-Generation must be a non-negative safe integer.");
  }
  return Number(raw);
}
