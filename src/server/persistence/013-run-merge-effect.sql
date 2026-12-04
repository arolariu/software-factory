CREATE TABLE run_effects_next (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue',
    'add_dependency', 'post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run', 'mark_ready',
    'merge_pull')),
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
