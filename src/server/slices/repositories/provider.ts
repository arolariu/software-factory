import type {
  IssueChanges,
  IssueEdit,
  IssueRow,
  IssueView,
  PullRequestRow,
  RepositoryAccess,
  RepositoryProvider,
} from './types.js';

export type {
  IssueChanges,
  IssueEdit,
  IssueRow,
  IssueView,
  PullRequestRow,
  RepositoryAccess,
  RepositoryProvider,
};

/** Classifies a normalized work item into its `open`, `closed`, or `archived` (`not_planned`) snapshot view. */
export function classifyIssueView(issue: Pick<IssueRow, 'state' | 'closeReason'>): IssueView {
  if (issue.state === 'open') return 'open';
  return issue.closeReason === 'not_planned' ? 'archived' : 'closed';
}
