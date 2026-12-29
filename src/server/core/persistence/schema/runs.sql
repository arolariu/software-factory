-- Runs from plan to merge: their pieces, sessions, reviews, writes, costs and activity.

CREATE TABLE run_defaults (
  user_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  work_mode TEXT CHECK (work_mode IS NULL OR work_mode IN ('github_managed', 'factory_managed')),
  planner_model TEXT CHECK (planner_model IS NULL OR length(planner_model) BETWEEN 1 AND 128),
  implementer_model TEXT CHECK (implementer_model IS NULL OR length(implementer_model) BETWEEN 1 AND 128),
  reviewer_model TEXT CHECK (reviewer_model IS NULL OR length(reviewer_model) BETWEEN 1 AND 128),
  updated_at INTEGER NOT NULL,
  merger_model TEXT CHECK (merger_model IS NULL OR length(merger_model) BETWEEN 1 AND 128)
) STRICT;

CREATE TABLE runs (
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
  terminal INTEGER NOT NULL GENERATED ALWAYS AS (state IN ('completed', 'rejected', 'stopped', 'failed')) VIRTUAL,
  planning_base_json TEXT CHECK (planning_base_json IS NULL OR
    (json_valid(planning_base_json) AND length(planning_base_json) <= 4096)),
  CHECK ((pull_number IS NULL) = (pull_url IS NULL) AND (pull_number IS NULL) = (pull_head_sha IS NULL))
) STRICT;
CREATE UNIQUE INDEX one_active_run_per_issue ON runs(repo_id, work_item_key)
  WHERE sync_mode = 'owned' AND terminal = 0 AND state <> 'stopping';
CREATE INDEX runs_by_connection ON runs(connection_id, created_at DESC, id);
CREATE INDEX runs_due ON runs(next_poll_at)
  WHERE sync_mode = 'owned' AND terminal = 0;
CREATE INDEX runs_insights_scope ON runs(requester_id, connection_id, repo_id, id);
CREATE INDEX runs_pending_activity_finalization ON runs(updated_at) WHERE activity_finalized_at IS NULL AND terminal = 1;

CREATE TABLE run_plan_revisions (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 3),
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json) AND length(plan_json) <= 40000),
  head_sha TEXT,
  outside_files INTEGER CHECK (outside_files IS NULL OR outside_files >= 0),
  decision TEXT CHECK (decision IS NULL OR decision IN ('approve', 'request_changes', 'reject')),
  feedback TEXT CHECK (feedback IS NULL OR length(feedback) BETWEEN 1 AND 4000),
  decided_at INTEGER,
  created_at INTEGER NOT NULL,
  schema_version INTEGER GENERATED ALWAYS AS (plan_json ->> '$.schemaVersion') VIRTUAL,
  PRIMARY KEY (run_id, revision),
  CHECK ((head_sha IS NULL) = (outside_files IS NULL)),
  CHECK ((decision IS NULL) = (decided_at IS NULL)),
  CHECK (feedback IS NULL OR decision = 'request_changes')
) STRICT;
CREATE UNIQUE INDEX one_approved_revision ON run_plan_revisions(run_id) WHERE decision = 'approve';

CREATE TABLE run_pieces (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT NOT NULL CHECK (length(piece_id) BETWEEN 1 AND 32),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 6),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 2000),
  state TEXT NOT NULL CHECK (state IN ('pending', 'filed', 'blocked', 'implementing', 'in_review', 'revising',
    'ready', 'merged', 'closed', 'failed', 'needs_recovery', 'skipped')),
  blocker TEXT CHECK (blocker IS NULL OR blocker IN ('implementer_failed', 'agent_waiting', 'reviewer_failed',
    'effect_uncertain', 'prerequisite_closed', 'workflow_approval', 'deployment_approval')),
  issue_number INTEGER CHECK (issue_number IS NULL OR issue_number > 0),
  issue_id TEXT,
  issue_url TEXT,
  pr_number INTEGER CHECK (pr_number IS NULL OR pr_number > 0),
  pr_url TEXT,
  head_sha TEXT,
  head_ref TEXT,
  rounds_used INTEGER NOT NULL DEFAULT 0 CHECK (rounds_used BETWEEN 0 AND 2),
  open_findings INTEGER CHECK (open_findings IS NULL OR open_findings >= 0),
  checks TEXT CHECK (checks IS NULL OR checks IN ('awaiting_approval', 'none', 'pending', 'passed', 'failed')),
  checks_passed INTEGER CHECK (checks_passed IS NULL OR checks_passed >= 0),
  checks_total INTEGER CHECK (checks_total IS NULL OR checks_total >= 0),
  checks_wait_started_at INTEGER,
  assigned_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  retry_guidance TEXT CHECK (retry_guidance IS NULL OR length(retry_guidance) BETWEEN 1 AND 4000),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, piece_id),
  UNIQUE (run_id, ordinal),
  CHECK ((issue_number IS NULL) = (issue_id IS NULL)),
  CHECK ((pr_number IS NULL) = (head_sha IS NULL)),
  CHECK ((checks_passed IS NULL) = (checks_total IS NULL))
) STRICT;

