import type { ActiveSessionSummary } from '../../../shared/slices/tasks/schemas.js';

type SessionState = ActiveSessionSummary['sessions'][number]['state'];

/** Session states requiring owner attention in `ActiveSessionsPage.svelte`. */
export const ATTENTION_SESSION_STATES = ['waiting_input', 'needs_auth', 'needs_recovery'] as const;

/** Complete ordered list of filterable session states in `ActiveSessionsPage.svelte`. */
export const ACTIVE_SESSION_STATES: readonly SessionState[] = [
  ...ATTENTION_SESSION_STATES,
  'queued',
  'starting',
  'running',
  'publishing',
  'stopping',
  'unverified',
];

/** Status note displayed when GitHub cloud task status cannot be retrieved. */
export const CLOUD_STATUS_UNAVAILABLE_MESSAGE = 'GitHub status unavailable.';

/** Human-readable labels for team-run session roles in `ActiveSessionsPage.svelte`. */
export const RUN_SESSION_ROLE_LABELS: ReadonlyMap<string, string> = new Map([
  ['planner', 'Planner'],
  ['implementer', 'Implementer'],
  ['reviewer', 'Reviewer'],
]);

/** Human-readable labels for active-session blockers in `ActiveSessionsPage.svelte`. */
export const RUN_SESSION_BLOCKER_LABELS: ReadonlyMap<string, string> = new Map([
  ['plan_approval', 'Plan awaiting your approval'],
  ['checks_approval', 'Workflow approval needed on GitHub'],
  ['deployment_approval', 'Deployment approval needed on GitHub'],
  ['agent_waiting', 'Copilot is waiting for you'],
]);

/** Polling interval in milliseconds (`3s`) while watching a linked task in `IssueTaskLaunch.svelte`. */
export const TASK_WATCH_POLL_MS = 3_000;

/** Message displayed when supervised task launch is unavailable for an issue. */
export const TASK_LAUNCH_UNAVAILABLE_MESSAGE = 'Task launch is unavailable for this issue.';

/** Terminal task states at which `IssueTaskLaunch.svelte` stops polling `/api/tasks/:id`. */
export const TERMINAL_TASK_STATES = ['completed', 'stopped', 'failed'] as const;

/** Human-readable status copy for supervised task lifecycle states in `IssueTaskLaunch.svelte`. */
export const TASK_STATE_LABELS: Readonly<Record<string, string>> = {
  queued: 'Task queued',
  starting: 'Task starting',
  running: 'Task running',
  waiting_input: 'Task needs your answer',
  publishing: 'Task publishing',
  stopping: 'Task stopping',
  needs_auth: 'Task needs reauthorization',
  needs_recovery: 'Task needs recovery',
  completed: 'Task completed',
  stopped: 'Task stopped',
  failed: 'Task failed',
};
