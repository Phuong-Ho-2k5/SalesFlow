import { BUSINESS_TIMEZONE, CURRENCY, MAX_DATA_ROWS } from "./index.ts";
import { validDate, validateSoldAt } from "./time.ts";
import type { CsvRow, RowValidationResult, SnapshotContext, ValidatedRow, ValidationIssue } from "./types.ts";

const control = /[\u0000-\u001f\u007f-\u009f]/u;

export function validateRows(rows: readonly CsvRow[], context: SnapshotContext): RowValidationResult {
  const errors: ValidationIssue[] = [];
  const add = (record_number: number | null, field: string | null, code: string, message: string) => {
    errors.push({ record_number, field, code, message });
  };
  if (!context || typeof context.source_id !== "string" || typeof context.report_date !== "string" ||
      context.currency !== CURRENCY || context.business_timezone !== BUSINESS_TIMEZONE ||
      !/^[a-z0-9][a-z0-9._:-]{0,95}$/u.test(context.source_id) || !validDate(context.report_date)) {
    add(null, null, "INVALID_METADATA", "Expected source ID, real report date, GBP and Europe/London.");
    return { ok: false, errors };
  }
  if (!rows.length || rows.length > MAX_DATA_ROWS) {
    add(null, null, rows.length ? "TOO_MANY_ROWS" : "EMPTY_DATA", "Expected 1..500 data rows.");
    return { ok: false, errors };
  }
  const seen = new Set<string>();
  const validated: ValidatedRow[] = [];
  for (const row of rows) {
    const before = errors.length;
    for (const [field, maximum] of [["order_id", 64], ["line_id", 32], ["product_id", 64]] as const) {
      const value = row[field];
      if (!value.length || [...value].length > maximum || control.test(value)) {
        add(row.record_number, field, "INVALID_IDENTIFIER", `Expected nonempty code of at most ${maximum} characters without controls.`);
      }
    }
    for (const [field, maximum] of [["quantity", 1000000], ["unit_price_pence", 1000000000]] as const) {
      const value = row[field];
      if (!/^[0-9]+$/u.test(value)) {
        add(row.record_number, field, "INVALID_INTEGER", "Expected digits only.");
      } else if (!Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > maximum) {
        add(row.record_number, field, "VALUE_OUT_OF_RANGE", `Expected integer in 1..${maximum}.`);
      }
    }
    const key = JSON.stringify([row.order_id, row.line_id]);
    if (seen.has(key)) add(row.record_number, null, "DUPLICATE_LINE", "Repeated (order_id, line_id) pair.");
    seen.add(key);
    if (!validateSoldAt(row.sold_at, row.sold_at.slice(0, 10))) {
      add(row.record_number, "sold_at", "INVALID_TIMESTAMP", "Expected a real ISO timestamp with a London-consistent offset.");
    } else if (!validateSoldAt(row.sold_at, context.report_date)) {
      add(row.record_number, "sold_at", "DATE_MISMATCH", "London calendar date must match report_date.");
    }
    if (errors.length === before) validated.push({ ...row, quantity: Number(row.quantity), unit_price_pence: Number(row.unit_price_pence) });
  }
  return errors.length ? { ok: false, errors } : { ok: true, rows: validated };
}
