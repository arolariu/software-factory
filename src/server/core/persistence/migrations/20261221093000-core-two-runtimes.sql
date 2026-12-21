-- Refuse incompatible work before changing any ownership or execution state.
CREATE TEMP TABLE execution_upgrade_checks (
  runs_ok INTEGER CONSTRAINT "Upgrade blocked: inspect unsupported run history with the previous version" CHECK (runs_ok),
  jobs_ok INTEGER CONSTRAINT "Upgrade blocked: inspect unsupported jobs and completions with the previous version" CHECK (jobs_ok),
  effects_ok INTEGER CONSTRAINT "Upgrade blocked: reconcile pending worker writes with the previous version" CHECK (effects_ok)
);
INSERT INTO execution_upgrade_checks
SELECT
  NOT EXISTS (
    SELECT 1 FROM runs WHERE work_mode = 'byoc' OR runner_id IS NOT NULL
    UNION ALL SELECT 1 FROM run_sessions WHERE work_mode = 'byoc'
    UNION ALL SELECT 1 FROM run_activity_events WHERE runtime_source = 'byoc'
    UNION ALL SELECT 1 FROM byoc_leases
    UNION ALL SELECT 1 FROM byoc_questions
    UNION ALL SELECT 1 FROM byoc_tool_audit
  ),
  NOT EXISTS (
    SELECT 1 FROM job_records WHERE runtime = 'byoc'
      OR CASE WHEN json_valid(skills_json) THEN json(skills_json) <> '[]' ELSE 1 END
      OR CASE WHEN json_valid(mcp_servers_json) THEN json(mcp_servers_json) <> '[]' ELSE 1 END
    UNION ALL SELECT 1 FROM job_runs WHERE runtime = 'byoc'
    UNION ALL SELECT 1 FROM job_versions WHERE CASE WHEN json_valid(contract_json) THEN
      coalesce(json_extract(contract_json, '$.runtime'), '') NOT IN ('github_managed', 'factory_managed')
      OR json_array_length(contract_json, '$.skills') > 0
      OR json_array_length(contract_json, '$.mcpServers') > 0
    ELSE 1 END
    UNION ALL SELECT 1 FROM job_pending_completions WHERE CASE WHEN json_valid(run_doc_json) THEN
      coalesce(json_extract(run_doc_json, '$.runtime'), '') NOT IN ('github_managed', 'factory_managed')
    ELSE 1 END
  ),
  NOT EXISTS (
    SELECT 1 FROM artifact_effects WHERE namespace = 'workers' AND state IN ('reserved', 'in_flight', 'uncertain')
  );
DROP TABLE execution_upgrade_checks;

CREATE TEMP TABLE retired_mcp_seed AS
  SELECT id FROM mcp_servers WHERE origin = 'builtin' AND name = 'software-factory' AND owner_plugin_id IS NULL;

-- Vault writes commit separately. Queue only references not used by a surviving record.
CREATE TABLE identity_retired_credentials (
  credential_ref TEXT PRIMARY KEY
) STRICT;
INSERT INTO identity_retired_credentials
  SELECT gateway_key_ref FROM byoc_settings WHERE gateway_key_ref IS NOT NULL
  UNION SELECT credential_ref FROM runner_copilot_grants WHERE credential_ref IS NOT NULL
  UNION SELECT credential_ref FROM runner_copilot_flows WHERE credential_ref IS NOT NULL
  UNION SELECT vault_ref FROM mcp_server_secrets WHERE server_id IN (SELECT id FROM retired_mcp_seed)
  EXCEPT SELECT credential_ref FROM delegated_grants
  EXCEPT SELECT credential_ref FROM management_flows
  EXCEPT SELECT credential_ref FROM identity_linked_flows
  EXCEPT SELECT cleanup_ref FROM identity_linked_flows
  EXCEPT SELECT vault_ref FROM mcp_server_secrets WHERE server_id NOT IN (SELECT id FROM retired_mcp_seed);

