CREATE TABLE artifact_ownership_holds (
  connection_id TEXT NOT NULL REFERENCES artifact_branches(connection_id) ON DELETE CASCADE,
  repository_path TEXT NOT NULL CHECK (repository_path GLOB 'runs/*.json'),
  PRIMARY KEY (connection_id, repository_path)
) STRICT;

-- A v53 read could mark the head hydrated even when a run blob was unavailable.
UPDATE artifact_branches SET last_hydrated_commit_sha = NULL
WHERE connection_id IN (SELECT connection_id FROM runs WHERE sync_mode = 'owned');
