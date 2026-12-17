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