DROP TABLE byoc_tool_audit;
DROP TABLE byoc_questions;
DROP TABLE byoc_leases;
DROP TABLE run_loadout_items;
DROP TABLE run_loadout_blobs;
DROP TABLE run_loadouts;
DROP TABLE default_loadout_tools;
DROP TABLE default_loadout_skills;
DROP TABLE default_loadout_plugins;
DROP TABLE default_loadout_settings;
DROP TABLE runner_copilot_grants;
DROP TABLE runner_copilot_flows;
DROP TABLE runner_pairings;
DROP TABLE runner_artifact_publications;
DROP TABLE runner_artifact_snapshots;
DROP TABLE byoc_settings;

-- Foreign keys are checked at the end of each migration; cascades are disabled here.
DELETE FROM mcp_tool_listings WHERE source = 'runner' OR server_id IN (SELECT id FROM retired_mcp_seed);
DELETE FROM mcp_server_secrets WHERE server_id IN (SELECT id FROM retired_mcp_seed);
DELETE FROM mcp_server_versions WHERE server_id IN (SELECT id FROM retired_mcp_seed);
DELETE FROM mcp_servers WHERE id IN (SELECT id FROM retired_mcp_seed);
DROP TABLE retired_mcp_seed;
DELETE FROM artifact_effects WHERE namespace = 'workers';
UPDATE run_defaults SET work_mode = NULL WHERE work_mode = 'byoc';

CREATE TABLE run_defaults_next (
  user_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  work_mode TEXT CHECK (work_mode IS NULL OR work_mode IN ('github_managed', 'factory_managed')),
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
  work_mode TEXT NOT NULL CHECK (work_mode IN ('github_managed', 'factory_managed')),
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
  CHECK ((pull_number IS NULL) = (pull_url IS NULL) AND (pull_number IS NULL) = (pull_head_sha IS NULL))
) STRICT;
INSERT INTO runs_next (
  id, requester_id, connection_id, repo_id, identity_id, connection_generation, copilot_account_id,
  repo_owner, repo_name, provider_repo_id, default_branch, requester_login, requester_github_id,
  work_item_key, parent_issue_number, title, issue_url, work_mode, planner_model, planner_effort,
  implementer_model, implementer_effort, reviewer_model, reviewer_effort, reviewer_same_family,
  conflict_max_attempts, conflict_stage_ms, state, resume_state, attention_code, attention_note,
  pending_feedback, plan_correction_used, pull_number, pull_url, pull_head_sha, next_poll_at, created_at,
  updated_at, pull_draft, custom_instructions, merger_model, sync_mode, owner_device_id, owner_device_name,
  ownership_epoch, snapshot_version, synced_snapshot_version, legacy_free_text_redacted, remote_blob_sha,
  merger_effort, activity_finalized_at
)
SELECT
  id, requester_id, connection_id, repo_id, identity_id, connection_generation, copilot_account_id,
  repo_owner, repo_name, provider_repo_id, default_branch, requester_login, requester_github_id,
  work_item_key, parent_issue_number, title, issue_url, work_mode, planner_model, planner_effort,
  implementer_model, implementer_effort, reviewer_model, reviewer_effort, reviewer_same_family,
  conflict_max_attempts, conflict_stage_ms, state, resume_state, attention_code, attention_note,
  pending_feedback, plan_correction_used, pull_number, pull_url, pull_head_sha, next_poll_at, created_at,
  updated_at, pull_draft, custom_instructions, merger_model, sync_mode, owner_device_id, owner_device_name,
  ownership_epoch, snapshot_version, synced_snapshot_version, legacy_free_text_redacted, remote_blob_sha,
  merger_effort, activity_finalized_at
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
DROP TABLE runners;

