import { spawnSync } from "node:child_process";
import { localRuntimeEnv } from "./local-runtime-env.mjs";

const run = spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "d1", "migrations", "apply", "salesflow-local",
  "--config", "apps/api/wrangler.jsonc", "--local", "--persist-to", "./local-state"],
{ stdio: "inherit", windowsHide: true, env: localRuntimeEnv() });
process.exitCode = run.status ?? 1;
