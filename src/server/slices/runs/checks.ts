import type { CheckRun, ChecksState, CommitStatus, PullFile, ReviewCheckEvidence, WorkflowRunInfo } from './types.js';

const heldEvents = ['pull_request', 'push'];
const failedConclusions = ['failure', 'timed_out', 'cancelled', 'startup_failure', 'stale', 'action_required'];
const workflowsDirectory = '.github/workflows/';

export function knownCheckResult({ status, conclusion }: CheckRun): boolean {
  return status !== 'completed' || (conclusion !== null &&
    (failedConclusions.includes(conclusion) || ['success', 'neutral', 'skipped'].includes(conclusion)));
}

/** Returns `true` when a workflow run is held awaiting `action_required` approval. */
export function isHeldRun(run: WorkflowRunInfo): boolean {
  return (run.conclusion === 'action_required' || run.status === 'action_required') && heldEvents.includes(run.event);
}

/**
 * A run waiting on its environment's protection rules: a deployment that only the requester approves, never the factory. It
 * keeps CI from running whatever event started it; Copilot's own agent runs aren't CI.
 */
export function isDeploymentGate(run: WorkflowRunInfo): boolean {
  return run.status === 'waiting' && run.event !== 'dynamic';
}

/** Filters `runs` to held `action_required` workflow runs matching `headSha`. */
export function heldRunsFor(runs: readonly WorkflowRunInfo[], headSha: string): WorkflowRunInfo[] {
  return runs.filter((run) => run.headSha === headSha && isHeldRun(run));
}

/** Filters `runs` to deployment-gated workflow runs matching `headSha`. */
export function gatedRunsFor(runs: readonly WorkflowRunInfo[], headSha: string): WorkflowRunInfo[] {
  return runs.filter((run) => run.headSha === headSha && isDeploymentGate(run));
}

/**
 * The head's runs that haven't concluded, other than held runs, deployment gates and Copilot's own agent runs: their checks
 * are still to come.
 */
export function runningRunsFor(runs: readonly WorkflowRunInfo[], headSha: string): WorkflowRunInfo[] {
  return runs.filter((run) => run.headSha === headSha && run.status !== 'completed' && !isHeldRun(run) &&
    !isDeploymentGate(run) && run.event !== 'dynamic');
}

/** Returns `true` when `listing` is incomplete or modifies `.github/workflows/`. */
export function touchesWorkflows(listing: { files: readonly PullFile[]; complete: boolean }): boolean {
  return !listing.complete || listing.files.some(({ path, previousPath }) =>
    [path, previousPath ?? ''].some((name) => name.toLowerCase().startsWith(workflowsDirectory)));
}

// An unfinished workflow might not have created any check runs yet.
export function hasPendingChecks(checkRuns: readonly CheckRun[], statuses: readonly CommitStatus[], runningRuns: number): boolean {
  return runningRuns > 0 || checkRuns.some((run) => run.status !== 'completed') ||
    statuses.some(({ state }) => state === 'pending');
}

/** Aggregates check runs, commit statuses, and held/gated/running workflows into `ChecksState`. */
export function classifyChecks(input: {
  checkRuns: readonly CheckRun[]; statuses: readonly CommitStatus[]; heldRuns: number; runningRuns?: number; gatedRuns?: number;
}): { state: ChecksState; passed: number; total: number; failing: ReviewCheckEvidence[] } {
  const { checkRuns, statuses, heldRuns, runningRuns = 0, gatedRuns = 0 } = input;
  const failing = [
    ...checkRuns.flatMap(({ name, status, conclusion, url }) =>
      status === 'completed' && conclusion && failedConclusions.includes(conclusion)
        ? [{ name, url, outcome: conclusion }] : []),
    ...statuses.filter(({ state }) => state === 'error' || state === 'failure')
      .map(({ context, url, state }) => ({ name: context, url, outcome: state })),
  ];
  const pending = hasPendingChecks(checkRuns, statuses, runningRuns);
  // Skipped and neutral checks don't block the piece, but neither is a success.
  const passed = checkRuns.filter(({ status, conclusion }) => status === 'completed' && conclusion === 'success').length +
    statuses.filter(({ state }) => state === 'success').length;
  const total = checkRuns.length + statuses.length;
  const state: ChecksState = heldRuns > 0 || gatedRuns > 0 ? 'awaiting_approval'
    : failing.length > 0 ? 'failed'
    : pending ? 'pending'
    : total === 0 ? 'none'
    : 'passed';
  return { state, passed, total, failing };
}
