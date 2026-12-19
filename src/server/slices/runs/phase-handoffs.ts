import { isDeepStrictEqual } from 'node:util';
import Value from 'typebox/value';
import { ApiFailure } from '../../core/http/problems.js';
import { proceed, refusal } from './effects-runner.js';
import { documentPaths } from './instructions/document-contracts.js';
import { bindScope, checkPhaseDiff, phaseRules, type DiffResult, type PassKind, type PhaseScope } from './instructions/phase-contract.js';
import { repoRelativePathSchema } from './instructions/primitives.js';
import { marker, neutralizeGitHubText } from './instructions/shared-instructions.js';
import { carriesNativeReview, nativeContinuation, validNativeContinuations } from './native-review.js';
import type { PhaseContext } from './phase.js';
import { checkSummary, gates, holdVisualEvidence, visualEvidenceProblem } from './pull-checks.js';
import type { CurrentReviewEvidence } from './review-evidence.js';
import { currentPiece, nextReviewStep, reviewFacts } from './review-policy.js';
import { readPlanDocumentsFromGitHub, validatePushedPaths } from './runtimes/byoc/github-validator.js';
import { redactAndTruncate } from './activity/redact.js';
import { canRebuildWorkspace } from './runtimes/factory-managed/host-port.js';
import { retire } from './runtimes/github-managed/mentions.js';
import { matchesReviewStart } from './snapshot-handoffs.js';
import { decisionFits, isPieceDecision, pieceDecisionAttention, scopeReason } from './states.js';
import {
  runLimits, type GitHubPort, type LocalTurnRecord, type PieceDecision, type PieceRecord, type Plan, type PullFile,
  type PullInfo, type ReviewControl, type RoundRecord, type RunRecord, type ScopeHold, type SessionRecord,
} from './types.js';

const incomplete = { kind: 'incomplete' } as const;
const cleared = { attentionCode: null, attentionNote: null } as const;
const decisionNote = 'Review the unresolved findings or failed checks before continuing this piece.';
export const pendingPlanPublication = 'PLAN_PUBLICATION_PENDING';
export const unpublished = 'UNPUBLISHED';

export const pullSubject = (branchName: string) => `pull:${branchName}`;
export const pullMarkerSubject = (branchName: string) => `pull:${branchName.replaceAll('/', '-')}`;

/** A later planner or the live target may already contain edits made after planning began. */
export function planBase({ store, run }: PhaseContext): string | null {
  const sha = store.workspace(run.id)?.baseSha ?? store.sessions(run.id).find((row) => row.role === 'planner')?.headSha;
  return sha && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? sha : null;
}

export function validPull(run: RunRecord, pull: PullInfo): boolean {
  return pull.state === 'open' && !pull.merged && pull.headRepoId === run.providerRepoId &&
    pull.baseRef === run.defaultBranch && (!run.pull || pull.number === run.pull.number);
}

export async function stillAtHead(
  host: Pick<GitHubPort, 'pull'>, run: RunRecord, pull: PullInfo, expectedSha = pull.headSha,
): Promise<boolean> {
  if (!validPull(run, pull) || expectedSha !== pull.headSha) return false;
  const current = await host.pull(pull.number);
  return current !== null && validPull(run, current) && current.number === pull.number &&
    current.headRef === pull.headRef && current.headSha === expectedSha && current.baseSha === pull.baseSha;
}

export function checkedFiles(scope: PhaseScope, files: PullFile[]): DiffResult {
  const valid = validatePushedPaths(files);
  return valid.ok ? checkPhaseDiff(scope, { complete: true, files }) : { kind: 'outside', paths: valid.paths };
}

export function classifyFixCompletion(input: {
  completed: boolean; startSha: string; resultSha: string | null; complete: boolean; files: readonly PullFile[];
}): 'changed' | 'unchanged' | 'unverified' {
  const { completed, complete, startSha, resultSha, files } = input;
  const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (!completed || !complete || !resultSha || !sha.test(startSha) || !sha.test(resultSha)) return 'unverified';
  if (startSha === resultSha) return files.length ? 'unverified' : 'unchanged';
  return files.length ? 'changed' : 'unverified';
}

// GitHub compares from the merge base. Without ancestry, a force-push can hide removals from the saved tree.
export async function compareTurn(
  github: GitHubPort, scope: PhaseScope, startSha: string | null, headSha: string, workspaceProtections = true,
): Promise<DiffResult> {
  if (!startSha) return incomplete;
  if (startSha === headSha) return { kind: 'empty' };
  if (await github.compareAncestry(startSha, headSha) !== 'ahead') return incomplete;
  const diff = await github.compare(startSha, headSha);
  return diff.complete && workspaceProtections ? checkedFiles(scope, diff.files) : checkPhaseDiff(scope, diff);
}

export function checkPlanFiles(issueNumber: number, diff: { complete: boolean; files: PullFile[] }): DiffResult {
  const result = checkPhaseDiff(bindScope({ pass: 'planner_initial', issueNumber }), diff);
  if (result.kind !== 'ok') return result;
  const plan = documentPaths(issueNumber).plan;
  return diff.files.some(({ path }) => path === plan) ? result : { kind: 'empty' };
}

/** A predecessor answers only whether plan.md changed. A three-dot compare would start at the merge base. */
export async function comparePlanRevision(
  github: Pick<GitHubPort, 'fileAt'>, issueNumber: number, previousSha: string | null, headSha: string,
): Promise<DiffResult> {
  if (!previousSha) return incomplete;
  if (previousSha === headSha) return { kind: 'empty' };
  const path = documentPaths(issueNumber).plan;
  const [before, after] = await Promise.all([github.fileAt(path, previousSha), github.fileAt(path, headSha)]);
  if (!before || !after) return incomplete;
  return { kind: before === after ? 'empty' : 'ok' };
}

export async function stablePullFiles(
  github: Pick<GitHubPort, 'pull' | 'pullFiles'>, run: RunRecord, pull: PullInfo,
): Promise<PullFile[] | null> {
  if (!validPull(run, pull)) return null;
  const listing = await github.pullFiles(pull.number);
  if (!listing.complete || !(await stillAtHead(github, run, pull)) ||
    (pull.changedFiles != null && pull.changedFiles !== listing.files.length)) return null;
  return listing.files;
}

