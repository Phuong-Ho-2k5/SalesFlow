import { parseCsv } from "./csv.ts";
import { validateRows } from "./validate.ts";
import { aggregateRows } from "./aggregate.ts";
import type { SnapshotContext, SnapshotOutcome } from "./types.ts";

export function processSnapshot(bytes: Uint8Array, context: SnapshotContext): SnapshotOutcome {
  const parsed = parseCsv(bytes);
  if (!parsed.ok) return parsed;
  const validated = validateRows(parsed.rows, context);
  return validated.ok ? aggregateRows(validated.rows) : validated;
}
