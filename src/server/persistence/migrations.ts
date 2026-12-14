import { readFileSync } from 'node:fs';
import type SQLite from 'better-sqlite3';

interface Migration {
  version: number;
  sql: string;
}

const readMigration = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');

const migrations: readonly Migration[] = [
  { version: 1, sql: readMigration('./001-foundation.sql') },
  { version: 2, sql: readMigration('./002-identity.sql') },
  { version: 3, sql: readMigration('./003-repository-sync.sql') },
  { version: 4, sql: readMigration('./004-management.sql') },
  { version: 5, sql: readMigration('./005-management-authorization.sql') },
  { version: 6, sql: readMigration('./006-task-observations.sql') },
  { version: 7, sql: readMigration('./007-supervised-starts.sql') },
  { version: 8, sql: readMigration('./008-task-controls.sql') },
  { version: 9, sql: readMigration('./009-task-sdk-usage.sql') },
  { version: 10, sql: readMigration('./010-task-start-options.sql') },
  { version: 11, sql: readMigration('./011-team-runs.sql') },
  { version: 12, sql: readMigration('./012-capability-stores.sql') },
  { version: 13, sql: readMigration('./013-run-merge-effect.sql') },
  { version: 14, sql: readMigration('./014-piece-retry-guidance-and-skip.sql') },
  { version: 15, sql: readMigration('./20261204204000-runs-conflict-stage.sql') },
  { version: 16, sql: readMigration('./20261205183600-runs-pull-draft.sql') },
  { version: 17, sql: readMigration('./20261205210000-runs-conflict-check-evidence.sql') },
  { version: 18, sql: readMigration('./20261205220000-runs-copilot-api-review.sql') },
  { version: 19, sql: readMigration('./20261204184200-runs-custom-instructions.sql') },
  { version: 20, sql: readMigration('./20261205230000-runs-merger-model.sql') },
  { version: 21, sql: readMigration('./20261206010000-runs-model-source.sql') },
  { version: 22, sql: readMigration('./20261205230210-runs-cost-checkpoints.sql') },
  { version: 23, sql: readMigration('./20261206085000-runs-conflict-attempts.sql') },
  { version: 24, sql: readMigration('./20261207110000-management-visual-evidence.sql') },
  { version: 25, sql: readMigration('./20261207090000-repositories-issue-updates.sql') },
  { version: 26, sql: readMigration('./20261208140000-runs-insights-window.sql') },
  { version: 27, sql: readMigration('./20261209083000-runs-insights-scope.sql') },
  { version: 28, sql: readMigration('./20261209170000-identity-login.sql') },
  { version: 29, sql: readMigration('./20261209170100-repositories-artifact-branch-store.sql') },
  { version: 30, sql: readMigration('./20261210140000-byoc-runners-and-pairings.sql') },
  { version: 31, sql: readMigration('./20261210140100-identity-runner-copilot-grants.sql') },
  { version: 32, sql: readMigration('./20261210150000-jobs-store.sql') },
  { version: 33, sql: readMigration('./20261211120000-management-factory-instance.sql') },
  { version: 34, sql: readMigration('./20261211120100-repositories-branch-metadata-sync.sql') },
  { version: 35, sql: readMigration('./20261211120200-runs-cross-device-ownership.sql') },
  { version: 36, sql: readMigration('./20261211130000-runs-factory-managed-local.sql') },
  { version: 37, sql: readMigration('./20261212120000-runs-local-session-telemetry.sql') },
  { version: 38, sql: readMigration('./20261213151500-management-local-concurrency.sql') },
  { version: 39, sql: readMigration('./20261213153000-capabilities-agents.sql') },
  { version: 40, sql: readMigration('./20261213180000-capabilities-plugins.sql') },
  { version: 41, sql: readMigration('./20261213190000-runs-byoc-work-mode.sql') },
  { version: 42, sql: readMigration('./20261213190100-capabilities-run-loadouts.sql') },
  { version: 43, sql: readMigration('./20261213190200-byoc-leases-questions-audit.sql') },
];