async function verifyPlanListing(github: GitHubPort, run: RunRecord, pull: PullInfo): Promise<DiffResult> {
  const files = await stablePullFiles(github, run, pull);
  return files === null ? incomplete : checkPlanFiles(run.parentIssueNumber, { complete: true, files });
}

/** Verify both the PR's current listing and the whole proposal, never just the last planner turn. */
export async function verifyPlanDiff(
  github: GitHubPort, run: RunRecord, pull: PullInfo, baseSha: string | null,
): Promise<DiffResult> {
  if (!baseSha || !validPull(run, pull) || await github.compareAncestry(baseSha, pull.headSha) !== 'ahead') return incomplete;
  const proposal = checkPlanFiles(run.parentIssueNumber, await github.compare(baseSha, pull.headSha));
  const listing = await verifyPlanListing(github, run, pull);
  if (listing.kind === 'incomplete' || listing.kind === 'outside') return listing;
  return proposal.kind === 'ok' ? listing : proposal;
}

/** Approval also binds the caller's revision number and SHA. All reads here are read-only. */
export async function verifyPlanHead(
  github: GitHubPort, run: RunRecord, pull: PullInfo, baseSha: string | null, expectedPlan?: Plan,
): Promise<DiffResult> {
  if (!baseSha || !validPull(run, pull) || run.pull?.headSha !== pull.headSha) return incomplete;
  const documents = await readPlanDocumentsFromGitHub(github, run.parentIssueNumber, pull.headSha);
  const diff = await verifyPlanDiff(github, run, pull, baseSha);
  if (diff.kind !== 'ok' || (documents.ok && (!expectedPlan || isDeepStrictEqual(documents.plan, expectedPlan)))) return diff;
  const paths = documentPaths(run.parentIssueNumber);
  return { kind: 'outside', paths: [paths.plan, paths.adr] };
}

function failure(result: DiffResult) {
  return {
    cause: result.kind === 'incomplete' ? 'PHASE_DIFF_INCOMPLETE' : 'PHASE_SCOPE_INVALID',
    paths: result.kind === 'outside' ? result.paths : [],
  };
}

export function holdHandoff(ctx: PhaseContext, result: DiffResult, input: {
  pass: PassKind; row?: SessionRecord; attempt?: number; pieceId?: string;
  startSha: string | null; baseSha?: string | null; cause?: string;
} & ({ pull: PullInfo } | { branchName: string; headSha: string })): void {
  const pull = 'pull' in input ? input.pull : null;
  const reason = failure(result);
  holdScope(ctx, {
    id: ctx.newId(), pass: input.pass, sessionRowId: input.row?.id ?? null,
    pieceId: input.row?.pieceId ?? input.pieceId ?? null, attempt: input.attempt ?? null,
    baseSha: input.baseSha === undefined ? pull?.baseSha ?? null : input.baseSha, startSha: input.startSha,
    observedHeadSha: 'pull' in input ? input.pull.headSha : input.headSha,
    branchName: 'pull' in input ? input.pull.headRef || null : input.branchName,
    pullNumber: pull?.number ?? ctx.run.pull?.number ?? null,
    cause: input.cause ?? reason.cause, paths: reason.paths,
  });
}

export function watchPlanHead(ctx: PhaseContext, pull: PullInfo): void {
  const { run, store } = ctx;
  const revision = store.revisions(run.id).at(-1);
  const baseSha = planBase(ctx);
  if (!baseSha || !revision?.headSha) {
    return holdHandoff(ctx, incomplete, {
      pass: 'planner_revise', pull, startSha: revision?.headSha ?? null, baseSha,
    });
  }
  if (validPull(run, pull) && pull.headSha === revision.headSha && pull.headSha === run.pull?.headSha) return;
  holdHandoff(ctx, { kind: 'outside', paths: [] }, {
    pass: 'planner_revise', pull, startSha: revision.headSha, baseSha,
  });
}

/** A revision session must not become the first record of an already published proposal. */
export function canStartPlanner(ctx: PhaseContext, pull: PullInfo | null): boolean {
  if (!pull || planBase(ctx)) return true;
  holdHandoff(ctx, incomplete, { pass: 'planner_revise', pull, startSha: ctx.run.pull?.headSha ?? null, baseSha: null });
  return false;
}

// No conflict has been assigned yet, so no edits are authorized after the last reviewed head.
const conflictEntryScope = (issueNumber: number) =>
  bindScope({ pass: 'resolve_conflicts', planDirectory: documentPaths(issueNumber).directory });

export async function canEnterConflictStage(ctx: PhaseContext, pull: PullInfo): Promise<boolean> {
  const { run, ports: { github } } = ctx;
  const startSha = run.pull?.headSha ?? null;
  if (startSha && await stillAtHead(github, run, pull, startSha)) {
    const current = ctx.store.run(run.id);
    return !ctx.signal?.aborted && current?.state === run.state && current.syncMode === 'owned' &&
      current.ownershipEpoch === run.ownershipEpoch;
  }
  const diff = validPull(run, pull) && startSha !== pull.headSha
    ? await compareTurn(github, conflictEntryScope(run.parentIssueNumber), startSha, pull.headSha) : incomplete;
  holdHandoff(ctx, diff, { pass: 'resolve_conflicts', pull, startSha });
  return false;
}

