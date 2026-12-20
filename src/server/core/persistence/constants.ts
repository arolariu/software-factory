/** SQLite filename used as an exclusive process lock inside `dataDir`. */
export const INSTANCE_LOCK_FILENAME = '.factory-instance.sqlite';

/** SQLite error codes indicating that another process holds the exclusive data-directory lock. */
export const INSTANCE_LOCK_BUSY_CODE_PATTERN = /^(SQLITE_BUSY|SQLITE_LOCKED)/;

/** Filename suffix identifying the credential vault SQLite database (`credentials.sqlite`). */
export const VAULT_DB_FILENAME = 'credentials.sqlite';

/** Row batch size used when sanitizing backfilled `run_activity_events` during migration v41. */
export const BACKFILL_SANITIZE_BATCH_SIZE = 500;

/** Fallback event title applied when a backfilled activity row has neither a title nor `sdk_type`. */
export const DEFAULT_ACTIVITY_EVENT_TITLE = 'Activity event';

/** Ordered list of required tables verified by `hasCurrentSchema`. */
export const REQUIRED_SCHEMA_TABLES = [
  'users', 'identities', 'repositories', 'repo_connections', 'repo_snapshots', 'tasks',
  'portal_sessions', 'oauth_intents', 'delegated_grants', 'connection_access', 'copilot_defaults', 'legacy_portal_claims',
  'repository_sources', 'repository_rows', 'repository_sync',
  'management_owner', 'management_pairing', 'management_claims', 'management_pair_attempts',
  'management_flows', 'management_flow_admission', 'management_settings', 'management_audit', 'factory_instance',
  'task_observations', 'task_starts', 'task_controls', 'task_sdk_usage', 'task_start_options',
  'run_defaults', 'runs', 'run_plan_revisions', 'run_pieces', 'run_sessions',
  'run_review_rounds', 'run_effects', 'run_requests', 'run_takeover_intents', 'run_activity', 'run_conflict_stages', 'run_conflict_attempts',
  'run_local_history',
  'run_cost_checkpoints', 'run_workspaces', 'run_local_turns', 'run_local_session_events', 'run_activity_events',
  'repository_issue_updates',
  'issue_brainstorms', 'issue_brainstorm_posts', 'issue_brainstorm_versions',
  'issue_brainstorm_votes', 'issue_brainstorm_requests', 'issue_brainstorm_publications',
  'issue_brainstorm_rounds', 'issue_brainstorm_steps',
  'artifact_branches', 'artifact_effects', 'attachment_batches',
  'work_item_metadata', 'synced_artifact_blobs', 'artifact_metadata_outbox',
  'job_instance_meta', 'job_branch_sync', 'job_records', 'job_versions', 'job_runs',
  'job_draft_publish_effects', 'job_github_launch_effects', 'job_pending_completions',
  'skills', 'skill_versions', 'skill_files', 'agents', 'agent_versions', 'mcp_servers', 'mcp_server_versions', 'mcp_server_secrets', 'mcp_tool_listings',
  'plugins', 'plugin_versions', 'plugin_files',
  'default_loadout_settings', 'default_loadout_skills', 'default_loadout_plugins', 'default_loadout_tools',
  'run_loadouts', 'run_loadout_items', 'run_loadout_blobs',
  'byoc_settings', 'runners', 'runner_pairings', 'runner_copilot_flows', 'runner_artifact_publications', 'runner_artifact_snapshots', 'runner_copilot_grants',
  'byoc_leases', 'byoc_questions', 'byoc_tool_audit',
  'local_git_selections', 'local_git_bindings', 'local_git_operations',
  'identity_grant_bindings', 'connector_profiles', 'repo_connector_bindings',
  'identity_linked_flows',
] as const;

/** Ordered list of required indexes verified by `hasCurrentSchema`. */
export const REQUIRED_SCHEMA_INDEXES = [
  'one_current_connection_per_user_repo', 'one_active_task_per_repo_item', 'repository_sync_in_flight',
  'one_pending_control_per_task',
  'one_active_run_per_issue', 'runs_due', 'runs_by_connection', 'one_approved_revision', 'run_session_ids',
  'one_active_planner', 'one_active_implementer', 'one_active_reviewer', 'run_effects_unsettled', 'run_activity_by_run',
  'one_active_resolver', 'run_conflict_attempts_by_run', 'run_session_run_identity', 'run_cost_checkpoints_by_run',
  'run_sessions_insights_window', 'run_cost_checkpoints_by_session',
  'runs_insights_scope', 'run_sessions_insights_scope', 'run_sessions_insights_order',
  'run_local_turns_active', 'run_local_session_events_by_run', 'run_local_session_events_by_session',
  'run_activity_events_by_run', 'run_activity_events_by_run_level', 'run_activity_events_by_session',
  'run_activity_events_dedup', 'run_activity_events_prune', 'runs_pending_activity_finalization',
  'repository_issue_updates_unsettled',
  'issue_brainstorms_scoped', 'issue_brainstorm_publications_unsettled',
  'issue_brainstorms_library',
  'artifact_effects_unsettled',
  'artifact_metadata_outbox_due',
  'one_default_runner_per_user', 'one_active_copilot_flow_per_runner',
  'job_runs_active',
  'plugins_unique_name', 'mcp_servers_by_owner_plugin',
  'default_loadout_plugins_by_plugin',
  'byoc_leases_active_by_runner', 'byoc_leases_by_run', 'byoc_questions_open_by_run', 'byoc_tool_audit_by_run',
  'local_git_prepared',
  'connector_profiles_by_owner', 'repo_connector_bindings_by_profile',
  'identity_linked_flows_pending',
] as const;
