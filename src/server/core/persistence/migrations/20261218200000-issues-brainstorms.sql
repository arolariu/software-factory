CREATE TABLE issue_brainstorms (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  provider TEXT NOT NULL CHECK (provider IN ('github','local_git')),
  repository_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 256),
  seed TEXT CHECK (seed IS NULL OR json_valid(seed)),
  roster TEXT NOT NULL CHECK (json_valid(roster) AND json_array_length(roster) BETWEEN 2 AND 3),
  state TEXT NOT NULL CHECK (state IN ('discussing','paused','ready','archived','publishing','uncertain','published')),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  guidance_sequence INTEGER NOT NULL CHECK (guidance_sequence BETWEEN 1 AND sequence),
  round INTEGER NOT NULL DEFAULT 0 CHECK (round >= 0),
  remaining INTEGER NOT NULL DEFAULT 3 CHECK (remaining BETWEEN 0 AND 3),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  problem TEXT,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX issue_brainstorms_scoped ON issue_brainstorms(owner_id,connection_id,generation,updated_at DESC,id);

CREATE TABLE issue_brainstorm_posts (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  sequence INTEGER NOT NULL,
  round INTEGER NOT NULL,
  peer INTEGER CHECK (peer BETWEEN 1 AND 3),
  version INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('idea','guidance','proposal','revision','agree','object')),
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 4000),
  posted_at INTEGER NOT NULL,
  PRIMARY KEY (board_id,sequence)
) STRICT;

CREATE TABLE issue_brainstorm_versions (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  version INTEGER NOT NULL,
  round INTEGER NOT NULL,
  guidance_sequence INTEGER NOT NULL,
  candidate TEXT NOT NULL CHECK (json_valid(candidate)),
  digest TEXT NOT NULL,
  PRIMARY KEY (board_id,version),
  UNIQUE (board_id,round)
) STRICT;

CREATE TABLE issue_brainstorm_votes (
  board_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  guidance_sequence INTEGER NOT NULL,
  peer INTEGER NOT NULL CHECK (peer BETWEEN 1 AND 3),
  verdict TEXT NOT NULL CHECK (verdict IN ('agree','object')),
  explanation TEXT NOT NULL CHECK (length(explanation) BETWEEN 1 AND 1000),
  PRIMARY KEY (board_id,version,guidance_sequence,peer),
  FOREIGN KEY (board_id,version) REFERENCES issue_brainstorm_versions(board_id,version)
) STRICT;

CREATE TABLE issue_brainstorm_requests (
  owner_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  sequence INTEGER NOT NULL,
  PRIMARY KEY (owner_id,request_id)
) STRICT;

CREATE TABLE issue_brainstorm_publications (
  board_id TEXT PRIMARY KEY REFERENCES issue_brainstorms(id),
  effect_id TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved','in_flight','uncertain','confirmed','failed')),
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  created_at INTEGER NOT NULL,
  CHECK ((state='confirmed') = (result IS NOT NULL))
) STRICT;
CREATE INDEX issue_brainstorm_publications_unsettled ON issue_brainstorm_publications(state)
  WHERE state IN ('reserved','in_flight','uncertain');
