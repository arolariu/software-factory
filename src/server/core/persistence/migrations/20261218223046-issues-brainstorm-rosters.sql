CREATE TABLE issue_brainstorms_next (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  provider TEXT NOT NULL CHECK (provider IN ('github','local_git')),
  repository_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 256),
  seed TEXT CHECK (seed IS NULL OR json_valid(seed)),
  roster TEXT NOT NULL CHECK (json_valid(roster) AND json_array_length(roster) BETWEEN 2 AND 20),
  state TEXT NOT NULL CHECK (state IN ('discussing','paused','ready','archived','publishing','uncertain','published')),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  guidance_sequence INTEGER NOT NULL CHECK (guidance_sequence BETWEEN 1 AND sequence),
  round INTEGER NOT NULL DEFAULT 0 CHECK (round >= 0),
  remaining INTEGER NOT NULL DEFAULT 3 CHECK (remaining BETWEEN 0 AND 3),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  problem TEXT,
  updated_at INTEGER NOT NULL
) STRICT;

INSERT INTO issue_brainstorms_next
SELECT id,owner_id,connection_id,generation,provider,repository_id,account_id,title,seed,roster,
  state,sequence,guidance_sequence,round,remaining,version,problem,updated_at
FROM issue_brainstorms;
DROP TABLE issue_brainstorms;
ALTER TABLE issue_brainstorms_next RENAME TO issue_brainstorms;
CREATE INDEX issue_brainstorms_scoped ON issue_brainstorms(owner_id,connection_id,generation,updated_at DESC,id);

CREATE TABLE issue_brainstorm_posts_next (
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

INSERT INTO issue_brainstorm_posts_next
SELECT board_id,sequence,round,peer,version,kind,text,posted_at FROM issue_brainstorm_posts;
DROP TABLE issue_brainstorm_posts;
ALTER TABLE issue_brainstorm_posts_next RENAME TO issue_brainstorm_posts;

CREATE TABLE issue_brainstorm_votes_next (
  board_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  guidance_sequence INTEGER NOT NULL,
  peer INTEGER NOT NULL CHECK (peer BETWEEN 1 AND 20),
  verdict TEXT NOT NULL CHECK (verdict IN ('agree','object')),
  explanation TEXT NOT NULL CHECK (length(explanation) BETWEEN 1 AND 1000),
  PRIMARY KEY (board_id,version,guidance_sequence,peer),
  FOREIGN KEY (board_id,version) REFERENCES issue_brainstorm_versions(board_id,version)
) STRICT;

INSERT INTO issue_brainstorm_votes_next
SELECT board_id,version,guidance_sequence,peer,verdict,explanation FROM issue_brainstorm_votes;
DROP TABLE issue_brainstorm_votes;
ALTER TABLE issue_brainstorm_votes_next RENAME TO issue_brainstorm_votes;
