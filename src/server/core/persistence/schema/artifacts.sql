-- The artifact branch of each connection, writes to it, and metadata shared with other installations.

CREATE TABLE artifact_branches (
  connection_id TEXT NOT NULL PRIMARY KEY REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  host TEXT NOT NULL CHECK (length(host) BETWEEN 1 AND 253),
  owner_alias TEXT CHECK (
    owner_alias IS NULL OR (
      length(owner_alias) BETWEEN 1 AND 39
      AND owner_alias NOT GLOB '*[^a-z0-9-]*'
      AND owner_alias NOT LIKE '-%'
      AND owner_alias NOT LIKE '%-'
      AND owner_alias NOT LIKE '%--%'
    )
  ),
  branch_name TEXT CHECK (
    branch_name IS NULL OR (owner_alias IS NOT NULL AND branch_name = 'software-factory-artifacts-' || owner_alias)
  ),
  manifest_version INTEGER NOT NULL DEFAULT 1 CHECK (manifest_version >= 1),
  state TEXT NOT NULL CHECK (state IN ('pending', 'provisioning', 'ready', 'drifted', 'unavailable', 'needs_recovery')),
  reason_code TEXT CHECK (
    reason_code IS NULL OR reason_code IN (
      'MISSING_WRITE_PERMISSION',
      'EMPTY_REPOSITORY',
      'RULESET_BLOCKED',
      'PLATFORM_UNSUPPORTED',
      'EXTERNAL_COMMITS_DETECTED',
      'FOREIGN_BRANCH_CONTENT',
      'BRANCH_DELETED',
      'OWNER_ALIAS_UNAVAILABLE',
      'PROVISIONING_UNCERTAIN'
    )
  ),
  root_commit_sha TEXT CHECK (
    root_commit_sha IS NULL OR (length(root_commit_sha) BETWEEN 40 AND 64 AND root_commit_sha NOT GLOB '*[^0-9a-f]*')
  ),
  last_factory_commit_sha TEXT CHECK (
    last_factory_commit_sha IS NULL OR (length(last_factory_commit_sha) BETWEEN 40 AND 64 AND last_factory_commit_sha NOT GLOB '*[^0-9a-f]*')
  ),
  observed_head_sha TEXT CHECK (
    observed_head_sha IS NULL OR (length(observed_head_sha) BETWEEN 40 AND 64 AND observed_head_sha NOT GLOB '*[^0-9a-f]*')
  ),
  etag TEXT CHECK (etag IS NULL OR length(etag) BETWEEN 1 AND 512),
  last_verified_at INTEGER CHECK (last_verified_at IS NULL OR last_verified_at BETWEEN 0 AND 253402300799999),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  last_hydrated_commit_sha TEXT CHECK (
    last_hydrated_commit_sha IS NULL
    OR (length(last_hydrated_commit_sha) BETWEEN 40 AND 64 AND last_hydrated_commit_sha NOT GLOB '*[^0-9a-f]*')
  ),
  CHECK (
    (owner_alias IS NOT NULL AND branch_name IS NOT NULL AND branch_name = 'software-factory-artifacts-' || owner_alias)
    OR
    (owner_alias IS NULL AND branch_name IS NULL
      AND state = 'needs_recovery' AND reason_code IS NOT NULL AND reason_code = 'OWNER_ALIAS_UNAVAILABLE'
      AND root_commit_sha IS NULL AND last_factory_commit_sha IS NULL AND observed_head_sha IS NULL)
  ),
  CHECK (
    (state IN ('pending', 'provisioning') AND reason_code IS NULL)
    OR (state = 'ready' AND reason_code IS NULL AND last_factory_commit_sha IS NOT NULL AND observed_head_sha IS NOT NULL)
    OR (state IN ('drifted', 'unavailable', 'needs_recovery') AND reason_code IS NOT NULL)
  )
) STRICT;

CREATE TABLE artifact_ownership_holds (
  connection_id TEXT NOT NULL REFERENCES artifact_branches(connection_id) ON DELETE CASCADE,
  repository_path TEXT NOT NULL CHECK (repository_path GLOB 'runs/*.json'),
  PRIMARY KEY (connection_id, repository_path)
) STRICT;

