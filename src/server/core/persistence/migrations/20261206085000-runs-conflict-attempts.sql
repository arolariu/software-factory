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

CREATE INDEX run_conflict_attempts_by_run
  ON run_conflict_attempts(run_id, attempt);
