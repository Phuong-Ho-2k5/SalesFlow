-- SalesFlow initial persistence schema. Apply with Wrangler D1 migrations.
PRAGMA foreign_keys = ON;
CREATE TABLE jobs (
 id TEXT PRIMARY KEY,
 dataset_namespace TEXT NOT NULL CHECK(length(dataset_namespace) BETWEEN 1 AND 64),
 dataset_id TEXT NOT NULL CHECK(dataset_id IN ('uci-online-retail','synthetic-fixture')),
 cohort_id TEXT NOT NULL, manifest_hash TEXT NOT NULL CHECK(length(manifest_hash)=64),
 source_id TEXT NOT NULL, source_label TEXT NOT NULL,
 report_date TEXT NOT NULL CHECK(report_date GLOB '????-??-??'),
 currency TEXT NOT NULL DEFAULT 'GBP' CHECK(currency='GBP'),
 business_timezone TEXT NOT NULL DEFAULT 'Europe/London' CHECK(business_timezone='Europe/London'),
 generation INTEGER NOT NULL DEFAULT 0 CHECK(typeof(generation)='integer' AND generation>=0),
 filename TEXT NOT NULL CHECK(length(filename) BETWEEN 1 AND 120),
 source_key TEXT NOT NULL, source_sha256 TEXT NOT NULL CHECK(length(source_sha256)=64),
 size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 65536),
 status TEXT NOT NULL DEFAULT 'UPLOADING' CHECK(status IN ('UPLOADING','QUEUED','PROCESSING','RETRY_PENDING','DONE','REJECTED','UPLOAD_FAILED','DEAD_LETTER')),
 pipeline_version TEXT NOT NULL DEFAULT 'salesflow-gbp-v1',
 csv_schema_version INTEGER NOT NULL DEFAULT 1 CHECK(csv_schema_version=1),
 filter_version TEXT NOT NULL DEFAULT 'uci-positive-sales-v1',
 lease_token TEXT, lease_until_ms INTEGER,
 attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count>=0),
 auto_recovery_count INTEGER NOT NULL DEFAULT 0 CHECK(auto_recovery_count BETWEEN 0 AND 2),
 created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
 source_uploaded_at_ms INTEGER, accepted_at_ms INTEGER, started_at_ms INTEGER, finished_at_ms INTEGER,
 last_error_code TEXT, last_error_message TEXT,
 result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
 total_revenue_pence INTEGER CHECK(total_revenue_pence IS NULL OR (typeof(total_revenue_pence)='integer' AND total_revenue_pence BETWEEN 0 AND 9007199254740991)),
 row_count INTEGER CHECK(row_count BETWEEN 1 AND 500), total_quantity INTEGER CHECK(total_quantity>=0),
 report_json_key TEXT, report_csv_key TEXT, errors_csv_key TEXT,
 UNIQUE(dataset_namespace,source_id,report_date),
 CHECK((lease_token IS NULL AND lease_until_ms IS NULL) OR (lease_token IS NOT NULL AND lease_until_ms IS NOT NULL)),
 CHECK(status<>'PROCESSING' OR lease_token IS NOT NULL),
 CHECK(status='PROCESSING' OR lease_token IS NULL),
 CHECK(status<>'DONE' OR (result_json IS NOT NULL AND total_revenue_pence IS NOT NULL AND row_count IS NOT NULL AND report_json_key IS NOT NULL AND report_csv_key IS NOT NULL)),
 CHECK(status='DONE' OR total_revenue_pence IS NULL),
 CHECK(status<>'REJECTED' OR errors_csv_key IS NOT NULL)
);
CREATE INDEX jobs_listing ON jobs(dataset_namespace,created_at_ms,id);
CREATE INDEX jobs_reconcile ON jobs(status,updated_at_ms,lease_until_ms);
CREATE TABLE outbox (
 job_id TEXT NOT NULL REFERENCES jobs(id), generation INTEGER NOT NULL CHECK(typeof(generation)='integer' AND generation>=0),
 schema_version INTEGER NOT NULL DEFAULT 1 CHECK(schema_version=1),
 state TEXT NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','SENT')),
 publish_attempts INTEGER NOT NULL DEFAULT 0 CHECK(publish_attempts>=0),
 created_at_ms INTEGER NOT NULL, last_published_at_ms INTEGER, last_error TEXT,
 PRIMARY KEY(job_id,generation)
);
CREATE INDEX outbox_pending ON outbox(state,created_at_ms);
CREATE TABLE job_attempts (
 id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), generation INTEGER NOT NULL CHECK(typeof(generation)='integer' AND generation>=0),
 attempt_no INTEGER NOT NULL CHECK(attempt_no>0), queue_message_id TEXT NOT NULL,
 lease_token TEXT NOT NULL UNIQUE, started_at_ms INTEGER NOT NULL, finished_at_ms INTEGER,
 outcome TEXT NOT NULL CHECK(outcome IN ('ACTIVE','COMMITTED','REJECTED','RETRY','STALE','ABANDONED')),
 error_code TEXT, error_message TEXT,
 UNIQUE(job_id,generation,attempt_no)
);
CREATE TABLE dead_letters (
 job_id TEXT NOT NULL REFERENCES jobs(id), generation INTEGER NOT NULL CHECK(typeof(generation)='integer' AND generation>=0),
 queue_message_id TEXT NOT NULL, received_at_ms INTEGER NOT NULL,
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), replayed_at_ms INTEGER,
 PRIMARY KEY(job_id,generation)
);
CREATE TABLE fault_rules (
 job_id TEXT NOT NULL REFERENCES jobs(id), generation INTEGER NOT NULL CHECK(typeof(generation)='integer' AND generation>=0), run_id TEXT NOT NULL,
 stage TEXT NOT NULL CHECK(stage IN ('before_process','after_output_before_commit','after_commit_before_ack')),
 mode TEXT NOT NULL CHECK(mode IN ('fail_first_n','always_fail')),
 fail_until_attempt INTEGER CHECK(fail_until_attempt>0),
 created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL,
 PRIMARY KEY(job_id,generation),
 CHECK(expires_at_ms>created_at_ms AND expires_at_ms-created_at_ms<=600000),
 CHECK(mode<>'fail_first_n' OR fail_until_attempt IS NOT NULL)
);
