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
  UNIQUE(connection_id, generation, request_id),
  CHECK ((state = 'confirmed') = (head IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX pending_information_writer ON repository_information_operations(repository_key)
  WHERE state IN ('staging','sent');

CREATE TRIGGER repository_information_operations_confirmed_final BEFORE UPDATE ON repository_information_operations
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
