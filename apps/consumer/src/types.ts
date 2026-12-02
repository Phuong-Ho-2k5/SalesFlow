import type { CreateJobInput, JobStatus, SnapshotResult } from "@salesflow/core";

export interface ConsumerEnv {
  ENV_NAME: string;
  DB: D1Database;
  FILES: R2Bucket;
  IMPORT_QUEUE_NAME: string;
  DLQ_QUEUE_NAME: string;
}
export interface ConsumerJob extends Omit<CreateJobInput, "sha256"> {
  id: string;
  generation: number;
  status: JobStatus;
  source_key: string;
  source_sha256: string;
  source_uploaded_at_ms: number | null;
  accepted_at_ms: number | null;
  lease_token: string | null;
  lease_until_ms: number | null;
  attempt_count: number;
}
export interface ClaimedJob extends ConsumerJob {
  lease_token: string;
  lease_until_ms: number;
}
export type TerminalOutput =
  | { status: "DONE"; result: SnapshotResult; reportJsonKey: string; reportCsvKey: string }
  | { status: "REJECTED"; errorsCsvKey: string; errorCode: string };
