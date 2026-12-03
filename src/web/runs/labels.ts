import type { ApiDto } from '../../shared/api/schemas.js';

export const workModeLabel = { github_managed: 'GitHub-managed', factory_managed: 'Factory-managed' } as const;

const runStates = new Map(Object.entries({
  planning: 'Planning', awaiting_approval: 'Awaiting your approval', filing: 'Filing pieces', working: 'Working',
  waiting_for_merge: 'Waiting for merge', ready_for_review: 'Ready for review', completed: 'Completed',
  needs_attention: 'Needs attention', needs_auth: 'Needs reauthorization', needs_recovery: 'Needs recovery',
  stopping: 'Stopping', rejected: 'Plan rejected', stopped: 'Stopped', failed: 'Failed',
}));

const pieceStates = new Map(Object.entries({
  pending: 'Waiting to be filed', filed: 'Filed', blocked: 'Blocked', implementing: 'Implementing', in_review: 'In review',
  revising: 'Revising', ready: 'Ready', merged: 'Merged', closed: 'Closed without merge', failed: 'Failed',
  needs_recovery: 'Needs recovery',
}));

const reasons = new Map(Object.entries({
  RUNS_DISABLED: 'Team runs are turned off for this Factory.',
  NOT_GITHUB_COM: 'Team runs need a repository on github.com.',
  APP_NOT_INSTALLED: "The GitHub App isn't installed on this repository.",
  PERMISSIONS_MISSING: 'The GitHub App needs more permissions on this repository.',
  WRITE_ACCESS_REQUIRED: 'You need write access to this repository.',
  COPILOT_NOT_ASSIGNABLE: "Copilot can't be assigned issues in this repository.",
  COPILOT_ACCOUNT_REQUIRED: 'Connect a Copilot account in Settings.',
  COPILOT_REAUTH_REQUIRED: 'Reconnect your Copilot account in Settings.',
  CLOUD_AGENT_UNAVAILABLE: "This Copilot account can't use the cloud agent.",
  CLOUD_SESSIONS_UNAVAILABLE: "GitHub doesn't let Software Factory start Copilot cloud sessions yet.",
  MODE_DISABLED: "The Factory owner hasn't enabled this work mode.",
  MODELS_UNAVAILABLE: "Copilot models couldn't be loaded.",
  ISSUE_CLOSED: 'The issue is closed.',
  RUN_ALREADY_ACTIVE: 'A run is already active for this issue.',
  PIECE_OF_ACTIVE_RUN: 'This issue is a piece of an active run.',
  PLAN_REVISION_CHANGED: 'The plan changed. Review the new revision.',
  PLAN_DECISION_CLOSED: "This plan can't be decided anymore.",
  ACTION_UNAVAILABLE: "That action isn't available anymore.",
  PIECE_BUSY: "Wait for the piece's current session to finish.",
  REVISION_LIMIT: 'A plan can have at most 3 revisions. Approve or reject this one.',
}));

const attention = new Map(Object.entries({
  PLAN_INVALID: "The planner couldn't produce a valid plan.",
  PLAN_UNCHANGED: "Copilot didn't change the plan. Retry planning to ask again.",
  PLANNING_FAILED: 'Planning failed.',
  PLANNER_WAITING: 'The planner is waiting for you on GitHub.',
  PULL_CLOSED: 'The pull request was closed without merging. Only Stop is left.',
  EFFECT_UNCERTAIN: "Software Factory couldn't confirm a change on GitHub.",
  EFFECT_FAILED: 'GitHub refused a change.',
  PIECES_BLOCKED: 'Every remaining piece needs you.',
  REAUTH_REQUIRED: 'Reconnect to continue this run.',
  ACCESS_LOST: 'Reconnect to continue this run.',
  ACCOUNT_CHANGED: 'Reconnect the account that started this run.',
  ISSUE_GONE: 'The issue no longer exists.',
  REPOSITORY_GONE: 'The repository is no longer available.',
  RUNS_DISABLED: "Team runs, or this run's work mode, are turned off. Turn them on in Settings to continue.",
}));

const amount = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const counted = (count: number, one: string, many: string) => `${amount.format(count)} ${count === 1 ? one : many}`;

export function runStateLabel(state: ApiDto<'runDetail'>['run']['state']): string {
  return runStates.get(state) ?? state;
}

export function pieceStateLabel(state: ApiDto<'runDetail'>['pieces'][number]['state']): string {
  return pieceStates.get(state) ?? state;
}

export function reasonText(code: string): string {
  return reasons.get(code) ?? `Unavailable (${code}).`;
}

export function workModeText(mode: string): string {
  return mode === 'github_managed' || mode === 'factory_managed' ? workModeLabel[mode] : mode;
}

export function attentionText(code: string, note: string | null): string {
  const text = attention.get(code) ?? reasonText(code);
  return note ? `${text} ${note}` : text;
}

export function pullStatus(state: ApiDto<'runDetail'>['run']['state'], attentionCode: string | null):
  'Draft' | 'Ready for review' | 'Merged' | 'Closed' {
  if (state === 'completed') return 'Merged';
  if (state === 'needs_attention' && attentionCode === 'PULL_CLOSED') return 'Closed';
  if (state === 'ready_for_review') return 'Ready for review';
  return 'Draft';
}

// Unmeasured sessions are counted, never shown as zero credits.
export function usageText(usage: ApiDto<'runs'>['items'][number]['usage']): string {
  const sessions = counted(usage.unmeasuredSessions, 'session', 'sessions');
  if (usage.measured === null) return `Usage not measured (${sessions})`;
  const measured = counted(usage.measured, 'credit', 'credits');
  return usage.unmeasuredSessions ? `${measured} (${sessions} not measured)` : measured;
}
