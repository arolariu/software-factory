CREATE TABLE IF NOT EXISTS repository_issue_effects (
  id TEXT NOT NULL PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES repo_connections(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 200),
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  issue_key TEXT NOT NULL CHECK (length(issue_key) BETWEEN 1 AND 64),
  expected_revision TEXT NOT NULL CHECK (length(expected_revision) BETWEEN 1 AND 200),
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json) AND json_type(plan_json) = 'object' AND length(plan_json) <= 2000),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'in_flight', 'confirmed', 'uncertain', 'failed')),
  provider_ref TEXT CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  reserved_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (connection_id, request_id),
  CHECK ((state = 'confirmed') = (provider_ref IS NOT NULL))
) STRICT;

CREATE INDEX IF NOT EXISTS repository_issue_effects_unsettled
  ON repository_issue_effects(connection_id, updated_at)
  WHERE state IN ('reserved', 'in_flight', 'uncertain');
