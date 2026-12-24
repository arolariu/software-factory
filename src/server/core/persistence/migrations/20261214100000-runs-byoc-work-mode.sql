CREATE TABLE run_defaults_next (
  user_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  work_mode TEXT CHECK (work_mode IS NULL OR work_mode IN ('github_managed', 'factory_managed', 'byoc')),
  planner_model TEXT CHECK (planner_model IS NULL OR length(planner_model) BETWEEN 1 AND 128),
  implementer_model TEXT CHECK (implementer_model IS NULL OR length(implementer_model) BETWEEN 1 AND 128),
  reviewer_model TEXT CHECK (reviewer_model IS NULL OR length(reviewer_model) BETWEEN 1 AND 128),
  updated_at INTEGER NOT NULL,
  merger_model TEXT CHECK (merger_model IS NULL OR length(merger_model) BETWEEN 1 AND 128)
) STRICT;

INSERT INTO run_defaults_next (
  user_id, work_mode, planner_model, implementer_model, reviewer_model, updated_at, merger_model
)
SELECT
  user_id, work_mode, planner_model, implementer_model, reviewer_model, updated_at, merger_model
FROM run_defaults;

DROP TABLE run_defaults;
ALTER TABLE run_defaults_next RENAME TO run_defaults;

CREATE TABLE runs_next (
  id TEXT NOT NULL PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  repo_id TEXT NOT NULL REFERENCES repositories(id),
  identity_id TEXT NOT NULL REFERENCES identities(id),
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  copilot_account_id TEXT NOT NULL,
  repo_owner TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  provider_repo_id TEXT NOT NULL,
  default_branch TEXT NOT NULL,
  requester_login TEXT NOT NULL,
  requester_github_id TEXT NOT NULL,
  work_item_key TEXT NOT NULL,
  parent_issue_number INTEGER NOT NULL CHECK (parent_issue_number > 0),
  title TEXT NOT NULL CHECK (length(title) <= 1024),
  issue_url TEXT NOT NULL,
  work_mode TEXT NOT NULL CHECK (work_mode IN ('github_managed', 'factory_managed', 'byoc')),
  planner_model TEXT NOT NULL CHECK (length(planner_model) BETWEEN 1 AND 128),
  planner_effort TEXT CHECK (planner_effort IS NULL OR length(planner_effort) BETWEEN 1 AND 32),
  implementer_model TEXT NOT NULL CHECK (length(implementer_model) BETWEEN 1 AND 128),
  implementer_effort TEXT CHECK (implementer_effort IS NULL OR length(implementer_effort) BETWEEN 1 AND 32),
  reviewer_model TEXT NOT NULL CHECK (length(reviewer_model) BETWEEN 1 AND 128),
  reviewer_effort TEXT CHECK (reviewer_effort IS NULL OR length(reviewer_effort) BETWEEN 1 AND 32),
  reviewer_same_family INTEGER NOT NULL CHECK (reviewer_same_family IN (0, 1)),
  conflict_max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (conflict_max_attempts > 0),
  conflict_stage_ms INTEGER NOT NULL DEFAULT 1800000 CHECK (conflict_stage_ms > 0),
  state TEXT NOT NULL CHECK (state IN ('planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge',
    'resolving_conflicts', 'ready_for_review', 'completed', 'needs_attention', 'needs_auth', 'needs_recovery', 'stopping',
    'rejected', 'stopped', 'failed')),
  resume_state TEXT CHECK (resume_state IS NULL OR resume_state IN ('planning', 'awaiting_approval', 'filing',
    'working', 'waiting_for_merge', 'resolving_conflicts', 'ready_for_review', 'stopping')),
  attention_code TEXT CHECK (attention_code IS NULL OR length(attention_code) BETWEEN 1 AND 80),
  attention_note TEXT CHECK (attention_note IS NULL OR length(attention_note) <= 4000),
  pending_feedback TEXT CHECK (pending_feedback IS NULL OR length(pending_feedback) BETWEEN 1 AND 4000),
  plan_correction_used INTEGER NOT NULL DEFAULT 0 CHECK (plan_correction_used IN (0, 1)),
  pull_number INTEGER CHECK (pull_number IS NULL OR pull_number > 0),
  pull_url TEXT,
  pull_head_sha TEXT,
  next_poll_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  pull_draft INTEGER CHECK (pull_draft IS NULL OR pull_draft IN (0, 1)),
  custom_instructions TEXT CHECK (custom_instructions IS NULL OR
    (instr(custom_instructions, char(0)) = 0 AND length(custom_instructions) BETWEEN 1 AND 4000)),
  merger_model TEXT CHECK (merger_model IS NULL OR length(merger_model) BETWEEN 1 AND 128),
  sync_mode TEXT NOT NULL DEFAULT 'owned' CHECK (sync_mode IN ('owned', 'mirrored')),
  owner_device_id TEXT CHECK (owner_device_id IS NULL OR length(owner_device_id) BETWEEN 1 AND 128),
  owner_device_name TEXT CHECK (owner_device_name IS NULL OR length(owner_device_name) BETWEEN 1 AND 64),
  ownership_epoch INTEGER NOT NULL DEFAULT 1 CHECK (ownership_epoch >= 1),
  snapshot_version INTEGER NOT NULL DEFAULT 1 CHECK (snapshot_version >= 1),
  synced_snapshot_version INTEGER NOT NULL DEFAULT 0 CHECK (synced_snapshot_version >= 0),
  legacy_free_text_redacted INTEGER NOT NULL DEFAULT 0 CHECK (legacy_free_text_redacted IN (0, 1)),
  remote_blob_sha TEXT CHECK (remote_blob_sha IS NULL OR
    (length(remote_blob_sha) BETWEEN 40 AND 64 AND remote_blob_sha NOT GLOB '*[^0-9a-f]*')),
  merger_effort TEXT CHECK (merger_effort IS NULL OR length(merger_effort) BETWEEN 1 AND 32),
  activity_finalized_at INTEGER,
  runner_id TEXT REFERENCES runners(id),
  CHECK ((pull_number IS NULL) = (pull_url IS NULL) AND (pull_number IS NULL) = (pull_head_sha IS NULL)),
  CHECK (work_mode <> 'byoc' OR runner_id IS NOT NULL)
) STRICT;

