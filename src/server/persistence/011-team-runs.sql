ALTER TABLE management_settings ADD COLUMN team_runs TEXT NOT NULL DEFAULT 'all'
  CHECK (team_runs IN ('off', 'factory_managed', 'all'));

CREATE TABLE run_defaults (
  user_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  work_mode TEXT CHECK (work_mode IS NULL OR work_mode IN ('github_managed', 'factory_managed')),
  planner_model TEXT CHECK (planner_model IS NULL OR length(planner_model) BETWEEN 1 AND 128),
  implementer_model TEXT CHECK (implementer_model IS NULL OR length(implementer_model) BETWEEN 1 AND 128),
  reviewer_model TEXT CHECK (reviewer_model IS NULL OR length(reviewer_model) BETWEEN 1 AND 128),
  updated_at INTEGER NOT NULL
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
  state TEXT NOT NULL CHECK (state IN ('planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge',
    'ready_for_review', 'completed', 'needs_attention', 'needs_auth', 'needs_recovery', 'stopping', 'rejected',
    'stopped', 'failed')),
  resume_state TEXT CHECK (resume_state IS NULL OR resume_state IN ('planning', 'awaiting_approval', 'filing',
    'working', 'waiting_for_merge', 'ready_for_review', 'stopping')),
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
CREATE UNIQUE INDEX one_active_run_per_issue ON runs(repo_id, work_item_key)
  WHERE state NOT IN ('completed', 'rejected', 'stopped', 'failed');
CREATE INDEX runs_due ON runs(next_poll_at) WHERE state NOT IN ('completed', 'rejected', 'stopped', 'failed');
CREATE INDEX runs_by_connection ON runs(connection_id, created_at DESC, id);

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
  acceptance_checks TEXT NOT NULL CHECK (json_valid(acceptance_checks)),
  depends_on TEXT NOT NULL CHECK (json_valid(depends_on)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'filed', 'blocked', 'implementing', 'in_review', 'revising',
    'ready', 'merged', 'closed', 'failed', 'needs_recovery')),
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
  closed_prs TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(closed_prs) AND json_type(closed_prs) = 'array'),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, piece_id),
  UNIQUE (run_id, ordinal),
  CHECK ((issue_number IS NULL) = (issue_id IS NULL)),
  CHECK ((pr_number IS NULL) = (head_sha IS NULL)),
  CHECK ((checks_passed IS NULL) = (checks_total IS NULL))
) STRICT;

CREATE TABLE run_sessions (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer')),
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
  CHECK ((role = 'planner') = (piece_id IS NULL)),
  CHECK ((usage_source IS NULL) = (ai_credits IS NULL AND premium_requests IS NULL))
) STRICT;
CREATE UNIQUE INDEX run_session_ids ON run_sessions(session_id)
  WHERE session_id IS NOT NULL AND work_mode = 'factory_managed';
CREATE UNIQUE INDEX one_active_planner ON run_sessions(run_id) WHERE role = 'planner' AND active = 1;
CREATE UNIQUE INDEX one_active_implementer ON run_sessions(run_id, piece_id) WHERE role = 'implementer' AND active = 1;
CREATE UNIQUE INDEX one_active_reviewer ON run_sessions(run_id, piece_id, head_sha) WHERE role = 'reviewer' AND active = 1;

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
  PRIMARY KEY (run_id, piece_id, attempt),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE run_effects (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue',
    'add_dependency', 'post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run', 'mark_ready')),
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

CREATE TABLE run_requests (
  requester_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('start', 'plan_decision', 'action', 'stop')),
  fingerprint TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (requester_id, request_id)
) STRICT;

CREATE TABLE run_activity (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('state', 'effect', 'turn_started', 'turn_ended', 'tool', 'note')),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  occurred_at INTEGER NOT NULL
) STRICT;
CREATE INDEX run_activity_by_run ON run_activity(run_id, id DESC);
