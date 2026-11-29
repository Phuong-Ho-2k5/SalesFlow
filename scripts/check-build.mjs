import { spawnSync } from "node:child_process";
for (const app of ["api", "consumer"]) {
  const run = spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "deploy", "--config", `apps/${app}/wrangler.jsonc`, "--dry-run", "--outdir", `.tmp/build/${app}`], { stdio: "inherit", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  if (run.status !== 0) process.exit(run.status ?? 1);
}
