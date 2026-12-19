import type { RunDetailDto, RunsDto } from '../../../shared/slices/runs/schemas.js';
import { WORK_MODE_LABELS } from './constants.js';

/** Backward-compatible camelCase alias for {@link WORK_MODE_LABELS}. */
export const workModeLabel = WORK_MODE_LABELS;

const REASONS = new Map(
  Object.entries({
    RUNS_DISABLED: 'Team runs are turned off for this Factory.',
    NOT_GITHUB_COM: 'Team runs need a repository on github.com.',
    APP_NOT_INSTALLED: "The GitHub App isn't installed on this repository.",
    PERMISSIONS_MISSING: 'The GitHub App needs more permissions on this repository.',
    WRITE_ACCESS_REQUIRED: 'You need write access to this repository.',
    COPILOT_NOT_ASSIGNABLE: "Copilot can't be assigned issues in this repository.",
    COPILOT_ACCOUNT_REQUIRED: 'Connect a Copilot account in Settings.',
    COPILOT_REAUTH_REQUIRED: 'Reconnect your Copilot account in Settings.',
    GRANT_REAUTH_REQUIRED: 'Reconnect your GitHub or Copilot authorization in Settings to continue.',
    CLOUD_AGENT_UNAVAILABLE: "This Copilot account can't use the cloud agent.",
    CLOUD_SESSIONS_UNAVAILABLE: "GitHub doesn't let Software Factory start Copilot cloud sessions yet.",
    MODE_DISABLED: "The Factory owner hasn't enabled this work mode.",
    MODELS_UNAVAILABLE: "Copilot models couldn't be loaded.",
    ISSUE_CLOSED: 'The issue is closed.',
    RUN_ALREADY_ACTIVE: 'A run is already active for this issue.',
    RUN_MIRRORED: 'This run is active on another device and is read-only here.',
    RUN_STATE_CHANGED: 'The run changed on the artifact branch. Refresh and try again.',
    LOCAL_GIT_CHECKED_OUT: 'Branch checked out. Merge in Git or switch away from the target branch in every worktree, then refresh.',
    LOCAL_GIT_CHANGED: 'The local repository or run branch changed. Reconnect the repository or restore the missing ref.',
    LOCAL_GIT_DRIFT: 'Local tracker history changed. Restore the verified artifact branch and refresh.',
    LOCAL_GIT_UNAVAILABLE: 'Check Git and repository permissions on the factory host.',
    PLATFORM_UNSUPPORTED: 'This repository does not support that work mode.',
    TAKEOVER_UNAVAILABLE: 'Run takeover is unavailable right now.',
    LOCAL_SESSION_TRANSFERRED:
      'This factory-managed run was transferred from another device. Local sessions cannot be resumed automatically; retry pieces or recheck the saved state.',
    COPILOT_REPO_IDENTITY_MISMATCH:
      'The selected Copilot account belongs to a different GitHub identity than this repository connection.',
    PIECE_OF_ACTIVE_RUN: 'This issue is a piece of an active run.',
    PLAN_REVISION_CHANGED: 'The plan changed. Review the new revision.',
    PLAN_DECISION_CLOSED: "This plan can't be decided anymore.",
    PIECE_DECISION_REQUIRED: 'Review the remaining findings and failed checks for this piece.',
    PHASE_SCOPE_INVALID: 'Correct the changes outside the assigned phase on the run branch, then recheck.',
    PHASE_DIFF_INCOMPLETE: 'The complete change could not be verified. Check repository access and recheck the phase.',
    PHASE_HOLD_CHANGED: 'The original phase or its starting point changed. Refresh the run before rechecking.',
    APPROVED_HEAD_CHANGED: 'The branch changed after plan approval. Restore the approved changes, then recheck.',
    UNPUBLISHED: 'No changes were published. Recheck to retry this phase.',
    DECISION_CLOSED: 'This decision is no longer open. Refresh the run to see the outcome.',
    DECISION_CHANGED: 'The saved decision no longer matches this review. Refresh the run.',
    SNAPSHOT_CHANGED: 'The run changed while loading evidence. Refresh the run.',
    EVIDENCE_CHANGED: 'Check evidence changed. Recheck the piece before deciding.',
    PULL_CHANGED: 'The pull request changed. Recheck to request a fresh review.',
    PULL_UNAVAILABLE: 'The pull request could not be read. Check repository access, then recheck.',
    REVIEW_CHANGED: 'The published review changed. Check the run branch, then recheck.',
    REVIEW_DIFF_INCOMPLETE: 'The review changes could not be verified. Check the branch, then recheck.',
    VERDICT_UNAVAILABLE: 'The original review is missing or incomplete. Check the review document and refresh.',
    NATIVE_REVIEW_CHANGED: 'Native feedback changed. Recheck, then retry review when offered.',
    NATIVE_REVIEW_UNAVAILABLE: 'Native review feedback is unavailable. Check repository access, then recheck.',
    NATIVE_REVIEW_INCOMPLETE: 'Native review feedback could not be verified. Refresh the run and check the original review.',
    REVIEW_EVIDENCE_UNAVAILABLE: 'Complete review evidence could not be loaded. Check repository access, then recheck.',
    CHECK_EVIDENCE_TOO_LARGE: 'The complete list of failed checks is too large. Recheck after the failures change.',
    CHECKS_AWAITING_APPROVAL: 'Checks need approval on the pull request. Recheck after they finish.',
    CHECKS_PENDING: 'Wait for the checks to finish, then recheck.',
    SESSION_ACTIVE: 'Wait for the active session to finish.',
    ACCESS_UNVERIFIED: 'Verify repository access before reviewing this decision.',
    EFFECT_UNCERTAIN: 'A previous change is still unconfirmed. Refresh the run to check recovery.',
    TERMINAL: 'The run has ended. Its history is read-only.',
    ALREADY_STOPPING: 'The run is stopping. No further work can be requested.',
    fix_limit: 'Both automatic fixes have been used.',
    unchanged_fix: 'An independent review still found blockers after a fix made no changes.',
    owner_cycle: 'Blockers remain. Another owner-requested cycle needs a fresh decision.',
    unrelated_failures: 'The same failures were verified at the start of this piece, with the affected inputs unchanged.',
    evidence_changed: 'The earlier evidence no longer establishes that the failures are unrelated.',
    ACTION_UNAVAILABLE: "That action isn't available anymore.",
    NOT_FOUND: 'This record is no longer available. Refresh the run and check your access.',
    RATE_LIMITED: 'Rate limit reached. Wait before trying again.',
    REQUEST_ID_REUSED: 'This request was already used. Refresh the run before choosing again.',
    PIECE_BUSY: "Wait for the piece's current session to finish.",
    REVISION_LIMIT: 'A plan can have at most 3 revisions. Approve or reject this one.',
    PULL_HEAD_CHANGED: 'New commits landed on the pull request. Refresh and review before merging.',
    ACCESS_DENIED: 'GitHub refused the request. Check repository permissions and try again.',
    INVALID_REQUEST: 'The request could not be completed. Refresh and check the run before retrying.',
    CONFLICT_RESOLUTION_UNAVAILABLE:
      'This runtime cannot resolve merge conflicts automatically. Resolve the pull request on GitHub.',
    CONFLICT_TARGET_UNSUPPORTED:
      'The pull request must target the repository default branch for automatic conflict resolution.',
    CONFLICT_RESOLUTION_TIMEOUT:
      'Conflict resolution timed out. Review the pull request or re-launch with instructions.',
    CONFLICT_RESOLUTION_FAILED:
      'Conflict resolution failed. Review the pull request or re-launch with instructions.',
    CONFLICT_BASE_NOT_CONTAINED:
      'The resolved pull request does not contain the latest default-branch commit.',
    CONFLICT_MARKERS_PRESENT:
      'Conflict markers remain in the pull request. Resolve them or re-launch with instructions.',
    CONFLICT_MARKER_SCAN_INCOMPLETE:
      'Software Factory could not verify every changed file. Inspect the pull request or re-launch with instructions.',
    CONFLICT_CHECKS_FAILED:
      'Checks failed after conflict resolution. Review the checks or re-launch with instructions.',
    CONFLICT_CHECKS_BLOCKED:
      'Required checks need approval on GitHub. Complete the approval, then re-launch conflict resolution.',
    CONFLICT_RESOLUTION_WAITING:
      'Copilot is waiting for input on the conflict-resolution task. Continue on GitHub.',
    PULL_HEAD_INVALID: 'The recorded pull-request head is invalid. Check the pull request on GitHub.',
    PLAN_INCOMPATIBLE:
      'This run was approved with an incompatible legacy plan schema. Stop this run and start a new run to replan.',
    VISUAL_EVIDENCE_INVALID: 'Frontend pull request needs before and after screenshots.',
    GIT_UNAVAILABLE: 'Git (2.38 or newer) is not available on the factory host.',
    LOCAL_SESSION_TIMEOUT: 'The local Copilot SDK session timed out.',
    LOCAL_SESSION_STALLED: 'The local Copilot SDK session stalled without activity.',
    LOCAL_SESSION_INTERRUPTED: 'The local Copilot SDK session was interrupted by a restart.',
    LOCAL_TOOL_ERROR_LOOP: 'The local Copilot SDK session stopped after repeated tool failures.',
    LOCAL_PERMISSION_DENIED_LOOP:
      'The local Copilot SDK session stopped after repeated permission denials.',
    LOCAL_PERMISSION_ORCHESTRATOR_ERROR:
      'The local Copilot SDK hit an internal tool permission error.',
    MODEL_UNAVAILABLE: 'The configured Copilot model is not available for this account.',
    WORKSPACE_ERROR: 'The local run workspace could not be prepared.',
    WORKSPACE_DIVERGED: 'The run branch diverged from the local workspace.',
    FORBIDDEN_PATH_MODIFIED: 'The session modified a protected path (.git or .github/workflows).',
    BYOC_NO_RUNNER: 'No BYOC runner is paired. Pair a runner in Settings → Runners.',
    BYOC_RUNNER_OFFLINE: 'No paired BYOC runner is online right now.',
    BYOC_RUNNER_NEEDS_COPILOT: 'Approve Copilot on a paired BYOC runner in Settings → Runners.',
    BYOC_ENGINE_UNAVAILABLE: 'The Copilot engine is unavailable on online BYOC runners.',
    BYOC_LOADOUT_INVALID: 'Fix default loadout problems in Settings before starting a BYOC run.',
    BYOC_LOCAL_MCP_UNSUPPORTED: 'Local MCP servers in default loadouts are not supported on BYOC.',
    BYOC_SESSION_INTERRUPTED: 'The BYOC runner session was interrupted.',
  }),
);

