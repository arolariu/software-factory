/** Supported execution work modes across Software Factory runs. */
export const RUN_WORK_MODES = ['github_managed', 'factory_managed'] as const;

/** Complete union of non-terminal and terminal Software Factory run states. */
export const RUN_STATES = [
  'planning',
  'awaiting_approval',
  'filing',
  'working',
  'waiting_for_merge',
  'resolving_conflicts',
  'ready_for_review',
  'completed',
  'needs_attention',
  'needs_auth',
  'needs_recovery',
  'stopping',
  'rejected',
  'stopped',
  'failed',
] as const;

/** Terminal lifecycle states for a Software Factory run. */
export const TERMINAL_RUN_STATES = ['completed', 'rejected', 'stopped', 'failed'] as const;

/** Every reason the server records as `attentionCode` when it holds or ends a run. */
export const RUN_ATTENTION_CODES = [
  'PLANNER_WAITING',
  'PLAN_INVALID',
  'PLANNING_FAILED',
  'PLAN_UNCHANGED',
  'PLAN_INCOMPATIBLE',
  'LOCAL_SESSION_TIMEOUT',
  'LOCAL_SESSION_TRANSFERRED',
  'WORKSPACE_ERROR',
  'WORKSPACE_DIVERGED',
  'PIECES_BLOCKED',
  'RUNS_DISABLED',
  'VISUAL_EVIDENCE_INVALID',
  'PULL_CLOSED',
  'PULL_HEAD_INVALID',
  'CONFLICT_RESOLUTION_UNAVAILABLE',
  'CONFLICT_TARGET_UNSUPPORTED',
  'CONFLICT_RESOLUTION_TIMEOUT',
  'CONFLICT_RESOLUTION_FAILED',
  'CONFLICT_BASE_NOT_CONTAINED',
  'CONFLICT_MARKERS_PRESENT',
  'CONFLICT_MARKER_SCAN_INCOMPLETE',
  'CONFLICT_CHECKS_FAILED',
  'CONFLICT_CHECKS_BLOCKED',
  'CONFLICT_RESOLUTION_WAITING',
  'ACCESS_LOST',
  'ACCOUNT_CHANGED',
  'REAUTH_REQUIRED',
  'GENERATION_ADVANCED',
  'EFFECT_UNCERTAIN',
  'ISSUE_GONE',
  'REPOSITORY_GONE',
  'CONNECTION_REMOVED',
] as const;

/** Lifecycle states for an individual plan piece within a run. */
export const PIECE_STATES = [
  'pending',
  'filed',
  'blocked',
  'implementing',
  'in_review',
  'revising',
  'ready',
  'merged',
  'closed',
  'failed',
  'needs_recovery',
  'skipped',
] as const;

/** Actionable blocker codes recorded on an individual piece. */
export const PIECE_BLOCKERS = [
  'implementer_failed',
  'agent_waiting',
  'reviewer_failed',
  'effect_uncertain',
  'prerequisite_closed',
  'workflow_approval',
  'deployment_approval',
] as const;

/** Provider agent session states surfaced on run detail and activity endpoints. */
export const RUN_AGENT_STATES = [
  'queued',
  'in_progress',
  'completed',
  'failed',
  'idle',
  'waiting_for_user',
  'timed_out',
  'cancelled',
] as const;

/** Team-run session roles across planning, implementation, review, and conflict resolution. */
export const RUN_SESSION_ROLES = ['planner', 'implementer', 'reviewer', 'resolver'] as const;

/** Roles that each have their own model choice, in the order Settings shows them. */
export const MODEL_ROLES = ['planner', 'implementer', 'reviewer', 'merger'] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

/** High-level control-room stages summarizing a run's current phase. */
export const RUN_STAGES = [
  'plan',
  'approve',
  'build',
  'review',
  'resolve_conflicts',
  'merge',
  'held',
  'done',
] as const;

/** Aggregated CI check states reported on a piece or run pull request. */
export const RUN_CHECK_STATES = ['awaiting_approval', 'none', 'pending', 'passed', 'failed'] as const;

/** Pull-request states surfaced in control-room run cards. */
export const RUN_PULL_STATES = ['draft', 'ready', 'merged', 'closed'] as const;

/** Cross-device run ownership synchronization modes. */
export const RUN_SYNC_MODES = ['owned', 'mirrored'] as const;

/** Supported pull-request merge methods on `POST /api/runs/:id/merge`. */
export const RUN_MERGE_METHODS = ['squash', 'merge', 'rebase'] as const;
export type MergeMethod = (typeof RUN_MERGE_METHODS)[number];

