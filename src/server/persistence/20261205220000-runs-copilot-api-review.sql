ALTER TABLE run_review_rounds ADD COLUMN api_review_status TEXT
  CHECK (api_review_status IS NULL OR api_review_status IN ('pending', 'completed', 'skipped'));
ALTER TABLE run_review_rounds ADD COLUMN api_review_head_sha TEXT;
ALTER TABLE run_review_rounds ADD COLUMN api_review_provider_ref TEXT;
ALTER TABLE run_review_rounds ADD COLUMN api_review_requested_at INTEGER;
ALTER TABLE run_review_rounds ADD COLUMN api_review_completed_at INTEGER;
ALTER TABLE run_review_rounds ADD COLUMN api_review_reason TEXT
  CHECK (api_review_reason IS NULL OR length(api_review_reason) BETWEEN 1 AND 80);
ALTER TABLE run_review_rounds ADD COLUMN api_review_finding_count INTEGER
  CHECK (api_review_finding_count IS NULL OR api_review_finding_count >= 0);

CREATE TABLE run_effects_next (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue',
    'add_dependency', 'post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run',
    'request_copilot_review', 'mark_ready', 'merge_pull')),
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
