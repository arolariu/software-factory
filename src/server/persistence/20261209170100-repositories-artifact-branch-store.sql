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
  state TEXT NOT NULL CHECK (state IN (
    'pending', 'provisioning', 'ready', 'drifted', 'unavailable', 'needs_recovery'
  )),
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

CREATE TABLE artifact_effects (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  scope_id TEXT NOT NULL CHECK (length(scope_id) BETWEEN 1 AND 128),
  namespace TEXT NOT NULL CHECK (namespace IN ('manifest', 'attachments', 'jobs', 'workers')),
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
    (operation = 'put_artifact' AND namespace IN ('attachments', 'jobs', 'workers')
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

CREATE INDEX artifact_effects_unsettled
  ON artifact_effects(connection_id, state) WHERE state IN ('in_flight', 'uncertain');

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

ALTER TABLE repository_sync ADD COLUMN provision_artifact_branch INTEGER NOT NULL DEFAULT 0
  CHECK (provision_artifact_branch IN (0, 1));
