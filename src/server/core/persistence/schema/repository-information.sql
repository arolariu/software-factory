CREATE TABLE repository_information_operations (
  sequence INTEGER PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES repo_connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  repository_key TEXT NOT NULL,
  source_commit TEXT NOT NULL,
  parent TEXT,
  digest TEXT NOT NULL,
  marker TEXT NOT NULL,
  author_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('staging','sent','confirmed','failed')),
  head TEXT,
  adopted INTEGER NOT NULL CHECK (adopted IN (0,1)),
  scope_digest TEXT CHECK (length(scope_digest) = 64),
  processing_revision TEXT,
  UNIQUE(connection_id, generation, request_id),
  CHECK ((state = 'confirmed') = (head IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX pending_information_writer ON repository_information_operations(repository_key)
  WHERE state IN ('staging','sent');

CREATE TRIGGER repository_information_operations_confirmed_final BEFORE UPDATE ON repository_information_operations
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;

CREATE TABLE repository_information_scope (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  repository_key TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  policy INTEGER NOT NULL CHECK (policy > 0),
  group_digest TEXT NOT NULL CHECK (length(group_digest) = 64),
  revision TEXT NOT NULL,
  format TEXT CHECK (length(format) BETWEEN 1 AND 32),
  PRIMARY KEY (connection_id, generation, repository_key, source_ref, policy, group_digest)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER repository_information_scope_retired
  AFTER UPDATE OF generation, removal_requested_at, retired_at ON repo_connections
  WHEN NEW.generation <> OLD.generation OR NEW.removal_requested_at IS NOT NULL OR NEW.retired_at IS NOT NULL
  BEGIN DELETE FROM repository_information_scope WHERE connection_id = OLD.id; END;

CREATE TABLE repository_information_defaults (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL CHECK (revision > 0),
  settings_json TEXT NOT NULL CHECK (length(settings_json) <= 16384 AND json_valid(settings_json))
) STRICT;

CREATE TABLE repository_information_configuration (
  connection_id TEXT NOT NULL PRIMARY KEY REFERENCES repo_connections(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  repository_key TEXT NOT NULL CHECK (length(repository_key) = 64),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  override_json TEXT NOT NULL CHECK (length(override_json) <= 16384 AND json_valid(override_json)),
  processing_revision TEXT,
  query_revision TEXT
) STRICT;

CREATE TRIGGER repository_information_configuration_retired
  AFTER UPDATE OF generation, repo_id, identity_id, removal_requested_at, retired_at ON repo_connections
  WHEN NEW.generation <> OLD.generation OR NEW.repo_id <> OLD.repo_id OR NEW.identity_id <> OLD.identity_id
    OR NEW.removal_requested_at IS NOT NULL OR NEW.retired_at IS NOT NULL
  BEGIN
    DELETE FROM repository_information_configuration WHERE connection_id = OLD.id;
    DELETE FROM repository_information_scope WHERE connection_id = OLD.id;
  END;

CREATE TABLE repository_information_requests (
  request_id TEXT NOT NULL PRIMARY KEY,
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  state TEXT NOT NULL CHECK (state IN ('reserved','confirmed','failed'))
) STRICT;

CREATE TRIGGER repository_information_requests_confirmed_final BEFORE UPDATE ON repository_information_requests
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
