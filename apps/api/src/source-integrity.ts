import { MAX_FILE_BYTES } from "@salesflow/core";

/** Bound actual streamed bytes and verify the immutable source, including replayed old keys. */
export async function sourceIntegrity(bucket: R2Bucket, job: {source_key:string;size_bytes:number;source_sha256:string}): Promise<"missing" | "valid" | "invalid"> {
  const object = await bucket.get(job.source_key);
  if (!object) return "missing";
  if (object.size !== job.size_bytes || object.size > MAX_FILE_BYTES) return "invalid";
  const reader = object.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > job.size_bytes || size > MAX_FILE_BYTES) { await reader.cancel(); return "invalid"; }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  if (size !== job.size_bytes) return "invalid";
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hash = Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
  return hash === job.source_sha256 ? "valid" : "invalid";
}
