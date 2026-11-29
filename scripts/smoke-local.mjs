import { spawn, spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { localRuntimeEnv } from "./local-runtime-env.mjs";
// Fail before spawning: a busy port must not let checks hit another server.
await new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(8787, "127.0.0.1", () => probe.close(resolve));
});
const setup = spawnSync(process.execPath, ["scripts/setup-local.mjs"], { stdio: "inherit" });
if (setup.status !== 0) process.exit(setup.status ?? 1);
const vars = Object.fromEntries((await readFile("apps/api/.dev.vars", "utf8")).split(/\r?\n/).filter(s => s && !s.startsWith("#")).map(s => { const i=s.indexOf("="); return [s.slice(0,i),s.slice(i+1)]; }));
assert(vars.API_TOKEN && vars.ADMIN_TOKEN, "Local secret file must contain two newline-separated values.");
const base = "http://127.0.0.1:8787";
const stack = process.argv.includes("--stack");
const evidencePrefix = stack ? "local-stack" : "local";
let logs = "";
const cliArgs = ["node_modules/wrangler/bin/wrangler.js", "dev", "--config", "apps/api/wrangler.jsonc"];
if (stack) cliArgs.push("--config", "apps/consumer/wrangler.jsonc");
cliArgs.push("--local", "--ip", "127.0.0.1", "--port", "8787", "--persist-to", "./local-state");
const server = spawn(process.execPath, cliArgs, { env: localRuntimeEnv(), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
server.stdout.on("data", b => logs += b.toString());
server.stderr.on("data", b => logs += b.toString());
const report = { checked_at: new Date().toISOString(), scope: stack ? "Wrangler multi-worker local bootstrap" : "Wrangler local bootstrap only", results: [] };
report.platform = process.platform;
let failed;
let interrupted;
let stopping;
function stopServer() {
  return stopping ??= (async () => {
    const closed = new Promise(resolve => server.once("close", resolve));
    if (process.platform === "win32") {
      const stopped = spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      if (stopped.status !== 0 && server.exitCode === null) server.kill();
    } else {
      try { process.kill(-server.pid, "SIGTERM"); } catch { server.kill("SIGTERM"); }
    }
    if (server.exitCode !== null || server.signalCode !== null) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        try { process.kill(-server.pid, "SIGKILL"); } catch { server.kill("SIGKILL"); }
        resolve();
      }, 3000);
      closed.then(() => { clearTimeout(timer); resolve(); });
    });
  })();
}
const onInterrupt = signal => {
  interrupted = signal;
  failed = new Error(`Interrupted by ${signal}`);
  void stopServer();
};
const onSigint = () => onInterrupt("SIGINT");
const onSigterm = () => onInterrupt("SIGTERM");
process.once("SIGINT", onSigint);
process.once("SIGTERM", onSigterm);
try {
  let ready = false;
  for (let i=0;i<120;i++) {
    if (failed) throw failed;
    if (server.exitCode !== null) throw new Error(`Wrangler exited ${server.exitCode}`);
    try { const r = await fetch(base+"/api/health", { signal: AbortSignal.timeout(1000) }); if (r.ok) { ready=true; break; } } catch {}
    await new Promise(r => setTimeout(r,500));
  }
  assert(ready, "Local Worker did not become ready within 60 seconds.");
  const tests = [
    { name:"health", path:"/api/health", status:200 },
    { name:"missing-token", path:"/api/jobs", status:401, code:"UNAUTHORIZED" },
    { name:"invalid-token", path:"/api/jobs", status:401, code:"UNAUTHORIZED", token:"invalid-local-token" },
    { name:"api-operation-not-yet-implemented", path:"/api/jobs", method:"POST", status:501, code:"NOT_IMPLEMENTED", token:vars.API_TOKEN },
    { name:"admin-role-required", path:"/api/admin/reconcile", method:"POST", status:403, code:"FORBIDDEN", token:vars.API_TOKEN },
    { name:"admin-operation-not-yet-implemented", path:"/api/admin/reconcile", method:"POST", status:501, code:"NOT_IMPLEMENTED", token:vars.ADMIN_TOKEN },
    { name:"method-contract", path:"/api/jobs", method:"DELETE", status:405, code:"METHOD_NOT_ALLOWED", token:vars.API_TOKEN },
    { name:"unknown-endpoint", path:"/api/unknown", status:404, code:"NOT_FOUND" },
    { name:"static-asset", path:"/", status:200 },
  ];
  for (const t of tests) {
    if (failed) throw failed;
    const headers = t.token ? { Authorization:`Bearer ${t.token}` } : {};
    const response = await fetch(base+t.path, { method:t.method ?? "GET", headers, signal:AbortSignal.timeout(5000) });
    const text = await response.text();
    assert.equal(response.status,t.status,t.name);
    assert(!text.includes(vars.API_TOKEN) && !text.includes(vars.ADMIN_TOKEN), t.name + " must not expose secrets");
    if (t.path.startsWith("/api/")) {
      const body = JSON.parse(text); assert(response.headers.get("x-request-id"),t.name+" request ID");
      assert.equal(response.headers.get("cache-control"),"no-store",t.name+" cache policy");
      if (t.code) assert.equal(body.error.code,t.code,t.name);
      if (t.name==="health") { assert.equal(body.pipeline_ready,false); assert.equal(body.milestone,"M1"); }
    } else assert(text.includes("SalesFlow"));
    report.results.push({ name:t.name, status:"PASS", http_status:response.status });
  }
  if (stack) {
    const r = await fetch(base+"/cdn-cgi/local/explorer/api/local/workers", { signal: AbortSignal.timeout(5000) });
    const raw = JSON.stringify(await r.json());
    assert(r.ok && raw.includes("salesflow-api-local") && raw.includes("salesflow-consumer-local"), "Both Workers must register locally.");
    report.results.push({ name:"both-workers-registered", status:"PASS", http_status:r.status });
  }
} catch (error) { failed ??= error; }
finally {
  await stopServer();
  process.removeListener("SIGINT", onSigint);
  process.removeListener("SIGTERM", onSigterm);
  if (failed) report.error = String(failed);
  logs = logs.replaceAll(vars.API_TOKEN,"[REDACTED]").replaceAll(vars.ADMIN_TOKEN,"[REDACTED]");
  await writeFile(`docs/evidence/${evidencePrefix}-runtime.log`,logs);
  await writeFile(`docs/evidence/${evidencePrefix}-smoke.json`,JSON.stringify(report,null,2)+"\n");
}
if (failed) { console.error(String(failed)); console.error(`See docs/evidence/${evidencePrefix}-runtime.log`); process.exitCode=interrupted === "SIGINT" ? 130 : interrupted === "SIGTERM" ? 143 : 1; }
else console.log(`PASS ${report.results.length} checks against the local workerd runtime. Business operations remain 501.`);