CREATE TABLE run_sessions_next (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer', 'resolver')),
  work_mode TEXT NOT NULL CHECK (work_mode IN ('github_managed', 'factory_managed')),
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
  pending_turn_id, provider_state, observed_at, read_marker, turn_ended_at, active, usage_source, ai_credits,
  premium_requests, created_at, updated_at, model_source
)
SELECT
  id, run_id, piece_id, role, work_mode, model, reasoning_effort, session_id, session_url, head_sha,
  pending_turn_id, provider_state, observed_at, read_marker, turn_ended_at, active, usage_source, ai_credits,
  premium_requests, created_at, updated_at, model_source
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

CREATE TABLE run_activity_events_next (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  session_row_id TEXT,
  runtime_source TEXT NOT NULL CHECK (runtime_source IN (
    'factory_managed', 'github_managed', 'engine'
  )),
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 256),
  source_version TEXT CHECK (source_version IS NULL OR length(source_version) <= 256),
  parent_event_id TEXT CHECK (parent_event_id IS NULL OR length(parent_event_id) <= 256),
  sdk_type TEXT NOT NULL CHECK (length(sdk_type) BETWEEN 1 AND 128),
  category TEXT NOT NULL CHECK (category IN (
    'lifecycle', 'tool', 'subagent', 'skill', 'message', 'reasoning',
    'permission', 'hook', 'mcp', 'context', 'usage', 'error', 'other'
  )),
  level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 5),
  status TEXT NOT NULL CHECK (status IN (
    'running', 'succeeded', 'failed', 'denied', 'cancelled', 'info'
  )),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(payload_json) <= 16384),
  occurred_at INTEGER NOT NULL
) STRICT;
INSERT INTO run_activity_events_next (
  seq, run_id, piece_id, session_row_id, runtime_source, event_id, source_version, parent_event_id, sdk_type,
  category, level, status, title, payload_json, occurred_at
)
SELECT
  seq, run_id, piece_id, session_row_id, runtime_source, event_id, source_version, parent_event_id, sdk_type,
  category, level, status, title, payload_json, occurred_at
FROM run_activity_events;
-- A pruned event may have a higher cursor than any remaining row.
UPDATE sqlite_sequence SET seq = (SELECT seq FROM sqlite_sequence WHERE name = 'run_activity_events')
  WHERE name = 'run_activity_events_next' AND EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'run_activity_events');
DROP TABLE run_activity_events;
ALTER TABLE run_activity_events_next RENAME TO run_activity_events;
CREATE INDEX run_activity_events_by_run
  ON run_activity_events(run_id, seq);
CREATE INDEX run_activity_events_by_run_level
  ON run_activity_events(run_id, level, seq);
CREATE INDEX run_activity_events_by_session
  ON run_activity_events(run_id, session_row_id, seq);
CREATE UNIQUE INDEX run_activity_events_dedup
  ON run_activity_events(run_id, source_version)
  WHERE source_version IS NOT NULL;
CREATE INDEX run_activity_events_prune
  ON run_activity_events(run_id, level)
  WHERE level >= 4;

