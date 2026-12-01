import type { SnapshotOutcome } from "@salesflow/core";
import type { ClaimedJob, TerminalOutput } from "./types.ts";

/** Spreadsheet-safe text; numeric cells are deliberately serialized separately. */
function textCell(value: string | null): string {
  let text = value ?? "";
  if (/^[\s\u0000-\u001f]*[=+\-@]|^[\t\r\n]/u.test(text)) text = `'${text}`;
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
export async function writeArtifacts(bucket: R2Bucket, job: ClaimedJob, outcome: SnapshotOutcome): Promise<TerminalOutput> {
  const prefix = `artifacts/${job.id}/g${job.generation}/${job.lease_token}`;
  if (outcome.ok) {
    const reportJsonKey = `${prefix}/report.json`, reportCsvKey = `${prefix}/report.csv`;
    const csv = ["product_id,quantity,revenue_pence,currency", ...outcome.result.products.map(p =>
      `${textCell(p.product_id)},${p.quantity},${p.revenue_pence},GBP`)].join("\r\n") + "\r\n";
    await bucket.put(reportJsonKey, JSON.stringify(outcome.result), { httpMetadata: { contentType: "application/json; charset=utf-8" } });
    await bucket.put(reportCsvKey, csv, { httpMetadata: { contentType: "text/csv; charset=utf-8" } });
    return { status: "DONE", result: outcome.result, reportJsonKey, reportCsvKey };
  }
  const errorsCsvKey = `${prefix}/errors.csv`;
  const csv = ["record_number,field,code,message", ...outcome.errors.map(e =>
    `${e.record_number ?? ""},${textCell(e.field)},${textCell(e.code)},${textCell(e.message)}`)].join("\r\n") + "\r\n";
  await bucket.put(errorsCsvKey, csv, { httpMetadata: { contentType: "text/csv; charset=utf-8" } });
  return { status: "REJECTED", errorsCsvKey, errorCode: outcome.errors[0]?.code ?? "INVALID_CSV" };
}
