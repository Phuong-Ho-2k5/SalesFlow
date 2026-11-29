import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import assert from "node:assert/strict";

// Emit the signal event in the child to exercise its real signal handler on
// Windows as well as Unix, after Wrangler has been spawned.
for (const signal of ["SIGINT", "SIGTERM"]) {
  const code = `
    const deadline = setTimeout(() => { throw new Error("Signal handler was not installed"); }, 10000);
    const timer = setInterval(() => {
      if (process.listenerCount(${JSON.stringify(signal)}) > 0) {
        clearInterval(timer); clearTimeout(deadline); process.emit(${JSON.stringify(signal)});
      }
    }, 25);
    await import("./scripts/smoke-local.mjs");
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8", timeout: 20_000, windowsHide: true,
  });
  assert.equal(result.status, signal === "SIGINT" ? 130 : 143);
  assert(result.stderr.includes(`Interrupted by ${signal}`));
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(8787, "127.0.0.1", () => probe.close(resolve));
  });
  console.log(`PASS ${signal}: smoke failed and released port 8787.`);
}