const FAILURE_CATEGORIES = new Map(
  Object.entries({
    auth: 'Authentication',
    startup: 'Startup',
    permission_denied: 'Permission denied',
    tool_error: 'Tool error',
    stalled: 'Stalled',
    timeout: 'Timeout',
    process_exit: 'Process exited',
    validation: 'Validation',
    interrupted: 'Interrupted',
    unknown: 'Unexpected error',
  }),
);

const PASS_KINDS = new Map(
  Object.entries({
    planner_assignment: 'Planning assignment',
    planner_initial: 'Initial plan',
    planner_revise: 'Plan revision',
    planner_fix: 'Plan fix',
    planner_replan: 'Replan',
    implement_piece: 'Implement piece',
    review_piece: 'Review piece',
    fix_piece: 'Fix piece',
    resolve_conflicts: 'Resolve conflicts',
    fix_visual_evidence: 'Visual evidence',
  }),
);

const MERGE_REASONS = new Map(
  Object.entries({
    ACCESS_DENIED:
      'GitHub refused the merge. Confirm the GitHub App has pull_requests: write permission on this repository.',
    INVALID_REQUEST:
      'GitHub could not merge this pull request yet. Check conflicts, required reviews, or branch protection rules.',
  }),
);

const amount = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const counted = (count: number, one: string, many: string) =>
  `${amount.format(count)} ${count === 1 ? one : many}`;

