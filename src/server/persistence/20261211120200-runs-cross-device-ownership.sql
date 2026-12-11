ALTER TABLE runs ADD COLUMN sync_mode TEXT NOT NULL DEFAULT 'owned'
  CHECK (sync_mode IN ('owned', 'mirrored'));
ALTER TABLE runs ADD COLUMN owner_device_id TEXT
  CHECK (owner_device_id IS NULL OR length(owner_device_id) BETWEEN 1 AND 128);
ALTER TABLE runs ADD COLUMN owner_device_name TEXT
  CHECK (owner_device_name IS NULL OR length(owner_device_name) BETWEEN 1 AND 64);
ALTER TABLE runs ADD COLUMN ownership_epoch INTEGER NOT NULL DEFAULT 1
  CHECK (ownership_epoch >= 1);
ALTER TABLE runs ADD COLUMN snapshot_version INTEGER NOT NULL DEFAULT 1
  CHECK (snapshot_version >= 1);
ALTER TABLE runs ADD COLUMN synced_snapshot_version INTEGER NOT NULL DEFAULT 0
  CHECK (synced_snapshot_version >= 0);
ALTER TABLE runs ADD COLUMN legacy_free_text_redacted INTEGER NOT NULL DEFAULT 0
  CHECK (legacy_free_text_redacted IN (0, 1));
ALTER TABLE runs ADD COLUMN remote_blob_sha TEXT
  CHECK (remote_blob_sha IS NULL OR (length(remote_blob_sha) BETWEEN 40 AND 64 AND remote_blob_sha NOT GLOB '*[^0-9a-f]*'));

UPDATE runs
SET owner_device_id = (SELECT instance_id FROM factory_instance WHERE singleton = 1),
    owner_device_name = (SELECT device_label FROM factory_instance WHERE singleton = 1)
WHERE sync_mode = 'owned' AND owner_device_id IS NULL;

UPDATE runs SET legacy_free_text_redacted = 1;

DROP INDEX IF EXISTS one_active_run_per_issue;
CREATE UNIQUE INDEX one_active_run_per_issue ON runs(repo_id, work_item_key)
  WHERE sync_mode = 'owned' AND state NOT IN ('stopping', 'completed', 'rejected', 'stopped', 'failed');

DROP INDEX IF EXISTS runs_due;
CREATE INDEX runs_due ON runs(next_poll_at)
  WHERE sync_mode = 'owned' AND state NOT IN ('completed', 'rejected', 'stopped', 'failed');

CREATE TABLE run_requests_next (
  requester_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('start', 'plan_decision', 'action', 'stop', 'takeover')),
  fingerprint TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (requester_id, request_id)
) STRICT;

INSERT INTO run_requests_next (requester_id, request_id, kind, fingerprint, run_id, operation_id, created_at)
SELECT requester_id, request_id, kind, fingerprint, run_id, operation_id, created_at
FROM run_requests;

DROP TABLE run_requests;
ALTER TABLE run_requests_next RENAME TO run_requests;

CREATE TABLE run_takeover_intents (
  run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  requester_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  expected_epoch INTEGER NOT NULL CHECK (expected_epoch >= 1),
  target_epoch INTEGER NOT NULL CHECK (target_epoch = expected_epoch + 1),
  expected_blob_sha TEXT CHECK (expected_blob_sha IS NULL OR (length(expected_blob_sha) BETWEEN 40 AND 64 AND expected_blob_sha NOT GLOB '*[^0-9a-f]*')),
  target_blob_sha TEXT NOT NULL CHECK (length(target_blob_sha) BETWEEN 40 AND 64 AND target_blob_sha NOT GLOB '*[^0-9a-f]*'),
  copilot_account_id TEXT NOT NULL,
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  intent TEXT NOT NULL CHECK (intent IN ('resume', 'stop')),
  clear_guidance INTEGER NOT NULL CHECK (clear_guidance IN (0, 1)),
  factory_managed_transfer INTEGER NOT NULL CHECK (factory_managed_transfer IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
