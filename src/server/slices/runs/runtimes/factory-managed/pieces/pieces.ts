import { proceed, refusal } from '../../../effects-runner.js';
import { validateReviewDocument, verdictProblemNote } from '../../../instructions/verdict-v2.js';
import { bindScope, checkPhaseDiff } from '../../../instructions/phase-contract.js';
import { canEnterConflictStage, canStartPiece, stillAtHead } from '../../../phase-handoffs.js';
import { gates, readChecks } from '../../../pull-checks.js';
import { nextReviewStep } from '../../../review-policy.js';
import {
  type PieceBlocker,
  type PieceRecord,
  type PullInfo,
  type PullRef,
  type RoundRecord,
  type RunRecord,
} from '../../../types.js';
import { reviewPath } from '../../github-managed/documents.js';
import { pieceOrder } from '../../github-managed/pieces.js';
import {
  checkCommit,
  commitSubject,
  effectivePhaseCtx,
  observedPush,
  publicationBaseCurrent,
  recordLocalHead,
  recordPostTurnValidationFailure,
  rejectLocalScope,
  resolveWorkspacePath,
  retainOrCleanupWorkspace,
  retireLocalSession,
  type LocalPhaseContext,
} from '../context.js';
import { watchLocalPull } from '../watch.js';
import {
  blockPiece,
  CLEARED_ATTENTION,
  followImplementer,
  INTERRUPTED_REVIEWER_NOTE,
  isParked,
  isWorking,
  MISSING_WORKSPACE_NOTE,
  questionNoteForTurn,
  requestFix,
  requestImplementation,
  requestReview,
  signalOpt,
  type ReviewedRound,
} from './turn-executor.js';

const moving = new Set<PieceBlocker | null>([null, 'agent_waiting', ...gates]);

const currentPiece = (ctx: LocalPhaseContext): PieceRecord | undefined =>
  pieceOrder(ctx.store.pieces(ctx.run.id)).find(
    ({ state }) => state !== 'ready' && state !== 'skipped',
  );