CREATE TABLE job_records_next (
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
  skills_json TEXT NOT NULL CHECK (json_valid(skills_json) AND json(skills_json) = '[]'),
  mcp_servers_json TEXT NOT NULL CHECK (json_valid(mcp_servers_json) AND json(mcp_servers_json) = '[]'),
  output_policy TEXT NOT NULL CHECK (output_policy IN ('report_only', 'draft_issues', 'draft_pr')),
  created_at TEXT NOT NULL CHECK (length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK (length(updated_at) BETWEEN 20 AND 40),
  deleted_at TEXT CHECK (deleted_at IS NULL OR length(deleted_at) BETWEEN 20 AND 40),
  last_schedule_error_code TEXT CHECK (last_schedule_error_code IS NULL OR length(last_schedule_error_code) BETWEEN 1 AND 80),
  last_schedule_error_at TEXT CHECK (last_schedule_error_at IS NULL OR length(last_schedule_error_at) BETWEEN 20 AND 40),
  PRIMARY KEY (connection_id, job_id),
  CHECK ((status = 'deleted' AND deleted_at IS NOT NULL) OR (status <> 'deleted' AND deleted_at IS NULL)),
  CHECK (
    (last_schedule_error_code IS NULL AND last_schedule_error_at IS NULL)
    OR (last_schedule_error_code IS NOT NULL AND last_schedule_error_at IS NOT NULL)
  )
) STRICT;
INSERT INTO job_records_next (
  connection_id, user_id, job_id, blob_sha, name, description, status, current_version, cron, timezone,
  target_branch, model, reasoning_effort, runtime, skills_json, mcp_servers_json, output_policy, created_at,
  updated_at, deleted_at, last_schedule_error_code, last_schedule_error_at
)
SELECT
  connection_id, user_id, job_id, blob_sha, name, description, status, current_version, cron, timezone,
  target_branch, model, reasoning_effort, runtime, skills_json, mcp_servers_json, output_policy, created_at,
  updated_at, deleted_at, last_schedule_error_code, last_schedule_error_at
FROM job_records;
DROP TABLE job_records;
ALTER TABLE job_records_next RENAME TO job_records;

CREATE TABLE job_runs_next (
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
  scheduled_slot TEXT CHECK (scheduled_slot IS NULL OR length(scheduled_slot) BETWEEN 20 AND 40),
  version INTEGER NOT NULL CHECK (version >= 1),
  claimed_by_instance_id TEXT NOT NULL CHECK (length(claimed_by_instance_id) BETWEEN 1 AND 128),
  lease_expires_at TEXT NOT NULL CHECK (length(lease_expires_at) BETWEEN 20 AND 40),
  started_at TEXT NOT NULL CHECK (length(started_at) BETWEEN 20 AND 40),
  finished_at TEXT CHECK (finished_at IS NULL OR length(finished_at) BETWEEN 20 AND 40),
  duration_sec INTEGER NOT NULL DEFAULT 0 CHECK (duration_sec >= 0),
  runtime TEXT NOT NULL CHECK (runtime IN ('factory_managed', 'github_managed')),
  model TEXT NOT NULL CHECK (length(model) <= 128),
  reasoning_effort TEXT NOT NULL CHECK (reasoning_effort IN ('low', 'medium', 'high')),
  output_policy TEXT NOT NULL CHECK (output_policy IN ('report_only', 'draft_issues', 'draft_pr')),
  credits REAL CHECK (credits IS NULL OR credits >= 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('running', 'succeeded', 'needs_decision', 'failed')),
  summary TEXT NOT NULL CHECK (length(summary) <= 2000),
  error_detail TEXT CHECK (error_detail IS NULL OR length(error_detail) <= 4000),
  external_ref_json TEXT,
  input_snapshot_json TEXT,
  output_json TEXT,
  drafts_json TEXT NOT NULL,
  PRIMARY KEY (connection_id, job_id, run_key),
  CHECK ((trigger = 'schedule' AND scheduled_slot IS NOT NULL) OR (trigger = 'manual' AND scheduled_slot IS NULL))
) STRICT;
INSERT INTO job_runs_next (
  connection_id, job_id, run_key, blob_sha, run_number, trigger, scheduled_slot, version,
  claimed_by_instance_id, lease_expires_at, started_at, finished_at, duration_sec, runtime, model,
  reasoning_effort, output_policy, credits, outcome, summary, error_detail, external_ref_json,
  input_snapshot_json, output_json, drafts_json
)
SELECT
  connection_id, job_id, run_key, blob_sha, run_number, trigger, scheduled_slot, version,
  claimed_by_instance_id, lease_expires_at, started_at, finished_at, duration_sec, runtime, model,
  reasoning_effort, output_policy, credits, outcome, summary, error_detail, external_ref_json,
  input_snapshot_json, output_json, drafts_json
FROM job_runs;
DROP TABLE job_runs;
ALTER TABLE job_runs_next RENAME TO job_runs;
CREATE INDEX job_runs_active ON job_runs(outcome) WHERE outcome = 'running';

CREATE TABLE artifact_effects_next (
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
INSERT INTO artifact_effects_next (
  id, user_id, connection_id, scope_id, namespace, operation, request_id, branch_name, repository_path,
  display_name, mime_type, size_bytes, content_digest, host, reference_url, blob_sha, commit_sha, attempts,
  state, evidence_kind, evidence_provider_ref, evidence_path, evidence_blob_sha, evidence_commit_sha,
  evidence_observed_at, reserved_at, updated_at
)
SELECT
  id, user_id, connection_id, scope_id, namespace, operation, request_id, branch_name, repository_path,
  display_name, mime_type, size_bytes, content_digest, host, reference_url, blob_sha, commit_sha, attempts,
  state, evidence_kind, evidence_provider_ref, evidence_path, evidence_blob_sha, evidence_commit_sha,
  evidence_observed_at, reserved_at, updated_at
FROM artifact_effects;
DROP TABLE artifact_effects;
ALTER TABLE artifact_effects_next RENAME TO artifact_effects;
CREATE INDEX artifact_effects_unsettled
  ON artifact_effects(connection_id, state) WHERE state IN ('in_flight', 'uncertain');

CREATE TABLE mcp_servers_next (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin = 'owner'),
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  owner_plugin_id TEXT REFERENCES plugins(id) ON DELETE CASCADE
);
INSERT INTO mcp_servers_next (
  id, name, origin, archived_at, created_at, owner_plugin_id
)
SELECT
  id, name, origin, archived_at, created_at, owner_plugin_id
FROM mcp_servers;
DROP TABLE mcp_servers;
ALTER TABLE mcp_servers_next RENAME TO mcp_servers;
CREATE UNIQUE INDEX mcp_servers_unique_name ON mcp_servers (lower(name));
CREATE INDEX mcp_servers_by_owner_plugin ON mcp_servers (owner_plugin_id) WHERE owner_plugin_id IS NOT NULL;

CREATE TABLE mcp_server_versions_next (
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  transport TEXT NOT NULL CHECK (transport IN ('local', 'http', 'sse')),
  settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 600000),
  target TEXT NOT NULL,
  declared_tools_json TEXT NOT NULL CHECK (json_valid(declared_tools_json)),
  author TEXT NOT NULL,
  source_release TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, version)
);
INSERT INTO mcp_server_versions_next (
  server_id, version, transport, settings_json, timeout_ms, target, declared_tools_json, author,
  source_release, note, created_at
)
SELECT
  server_id, version, transport, settings_json, timeout_ms, target, declared_tools_json, author,
  source_release, note, created_at
