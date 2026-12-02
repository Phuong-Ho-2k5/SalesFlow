import type { ImportMessageV1 } from "@salesflow/core";

export function parseImportMessage(value: unknown): ImportMessageV1 | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 3 || row.schema_version !== 1
    || typeof row.job_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.job_id)
    || typeof row.generation !== "number" || !Number.isSafeInteger(row.generation) || row.generation < 0) return null;
  return { schema_version: 1, job_id: row.job_id, generation: row.generation };
}
