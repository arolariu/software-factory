ALTER TABLE runners ADD COLUMN engine_available INTEGER NOT NULL DEFAULT 0
  CHECK (engine_available IN (0, 1));
ALTER TABLE runners ADD COLUMN copilot_token_lent INTEGER NOT NULL DEFAULT 0
  CHECK (copilot_token_lent IN (0, 1));

CREATE TABLE byoc_leases (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  session_row_id TEXT NOT NULL REFERENCES run_sessions(id) ON DELETE CASCADE,
  runner_id TEXT NOT NULL REFERENCES runners(id),
  epoch INTEGER NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer', 'resolver')),
  pass_kind TEXT NOT NULL CHECK (pass_kind IN (
    'planner_initial', 'planner_revise', 'planner_fix', 'planner_replan',
    'implement_piece', 'review_piece', 'fix_piece', 'resolve_conflicts', 'fix_visual_evidence'
  )),
  state TEXT NOT NULL CHECK (state IN (
    'queued', 'offered', 'active', 'waiting_owner', 'lapsed', 'completed', 'failed', 'revoked'
  )),
  offer_payload_json TEXT NOT NULL CHECK (json_valid(offer_payload_json)),
  last_acked_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_acked_seq >= 0),
  result_sha TEXT CHECK (result_sha IS NULL OR
    (length(result_sha) BETWEEN 40 AND 64 AND result_sha NOT GLOB '*[^0-9a-f]*')),
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) BETWEEN 1 AND 80),
  error_category TEXT CHECK (error_category IS NULL OR error_category IN (
    'startup', 'auth', 'timeout', 'stalled', 'process_exit',
    'tool_error', 'permission_denied', 'validation', 'interrupted', 'unknown'
  )),
  error_note TEXT CHECK (error_note IS NULL OR length(error_note) <= 2000),
  consecutive_declines INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_declines >= 0),
  offered_at INTEGER CHECK (offered_at IS NULL OR offered_at >= 0),
  accepted_at INTEGER CHECK (accepted_at IS NULL OR accepted_at >= 0),
  lapsed_at INTEGER CHECK (lapsed_at IS NULL OR lapsed_at >= 0),
  lapse_deadline_at INTEGER CHECK (lapse_deadline_at IS NULL OR lapse_deadline_at >= 0),
  ended_at INTEGER CHECK (ended_at IS NULL OR ended_at >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

CREATE INDEX byoc_leases_active_by_runner
  ON byoc_leases(runner_id, state)
  WHERE state IN ('queued', 'offered', 'active', 'waiting_owner', 'lapsed');
CREATE INDEX byoc_leases_by_run ON byoc_leases(run_id, created_at, id);

CREATE TABLE byoc_questions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  lease_id TEXT NOT NULL REFERENCES byoc_leases(id) ON DELETE CASCADE,
  session_row_id TEXT NOT NULL REFERENCES run_sessions(id) ON DELETE CASCADE,
  question TEXT NOT NULL CHECK (length(question) BETWEEN 1 AND 2000),
  choices_json TEXT CHECK (choices_json IS NULL OR json_valid(choices_json)),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'answered', 'expired', 'cancelled')),
  answer TEXT CHECK (answer IS NULL OR length(answer) BETWEEN 1 AND 4000),
  delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  answered_at INTEGER CHECK (answered_at IS NULL OR answered_at >= 0),
  CHECK ((state = 'answered') = (answer IS NOT NULL AND answered_at IS NOT NULL))
) STRICT;

CREATE INDEX byoc_questions_open_by_run
  ON byoc_questions(run_id, created_at, id)
  WHERE state = 'open';

CREATE TABLE byoc_tool_audit (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  session_row_id TEXT NOT NULL REFERENCES run_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer', 'resolver')),
  server_id TEXT NOT NULL CHECK (length(server_id) BETWEEN 1 AND 128),
  tool_name TEXT NOT NULL CHECK (length(tool_name) BETWEEN 1 AND 256),
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'refused', 'error', 'timeout')),
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) BETWEEN 1 AND 80),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  request_bytes INTEGER NOT NULL CHECK (request_bytes >= 0),
  response_bytes INTEGER NOT NULL CHECK (response_bytes >= 0),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0)
) STRICT;

CREATE INDEX byoc_tool_audit_by_run ON byoc_tool_audit(run_id, occurred_at, id);
