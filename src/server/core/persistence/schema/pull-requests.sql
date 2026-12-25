CREATE TABLE pull_request_writes (
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  connection_id TEXT NOT NULL REFERENCES repo_connections(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  scope TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create','edit','close','reopen','ready','merge')),
  subject TEXT NOT NULL,
  head TEXT,
  base TEXT,
  edit_hash TEXT,
  marker TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('sent','confirmed','failed')),
  pull_key TEXT,
  PRIMARY KEY(owner_id, request_id),
  CHECK ((state='confirmed') = (pull_key IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX pending_pull_subject ON pull_request_writes(owner_id,scope,subject)
  WHERE state='sent';

CREATE TRIGGER pull_request_writes_confirmed_final BEFORE UPDATE ON pull_request_writes
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
