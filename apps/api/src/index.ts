import { APP_VERSION } from "@salesflow/core";

interface Env {
  ENV_NAME: string; API_TOKEN?: string; ADMIN_TOKEN?: string;
  ASSETS: Fetcher; DB: D1Database; FILES: R2Bucket; IMPORT_QUEUE: Queue;
}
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
function json(body: unknown, status: number, requestId: string, extra: HeadersInit = {}): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-Request-ID": requestId, ...extra } });
}
function error(code: string, message: string, status: number, requestId: string, extra: HeadersInit = {}): Response {
  return json({ error: { code, message, request_id: requestId } }, status, requestId, extra);
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const id = crypto.randomUUID();
    if (url.pathname === "/api/health") {
      if (request.method !== "GET") return error("METHOD_NOT_ALLOWED", "Use GET.", 405, id, { Allow: "GET" });
      return json({ service: "salesflow-api", status: "bootstrap", milestone: "M1", pipeline_ready: false, environment: env.ENV_NAME, version: APP_VERSION, request_id: id }, 200, id);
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
    return error("NOT_IMPLEMENTED", "This operation is specified for M3–M6; M1 provides the project foundation.", 501, id);
  },
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    console.info(JSON.stringify({ event: "M1_SCHEDULED_NOT_IMPLEMENTED", environment: env.ENV_NAME }));
  },
} satisfies ExportedHandler<Env>;