const requiredTables = [
  'users', 'identities', 'repositories', 'repo_connections', 'repo_snapshots', 'tasks',
  'portal_sessions', 'oauth_intents', 'delegated_grants', 'connection_access', 'copilot_defaults', 'legacy_portal_claims',
  'repository_sources', 'repository_rows', 'repository_sync',
  'management_owner', 'management_pairing', 'management_claims', 'management_pair_attempts',
  'management_flows', 'management_flow_admission', 'management_settings', 'management_audit', 'factory_instance',
  'task_observations', 'task_starts', 'task_controls', 'task_sdk_usage', 'task_start_options',
  'run_defaults', 'runs', 'run_plan_revisions', 'run_pieces', 'run_sessions',
  'run_review_rounds', 'run_effects', 'run_requests', 'run_takeover_intents', 'run_activity', 'run_conflict_stages', 'run_conflict_attempts',
  'run_cost_checkpoints', 'run_workspaces', 'run_local_turns', 'run_local_session_events',
  'repository_issue_updates',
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
];
const requiredIndexes = [
  'one_current_connection_per_user_repo', 'one_active_task_per_repo_item', 'repository_sync_in_flight',
  'one_pending_control_per_task',
  'one_active_run_per_issue', 'runs_due', 'runs_by_connection', 'one_approved_revision', 'run_session_ids',
  'one_active_planner', 'one_active_implementer', 'one_active_reviewer', 'run_effects_unsettled', 'run_activity_by_run',
  'one_active_resolver', 'run_conflict_attempts_by_run', 'run_session_run_identity', 'run_cost_checkpoints_by_run',
  'run_sessions_insights_window', 'run_cost_checkpoints_by_session',
  'runs_insights_scope', 'run_sessions_insights_scope', 'run_sessions_insights_order',
  'run_local_turns_active', 'run_local_session_events_by_run', 'run_local_session_events_by_session',
  'repository_issue_updates_unsettled',
  'artifact_effects_unsettled',
  'artifact_metadata_outbox_due',
  'one_default_runner_per_user', 'one_active_copilot_flow_per_runner',
  'job_runs_active',
  'plugins_unique_name', 'mcp_servers_by_owner_plugin',
  'default_loadout_plugins_by_plugin',
  'byoc_leases_active_by_runner', 'byoc_leases_by_run', 'byoc_questions_open_by_run', 'byoc_tool_audit_by_run',
];

export const schemaVersion = migrations.length;

export function hasCurrentSchema(db: SQLite.Database): boolean {
  if (!db.open || db.pragma('user_version', { simple: true }) !== migrations.length) return false;
  const rows = db.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('table', 'index')")
    .all() as { name: string; type: string }[];
  const objects = new Map(rows.map(({ name, type }) => [name, type]));
  return requiredTables.every((name) => objects.get(name) === 'table') &&
    requiredIndexes.every((name) => objects.get(name) === 'index');
}

export function migrate(db: SQLite.Database, steps = migrations): void {
  if (steps.some(({ version }, index) => version !== index + 1)) {
    throw new Error('Migration versions must be contiguous.');
  }
  const version = () => db.pragma('user_version', { simple: true }) as number;
  if (version() > steps.length) throw new Error('The database requires a newer image.');

  const apply = db.transaction(({ version: next, sql }: Migration) => {
    if (version() >= next) return;
    db.exec(sql);
    const fkErrors = db.pragma('foreign_key_check') as unknown[];
    if (fkErrors.length > 0) throw new Error('Migration violated foreign key constraints.');
    db.pragma(`user_version = ${next}`);
  });
  const pending = steps.slice(version());
  if (pending.length === 0) return;
  const fkEnabled = db.pragma('foreign_keys', { simple: true }) === 1;
  if (fkEnabled) db.pragma('foreign_keys = OFF');
  try {
    for (const step of pending) apply.immediate(step);
  } finally {
    if (fkEnabled) db.pragma('foreign_keys = ON');
  }
}
