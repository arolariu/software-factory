import { sha256Hex } from '../../core/security/digest.js';
import type { PhaseContext } from './phase.js';
import type { CopilotReviewFeedback, CopilotReviewObservation, RoundRecord, ScopeHold } from './types.js';

export type CompletedReview = Extract<CopilotReviewObservation, { status: 'completed' }>;
export type NativeReviewResult = Extract<CopilotReviewObservation, { status: 'completed' | 'incomplete' }>;

// A new review document can advance the PR without changing the code covered by native feedback.
export const nativeContinuation = (nativeHead: string, publication: string) => `unchanged:${nativeHead}:${publication}`;

type ReviewLink = Pick<RoundRecord, 'pieceId' | 'attempt' | 'headSha' | 'followUpRef' | 'apiReviewHeadSha' |
  'apiReviewProviderRef' | 'apiReviewFindingCount' | 'apiReviewReason'> & {
  state: string; apiReviewStatus: string | null;
};

export function carriesNativeReview(round: ReviewLink, publication: string): boolean {
  return round.apiReviewStatus === 'completed' && round.apiReviewHeadSha !== null &&
    round.followUpRef === nativeContinuation(round.apiReviewHeadSha, publication);
}

export function copiesNativeReview(source: ReviewLink, round: ReviewLink, publication: string): boolean {
  return carriesNativeReview(round, publication) && source.apiReviewStatus === 'completed' &&
    source.apiReviewHeadSha === round.apiReviewHeadSha && source.apiReviewProviderRef === round.apiReviewProviderRef &&
    source.apiReviewFindingCount === round.apiReviewFindingCount && source.apiReviewReason === round.apiReviewReason;
}

export const retryableReview = (round: ReviewLink) => round.state === 'failed' || round.state === 'discarded';

const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const nativeBaseline = (source: ReviewLink, head: string) => sha.test(head) &&
  (source.followUpRef?.startsWith('unchanged:') ? carriesNativeReview(source, head) : source.apiReviewHeadSha === head);

/** Validate from the source forward. Only retries that actually move the head are indispensable to a compact snapshot. */
export function nativeReviewProof<R extends ReviewLink>(
  rounds: readonly R[], source: R, pullHead: string | undefined, hold?: ScopeHold | null,
): R[] | null {
  const successors = rounds.filter((r) => r.attempt > source.attempt);
  if (source.apiReviewStatus !== 'completed') {
    return source.apiReviewStatus === 'pending' || hasNativeMarker(source) || source.followUpRef?.startsWith('unchanged:') ||
      successors.some((r) => r.followUpRef?.startsWith('unchanged:')) ? null : [source];
  }
  const head = source.apiReviewHeadSha;
  if (!head || !sha.test(head) || !pullHead || !source.apiReviewProviderRef || source.apiReviewProviderRef === 'pending' ||
      source.apiReviewFindingCount === null ||
      (source.apiReviewFindingCount && !/^FEEDBACK_[a-f0-9]{64}$/.test(source.apiReviewReason ?? ''))) {
    return null;
  }
  const first = successors[0];
  if (!nativeBaseline(source, first?.headSha ?? pullHead)) {
    // Older active or held reviews can still await comparison of their first start, never a later retry.
    const held = first?.state === 'discarded' && hold?.pass === 'review_piece' && hold.pieceId === first.pieceId &&
      hold.attempt === first.attempt && hold.startSha === first.headSha;
    return successors.length === 1 && (first?.state === 'reviewing' || held) && sha.test(first.headSha) && !first.followUpRef &&
      first.attempt === source.attempt + 1 && nativeBaseline(source, pullHead) ? [source] : null;
  }
  const proof = [source];
  for (const [index, round] of successors.entries()) {
    const next = successors[index + 1];
    if (round.state === 'reviewing') {
      if (next || round.headSha !== pullHead) return null;
      break;
    }
    // A later piece can move the PR after this review concludes.
    const destination = round.state === 'concluded' ? round.followUpRef?.split(':').at(-1) : next?.headSha ?? pullHead;
    if (!destination || !sha.test(destination)) return null;
    if (retryableReview(round)) {
      if (!round.followUpRef?.startsWith('unchanged:')) {
        if (round.headSha !== destination) return null;
        continue;
      }
      if (round.followUpRef !== nativeContinuation(head, destination)) return null;
    } else {
      // A corrected owner fix can leave its original followed-up review between two attempts.
      if ((next && round.state !== 'followed_up') || !copiesNativeReview(source, round, destination)) return null;
    }
    if (round.headSha !== destination) proof.push(round);
  }
  return proof;
}

export function validNativeContinuations(
  rounds: readonly ReviewLink[], source: ReviewLink, pullHead: string | undefined, hold?: ScopeHold | null,
): boolean {
  return nativeReviewProof(rounds, source, pullHead, hold) !== null;
}

/** Call only after validating a review-only successor of the exact unchanged fix result. */
export function reassessedNativeReview(ctx: Pick<PhaseContext, 'store' | 'run'>, round: RoundRecord, publication: string) {
  const { store, run } = ctx;
  const prior = store.reviewControl(run.id, round.pieceId)?.lastUnchangedFixAttempt;
  if (!prior || prior >= round.attempt) return {};
  const rounds = store.rounds(run.id, round.pieceId);
  const review = rounds.find(({ attempt }) => attempt === prior);
  if (!review || !validNativeContinuations(rounds, review, run.pull?.headSha)) return null;
  if (review.apiReviewStatus !== 'completed' || !review.apiReviewHeadSha) return {};
  if (round.state === 'reviewing' && run.pull?.headSha !== round.headSha) return null;
  return {
    followUpRef: nativeContinuation(review.apiReviewHeadSha, publication),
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

export const incompleteNativeMarker = (round: Pick<RoundRecord, 'apiReviewReason'>) =>
  round.apiReviewReason === 'REVIEW_FEEDBACK_TOO_LARGE' || round.apiReviewReason === 'NATIVE_REVIEW_INCOMPLETE';

export function hasNativeMarker(round: Pick<RoundRecord,
  'apiReviewFindingCount' | 'apiReviewReason' | 'apiReviewHeadSha' | 'apiReviewProviderRef'> & { apiReviewStatus: string | null }): boolean {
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