-- A dependency can name a piece that doesn't exist, and a pull request can appear twice: another installation can publish both.
CREATE TABLE run_piece_checks (
  run_id TEXT NOT NULL,
  piece_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (run_id, piece_id, ordinal),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE run_piece_dependencies (
  run_id TEXT NOT NULL,
  piece_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  depends_on_piece_id TEXT NOT NULL,
  PRIMARY KEY (run_id, piece_id, ordinal),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE run_piece_closed_pulls (
  run_id TEXT NOT NULL,
  piece_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  number INTEGER NOT NULL,
  url TEXT NOT NULL,
  PRIMARY KEY (run_id, piece_id, ordinal),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

-- The order of insertion decides between rows with the same time, so it is a column of its own.
CREATE TABLE run_sessions (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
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
CREATE UNIQUE INDEX one_active_implementer ON run_sessions(run_id, piece_id) WHERE role = 'implementer' AND active = 1;
CREATE UNIQUE INDEX one_active_planner ON run_sessions(run_id) WHERE role = 'planner' AND active = 1;
CREATE UNIQUE INDEX one_active_resolver ON run_sessions(run_id) WHERE role = 'resolver' AND active = 1;
CREATE UNIQUE INDEX one_active_reviewer ON run_sessions(run_id, piece_id, head_sha) WHERE role = 'reviewer' AND active = 1;
CREATE UNIQUE INDEX run_session_ids ON run_sessions(session_id)
  WHERE session_id IS NOT NULL AND work_mode = 'factory_managed';
CREATE UNIQUE INDEX run_session_run_identity ON run_sessions(run_id, id);
CREATE INDEX run_sessions_insights_order ON run_sessions(run_id, created_at);
CREATE INDEX run_sessions_insights_scope ON run_sessions(run_id, coalesce(observed_at, updated_at));
CREATE INDEX run_sessions_insights_window ON run_sessions(coalesce(observed_at, updated_at), run_id);

CREATE TABLE run_review_rounds (
  run_id TEXT NOT NULL,
  piece_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  head_sha TEXT NOT NULL,
  reviewer_session TEXT NOT NULL REFERENCES run_sessions(id),
  state TEXT NOT NULL CHECK (state IN ('reviewing', 'posted', 'followed_up', 'concluded', 'discarded', 'failed')),
  counted INTEGER NOT NULL DEFAULT 0 CHECK (counted IN (0, 1)),
  verdict_json TEXT CHECK (verdict_json IS NULL OR (json_valid(verdict_json) AND length(verdict_json) <= 40000)),
  comment_id TEXT,
  follow_up_ref TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  api_review_status TEXT CHECK (api_review_status IS NULL OR api_review_status IN ('pending', 'completed', 'skipped')),
  api_review_head_sha TEXT,
  api_review_provider_ref TEXT,
  api_review_requested_at INTEGER,
  api_review_completed_at INTEGER,
  api_review_reason TEXT CHECK (api_review_reason IS NULL OR length(api_review_reason) BETWEEN 1 AND 80),
  api_review_finding_count INTEGER CHECK (api_review_finding_count IS NULL OR api_review_finding_count >= 0),
  schema_version INTEGER GENERATED ALWAYS AS (verdict_json ->> '$.schemaVersion') VIRTUAL,
  has_criteria_checks INTEGER NOT NULL GENERATED ALWAYS AS (verdict_json ->> '$.criteriaChecks' IS NOT NULL) VIRTUAL,
  PRIMARY KEY (run_id, piece_id, attempt),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX run_review_rounds_by_reviewer ON run_review_rounds(reviewer_session);

CREATE TABLE run_conflict_stages (
  run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('skipped', 'running', 'resolved', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
  expected_base_sha TEXT CHECK (expected_base_sha IS NULL OR length(expected_base_sha) BETWEEN 1 AND 200),
  expected_head_sha TEXT NOT NULL CHECK (length(expected_head_sha) BETWEEN 1 AND 200),
  started_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL CHECK (deadline_at >= started_at),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  manual_recheck INTEGER NOT NULL DEFAULT 0 CHECK (manual_recheck IN (0, 1)),
  updated_at INTEGER NOT NULL,
  test_merge_base_sha TEXT CHECK (test_merge_base_sha IS NULL OR length(test_merge_base_sha) BETWEEN 1 AND 200),
  test_merge_sha TEXT CHECK (test_merge_sha IS NULL OR length(test_merge_sha) BETWEEN 1 AND 200),
  CHECK (attempts <= max_attempts),
  CHECK ((outcome = 'failed') = (problem_code IS NOT NULL))
) STRICT;

CREATE TABLE run_conflict_attempts (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  trigger TEXT NOT NULL CHECK (trigger IN ('automatic', 'owner')),
  guidance TEXT CHECK (guidance IS NULL OR length(guidance) BETWEEN 1 AND 4000),
  merger_model TEXT NOT NULL CHECK (length(merger_model) BETWEEN 1 AND 128),
  observed_model TEXT CHECK (observed_model IS NULL OR length(observed_model) BETWEEN 1 AND 128),
  expected_base_sha TEXT CHECK (expected_base_sha IS NULL OR length(expected_base_sha) BETWEEN 1 AND 200),
  expected_head_sha TEXT NOT NULL CHECK (length(expected_head_sha) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK (state IN ('requested', 'running', 'completed')),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('resolved', 'failed')),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  problem_note TEXT CHECK (problem_note IS NULL OR length(problem_note) <= 4000),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, attempt),
  CHECK ((state = 'completed') = (outcome IS NOT NULL)),
  CHECK ((outcome = 'failed') OR (problem_code IS NULL AND problem_note IS NULL))
) STRICT;

CREATE TABLE run_requests (
  requester_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('start', 'plan_decision', 'action', 'stop', 'takeover')),
  fingerprint TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (requester_id, request_id)
) STRICT;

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

CREATE TABLE run_effects (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run',
    'request_copilot_review', 'mark_ready', 'merge_pull', 'push_branch', 'create_pull', 'update_pull_body')),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'in_flight', 'confirmed', 'uncertain', 'failed')),
  provider_ref TEXT CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  reserved_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (run_id, kind, subject),
  CHECK ((state = 'confirmed') = (provider_ref IS NOT NULL))
) STRICT;
CREATE INDEX run_effects_unsettled ON run_effects(run_id) WHERE state IN ('in_flight', 'uncertain', 'failed');
CREATE TRIGGER run_effects_confirmed_final BEFORE UPDATE ON run_effects WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;

