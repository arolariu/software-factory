CREATE INDEX runs_insights_scope ON runs(requester_id, connection_id, repo_id, id);
CREATE INDEX run_sessions_insights_scope ON run_sessions(run_id, coalesce(observed_at, updated_at));
CREATE INDEX run_sessions_insights_order ON run_sessions(run_id, created_at);
