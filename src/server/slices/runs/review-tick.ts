import { ApiFailure } from '../../core/http/problems.js';
import { bindScope, type DiffResult } from './instructions/phase-contract.js';
import type { CompletedReview } from './native-review.js';
import type { PhaseContext } from './phase.js';
import {
  canStartPiece, clearFixGrant, compareTurn, decisionReviewer, holdHandoff, holdPieceDecision, postedReviewCurrent,
  recordFixResult, stillAtHead, validPull,
} from './phase-handoffs.js';
import { applyChecks, checkSummary } from './pull-checks.js';
import { matchesDecisionEvidence, readReviewEvidence, type ReviewEvidence } from './review-evidence.js';
import { currentPiece, nextReviewStep, reviewFacts } from './review-policy.js';
import { retire } from './runtimes/github-managed/mentions.js';
import type {
  CopilotReviewFeedback, PieceDecision, PieceRecord, PullInfo, ReviewControl, RoundRecord, SessionRecord, Verdict,
} from './types.js';

export type FixIntent = { origin: 'automatic' } | { origin: 'owner'; decisionId: string; guidance: string | null };

export type ReviewFix = {
  piece: PieceRecord;
  round: RoundRecord & { verdict: Verdict };
  feedback: CopilotReviewFeedback[];
  failingChecks: { name: string; url: string | null }[];
  /** Call again after asynchronous workspace, lease or mention preparation. */
  isCurrent(): boolean;
} & (
  | { intent: Extract<FixIntent, { origin: 'automatic' }>; revalidate?: never; claim?: never }
  | { intent: Extract<FixIntent, { origin: 'owner' }>; revalidate(): Promise<boolean>; claim(row: SessionRecord): void }
);

// A deferred request has a reservation but has never been sent. An uncertain one must be reconciled instead.
function retireReservation(ctx: PhaseContext, piece: PieceRecord): void {
  const row = ctx.store.activeSession(ctx.run.id, 'implementer', piece.pieceId);
  if (!row || (row.pendingTurnId && ctx.effects.attempted(ctx, 'post_comment', row.pendingTurnId))) return;
  if (ctx.store.localTurn(row.id)) ctx.store.updateSession(row.id, { active: false, pendingTurnId: null });
  else retire(ctx, row);
}

/** The adapter has verified the drift between turns. New code gets its own review and check wait. */
export function discardPostedReview(ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, pull: PullInfo): void {
  const { run, store } = ctx;
  store.atomic(() => {
    if (!postedReviewCurrent(ctx, piece, round)) return;
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'discarded' });
    store.updatePiece(run.id, piece.pieceId, { blocker: null, checksWaitStartedAt: null });
    retireReservation(ctx, piece);
    const { number, url, headSha, draft } = pull;
    store.setPull(run.id, { number, url, headSha, draft });
  });
}

export function unavailableReview(
  ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, pull: PullInfo,
  reason: Exclude<ReviewEvidence, { kind: 'current' }>['reason'],
): void {
  if (!postedReviewCurrent(ctx, piece, round)) return;
  if (reason === 'REVIEW_DIFF_INCOMPLETE' || reason === 'REVIEW_CHANGED') {
    const diff: DiffResult = reason === 'REVIEW_DIFF_INCOMPLETE' ? { kind: 'incomplete' } : { kind: 'outside', paths: [] };
    return holdHandoff(ctx, diff, {
      pass: 'review_piece', pieceId: piece.pieceId, attempt: round.attempt, startSha: round.headSha, pull,
    });
  }
  // Keep transient provider failures on the existing retry path, not a new review or an owner decision.
  if (reason === 'REVIEW_EVIDENCE_UNAVAILABLE' || reason === 'PULL_UNAVAILABLE') throw new ApiFailure('PROVIDER_ERROR');
  const { run, store } = ctx;
  store.atomic(() => {
    retireReservation(ctx, piece);
    if (reason === 'VERDICT_UNAVAILABLE' && round.apiReviewStatus !== 'completed') {
      store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'failed' });
    }
    store.updatePiece(run.id, piece.pieceId, { blocker: 'reviewer_failed' });
    store.addActivity(run.id, 'note', `Review evidence unavailable (${reason}); retry review.`, piece.pieceId);
  });
}