CREATE TABLE run_activity (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('state', 'effect', 'turn_started', 'turn_ended', 'tool', 'note')),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  occurred_at INTEGER NOT NULL
) STRICT;
CREATE INDEX run_activity_by_run ON run_activity(run_id, id DESC);

CREATE TABLE run_activity_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  session_row_id TEXT,
  runtime_source TEXT NOT NULL CHECK (runtime_source IN ('factory_managed', 'github_managed', 'engine')),
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 256),
  source_version TEXT CHECK (source_version IS NULL OR length(source_version) <= 256),
  parent_event_id TEXT CHECK (parent_event_id IS NULL OR length(parent_event_id) <= 256),
  sdk_type TEXT NOT NULL CHECK (length(sdk_type) BETWEEN 1 AND 128),
  category TEXT NOT NULL CHECK (category IN (
    'lifecycle', 'tool', 'subagent', 'skill', 'message', 'reasoning',
    'permission', 'hook', 'mcp', 'context', 'usage', 'error', 'other'
  )),
  level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 5),
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'denied', 'cancelled', 'info')),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(payload_json) <= 16384),
  occurred_at INTEGER NOT NULL,
  tool_name TEXT GENERATED ALWAYS AS (payload_json ->> '$.toolName') VIRTUAL
) STRICT;
CREATE INDEX run_activity_events_by_run ON run_activity_events(run_id, seq);
CREATE INDEX run_activity_events_by_run_level ON run_activity_events(run_id, level, seq);
CREATE INDEX run_activity_events_by_session ON run_activity_events(run_id, session_row_id, seq);
CREATE UNIQUE INDEX run_activity_events_dedup
  ON run_activity_events(run_id, source_version)
  WHERE source_version IS NOT NULL;