/** Validate drift between passes before a new request can adopt it as its baseline. */
export async function canStartPiece(ctx: PhaseContext, piece: PieceRecord, pull: PullInfo): Promise<boolean> {
  const { run, store } = ctx;
  const startSha = run.pull?.headSha ?? null;
  const { pieceId } = piece;
  if (validPull(run, pull) && pull.headSha === startSha) return true;
  // A changed PR may be the result of the very write the ledger is reconciling.
  const control = store.reviewControl(run.id, pieceId);
  if (control?.decision?.disposition === 'claimed' && ctx.effects.hasUncertainWrite(run.id)) return false;
  let row = store.activeSession(run.id, 'implementer', pieceId) ?? store.activeSession(run.id, 'reviewer', pieceId);
  if (!row && piece.state === 'pending' && piece.attempts === 0 &&
      store.revisions(run.id).find((item) => item.decision === 'approve')?.headSha === startSha) {
    holdHandoff(ctx, { kind: 'outside', paths: [] }, {
      pass: 'implement_piece', startSha, pull, pieceId, cause: 'APPROVED_HEAD_CHANGED',
    });
    return false;
  }
  const rounds = store.rounds(run.id, pieceId);
  const last = rounds.at(-1);
  // A deferred review has no round yet. It cannot vouch for a push before its first mention.
  if (row?.role === 'reviewer' && last?.state !== 'reviewing' && row.pendingTurnId &&
      !ctx.effects.attempted(ctx, 'post_comment', row.pendingTurnId)) {
    if (!canSettlePieceTurn(ctx, piece)) return false;
    retire(ctx, row);
    row = undefined;
  }
  const review = row?.role === 'reviewer' || (piece.state === 'in_review' && last?.state === 'failed') ? last : undefined;
  if (!validPull(run, pull)) {
    const pass = review ? 'review_piece' : piece.state === 'revising' ? 'fix_piece' : 'implement_piece';
    holdHandoff(ctx, incomplete, {
      pass, startSha: review?.headSha ?? row?.headSha ?? startSha, pull, pieceId, ...(row && { row }), ...(last && { attempt: last.attempt }),
    });
    return false;
  }
  // A rate-limited fix reservation has no authority over a push before its first actual mention.
  const unpostedFix = row?.role === 'implementer' && last?.state === 'posted' && piece.state === 'in_review' &&
    row.pendingTurnId !== null && !ctx.effects.attempted(ctx, 'post_comment', row.pendingTurnId);
  if (row && !unpostedFix) return true;
  const issueNumber = run.parentIssueNumber;
  const scope = review
    ? bindScope({ pass: 'review_piece', issueNumber, pieceId, round: review.attempt })
    : bindScope({ pass: unpostedFix ? 'fix_piece' : 'implement_piece', issueNumber });
  const baseline = review?.headSha ?? startSha;
  const diff = await compareTurn(ctx.ports.github, scope, baseline, pull.headSha);
  if (diff.kind === 'outside' || diff.kind === 'incomplete' || !await stillAtHead(ctx.ports.github, run, pull)) {
    holdHandoff(ctx, diff.kind === 'outside' ? diff : incomplete, {
      pass: scope.pass, startSha: baseline, pull, pieceId, ...(row && { row }), ...(last && { attempt: last.attempt }),
    });
    return false;
  }
  // Persist verified drift before a fresh review can fail to start or publish anything.
  if (!row && piece.state === 'in_review' && control?.lastUnchangedFixAttempt && !control.decision && last?.state !== 'reviewing') {
    if (!canSettlePieceTurn(ctx, piece) || store.reviewControl(run.id, pieceId)?.version !== control.version ||
        (last?.state === 'posted' && !postedReviewCurrent(ctx, piece, last))) return false;
    return store.atomic(() => {
      if (!last || !recordReviewDrift(ctx, pieceId, pull.headSha, scope.kind === 'piece' && diff.kind === 'ok')) {
        holdHandoff(ctx, incomplete, { pass: scope.pass, startSha: baseline, pull, pieceId, ...(last && { attempt: last.attempt }) });
        return false;
      }
      if (last.state === 'posted') supersedeReview(ctx, last);
      recordPull(ctx, pull);
      return last.state !== 'posted';
    });
  }
  return true;
}

export function supersedeReview({ store, run }: PhaseContext, round: RoundRecord): void {
  store.updateRound(run.id, round.pieceId, round.attempt, { state: 'discarded' });
  store.updatePiece(run.id, round.pieceId, { blocker: null, checksWaitStartedAt: null });
}

/** Apply only a complete, stable comparison. An empty or review-only change extends the last verified link. */
function recordReviewDrift(
  ctx: PhaseContext, pieceId: string, headSha: string, implementationChanged: boolean, beforeReview?: RoundRecord,
): boolean {
  const { store, run } = ctx;
  const control = store.reviewControl(run.id, pieceId);
  if (!control?.lastUnchangedFixAttempt) return true;
  const rounds = store.rounds(run.id, pieceId);
  const source = rounds.find((r) => r.attempt === control.lastUnchangedFixAttempt);
  if (!source || !validNativeContinuations(rounds, source, run.pull?.headSha, beforeReview && store.scopeHold(run.id))) return false;
  if (beforeReview && !isDeepStrictEqual(rounds.at(-1), beforeReview)) return false;
  if (implementationChanged) recordFixResult(ctx, pieceId, control);
  else if (source.apiReviewStatus === 'completed' && source.apiReviewHeadSha && run.pull?.headSha !== headSha) {
    const previous = beforeReview ? source : rounds.at(-1)!;
    store.updateRound(run.id, pieceId, previous.attempt, {
      followUpRef: nativeContinuation(source.apiReviewHeadSha, headSha),
    });
  }
  return true;
}

/** Older reviewers could start before their baseline was saved. Settle that comparison before their own publication. */
export async function prepareReviewStart(ctx: PhaseContext, round: RoundRecord) {
  const { run, store, ports: { github } } = ctx;
  const { pull } = run;
  const { pieceId, headSha } = round;
  const control = store.reviewControl(run.id, pieceId);
  if (!pull || pull.headSha === headSha || !control?.lastUnchangedFixAttempt || round.followUpRef) return () => ctx;
  if (round.state !== 'reviewing' && store.rounds(run.id, pieceId)
    .find((r) => r.attempt === control.lastUnchangedFixAttempt)?.apiReviewStatus !== 'completed') return () => ctx;
  const scope = bindScope({ pass: 'implement_piece', issueNumber: run.parentIssueNumber });
  const change = await compareTurn(github, scope, pull.headSha, headSha);
  if (change.kind !== 'ok' && change.kind !== 'empty') return null;
  return () => {
    if (store.reviewControl(run.id, pieceId)?.version !== control.version ||
        !recordReviewDrift(ctx, pieceId, headSha, change.kind === 'ok', round)) return null;
    return { ...ctx, run: { ...run, pull: { ...pull, headSha } } };
  };
}

