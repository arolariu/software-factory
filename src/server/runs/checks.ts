import type { CheckRun, ChecksState, CommitStatus, PullFile, WorkflowRunInfo } from './types.js';

const heldEvents = ['pull_request', 'push'];
const failedConclusions: readonly (string | null)[] = ['failure', 'timed_out', 'cancelled', 'startup_failure', 'stale', 'action_required'];
const passedConclusions: readonly (string | null)[] = ['success', 'neutral', 'skipped'];
const workflowsDirectory = '.github/workflows/';

export function isHeldRun(run: WorkflowRunInfo): boolean {
  return (run.conclusion === 'action_required' || run.status === 'action_required') && heldEvents.includes(run.event);
}

// A run waiting on its environment's protection rules: a deployment that only the requester approves, never the factory. It
// keeps CI from running whatever event started it; Copilot's own agent runs aren't CI.
export function isDeploymentGate(run: WorkflowRunInfo): boolean {
  return run.status === 'waiting' && run.event !== 'dynamic';
}

export function heldRunsFor(runs: readonly WorkflowRunInfo[], headSha: string): WorkflowRunInfo[] {
  return runs.filter((run) => run.headSha === headSha && isHeldRun(run));
}

export function gatedRunsFor(runs: readonly WorkflowRunInfo[], headSha: string): WorkflowRunInfo[] {
  return runs.filter((run) => run.headSha === headSha && isDeploymentGate(run));
}

// The head's runs that haven't concluded, other than held runs, deployment gates and Copilot's own agent runs: their checks
// are still to come.
export function runningRunsFor(runs: readonly WorkflowRunInfo[], headSha: string): WorkflowRunInfo[] {
  return runs.filter((run) => run.headSha === headSha && run.status !== 'completed' && !isHeldRun(run) &&
    !isDeploymentGate(run) && run.event !== 'dynamic');
}

export function touchesWorkflows(listing: { files: readonly PullFile[]; complete: boolean }): boolean {
  return !listing.complete || listing.files.some(({ path, previousPath }) =>
    [path, previousPath ?? ''].some((name) => name.toLowerCase().startsWith(workflowsDirectory)));
}

export function classifyChecks(input: {
  checkRuns: readonly CheckRun[]; statuses: readonly CommitStatus[]; heldRuns: number; runningRuns?: number; gatedRuns?: number;
}): { state: ChecksState; passed: number; total: number; failing: { name: string; url: string | null }[] } {
  const { checkRuns, statuses, heldRuns, runningRuns = 0, gatedRuns = 0 } = input;
  const concluded = (run: CheckRun, conclusions: readonly (string | null)[]) =>
    run.status === 'completed' && conclusions.includes(run.conclusion);
  const failing = [
    ...checkRuns.filter((run) => concluded(run, failedConclusions)).map(({ name, url }) => ({ name, url })),
    ...statuses.filter(({ state }) => state === 'error' || state === 'failure').map(({ context, url }) => ({ name: context, url })),
  ];
  // A workflow run that hasn't concluded may not have created its check runs yet, so its checks are still to come.
  const pending = runningRuns > 0 || checkRuns.some((run) => run.status !== 'completed') ||
    statuses.some(({ state }) => state === 'pending');
  const passed = checkRuns.filter((run) => concluded(run, passedConclusions)).length +
    statuses.filter(({ state }) => state === 'success').length;
  const total = checkRuns.length + statuses.length;
  const state: ChecksState = heldRuns > 0 || gatedRuns > 0 ? 'awaiting_approval'
    : failing.length > 0 ? 'failed'
    : pending ? 'pending'
    : total === 0 ? 'none'
    : 'passed';
  return { state, passed, total, failing };
}
