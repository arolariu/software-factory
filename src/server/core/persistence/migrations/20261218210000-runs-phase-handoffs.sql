CREATE TABLE run_phase_holds (
  run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  hold_id TEXT NOT NULL CHECK (length(hold_id) BETWEEN 1 AND 128),
  pass TEXT NOT NULL CHECK (pass IN ('planner_assignment', 'planner_initial', 'planner_revise', 'planner_fix',
    'planner_replan', 'implement_piece', 'review_piece', 'fix_piece', 'resolve_conflicts', 'fix_visual_evidence')),
  session_row_id TEXT,
  piece_id TEXT,
  attempt INTEGER CHECK (attempt > 0),
  base_sha TEXT CHECK (length(base_sha) IN (40, 64) AND base_sha NOT GLOB '*[^0-9a-f]*'),
  start_sha TEXT CHECK (length(start_sha) IN (40, 64) AND start_sha NOT GLOB '*[^0-9a-f]*'),
  observed_head_sha TEXT NOT NULL CHECK (length(observed_head_sha) IN (40, 64) AND observed_head_sha NOT GLOB '*[^0-9a-f]*'),
  branch_name TEXT CHECK (length(branch_name) BETWEEN 1 AND 1024 AND instr(branch_name, char(0)) = 0),
  pull_number INTEGER CHECK (pull_number > 0),
  cause TEXT NOT NULL CHECK (length(cause) BETWEEN 1 AND 80 AND cause NOT GLOB '*[^a-zA-Z0-9_]*'),
  paths_json TEXT NOT NULL CHECK (json_valid(paths_json) AND json_type(paths_json) = 'array'
    AND json_array_length(paths_json) <= 20 AND octet_length(paths_json) <= 24576),
  CHECK (branch_name IS NOT NULL OR pull_number IS NOT NULL),
  CHECK (pass NOT IN ('implement_piece', 'review_piece', 'fix_piece') OR piece_id IS NOT NULL),
  CHECK (pass <> 'review_piece' OR attempt IS NOT NULL),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id, session_row_id) REFERENCES run_sessions(run_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE run_piece_review_controls (
  run_id TEXT NOT NULL,
  piece_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  piece_start_sha TEXT CHECK (length(piece_start_sha) IN (40, 64) AND piece_start_sha NOT GLOB '*[^0-9a-f]*'),
  automatic_closed INTEGER NOT NULL DEFAULT 0 CHECK (automatic_closed IN (0, 1)),
  owner_cycles INTEGER NOT NULL DEFAULT 0 CHECK (owner_cycles BETWEEN 0 AND 9007199254740991),
  last_unchanged_fix_attempt INTEGER CHECK (last_unchanged_fix_attempt > 0),
  decision_json TEXT CHECK (json_valid(decision_json) AND json_type(decision_json) = 'object'
    AND octet_length(decision_json) <= 65536),
  CHECK (automatic_closed OR (owner_cycles = 0 AND decision_json IS NULL)),
  PRIMARY KEY (run_id, piece_id),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE run_piece_decisions (
  run_id TEXT NOT NULL,
  piece_id TEXT NOT NULL,
  decision_id TEXT NOT NULL CHECK (length(decision_id) BETWEEN 1 AND 128),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  ownership_epoch INTEGER NOT NULL CHECK (ownership_epoch > 0),
  review_attempt INTEGER NOT NULL CHECK (review_attempt > 0),
  reviewed_sha TEXT NOT NULL CHECK (length(reviewed_sha) IN (40, 64) AND reviewed_sha NOT GLOB '*[^0-9a-f]*'),
  branch_head_sha TEXT NOT NULL CHECK (length(branch_head_sha) IN (40, 64) AND branch_head_sha NOT GLOB '*[^0-9a-f]*'),
  evidence_digest TEXT NOT NULL CHECK (length(evidence_digest) = 64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 80 AND reason NOT GLOB '*[^a-zA-Z0-9_]*'),
  action TEXT NOT NULL CHECK (action IN ('request_fix', 'accept', 'recheck')),
  decided_at INTEGER NOT NULL CHECK (decided_at >= 0),
  PRIMARY KEY (run_id, decision_id),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT;

CREATE UNIQUE INDEX run_piece_decisions_by_request ON run_piece_decisions(run_id, request_id);
CREATE TRIGGER run_piece_decisions_immutable BEFORE UPDATE ON run_piece_decisions
  BEGIN SELECT RAISE(ABORT, 'piece decisions are immutable'); END;
CREATE TRIGGER run_piece_decisions_retain BEFORE DELETE ON run_piece_decisions
  WHEN EXISTS (SELECT 1 FROM run_pieces WHERE run_id = OLD.run_id AND piece_id = OLD.piece_id)
  BEGIN SELECT RAISE(ABORT, 'piece decisions are immutable'); END;
