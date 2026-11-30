import { readFile, mkdir, mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

// A smoke check against an already running local Worker, using only local reports.
await mkdir(".tmp", { recursive: true });
const directory = await mkdtemp(".tmp/m3-http-");
const environmentPath = join(directory, "environment.json");
try {
  const secrets = await readFile("apps/api/.dev.vars", "utf8");
  const token = secrets.match(/^API_TOKEN\s*=\s*["']?([^\s"']+)["']?\s*$/m)?.[1];
  if (!token) throw new Error("Run npm run setup:local to configure local API_TOKEN.");
  await writeFile(environmentPath, JSON.stringify({ name: "SalesFlow local M3", values: [
    { key: "base_url", value: "http://127.0.0.1:8787", enabled: true },
    { key: "api_token", value: token, type: "secret", enabled: true },
  ] }), { mode: 0o600 });
  const result = spawnSync("postman", ["collection", "run", "tests/api/m3.postman_collection.json", "--environment", environmentPath,
    "--no-report-events", "--timeout-request", "10000"], { stdio: "inherit", windowsHide: true });
  if (result.error) throw new Error("Postman CLI is required on PATH for this optional HTTP smoke check.");
  process.exitCode = result.status ?? 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await unlink(environmentPath).catch(() => {});
  await rmdir(directory).catch(() => {});
}
