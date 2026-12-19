import {
  LOCAL_FAILURE_CATEGORIES,
  LOCAL_PASS_KINDS,
  LOCAL_TURN_STATUSES,
  PIECE_BLOCKERS,
  PIECE_STATES,
  RUN_LIMITS,
  RUN_STATES,
  RUN_WORK_MODES,
  TERMINAL_RUN_STATES,
} from '../../../shared/slices/runs/constants.js';

export {
  LOCAL_FAILURE_CATEGORIES,
  LOCAL_PASS_KINDS,
  LOCAL_TURN_STATUSES,
  PIECE_BLOCKERS,
  PIECE_STATES,
  RUN_LIMITS,
  RUN_STATES,
  RUN_WORK_MODES,
  TERMINAL_RUN_STATES,
};

/** External provider effect kinds recorded in the `run_effects` idempotency ledger. */
export const EFFECT_KINDS = [
  'create_session',
  'resume_session',
  'create_issue',
  'link_sub_issue',
  'add_dependency',
  'post_comment',
  'assign_copilot',
  'unassign_copilot',
  'approve_workflow_run',
  'request_copilot_review',
  'mark_ready',
  'merge_pull',
  'push_branch',
  'create_pull',
  'update_pull_body',
] as const;

/** Local Git workspace lifecycle states persisted in `run_workspaces`. */
export const WORKSPACE_STATES = ['provisioning', 'ready', 'busy', 'retained', 'cleaned'] as const;

/** Legacy/console event kinds recorded in `run_local_session_events`. */
export const LOCAL_SESSION_EVENT_KINDS = [
  'status',
  'prompt',
  'assistant_message',
  'tool_start',
  'tool_result',
  'permission',
  'retry',
  'error',
  'usage',
  'truncated',
] as const;

/** Subject prefix for GitHub PR `@copilot` comments requesting before/after visual evidence. */
export const VISUAL_EVIDENCE_PREFIX = 'mention:visual-evidence:';

/** Attention code recorded when a run pull request is missing required before/after visual evidence. */
export const VISUAL_EVIDENCE_ATTENTION_CODE = 'VISUAL_EVIDENCE_INVALID';

/** Maximum wait duration (`30` minutes) before pending CI checks stop blocking a review round. */
export const CHECKS_WAIT_MS = 1_800_000;

/** Delay (`10` seconds) before reconciling an `in_flight` or `uncertain` provider effect. */
export const RECONCILE_DELAY_MS = 10_000;

/** Maximum uncertain effect attempts (`3`) before abandoning an absent provider effect as failed. */
export const MAX_UNCERTAIN_ATTEMPTS = 3;

/** Maximum wait (`30` minutes) for a scheduled native Copilot PR code review before abandoning. */
export const COPILOT_REVIEW_WAIT_MS = 1_800_000;

/** Clock-skew lookback window (`5` minutes) when scanning GitHub issues/comments by Software Factory marker. */
export const MARKER_LOOKBACK_WINDOW_MS = 300_000;

/** Maximum inline byte size (`256 KiB`) for pull-request file source and patch previews. */
export const MAX_PULL_FILE_PREVIEW_BYTES = 262_144;

/** Maximum number of pull-request files indexed for live inline source/diff preview (`100`). */
export const MAX_LIVE_PULL_FILES = 100;

/** Maximum byte length (`32 KiB`) for a trailing v1 plan or verdict JSON code block. */
export const MAX_JSON_BLOCK_BYTES = 32_768;

/** Capability probe cache TTL (`60` seconds) per connection generation and Copilot account. */
export const CAPABILITY_PROBE_LIFETIME_MS = 60_000;

/** Maximum sessions inspected per background cost-hydration pass (`50`). */
export const COST_HYDRATION_MAX_CANDIDATES = 50;

/** Overall wall-clock timeout (`30` seconds) for a single background cost-hydration pass. */
export const COST_HYDRATION_PASS_TIMEOUT_MS = 30_000;

/** Per-source RPC timeout (`5` seconds) during background cost hydration. */
export const COST_HYDRATION_SOURCE_TIMEOUT_MS = 5_000;

/** Canonical fake base `main` commit SHA used by deterministic run tests. */
export const FAKE_BASE_MAIN_SHA = 'ba5e000000000000000000000000000000000000';

/** HTTP route path for connection run options (`GET /api/connections/:id/run-options`). */
export const CONNECTION_RUN_OPTIONS_ROUTE_PATH = '/api/connections/:id/run-options';

/** HTTP route path for connection active runs list and start (`GET|POST /api/connections/:id/runs`). */
export const CONNECTION_RUNS_ROUTE_PATH = '/api/connections/:id/runs';

/** HTTP route path for cross-repository runs overview (`GET /api/runs`). */
export const RUNS_OVERVIEW_ROUTE_PATH = '/api/runs';

/** HTTP route path for run detail (`GET /api/runs/:id`). */
export const RUN_DETAIL_ROUTE_PATH = '/api/runs/:id';

