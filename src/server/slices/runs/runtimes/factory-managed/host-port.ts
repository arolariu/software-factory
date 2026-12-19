import type { GitHubPort, RunRecord, ScopeHold, SessionRecord } from '../../types.js';
import { runBranchName } from './workspace/git-ops.js';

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

/** A transferred private clone is never portable. Prove what the normal workspace provisioner will check out. */
export async function canRebuildWorkspace(
  host: Pick<GitHubPort, 'branch'>, run: RunRecord, hold: ScopeHold, session: SessionRecord | undefined,
): Promise<boolean> {
  const { startSha, branchName } = hold;
  if (run.workMode !== 'factory_managed' || !startSha || !session || session.active ||
      session.workMode !== run.workMode || session.pieceId !== hold.pieceId || session.headSha !== startSha ||
      branchName !== runBranchName(run.parentIssueNumber, run.id)) return false;
  if (run.pull) return run.pull.number === hold.pullNumber && run.pull.headSha === startSha;
  if (session.role !== 'planner' || hold.baseSha !== startSha || hold.pullNumber !== null) return false;
  const source = await host.branch(branchName) ?? await host.branch(run.defaultBranch);
  return source?.sha === startSha;
}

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
