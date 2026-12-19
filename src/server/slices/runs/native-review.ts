import { sha256Hex } from '../../core/security/digest.js';
import type { PhaseContext } from './phase.js';
import type { CopilotReviewFeedback, CopilotReviewObservation, RoundRecord } from './types.js';

export type CompletedReview = Extract<CopilotReviewObservation, { status: 'completed' }>;
export type NativeReviewResult = Extract<CopilotReviewObservation, { status: 'completed' | 'incomplete' }>;

// A new review document can advance the PR without changing the code covered by native feedback.
const continuation = (nativeHead: string, publication: string) => `unchanged:${nativeHead}:${publication}`;

export function carriesNativeReview(round: RoundRecord, publication: string): boolean {
  return round.apiReviewStatus === 'completed' && round.apiReviewHeadSha !== null &&
    round.followUpRef === continuation(round.apiReviewHeadSha, publication);
}

/** Call only after validating a review-only successor of the exact unchanged fix result. */
export function reassessedNativeReview(ctx: PhaseContext, round: RoundRecord, publication: string) {
  const { store, run } = ctx;
  const prior = store.reviewControl(run.id, round.pieceId)?.lastUnchangedFixAttempt;
  if (!prior || prior >= round.attempt || run.pull?.headSha !== round.headSha) return {};
  const rounds = store.rounds(run.id, round.pieceId);
  const review = rounds.find(({ attempt }) => attempt === prior);
  if (review?.apiReviewStatus !== 'completed' || !review.apiReviewHeadSha) return {};
  if (review.apiReviewHeadSha !== round.headSha && !carriesNativeReview(review, round.headSha)) {
    // A failed verdict can still have a verified document-only publication. Keep the original feedback binding.
    const link = continuation(review.apiReviewHeadSha, round.headSha);
    if (!rounds.some(({ attempt, state, followUpRef }) =>
      attempt > prior && attempt < round.attempt && state === 'failed' && followUpRef === link)) return {};
  }
  return {
    followUpRef: continuation(review.apiReviewHeadSha, publication),
    apiReviewStatus: review.apiReviewStatus, apiReviewHeadSha: review.apiReviewHeadSha,
    apiReviewProviderRef: review.apiReviewProviderRef, apiReviewFindingCount: review.apiReviewFindingCount,
    apiReviewReason: review.apiReviewReason, apiReviewRequestedAt: review.apiReviewRequestedAt,
    apiReviewCompletedAt: review.apiReviewCompletedAt,
  };
}

export const feedbackRows = (items: readonly CopilotReviewFeedback[]) =>
  items.map(({ source, path, line, body }) => JSON.stringify([source, path, line, body])).sort();

/** Fits the round's 80-character reason code; a count alone cannot detect edits before deferred dispatch. */
export function nativeFeedbackBinding(pullNumber: number, review: CompletedReview): string {
  return `FEEDBACK_${sha256Hex(JSON.stringify([pullNumber, review.headSha, review.providerRef, feedbackRows(review.feedback)]))}`;
}

// The provider's inline findings are a subset of the feedback, not an additional set of blockers.
export function missingNativeFeedback(review: CompletedReview): boolean {
  const inline = review.feedback.filter((item) => item.source === 'inline_comment');
  return review.findings.some(({ path, summary }) => {
    const match = inline.findIndex((item) => item.path === path && item.body === summary);
    if (match < 0) return true;
    inline.splice(match, 1);
    return false;
  });
}

export const incompleteNativeMarker = (round: RoundRecord) =>
  round.apiReviewReason === 'REVIEW_FEEDBACK_TOO_LARGE' || round.apiReviewReason === 'NATIVE_REVIEW_INCOMPLETE';

export function hasNativeMarker(round: RoundRecord): boolean {
  return (round.apiReviewFindingCount ?? 0) > 0 || incompleteNativeMarker(round) ||
    round.apiReviewReason?.startsWith('FEEDBACK_') === true ||
    (round.apiReviewStatus === null && (round.apiReviewHeadSha !== null || round.apiReviewProviderRef !== null));
}

export function matchesNativeReview(pullNumber: number, round: RoundRecord, observed: CompletedReview): boolean {
  return round.apiReviewHeadSha === observed.headSha && round.apiReviewProviderRef === observed.providerRef &&
    round.apiReviewFindingCount === observed.feedback.length &&
    (!round.apiReviewReason?.startsWith('FEEDBACK_') || round.apiReviewReason === nativeFeedbackBinding(pullNumber, observed));
}

/** Bind a response from reconciliation or a normal tick. False means the prior identity cannot be replaced. */
export function recordNativeReview(
  ctx: PhaseContext, pieceId: string, pullNumber: number, observed: NativeReviewResult,
): boolean {
  const { run, store } = ctx;
  const round = store.rounds(run.id, pieceId).at(-1);
  if (run.pull?.number !== pullNumber || round?.state !== 'posted' || round.apiReviewHeadSha !== observed.headSha ||
      (round.apiReviewStatus !== 'pending' && round.apiReviewStatus !== 'completed')) return false;
  const ref = round.apiReviewProviderRef;
  if (ref && ref !== 'pending' && ref !== observed.providerRef) return false;
  const { runId, attempt } = round;
  if (observed.status === 'incomplete' || missingNativeFeedback(observed)) {
    if (round.apiReviewFindingCount !== null || round.apiReviewReason?.startsWith('FEEDBACK_')) return false;
    store.updateRound(runId, pieceId, attempt, {
      apiReviewStatus: 'completed', apiReviewProviderRef: observed.providerRef,
      apiReviewCompletedAt: round.apiReviewCompletedAt ?? ctx.now(),
      apiReviewReason: observed.status === 'incomplete' ? observed.reason : 'NATIVE_REVIEW_INCOMPLETE',
    });
    return true;
  }

  const count = observed.feedback.length;
  if (round.apiReviewStatus === 'completed' && round.apiReviewFindingCount !== null) {
    if (!matchesNativeReview(pullNumber, round, observed)) return false;
    // Bind a recovered legacy review before a deferred dispatch can lose this observation.
    if (count && !round.apiReviewReason?.startsWith('FEEDBACK_')) {
      store.updateRound(runId, pieceId, attempt, { apiReviewReason: nativeFeedbackBinding(pullNumber, observed) });
    }
    return true;
  }
  const binding = count ? nativeFeedbackBinding(pullNumber, observed) : null;
  if (round.apiReviewReason?.startsWith('FEEDBACK_') && round.apiReviewReason !== binding) return false;
  if (incompleteNativeMarker(round) && !count) return false;
  store.atomic(() => {
    store.updateRound(runId, pieceId, attempt, {
      apiReviewStatus: 'completed', apiReviewProviderRef: observed.providerRef,
      apiReviewCompletedAt: ctx.now(), apiReviewFindingCount: count, apiReviewReason: binding,
    });
    store.addActivity(runId, 'note', count === 0
      ? 'Copilot API review: nothing to address'
      : `Copilot API review: completed, ${count} finding${count === 1 ? '' : 's'}`, pieceId);
    if (count === 0) store.addActivity(runId, 'note', 'Copilot remediation: skipped', pieceId);
  });
  return true;
}
