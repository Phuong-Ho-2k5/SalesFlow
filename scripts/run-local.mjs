import { spawn } from "node:child_process";
import { localRuntimeEnv } from "./local-runtime-env.mjs";
const args = ["node_modules/wrangler/bin/wrangler.js", "dev", "--config", "apps/api/wrangler.jsonc"];
if (process.argv.includes("--stack")) args.push("--config", "apps/consumer/wrangler.jsonc");
args.push("--local", "--ip", "127.0.0.1", "--port", "8787", "--persist-to", "./local-state");
const child = spawn(process.execPath, args, { stdio: "inherit", env: localRuntimeEnv() });
child.on("exit", code => process.exitCode = code ?? 1);
process.on("SIGINT", () => child.kill("SIGINT"));
process.on("SIGTERM", () => child.kill("SIGTERM"));
