import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findPython } from "./python.mjs";

const python = findPython();
const result = spawnSync(python.command, [...python.args, fileURLToPath(new URL("./check_schema.py", import.meta.url))], {
  stdio: "inherit", windowsHide: true,
});
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
