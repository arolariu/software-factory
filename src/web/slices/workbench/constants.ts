/** Shared by Issues and Pull requests in one portal tab. */
export const MAX_CONCURRENT_SNAPSHOT_READS = 4;

/** Maximum sequential snapshot pages fetched automatically per connection before exposing "Load more". */
export const MAX_SNAPSHOT_PAGES = 10;

/** Polling interval (ms) while waiting for a queued/running `/api/operations/:id` Sync job to settle. */
export const SCOPE_SYNC_POLL_INTERVAL_MS = 250;

/** Maximum wait duration (ms) for a scoped `/api/operations/:id` Sync job before returning `pending`. */
export const SCOPE_SYNC_MAX_WAIT_MS = 20_000;

/** Background snapshot re-poll interval (ms) in `WorkbenchPage` while a source reports `syncing`. */
export const WORKBENCH_SYNC_POLL_MS = 1_000;

/** Maximum 1-second polling attempts for a manual `WorkbenchPage` Sync operation receipt. */
export const WORKBENCH_SYNC_MAX_ATTEMPTS = 30;

/** Launch reason codes indicating an issue is already bound to an active run. */
export const WORKBENCH_RUN_CONFLICT_CODES: ReadonlySet<string> = new Set([
  'RUN_ALREADY_ACTIVE',
  'PIECE_OF_ACTIVE_RUN',
]);

/** Display badges mapped to pull request `origin` values inside `WorkbenchPage`. */
export const WORKBENCH_PR_ORIGIN_LABELS: Readonly<Record<string, string>> = {
  mine: 'Mine',
  other: 'Others',
  factory: 'Factory',
  unknown: 'Unknown origin',
};

/** User-facing alert copy mapped from API problem codes inside `WorkbenchPage`. */
export const WORKBENCH_PROBLEM_MESSAGES: Readonly<Record<string, string>> = {
  AUTH_REQUIRED: 'Signed out. Use Settings to sign in.',
  ACCESS_DENIED: 'Repository access was denied. Reconnect it in Settings.',
  ACCESS_UNVERIFIED: 'Repository access could not be verified. Try Sync to check it again.',
  SNAPSHOT_CHANGED: 'The snapshot changed. Refresh the list to continue.',
};

/** Terminal status messages displayed for `WorkbenchPage` Sync operation outcomes. */
export const WORKBENCH_SYNC_STATE_NOTES: Readonly<Record<string, string>> = {
  completed: 'Sync complete.',
  partial: 'Sync partially completed. Check each list for freshness.',
  failed: 'Sync failed. Try again or check repository access.',
  needs_recovery: 'Sync needs recovery. Try again later.',
};
