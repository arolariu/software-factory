CREATE TABLE run_effects_next (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue',
    'add_dependency', 'post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run',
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

INSERT INTO run_effects_next (id, run_id, piece_id, kind, subject, state, provider_ref, problem_code,
  connection_generation, attempts, reserved_at, updated_at)
SELECT id, run_id, piece_id, kind, subject, state, provider_ref, problem_code,
  connection_generation, attempts, reserved_at, updated_at
FROM run_effects;

DROP TABLE run_effects;
ALTER TABLE run_effects_next RENAME TO run_effects;
CREATE INDEX run_effects_unsettled ON run_effects(run_id) WHERE state IN ('in_flight', 'uncertain', 'failed');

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
  session_row_id TEXT NOT NULL PRIMARY KEY REFERENCES run_sessions(id) ON DELETE CASCADE,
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
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX run_local_turns_active ON run_local_turns(run_id) WHERE status IN ('queued', 'running');

ALTER TABLE runs ADD COLUMN merger_effort TEXT CHECK (merger_effort IS NULL OR length(merger_effort) BETWEEN 1 AND 32);
