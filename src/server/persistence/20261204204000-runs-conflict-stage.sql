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
  CHECK ((pull_number IS NULL) = (pull_url IS NULL) AND (pull_number IS NULL) = (pull_head_sha IS NULL))
) STRICT;

INSERT INTO runs_next (id, requester_id, connection_id, repo_id, identity_id, connection_generation,
  copilot_account_id, repo_owner, repo_name, provider_repo_id, default_branch, requester_login, requester_github_id,
  work_item_key, parent_issue_number, title, issue_url, work_mode, planner_model, planner_effort, implementer_model,
  implementer_effort, reviewer_model, reviewer_effort, reviewer_same_family, state, resume_state, attention_code,
  attention_note, pending_feedback, plan_correction_used, pull_number, pull_url, pull_head_sha, next_poll_at, created_at,
  updated_at)
SELECT id, requester_id, connection_id, repo_id, identity_id, connection_generation,
  copilot_account_id, repo_owner, repo_name, provider_repo_id, default_branch, requester_login, requester_github_id,
  work_item_key, parent_issue_number, title, issue_url, work_mode, planner_model, planner_effort, implementer_model,
  implementer_effort, reviewer_model, reviewer_effort, reviewer_same_family, state, resume_state, attention_code,
  attention_note, pending_feedback, plan_correction_used, pull_number, pull_url, pull_head_sha, next_poll_at, created_at,
  updated_at
FROM runs;

DROP TABLE runs;
ALTER TABLE runs_next RENAME TO runs;
CREATE UNIQUE INDEX one_active_run_per_issue ON runs(repo_id, work_item_key)
  WHERE state NOT IN ('completed', 'rejected', 'stopped', 'failed');
CREATE INDEX runs_due ON runs(next_poll_at) WHERE state NOT IN ('completed', 'rejected', 'stopped', 'failed');
CREATE INDEX runs_by_connection ON runs(connection_id, created_at DESC, id);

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
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id),
  CHECK ((role IN ('planner', 'resolver')) = (piece_id IS NULL)),
  CHECK ((usage_source IS NULL) = (ai_credits IS NULL AND premium_requests IS NULL))
) STRICT;

INSERT INTO run_sessions_next
SELECT * FROM run_sessions;

DROP TABLE run_sessions;
ALTER TABLE run_sessions_next RENAME TO run_sessions;
CREATE UNIQUE INDEX run_session_ids ON run_sessions(session_id)
  WHERE session_id IS NOT NULL AND work_mode = 'factory_managed';
CREATE UNIQUE INDEX one_active_planner ON run_sessions(run_id) WHERE role = 'planner' AND active = 1;
CREATE UNIQUE INDEX one_active_implementer ON run_sessions(run_id, piece_id) WHERE role = 'implementer' AND active = 1;
CREATE UNIQUE INDEX one_active_reviewer ON run_sessions(run_id, piece_id, head_sha) WHERE role = 'reviewer' AND active = 1;
CREATE UNIQUE INDEX one_active_resolver ON run_sessions(run_id) WHERE role = 'resolver' AND active = 1;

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
  CHECK (attempts <= max_attempts),
  CHECK ((outcome = 'failed') = (problem_code IS NOT NULL))
) STRICT;

UPDATE runs
SET state = 'needs_attention',
  resume_state = 'ready_for_review',
  attention_code = 'PULL_HEAD_INVALID',
  attention_note = 'The recorded pull-request head SHA is missing or invalid; verify the pull request before retrying.',
  next_poll_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
  updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE state = 'ready_for_review'
  AND work_mode = 'github_managed'
  AND (pull_head_sha IS NULL OR length(pull_head_sha) NOT BETWEEN 1 AND 200);

INSERT INTO run_activity (run_id, piece_id, kind, label, occurred_at)
SELECT id, NULL, 'state', 'Needs attention: invalid pull head SHA', updated_at
FROM runs
WHERE state = 'needs_attention'
  AND work_mode = 'github_managed'
  AND attention_code = 'PULL_HEAD_INVALID';

INSERT INTO run_conflict_stages
  (run_id, outcome, attempts, max_attempts, expected_base_sha, expected_head_sha,
    started_at, deadline_at, problem_code, manual_recheck, updated_at)
SELECT id, 'running', 0, conflict_max_attempts, NULL, pull_head_sha,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000,
  (CAST(strftime('%s', 'now') AS INTEGER) * 1000) + conflict_stage_ms,
  NULL, 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM runs
WHERE state = 'ready_for_review'
  AND work_mode = 'github_managed'
  AND length(pull_head_sha) BETWEEN 1 AND 200;

UPDATE runs
SET state = 'resolving_conflicts',
  next_poll_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
  updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE state = 'ready_for_review'
  AND work_mode = 'github_managed'
  AND length(pull_head_sha) BETWEEN 1 AND 200;

INSERT INTO run_activity (run_id, piece_id, kind, label, occurred_at)
SELECT id, NULL, 'state', 'Resolving conflicts', updated_at
FROM runs
WHERE state = 'resolving_conflicts'
  AND work_mode = 'github_managed'
  AND length(pull_head_sha) BETWEEN 1 AND 200;
