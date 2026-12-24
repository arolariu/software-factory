-- Lists of a run move from JSON to tables. A value of the wrong JSON type becomes empty here, because SQLite would
-- otherwise turn a number into text. NOT NULL then stops the upgrade, also for a list that is no array.
CREATE TABLE run_piece_checks (
  run_id TEXT NOT NULL,
  piece_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (run_id, piece_id, ordinal),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE run_piece_dependencies (
  run_id TEXT NOT NULL,
  piece_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  depends_on_piece_id TEXT NOT NULL,
  PRIMARY KEY (run_id, piece_id, ordinal),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE run_piece_closed_pulls (
  run_id TEXT NOT NULL,
  piece_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  number INTEGER NOT NULL,
  url TEXT NOT NULL,
  PRIMARY KEY (run_id, piece_id, ordinal),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
INSERT INTO run_piece_checks (run_id, piece_id, ordinal, text)
  SELECT p.run_id, p.piece_id, e.key + 1, CASE e.type WHEN 'text' THEN e.value END
  FROM run_pieces p, json_each(p.acceptance_checks) e WHERE json_type(p.acceptance_checks) = 'array'
  UNION ALL SELECT run_id, piece_id, 1, NULL FROM run_pieces WHERE json_type(acceptance_checks) <> 'array';
INSERT INTO run_piece_dependencies (run_id, piece_id, ordinal, depends_on_piece_id)
  SELECT p.run_id, p.piece_id, e.key + 1, CASE e.type WHEN 'text' THEN e.value END
  FROM run_pieces p, json_each(p.depends_on) e WHERE json_type(p.depends_on) = 'array'
  UNION ALL SELECT run_id, piece_id, 1, NULL FROM run_pieces WHERE json_type(depends_on) <> 'array';
INSERT INTO run_piece_closed_pulls (run_id, piece_id, ordinal, number, url)
  SELECT p.run_id, p.piece_id, e.key + 1,
    CASE json_type(p.closed_prs, e.fullkey || '.number') WHEN 'integer' THEN p.closed_prs ->> (e.fullkey || '.number') END,
    CASE json_type(p.closed_prs, e.fullkey || '.url') WHEN 'text' THEN p.closed_prs ->> (e.fullkey || '.url') END
  FROM run_pieces p, json_each(p.closed_prs) e;
ALTER TABLE run_pieces DROP COLUMN acceptance_checks;
ALTER TABLE run_pieces DROP COLUMN depends_on;
ALTER TABLE run_pieces DROP COLUMN closed_prs;

CREATE TABLE run_local_turn_statuses (
  session_row_id TEXT NOT NULL REFERENCES run_local_turns(session_row_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  status TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY (session_row_id, ordinal)
) STRICT, WITHOUT ROWID;

CREATE TABLE run_local_turn_assets (
  session_row_id TEXT NOT NULL REFERENCES run_local_turns(session_row_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('skill', 'script')),
  ordinal INTEGER NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (session_row_id, kind, ordinal)
) STRICT, WITHOUT ROWID;
INSERT INTO run_local_turn_statuses (session_row_id, ordinal, status, changed_at, note)
  SELECT t.session_row_id, e.key + 1,
    CASE WHEN json_type(t.status_history_json, e.fullkey || '.status') = 'text'
      AND coalesce(json_type(t.status_history_json, e.fullkey || '.note'), 'null') IN ('null', 'text')
      THEN t.status_history_json ->> (e.fullkey || '.status') END,
    CASE json_type(t.status_history_json, e.fullkey || '.at') WHEN 'integer' THEN t.status_history_json ->> (e.fullkey || '.at') END,
    t.status_history_json ->> (e.fullkey || '.note')
  FROM run_local_turns t, json_each(t.status_history_json) e WHERE json_type(t.status_history_json) = 'array'
  UNION ALL SELECT session_row_id, 1, NULL, 0, NULL FROM run_local_turns WHERE json_type(status_history_json) <> 'array';
INSERT INTO run_local_turn_assets (session_row_id, kind, ordinal, name)
  SELECT t.session_row_id, 'skill', e.key + 1, CASE e.type WHEN 'text' THEN e.value END
  FROM run_local_turns t, json_each(t.agent_skills_json) e WHERE json_type(t.agent_skills_json) = 'array'
  UNION ALL SELECT session_row_id, 'skill', 1, NULL FROM run_local_turns WHERE json_type(agent_skills_json) <> 'array'
  UNION ALL SELECT t.session_row_id, 'script', e.key + 1, CASE e.type WHEN 'text' THEN e.value END
  FROM run_local_turns t, json_each(t.agent_scripts_json) e WHERE json_type(t.agent_scripts_json) = 'array'
  UNION ALL SELECT session_row_id, 'script', 1, NULL FROM run_local_turns WHERE json_type(agent_scripts_json) <> 'array';
ALTER TABLE run_local_turns DROP COLUMN status_history_json;
ALTER TABLE run_local_turns DROP COLUMN agent_skills_json;
ALTER TABLE run_local_turns DROP COLUMN agent_scripts_json;

-- Facts that queries need, computed from the row.
ALTER TABLE runs ADD COLUMN terminal INTEGER NOT NULL GENERATED ALWAYS AS (state IN ('completed', 'rejected', 'stopped', 'failed')) VIRTUAL;
DROP INDEX one_active_run_per_issue;
CREATE UNIQUE INDEX one_active_run_per_issue ON runs(repo_id, work_item_key)
  WHERE sync_mode = 'owned' AND terminal = 0 AND state <> 'stopping';
DROP INDEX runs_due;
CREATE INDEX runs_due ON runs(next_poll_at)
  WHERE sync_mode = 'owned' AND terminal = 0;
DROP INDEX runs_pending_activity_finalization;
CREATE INDEX runs_pending_activity_finalization ON runs(updated_at) WHERE activity_finalized_at IS NULL AND terminal = 1;
ALTER TABLE run_plan_revisions ADD COLUMN schema_version INTEGER GENERATED ALWAYS AS (plan_json ->> '$.schemaVersion') VIRTUAL;
ALTER TABLE run_review_rounds ADD COLUMN schema_version INTEGER GENERATED ALWAYS AS (verdict_json ->> '$.schemaVersion') VIRTUAL;
ALTER TABLE run_review_rounds ADD COLUMN has_criteria_checks INTEGER NOT NULL GENERATED ALWAYS AS (verdict_json ->> '$.criteriaChecks' IS NOT NULL) VIRTUAL;
ALTER TABLE run_activity_events ADD COLUMN tool_name TEXT GENERATED ALWAYS AS (payload_json ->> '$.toolName') VIRTUAL;

-- Five kinds of write no longer exist. v56 deleted their rows.
CREATE TABLE new_run_effects (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run',
    'request_copilot_review', 'mark_ready', 'merge_pull', 'push_branch', 'create_pull', 'update_pull_body')),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'in_flight', 'confirmed', 'uncertain', 'failed')),
  provider_ref TEXT CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  reserved_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (run_id, kind, subject),
  CHECK ((state = 'confirmed') = (provider_ref IS NOT NULL))
) STRICT;
INSERT INTO new_run_effects (seq, id, run_id, piece_id, kind, subject, state, provider_ref, problem_code, connection_generation,
    attempts, reserved_at, updated_at)
  SELECT seq, id, run_id, piece_id, kind, subject, state, provider_ref, problem_code, connection_generation,
    attempts, reserved_at, updated_at FROM run_effects ORDER BY seq;
DROP TABLE run_effects;
ALTER TABLE new_run_effects RENAME TO run_effects;
CREATE INDEX run_effects_unsettled ON run_effects(run_id) WHERE state IN ('in_flight', 'uncertain', 'failed');