/** Failure categories emitted by factory-managed Copilot SDK turns. */
export const LOCAL_FAILURE_CATEGORIES = [
  'startup',
  'auth',
  'timeout',
  'stalled',
  'process_exit',
  'tool_error',
  'permission_denied',
  'validation',
  'interrupted',
  'unknown',
] as const;

/** Pass kinds executed by factory-managed Copilot SDK sessions. */
export const LOCAL_PASS_KINDS = [
  'planner_initial',
  'planner_revise',
  'planner_fix',
  'planner_replan',
  'implement_piece',
  'review_piece',
  'fix_piece',
  'resolve_conflicts',
  'fix_visual_evidence',
] as const;

/** Lifecycle statuses for a local Copilot SDK turn. */
export const LOCAL_TURN_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'aborted',
  'timed_out',
] as const;

/** Severity/verbosity level names for unified run activity events. */
export const RUN_ACTIVITY_LEVELS = ['error', 'warn', 'info', 'debug', 'trace'] as const;
export type ActivityLevelName = (typeof RUN_ACTIVITY_LEVELS)[number];

/** Semantic event categories for unified run activity timelines. */
export const RUN_ACTIVITY_CATEGORIES = [
  'lifecycle',
  'tool',
  'subagent',
  'skill',
  'message',
  'reasoning',
  'permission',
  'hook',
  'mcp',
  'context',
  'usage',
  'error',
  'other',
] as const;
export type ActivityCategory = (typeof RUN_ACTIVITY_CATEGORIES)[number];

/** Execution statuses recorded on unified run activity events. */
export const RUN_ACTIVITY_STATUSES = [
  'running',
  'succeeded',
  'failed',
  'denied',
  'cancelled',
  'info',
] as const;
export type ActivityStatus = (typeof RUN_ACTIVITY_STATUSES)[number];

/** Runtime origin sources for unified run activity events. */
export const RUN_ACTIVITY_RUNTIME_SOURCES = [
  'factory_managed',
  'github_managed',
  'engine',
] as const;
export type RuntimeSource = (typeof RUN_ACTIVITY_RUNTIME_SOURCES)[number];

/** Hard structural limits enforced across all run plans, reviews, and conflict stages. */
export const RUN_LIMITS = {
  maxPieces: 6,
  maxParallel: 3,
  maxPlanRevisions: 3,
  maxReviewRounds: 2,
  maxConflictAttempts: 3,
  conflictStageMs: 1_800_000,
} as const;

/** Maximum character length for a Copilot model identifier (`128`). */
export const RUN_MODEL_NAME_MAX_LENGTH = 128;

/** Maximum character length for a reasoning effort string (`32`). */
export const RUN_REASONING_EFFORT_MAX_LENGTH = 32;

/** Maximum character length for owner custom instructions, feedback, or retry guidance (`4,000`). */
export const RUN_GUIDANCE_MAX_LENGTH = 4_000;

/** Maximum character length for a cross-device instance identifier (`128`). */
export const RUN_DEVICE_ID_MAX_LENGTH = 128;

/** Maximum character length for a cross-device human-readable label (`64`). */
export const RUN_DEVICE_NAME_MAX_LENGTH = 64;

/** Maximum character length for inline pull-request file preview text (`262,144`). */
export const RUN_PULL_FILE_TEXT_MAX_LENGTH = 262_144;

/** Maximum number of structured review findings returned per piece round (`20`). */
export const RUN_FINDINGS_MAX_ITEMS = 20;

/** Maximum number of conflict resolution attempts returned on run detail (`100`). */
export const RUN_CONFLICT_ATTEMPTS_MAX_ITEMS = 100;

/** Maximum number of activity events returned in a single page (`500`). */
export const RUN_ACTIVITY_EVENTS_MAX_ITEMS = 500;

/** Maximum number of status transitions retained per local turn (`64`). */
export const LOCAL_STATUS_HISTORY_MAX_ITEMS = 64;

/** Lowercase hex validation pattern for 40-to-64-char Git object SHAs. */
export const GIT_SHA_PATTERN = '^[0-9a-f]{40,64}$';

/** Lowercase hex validation pattern for 64-char SHA-256 pull-file digests. */
export const PULL_FILE_DIGEST_PATTERN = '^[0-9a-f]{64}$';

/** Query-string validation pattern for `limit` (`1..500`) on `GET /api/runs/:id/activity`. */
export const ACTIVITY_LIMIT_PATTERN = '^(?:[1-9][0-9]?|[1-4][0-9]{2}|500)$';

/** Query-string validation pattern for `afterSeq`/`beforeSeq` cursors on `GET /api/runs/:id/activity`. */
export const ACTIVITY_SEQ_PATTERN = '^(?:0|[1-9][0-9]{0,14})$';