async function followReviewer(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  round: RoundRecord,
  pull: PullInfo,
): Promise<string | null> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const row = ctx.store.sessions(run.id).find(({ id }) => id === round.reviewerSession);
  if (row === undefined || !row.active) {
    blockPiece(ctx, piece, { blocker: 'reviewer_failed' }, { round: round.attempt });
    await retainOrCleanupWorkspace(ctx, 'retain');
    return null;
  }

  const failReview = async (note?: string): Promise<void> => {
    blockPiece(ctx, piece, { blocker: 'reviewer_failed' }, {
      row,
      round: round.attempt,
      ...(note !== undefined && { note }),
    });
    await retainOrCleanupWorkspace(ctx, 'retain');
  };

  const turn = ctx.store.localTurn(row.id);
  if (turn === undefined) {
    await failReview();
    return null;
  }

  if (turn.status === 'queued' || turn.status === 'running') {
    if (ctx.supervisor.isLive(row.id)) return null;
    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(row.id, {
        status: 'failed',
        errorCode: 'LOCAL_SESSION_INTERRUPTED',
        errorNote: INTERRUPTED_REVIEWER_NOTE,
        endedAt: ctx.now(),
      });
      retireLocalSession(ctx, row);
      ctx.store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'failed' });
      ctx.store.updatePiece(run.id, piece.pieceId, { blocker: 'reviewer_failed' });
      ctx.store.addActivity(run.id, 'note', INTERRUPTED_REVIEWER_NOTE, piece.pieceId);
    });
    await retainOrCleanupWorkspace(ctx, 'retain');
    return null;
  }

  if (turn.status === 'failed' || turn.status === 'timed_out' || turn.status === 'aborted') {
    await failReview(turn.errorNote ?? undefined);
    return questionNoteForTurn(turn);
  }

  const ws = ctx.store.workspace(run.id);
  if (ws === undefined) {
    await failReview(MISSING_WORKSPACE_NOTE);
    return null;
  }

  if (!publicationBaseCurrent(ctx, ws, pull, row, turn, round.attempt)) return null;
  const wsPath = resolveWorkspacePath(ctx, ws.workspacePath);
  const path = reviewPath(run.parentIssueNumber, piece.pieceId, round.attempt);
  const scope = bindScope({ pass: 'review_piece', issueNumber: run.parentIssueNumber, pieceId: piece.pieceId, round: round.attempt });
  const expectedVerdict = {
    pieceId: piece.pieceId,
    round: round.attempt,
    headSha: round.headSha,
    acceptanceCheckCount: piece.acceptanceChecks.length,
  };
  let resultSha = turn.resultSha;

  if (resultSha === null) {
    const valid = await ctx.workspace.validateChanges(wsPath, ctx.signal);
    const draft = valid.ok ? checkPhaseDiff(scope, { complete: true, files: valid.files }) : valid;
    if ('code' in draft || draft.kind === 'outside') {
      await rejectLocalScope(ctx, ws, row, turn, draft, round.attempt);
      return null;
    }
    if (draft.kind === 'empty') {
      const note = verdictProblemNote('REVIEW_FILE_MISSING', path);
      recordPostTurnValidationFailure(ctx, row.id, { code: 'REVIEW_FILE_MISSING', summary: note });
      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
      await failReview(note);
      return null;
    }

    const text = await ctx.workspace.readFile(wsPath, path, undefined, ctx.signal);
    const read = validateReviewDocument({ text, expected: expectedVerdict });
    if (!read.ok) {
      const note = verdictProblemNote(read.problem, path, read.diagnostics);
      recordPostTurnValidationFailure(ctx, row.id, { code: read.problem, summary: note });
      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
      await failReview(note);
      return null;
    }

    if (!isWorking(ctx)) return null;
    const committed = await ctx.workspace.commitAll({
      workspacePath: wsPath,
      message: `docs(review): review piece ${piece.pieceId} round ${round.attempt}`,
      authorName: ctx.author.name,
      authorEmail: ctx.author.email,
      runId: run.id,
      ...signalOpt(ctx.signal),
    });
    if (committed === null) {
      const note = verdictProblemNote('REVIEW_FILE_MISSING', path);
      recordPostTurnValidationFailure(ctx, row.id, { code: 'REVIEW_FILE_MISSING', summary: note });
      await failReview(note);
      return null;
    }

    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(row.id, { resultSha: committed.sha });
      ctx.store.updateWorkspace(run.id, { headSha: committed.sha });
    });
    resultSha = committed.sha;
  }

  const phaseCtx = effectivePhaseCtx(ctx);
  const pushSubj = commitSubject(ws.branchName, resultSha);
  const diff = turn.baseSha === round.headSha && row.headSha === round.headSha
    ? await checkCommit(ctx, wsPath, scope, turn.baseSha, resultSha) : { kind: 'incomplete' } as const;
  if (diff.kind !== 'ok') {
    await rejectLocalScope(ctx, ws, row, turn, diff, round.attempt);
    return null;
  }
  const committedText = await ctx.workspace.readFile(wsPath, path, resultSha, ctx.signal);
  const committedRead = validateReviewDocument({ text: committedText, expected: expectedVerdict });
  if (!committedRead.ok) {
    if (!ctx.effects.attempted(phaseCtx, 'push_branch', pushSubj)) {
      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
      ctx.store.updateWorkspace(run.id, { headSha: turn.baseSha });
    }
    await failReview(verdictProblemNote(committedRead.problem, path, committedRead.diagnostics));
    return null;
  }
  const pushResult = await ctx.effects.perform(
    phaseCtx,
    { pieceId: piece.pieceId, kind: 'push_branch', subject: pushSubj },
    async () => {
      await ctx.workspace.push({
        workspacePath: wsPath,
        branchName: ws.branchName,
        expectedSha: resultSha,
        auth: await ctx.gitAuth(),
        ...signalOpt(ctx.signal),
      });
      return resultSha;
    },
  );
  if (pushResult.status === 'failed') {
    await failReview(
      refusal({ pieceId: piece.pieceId, kind: 'push_branch', subject: pushSubj }, pushResult.code),
    );
    return null;
  }
  if (proceed(phaseCtx, pushResult) === null) return null;

  const fresh = await observedPush(ctx, pull, row, turn, resultSha, round.attempt);
  if (!fresh || !isWorking(ctx)) return null;
  ctx.store.atomic(() => {
    ctx.store.updateWorkspace(run.id, { pushedSha: resultSha, state: 'ready', retainUntil: null });
    retireLocalSession(ctx, row);
    recordLocalHead(ctx, fresh);
    ctx.store.updateRound(run.id, piece.pieceId, round.attempt, {
      state: 'posted',
      verdict: committedRead.verdict,
    });
  });
  return null;
}

function discardRound(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  round: RoundRecord,
  pull: PullInfo,
): void {
  const { run, store } = ctx;
  store.atomic(() => {
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'discarded' });
    store.updatePiece(run.id, piece.pieceId, { blocker: null, checksWaitStartedAt: null });
    const fix = store.activeSession(run.id, 'implementer', piece.pieceId);
    if (fix !== undefined) retireLocalSession(ctx, fix);
    recordLocalHead(ctx, pull);
  });
}