/** A changed disclosure or a failed authorized attempt needs a new decision, never another spend. */
function refreshGrant(
  ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, control: ReviewControl, pull: PullInfo, evidence: ReviewEvidence,
): void {
  const { store, run } = ctx;
  const { pieceId } = piece;
  clearFixGrant(ctx, pieceId, control);
  retireReservation(ctx, piece);
  if (evidence.kind === 'current') {
    holdPieceDecision(ctx, piece, round, evidence);
  } else if (evidence.reason === 'PULL_CHANGED' || evidence.reason === 'NATIVE_REVIEW_CHANGED') {
    // Keep the trusted head for the next scope check. Never use this review for a new head.
    store.updateRound(run.id, pieceId, round.attempt, { state: 'discarded' });
    const native = evidence.reason === 'NATIVE_REVIEW_CHANGED';
    store.updatePiece(run.id, pieceId, {
      blocker: native ? 'reviewer_failed' : null, checksWaitStartedAt: null, ...(!native && { openFindings: null }),
    });
    store.addActivity(run.id, 'note', native ? 'Native feedback changed. Retry review.' : 'The pull request needs a fresh review.', pieceId);
  } else unavailableReview(ctx, piece, round, pull, evidence.reason);
}

async function ownerFix(
  ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, pull: PullInfo, control: ReviewControl, decision: PieceDecision,
): Promise<ReviewFix | null> {
  const { store, run, ports: { github } } = ctx;
  const { pieceId } = piece;
  const { claimedSessionId, id: decisionId, guidance } = decision;
  const choice = store.pieceDecisions(run.id).find(({ id }) => id === decisionId);
  if (!control.automaticClosed || !control.ownerCycles || choice?.action !== 'request_fix' || choice.pieceId !== pieceId ||
      choice.reviewAttempt !== round.attempt || choice.evidenceDigest !== decision.evidenceDigest ||
      choice.ownershipEpoch !== run.ownershipEpoch || choice.branchHeadSha !== decision.branchHeadSha ||
      choice.reviewedSha !== decision.reviewedSha || choice.version + (claimedSessionId ? 2 : 1) !== control.version) return null;

  const current = (sessionId = claimedSessionId) => {
    const live = store.run(run.id);
    if (!live || live.state !== 'working' || live.connectionGeneration !== run.connectionGeneration ||
        live.runnerId !== run.runnerId || ctx.ownerFixAvailable?.(live) === false ||
        currentPiece(ctx)?.pieceId !== pieceId || store.reviewControl(run.id, pieceId)?.version !== control.version ||
        !postedReviewCurrent(ctx, piece, round, decision) || !decisionReviewer(ctx, piece, round, decision)) return false;
    const active = store.sessions(run.id).filter((row) => row.active);
    const row = active[0];
    return sessionId === null ? !active.length : active.length === 1 && row?.id === sessionId &&
      row.role === 'implementer' && row.pieceId === pieceId && row.headSha === decision.branchHeadSha;
  };
  const read = async () => {
    if (!current()) return null;
    let evidence: ReviewEvidence = await readReviewEvidence(github, run, piece, round, control.pieceStartSha);
    if (!current()) return null;
    if (evidence.kind === 'current' && !evidence.checksPending && matchesDecisionEvidence(decision, evidence) &&
        nextReviewStep(reviewFacts(piece, control, evidence, ctx.now())) === 'owner_decision') {
      if (await stillAtHead(github, run, pull, decision.branchHeadSha)) return current() ? evidence : null;
      evidence = { kind: 'stale', reason: 'PULL_CHANGED' };
    }
    store.atomic(() => {
      if (current()) refreshGrant(ctx, piece, round, control, pull, evidence);
    });
    return null;
  };
  const evidence = await read();
  if (!evidence) return null;
  return {
    piece, round: { ...round, verdict: evidence.verdict }, feedback: evidence.feedback,
    failingChecks: evidence.checks.failing.map(({ name, url }) => ({ name: name.trim(), url })),
    intent: { origin: 'owner', decisionId, guidance },
    isCurrent: current,
    revalidate: async () => (await read()) !== null,
    claim(row) {
      if (!current(row.id) || (claimedSessionId && row.id !== claimedSessionId)) throw new ApiFailure('RUN_STATE_CHANGED');
      if (claimedSessionId) return;
      if (!store.saveReviewControl(run.id, pieceId, control.version, {
        ...control, version: control.version + 1, decision: { ...decision, disposition: 'claimed', claimedSessionId: row.id },
      })) throw new ApiFailure('RUN_STATE_CHANGED');
      store.addActivity(run.id, 'note', 'Reserved the owner-requested fix.', pieceId);
    },
  };
}

