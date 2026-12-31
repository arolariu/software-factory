import type { RunDetailDto } from '../../../shared/slices/runs/schemas.js';
import { repositoryHref } from '../../shell/routing/routes.js';
import { isWorkMode, WORK_MODE_LABELS } from './constants.js';

export const teamRunsSettingsHref = '/settings#runtimes';

export function prerequisiteHref(code: string, connectionId: string): string | null {
  switch (code) {
    case 'AUTH_REQUIRED': return '/settings';
    case 'ACCESS_DENIED': return repositoryHref(connectionId);
    case 'COPILOT_ACCOUNT_REQUIRED': case 'COPILOT_REAUTH_REQUIRED': case 'GRANT_REAUTH_REQUIRED': case 'REAUTH_REQUIRED':
    case 'MODELS_UNAVAILABLE': case 'MODEL_UNAVAILABLE': return '/settings/copilot';
    case 'RUNS_DISABLED': case 'MODE_DISABLED': return teamRunsSettingsHref;
    default: return null;
  }
}

const REASONS = new Map(
  Object.entries({
    RUNS_DISABLED: 'Team runs are turned off for this Factory.',
    RUN_NOT_OFFERED: 'Sync issues to check whether this issue can start a run.',
    NOT_GITHUB_COM: 'Team runs need a repository on github.com.',
    APP_NOT_INSTALLED: "The GitHub App isn't installed on this repository.",
    PERMISSIONS_MISSING: 'The GitHub App needs more permissions on this repository.',
    WRITE_ACCESS_REQUIRED: 'You need write access to this repository.',
    COPILOT_NOT_ASSIGNABLE: "Copilot can't be assigned issues in this repository.",
    COPILOT_ASSIGNMENT_UNVERIFIED: 'GitHub could not verify whether Copilot can be assigned. Reload options to try again.',
    ACCESS_UNVERIFIED: 'Repository access could not be verified. Check access before starting a run.',
    AUTH_REQUIRED: 'Sign in again in Settings before starting a run.',
    COPILOT_ACCOUNT_REQUIRED: 'Link a Copilot account in Settings and use it as default.',
    COPILOT_REAUTH_REQUIRED: 'Reconnect your Copilot account in Settings.',
    GRANT_REAUTH_REQUIRED: 'Reconnect your GitHub or Copilot authorization in Settings to continue.',
    REAUTH_REQUIRED: 'Reconnect your GitHub or Copilot authorization in Settings to continue.',
    ACCOUNT_CHANGED: 'Connect a Copilot account that matches the repository connection.',
    ACCESS_LOST: 'Check your access and reconnect this repository.',
    TARGET_GONE: 'The connected repository is unavailable. Check its location and reconnect it.',
    CONNECTION_REMOVED: 'The repository was disconnected. Reconnect it in Repositories.',
    GENERATION_ADVANCED: 'The repository was reconnected. Refresh and check your access.',
    CLOUD_AGENT_UNAVAILABLE: "This Copilot account can't use the cloud agent.",
    MODE_DISABLED: "The Factory owner hasn't enabled this work mode.",
    MODELS_UNAVAILABLE: "Copilot models couldn't be loaded.",
    INVALID_RUN_OPTIONS: 'The run options were rejected. Reload options and check the selected models.',
    ISSUE_CHANGED: 'The issue changed. Check that it is open, then sync issues before starting a run.',
    ISSUE_CLOSED: 'The issue is closed.',
    RUN_ALREADY_ACTIVE: 'A run is already active for this issue.',
    RUN_MIRRORED: 'This run is active on another device and is read-only here.',
    RUN_STATE_CHANGED: 'The run changed on the artifact branch. Refresh and try again.',
    WORKSPACE_GONE: 'The workspace is gone. The factory removes it some time after a run ends.',
    WORKSPACE_ELSEWHERE: 'The workspace is on another computer.',
    WORKSPACE_NOT_READY: 'The workspace is created when work starts.',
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
    ACTION_UNAVAILABLE: "That action isn't available anymore.",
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
    PLANNER_WAITING: 'The planner is asking you something. Answer on GitHub.',
    PLAN_INVALID: 'Copilot wrote a plan that could not be used. Retry planning.',
    PLANNING_FAILED: 'Planning did not finish. Retry planning.',
    PLAN_UNCHANGED: "Copilot didn't change the plan. Retry planning.",
    PIECES_BLOCKED: 'A piece needs attention before the run can continue.',
    PULL_CLOSED: 'The pull request was closed without merging.',
    EFFECT_UNCERTAIN: "Software Factory couldn't confirm a change on GitHub. Recheck the run.",
    ISSUE_GONE: 'The issue no longer exists.',
    REPOSITORY_GONE: 'The repository is no longer available.',
    PLAN_INCOMPATIBLE:
      "This run's approved plan can't be read. Stop this run and start a new run to replan.",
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

/** Maps an API reason/problem `code` to actionable owner-facing copy. */
export function reasonText(code: string, fallback = 'Unavailable · reason not recognized'): string {
  return REASONS.get(code) ?? fallback;
}

/**
 * Explains why an issue without a run cannot start one. A row that offers no run carries the generic
 * `CAPABILITY_UNAVAILABLE` code: the issue is closed, Team runs are off, or no runtime supports the repository.
 */
export function issueLaunchText(state: string, reasonCode: string): string {
  if (reasonCode !== 'CAPABILITY_UNAVAILABLE') return reasonText(reasonCode);
  return state === 'closed'
    ? reasonText('ISSUE_CLOSED')
    : 'To start a run, turn on Team runs in Settings and use a GitHub.com or Classic Git repository.';
}

/** Maps a merge-specific API problem `code` to actionable owner-facing copy. */
export function mergeReasonText(code: string): string {
  return MERGE_REASONS.get(code) ?? reasonText(code);
}

/** Formats a run `workMode` into its display label (`'Unknown work mode'` for unrecognized values). */
export function workModeText(mode: string): string {
  return isWorkMode(mode) ? WORK_MODE_LABELS[mode] : 'Unknown work mode';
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
