import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

try {
  const { values } = parseArgs({ options: { manifest: { type: "string" }, prepared: { type: "string" }, expected: { type: "string" } } });
  if (!values.manifest || !values.prepared || !values.expected) throw new Error("Required: --manifest <path> --prepared <dir> --expected <dir>.");
  const run = spawnSync(process.execPath, ["scripts/verify-core-cohort.ts", "--manifest", resolve(values.manifest),
    "--prepared", resolve(values.prepared), "--expected", resolve(values.expected)], { stdio: "inherit", windowsHide: true });
  process.exit(run.status ?? 1);
} catch (error) { console.error(error.message); process.exit(1); }
