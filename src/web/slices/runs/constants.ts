import { RUN_LIMITS, RUN_WORK_MODES, TERMINAL_RUN_STATES } from '../../../shared/slices/runs/constants.js';
import type { RunActivityCategoryDto, RunActivityDto, RunActivityLevelDto } from '../../../shared/slices/runs/schemas.js';

/** Polling interval (`8` seconds) for active runs on `RunDetailPage`. */
export const RUN_DETAIL_POLL_MS = 8_000;

/** Polling interval (`5` seconds) for active runs in the embedded `RunView` card. */
export const RUN_VIEW_POLL_MS = 5_000;

/** Polling interval (`30` seconds) for the `RunsPage` queue overview. */
export const RUNS_PAGE_POLL_MS = 30_000;

/** Default fallback polling interval (`3` seconds) when SSE degrades to HTTP polling. */
export const DEFAULT_ACTIVITY_POLL_INTERVAL_MS = 3_000;

/** Polling interval (`30` seconds) for mirrored cross-device run activity tabs. */
export const MIRRORED_ACTIVITY_POLL_INTERVAL_MS = 30_000;

/** Maximum exponential backoff ceiling (`30` seconds) during HTTP activity polling fallback. */
export const DEFAULT_MAX_ACTIVITY_POLL_BACKOFF_MS = 30_000;

/** Stability window (`10` seconds) after SSE `open` before resetting consecutive error counters. */
export const DEFAULT_STABLE_ACTIVITY_CONNECTION_MS = 10_000;

/** Consecutive `EventSource` error threshold (`3`) before degrading to HTTP polling. */
export const MAX_CONSECUTIVE_SSE_ERRORS = 3;

/** HTTP status codes (`401`, `403`, `404`) treated as terminal during activity polling fallback. */
export const NON_RETRYABLE_ACTIVITY_POLL_STATUSES = [401, 403, 404] as const;

/** Default maximum activity events (`2,000`) retained in browser memory. */
export const MAX_CLIENT_ACTIVITY_EVENTS = 2_000;

/** Character threshold (`800`) above which activity event payload details collapse by default. */
export const ACTIVITY_DETAIL_COLLAPSE_CHARS = 800;

/** Line-count threshold (`12`) above which activity event payload details collapse by default. */
export const ACTIVITY_DETAIL_COLLAPSE_LINES = 12;

/** Maximum changed-file lines rendered per page (`500`) in `RunFiles`. */
export const RUN_FILES_LINES_PER_PAGE = 500;

/** Maximum reviewer rounds displayed per piece. */
export const MAX_PIECE_REVIEW_ROUNDS = RUN_LIMITS.maxReviewRounds;

/** Terminal run states across `RunsPage`, `RunDetailPage`, `RunView`, and `RunActivityTab`. */
export const TERMINAL_RUN_STATE_SET = new Set<string>(TERMINAL_RUN_STATES);

/** Ordered tab identifiers rendered on `RunDetailPage`. */
export const RUN_DETAIL_TABS = [
  'overview',
  'pieces',
  'plan',
  'files',
  'sessions',
  'activity',
  'cost',
] as const;

/** Ordered active pipeline stage definitions (excluding `held` and `done`). */
export const PIPELINE_STAGES = [
  { id: 'plan', label: 'Plan' },
  { id: 'approve', label: 'Approve' },
  { id: 'build', label: 'Build' },
  { id: 'review', label: 'Review' },
  { id: 'resolve_conflicts', label: 'Resolve conflicts' },
  { id: 'merge', label: 'Merge' },
] as const;

/** Human-readable work mode labels keyed by `workMode`. */
export const WORK_MODE_LABELS = {
  github_managed: 'GitHub-managed',
  factory_managed: 'Factory-managed',
} as const;

export const isWorkMode = (mode: unknown): mode is (typeof RUN_WORK_MODES)[number] =>
  RUN_WORK_MODES.some((supported) => supported === mode);

/** Activity verbosity level options with compact badge tags. */
export const ACTIVITY_LEVEL_OPTIONS: readonly {
  id: RunActivityLevelDto;
  label: string;
  tag: string;
}[] = [
  { id: 'error', label: 'Error', tag: 'ERR' },
  { id: 'warn', label: 'Warn', tag: 'WARN' },
  { id: 'info', label: 'Info', tag: 'INFO' },
  { id: 'debug', label: 'Debug', tag: 'DBG' },
  { id: 'trace', label: 'Trace', tag: 'TRC' },
];

/** Compact badge tags keyed by activity level. */
export const ACTIVITY_LEVEL_TAGS: Readonly<Record<RunActivityLevelDto, string>> = {
  error: 'ERR',
  warn: 'WARN',
  info: 'INFO',
  debug: 'DBG',
  trace: 'TRC',
};

/** Activity event category filter options with compact badge tags. */
export const ACTIVITY_CATEGORY_OPTIONS: readonly {
  id: RunActivityCategoryDto;
  label: string;
  tag: string;
}[] = [
  { id: 'tool', label: 'Tools', tag: 'TOOL' },
  { id: 'subagent', label: 'Sub-agents', tag: 'SUBAGENT' },
  { id: 'skill', label: 'Skills', tag: 'SKILL' },
  { id: 'message', label: 'Messages', tag: 'MESSAGE' },
  { id: 'reasoning', label: 'Reasoning', tag: 'REASONING' },
  { id: 'permission', label: 'Permissions', tag: 'PERM' },
  { id: 'hook', label: 'Hooks', tag: 'HOOK' },
  { id: 'mcp', label: 'MCP', tag: 'MCP' },
  { id: 'context', label: 'Context', tag: 'CONTEXT' },
  { id: 'usage', label: 'Usage', tag: 'USAGE' },
  { id: 'lifecycle', label: 'Lifecycle', tag: 'LIFECYCLE' },
  { id: 'error', label: 'Errors', tag: 'ERROR' },
  { id: 'other', label: 'Other', tag: 'OTHER' },
];

/** Compact badge tags keyed by activity event category. */
export const ACTIVITY_CATEGORY_TAGS: Readonly<Record<RunActivityCategoryDto, string>> =
  Object.fromEntries(ACTIVITY_CATEGORY_OPTIONS.map((c) => [c.id, c.tag])) as Readonly<
    Record<RunActivityCategoryDto, string>
  >;

/** Zeroed activity level count snapshot. */
export const EMPTY_ACTIVITY_LEVEL_COUNTS: RunActivityDto['levelCounts'] = {
  error: 0,
  warn: 0,
  info: 0,
  debug: 0,
  trace: 0,
};

/** SDK event types representing intermediate progress frames rather than terminal node states. */
export const PROGRESS_ACTIVITY_SDK_TYPES: ReadonlySet<string> = new Set([
  'tool.shell_output',
  'tool.execution_partial_result',
  'tool.execution_progress',
  'hook.progress',
]);
