import { ApiFailure } from '../../core/http/problems.js';
import { classifyFrontendRelated, classifyFrontendWorkItem, validateVisualEvidence } from './instructions/visual-evidence-policy.js';
import { classifyChecks, gatedRunsFor, heldRunsFor, knownCheckResult, runningRunsFor, touchesWorkflows } from './checks.js';
import { lostAccess, proceed } from './effects-runner.js';
import type { PhaseContext } from './phase.js';
import { RunAccessLost, type GitHubPort, type PieceBlocker, type PieceRecord, type PullFile, type PullInfo, type WorkflowRunInfo } from './types.js';

export type Checks = ReturnType<typeof classifyChecks>;
export type HeldApproval = { pending: boolean; gate: Gate | null; refused: boolean };
export type CheckValidation = {
  state: 'passed' | 'pending' | 'failed' | 'blocked' | 'base_missing';
  testMerge: { sha: string; headSha: string; baseSha: string } | null;
};

export type ChecksGitHubPort = Pick<
  GitHubPort,
  'workflowRuns' | 'checkRuns' | 'statuses' | 'branch' | 'compareAncestry'
>;

// What a piece in review may wait on the requester for on GitHub, and the note that says so.
export type Gate = 'workflow_approval' | 'deployment_approval';
/** Human-readable activity notes for workflow and deployment approval gates. */
export const gateNotes: Record<Gate, string> = {
  workflow_approval: 'Workflow changes need your approval on GitHub',
  deployment_approval: 'A deployment is waiting for approval on GitHub',
};
/** Set of piece blockers representing external GitHub workflow or deployment approval gates. */
export const gates: ReadonlySet<PieceBlocker | null> = new Set<PieceBlocker | null>(['workflow_approval', 'deployment_approval']);

/** Attention code (`VISUAL_EVIDENCE_INVALID`) used when visual evidence validation fails. */
export const visualEvidenceAttention = 'VISUAL_EVIDENCE_INVALID';

/** Transitions a run into `needs_attention` (`VISUAL_EVIDENCE_INVALID`) with `note`. */
export function holdVisualEvidence(ctx: PhaseContext, note: string): void {
  const current = ctx.store.run(ctx.run.id);
  if (!current || (current.state === 'needs_attention' && current.attentionCode === visualEvidenceAttention &&
    current.attentionNote === note)) return;
  ctx.store.atomic(() => {
    if (ctx.store.transition(ctx.run.id, ['planning', 'awaiting_approval', 'working', 'waiting_for_merge', 'ready_for_review',
      'resolving_conflicts', 'needs_attention'],
      'needs_attention', { attentionCode: visualEvidenceAttention, attentionNote: note })) {
      ctx.store.addActivity(ctx.run.id, 'note', note);
    }
  });
}

