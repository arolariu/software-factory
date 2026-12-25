-- Scheduled jobs: a local copy of the files on the artifact branch, and writes that are not finished.

CREATE TABLE job_instance_meta (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  instance_id TEXT NOT NULL CHECK (
    length(instance_id) = 13
    AND instance_id GLOB 'inst-*'
    AND substr(instance_id, 6) NOT GLOB '*[^0-9a-f]*'
  ),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999)
) STRICT;

CREATE TABLE job_branch_sync (
  connection_id TEXT NOT NULL PRIMARY KEY REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  synced_head_sha TEXT CHECK (
    synced_head_sha IS NULL OR (length(synced_head_sha) BETWEEN 40 AND 64 AND synced_head_sha NOT GLOB '*[^0-9a-f]*')
  ),
  last_synced_at INTEGER CHECK (last_synced_at IS NULL OR last_synced_at BETWEEN 0 AND 253402300799999),
  sync_error_code TEXT CHECK (sync_error_code IS NULL OR length(sync_error_code) BETWEEN 1 AND 80)
) STRICT;

CREATE TABLE job_records (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  job_id TEXT NOT NULL CHECK (
    length(job_id) BETWEEN 1 AND 63
    AND job_id NOT GLOB '*[^a-z0-9-]*'
    AND job_id NOT LIKE '-%'
    AND job_id NOT LIKE '%-'
  ),
  blob_sha TEXT NOT NULL CHECK (length(blob_sha) BETWEEN 40 AND 64 AND blob_sha NOT GLOB '*[^0-9a-f]*'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
  description TEXT NOT NULL CHECK (length(description) <= 2000),
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'deleted')),
  current_version INTEGER NOT NULL CHECK (current_version >= 1),
  cron TEXT NOT NULL CHECK (length(cron) BETWEEN 1 AND 128),
  timezone TEXT NOT NULL CHECK (length(timezone) BETWEEN 1 AND 128),
  target_branch TEXT NOT NULL CHECK (length(target_branch) BETWEEN 1 AND 255),
  model TEXT NOT NULL CHECK (length(model) <= 128),
  reasoning_effort TEXT NOT NULL CHECK (reasoning_effort IN ('low', 'medium', 'high')),
  runtime TEXT NOT NULL CHECK (runtime IN ('factory_managed', 'github_managed')),
  output_policy TEXT NOT NULL CHECK (output_policy IN ('report_only', 'draft_issues', 'draft_pr')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  last_schedule_error_code TEXT CHECK (last_schedule_error_code IS NULL OR length(last_schedule_error_code) BETWEEN 1 AND 80),
  last_schedule_error_at INTEGER,
  PRIMARY KEY (connection_id, job_id),
  CHECK ((status = 'deleted' AND deleted_at IS NOT NULL) OR (status <> 'deleted' AND deleted_at IS NULL)),
  CHECK (
    (last_schedule_error_code IS NULL AND last_schedule_error_at IS NULL)
    OR (last_schedule_error_code IS NOT NULL AND last_schedule_error_at IS NOT NULL)
  )
) STRICT;

CREATE TABLE job_versions (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  job_id TEXT NOT NULL CHECK (
    length(job_id) BETWEEN 1 AND 63
    AND job_id NOT GLOB '*[^a-z0-9-]*'
    AND job_id NOT LIKE '-%'
    AND job_id NOT LIKE '%-'
  ),
  version INTEGER NOT NULL CHECK (version >= 1),
  blob_sha TEXT NOT NULL CHECK (length(blob_sha) BETWEEN 40 AND 64 AND blob_sha NOT GLOB '*[^0-9a-f]*'),
  saved_at INTEGER NOT NULL,
  note TEXT NOT NULL CHECK (length(note) <= 500),
  cron TEXT NOT NULL CHECK (length(cron) BETWEEN 1 AND 128),
  timezone TEXT NOT NULL CHECK (length(timezone) BETWEEN 1 AND 128),
  target_branch TEXT NOT NULL CHECK (length(target_branch) BETWEEN 1 AND 255),
  model TEXT NOT NULL CHECK (length(model) <= 128),
  reasoning_effort TEXT NOT NULL CHECK (reasoning_effort IN ('low', 'medium', 'high')),
  runtime TEXT NOT NULL CHECK (runtime IN ('factory_managed', 'github_managed')),
  output_policy TEXT NOT NULL CHECK (output_policy IN ('report_only', 'draft_issues', 'draft_pr')),
  instructions TEXT NOT NULL,
  PRIMARY KEY (connection_id, job_id, version)
) STRICT;

