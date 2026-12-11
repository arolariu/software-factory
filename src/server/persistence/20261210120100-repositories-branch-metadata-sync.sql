CREATE TABLE work_item_metadata (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  work_item_key TEXT NOT NULL CHECK (
    length(work_item_key) BETWEEN 1 AND 16
    AND substr(work_item_key, 1, 1) BETWEEN '1' AND '9'
    AND work_item_key NOT GLOB '*[^0-9]*'
  ),
  user_id TEXT NOT NULL REFERENCES users(id),
  repo_id TEXT NOT NULL REFERENCES repositories(id),
  created_in_factory INTEGER NOT NULL CHECK (created_in_factory IN (0, 1)),
  origin TEXT NOT NULL CHECK (origin IN ('composer', 'draft', 'run_piece', 'backfill')),
  issue_url TEXT NOT NULL CHECK (
    length(issue_url) BETWEEN 9 AND 4096
    AND substr(issue_url, 1, 8) = 'https://'
    AND instr(issue_url, char(0)) = 0
    AND instr(issue_url, ' ') = 0
  ),
  title TEXT NOT NULL CHECK (length(title) <= 1024 AND instr(title, char(0)) = 0),
  created_by_device_id TEXT CHECK (created_by_device_id IS NULL OR length(created_by_device_id) BETWEEN 1 AND 128),
  created_by_device_name TEXT CHECK (created_by_device_name IS NULL OR length(created_by_device_name) BETWEEN 1 AND 64),
  draft_meta_json TEXT CHECK (draft_meta_json IS NULL OR (length(draft_meta_json) <= 1024 AND json_valid(draft_meta_json))),
  attachments_json TEXT NOT NULL DEFAULT '[]' CHECK (length(attachments_json) <= 65536 AND json_valid(attachments_json)),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  remote_blob_sha TEXT CHECK (
    remote_blob_sha IS NULL OR (length(remote_blob_sha) BETWEEN 40 AND 64 AND remote_blob_sha NOT GLOB '*[^0-9a-f]*')
  ),
  PRIMARY KEY (connection_id, work_item_key)
) STRICT;

CREATE TABLE synced_artifact_blobs (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  repository_path TEXT NOT NULL CHECK (
    (
      repository_path GLOB 'work-items/*.json'
      AND length(repository_path) BETWEEN 17 AND 32
      AND substr(repository_path, 12, 1) BETWEEN '1' AND '9'
      AND substr(repository_path, 12, length(repository_path) - 16) NOT GLOB '*[^0-9]*'
    )
    OR
    (
      repository_path GLOB 'runs/*.json'
      AND length(repository_path) BETWEEN 11 AND 138
      AND substr(repository_path, 6, 1) GLOB '[A-Za-z0-9]'
      AND substr(repository_path, 6, length(repository_path) - 10) NOT GLOB '*[^A-Za-z0-9_-]*'
    )
  ),
  blob_sha TEXT NOT NULL CHECK (length(blob_sha) BETWEEN 40 AND 64 AND blob_sha NOT GLOB '*[^0-9a-f]*'),
  commit_sha TEXT NOT NULL CHECK (length(commit_sha) BETWEEN 40 AND 64 AND commit_sha NOT GLOB '*[^0-9a-f]*'),
  synced_at INTEGER NOT NULL CHECK (synced_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (connection_id, repository_path)
) STRICT;

CREATE TABLE artifact_metadata_outbox (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('work_item', 'run')),
  entity_key TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  repository_path TEXT NOT NULL,
  target_version INTEGER NOT NULL CHECK (target_version >= 1),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code TEXT CHECK (last_error_code IS NULL OR length(last_error_code) BETWEEN 1 AND 80),
  next_attempt_at INTEGER NOT NULL CHECK (next_attempt_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (connection_id, entity_kind, entity_key),
  CHECK (
    (
      entity_kind = 'work_item'
      AND length(entity_key) BETWEEN 1 AND 16
      AND substr(entity_key, 1, 1) BETWEEN '1' AND '9'
      AND entity_key NOT GLOB '*[^0-9]*'
      AND repository_path = 'work-items/' || entity_key || '.json'
    )
    OR
    (
      entity_kind = 'run'
      AND length(entity_key) BETWEEN 1 AND 128
      AND substr(entity_key, 1, 1) GLOB '[A-Za-z0-9]'
      AND entity_key NOT GLOB '*[^A-Za-z0-9_-]*'
      AND repository_path = 'runs/' || entity_key || '.json'
    )
  )
) STRICT;

CREATE INDEX artifact_metadata_outbox_due
  ON artifact_metadata_outbox(next_attempt_at, connection_id);

ALTER TABLE artifact_branches ADD COLUMN last_hydrated_commit_sha TEXT CHECK (
  last_hydrated_commit_sha IS NULL
  OR (length(last_hydrated_commit_sha) BETWEEN 40 AND 64 AND last_hydrated_commit_sha NOT GLOB '*[^0-9a-f]*')
);
