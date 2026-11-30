import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { findPython } from "./python.mjs";

// Prefer this project's locked environment, while preserving an explicit PYTHON.
const localPython = resolve(process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
if (!process.env.PYTHON && existsSync(localPython)) process.env.PYTHON = localPython;
const { command, args } = findPython();
const run = spawnSync(command, [...args, ...process.argv.slice(2)], { stdio: "inherit", windowsHide: true });
if (run.error) console.error(run.error.message);
process.exit(run.status ?? 1);
