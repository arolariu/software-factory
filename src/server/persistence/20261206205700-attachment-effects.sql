CREATE TABLE attachment_effects (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  upload_batch_id TEXT NOT NULL CHECK (length(upload_batch_id) BETWEEN 1 AND 128),
  kind TEXT NOT NULL CHECK (kind = 'upload_attachment'),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120
    AND instr(display_name, '/') = 0 AND instr(display_name, char(92)) = 0),
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
  content_digest TEXT NOT NULL CHECK (length(content_digest) = 64 AND content_digest NOT GLOB '*[^0-9a-f]*'),
  host TEXT NOT NULL CHECK (length(host) BETWEEN 1 AND 253),
  issue_url TEXT CHECK (issue_url IS NULL OR length(issue_url) BETWEEN 1 AND 4096),
  branch TEXT NOT NULL CHECK (branch = 'software-factory/issue-attachments'),
  repository_path TEXT NOT NULL CHECK (length(repository_path) BETWEEN 1 AND 1024
    AND repository_path LIKE '.software-factory/attachments/%'
    AND repository_path NOT LIKE '%/../%' AND repository_path NOT LIKE '%..%'
    AND instr(repository_path, char(92)) = 0
    AND instr(substr(repository_path, 31), '/') = 0),
  blob_sha TEXT CHECK (blob_sha IS NULL OR length(blob_sha) BETWEEN 40 AND 64),
  commit_sha TEXT CHECK (commit_sha IS NULL OR length(commit_sha) BETWEEN 40 AND 64),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'in_flight', 'confirmed', 'uncertain', 'failed', 'abandoned')),
  evidence_kind TEXT CHECK (evidence_kind IS NULL OR evidence_kind IN ('path_confirmed', 'path_absent', 'provider_unavailable')),
  evidence_provider_ref TEXT CHECK (evidence_provider_ref IS NULL OR length(evidence_provider_ref) BETWEEN 1 AND 512),
  evidence_path TEXT CHECK (evidence_path IS NULL OR length(evidence_path) BETWEEN 1 AND 1024),
  evidence_blob_sha TEXT CHECK (evidence_blob_sha IS NULL OR length(evidence_blob_sha) BETWEEN 40 AND 64),
  evidence_commit_sha TEXT CHECK (evidence_commit_sha IS NULL OR length(evidence_commit_sha) BETWEEN 40 AND 64),
  evidence_observed_at INTEGER CHECK (evidence_observed_at IS NULL OR evidence_observed_at BETWEEN 0 AND 253402300799999),
  reserved_at INTEGER NOT NULL CHECK (reserved_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  UNIQUE (user_id, connection_id, upload_batch_id, kind, request_id),
  CHECK (
    (state = 'confirmed' AND blob_sha IS NOT NULL AND commit_sha IS NOT NULL
      AND evidence_kind = 'path_confirmed' AND evidence_path = repository_path
      AND evidence_blob_sha = blob_sha AND evidence_commit_sha = commit_sha
      AND evidence_observed_at IS NOT NULL)
    OR
    (state <> 'confirmed' AND blob_sha IS NULL AND commit_sha IS NULL)
  ),
  CHECK ((state = 'confirmed') = (evidence_kind = 'path_confirmed'))
) STRICT;

CREATE INDEX attachment_effects_unsettled
  ON attachment_effects(connection_id, state) WHERE state IN ('in_flight', 'uncertain');
