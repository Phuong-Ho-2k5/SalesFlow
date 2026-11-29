export const APP_VERSION = "0.1.0";
export const PIPELINE_VERSION = "salesflow-gbp-v1";
export const CSV_SCHEMA_VERSION = 1;
export const MESSAGE_SCHEMA_VERSION = 1;
export const MAX_FILE_BYTES = 65_536;
export const MAX_DATA_ROWS = 500;
export const CURRENCY = "GBP";
export const BUSINESS_TIMEZONE = "Europe/London";
export const CSV_COLUMNS = ["order_id", "line_id", "product_id", "quantity", "unit_price_pence", "sold_at"] as const;
export const JOB_STATUSES = ["UPLOADING", "QUEUED", "PROCESSING", "RETRY_PENDING", "DONE", "REJECTED", "UPLOAD_FAILED", "DEAD_LETTER"] as const;
export type JobStatus = typeof JOB_STATUSES[number];
export interface ImportMessageV1 { schema_version: 1; job_id: string; generation: number; }
export interface CreateJobInput {
  dataset_namespace: string; dataset_id: "uci-online-retail" | "synthetic-fixture";
  cohort_id: string; manifest_hash: string; source_id: string; source_label: string;
  report_date: string; currency: "GBP"; business_timezone: "Europe/London";
  filename: string; size_bytes: number; sha256: string;
}
export interface SnapshotResult {
  currency: "GBP"; row_count: number; distinct_order_count: number; total_quantity: number;
  total_revenue_pence: number; products: Array<{ product_id: string; quantity: number; revenue_pence: number }>;
}
export interface ApiError { error: { code: string; message: string; request_id: string; details?: unknown }; }
export type { CsvRow, ValidatedRow, ValidationIssue, SnapshotContext, CsvParseResult, RowValidationResult, AggregationResult, SnapshotOutcome } from "./types.ts";
export { parseCsv } from "./csv.ts";
export { validateRows } from "./validate.ts";
export { validateSoldAt } from "./time.ts";
export { aggregateRows } from "./aggregate.ts";
export { processSnapshot } from "./process.ts";
