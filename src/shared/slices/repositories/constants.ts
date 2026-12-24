/** Supported trigger modes for `POST /api/connections/:id/sync`. */
export const SYNC_TRIGGERS = ['manual', 'automatic'] as const;

/** Lifecycle states reported on connected repository summaries. */
export const CONNECTION_STATES = ['connected', 'needs_auth', 'removing'] as const;

/** Access verification states reported on connected repository summaries. */
export const CONNECTION_ACCESS_STATES = ['checked', 'unchecked', 'denied'] as const;

/** Asynchronous operation discriminants returned by `GET /api/operations/:id`. */
export const OPERATION_KINDS = [
  'sync_connection',
  'remove_connection',
  'task_input',
  'archive_task',
  'plan_decision',
  'run_action',
  'stop_run',
] as const;

/** Lifecycle states of asynchronous portal operations returned by `GET /api/operations/:id`. */
export const OPERATION_STATES = [
  'queued',
  'running',
  'completed',
  'partial',
  'failed',
  'needs_recovery',
] as const;

/** Repository data source categories reported in `sync_connection` operation receipts. */
export const REPOSITORY_SYNC_SOURCE_NAMES = ['work_items', 'pull_requests', 'sessions'] as const;

/** Per-source outcome states reported in `sync_connection` operation receipts. */
export const REPOSITORY_SYNC_SOURCE_STATES = [
  'pending',
  'updated',
  'unchanged',
  'failed',
  'unavailable',
] as const;
