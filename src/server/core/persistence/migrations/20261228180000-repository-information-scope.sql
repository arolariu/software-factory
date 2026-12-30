ALTER TABLE repository_information_operations ADD COLUMN scope_digest TEXT CHECK (length(scope_digest) = 64);

CREATE TABLE repository_information_scope (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  repository_key TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  policy INTEGER NOT NULL CHECK (policy > 0),
  group_digest TEXT NOT NULL CHECK (length(group_digest) = 64),
  revision TEXT NOT NULL,
  PRIMARY KEY (connection_id, generation, repository_key, source_ref, policy, group_digest)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER repository_information_scope_retired
  AFTER UPDATE OF generation, removal_requested_at, retired_at ON repo_connections
  WHEN NEW.generation <> OLD.generation OR NEW.removal_requested_at IS NOT NULL OR NEW.retired_at IS NOT NULL
  BEGIN DELETE FROM repository_information_scope WHERE connection_id = OLD.id; END;