/** Maps an API reason/problem `code` to actionable owner-facing copy. */
export function reasonText(code: string): string {
  return REASONS.get(code) ?? 'Unavailable · reason not recognized';
}

/** Maps a merge-specific API problem `code` to actionable owner-facing copy. */
export function mergeReasonText(code: string): string {
  return MERGE_REASONS.get(code) ?? reasonText(code);
}

/** Formats a run `workMode` into its display label (`'Unknown work mode'` for unrecognized values). */
export function workModeText(mode: string): string {
  return mode === 'github_managed' || mode === 'factory_managed' || mode === 'byoc'
    ? WORK_MODE_LABELS[mode]
    : 'Unknown work mode';
}

/** Formats a local SDK turn `failureCategory` into human-readable copy. */
export function failureCategoryText(category: string): string {
  return FAILURE_CATEGORIES.get(category) ?? 'Unexpected error';
}

/** Formats a local SDK `passKind` into its human-readable pass title. */
export function passKindText(passKind: string): string {
  return PASS_KINDS.get(passKind) ?? passKind;
}

/** Formats a duration in milliseconds (`—`, `120ms`, `14s`, `2m 5s`). */
export function formatDurationMs(durationMs: number | null): string {
  if (durationMs === null) return '—';
  if (durationMs < 1_000) return `${durationMs}ms`;
  const totalSeconds = Math.round(durationMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/** Computes the high-level pull-request status badge label from run state and draft status. */
export function pullStatus(
  state: RunDetailDto['run']['state'],
  attentionCode: string | null,
  draft?: boolean,
): 'Draft' | 'Ready for review' | 'Merged' | 'Closed' {
  if (state === 'completed') return 'Merged';
  if (state === 'needs_attention' && attentionCode === 'PULL_CLOSED') return 'Closed';
  if (state === 'ready_for_review' && draft === false) return 'Ready for review';
  return 'Draft';
}

/** Formats measured AI credits and unmeasured session counts without treating missing measurements as zero. */
export function usageText(usage: RunsDto['items'][number]['usage']): string {
  const sessions = counted(usage.unmeasuredSessions, 'session', 'sessions');
  if (usage.measured === null) return `Usage not measured (${sessions})`;
  const measured = counted(usage.measured, 'credit', 'credits');
  return usage.unmeasuredSessions ? `${measured} (${sessions} not measured)` : measured;
}
