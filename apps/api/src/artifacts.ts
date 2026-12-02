import { ApiError } from "./http.ts";
import type { Env } from "./http.ts";
import { getJob } from "./jobs.ts";

export async function downloadArtifact(request: Request, env: Env, jobId: string, kind: "report" | "errors", requestId: string): Promise<Response> {
  const format = new URL(request.url).searchParams.get("format") ?? "csv";
  if (kind === "report" && format !== "json" && format !== "csv") throw new ApiError(400, "BAD_REQUEST", "Use report format csv or json.");
  const job = await getJob(env.DB, jobId);
  if (!["DONE", "REJECTED", "DEAD_LETTER", "UPLOAD_FAILED"].includes(job.status)) {
    throw new ApiError(409, "ARTIFACT_NOT_READY", "The job has no committed terminal artifacts yet.");
  }
  const key = kind === "report" && job.status === "DONE" ? (format === "json" ? job.report_json_key : job.report_csv_key)
    : kind === "errors" && job.status === "REJECTED" ? job.errors_csv_key : null;
  if (!key) throw new ApiError(404, "ARTIFACT_NOT_FOUND", "This artifact type does not exist for the job.");
  const object = await env.FILES.get(key);
  if (!object) throw new ApiError(503, "SERVICE_UNAVAILABLE", "The committed artifact is temporarily unavailable.");
  const extension = kind === "report" ? format : "csv";
  return new Response(object.body, { headers: {
    "Content-Type": extension === "json" ? "application/json; charset=utf-8" : "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${job.id}-${kind}.${extension}"`,
    "Cache-Control": "no-store", "X-Request-ID": requestId, "X-Content-Type-Options": "nosniff",
  } });
}