CREATE TABLE artifact_effects (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  scope_id TEXT NOT NULL CHECK (length(scope_id) BETWEEN 1 AND 128),
  namespace TEXT NOT NULL CHECK (namespace IN ('manifest', 'attachments', 'jobs')),
  operation TEXT NOT NULL CHECK (operation IN ('init_branch', 'put_artifact')),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  branch_name TEXT NOT NULL CHECK (
    length(branch_name) BETWEEN 28 AND 66
    AND branch_name GLOB 'software-factory-artifacts-*'
    AND substr(branch_name, 28) NOT GLOB '*[^a-z0-9-]*'
    AND substr(branch_name, 28) NOT LIKE '-%'
    AND substr(branch_name, 28) NOT LIKE '%-'
    AND substr(branch_name, 28) NOT LIKE '%--%'
  ),
  repository_path TEXT NOT NULL CHECK (
    length(repository_path) BETWEEN 1 AND 1024
    AND instr(repository_path, char(92)) = 0
    AND instr(repository_path, char(0)) = 0
    AND instr(repository_path, '//') = 0
    AND repository_path NOT LIKE '%/'
    AND repository_path NOT LIKE '%/.'
    AND repository_path NOT LIKE '%/./%'
    AND repository_path NOT LIKE '%/..'
    AND repository_path NOT LIKE '%/../%'
  ),
  display_name TEXT NOT NULL CHECK (
    length(display_name) BETWEEN 1 AND 120
    AND instr(display_name, '/') = 0
    AND instr(display_name, char(92)) = 0
  ),
  mime_type TEXT NOT NULL CHECK (
    length(mime_type) BETWEEN 3 AND 128
    AND instr(mime_type, '/') > 1
    AND mime_type NOT GLOB '*[^a-zA-Z0-9.+/-]*'
  ),
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
  content_digest TEXT NOT NULL CHECK (length(content_digest) = 64 AND content_digest NOT GLOB '*[^0-9a-f]*'),
  host TEXT NOT NULL CHECK (length(host) BETWEEN 1 AND 253),
  reference_url TEXT CHECK (reference_url IS NULL OR length(reference_url) BETWEEN 1 AND 4096),
  blob_sha TEXT CHECK (blob_sha IS NULL OR (length(blob_sha) BETWEEN 40 AND 64 AND blob_sha NOT GLOB '*[^0-9a-f]*')),
  commit_sha TEXT CHECK (commit_sha IS NULL OR (length(commit_sha) BETWEEN 40 AND 64 AND commit_sha NOT GLOB '*[^0-9a-f]*')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'in_flight', 'confirmed', 'uncertain', 'failed', 'abandoned')),
  evidence_kind TEXT CHECK (evidence_kind IS NULL OR evidence_kind IN ('path_confirmed', 'path_absent', 'provider_unavailable')),
  evidence_provider_ref TEXT CHECK (evidence_provider_ref IS NULL OR length(evidence_provider_ref) BETWEEN 1 AND 512),
  evidence_path TEXT CHECK (evidence_path IS NULL OR length(evidence_path) BETWEEN 1 AND 1024),
  evidence_blob_sha TEXT CHECK (
    evidence_blob_sha IS NULL OR (length(evidence_blob_sha) BETWEEN 40 AND 64 AND evidence_blob_sha NOT GLOB '*[^0-9a-f]*')
  ),
  evidence_commit_sha TEXT CHECK (
    evidence_commit_sha IS NULL OR (length(evidence_commit_sha) BETWEEN 40 AND 64 AND evidence_commit_sha NOT GLOB '*[^0-9a-f]*')
  ),
  evidence_observed_at INTEGER CHECK (evidence_observed_at IS NULL OR evidence_observed_at BETWEEN 0 AND 253402300799999),
  reserved_at INTEGER NOT NULL CHECK (reserved_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  UNIQUE (user_id, connection_id, scope_id, operation, request_id),
  CHECK (
    (operation = 'init_branch' AND namespace = 'manifest' AND repository_path = 'manifest.json')
    OR
    (operation = 'put_artifact' AND namespace IN ('attachments', 'jobs')
      AND repository_path GLOB (namespace || '/*')
      AND length(repository_path) > length(namespace) + 1)
  ),
  CHECK (
    (state = 'confirmed' AND blob_sha IS NOT NULL AND commit_sha IS NOT NULL
      AND evidence_kind IS NOT NULL AND evidence_kind = 'path_confirmed'
      AND evidence_path IS NOT NULL AND evidence_path = repository_path
      AND evidence_blob_sha IS NOT NULL AND evidence_blob_sha = blob_sha
      AND evidence_commit_sha IS NOT NULL AND evidence_commit_sha = commit_sha
      AND evidence_observed_at IS NOT NULL)
    OR
    (state <> 'confirmed' AND blob_sha IS NULL AND commit_sha IS NULL)
  ),
  CHECK ((state = 'confirmed') = (evidence_kind IS NOT NULL AND evidence_kind = 'path_confirmed'))
) STRICT;
CREATE INDEX artifact_effects_unsettled ON artifact_effects(connection_id, state) WHERE state IN ('in_flight', 'uncertain');

CREATE TABLE attachment_batches (
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  batch_id TEXT NOT NULL CHECK (length(batch_id) BETWEEN 1 AND 128),
  state TEXT NOT NULL CHECK (state IN ('active', 'publishing', 'published', 'abandoned')),
  issue_url TEXT CHECK (issue_url IS NULL OR length(issue_url) BETWEEN 1 AND 4096),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (user_id, connection_id, batch_id),
  CHECK ((state = 'published' AND issue_url IS NOT NULL) OR (state <> 'published' AND issue_url IS NULL))
) STRICT;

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
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  remote_blob_sha TEXT CHECK (
    remote_blob_sha IS NULL OR (length(remote_blob_sha) BETWEEN 40 AND 64 AND remote_blob_sha NOT GLOB '*[^0-9a-f]*')
  ),
  draft_enhanced_with_copilot INTEGER CHECK (draft_enhanced_with_copilot IN (0, 1)),
  draft_visual_evidence_included INTEGER CHECK (
    draft_visual_evidence_included IN (0, 1) AND (draft_visual_evidence_included IS NULL) = (draft_enhanced_with_copilot IS NULL)
  ),
  PRIMARY KEY (connection_id, work_item_key)
) STRICT;

CREATE TABLE work_item_attachments (
  connection_id TEXT NOT NULL,
  work_item_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  repository_path TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  display_name TEXT NOT NULL,
  PRIMARY KEY (connection_id, work_item_key, ordinal),
  FOREIGN KEY (connection_id, work_item_key) REFERENCES work_item_metadata(connection_id, work_item_key) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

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
CREATE INDEX artifact_metadata_outbox_due ON artifact_metadata_outbox(next_attempt_at, connection_id);

-- A confirmed write is final.
CREATE TRIGGER artifact_effects_confirmed_final BEFORE UPDATE ON artifact_effects
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
