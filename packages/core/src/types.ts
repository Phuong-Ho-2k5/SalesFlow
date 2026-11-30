import type { CreateJobInput, SnapshotResult } from "./index.ts";

export interface ValidationIssue {
  record_number: number | null;
  field: string | null;
  code: string;
  message: string;
}
export interface CsvRow {
  record_number: number;
  order_id: string;
  line_id: string;
  product_id: string;
  quantity: string;
  unit_price_pence: string;
  sold_at: string;
}
export interface ValidatedRow extends Omit<CsvRow, "quantity" | "unit_price_pence"> {
  quantity: number;
  unit_price_pence: number;
}
export type SnapshotContext = Pick<CreateJobInput, "source_id" | "report_date" | "currency" | "business_timezone">;
export type Failure = { ok: false; errors: ValidationIssue[] };
export type CsvParseResult = { ok: true; rows: CsvRow[] } | Failure;
export type RowValidationResult = { ok: true; rows: ValidatedRow[] } | Failure;
export type AggregationResult = { ok: true; result: SnapshotResult } | Failure;
export type SnapshotOutcome = AggregationResult;
