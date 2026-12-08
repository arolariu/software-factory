CREATE INDEX run_sessions_insights_window ON run_sessions(coalesce(observed_at, updated_at), run_id);
CREATE INDEX run_cost_checkpoints_by_session ON run_cost_checkpoints(run_id, run_session_id);
