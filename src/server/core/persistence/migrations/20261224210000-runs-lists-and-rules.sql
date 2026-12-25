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
CREATE TRIGGER run_effects_confirmed_final BEFORE UPDATE ON run_effects WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;

-- Last, so that copying the rows above marks no run.
-- A snapshot of a run contains these tables. Any change to them, except a time alone, marks a run that this installation
-- owns, so that it is published again. Statements that change "runs" itself raise the version themselves.
CREATE TRIGGER snapshot_run_plan_revisions_insert AFTER INSERT ON run_plan_revisions
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_plan_revisions_update AFTER UPDATE ON run_plan_revisions
  WHEN (
    OLD.revision, OLD.plan_json, OLD.head_sha, OLD.outside_files, OLD.decision, OLD.feedback, OLD.decided_at,
    OLD.created_at
  ) IS NOT (
    NEW.revision, NEW.plan_json, NEW.head_sha, NEW.outside_files, NEW.decision, NEW.feedback, NEW.decided_at,
    NEW.created_at
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_plan_revisions_delete AFTER DELETE ON run_plan_revisions
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_pieces_insert AFTER INSERT ON run_pieces
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_pieces_update AFTER UPDATE ON run_pieces
  WHEN (
    OLD.piece_id, OLD.ordinal, OLD.title, OLD.scope, OLD.state, OLD.blocker, OLD.issue_number, OLD.issue_id,
    OLD.issue_url, OLD.pr_number, OLD.pr_url, OLD.head_sha, OLD.head_ref, OLD.rounds_used, OLD.open_findings,
    OLD.checks, OLD.checks_passed, OLD.checks_total, OLD.checks_wait_started_at, OLD.assigned_at, OLD.attempts,
    OLD.retry_guidance
  ) IS NOT (
    NEW.piece_id, NEW.ordinal, NEW.title, NEW.scope, NEW.state, NEW.blocker, NEW.issue_number, NEW.issue_id,
    NEW.issue_url, NEW.pr_number, NEW.pr_url, NEW.head_sha, NEW.head_ref, NEW.rounds_used, NEW.open_findings,
    NEW.checks, NEW.checks_passed, NEW.checks_total, NEW.checks_wait_started_at, NEW.assigned_at, NEW.attempts,
    NEW.retry_guidance
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_pieces_delete AFTER DELETE ON run_pieces
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_checks_insert AFTER INSERT ON run_piece_checks
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_checks_update AFTER UPDATE ON run_piece_checks
  WHEN (OLD.piece_id, OLD.ordinal, OLD.text) IS NOT (NEW.piece_id, NEW.ordinal, NEW.text)
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_checks_delete AFTER DELETE ON run_piece_checks
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_dependencies_insert AFTER INSERT ON run_piece_dependencies
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_dependencies_update AFTER UPDATE ON run_piece_dependencies
  WHEN (
    OLD.piece_id, OLD.ordinal, OLD.depends_on_piece_id
  ) IS NOT (
    NEW.piece_id, NEW.ordinal, NEW.depends_on_piece_id
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_dependencies_delete AFTER DELETE ON run_piece_dependencies
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_closed_pulls_insert AFTER INSERT ON run_piece_closed_pulls
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_closed_pulls_update AFTER UPDATE ON run_piece_closed_pulls
  WHEN (OLD.piece_id, OLD.ordinal, OLD.number, OLD.url) IS NOT (NEW.piece_id, NEW.ordinal, NEW.number, NEW.url)
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_piece_closed_pulls_delete AFTER DELETE ON run_piece_closed_pulls
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_sessions_insert AFTER INSERT ON run_sessions
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_sessions_update AFTER UPDATE ON run_sessions
  WHEN (
    OLD.id, OLD.piece_id, OLD.role, OLD.work_mode, OLD.model, OLD.reasoning_effort, OLD.session_id, OLD.session_url,
    OLD.head_sha, OLD.pending_turn_id, OLD.provider_state, OLD.read_marker, OLD.turn_ended_at, OLD.active,
    OLD.usage_source, OLD.ai_credits, OLD.premium_requests, OLD.created_at, OLD.model_source
  ) IS NOT (
    NEW.id, NEW.piece_id, NEW.role, NEW.work_mode, NEW.model, NEW.reasoning_effort, NEW.session_id, NEW.session_url,
    NEW.head_sha, NEW.pending_turn_id, NEW.provider_state, NEW.read_marker, NEW.turn_ended_at, NEW.active,
    NEW.usage_source, NEW.ai_credits, NEW.premium_requests, NEW.created_at, NEW.model_source
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_sessions_delete AFTER DELETE ON run_sessions
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_review_rounds_insert AFTER INSERT ON run_review_rounds
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_review_rounds_update AFTER UPDATE ON run_review_rounds
  WHEN (
    OLD.piece_id, OLD.attempt, OLD.head_sha, OLD.reviewer_session, OLD.state, OLD.counted, OLD.verdict_json,
    OLD.comment_id, OLD.follow_up_ref, OLD.created_at, OLD.api_review_status, OLD.api_review_head_sha,
    OLD.api_review_provider_ref, OLD.api_review_requested_at, OLD.api_review_completed_at, OLD.api_review_reason,
    OLD.api_review_finding_count
  ) IS NOT (
    NEW.piece_id, NEW.attempt, NEW.head_sha, NEW.reviewer_session, NEW.state, NEW.counted, NEW.verdict_json,
    NEW.comment_id, NEW.follow_up_ref, NEW.created_at, NEW.api_review_status, NEW.api_review_head_sha,
    NEW.api_review_provider_ref, NEW.api_review_requested_at, NEW.api_review_completed_at, NEW.api_review_reason,
    NEW.api_review_finding_count
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_review_rounds_delete AFTER DELETE ON run_review_rounds
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_cost_checkpoints_insert AFTER INSERT ON run_cost_checkpoints
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_cost_checkpoints_update AFTER UPDATE ON run_cost_checkpoints
  WHEN (
    OLD.stage, OLD.run_session_id, OLD.source, OLD.source_id, OLD.ai_credits, OLD.premium_requests,
    OLD.source_ai_credits, OLD.source_premium_requests, OLD.observation_marker, OLD.created_at
  ) IS NOT (
    NEW.stage, NEW.run_session_id, NEW.source, NEW.source_id, NEW.ai_credits, NEW.premium_requests,
    NEW.source_ai_credits, NEW.source_premium_requests, NEW.observation_marker, NEW.created_at
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_cost_checkpoints_delete AFTER DELETE ON run_cost_checkpoints
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_stages_insert AFTER INSERT ON run_conflict_stages
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_stages_update AFTER UPDATE ON run_conflict_stages
  WHEN (
    OLD.outcome, OLD.attempts, OLD.max_attempts, OLD.expected_base_sha, OLD.expected_head_sha, OLD.started_at,
    OLD.deadline_at, OLD.problem_code, OLD.manual_recheck, OLD.test_merge_base_sha, OLD.test_merge_sha
  ) IS NOT (
    NEW.outcome, NEW.attempts, NEW.max_attempts, NEW.expected_base_sha, NEW.expected_head_sha, NEW.started_at,
    NEW.deadline_at, NEW.problem_code, NEW.manual_recheck, NEW.test_merge_base_sha, NEW.test_merge_sha
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_stages_delete AFTER DELETE ON run_conflict_stages
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_attempts_insert AFTER INSERT ON run_conflict_attempts
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_attempts_update AFTER UPDATE ON run_conflict_attempts
  WHEN (
    OLD.attempt, OLD.trigger, OLD.guidance, OLD.merger_model, OLD.observed_model, OLD.expected_base_sha,
    OLD.expected_head_sha, OLD.state, OLD.outcome, OLD.problem_code, OLD.problem_note, OLD.created_at
  ) IS NOT (
    NEW.attempt, NEW.trigger, NEW.guidance, NEW.merger_model, NEW.observed_model, NEW.expected_base_sha,
    NEW.expected_head_sha, NEW.state, NEW.outcome, NEW.problem_code, NEW.problem_note, NEW.created_at
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_conflict_attempts_delete AFTER DELETE ON run_conflict_attempts
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_effects_insert AFTER INSERT ON run_effects
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_effects_update AFTER UPDATE ON run_effects
  WHEN (
    OLD.id, OLD.piece_id, OLD.kind, OLD.subject, OLD.state, OLD.provider_ref, OLD.problem_code, OLD.attempts,
    OLD.reserved_at
  ) IS NOT (
    NEW.id, NEW.piece_id, NEW.kind, NEW.subject, NEW.state, NEW.provider_ref, NEW.problem_code, NEW.attempts,
    NEW.reserved_at
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_effects_delete AFTER DELETE ON run_effects
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_activity_insert AFTER INSERT ON run_activity
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_activity_update AFTER UPDATE ON run_activity
  WHEN (
    OLD.piece_id, OLD.kind, OLD.label, OLD.occurred_at
  ) IS NOT (
    NEW.piece_id, NEW.kind, NEW.label, NEW.occurred_at
  )
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
CREATE TRIGGER snapshot_run_activity_delete AFTER DELETE ON run_activity
  BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = OLD.run_id AND sync_mode = 'owned'; END;
