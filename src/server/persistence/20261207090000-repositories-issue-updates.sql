CREATE TABLE IF NOT EXISTS repository_issue_updates (
  id TEXT NOT NULL PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES repo_connections(id) ON DELETE CASCADE,
  work_item_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'confirmed', 'uncertain', 'failed')),
  provider_ref TEXT CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
  result_json TEXT CHECK (result_json IS NULL OR length(result_json) BETWEEN 1 AND 20000),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (requester_id, request_id),
  CHECK ((state = 'confirmed') = (provider_ref IS NOT NULL AND result_json IS NOT NULL))
) STRICT;

CREATE INDEX IF NOT EXISTS repository_issue_updates_unsettled
  ON repository_issue_updates(connection_id, updated_at) WHERE state IN ('in_flight', 'uncertain');