const workingOnPieces = (run: RunRecord) => run.state === 'working' ||
  (run.state === 'needs_attention' && run.attentionCode === 'PIECES_BLOCKED');

export function canSettlePieceTurn(ctx: PhaseContext, piece: PieceRecord): boolean {
  const { store, run } = ctx;
  const live = store.run(run.id);
  return !ctx.signal?.aborted && live?.syncMode === 'owned' && live.ownershipEpoch === run.ownershipEpoch &&
    workingOnPieces(live) && live.pull?.headSha === run.pull?.headSha &&
    !ctx.effects.hasUncertainWrite(run.id) && !store.scopeHold(run.id) &&
    store.pieces(run.id).find((item) => item.pieceId === piece.pieceId)?.state === piece.state;
}

/** Restoring access must not expose a working run or give an existing decision a new identity. */
export function restorePieceDecision(
  ctx: Pick<PhaseContext, 'run' | 'store' | 'effects' | 'signal'>, gateCleared = false,
): boolean {
  const { run, store } = ctx;
  const live = store.run(run.id);
  if (!live) return false;
  if (isPieceDecision(live)) return true;
  const resuming = gateCleared && live.resumeState === 'working' &&
    (live.state === 'needs_auth' || (live.state === 'needs_attention' && live.attentionCode === 'RUNS_DISABLED'));
  if ((!resuming && !workingOnPieces(live)) || ctx.signal?.aborted || live.syncMode !== 'owned' ||
      live.ownershipEpoch !== run.ownershipEpoch || store.scopeHold(run.id)) return false;
  const pending = store.pieces(run.id).some(({ pieceId, state }) => {
    const decision = store.reviewControl(run.id, pieceId)?.decision;
    return state === 'in_review' && decision?.disposition === 'pending' && decision.ownershipEpoch === run.ownershipEpoch;
  });
  if (pending && !ctx.effects.hasUncertainWrite(run.id)) {
    store.transition(run.id, [live.state], 'needs_attention', { attentionCode: pieceDecisionAttention, attentionNote: decisionNote });
  }
  return pending;
}

/** Owner commands and dispatch must refer to the same retired reviewer and complete disclosure. */
export function decisionReviewer(
  ctx: Pick<PhaseContext, 'run' | 'store'>, piece: PieceRecord, round: RoundRecord, decision: PieceDecision,
): SessionRecord | undefined {
  if (decision.ownershipEpoch !== ctx.run.ownershipEpoch) return;
  return evidenceReviewer(ctx, piece, round, decision);
}

/** Historical evidence may be reconciled after takeover; it never authorizes a command or dispatch. */
export function evidenceReviewer(
  ctx: Pick<PhaseContext, 'run' | 'store'>, piece: PieceRecord, round: RoundRecord, decision: PieceDecision,
): SessionRecord | undefined {
  if (ctx.run.pull?.headSha !== decision.branchHeadSha) return;
  return recordedReviewer(ctx, piece, round, decision);
}

/** An accepted disclosure can outlive the PR head. It still requires the original retired reviewer. */
export function recordedReviewer(
  { run, store }: Pick<PhaseContext, 'run' | 'store'>, piece: PieceRecord, round: RoundRecord, decision: PieceDecision,
): SessionRecord | undefined {
  const { pull } = run;
  if (!pull || round.headSha !== decision.reviewedSha || round.attempt !== decision.reviewAttempt ||
      !round.verdict || !Array.isArray(round.verdict.findings)) return;
  const reviewer = store.sessions(run.id).find(({ id }) => id === round.reviewerSession);
  if (reviewer?.role !== 'reviewer' || reviewer.pieceId !== piece.pieceId || reviewer.headSha !== round.headSha ||
      reviewer.workMode !== run.workMode || reviewer.active) return;
  const native = decision.nativeReview;
  if (native ? round.apiReviewStatus !== 'completed' || native.pullNumber !== pull.number ||
      native.providerRef !== round.apiReviewProviderRef || native.headSha !== round.apiReviewHeadSha ||
      native.findingCount !== round.apiReviewFindingCount : round.apiReviewStatus === 'completed') return;
  const disclosed = round.verdict.findings.length + (native?.findingCount ?? 0) + decision.failingChecks.length;
  return disclosed && piece.openFindings === disclosed ? reviewer : undefined;
}

/** Shared local binding gate for on-demand evidence and checked owner commands. */
export function pendingPieceReview(ctx: Pick<PhaseContext, 'run' | 'store'>, pieceId: string) {
  const { store, run } = ctx;
  if (!isPieceDecision(run) || run.resumeState !== 'working' || store.scopeHold(run.id)) return;
  const piece = currentPiece(ctx);
  const control = store.reviewControl(run.id, pieceId);
  const decision = control?.decision;
  const round = store.latestRound(run.id, pieceId);
  if (piece?.pieceId !== pieceId || piece.state !== 'in_review' || piece.blocker !== null ||
      !control?.automaticClosed || decision?.disposition !== 'pending' || round?.state !== 'posted') return;
  const reviewer = decisionReviewer(ctx, piece, round, decision);
  return reviewer && { piece, round, reviewer, control, decision };
}

export function postedReviewCurrent(ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, grant?: PieceDecision): boolean {
  const { run, store } = ctx;
  const live = store.run(run.id);
  if (ctx.signal?.aborted || !live || live.syncMode !== 'owned' || live.ownershipEpoch !== run.ownershipEpoch ||
      !workingOnPieces(live) || !live.pull || run.pull?.number !== live.pull.number || run.pull.headSha !== live.pull.headSha ||
      piece.state !== 'in_review' || (piece.blocker !== null && !gates.has(piece.blocker)) ||
      round.state !== 'posted' || store.scopeHold(run.id) || ctx.effects.hasUncertainWrite(run.id)) return false;
  const pieces = store.pieces(run.id);
  const decision = store.reviewControl(run.id, piece.pieceId)?.decision;
  return (grant ? isDeepStrictEqual(decision, grant) :
    !decision || (decision.disposition === 'claimed' && decision.reviewAttempt < round.attempt)) &&
    !pieces.some(({ blocker }) => blocker === 'effect_uncertain') &&
    isDeepStrictEqual(pieces.find(({ pieceId }) => pieceId === piece.pieceId), piece) &&
    isDeepStrictEqual(store.rounds(run.id, piece.pieceId).at(-1), round);
}

