-- Issue edits and private brainstorms, with the receipts of what they wrote.

CREATE TABLE repository_issue_updates (
  id TEXT NOT NULL PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES repo_connections(id) ON DELETE CASCADE,
  work_item_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'confirmed', 'uncertain', 'failed')),
  provider_ref TEXT CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
  result_json TEXT CHECK (result_json IS NULL OR (length(result_json) BETWEEN 1 AND 20000 AND json_valid(result_json))),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  dispatched INTEGER NOT NULL DEFAULT 1 CHECK (dispatched IN (0,1)),
  UNIQUE (requester_id, request_id),
  CHECK ((state = 'confirmed') = (provider_ref IS NOT NULL AND result_json IS NOT NULL))
) STRICT;

CREATE INDEX repository_issue_updates_pending ON repository_issue_updates(requester_id,connection_id,work_item_key,request_hash)
  WHERE state <> 'confirmed';

CREATE TABLE issue_creation_aliases (
  requester_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL REFERENCES repository_issue_updates(id) ON DELETE CASCADE,
  PRIMARY KEY (requester_id, request_id)
) STRICT;

CREATE TABLE issue_brainstorms (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  provider TEXT NOT NULL CHECK (provider IN ('github','local_git')),
  repository_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 256),
  seed_json TEXT CHECK (seed_json IS NULL OR json_valid(seed_json)),
  state TEXT NOT NULL CHECK (state IN ('discussing','paused','ready','archived','publishing','uncertain','published')),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  guidance_sequence INTEGER NOT NULL CHECK (guidance_sequence BETWEEN 1 AND sequence),
  round INTEGER NOT NULL DEFAULT 0 CHECK (round >= 0),
  remaining INTEGER NOT NULL DEFAULT 3 CHECK (remaining BETWEEN 0 AND 3),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  problem TEXT,
  updated_at INTEGER NOT NULL,
  display_name TEXT CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 256)
) STRICT;
CREATE INDEX issue_brainstorms_scoped ON issue_brainstorms(owner_id,connection_id,generation,updated_at DESC,id);

CREATE TABLE issue_brainstorm_peers (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  peer INTEGER NOT NULL CHECK (peer BETWEEN 1 AND 20),
  model TEXT NOT NULL,
  reasoning_effort TEXT,
  credits REAL,
  usage_incomplete INTEGER NOT NULL CHECK (usage_incomplete IN (0,1)),
  PRIMARY KEY (board_id,peer)
) STRICT, WITHOUT ROWID;

CREATE TABLE issue_brainstorm_missing_context (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  ordinal INTEGER NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (board_id,ordinal)
) STRICT, WITHOUT ROWID;

CREATE TABLE issue_brainstorm_posts (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  sequence INTEGER NOT NULL,
  round INTEGER NOT NULL,
  peer INTEGER CHECK (peer BETWEEN 1 AND 20),
  version INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('idea','guidance','proposal','revision','agree','object')),
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 4000),
  posted_at INTEGER NOT NULL,
  PRIMARY KEY (board_id,sequence)
) STRICT;

CREATE TABLE issue_brainstorm_rounds (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  round INTEGER NOT NULL CHECK (round > 0),
  guidance_sequence INTEGER NOT NULL CHECK (guidance_sequence > 0),
  base_version INTEGER NOT NULL CHECK (base_version >= 0),
  context_digest TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt > 0),
  stage TEXT NOT NULL CHECK (stage IN ('propose','verdict','draft','complete')),
  corrections INTEGER NOT NULL DEFAULT 0 CHECK (corrections BETWEEN 0 AND 3),
  PRIMARY KEY (board_id,round)
) STRICT;

CREATE TABLE issue_brainstorm_steps (
  board_id TEXT NOT NULL,
  round INTEGER NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('propose','verdict','draft')),
  peer INTEGER NOT NULL CHECK (peer BETWEEN 1 AND 20),
  status TEXT NOT NULL CHECK (status IN ('working','correcting','failed','submitted')),
  corrected INTEGER NOT NULL DEFAULT 0 CHECK (corrected IN (0,1)),
  problem TEXT,
  post_sequence INTEGER,
  PRIMARY KEY (board_id,round,stage,peer),
  FOREIGN KEY (board_id,round) REFERENCES issue_brainstorm_rounds(board_id,round) ON DELETE CASCADE,
  FOREIGN KEY (board_id,post_sequence) REFERENCES issue_brainstorm_posts(board_id,sequence) DEFERRABLE INITIALLY DEFERRED,
  CHECK ((status='submitted') = (post_sequence IS NOT NULL))
) STRICT;

CREATE TABLE issue_brainstorm_versions (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  version INTEGER NOT NULL,
  round INTEGER NOT NULL,
  guidance_sequence INTEGER NOT NULL,
  candidate_json TEXT NOT NULL CHECK (json_valid(candidate_json)),
  digest TEXT NOT NULL,
  PRIMARY KEY (board_id,version),
  UNIQUE (board_id,round)
) STRICT;

CREATE TABLE issue_brainstorm_votes (
  board_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  guidance_sequence INTEGER NOT NULL,
  peer INTEGER NOT NULL CHECK (peer BETWEEN 1 AND 20),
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
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  created_at INTEGER NOT NULL,
  CHECK ((state='confirmed') = (result_json IS NOT NULL))
) STRICT;

-- A confirmed write is final.
CREATE TRIGGER repository_issue_updates_confirmed_final BEFORE UPDATE ON repository_issue_updates
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
CREATE TRIGGER issue_brainstorm_publications_confirmed_final BEFORE UPDATE ON issue_brainstorm_publications
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
