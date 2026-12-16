/** Query filter values accepted by `GET /api/connections/:id/pull-requests`. */
export const PULL_REQUEST_QUERY_STATES = ['active', 'closed'] as const;

/** Normalized pull request lifecycle states surfaced in repository snapshots. */
export const PULL_REQUEST_STATES = ['active', 'merged', 'closed'] as const;

/** Provenance categories distinguishing owner, external, and Software Factory pull requests. */
export const PULL_REQUEST_ORIGINS = ['mine', 'other', 'factory', 'unknown'] as const;

/** Linked agent session runtime kinds surfaced on pull request snapshot items. */
export const PULL_REQUEST_SESSION_KINDS = ['github_cloud', 'ado_worktree'] as const;