export function clearFixGrant(ctx: PhaseContext, pieceId: string, control: ReviewControl): void {
  if (!ctx.store.saveReviewControl(ctx.run.id, pieceId, control.version, {
    ...control, version: control.version + 1, decision: null,
  })) throw new ApiFailure('RUN_STATE_CHANGED');
}

export function recordFixResult(ctx: PhaseContext, pieceId: string, control: ReviewControl | null, unchangedAttempt?: number): void {
  const { store, run } = ctx;
  if (!store.saveReviewControl(run.id, pieceId, control?.version ?? null, {
    version: (control?.version ?? 0) + 1, pieceStartSha: control?.pieceStartSha ?? null,
    ownerCycles: control?.ownerCycles ?? 0, automaticClosed: true, decision: null,
    lastUnchangedFixAttempt: unchangedAttempt ?? null,
  })) throw new ApiFailure('RUN_STATE_CHANGED');
  if (unchangedAttempt) store.addActivity(run.id, 'note', 'Fix made no changes. Requesting an independent review.', pieceId);
}

/** Keep the posted round for disclosure and revalidation. No owner choice has been made yet. */
export function holdPieceDecision(ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, evidence: CurrentReviewEvidence): void {
  const { run, store } = ctx;
  const { pieceId } = piece;
  store.atomic(() => {
    if (!postedReviewCurrent(ctx, piece, round) || !run.pull || evidence.headSha !== run.pull.headSha ||
        evidence.reviewedSha !== round.headSha || evidence.verdict.pieceId !== pieceId ||
        evidence.verdict.round !== round.attempt || evidence.verdict.headSha !== round.headSha) return;
    const control = store.reviewControl(run.id, pieceId);
    const facts = reviewFacts(piece, control, evidence, ctx.now());
    if (nextReviewStep(facts) !== 'owner_decision') return;
    let nativeReview = null;
    if (round.apiReviewStatus === 'completed') {
      const { apiReviewProviderRef: providerRef, apiReviewHeadSha: headSha, apiReviewFindingCount: findingCount } = round;
      if (!providerRef || !headSha || (headSha !== evidence.headSha && !carriesNativeReview(round, evidence.headSha)) ||
          findingCount !== evidence.feedback.length) return;
      nativeReview = { pullNumber: run.pull.number, headSha, providerRef, findingCount };
    } else if (round.apiReviewStatus === 'pending' || evidence.feedback.length) return;
    const openFindings = evidence.verdict.findings.length + evidence.feedback.length + evidence.checks.failing.length;
    if (!openFindings) return;
    const decision: PieceDecision = {
      id: ctx.newId(), disposition: 'pending', ownershipEpoch: run.ownershipEpoch, reviewAttempt: round.attempt,
      reviewedSha: evidence.reviewedSha, branchHeadSha: evidence.headSha, evidenceDigest: evidence.digest,
      reason: facts.onlyUnrelatedFailures ? 'unrelated_failures' : facts.unchangedFix ? 'unchanged_fix'
        : facts.ownerControlled ? 'owner_cycle' : 'fix_limit',
      guidance: null, claimedSessionId: null, failingChecks: evidence.checks.failing, nativeReview,
    };
    if (!decisionFits(decision)) {
      store.updatePiece(run.id, pieceId, { blocker: 'reviewer_failed' });
      store.addActivity(run.id, 'note', 'The complete check evidence is too large. Retry review after checks change.', pieceId);
      return;
    }
    if (!store.saveReviewControl(run.id, pieceId, control?.version ?? null, {
      version: (control?.version ?? 0) + 1, pieceStartSha: control?.pieceStartSha ?? null, automaticClosed: true,
      ownerCycles: control?.ownerCycles ?? 0, lastUnchangedFixAttempt: control?.lastUnchangedFixAttempt ?? null, decision,
    })) throw new ApiFailure('RUN_STATE_CHANGED');
    store.updatePiece(run.id, pieceId, {
      state: 'in_review', blocker: null, openFindings, checksWaitStartedAt: null, ...checkSummary(evidence.checks),
    });
    store.transition(run.id, ['working', 'needs_attention'], 'needs_attention', {
      attentionCode: pieceDecisionAttention, attentionNote: decisionNote,
    });
    store.addActivity(run.id, 'note', decisionNote, pieceId);
  });
}

/** A hold is not a finding or a retryable failed agent. Preserve the last trusted PR head. */
export function holdScope(ctx: PhaseContext, hold: ScopeHold): void {
  const { run, store } = ctx;
  store.atomic(() => {
    const current = store.run(run.id);
    if (ctx.signal?.aborted || !current || current.syncMode !== 'owned' || current.ownershipEpoch !== run.ownershipEpoch ||
        !['planning', 'working', 'awaiting_approval', 'needs_attention'].includes(current.state)) return;
    const prior = store.scopeHold(run.id);
    if (prior && prior.id !== hold.id) return;
    const paths = hold.paths.filter((path) => Value.Check(repoRelativePathSchema, path))
      .slice(0, 20).map((path) => redactAndTruncate(path, { maxChars: 300 }).text)
      .filter((path) => Value.Check(repoRelativePathSchema, path));
    const code = hold.cause === 'PHASE_DIFF_INCOMPLETE' ? hold.cause : 'PHASE_SCOPE_INVALID';
    const summary = code === 'PHASE_DIFF_INCOMPLETE' ? 'The complete change at a stable head could not be verified.'
      : hold.cause === unpublished ? 'The unpublished changes were rejected. Recheck to retry this phase.'
        : 'Correct the changes on the run branch, then recheck.';
    const attentionNote = paths.length ? `${summary} ${paths.join(', ').slice(0, 1200)}` : summary;
    store.setScopeHold(run.id, { ...hold, paths });
    if (!prior && hold.pieceId) {
      const control = store.reviewControl(run.id, hold.pieceId);
      const choice = control?.decision;
      if (choice && (choice.disposition === 'requested' || choice.disposition === 'claimed' ||
          (choice.disposition === 'pending' && choice.ownershipEpoch !== run.ownershipEpoch))) {
        clearFixGrant(ctx, hold.pieceId, control);
      }
    }
    if (!prior && hold.sessionRowId) {
      const row = store.sessions(run.id).find((item) => item.id === hold.sessionRowId);
      if (row?.active) {
        if (store.localTurn(row.id)) store.updateSession(row.id, { active: false, pendingTurnId: null });
        else retire(ctx, row, 'failure');
      }
    }
    if (!prior && hold.pieceId && hold.attempt) {
      // A posted verdict outlives its reviewer. It cannot authorize the head adopted on recheck.
      const round = store.rounds(run.id, hold.pieceId).find(({ attempt }) => attempt === hold.attempt);
      if (round?.state === 'posted' || (round?.state === 'reviewing' && hold.pass === 'review_piece')) {
        store.updateRound(run.id, hold.pieceId, hold.attempt, { state: 'discarded' });
      }
    }
    if (scopeReason(current) === code && current.attentionNote === attentionNote) return;
    store.transition(run.id, [current.state], 'needs_attention', { attentionCode: code, attentionNote });
    store.addActivity(run.id, 'note', summary, hold.pieceId);
  });
}

