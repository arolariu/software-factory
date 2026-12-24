import type { GitHubPort } from '../../types.js';

export type PullRequestHostPort = Pick<
  GitHubPort,
  | 'issue'
  | 'requesterComments'
  | 'branch'
  | 'compareAncestry'
  | 'hasCommit'
  | 'createPull'
  | 'updatePull'
  | 'findPullByHead'
  | 'pull'
  | 'pullFiles'
  | 'checkRuns'
  | 'statuses'
  | 'workflowRuns'
  | 'approveWorkflowRun'
  | 'markReadyForReview'
  | 'mergePull'
>;

/** Adapts a `GitHubPort` into the narrower `PullRequestHostPort` consumed by local phases. */
export function toPullRequestHostPort(github: GitHubPort): PullRequestHostPort {
  return {
    issue: (issueNumber) => github.issue(issueNumber),
    requesterComments: (issueNumber, login) => github.requesterComments(issueNumber, login),
    branch: (ref) => github.branch(ref),
    compareAncestry: (base, head) => github.compareAncestry(base, head),
    hasCommit: (sha) => github.hasCommit(sha),
    createPull: (input) => github.createPull(input),
    updatePull: (pullNumber, input) => github.updatePull(pullNumber, input),
    findPullByHead: (input) => github.findPullByHead(input),
    pull: (pullNumber) => github.pull(pullNumber),
    pullFiles: (pullNumber) => github.pullFiles(pullNumber),
    checkRuns: (sha) => github.checkRuns(sha),
    statuses: (sha) => github.statuses(sha),
    workflowRuns: (sha) => github.workflowRuns(sha),
    approveWorkflowRun: (runId) => github.approveWorkflowRun(runId),
    markReadyForReview: (pullNumber) => github.markReadyForReview(pullNumber),
    mergePull: (pullNumber, input) => github.mergePull(pullNumber, input),
  };
}
