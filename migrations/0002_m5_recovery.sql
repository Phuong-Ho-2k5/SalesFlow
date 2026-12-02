-- Additive upgrade preserves snapshots, artifacts and audit history.
ALTER TABLE jobs ADD COLUMN reconcile_after_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN dispatch_epoch INTEGER NOT NULL DEFAULT 0 CHECK(typeof(dispatch_epoch)='integer' AND dispatch_epoch BETWEEN 0 AND 2);
ALTER TABLE outbox ADD COLUMN auto_publish_attempts INTEGER NOT NULL DEFAULT 0 CHECK(typeof(auto_publish_attempts)='integer' AND auto_publish_attempts BETWEEN 0 AND 3);
ALTER TABLE outbox ADD COLUMN next_publish_at_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN publish_token TEXT;
ALTER TABLE outbox ADD COLUMN publish_lease_until_ms INTEGER;
CREATE INDEX jobs_reconcile_due ON jobs(reconcile_after_ms,status);
CREATE INDEX outbox_publish_due ON outbox(state,next_publish_at_ms,auto_publish_attempts);
CREATE TABLE queue_anomalies (
 queue_name TEXT NOT NULL, queue_message_id TEXT NOT NULL,
 received_at_ms INTEGER NOT NULL,
 reason TEXT NOT NULL CHECK(reason IN ('INVALID_ENVELOPE','UNKNOWN_JOB')),
 PRIMARY KEY(queue_name,queue_message_id)
);
