import type { IssueRowDto } from '../../../shared/slices/issues/schemas.js';
import type {
  IssueChanges,
  IssueEdit,
  IssueView,
  PullRequestRow,
  RepositoryAccess,
  RepositoryProvider,
} from './types.js';

export type {
  IssueChanges,
  IssueEdit,
  IssueView,
  PullRequestRow,
  RepositoryAccess,
  RepositoryProvider,
};

/** Classifies a normalized work item into its `open`, `closed`, or `archived` (`not_planned`) snapshot view. */
export function classifyIssueView(issue: Pick<IssueRowDto, 'state' | 'closeReason'>): IssueView {
  if (issue.state === 'open') return 'open';
  return issue.closeReason === 'not_planned' ? 'archived' : 'closed';
}