CREATE TABLE run_cost_checkpoints (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (stage IN ('planning', 'implementation', 'review', 'merge_conflict_solving')),
  run_session_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('tasks_api', 'sdk')),
  source_id TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 200),
  ai_credits REAL CHECK (ai_credits IS NULL OR ai_credits >= 0),
  premium_requests REAL CHECK (premium_requests IS NULL OR premium_requests >= 0),
  source_ai_credits REAL CHECK (source_ai_credits IS NULL OR source_ai_credits >= 0),
  source_premium_requests REAL CHECK (source_premium_requests IS NULL OR source_premium_requests >= 0),
  observation_marker INTEGER NOT NULL CHECK (observation_marker >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, stage, run_session_id, source, source_id),
  FOREIGN KEY (run_id, run_session_id) REFERENCES run_sessions(run_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX run_cost_checkpoints_by_session ON run_cost_checkpoints(run_id, run_session_id);

CREATE TABLE run_workspaces (
  run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  branch_name TEXT NOT NULL CHECK (length(branch_name) BETWEEN 1 AND 200),
  workspace_path TEXT NOT NULL CHECK (length(workspace_path) BETWEEN 1 AND 256),
  base_sha TEXT CHECK (base_sha IS NULL OR length(base_sha) BETWEEN 40 AND 64),
  head_sha TEXT CHECK (head_sha IS NULL OR length(head_sha) BETWEEN 40 AND 64),
  pushed_sha TEXT CHECK (pushed_sha IS NULL OR length(pushed_sha) BETWEEN 40 AND 64),
  state TEXT NOT NULL CHECK (state IN ('provisioning', 'ready', 'busy', 'retained', 'cleaned')),
  retain_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE run_local_turns (
  seq INTEGER PRIMARY KEY,
  session_row_id TEXT NOT NULL UNIQUE REFERENCES run_sessions(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  pass_kind TEXT NOT NULL CHECK (pass_kind IN ('planner_initial', 'planner_revise', 'planner_fix', 'planner_replan',
    'implement_piece', 'review_piece', 'fix_piece', 'resolve_conflicts', 'fix_visual_evidence')),
  base_sha TEXT NOT NULL CHECK (length(base_sha) BETWEEN 40 AND 64),
  result_sha TEXT CHECK (result_sha IS NULL OR length(result_sha) BETWEEN 40 AND 64),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'aborted', 'timed_out')),
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) BETWEEN 1 AND 80),
  error_note TEXT CHECK (error_note IS NULL OR length(error_note) <= 2000),
  started_at INTEGER,
  ended_at INTEGER,
  heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  failure_category TEXT CHECK (failure_category IS NULL OR failure_category IN (
    'startup', 'auth', 'timeout', 'stalled', 'process_exit',
    'tool_error', 'permission_denied', 'validation', 'interrupted', 'unknown'
  )),
  error_detail TEXT CHECK (error_detail IS NULL OR length(error_detail) <= 2000),
  exit_code INTEGER,
  exit_signal TEXT CHECK (exit_signal IS NULL OR length(exit_signal) <= 32),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  tool_call_count INTEGER NOT NULL DEFAULT 0 CHECK (tool_call_count >= 0),
  failed_tool_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_tool_count >= 0),
  prompt_summary TEXT CHECK (prompt_summary IS NULL OR length(prompt_summary) <= 500),
  last_output_excerpt TEXT CHECK (last_output_excerpt IS NULL OR length(last_output_excerpt) <= 1000),
  agent_package TEXT CHECK (agent_package IS NULL OR length(agent_package) BETWEEN 1 AND 64),
  agent_name TEXT CHECK (agent_name IS NULL OR length(agent_name) BETWEEN 1 AND 64)
) STRICT;
CREATE INDEX run_local_turns_active ON run_local_turns(run_id) WHERE status IN ('queued', 'running');

CREATE TABLE run_local_turn_statuses (
  session_row_id TEXT NOT NULL REFERENCES run_local_turns(session_row_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  status TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY (session_row_id, ordinal)
) STRICT, WITHOUT ROWID;

CREATE TABLE run_local_turn_assets (
  session_row_id TEXT NOT NULL REFERENCES run_local_turns(session_row_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('skill', 'script')),
  ordinal INTEGER NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (session_row_id, kind, ordinal)
) STRICT, WITHOUT ROWID;
CREATE TABLE run_local_history (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  path TEXT NOT NULL CHECK (path GLOB 'history/' || run_id || '/*'),
  bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND 524288 AND json_valid(CAST(bytes AS TEXT))),
  PRIMARY KEY (run_id,path)
) STRICT;