async function actOnVerdict(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  round: ReviewedRound,
  pull: PullInfo,
): Promise<void> {
  const { run, store } = ctx;
  const currentRun = store.run(run.id) as RunRecord;
  if (pull.headSha !== (currentRun.pull as PullRef).headSha) {
    discardRound(ctx, piece, round, pull);
    return;
  }

  const checks = await readChecks(effectivePhaseCtx(ctx), piece, pull);
  if (!await stillAtHead(ctx.host, run, pull) || !isWorking(ctx)) return;
  const { verdict, findings } = round.verdict;
  const step = nextReviewStep({
    verdict,
    checks: checks.state,
    roundsUsed: piece.roundsUsed,
    checksWaitStartedAt: piece.checksWaitStartedAt,
    now: ctx.now(),
  });

  if (step === 'follow_up' || (round.counted && step === 'ready_with_findings')) {
    await requestFix(ctx, piece, round, pull, checks.failing);
    return;
  }

  if (step === 'wait_for_checks') {
    const startedAt = checks.state === 'pending' ? (piece.checksWaitStartedAt ?? ctx.now()) : null;
    if (startedAt !== piece.checksWaitStartedAt) {
      store.updatePiece(run.id, piece.pieceId, { checksWaitStartedAt: startedAt });
    }
    return;
  }

  const openFindings = step === 'ready' ? 0 : findings.length + checks.failing.length;
  store.atomic(() => {
    store.updatePiece(run.id, piece.pieceId, { state: 'ready', openFindings, blocker: null });
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'concluded' });
  });
}

async function review(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  pull: PullInfo,
): Promise<string | null> {
  const rounds = ctx.store.rounds(ctx.run.id, piece.pieceId);
  const round = rounds.at(-1);
  if (round?.state === 'reviewing') {
    return followReviewer(ctx, piece, round, pull);
  }
  if (round?.state === 'posted') {
    await actOnVerdict(ctx, piece, round as ReviewedRound, pull);
    return null;
  }
  await requestReview(ctx, piece, pull, rounds);
  return null;
}

async function advance(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  pull: PullInfo,
): Promise<string | null> {
  switch (piece.state) {
    case 'pending':
      await requestImplementation(ctx, piece, pull);
      return null;
    case 'implementing':
    case 'revising':
      return followImplementer(ctx, piece, pull);
    case 'in_review':
      return review(ctx, piece, pull);
    default:
      return null;
  }
}

function settle(ctx: LocalPhaseContext, questionNote: string | null = null): void {
  const { store } = ctx;
  const run = store.run(ctx.run.id) as RunRecord;
  const piece = currentPiece(ctx);
  const blocked = piece !== undefined && piece.blocker !== null;
  if (blocked && run.state === 'working') {
    store.transition(run.id, ['working'], 'needs_attention', {
      attentionCode: 'PIECES_BLOCKED',
      attentionNote: questionNote,
    });
  } else if (!blocked && isParked(run)) {
    store.transition(run.id, ['needs_attention'], 'working', CLEARED_ATTENTION);
  }
}

/** Advances sequential piece implementation, review, and revision turns for a factory-managed run. */
export async function factoryPieces(
  ctx: LocalPhaseContext,
  onAllPiecesReady: (ctx: LocalPhaseContext, pull: PullInfo) => Promise<void>,
): Promise<void> {
  if (ctx.store.scopeHold(ctx.run.id)) return;
  const watched = await watchLocalPull(ctx);
  if (watched.status !== 'open' || !isWorking(ctx)) return;
  const pull = watched.pull;

  const piece = currentPiece(ctx);
  if (piece === undefined) {
    if (!await canEnterConflictStage(effectivePhaseCtx(ctx), pull)) return;
    const run = ctx.store.run(ctx.run.id) as RunRecord;
    if (isParked(run)) {
      ctx.store.transition(run.id, ['needs_attention'], 'working', CLEARED_ATTENTION);
    }
    await onAllPiecesReady(ctx, pull);
    return;
  }

  if (!await canStartPiece(effectivePhaseCtx(ctx), piece, pull)) return;
  if (!moving.has(piece.blocker)) {
    settle(ctx);
    return;
  }

  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (piece.blocker === null && isParked(run)) {
    ctx.store.transition(run.id, ['needs_attention'], 'working', CLEARED_ATTENTION);
  }

  const questionNote = await advance(ctx, piece, pull);
  settle(ctx, questionNote);
}