INSERT INTO runs_next (
  id, requester_id, connection_id, repo_id, identity_id, connection_generation, copilot_account_id,
  repo_owner, repo_name, provider_repo_id, default_branch, requester_login, requester_github_id,
  work_item_key, parent_issue_number, title, issue_url, work_mode, planner_model, planner_effort,
  implementer_model, implementer_effort, reviewer_model, reviewer_effort, reviewer_same_family,
  conflict_max_attempts, conflict_stage_ms, state, resume_state, attention_code, attention_note,
  pending_feedback, plan_correction_used, pull_number, pull_url, pull_head_sha, next_poll_at,
  created_at, updated_at, pull_draft, custom_instructions, merger_model, sync_mode, owner_device_id,
  owner_device_name, ownership_epoch, snapshot_version, synced_snapshot_version,
  legacy_free_text_redacted, remote_blob_sha, merger_effort, activity_finalized_at, runner_id
)
SELECT
  id, requester_id, connection_id, repo_id, identity_id, connection_generation, copilot_account_id,
  repo_owner, repo_name, provider_repo_id, default_branch, requester_login, requester_github_id,
  work_item_key, parent_issue_number, title, issue_url, work_mode, planner_model, planner_effort,
  implementer_model, implementer_effort, reviewer_model, reviewer_effort, reviewer_same_family,
  conflict_max_attempts, conflict_stage_ms, state, resume_state, attention_code, attention_note,
  pending_feedback, plan_correction_used, pull_number, pull_url, pull_head_sha, next_poll_at,
  created_at, updated_at, pull_draft, custom_instructions, merger_model, sync_mode, owner_device_id,
  owner_device_name, ownership_epoch, snapshot_version, synced_snapshot_version,
  legacy_free_text_redacted, remote_blob_sha, merger_effort, activity_finalized_at, NULL
FROM runs;

