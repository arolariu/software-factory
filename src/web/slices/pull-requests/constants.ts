import type { PullRequestRowDto } from '../../../shared/slices/pull-requests/schemas.js';

/** Background auto-poll interval (ms) on `PullRequestsPage` while snapshots are unsynced, syncing, or failed. */
export const PULL_REQUESTS_POLL_MS = 4_000;

/** Rolling history range passed to `readRunsOverview` when linking pull requests to Software Factory runs. */
export const PULL_REQUEST_RUNS_OVERVIEW_RANGE = '10y' as const;

/** Human-readable origin labels displayed in the Pull Requests table and filter dropdown. */
export const PULL_REQUEST_ORIGIN_LABELS: Readonly<Record<PullRequestRowDto['origin'], string>> = {
  factory: 'Factory',
  mine: 'Mine',
  other: 'Others',
  unknown: 'Unknown',
};

/** PR status filter options available when viewing `active` pull requests. */
export const ACTIVE_PULL_REQUEST_STATUS_FILTERS = ['Open', 'Draft'] as const;

/** PR status filter options available when viewing `closed` pull requests. */
export const CLOSED_PULL_REQUEST_STATUS_FILTERS = ['Merged', 'Closed'] as const;

/** Recorded piece-check filter options displayed in the Pull Requests filter bar. */
export const PULL_REQUEST_CHECK_FILTERS = ['Failed', 'Pending', 'Passed', 'Unknown'] as const;