export function matchesScopeStart({ store, run }: Pick<PhaseContext, 'run' | 'store'>, hold: ScopeHold): boolean {
  if (phaseRules[hold.pass].kind === 'piece' && hold.pieceId && store.reviewControl(run.id, hold.pieceId)?.lastUnchangedFixAttempt &&
      hold.startSha !== run.pull?.headSha) return false;
  return hold.pass !== 'review_piece' || (hold.pieceId !== null &&
    matchesReviewStart(hold, run.workMode, store.rounds(run.id, hold.pieceId), store.sessions(run.id)));
}

function currentHold(ctx: PhaseContext, hold: ScopeHold): boolean {
  const { store, run } = ctx;
  const current = store.run(run.id);
  return !ctx.signal?.aborted && current?.syncMode === 'owned' && current.ownershipEpoch === run.ownershipEpoch &&
    scopeReason(current) !== null && isDeepStrictEqual(store.scopeHold(run.id), hold) &&
    matchesScopeStart({ store, run: current }, hold) &&
    !ctx.effects.hasUncertainWrite(run.id) &&
    !store.pieces(run.id).some((piece) => piece.blocker === 'effect_uncertain');
}

function recordPull(ctx: PhaseContext, pull: PullInfo): void {
  const { number, url, draft, headSha } = pull;
  ctx.store.setPull(ctx.run.id, { number, url, draft, headSha });
}

type Proposal = { branchName: string; headSha: string; plan: Plan } & (
  | { row: SessionRecord; turn: LocalTurnRecord; baseSha: string }
  | { pending: ScopeHold }
);

/** Local and runner pushes use the same single-PR effect. Only a known refusal returns a failure note. */
export async function publishPlan(ctx: PhaseContext, proposal: Proposal): Promise<string | null> {
  const { run, store, ports: { github } } = ctx;
  const { branchName, headSha, plan } = proposal;
  const active = () => {
    const current = store.run(run.id);
    return current?.state === 'planning' && current.syncMode === 'owned' && current.ownershipEpoch === run.ownershipEpoch &&
      ('pending' in proposal ? isDeepStrictEqual(store.scopeHold(run.id), proposal.pending)
        : store.activeSession(run.id, 'planner', null)?.id === proposal.row.id);
  };
  const reject = (result: DiffResult, pull?: PullInfo): null => {
    if ('pending' in proposal) {
      holdScope(ctx, { ...proposal.pending, ...failure(result), ...(pull && {
        pullNumber: pull.number, observedHeadSha: pull.headSha,
      }) });
    } else {
      const { row, turn, baseSha } = proposal;
      holdHandoff(ctx, result, {
        pass: turn.passKind, row, startSha: turn.baseSha, baseSha,
        ...(pull ? { pull: { ...pull, headRef: branchName } } : { branchName, headSha }),
      });
    }
    return null;
  };
  let number = run.pull?.number;
  if (number === undefined) {
    const effect = { pieceId: null, kind: 'create_pull', subject: pullSubject(branchName) } as const;
    if (!ctx.effects.attempted(ctx, effect.kind, effect.subject) && (await github.branch(branchName))?.sha !== headSha) {
      return reject(incomplete);
    }
    if (!active()) return null;
    const created = await ctx.effects.perform(ctx, effect, async () => {
      const body = [
        `Closes #${run.parentIssueNumber}`, '', '## Summary', '', neutralizeGitHubText(plan.summary.trim()),
        '', marker(run.id, pullMarkerSubject(branchName)),
      ].join('\n');
      const pr = await github.createPull({
        title: neutralizeGitHubText(run.title), body, head: branchName, base: run.defaultBranch, draft: true,
      });
      return String(pr.number);
    });
    if (created.status === 'failed') return 'pending' in proposal ? reject(incomplete) : refusal(effect, created.code);
    const ref = proceed(ctx, created);
    if (ref === null) return null;
    number = Number(ref);
  }
  const pull = await github.pull(number);
  if (!pull) throw new ApiFailure('PROVIDER_ERROR');
  if (pull.number !== number || pull.headSha !== headSha || pull.headRef !== branchName) return reject(incomplete, pull);
  const listing = await verifyPlanListing(github, run, pull);
  if (listing.kind !== 'ok') return reject(listing, pull);
  store.atomic(() => {
    if (!active()) return;
    if ('pending' in proposal) {
      store.setScopeHold(run.id, null);
      if (store.workspace(run.id)) store.updateWorkspace(run.id, { headSha, pushedSha: headSha, state: 'ready', retainUntil: null });
    } else {
      store.updateSession(proposal.row.id, { active: false, pendingTurnId: null });
    }
    store.appendRevision(run.id, plan, { headSha, outsideFiles: 0 });
    recordPull(ctx, pull);
    store.transition(run.id, ['planning'], 'awaiting_approval', { ...cleared, pendingFeedback: null, planCorrectionUsed: false });
  });
  return null;
}

