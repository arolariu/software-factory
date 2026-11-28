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
  REPOSITORY_NOT_ALLOWED: "This repository isn't allowed for team runs.",
  NOT_GITHUB_COM: 'Team runs need a repository on github.com.',
  APP_NOT_INSTALLED: "The GitHub App isn't installed on this repository.",
  PERMISSIONS_MISSING: 'The GitHub App needs more permissions on this repository.',
  WRITE_ACCESS_REQUIRED: 'You need write access to this repository.',
  COPILOT_NOT_ASSIGNABLE: "Copilot can't be assigned issues in this repository.",
  COPILOT_ACCOUNT_REQUIRED: 'Connect a Copilot account in Settings.',
  COPILOT_REAUTH_REQUIRED: 'Reconnect your Copilot account in Settings.',
  CLOUD_AGENT_UNAVAILABLE: "This Copilot account can't use the cloud agent.",
  MODE_DISABLED: "The Factory owner hasn't enabled this work mode.",
  MODELS_UNAVAILABLE: "Copilot models couldn't be loaded.",
  ISSUE_CLOSED: 'The issue is closed.',
  RUN_ALREADY_ACTIVE: 'A run is already active for this issue.',
  PLAN_REVISION_CHANGED: 'The plan changed. Review the new revision.',
  PLAN_DECISION_CLOSED: "This plan can't be decided anymore.",
  ACTION_UNAVAILABLE: "That action isn't available anymore.",
  PIECE_BUSY: "Wait for the piece's current session to finish.",
}));

export function runStateLabel(state: ApiDto<'runDetail'>['run']['state']): string {
  return runStates.get(state) ?? state;
}

export function pieceStateLabel(state: ApiDto<'runDetail'>['pieces'][number]['state']): string {
  return pieceStates.get(state) ?? state;
}

export function reasonText(code: string): string {
  return reasons.get(code) ?? `Unavailable (${code}).`;
}
