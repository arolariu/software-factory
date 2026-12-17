CREATE UNIQUE INDEX run_session_run_identity ON run_sessions(run_id, id);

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
CREATE INDEX run_cost_checkpoints_by_run ON run_cost_checkpoints(run_id, stage, observation_marker);