export function canSettlePieceTurn(ctx: PhaseContext, piece: PieceRecord): boolean {
  const { store, run } = ctx;
  const live = store.run(run.id);
  return !ctx.signal?.aborted && live?.syncMode === 'owned' && live.ownershipEpoch === run.ownershipEpoch &&
    (live.state === 'working' || (live.state === 'needs_attention' && live.attentionCode === 'PIECES_BLOCKED')) &&
    live.pull?.headSha === run.pull?.headSha && !ctx.effects.hasUncertainWrite(run.id) && !store.scopeHold(run.id) &&
    store.pieces(run.id).find((item) => item.pieceId === piece.pieceId)?.state === piece.state;
}

/** Called inside the session retirement transaction. A stopped or superseded turn cannot advance a piece. */
export function finishFix(ctx: PhaseContext, piece: PieceRecord, row: SessionRecord, unchangedAttempt?: number): boolean {
  const { store, run } = ctx;
  const control = store.reviewControl(run.id, piece.pieceId);
  if (!canSettlePieceTurn(ctx, piece) || store.activeSession(run.id, 'implementer', piece.pieceId)?.id !== row.id) return false;
  if (control?.decision && control.decision.claimedSessionId !== row.id) return false;
  if (unchangedAttempt || control?.decision) recordFixResult(ctx, piece.pieceId, control, unchangedAttempt);
  return true;
}

/** A failed owner pass cannot use Retry piece. Reconcile its actual branch before restoring any choice. */
export async function recoverOwnerFix(
  ctx: PhaseContext, piece: PieceRecord, pull: PullInfo, note = 'The owner-requested fix did not finish.',
): Promise<boolean> {
  const { store, run, ports: { github } } = ctx;
  const { pieceId } = piece;
  const control = store.reviewControl(run.id, pieceId);
  const grant = control?.decision;
  if (!control || !grant || (grant.disposition !== 'claimed' && grant.disposition !== 'requested')) return false;
  const round = store.rounds(run.id, pieceId).at(-1);
  const row = store.sessions(run.id).find(({ id }) => id === grant.claimedSessionId);
  const current = () => canSettlePieceTurn(ctx, piece) && store.reviewControl(run.id, pieceId)?.version === control.version &&
    !store.sessions(run.id).some((session) => session.active && session.id !== grant.claimedSessionId);
  if (!round || !current() || !decisionReviewer(ctx, piece, round, grant)) return true;

  const live = await github.pull(pull.number);
  if (!live || !current()) return true;
  const startSha = grant.branchHeadSha;
  const published = live.headSha !== startSha;
  const scope = bindScope({ pass: 'fix_piece', issueNumber: run.parentIssueNumber });
  const diff = published ? await compareTurn(github, scope, startSha, live.headSha)
    : await github.compare(startSha, live.headSha);
  const verified = 'kind' in diff ? diff.kind === 'ok' : diff.complete && !diff.files.length;
  if (!verified || !validPull(run, live) || live.headRef !== pull.headRef || !await stillAtHead(github, run, live)) {
    if (current()) holdHandoff(ctx, 'kind' in diff && diff.kind === 'outside' ? diff : { kind: 'incomplete' }, {
      pass: 'fix_piece', startSha, pull: live, pieceId, attempt: round.attempt, ...(row && { row }),
    });
    return true;
  }
  const evidence = published ? null :
    await readReviewEvidence(github, run, piece, { ...round, state: 'posted' }, control.pieceStartSha);
  store.atomic(() => {
    if (!current()) return;
    if (row?.active) {
      if (store.localTurn(row.id)) store.updateSession(row.id, { active: false, pendingTurnId: null });
      else retire(ctx, row, 'failure');
    }
    if (row) {
      const turn = store.localTurn(row.id);
      if (turn?.status === 'queued' || turn?.status === 'running') {
        store.updateLocalTurn(row.id, { status: 'failed', errorCode: 'FIX_INTERRUPTED', endedAt: ctx.now() });
      }
    }
    store.updatePiece(run.id, pieceId, { state: 'in_review', blocker: null, checksWaitStartedAt: null });
    if (evidence) {
      store.updateRound(run.id, pieceId, round.attempt, { state: 'posted' });
      const latest = store.pieces(run.id).find((item) => item.pieceId === pieceId)!;
      refreshGrant(ctx, latest, store.rounds(run.id, pieceId).at(-1)!, control, live, evidence);
    } else {
      recordFixResult(ctx, pieceId, control);
      store.updateRound(run.id, pieceId, round.attempt, { state: 'followed_up' });
      const { number, url, headSha, draft } = live;
      store.setPull(run.id, { number, url, headSha, draft });
    }
    store.addActivity(run.id, 'note', note, pieceId);
  });
  return true;
}