/** A read-only recheck can queue publication, never impersonate a new completed planner or rewrite its result. */
export async function publishCorrection(ctx: PhaseContext, pending: ScopeHold, expectedBranch: string): Promise<void> {
  if (pending.cause !== pendingPlanPublication || ctx.run.state !== 'planning') return;
  const { branchName, baseSha, observedHeadSha: headSha } = pending;
  const { github } = ctx.ports;
  const reject = (result: DiffResult) => holdScope(ctx, { ...pending, ...failure(result) });
  if (branchName !== expectedBranch || !baseSha || await github.compareAncestry(baseSha, headSha) !== 'ahead') {
    return reject(incomplete);
  }
  const proposal = checkPlanFiles(ctx.run.parentIssueNumber, await github.compare(baseSha, headSha));
  if (proposal.kind !== 'ok') return reject(proposal);
  const parsed = await readPlanDocumentsFromGitHub(github, ctx.run.parentIssueNumber, headSha);
  if (!parsed.ok) return reject(incomplete);
  await publishPlan(ctx, { branchName, headSha, plan: parsed.plan, pending });
}

/** Completing a single handoff never skips an independent hold or the normal conflict stage. */
export function resumeAfterPieceHold({ store, run }: PhaseContext): void {
  const pieces = store.pieces(run.id);
  if (pieces.some(({ pieceId }) => {
    const decision = store.reviewControl(run.id, pieceId)?.decision;
    return decision?.disposition === 'pending' && decision.ownershipEpoch === run.ownershipEpoch;
  })) {
    store.transition(run.id, ['needs_attention'], 'needs_attention', {
      attentionCode: pieceDecisionAttention, attentionNote: decisionNote,
    });
    return;
  }
  const blocked = pieces.some(({ state, blocker }) => blocker !== null || state === 'failed');
  store.transition(run.id, ['needs_attention'], blocked ? 'needs_attention' : 'working', {
    attentionCode: blocked ? 'PIECES_BLOCKED' : null, attentionNote: null,
  });
}

function release(ctx: PhaseContext, hold: ScopeHold, pull: PullInfo | null, implementationChanged = false): void {
  const { store, run } = ctx;
  if (pull && hold.pieceId && (hold.pass === 'review_piece' || phaseRules[hold.pass].kind === 'piece')) {
    if ((hold.pass === 'review_piece' && store.rounds(run.id, hold.pieceId).at(-1)?.attempt !== hold.attempt) ||
        !recordReviewDrift(ctx, hold.pieceId, pull.headSha, implementationChanged)) {
      return holdScope(ctx, { ...hold, ...failure(incomplete), observedHeadSha: pull.headSha });
    }
  }
  store.setScopeHold(run.id, null);
  if (pull) recordPull(ctx, pull);
  if (hold.pieceId) {
    const piece = store.pieces(run.id).find((item) => item.pieceId === hold.pieceId);
    const retry = piece?.state === 'pending' || (hold.cause === unpublished && hold.pass === 'implement_piece');
    if (hold.pass === 'fix_piece' && hold.cause === unpublished && hold.attempt) {
      // Re-arm this same counted, unpublished attempt, never a new automatic fix.
      store.updateRound(run.id, hold.pieceId, hold.attempt, { state: 'posted' });
    }
    store.updatePiece(run.id, hold.pieceId, {
      state: retry ? 'pending' : 'in_review', checksWaitStartedAt: null, blocker: null,
    });
  }
  if (phaseRules[hold.pass].kind === 'plan') store.transition(run.id, ['needs_attention'], 'planning', cleared);
  else resumeAfterPieceHold(ctx);
  store.schedule(run.id, ctx.now());
}

function acceptPlan(ctx: PhaseContext, plan: Plan, pull: PullInfo): void {
  const { run, store } = ctx;
  const latest = store.revisions(run.id).at(-1);
  if (latest?.headSha !== pull.headSha) {
    if (latest?.revision === runLimits.maxPlanRevisions) return;
    store.appendRevision(run.id, plan, { headSha: pull.headSha, outsideFiles: 0 });
  } else if (latest.decision !== null || !isDeepStrictEqual(latest.plan, plan)) return;
  store.setScopeHold(run.id, null);
  recordPull(ctx, pull);
  store.transition(run.id, ['needs_attention'], 'awaiting_approval', {
    ...cleared, pendingFeedback: null, planCorrectionUsed: false,
  });
}

type Apply = () => void;

