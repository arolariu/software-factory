/** Supported repository providers in active-session and statistics summaries. */
export const TASK_PROVIDERS = ['github', 'azure_devops'] as const;

/** Supported legacy/trial task execution runtimes. */
export const TASK_RUNTIMES = ['github_cloud', 'ado_worktree'] as const;

/** Non-terminal lifecycle states for supervised tasks. */
export const TASK_RUNNING_STATES = [
  'queued',
  'starting',
  'running',
  'waiting_input',
  'publishing',
  'stopping',
  'needs_auth',
  'needs_recovery',
] as const;

/** Terminal lifecycle states for supervised tasks. */
export const TASK_TERMINAL_STATES = ['completed', 'stopped', 'failed'] as const;

/** Session states surfaced in `/api/active-sessions` and `/api/tasks/:id`. */
export const TASK_SESSION_STATES = [...TASK_RUNNING_STATES, 'unverified'] as const;

/** Complete union of non-terminal and terminal task states. */
export const TASK_STATES = [...TASK_RUNNING_STATES, ...TASK_TERMINAL_STATES] as const;

/** Team-run session roles surfaced alongside task sessions in `/api/active-sessions`. */
export const SESSION_ROLES = ['planner', 'implementer', 'reviewer', 'resolver'] as const;

/** Actionable session blocker codes surfaced in `/api/active-sessions`. */
export const SESSION_BLOCKERS = [
  'repo_auth',
  'copilot_auth',
  'recovery',
  'plan_approval',
  'checks_approval',
  'deployment_approval',
  'agent_waiting',
] as const;

/** Remote GitHub Copilot agent task states returned by `/api/tasks/:id/cloud-status`. */
export const CLOUD_AGENT_TASK_STATES = [
  'queued',
  'in_progress',
  'completed',
  'failed',
  'idle',
  'waiting_for_user',
  'timed_out',
  'cancelled',
] as const;

/** Usage measurement units reported by GitHub Copilot cloud task evidence. */
export const CLOUD_USAGE_UNITS = ['ai_credits', 'premium_requests'] as const;
