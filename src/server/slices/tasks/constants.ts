/** Route path for `GET` and `POST /api/connections/:id/tasks`. */
export const CONNECTION_TASKS_ROUTE_PATH = '/api/connections/:id/tasks';

/** Route path for `GET /api/active-sessions`. */
export const ACTIVE_SESSIONS_ROUTE_PATH = '/api/active-sessions';

/** Route path for `GET /api/unlinked-sessions`. */
export const UNLINKED_SESSIONS_ROUTE_PATH = '/api/unlinked-sessions';

/** Route path for `GET /api/tasks/:id`. */
export const TASK_DETAIL_ROUTE_PATH = '/api/tasks/:id';

/** Route path for `GET /api/tasks/:id/activity`. */
export const TASK_ACTIVITY_ROUTE_PATH = '/api/tasks/:id/activity';

/** Route path for `GET /api/tasks/:id/cloud-status`. */
export const TASK_CLOUD_STATUS_ROUTE_PATH = '/api/tasks/:id/cloud-status';

/** Route path for `GET /api/connections/:id/task-options`. */
export const TASK_OPTIONS_ROUTE_PATH = '/api/connections/:id/task-options';

/** Route path for `GET /api/statistics`. */
export const STATISTICS_ROUTE_PATH = '/api/statistics';

/** Route path for `POST /api/tasks/:id/inputs`. */
export const TASK_INPUTS_ROUTE_PATH = '/api/tasks/:id/inputs';

/** Route path for `POST /api/tasks/:id/archive`. */
export const TASK_ARCHIVE_ROUTE_PATH = '/api/tasks/:id/archive';

/** Route path for `POST /api/tasks/:id/record-cloud-outcome`. */
export const TASK_RECORD_CLOUD_OUTCOME_ROUTE_PATH = '/api/tasks/:id/record-cloud-outcome';

/** Freshness window in milliseconds (`15m`) for active task session observations. */
export const OBSERVATION_LIFETIME_MS = 15 * 60_000;

/** Default page limit (`50`) for `GET /api/connections/:id/tasks`. */
export const DEFAULT_TASKS_PAGE_LIMIT = 50;

/** Maximum valid Unix epoch millisecond timestamp (`9999-12-31T23:59:59.999Z`) accepted for usage observations. */
export const MAX_OBSERVED_AT_MS = 253_402_300_799_999;

/** Timeout window in milliseconds (`30s`) while sampling Copilot SDK usage metrics after turn completion. */
export const CLOUD_USAGE_SAMPLE_TIMEOUT_MS = 30_000;

/** Overall deadline in milliseconds (`60s`) for a remote cloud task probe session. */
export const CLOUD_PROBE_DEADLINE_MS = 60_000;

/** Copilot SDK runtime wrapper timeout in milliseconds (`65s`) for `probeCloudTaskWithSdk`. */
export const CLOUD_PROBE_RUNTIME_TIMEOUT_MS = 65_000;

/** Timeout in milliseconds (`10s`) for `GET /agents/repos/:owner/:repo/tasks/:id` status checks. */
export const CLOUD_STATUS_TIMEOUT_MS = 10_000;

/** GitHub REST API version header sent to `/agents/repos/:owner/:repo/tasks/:id`. */
export const GITHUB_AGENTS_API_VERSION = '2026-03-10';

/** Canonical HTTPS loopback origin required by the isolated Copilot portal trial. */
export const CLOUD_TRIAL_ORIGIN = 'https://factory-trial.localhost:3444';

/** Maximum consecutive transient admission deferrals (`3`) before failing an unclaimed queued task. */
export const MAX_SUPERVISED_LAUNCH_DEFERS = 3;

/** Maximum `Retry-After` duration in seconds (`60s`) tolerated before failing an unclaimed queued task. */
export const MAX_SUPERVISED_RETRY_AFTER_SECONDS = 60;

/** Definitive `ApiFailure` codes that fail an unclaimed queued task immediately without retry. */
export const DEFINITIVE_LAUNCH_FAILURE_CODES = [
  'AUTH_REQUIRED',
  'ACCESS_DENIED',
  'COPILOT_REAUTH_REQUIRED',
  'CAPABILITY_UNAVAILABLE',
  'NOT_FOUND',
  'INVALID_REQUEST',
] as const;

/** Anchored pattern matching positive decimal GitHub numeric identifiers (`1..20` digits). */
export const GITHUB_DECIMAL_ID_PATTERN = /^[1-9][0-9]{0,19}$/;

/** Anchored pattern matching positive decimal issue numbers (`1..`). */
export const POSITIVE_WORK_ITEM_KEY_PATTERN = /^[1-9][0-9]*$/;
