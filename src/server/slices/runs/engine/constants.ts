import type { ApiFailure } from '../../../core/http/problems.js';
import { isTerminal } from '../states.js';
import {
  runStates,
  type AccessLostCode,
  type AgentTaskState,
  type EffectKind,
  type RunState,
} from '../types.js';

/** Worker polling intervals in milliseconds across active, waiting, auth-blocked, and parked runs. */
export const POLL_MS = {
  active: 30_000,
  waiting: 20_000,
  auth: 60_000,
  parked: 60_000,
} as const;

/** Backward-compatible camelCase alias for {@link POLL_MS}. */
export const pollMs = POLL_MS;

/** Maximum automatic local-workspace retry attempts (`3`) before holding on `WORKSPACE_ERROR`. */
export const LOCAL_WORKSPACE_MAX_RETRIES = 3;

/** Host filesystem error codes classified as local workspace failures. */
export const LOCAL_FS_ERROR_CODES: ReadonlySet<string> = new Set([
  'EBUSY',
  'EPERM',
  'EACCES',
  'ENOSPC',
  'ENOTEMPTY',
]);

/** Maximum GitHub task-observation drain attempts (`3`) during post-terminal activity finalization. */
export const FINALIZATION_MAX_ATTEMPTS = 3;

/** Maximum wall-clock window (`60` seconds) before recording `engine.finalization_incomplete`. */
export const FINALIZATION_MAX_WINDOW_MS = 60_000;

/** Exponential backoff delays (`[5_000, 15_000, 30_000]` ms) between finalization drain attempts. */
export const FINALIZATION_BACKOFF_MS = [5_000, 15_000, 30_000] as const;

/** Maximum GitHub provider drains executed in a single `advanceFinalizations` tick (`3`). */
export const FINALIZATION_MAX_PROVIDER_DRAINS_PER_TICK = 3;

/** Maximum wait (`10` minutes) before abandoning an uncertain planner session effect. */
export const PLANNER_WAIT_MS = 600_000;

/** Interval (`1` hour) between background retention sweeps of old console/debug activity events. */
export const EVENT_PURGE_INTERVAL_MS = 3_600_000;

/** Unique symbol used as `AbortSignal.reason` when a run steps down from ownership mid-tick. */
export const STEPPED_DOWN_ABORT = Symbol('run_stepped_down');

/** All non-terminal run states. */
export const LIVE_RUN_STATES: readonly RunState[] = runStates.filter((state) => !isTerminal(state));

/** Non-terminal states that can be held on owner attention/auth/recovery (excludes `stopping`). */
export const BLOCKABLE_RUN_STATES: readonly RunState[] = LIVE_RUN_STATES.filter(
  (state) => state !== 'stopping',
);

/** Provider agent task states considered actively running when draining `stopping` runs. */
export const BUSY_AGENT_TASK_STATES = new Set<AgentTaskState>(['queued', 'in_progress']);

/** Whole-run planner session effect kinds subject to bounded `PLANNER_WAIT_MS` abandonment. */
export const PLANNER_SESSION_EFFECTS = new Set<EffectKind>(['create_session', 'resume_session']);

/** Maps `AccessLostCode` reasons to public `ApiFailure` problem codes when propagating errors. */
export const ACCESS_LOSS_PROBLEM: Record<AccessLostCode, ApiFailure['code']> = {
  REAUTH_REQUIRED: 'GRANT_REAUTH_REQUIRED',
  ACCESS_LOST: 'ACCESS_DENIED',
  ACCOUNT_CHANGED: 'ACCESS_UNVERIFIED',
  TARGET_GONE: 'NOT_FOUND',
  CONNECTION_REMOVED: 'NOT_FOUND',
  GENERATION_ADVANCED: 'ACTION_UNAVAILABLE',
};