CREATE TABLE job_runs (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  job_id TEXT NOT NULL CHECK (
    length(job_id) BETWEEN 1 AND 63
    AND job_id NOT GLOB '*[^a-z0-9-]*'
    AND job_id NOT LIKE '-%'
    AND job_id NOT LIKE '%-'
  ),
  run_key TEXT NOT NULL CHECK (length(run_key) BETWEEN 1 AND 64),
  blob_sha TEXT NOT NULL CHECK (length(blob_sha) BETWEEN 40 AND 64 AND blob_sha NOT GLOB '*[^0-9a-f]*'),
  run_number INTEGER NOT NULL CHECK (run_number >= 1),
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  scheduled_slot INTEGER,
  version INTEGER NOT NULL CHECK (version >= 1),
  claimed_by_instance_id TEXT NOT NULL CHECK (length(claimed_by_instance_id) BETWEEN 1 AND 128),
  lease_expires_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  duration_sec INTEGER NOT NULL DEFAULT 0 CHECK (duration_sec >= 0),
  runtime TEXT NOT NULL CHECK (runtime IN ('factory_managed', 'github_managed')),
  model TEXT NOT NULL CHECK (length(model) <= 128),
  reasoning_effort TEXT NOT NULL CHECK (reasoning_effort IN ('low', 'medium', 'high')),
  output_policy TEXT NOT NULL CHECK (output_policy IN ('report_only', 'draft_issues', 'draft_pr')),
  credits REAL CHECK (credits IS NULL OR credits >= 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('running', 'succeeded', 'needs_decision', 'failed')),
  summary TEXT NOT NULL CHECK (length(summary) <= 2000),
  error_detail TEXT CHECK (error_detail IS NULL OR length(error_detail) <= 4000),
  ref_issue_number INTEGER,
  ref_issue_url TEXT,
  ref_task_id TEXT,
  ref_task_url TEXT,
  ref_pull_number INTEGER,
  ref_pull_url TEXT,
  input_target_branch TEXT,
  input_instructions_digest TEXT,
  input_context_summary TEXT,
  input_context_digest TEXT,
  report_markdown TEXT,
  report_truncated INTEGER CHECK (report_truncated IN (0, 1)),
  PRIMARY KEY (connection_id, job_id, run_key),
  CHECK ((trigger = 'schedule' AND scheduled_slot IS NOT NULL) OR (trigger = 'manual' AND scheduled_slot IS NULL)),
  CHECK (
    (input_target_branch IS NULL) = (input_instructions_digest IS NULL)
    AND (input_target_branch IS NULL) = (input_context_summary IS NULL)
    AND (input_target_branch IS NULL) = (input_context_digest IS NULL)
  ),
  CHECK ((report_markdown IS NULL) = (report_truncated IS NULL))
) STRICT;
CREATE INDEX job_runs_active ON job_runs(outcome) WHERE outcome = 'running';

CREATE TABLE job_run_drafts (
  connection_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  run_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  draft_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pr')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'publishing', 'published', 'discarded')),
  published_at INTEGER,
  published_url TEXT,
  published_number INTEGER,
  claimed_by TEXT,
  claim_expires_at INTEGER,
  PRIMARY KEY (connection_id, job_id, run_key, ordinal),
  FOREIGN KEY (connection_id, job_id, run_key) REFERENCES job_runs(connection_id, job_id, run_key) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE job_run_draft_labels (
  connection_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  run_key TEXT NOT NULL,
  draft_ordinal INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  label TEXT NOT NULL,
  PRIMARY KEY (connection_id, job_id, run_key, draft_ordinal, ordinal),
  FOREIGN KEY (connection_id, job_id, run_key, draft_ordinal)
    REFERENCES job_run_drafts(connection_id, job_id, run_key, ordinal) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE job_draft_publish_effects (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  job_id TEXT NOT NULL CHECK (length(job_id) BETWEEN 1 AND 63),
  run_key TEXT NOT NULL CHECK (length(run_key) BETWEEN 1 AND 64),
  draft_id TEXT NOT NULL CHECK (length(draft_id) BETWEEN 1 AND 64),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'confirmed', 'uncertain', 'failed')),
  issue_number INTEGER CHECK (issue_number IS NULL OR issue_number >= 1),
  issue_url TEXT CHECK (issue_url IS NULL OR length(issue_url) BETWEEN 1 AND 4096),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  UNIQUE (user_id, request_id),
  UNIQUE (connection_id, job_id, run_key, draft_id),
  CHECK (
    (state = 'confirmed' AND issue_number IS NOT NULL AND issue_url IS NOT NULL AND problem_code IS NULL)
    OR (state <> 'confirmed' AND issue_number IS NULL AND issue_url IS NULL)
  )
) STRICT;

CREATE TABLE job_github_launch_effects (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  job_id TEXT NOT NULL CHECK (length(job_id) BETWEEN 1 AND 63),
  run_key TEXT NOT NULL CHECK (length(run_key) BETWEEN 1 AND 64),
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'confirmed', 'uncertain', 'failed')),
  issue_number INTEGER CHECK (issue_number IS NULL OR issue_number >= 1),
  issue_url TEXT CHECK (issue_url IS NULL OR length(issue_url) BETWEEN 1 AND 4096),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  UNIQUE (connection_id, job_id, run_key),
  CHECK (
    (state = 'confirmed' AND issue_number IS NOT NULL AND issue_url IS NOT NULL AND problem_code IS NULL)
    OR (state <> 'confirmed' AND issue_number IS NULL AND issue_url IS NULL)
  )
) STRICT;

CREATE TABLE job_pending_completions (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  job_id TEXT NOT NULL,
  run_key TEXT NOT NULL,
  run_doc_json TEXT NOT NULL CHECK (json_valid(run_doc_json)),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (connection_id, job_id, run_key)
) STRICT;

-- A confirmed write is final.
CREATE TRIGGER job_draft_publish_effects_confirmed_final BEFORE UPDATE ON job_draft_publish_effects
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
CREATE TRIGGER job_github_launch_effects_confirmed_final BEFORE UPDATE ON job_github_launch_effects
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
