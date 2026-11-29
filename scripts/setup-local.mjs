import { randomBytes } from "node:crypto";
import { writeFile, access } from "node:fs/promises";
const path = new URL("../apps/api/.dev.vars", import.meta.url);
try { await access(path); console.log("Local secrets already exist; no changes made."); }
catch { await writeFile(path, `API_TOKEN=${randomBytes(32).toString("hex")}\nADMIN_TOKEN=${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" }); console.log("Generated local-only secrets. Values are not printed."); }