-- A snapshot of a run contains these tables. Any change to them, except a time alone, marks a run that this installation
-- owns, so that it is published again. Statements that change "runs" itself raise the version themselves.
CREATE TRIGGER snapshot_run_plan_revisions_insert AFTER INSERT ON run_plan_revisions
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_plan_revisions_update AFTER UPDATE ON run_plan_revisions
  WHEN (
    OLD.revision, OLD.plan_json, OLD.head_sha, OLD.outside_files, OLD.decision, OLD.feedback, OLD.decided_at,
    OLD.created_at
  ) IS NOT (
    NEW.revision, NEW.plan_json, NEW.head_sha, NEW.outside_files, NEW.decision, NEW.feedback, NEW.decided_at,
    NEW.created_at
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_plan_revisions_delete AFTER DELETE ON run_plan_revisions
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_pieces_insert AFTER INSERT ON run_pieces
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_pieces_update AFTER UPDATE ON run_pieces
  WHEN (
    OLD.piece_id, OLD.ordinal, OLD.title, OLD.scope, OLD.state, OLD.blocker, OLD.issue_number, OLD.issue_id,
    OLD.issue_url, OLD.pr_number, OLD.pr_url, OLD.head_sha, OLD.head_ref, OLD.rounds_used, OLD.open_findings,
    OLD.checks, OLD.checks_passed, OLD.checks_total, OLD.checks_wait_started_at, OLD.assigned_at, OLD.attempts,
    OLD.retry_guidance
  ) IS NOT (
    NEW.piece_id, NEW.ordinal, NEW.title, NEW.scope, NEW.state, NEW.blocker, NEW.issue_number, NEW.issue_id,
    NEW.issue_url, NEW.pr_number, NEW.pr_url, NEW.head_sha, NEW.head_ref, NEW.rounds_used, NEW.open_findings,
    NEW.checks, NEW.checks_passed, NEW.checks_total, NEW.checks_wait_started_at, NEW.assigned_at, NEW.attempts,
    NEW.retry_guidance
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_pieces_delete AFTER DELETE ON run_pieces
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_checks_insert AFTER INSERT ON run_piece_checks
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_checks_update AFTER UPDATE ON run_piece_checks
  WHEN (OLD.piece_id, OLD.ordinal, OLD.text) IS NOT (NEW.piece_id, NEW.ordinal, NEW.text)
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_checks_delete AFTER DELETE ON run_piece_checks
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_dependencies_insert AFTER INSERT ON run_piece_dependencies
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_dependencies_update AFTER UPDATE ON run_piece_dependencies
  WHEN (
    OLD.piece_id, OLD.ordinal, OLD.depends_on_piece_id
  ) IS NOT (
    NEW.piece_id, NEW.ordinal, NEW.depends_on_piece_id
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_dependencies_delete AFTER DELETE ON run_piece_dependencies
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_closed_pulls_insert AFTER INSERT ON run_piece_closed_pulls
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_closed_pulls_update AFTER UPDATE ON run_piece_closed_pulls
  WHEN (OLD.piece_id, OLD.ordinal, OLD.number, OLD.url) IS NOT (NEW.piece_id, NEW.ordinal, NEW.number, NEW.url)
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_closed_pulls_delete AFTER DELETE ON run_piece_closed_pulls
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_sessions_insert AFTER INSERT ON run_sessions
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_sessions_update AFTER UPDATE ON run_sessions
  WHEN (
    OLD.id, OLD.piece_id, OLD.role, OLD.work_mode, OLD.model, OLD.reasoning_effort, OLD.session_id, OLD.session_url,
    OLD.head_sha, OLD.pending_turn_id, OLD.provider_state, OLD.read_marker, OLD.turn_ended_at, OLD.active,
    OLD.usage_source, OLD.ai_credits, OLD.premium_requests, OLD.created_at, OLD.model_source
  ) IS NOT (
    NEW.id, NEW.piece_id, NEW.role, NEW.work_mode, NEW.model, NEW.reasoning_effort, NEW.session_id, NEW.session_url,
    NEW.head_sha, NEW.pending_turn_id, NEW.provider_state, NEW.read_marker, NEW.turn_ended_at, NEW.active,
    NEW.usage_source, NEW.ai_credits, NEW.premium_requests, NEW.created_at, NEW.model_source
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_sessions_delete AFTER DELETE ON run_sessions
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_review_rounds_insert AFTER INSERT ON run_review_rounds
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_review_rounds_update AFTER UPDATE ON run_review_rounds
  WHEN (
    OLD.piece_id, OLD.attempt, OLD.head_sha, OLD.reviewer_session, OLD.state, OLD.counted, OLD.verdict_json,
    OLD.comment_id, OLD.follow_up_ref, OLD.created_at, OLD.api_review_status, OLD.api_review_head_sha,
    OLD.api_review_provider_ref, OLD.api_review_requested_at, OLD.api_review_completed_at, OLD.api_review_reason,
    OLD.api_review_finding_count
  ) IS NOT (
    NEW.piece_id, NEW.attempt, NEW.head_sha, NEW.reviewer_session, NEW.state, NEW.counted, NEW.verdict_json,
    NEW.comment_id, NEW.follow_up_ref, NEW.created_at, NEW.api_review_status, NEW.api_review_head_sha,
    NEW.api_review_provider_ref, NEW.api_review_requested_at, NEW.api_review_completed_at, NEW.api_review_reason,
    NEW.api_review_finding_count
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_review_rounds_delete AFTER DELETE ON run_review_rounds
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_cost_checkpoints_insert AFTER INSERT ON run_cost_checkpoints
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_cost_checkpoints_update AFTER UPDATE ON run_cost_checkpoints
  WHEN (
    OLD.stage, OLD.run_session_id, OLD.source, OLD.source_id, OLD.ai_credits, OLD.premium_requests,
    OLD.source_ai_credits, OLD.source_premium_requests, OLD.observation_marker, OLD.created_at
  ) IS NOT (
    NEW.stage, NEW.run_session_id, NEW.source, NEW.source_id, NEW.ai_credits, NEW.premium_requests,
    NEW.source_ai_credits, NEW.source_premium_requests, NEW.observation_marker, NEW.created_at
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_cost_checkpoints_delete AFTER DELETE ON run_cost_checkpoints
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_stages_insert AFTER INSERT ON run_conflict_stages
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_stages_update AFTER UPDATE ON run_conflict_stages
  WHEN (
    OLD.outcome, OLD.attempts, OLD.max_attempts, OLD.expected_base_sha, OLD.expected_head_sha, OLD.started_at,
    OLD.deadline_at, OLD.problem_code, OLD.manual_recheck, OLD.test_merge_base_sha, OLD.test_merge_sha
  ) IS NOT (
    NEW.outcome, NEW.attempts, NEW.max_attempts, NEW.expected_base_sha, NEW.expected_head_sha, NEW.started_at,
    NEW.deadline_at, NEW.problem_code, NEW.manual_recheck, NEW.test_merge_base_sha, NEW.test_merge_sha
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_stages_delete AFTER DELETE ON run_conflict_stages
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_attempts_insert AFTER INSERT ON run_conflict_attempts
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_attempts_update AFTER UPDATE ON run_conflict_attempts
  WHEN (
    OLD.attempt, OLD.trigger, OLD.guidance, OLD.merger_model, OLD.observed_model, OLD.expected_base_sha,
    OLD.expected_head_sha, OLD.state, OLD.outcome, OLD.problem_code, OLD.problem_note, OLD.created_at
  ) IS NOT (
    NEW.attempt, NEW.trigger, NEW.guidance, NEW.merger_model, NEW.observed_model, NEW.expected_base_sha,
    NEW.expected_head_sha, NEW.state, NEW.outcome, NEW.problem_code, NEW.problem_note, NEW.created_at
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_attempts_delete AFTER DELETE ON run_conflict_attempts
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_effects_insert AFTER INSERT ON run_effects
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_effects_update AFTER UPDATE ON run_effects
  WHEN (
    OLD.id, OLD.piece_id, OLD.kind, OLD.subject, OLD.state, OLD.provider_ref, OLD.problem_code, OLD.attempts,
    OLD.reserved_at
  ) IS NOT (
    NEW.id, NEW.piece_id, NEW.kind, NEW.subject, NEW.state, NEW.provider_ref, NEW.problem_code, NEW.attempts,
    NEW.reserved_at
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_effects_delete AFTER DELETE ON run_effects
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_activity_insert AFTER INSERT ON run_activity
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_activity_update AFTER UPDATE ON run_activity
  WHEN (
    OLD.piece_id, OLD.kind, OLD.label, OLD.occurred_at
  ) IS NOT (
    NEW.piece_id, NEW.kind, NEW.label, NEW.occurred_at
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_activity_delete AFTER DELETE ON run_activity
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
