import Papa from "papaparse";
import { CSV_COLUMNS, MAX_DATA_ROWS, MAX_FILE_BYTES } from "./index.ts";
import type { CsvParseResult, CsvRow, Failure, ValidationIssue } from "./types.ts";

function failure(code: string, message: string, record_number: number | null = null): Failure {
  return { ok: false, errors: [{ code, message, record_number, field: null }] };
}

// Papa Parse is intentionally permissive. Enforce boundaries first so malformed
// quotes cannot be accepted or normalized before the library extracts cells.
function strictQuotes(text: string): boolean {
  let state: "start" | "plain" | "quoted" | "closed" = "start";
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (state === "quoted") {
      if (char === '"') {
        if (text[index + 1] === '"') index++;
        else state = "closed";
      }
    } else if (char === '"') {
      if (state !== "start") return false;
      state = "quoted";
    } else if (char === "," || char === "\r" || char === "\n") state = "start";
    else {
      if (state === "closed") return false;
      state = "plain";
    }
  }
  return state !== "quoted";
}

export function parseCsv(bytes: Uint8Array): CsvParseResult {
  if (bytes.byteLength > MAX_FILE_BYTES) return failure("FILE_TOO_LARGE", "CSV exceeds 65536 bytes.");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return failure("INVALID_UTF8", "CSV must be valid UTF-8."); }
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (text.startsWith("\uFEFF")) return failure("INVALID_HEADER", "At most one UTF-8 BOM is allowed.");
  // Trim physical empty trailing lines, preserving quoted empty records and all cells.
  text = text.replace(/[\r\n]+$/u, "");
  if (!strictQuotes(text)) return failure("INVALID_CSV", "Quotes must enclose a complete field; escape embedded quotes by doubling them.");
  const parsed = Papa.parse<string[]>(text, {
    delimiter: ",", header: false, dynamicTyping: false, skipEmptyLines: false,
  });
  if (parsed.errors.length) return {
    ok: false, errors: parsed.errors.map(error => ({ record_number: error.row === undefined ? null : error.row + 1,
      field: null, code: "INVALID_CSV", message: error.message })),
  };
  const [header, ...records] = parsed.data;
  if (!header || header.length !== CSV_COLUMNS.length || header.some((value, index) => value !== CSV_COLUMNS[index])) {
    return failure("INVALID_HEADER", "CSV header must match the six columns in order.");
  }
  if (!records.length) return failure("EMPTY_DATA", "CSV requires at least one data row.");
  if (records.length > MAX_DATA_ROWS) return failure("TOO_MANY_ROWS", "CSV exceeds 500 data rows.");
  const rows: CsvRow[] = [];
  const errors: ValidationIssue[] = [];
  records.forEach((cells, index) => {
    const record_number = index + 2;
    if (cells.length !== CSV_COLUMNS.length) {
      errors.push({ record_number, field: null, code: "INVALID_COLUMN_COUNT", message: "Each record requires six columns." });
      return;
    }
    const [order_id, line_id, product_id, quantity, unit_price_pence, sold_at] = cells;
    rows.push({ record_number, order_id, line_id, product_id, quantity, unit_price_pence, sold_at });
  });
  return errors.length ? { ok: false, errors } : { ok: true, rows };
}
