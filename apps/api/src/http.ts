export interface Env {
  ENV_NAME: string;
  PIPELINE_READY?: string;
  API_TOKEN?: string;
  ADMIN_TOKEN?: string;
  ASSETS: Fetcher;
  DB: D1Database;
  FILES: R2Bucket;
  IMPORT_QUEUE: Queue;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export function json(body: unknown, status: number, requestId: string, extra: HeadersInit = {}): Response {
  const headers = new Headers(extra);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Request-ID", requestId);
  return Response.json(body, { status, headers });
}

export function error(code: string, message: string, status: number, requestId: string, extra: HeadersInit = {}): Response {
  return json({ error: { code, message, request_id: requestId } }, status, requestId, extra);
}

/** Bound actual bytes, including a chunked body with no Content-Length. */
export async function readBytes(request: Request, maximum: number): Promise<Uint8Array<ArrayBuffer>> {
  const length = request.headers.get("Content-Length");
  if (length !== null && !/^\d+$/.test(length)) throw new ApiError(400, "BAD_REQUEST", "Invalid Content-Length.");
  if (length !== null && Number(length) > maximum) throw new ApiError(413, "PAYLOAD_TOO_LARGE", `Body exceeds ${maximum} bytes.`);
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) {
        await reader.cancel();
        throw new ApiError(413, "PAYLOAD_TOO_LARGE", `Body exceeds ${maximum} bytes.`);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}
