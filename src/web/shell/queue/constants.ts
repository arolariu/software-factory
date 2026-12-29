/** Shared across Issues, Pull Requests and their continuation pages in this tab. */
export const MAX_CONCURRENT_SNAPSHOT_READS = 4;

/** Maximum sequential snapshot pages fetched automatically per connection before exposing "Load more". */
export const MAX_SNAPSHOT_PAGES = 10;

/** Polling interval (ms) while waiting for a queued/running `/api/operations/:id` Sync job to settle. */
export const SCOPE_SYNC_POLL_INTERVAL_MS = 250;

/** Maximum wait duration (ms) for a scoped `/api/operations/:id` Sync job before returning `pending`. */
export const SCOPE_SYNC_MAX_WAIT_MS = 20_000;

export const VISIBLE_REFRESH_RETRY_MS = 60_000;
export const VISIBLE_REFRESH_SLOW_POLL_MS = 4_000;