async function inspectCorrection(ctx: PhaseContext, hold: ScopeHold): Promise<Apply> {
  const { store, run, ports: { github } } = ctx;
  const pull = hold.pullNumber === null ? null : await github.pull(hold.pullNumber);
  const reject = (result: DiffResult, headSha = pull?.headSha ?? hold.observedHeadSha) =>
    () => holdScope(ctx, { ...hold, ...failure(result), observedHeadSha: headSha });
  if (hold.pullNumber !== null && (!pull || !validPull(run, pull) ||
      (hold.branchName && pull.headRef !== hold.branchName))) return () => {};

  if (hold.cause === 'APPROVED_HEAD_CHANGED') {
    const scope = bindScope({ pass: 'implement_piece', issueNumber: run.parentIssueNumber });
    if (!pull || (await compareTurn(github, scope, hold.startSha, pull.headSha)).kind !== 'empty' ||
      !await stillAtHead(github, run, pull)) return () => {};
    return () => release(ctx, hold, pull);
  }
  if (hold.cause === unpublished) {
    const ws = store.workspace(run.id);
    if (!ws) {
      const session = store.sessions(run.id).find((s) => s.id === hold.sessionRowId);
      if (!await canRebuildWorkspace(github, run, hold, session)) throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    }
    if (!hold.startSha || (ws && ws.headSha !== hold.startSha)) return () => {};
    if (pull) {
      if (!await stillAtHead(github, run, pull, hold.startSha)) return () => {};
    } else if (ws) {
      const branch = await github.branch(ws.branchName);
      if (branch && branch.sha !== hold.startSha) return () => {};
    }
    if (hold.pass === 'fix_visual_evidence') {
      return () => {
        store.setScopeHold(run.id, null);
        holdVisualEvidence(ctx, 'Retry visual evidence in the isolated workspace.');
      };
    }
    return () => release(ctx, hold, pull);
  }

  // A failed comparison of an unchanged fix must not fall through to compareTurn's identical-SHA shortcut.
  if (pull && hold.pass === 'fix_piece' && hold.cause === 'PHASE_DIFF_INCOMPLETE' && hold.pieceId && hold.attempt &&
      hold.sessionRowId && hold.startSha === pull.headSha && hold.observedHeadSha === pull.headSha) {
    const { sessionRowId, pieceId, attempt, startSha } = hold;
    const session = store.sessions(run.id).find(({ id }) => id === sessionRowId);
    const turn = store.localTurn(sessionRowId);
    const control = store.reviewControl(run.id, pieceId);
    const completed = turn ? turn.passKind === 'fix_piece' && turn.status === 'completed' &&
      turn.baseSha === startSha && turn.resultSha === startSha : session?.providerState === 'completed';
    const proof = await github.compare(startSha, pull.headSha);
    if (session?.headSha !== startSha || !proof.complete || proof.files.length ||
        !await stillAtHead(github, run, pull)) return reject(incomplete);
    return () => {
      if (completed) recordFixResult(ctx, pieceId, control, attempt);
      else if (control?.ownerCycles) store.updateRound(run.id, pieceId, attempt, { state: 'posted' });
      release(ctx, hold, pull);
    };
  }

  const kind = phaseRules[hold.pass].kind;
  if (kind === 'plan') {
    const branch = hold.branchName;
    const headSha = pull ? pull.headSha : branch && (await github.branch(branch))?.sha;
    if (!headSha || !hold.baseSha) return reject(incomplete);
    const latest = store.revisions(run.id).at(-1);
    const revision = latest && headSha !== latest.headSha
      ? await comparePlanRevision(github, run.parentIssueNumber, latest.headSha, headSha) : null;
    const docs = await readPlanDocumentsFromGitHub(github, run.parentIssueNumber, headSha);
    const diff = pull ? await verifyPlanDiff(github, run, pull, hold.baseSha)
      : await github.compareAncestry(hold.baseSha, headSha) !== 'ahead' ? incomplete
        : checkPlanFiles(run.parentIssueNumber, await github.compare(hold.baseSha, headSha));
    if (diff.kind !== 'ok') return reject(diff, headSha);
    if (revision && revision.kind !== 'ok') return reject(revision, headSha);
    if (!docs.ok) return reject({ kind: 'empty' }, headSha);
    if (pull) return () => acceptPlan(ctx, docs.plan, pull);
    if (!branch || (await github.branch(branch))?.sha !== headSha) return reject(incomplete, headSha);
    // No PR yet: authorize only the normal ledger-backed publication tick, never a second lease.
    return () => {
      store.setScopeHold(run.id, { ...hold, observedHeadSha: headSha, cause: pendingPlanPublication, paths: [] });
      store.transition(run.id, ['needs_attention'], 'planning', cleared);
      store.schedule(run.id, ctx.now());
    };
  }
  if (!pull || (kind === 'merge' && hold.sessionRowId)) return reject(incomplete);
  const issueNumber = run.parentIssueNumber;
  let scope: PhaseScope;
  if (kind === 'merge') {
    scope = conflictEntryScope(issueNumber);
  } else if (kind === 'review') {
    if (!hold.pieceId || !hold.attempt) return reject(incomplete);
    scope = bindScope({ pass: 'review_piece', issueNumber, pieceId: hold.pieceId, round: hold.attempt });
  } else {
    scope = kind === 'evidence'
      ? bindScope({ pass: 'fix_visual_evidence', planDirectory: documentPaths(issueNumber).directory })
      : bindScope({ pass: 'implement_piece', issueNumber });
  }
  const diff = await compareTurn(github, scope, hold.startSha, pull.headSha);
  const piece = store.pieces(run.id).find((item) => item.pieceId === hold.pieceId);
  if (diff.kind === 'outside' || diff.kind === 'incomplete' ||
      (kind === 'piece' && diff.kind === 'empty' && piece?.state === 'implementing')) {
    return reject(diff);
  }
  const review = kind === 'review' && hold.pieceId ? store.rounds(run.id, hold.pieceId).at(-1) : null;
  const applyStart = review ? await prepareReviewStart(ctx, review) : () => ctx;
  if (!applyStart) return reject(incomplete);
  const problem = kind === 'evidence' ? await visualEvidenceProblem(ctx, pull) : null;
  if (kind === 'evidence' ? !await stablePullFiles(github, run, pull) : !await stillAtHead(github, run, pull)) {
    return reject(incomplete);
  }
  return () => {
    const verified = applyStart();
    if (!verified) return reject(incomplete)();
    release(verified, hold, pull, kind === 'piece' && diff.kind === 'ok');
    if (kind === 'evidence') {
      store.resetConflictStage(run.id, pull.headSha, true);
      if (problem !== null) holdVisualEvidence(ctx, problem);
    }
  };
}

/** Read outside SQLite; the serialized command can apply this closure with its receipt in one transaction. */
export async function prepareScopeRecheck(ctx: PhaseContext, hold: ScopeHold): Promise<() => boolean> {
  if (!currentHold(ctx, hold)) return () => false;
  const workspace = ctx.store.workspace(ctx.run.id);
  let apply: Apply;
  try {
    apply = await inspectCorrection(ctx, hold);
  } catch (error) {
    if (error instanceof ApiFailure && error.code === 'PULL_HEAD_CHANGED') return () => false;
    throw error;
  }
  return () => ctx.store.atomic(() => {
    if (!currentHold(ctx, hold) || !isDeepStrictEqual(workspace, ctx.store.workspace(ctx.run.id))) return false;
    apply();
    return true;
  });
}

export async function recheckScope(ctx: PhaseContext, hold: ScopeHold): Promise<void> {
  const apply = await prepareScopeRecheck(ctx, hold);
  apply();
}
