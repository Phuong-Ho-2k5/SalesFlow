import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { processSnapshot } from "../packages/core/src/index.ts";

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
export function verifyCoreCohort(manifestPath: string, preparedDir: string, expectedDir: string): number {
  const manifestBytes = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  assert.equal(manifest.schema_version, 1);
  assert.ok(Array.isArray(manifest.selected) && manifest.selected.length > 0 && manifest.selected.length <= 50);
  const seen = new Set<string>();
  for (const group of manifest.selected) {
    assert.equal(typeof group.filename, "string");
    assert.equal(basename(group.filename), group.filename, "Filename must stay inside the cohort directory.");
    assert.match(group.filename, /^[a-zA-Z0-9._-]+\.csv$/u);
    assert.ok(!seen.has(group.filename), "Duplicate cohort filename.");
    seen.add(group.filename);
    const bytes = readFileSync(join(preparedDir, group.filename));
    assert.equal(bytes.length, group.size_bytes);
    assert.equal(sha(bytes), group.sha256, "CSV hash mismatch.");
    const expected = JSON.parse(readFileSync(join(expectedDir, group.filename.replace(/\.csv$/u, ".json")), "utf8"));
    assert.equal(expected.schema_version, 1);
    assert.equal(expected.cohort_id, manifest.cohort_id);
    assert.equal(expected.manifest_sha256, sha(manifestBytes), "Expected uses another manifest.");
    assert.equal(expected.raw_sha256, manifest.raw.sha256, "Expected uses another raw workbook.");
    assert.equal(expected.csv_sha256, group.sha256, "Expected uses another CSV.");
    assert.equal(expected.source_id, group.source_id);
    assert.equal(expected.report_date, group.report_date);
    const outcome = processSnapshot(bytes, { source_id: group.source_id, report_date: group.report_date,
      currency: "GBP", business_timezone: "Europe/London" });
    assert.deepEqual(outcome, { ok: true, result: expected.result }, `Core/oracle mismatch for ${group.filename}`);
    assert.equal(expected.result.row_count, group.row_count);
  }
  return manifest.selected.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { manifest: { type: "string" }, prepared: { type: "string" }, expected: { type: "string" } } });
    if (!values.manifest || !values.prepared || !values.expected) throw new Error("Required: --manifest <path> --prepared <dir> --expected <dir>.");
    const count = verifyCoreCohort(values.manifest, values.prepared, values.expected);
    console.log(`Core/oracle exact match: ${count} snapshots.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
