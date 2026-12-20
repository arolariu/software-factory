ALTER TABLE issue_brainstorms ADD COLUMN display_name TEXT
  CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 256);

CREATE INDEX issue_brainstorms_library ON issue_brainstorms(owner_id, updated_at DESC, id);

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
