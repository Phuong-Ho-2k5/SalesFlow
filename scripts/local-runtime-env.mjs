import os from "node:os";
import { fileURLToPath } from "node:url";
export function localRuntimeEnv() {
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" };
  try { os.networkInterfaces(); }
  catch (error) {
    if (error.syscall !== "uv_interface_addresses") throw error;
    const preload = fileURLToPath(new URL("./local-network-fallback.cjs", import.meta.url));
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --require=${JSON.stringify(preload)}`.trim();
    console.warn("Local CLI: interface metadata is restricted; using loopback metadata. Actual bind permissions are unchanged.");
  }
  return env;
}
