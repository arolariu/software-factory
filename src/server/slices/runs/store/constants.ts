import { ACTIVITY_CATEGORIES, type RunState } from '../types.js';

/** Retention window (`30` days) for `run_local_session_events` and debug/trace `run_activity_events` on terminal runs. */
export const LOCAL_SESSION_EVENT_RETENTION_MS = 30 * 86_400_000;

/** Backward-compatible camelCase alias for {@link LOCAL_SESSION_EVENT_RETENTION_MS}. */
export const localSessionEventRetentionMs = LOCAL_SESSION_EVENT_RETENTION_MS;

/** SQL `WHERE` predicate matching all non-terminal run states. */
export const NONTERMINAL_RUN_SQL = "state NOT IN ('completed','rejected','stopped','failed')";

/** Run states considered blocked on owner action, authentication, or recovery. */
export const BLOCKED_RUN_STATES: readonly RunState[] = [
  'needs_attention',
  'needs_auth',
  'needs_recovery',
];

/** Run states eligible to be stored as `resume_state` during cross-device factory-managed transfer. */
export const RESUMABLE_RUN_STATES: readonly RunState[] = [
  'planning',
  'awaiting_approval',
  'filing',
  'working',
  'waiting_for_merge',
  'resolving_conflicts',
  'ready_for_review',
  'stopping',
];

/** Set of valid activity event categories accepted by `activityEvents` query filters. */
export const ALLOWED_ACTIVITY_CATEGORIES: ReadonlySet<string> = new Set(ACTIVITY_CATEGORIES);

/** Maximum character length for `run_activity.label` (`200`). */
export const MAX_ACTIVITY_LABEL_CHARS = 200;

/** Maximum character length for `run_activity_events.title` (`300`). */
export const MAX_ACTIVITY_EVENT_TITLE_CHARS = 300;

/** Maximum character length for correlation `event_id`/`source_version` strings (`256`). */
export const MAX_STORE_EVENT_ID_CHARS = 256;

/** Maximum character length for agent package/name labels on `run_local_turns` (`64`). */
export const MAX_AGENT_LABEL_CHARS = 64;

/** Maximum serialized JSON byte/char ceiling for `agent_skills_json` and `agent_scripts_json` (`4,096`). */
export const MAX_AGENT_LIST_JSON_CHARS = 4_096;

/** Maximum status transitions retained on `run_local_turns.status_history_json` (`32`). */
export const MAX_LOCAL_TURN_HISTORY_ITEMS = 32;

/** Maximum character length for `run_local_turns.error_note` and `error_detail` (`2,000`). */
export const MAX_LOCAL_ERROR_CHARS = 2_000;

/** Maximum character length for `run_local_turns.exit_signal` (`32`). */
export const MAX_LOCAL_SIGNAL_CHARS = 32;

/** Maximum character length for `run_local_turns.prompt_summary` (`500`). */
export const MAX_LOCAL_PROMPT_SUMMARY_CHARS = 500;

/** Maximum character length for `run_local_turns.last_output_excerpt` (`1,000`). */
export const MAX_LOCAL_OUTPUT_EXCERPT_CHARS = 1_000;

/** Default page limit (`200`) for `localSessionEvents` and `activityEvents`. */
export const DEFAULT_EVENT_PAGE_LIMIT = 200;

/** Maximum page limit (`501`) for `localSessionEvents` and `activityEvents` (`500` items + lookahead). */
export const MAX_EVENT_PAGE_LIMIT = 501;