FROM mcp_server_versions;
DROP TABLE mcp_server_versions;
ALTER TABLE mcp_server_versions_next RENAME TO mcp_server_versions;
CREATE TRIGGER mcp_server_versions_immutable BEFORE UPDATE ON mcp_server_versions
  BEGIN SELECT RAISE(ABORT, 'server versions are immutable'); END;

CREATE TABLE mcp_tool_listings_next (
  id TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  listed_version INTEGER NOT NULL,
  target TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source = 'listed'),
  tools_json TEXT NOT NULL CHECK (json_valid(tools_json)),
  listed_at INTEGER NOT NULL,
  accepted_at INTEGER,
  FOREIGN KEY (server_id, listed_version) REFERENCES mcp_server_versions(server_id, version) ON DELETE CASCADE
);
INSERT INTO mcp_tool_listings_next (
  id, server_id, listed_version, target, source, tools_json, listed_at, accepted_at
)
SELECT
  id, server_id, listed_version, target, source, tools_json, listed_at, accepted_at
FROM mcp_tool_listings;
DROP TABLE mcp_tool_listings;
ALTER TABLE mcp_tool_listings_next RENAME TO mcp_tool_listings;
CREATE INDEX mcp_tool_listings_by_version ON mcp_tool_listings (server_id, listed_version);