function changesUi(path: string): boolean {
  const name = path.toLowerCase();
  if (/(^|\/)(?:test|tests|__tests__|test-data|docs|documentation|fixtures?)\//.test(name) ||
    /\.(?:test|spec)\.[^.]+$/.test(name)) return false;
  if (/(^|\/)(?:views|pages|web|ui|frontend|client|components|public|assets|static)\//.test(name) &&
    /\.(?:svelte|vue|jsx|tsx|css|scss|sass|less|html|svg|[cm]?[jt]s)$/.test(name)) return true;
  if (/(^|\/)(?:server|backend|templates)\//.test(name)) return false;
  return /\.(?:svelte|vue|jsx|tsx|css|scss|sass|less)$/.test(name) ||
    /(^|\/)(?:app|application)\.[cm]?jsx?$/.test(name) ||
    /^(?:index|app)\.html$/.test(name);
}

/** Provider text is read for validation only; only the policy's fixed messages enter run activity. */
export async function visualEvidenceProblem(ctx: PhaseContext, pull: PullInfo, issueNumber?: number | null): Promise<string | null> {
  if (ctx.visualEvidenceEnabled === false) return null;
  const github = ctx.ports.github;
  const issue = await github.issue(ctx.run.parentIssueNumber);
  const pieceIssue = issueNumber && issueNumber !== ctx.run.parentIssueNumber ? await github.issue(issueNumber) : null;
  if (!issue || (issueNumber && issueNumber !== ctx.run.parentIssueNumber && !pieceIssue)) {
    return 'Could not read the work item for visual evidence validation. Recheck the run.';
  }
  const files = await changedFiles(ctx, pull.number);
  const current = await github.pull(pull.number);
  if (!current || current.headSha !== pull.headSha ||
    (current.state !== 'open' && !(current.state === 'closed' && current.merged && pull.merged))) {
    return 'Could not validate visual evidence against the current pull request and changed files. Recheck the run.';
  }
  const result = validateVisualEvidence(current.body ?? '', 'completion');
  const complete = files.complete || (files.files.length === 3_000 && current.changedFiles === 3_000 &&
    new Set(files.files.map(({ path }) => path)).size === 3_000);
  if (!complete) {
    return result.valid ? null :
      'Could not validate visual evidence against the current pull request and changed files. Add before and after screenshots or reduce the pull request size, then recheck.';
  }
  const piece = pieceIssue && ctx.store.pieces(ctx.run.id).find((candidate) => candidate.issueNumber === issueNumber);
  const parentApplies = piece && classifyFrontendWorkItem({
    labels: [], title: piece.title, body: piece.scope,
  }).isFrontendRelated;
  const related = classifyFrontendRelated({
    labels: [...((pieceIssue ?? issue).labels ?? []), ...(parentApplies ? issue.labels ?? [] : []), ...(current.labels ?? [])],
    changesUiUx: files.files.some(({ path, previousPath }) => changesUi(path) || (previousPath !== null && changesUi(previousPath))),
  });
  if (!related.isFrontendRelated) return null;
  return result.valid ? null : `${result.problems[0]?.message ?? 'Before and after screenshots are required.'} Update the pull request and recheck.`;
}

// A file listing that can't be read counts as incomplete, so the workflow guard fails closed.
async function changedFiles(ctx: PhaseContext, pullNumber: number): Promise<{ files: PullFile[]; complete: boolean }> {
  try {
    return await ctx.ports.github.pullFiles(pullNumber);
  } catch (error) {
    if (error instanceof RunAccessLost || lostAccess(error) || (error instanceof ApiFailure && error.code === 'RATE_LIMITED')) throw error;
    return { files: [], complete: false };
  }
}

/**
 * Approves the workflow runs that GitHub holds on the current head, as the requester, each at most once. A pull request that
 * changes workflows, or whose files can't all be read, leaves them to the requester instead: an approved run executes the pull
 * request's own workflows. So does a refused approval. A deployment waiting on the head is only ever the requester's to approve.
 */
export async function approveHeldRuns(ctx: PhaseContext, pieceId: string | null, pull: { number: number; headSha: string },
  held: readonly WorkflowRunInfo[], gated: readonly WorkflowRunInfo[], canWrite: () => boolean = () => true):
  Promise<HeldApproval> {
  const { github } = ctx.ports;
  const deployment: Gate | null = gated.length > 0 ? 'deployment_approval' : null;
  if (held.length === 0) return { pending: false, gate: deployment, refused: false };
  const listing = await changedFiles(ctx, pull.number);
  if (touchesWorkflows(listing)) {
    return { pending: false, gate: 'workflow_approval', refused: false };
  }
  // GitHub lists the files of whatever head is current as it serves them, so the listing clears this head's runs only if
  // this is still the head. Otherwise the next tick checks the new one.
  const live = await github.pull(pull.number);
  if (!live || live.state !== 'open' || live.merged || live.number !== pull.number || live.headSha !== pull.headSha ||
      live.baseRef !== ctx.run.defaultBranch || live.headRepoId !== ctx.run.providerRepoId) {
    return { pending: true, gate: null, refused: false };
  }
  if (live.changedFiles != null && live.changedFiles !== listing.files.length) {
    return { pending: false, gate: 'workflow_approval', refused: false };
  }
  if (!canWrite()) return { pending: true, gate: null, refused: false };
  let refused = false;
  let pending = false;
  for (const { id } of held) {
    if (!canWrite()) return { pending: true, gate: null, refused };
    const subject = `approve:${id}:${pull.headSha}`;
    const result = await ctx.effects.perform(ctx, { pieceId, kind: 'approve_workflow_run', subject }, async () => {
      await github.approveWorkflowRun(id);
      return id;
    });
    if (result.status === 'failed') refused = true;
    else if (proceed(ctx, result) === null) pending = true;
  }
  return {
    pending: pending || held.length > 0,
    gate: refused ? 'workflow_approval' : deployment,
    refused,
  };
}

/** Repository reads only. In particular, refreshing evidence must never authorize a workflow. */
export async function observeChecks(
  github: Pick<GitHubPort, 'workflowRuns' | 'checkRuns' | 'statuses'>, headSha: string,
) {
  const runs = await github.workflowRuns(headSha);
  const held = heldRunsFor(runs, headSha);
  const gated = gatedRunsFor(runs, headSha);
  const running = runningRunsFor(runs, headSha);
  const checkRuns = await github.checkRuns(headSha);
  if (!checkRuns.every(knownCheckResult)) throw new ApiFailure('PROVIDER_ERROR');
  const statuses = await github.statuses(headSha);
  const checks = classifyChecks({
    checkRuns, statuses, heldRuns: held.length, gatedRuns: gated.length, runningRuns: running.length,
  });
  return { checks, checkRuns, statuses, held, gated, running };
}

export const checkSummary = (checks: Checks) => ({
  checks: checks.state, checksPassed: checks.passed, checksTotal: checks.total,
});

/** Only normal ticks can approve workflows; use the same observation that supplied the review evidence. */
export async function applyChecks(
  ctx: PhaseContext, piece: PieceRecord, pull: { number: number; headSha: string },
  observation: Pick<Awaited<ReturnType<typeof observeChecks>>, 'checks' | 'held' | 'gated'>,
  canWrite: () => boolean = () => true,
): Promise<void> {
  const { run, store } = ctx;
  const { checks, held, gated } = observation;
  const { gate, refused } = await approveHeldRuns(ctx, piece.pieceId, pull, held, gated, canWrite);
  if (!canWrite()) return;
  store.atomic(() => {
    const blocker = gate ?? (gates.has(piece.blocker) ? null : piece.blocker);
    store.updatePiece(run.id, piece.pieceId, {
      ...checkSummary(checks), blocker, ...(checks.state === 'awaiting_approval' && { checksWaitStartedAt: null }),
    });
    if (gate !== null && gate !== piece.blocker && !refused) store.addActivity(run.id, 'note', gateNotes[gate], piece.pieceId);
  });
}

export async function readChecks(ctx: PhaseContext, piece: PieceRecord,
  pull: { number: number; headSha: string }): Promise<Checks> {
  const observation = await observeChecks(ctx.ports.github, pull.headSha);
  await applyChecks(ctx, piece, pull, observation);
  return observation.checks;
}

/** Returns `true` when `checks` test-merge evidence matches `pull`'s current base, head, and merge commit. */
export function checkEvidenceCurrent(pull: PullInfo, checks: CheckValidation): boolean {
  return checks.testMerge === null
    || (pull.headSha === checks.testMerge.headSha
      && pull.baseSha === checks.testMerge.baseSha
      && pull.mergeCommitSha === checks.testMerge.sha);
}

/** Returns `true` when every required branch-protection context succeeded in `checkRuns` or `statuses`. */
export function requiredChecksPassed(
  required: readonly { context: string; appId: number | null }[],
  checkRuns: readonly { name: string; status: string; conclusion: string | null; appId?: number | null }[],
  statuses: readonly { context: string; state: string }[],
): boolean {
  const passedChecks = checkRuns.filter(({ status, conclusion }) =>
    status === 'completed' && ['success', 'neutral', 'skipped'].includes(conclusion ?? ''));
  const passedStatuses = new Set(statuses.filter(({ state }) => state === 'success').map(({ context }) => context));
  return required.every(({ context, appId }) => appId === null
    ? passedChecks.some(({ name }) => name === context) || passedStatuses.has(context)
    : passedChecks.some((check) => check.name === context && check.appId === appId));
}

/** Returns `true` when pending check runs or commit statuses are not yet covered by passing required checks. */
export function hasUncoveredPending(
  required: readonly { context: string; appId: number | null }[],
  checkRuns: readonly { name: string; status: string; appId?: number | null }[],
  statuses: readonly { context: string; state: string }[],
  allCheckRuns: readonly { name: string; status: string; conclusion: string | null; appId?: number | null }[],
  allStatuses: readonly { context: string; state: string }[],
): boolean {
  const covered = (context: string, appId: number | null | undefined, isStatus: boolean) =>
    required.some((check) => check.context === context
      && (isStatus ? check.appId === null : check.appId === null || check.appId === appId)
      && requiredChecksPassed([check], allCheckRuns, allStatuses));
  return checkRuns.some((check) => check.status !== 'completed' && !covered(check.name, check.appId, false))
    || statuses.some((status) => status.state === 'pending' && !covered(status.context, undefined, true));
}

/** Evaluates workflow approvals, required branch checks, and GitHub test-merge check runs. */
export async function checksReady(
  ctx: PhaseContext,
  pull: PullInfo,
  deadlineAt: number,
  github: ChecksGitHubPort = ctx.ports.github,
): Promise<CheckValidation> {
  const runs = await github.workflowRuns(pull.headSha);
  const held = heldRunsFor(runs, pull.headSha);
  const gated = gatedRunsFor(runs, pull.headSha);
  const approval = await approveHeldRuns(
    ctx,
    null,
    pull,
    held,
    gated,
    () => ctx.now() < deadlineAt,
  );
  if (approval.gate !== null) return { state: 'blocked', testMerge: null };
  if (approval.pending) return { state: 'pending', testMerge: null };

  const checkRuns = await github.checkRuns(pull.headSha);
  const statuses = await github.statuses(pull.headSha);
  const runningRuns = runningRunsFor(runs, pull.headSha).length;
  const checks = classifyChecks({
    checkRuns,
    statuses,
    heldRuns: 0,
    gatedRuns: 0,
    runningRuns,
  });
  if (checks.state === 'failed') return { state: 'failed', testMerge: null };
  if (checks.state === 'awaiting_approval') return { state: 'blocked', testMerge: null };

  const branch = await github.branch(pull.baseRef);
  if (branch === null) return { state: 'base_missing', testMerge: null };

  const required = branch.requiredChecks ?? [];
  if (!requiredChecksPassed(required, checkRuns, statuses)
    && pull.mergeCommitSha !== undefined
    && pull.mergeCommitSha !== null
    && pull.baseSha !== undefined) {
    const mergeHead = pull.mergeCommitSha;
    const headAncestry = await github.compareAncestry(pull.headSha, mergeHead);
    const baseAncestry = await github.compareAncestry(pull.baseSha, mergeHead);
    if ((headAncestry === 'ahead' || headAncestry === 'identical')
      && (baseAncestry === 'ahead' || baseAncestry === 'identical')) {
      const mergeCheckRuns = await github.checkRuns(mergeHead);
      const mergeStatuses = await github.statuses(mergeHead);
      const mergeRuns = await github.workflowRuns(mergeHead);
      const mergeChecks = classifyChecks({
        checkRuns: mergeCheckRuns,
        statuses: mergeStatuses,
        heldRuns: heldRunsFor(mergeRuns, mergeHead).length,
        gatedRuns: gatedRunsFor(mergeRuns, mergeHead).length,
        runningRuns: runningRunsFor(mergeRuns, mergeHead).length,
      });
      if (mergeChecks.state === 'failed') return { state: 'failed', testMerge: null };
      if (mergeChecks.state === 'awaiting_approval') return { state: 'blocked', testMerge: null };
      const allCheckRuns = [...checkRuns, ...mergeCheckRuns];
      const allStatuses = [...statuses, ...mergeStatuses];
      if (mergeChecks.state !== 'pending'
        && requiredChecksPassed(required, allCheckRuns, allStatuses)
        && runningRuns === 0
        && !hasUncoveredPending(required, checkRuns, statuses, allCheckRuns, allStatuses)
        && !hasUncoveredPending(required, mergeCheckRuns, mergeStatuses, allCheckRuns, allStatuses)) {
        return {
          state: 'passed',
          testMerge: { sha: mergeHead, headSha: pull.headSha, baseSha: pull.baseSha },
        };
      }
    }
  }

  if (checks.state === 'pending' || !requiredChecksPassed(required, checkRuns, statuses)) {
    return { state: 'pending', testMerge: null };
  }
  return { state: 'passed', testMerge: null };
}