DROP TABLE runs;
ALTER TABLE runs_next RENAME TO runs;

CREATE UNIQUE INDEX one_active_run_per_issue ON runs(repo_id, work_item_key)
  WHERE sync_mode = 'owned' AND state NOT IN ('stopping', 'completed', 'rejected', 'stopped', 'failed');
CREATE INDEX runs_due ON runs(next_poll_at)
  WHERE sync_mode = 'owned' AND state NOT IN ('completed', 'rejected', 'stopped', 'failed');
CREATE INDEX runs_by_connection ON runs(connection_id, created_at DESC, id);
CREATE INDEX runs_insights_scope ON runs(requester_id, connection_id, repo_id, id);
CREATE INDEX runs_pending_activity_finalization
  ON runs(updated_at)
  WHERE activity_finalized_at IS NULL
    AND state IN ('completed', 'rejected', 'stopped', 'failed');

CREATE TABLE run_sessions_next (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer', 'resolver')),
  work_mode TEXT NOT NULL CHECK (work_mode IN ('github_managed', 'factory_managed', 'byoc')),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 128),
  reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR length(reasoning_effort) BETWEEN 1 AND 32),
  session_id TEXT,
  session_url TEXT,
  head_sha TEXT,
  pending_turn_id TEXT,
  provider_state TEXT CHECK (provider_state IS NULL OR provider_state IN ('queued', 'in_progress', 'completed',
    'failed', 'idle', 'waiting_for_user', 'timed_out', 'cancelled')),
  observed_at INTEGER,
  read_marker INTEGER,
  turn_ended_at INTEGER,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  usage_source TEXT CHECK (usage_source IS NULL OR usage_source IN ('tasks_api', 'sdk')),
  ai_credits REAL CHECK (ai_credits IS NULL OR ai_credits >= 0),
  premium_requests REAL CHECK (premium_requests IS NULL OR premium_requests >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  model_source TEXT CHECK (model_source IS NULL OR model_source IN ('configured', 'provider')),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id),
  CHECK ((role IN ('planner', 'resolver')) = (piece_id IS NULL)),
  CHECK ((usage_source IS NULL) = (ai_credits IS NULL AND premium_requests IS NULL))
) STRICT;

INSERT INTO run_sessions_next (
  id, run_id, piece_id, role, work_mode, model, reasoning_effort, session_id, session_url, head_sha,
  pending_turn_id, provider_state, observed_at, read_marker, turn_ended_at, active, usage_source,
  ai_credits, premium_requests, created_at, updated_at, model_source
)
SELECT
  id, run_id, piece_id, role, work_mode, model, reasoning_effort, session_id, session_url, head_sha,
  pending_turn_id, provider_state, observed_at, read_marker, turn_ended_at, active, usage_source,
  ai_credits, premium_requests, created_at, updated_at, model_source
FROM run_sessions;

DROP TABLE run_sessions;
ALTER TABLE run_sessions_next RENAME TO run_sessions;

CREATE UNIQUE INDEX run_session_ids ON run_sessions(session_id)
  WHERE session_id IS NOT NULL AND work_mode = 'factory_managed';
CREATE UNIQUE INDEX one_active_planner ON run_sessions(run_id) WHERE role = 'planner' AND active = 1;
CREATE UNIQUE INDEX one_active_implementer ON run_sessions(run_id, piece_id) WHERE role = 'implementer' AND active = 1;
CREATE UNIQUE INDEX one_active_reviewer ON run_sessions(run_id, piece_id, head_sha) WHERE role = 'reviewer' AND active = 1;
CREATE UNIQUE INDEX one_active_resolver ON run_sessions(run_id) WHERE role = 'resolver' AND active = 1;
CREATE UNIQUE INDEX run_session_run_identity ON run_sessions(run_id, id);
CREATE INDEX run_sessions_insights_window ON run_sessions(coalesce(observed_at, updated_at), run_id);
CREATE INDEX run_sessions_insights_scope ON run_sessions(run_id, coalesce(observed_at, updated_at));
CREATE INDEX run_sessions_insights_order ON run_sessions(run_id, created_at);
