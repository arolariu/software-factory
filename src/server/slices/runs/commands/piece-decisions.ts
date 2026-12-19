import { isDeepStrictEqual } from 'node:util';
import type { RunActionDto } from '../../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { PhaseContext } from '../phase.js';
import { decisionReviewer, resumeAfterPieceHold } from '../phase-handoffs.js';
import { checkSummary } from '../pull-checks.js';
import { matchesDecisionEvidence, readReviewEvidence } from '../review-evidence.js';
import { currentPiece, nextReviewStep, reviewFacts } from '../review-policy.js';
import { isPieceDecision } from '../states.js';
import type { RunStore } from '../store/store.js';
import type { PieceDecision, RunRecord } from '../types.js';

export type PieceAction = Extract<RunActionDto, { decisionId: string }>;

function unavailable(): never {
  throw new ApiFailure('ACTION_UNAVAILABLE');
}

function pending(store: RunStore, run: RunRecord, input: PieceAction) {
  const { id, pull } = run;
  const { pieceId, decisionId, expectedHeadSha, reviewAttempt } = input;
  if (!isPieceDecision(run) || run.resumeState !== 'working' || store.scopeHold(id) ||
      !pull || pull.headSha !== expectedHeadSha) unavailable();
  const piece = currentPiece({ run, store });
  const control = store.reviewControl(id, pieceId);
  const decision = control?.decision;
  const round = store.rounds(id, pieceId).at(-1);
  if (piece?.pieceId !== pieceId || piece.state !== 'in_review' || piece.blocker !== null ||
      !control?.automaticClosed || decision?.disposition !== 'pending' || decision.id !== decisionId ||
      decision.reviewAttempt !== reviewAttempt || round?.state !== 'posted') unavailable();
  const reviewer = decisionReviewer({ run, store }, piece, round, decision);
  if (!reviewer) unavailable();
  return { piece, round, reviewer, control, decision };
}

/** Read provider facts outside SQLite. Only the returned synchronous operation may consume the disclosure. */
export async function preparePieceDecision(ctx: PhaseContext, input: PieceAction) {
  const { store, run, ports: { github } } = ctx;
  const { id: runId } = run;
  const { action, pieceId, requestId } = input;
  const before = pending(store, run, input);
  // A transferred history carries choice identities, never the prior installation's keyed request receipts.
  if (store.pieceDecisions(runId).some((row) => row.requestId === requestId)) throw new ApiFailure('REQUEST_ID_REUSED');
  const { piece, round, control, decision } = before;
  const evidence = await readReviewEvidence(github, run, piece, round, control.pieceStartSha);

  function save(next: PieceDecision | null) {
    // addSession generates a UUID. Reserve room for that row before acknowledging the request.
    const largest = next?.disposition === 'requested'
      ? { ...next, disposition: 'claimed', claimedSessionId: '0'.repeat(36) } : next;
    if ((largest && Buffer.byteLength(JSON.stringify(largest)) > 65_536) ||
        !store.saveReviewControl(runId, pieceId, control.version, {
          ...control, version: control.version + 1, decision: next,
          ownerCycles: control.ownerCycles + Number(next?.disposition === 'requested'),
        })) unavailable();
  }

  return (live: RunRecord): void | 'ACTION_UNAVAILABLE' => {
    if (!isDeepStrictEqual(before, pending(store, live, input))) unavailable();
    if (evidence.kind !== 'current') {
      if (evidence.reason !== 'PULL_CHANGED' && evidence.reason !== 'NATIVE_REVIEW_CHANGED') unavailable();
      save(null);
      store.updateRound(runId, pieceId, round.attempt, { state: 'discarded' });
      if (evidence.reason === 'NATIVE_REVIEW_CHANGED') {
        // Keep the original evidence, but a retry must start a new review rather than reread this binding.
        store.updatePiece(runId, pieceId, { blocker: 'reviewer_failed' });
        store.addActivity(runId, 'note', 'Native review feedback changed. Retry review for this piece.', pieceId);
      } else {
        // Leave the trusted PR head untouched: the next tick checks the intervening diff before fresh review.
        store.updatePiece(runId, pieceId, {
          openFindings: null, checks: null, checksTotal: null, checksPassed: null, checksWaitStartedAt: null,
        });
        store.addActivity(runId, 'note', 'The pull request changed. A fresh review is required.', pieceId);
      }
      resumeAfterPieceHold(ctx);
      return 'ACTION_UNAVAILABLE';
    }
    const facts = reviewFacts(piece, control, evidence, ctx.now());
    const step = nextReviewStep(facts);
    if (evidence.headSha !== decision.branchHeadSha || evidence.reviewedSha !== decision.reviewedSha ||
        (step !== 'owner_decision' && step !== 'ready') || evidence.checksPending) unavailable();
    const stale = action !== 'recheck_piece' && !matchesDecisionEvidence(decision, evidence);
    const openFindings = evidence.verdict.findings.length + evidence.feedback.length + evidence.checks.failing.length;
    const summary = { ...checkSummary(evidence.checks), openFindings, checksWaitStartedAt: null };
    if (stale || action === 'recheck_piece') {
      if (step === 'ready') {
        save(null);
        store.updateRound(runId, pieceId, round.attempt, { state: 'concluded' });
        store.updatePiece(runId, pieceId, { ...summary, state: 'ready' });
        resumeAfterPieceHold(ctx);
      } else {
        save({
          ...decision, id: ctx.newId(), evidenceDigest: evidence.digest, failingChecks: evidence.checks.failing,
          reason: facts.onlyUnrelatedFailures ? 'unrelated_failures'
            : decision.reason === 'unrelated_failures' ? 'evidence_changed' : decision.reason,
        });
        store.updatePiece(runId, pieceId, summary);
      }
      store.addActivity(runId, 'note', 'Refreshed the review and check evidence.', pieceId);
      if (stale) return 'ACTION_UNAVAILABLE';
    } else {
      if (step !== 'owner_decision' || openFindings !== piece.openFindings) unavailable();
      if (action === 'request_fix_review') {
        save({ ...decision, disposition: 'requested', guidance: input.guidance ?? null });
        store.addActivity(runId, 'note', 'Owner requested one fix and independent review.', pieceId);
      } else {
        save({ ...decision, disposition: 'accepted' });
        store.updateRound(runId, pieceId, round.attempt, { state: 'concluded' });
        store.updatePiece(runId, pieceId, { ...summary, state: 'ready' });
        store.addActivity(runId, 'note', 'Owner accepted the disclosed risk for this piece.', pieceId);
      }
      resumeAfterPieceHold(ctx);
    }
    const { id, ownershipEpoch, reviewAttempt, reviewedSha, branchHeadSha, evidenceDigest, reason } = decision;
    store.recordPieceDecision({
      id, runId, pieceId, requestId, version: control.version, ownershipEpoch, reviewAttempt,
      reviewedSha, branchHeadSha, evidenceDigest, reason, decidedAt: ctx.now(),
      action: action === 'request_fix_review' ? 'request_fix' : action === 'accept_piece_risk' ? 'accept' : 'recheck',
    });
    return;
  };
}
