CREATE TABLE run_additional_passes (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK (number > 0),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 200),
  prompt TEXT NOT NULL CHECK (length(prompt) BETWEEN 1 AND 4000 AND length(trim(prompt)) > 0),
  pull_number INTEGER NOT NULL CHECK (pull_number > 0),
  expected_head_sha TEXT NOT NULL CHECK (length(expected_head_sha) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK (state IN ('requested', 'running', 'completed', 'failed')),
  session_id TEXT CHECK (session_id IS NULL OR length(session_id) BETWEEN 1 AND 200),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('changed', 'unchanged', 'failed')),
  head_changed INTEGER CHECK (head_changed IS NULL OR head_changed IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, number),
  UNIQUE (run_id, request_id),
  CHECK (coalesce((
    (state IN ('requested', 'running') AND outcome IS NULL AND head_changed IS NULL)
    OR (state = 'completed' AND ((outcome = 'changed' AND head_changed = 1)
      OR (outcome = 'unchanged' AND head_changed = 0)))
    OR (state = 'failed' AND outcome = 'failed' AND head_changed IS NULL)
  ), 0))
) STRICT;

CREATE UNIQUE INDEX one_active_additional_pass ON run_additional_passes(run_id)
  WHERE state IN ('requested', 'running');