/** Read-only disclosure of a piece decision, not a command or an advancing tick. */
export const RUN_PIECE_DECISION_ROUTE_PATH = '/api/runs/:id/piece-decisions/:decisionId';

/** HTTP route path for paginated run activity (`GET /api/runs/:id/activity`). */
export const RUN_ACTIVITY_ROUTE_PATH = '/api/runs/:id/activity';

/** HTTP route path for SSE run activity stream (`GET /api/runs/:id/activity/stream`). */
export const RUN_ACTIVITY_STREAM_ROUTE_PATH = '/api/runs/:id/activity/stream';

/** HTTP route path for live pull-request inspection (`GET /api/runs/:id/pull`). */
export const RUN_PULL_ROUTE_PATH = '/api/runs/:id/pull';

/** HTTP route path for live pull-request file source/diff preview (`GET /api/runs/:id/pull/file`). */
export const RUN_PULL_FILE_ROUTE_PATH = '/api/runs/:id/pull/file';

/** HTTP route path for cross-device takeover preview (`GET /api/runs/:id/takeover-preview`). */
export const RUN_TAKEOVER_PREVIEW_ROUTE_PATH = '/api/runs/:id/takeover-preview';

/** HTTP route path for cross-device takeover claim (`POST /api/runs/:id/takeover`). */
export const RUN_TAKEOVER_ROUTE_PATH = '/api/runs/:id/takeover';

/** HTTP route path for owner-confirmed PR merge (`POST /api/runs/:id/merge`). */
export const RUN_MERGE_ROUTE_PATH = '/api/runs/:id/merge';

/** HTTP route path for answering a BYOC runner question (`POST /api/runs/:id/questions/:questionId/answer`). */
export const RUN_QUESTION_ANSWER_ROUTE_PATH = '/api/runs/:id/questions/:questionId/answer';

/** HTTP route path for plan revision decisions (`POST /api/runs/:id/plan-decisions`). */
export const RUN_PLAN_DECISIONS_ROUTE_PATH = '/api/runs/:id/plan-decisions';

/** HTTP route path for run and piece recovery actions (`POST /api/runs/:id/actions`). */
export const RUN_ACTIONS_ROUTE_PATH = '/api/runs/:id/actions';

/** HTTP route path for stopping an active run (`POST /api/runs/:id/stop`). */
export const RUN_STOP_ROUTE_PATH = '/api/runs/:id/stop';

/** HTTP route path for refreshing live GitHub/branch run state (`POST /api/runs/:id/refresh`). */
export const RUN_REFRESH_ROUTE_PATH = '/api/runs/:id/refresh';

/** HTTP route path for reading and updating default Copilot run models (`GET|PUT /api/copilot/run-defaults`). */
export const RUN_DEFAULTS_ROUTE_PATH = '/api/copilot/run-defaults';

/** Keepalive comment interval (`15` seconds) on open `/api/runs/:id/activity/stream` SSE connections. */
export const SSE_KEEPALIVE_INTERVAL_MS = 15_000;

/** OpenTelemetry tracer name for `/api/runs/:id/activity/stream` spans. */
export const SSE_TRACER_NAME = 'software-factory.sse';

/** Numeric `Last-Event-ID` header validation pattern (`0`..`15` digits, no leading zeros). */
export const LAST_EVENT_ID_PATTERN = /^(?:0|[1-9][0-9]{0,14})$/;

/** Domain-separation string for HMAC-derived run command request idempotency keys. */
export const RUN_REQUEST_KEY_DOMAIN = 'software-factory/run-requests/v1';

/** Domain-separation prefix for HMAC-signed pull-file proof digests. */
export const RUN_PULL_FILE_PROOF_PREFIX = 'run-pull-file.';

/** Maximum character length (`64 KiB`) for live `plan.md` / `adr.md` previews read from GitHub. */
export const MAX_LIVE_DOC_CHARS = 65_536;

/** Maximum entries retained per in-memory LRU cache (`filesBySha`, `docsBySha`, `livePullCache`). */
export const MAX_PULL_CACHE_ENTRIES = 64;

/** TTL (`15` seconds) for cached live pull-request status snapshots. */
export const LIVE_PULL_CACHE_TTL_MS = 15_000;

/** Maximum active BYOC SDK event normalizer instances retained in memory. */
export const MAX_BYOC_NORMALIZERS = 256;

/**Replay page size (`500` events) when streaming SQLite activity events over SSE. */
export const ACTIVITY_REPLAY_PAGE_SIZE = 500;

/** Default page limit (`50`) for `GET /api/connections/:id/runs`. */
export const DEFAULT_RUNS_LIST_LIMIT = 50;

/** Maximum legacy lifecycle activity entries (`30`) included on `GET /api/runs/:id`. */
export const DETAIL_ACTIVITY_LIMIT = 30;

/** Default page limit (`200`) for `GET /api/runs/:id/activity`. */
export const DEFAULT_ACTIVITY_PAGE_LIMIT = 200;

/** Maximum page limit (`500`) for `GET /api/runs/:id/activity`. */
export const MAX_ACTIVITY_PAGE_LIMIT = 500;

