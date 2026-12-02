import { APP_VERSION } from "@salesflow/core";
import { ApiError, error, json } from "./http.ts";
import type { Env } from "./http.ts";
import { createJob, detail, getJob, listJobs } from "./jobs.ts";
import { uploadSource } from "./source.ts";
import { downloadArtifact } from "./artifacts.ts";
import { setFault, deleteFault } from "./faults.ts";
import { reconcile } from "./reconcile.ts";
import { replayJob, reviseJob } from "./generations.ts";
const routes: Array<{ pattern: RegExp; methods: string[]; admin?: boolean }> = [
  { pattern: /^\/api\/jobs$/, methods: ["GET", "POST"] },
  { pattern: /^\/api\/jobs\/[^/]+$/, methods: ["GET"] },
  { pattern: /^\/api\/jobs\/[^/]+\/source$/, methods: ["PUT"] },
  { pattern: /^\/api\/jobs\/[^/]+\/(report|errors)$/, methods: ["GET"] },
  { pattern: /^\/api\/jobs\/[^/]+\/(replay|revision)$/, methods: ["POST"], admin: true },
  { pattern: /^\/api\/reports\/daily$/, methods: ["GET"] },
  { pattern: /^\/api\/admin\/reconcile$/, methods: ["POST"], admin: true },
  { pattern: /^\/api\/admin\/faults\/[^/]+$/, methods: ["PUT", "DELETE"], admin: true },
];
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const id = crypto.randomUUID();
    if (url.pathname === "/api/health") {
      if (request.method !== "GET") return error("METHOD_NOT_ALLOWED", "Use GET.", 405, id, { Allow: "GET" });
      return json({ service: "salesflow-api", status: env.PIPELINE_READY === "true" ? "pipeline_enabled" : "ingestion_ready", milestone: "M5", pipeline_ready: env.PIPELINE_READY === "true", environment: env.ENV_NAME, version: APP_VERSION, request_id: id }, 200, id);
    }
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    const route = routes.find(r => r.pattern.test(url.pathname));
    if (!route) return error("NOT_FOUND", "Endpoint not found.", 404, id);
    if (!env.API_TOKEN || !env.ADMIN_TOKEN) return error("CONFIG_REQUIRED", "Configure API and admin secrets.", 503, id);
    const token = request.headers.get("Authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const isAdmin = token === env.ADMIN_TOKEN;
    if (!token || (!isAdmin && token !== env.API_TOKEN)) return error("UNAUTHORIZED", "A valid bearer token is required.", 401, id);
    if (route.admin && !isAdmin) return error("FORBIDDEN", "An admin token is required.", 403, id);
    if (!route.methods.includes(request.method)) return error("METHOD_NOT_ALLOWED", "Method not supported.", 405, id, { Allow: route.methods.join(", ") });
    try {
      if (url.pathname === "/api/jobs") return request.method === "POST" ? await createJob(request, env, id) : await listJobs(url, env, id);
      if (url.pathname === "/api/admin/reconcile") {
        if (!["local", "staging"].includes(env.ENV_NAME)) throw new ApiError(403, "FORBIDDEN", "Reconciliation is available only on local or staging.");
        return json(await reconcile(env, { nowMs: Date.now() }), 200, id);
      }
      const fault = /^\/api\/admin\/faults\/([^/]+)$/.exec(url.pathname);
      if (fault) return request.method === "PUT" ? await setFault(request, env, fault[1], id) : await deleteFault(request, env, fault[1], id);
      const generation = /^\/api\/jobs\/([^/]+)\/(replay|revision)$/.exec(url.pathname);
      if (generation) return generation[2] === "replay" ? await replayJob(request, env, generation[1], id) : await reviseJob(request, env, generation[1], id);
      const source = /^\/api\/jobs\/([^/]+)\/source$/.exec(url.pathname);
      if (source) return await uploadSource(request, env, source[1], id);
      const artifact = /^\/api\/jobs\/([^/]+)\/(report|errors)$/.exec(url.pathname);
      if (artifact) return await downloadArtifact(request, env, artifact[1], artifact[2] as "report" | "errors", id);
      const job = /^\/api\/jobs\/([^/]+)$/.exec(url.pathname);
      if (job) return json(await detail(env.DB, await getJob(env.DB, job[1])), 200, id);
      return error("NOT_IMPLEMENTED", "This operation is scheduled for a later milestone.", 501, id);
    } catch (cause) {
      if (cause instanceof ApiError) return error(cause.code, cause.message, cause.status, id);
      console.error(JSON.stringify({ event: "API_SERVICE_FAILURE", request_id: id }));
      return error("SERVICE_UNAVAILABLE", "Storage or messaging is temporarily unavailable. Read the job before retrying.", 503, id);
    }
  },
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    if (!["local", "staging"].includes(env.ENV_NAME)) throw new Error("Unsupported reconciliation environment.");
    const summary = await reconcile(env, { nowMs: Date.now() });
    console.info(JSON.stringify({ event: "RECONCILE_TICK", environment: env.ENV_NAME, cron: controller.cron, scheduled_time: controller.scheduledTime, ...summary }));
  },
} satisfies ExportedHandler<Env>;
