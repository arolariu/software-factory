ALTER TABLE run_local_turns ADD COLUMN failure_category TEXT
  CHECK (failure_category IS NULL OR failure_category IN (
    'startup', 'auth', 'timeout', 'stalled', 'process_exit',
    'tool_error', 'permission_denied', 'validation', 'interrupted', 'unknown'
  ));
ALTER TABLE run_local_turns ADD COLUMN error_detail TEXT
  CHECK (error_detail IS NULL OR length(error_detail) <= 2000);
ALTER TABLE run_local_turns ADD COLUMN exit_code INTEGER;
ALTER TABLE run_local_turns ADD COLUMN exit_signal TEXT
  CHECK (exit_signal IS NULL OR length(exit_signal) <= 32);
ALTER TABLE run_local_turns ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0
  CHECK (retry_count >= 0);
ALTER TABLE run_local_turns ADD COLUMN tool_call_count INTEGER NOT NULL DEFAULT 0
  CHECK (tool_call_count >= 0);
ALTER TABLE run_local_turns ADD COLUMN failed_tool_count INTEGER NOT NULL DEFAULT 0
  CHECK (failed_tool_count >= 0);
ALTER TABLE run_local_turns ADD COLUMN prompt_summary TEXT
  CHECK (prompt_summary IS NULL OR length(prompt_summary) <= 500);
ALTER TABLE run_local_turns ADD COLUMN last_output_excerpt TEXT
  CHECK (last_output_excerpt IS NULL OR length(last_output_excerpt) <= 1000);
ALTER TABLE run_local_turns ADD COLUMN status_history_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(status_history_json) AND length(status_history_json) <= 16000);

CREATE TABLE run_local_session_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  session_row_id TEXT NOT NULL REFERENCES run_sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN (
    'status', 'prompt', 'assistant_message', 'tool_start', 'tool_result',
    'permission', 'retry', 'error', 'usage', 'truncated'
  )),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(payload_json) <= 16384),
  occurred_at INTEGER NOT NULL
) STRICT;
CREATE INDEX run_local_session_events_by_run ON run_local_session_events(run_id, seq);
CREATE INDEX run_local_session_events_by_session ON run_local_session_events(session_row_id, seq);