/** Resolve an explicit grant before considering ordinary automatic spending. */
export async function actOnVerdict(
  ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, pull: PullInfo,
  options: { native?: CompletedReview; retryCounted?: boolean } = {},
): Promise<ReviewFix | null> {
  const { run, store, ports: { github } } = ctx;
  const { pieceId } = piece;
  const control = store.reviewControl(run.id, pieceId);
  const grant = control?.decision;
  if (control && grant && (grant.disposition === 'requested' ||
      (grant.disposition === 'claimed' && grant.reviewAttempt === round.attempt))) {
    return ownerFix(ctx, piece, round, pull, control, grant);
  }
  const current = (snapshot = piece) => postedReviewCurrent(ctx, snapshot, round) &&
    store.reviewControl(run.id, pieceId)?.version === control?.version;
  if (!current()) return null;
  if (pull.headSha !== run.pull?.headSha) {
    discardPostedReview(ctx, piece, round, pull);
    return null;
  }
  const evidence = await readReviewEvidence(github, run, piece, round, control?.pieceStartSha ?? null, {
    pull, ...(options.native && { native: options.native }),
  });
  if (!current()) return null;
  if (evidence.kind !== 'current') {
    if (evidence.reason === 'PULL_CHANGED') {
      const live = await github.pull(pull.number);
      if (live?.state === 'open' && current() && await canStartPiece(ctx, piece, live) && live.headSha !== pull.headSha) {
        discardPostedReview(ctx, piece, round, live);
      }
    } else unavailableReview(ctx, piece, round, pull, evidence.reason);
    return null;
  }

  const facts = reviewFacts(piece, control, evidence, ctx.now());
  // Scope recheck may re-arm one rejected, unpublished local turn. Its slot was already charged.
  if (options.retryCounted && round.counted) facts.roundsUsed--;
  const step = nextReviewStep(facts);
  const { checks, verdict, feedback } = evidence;
  if (checks.state === 'awaiting_approval') {
    await applyChecks(ctx, piece, pull, evidence, current);
    return null;
  }
  return store.atomic(() => {
    if (!current()) return null;
    if (step !== 'follow_up') retireReservation(ctx, piece);
    if (round.verdict?.schemaVersion !== 2) {
      // An old native placeholder could only be recovered from the validated original document.
      store.updateRound(run.id, pieceId, round.attempt, { verdict });
      round = store.rounds(run.id, pieceId).at(-1)!;
    }
    if (step === 'owner_decision') {
      holdPieceDecision(ctx, piece, round, evidence);
      return null;
    }
    const summary = { ...checkSummary(checks), blocker: null, checksWaitStartedAt: null };
    if (step === 'wait_for_checks') {
      store.updatePiece(run.id, pieceId, { ...summary, checksWaitStartedAt: piece.checksWaitStartedAt ?? ctx.now() });
      return null;
    }
    if (step === 'ready') {
      if (control?.decision) clearFixGrant(ctx, pieceId, control);
      store.updatePiece(run.id, pieceId, { ...summary, state: 'ready', openFindings: 0 });
      store.updateRound(run.id, pieceId, round.attempt, { state: 'concluded' });
      return null;
    }
    store.updatePiece(run.id, pieceId, summary);
    const latest = store.pieces(run.id).find((row) => row.pieceId === pieceId)!;
    const failingChecks = checks.failing.flatMap(({ name, url, unrelated }) => unrelated ? [] : [{ name: name.trim(), url }]);
    return {
      intent: { origin: 'automatic' }, piece: latest, round: { ...round, verdict }, feedback, failingChecks,
      isCurrent: () => current(latest),
    };
  });
}
