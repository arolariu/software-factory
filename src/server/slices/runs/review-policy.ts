import type { CurrentReviewEvidence } from './review-evidence.js';
import type { PhaseContext } from './phase.js';
import { runLimits, type ChecksState, type PieceRecord, type ReviewControl, type Verdict } from './types.js';

/** Maximum wait (`30` minutes) for pending CI checks before concluding a review round. */
export const checksWaitMs = 1_800_000;

/** Commands and adapters must select the same prerequisite, even on an out-of-order legacy plan. */
export function pieceOrder(pieces: readonly PieceRecord[]): PieceRecord[] {
  const remaining = [...pieces].sort((a, b) => a.ordinal - b.ordinal);
  const ordered: PieceRecord[] = [];
  while (remaining.length > 0) {
    const placed = new Set(ordered.map(({ pieceId }) => pieceId));
    const next = remaining.findIndex(({ dependsOn }) => dependsOn.every((id) => placed.has(id)));
    ordered.push(...remaining.splice(Math.max(next, 0), 1));
  }
  return ordered;
}

export const currentPiece = ({ run, store }: Pick<PhaseContext, 'run' | 'store'>) =>
  pieceOrder(store.pieces(run.id)).find(({ state }) => state !== 'ready' && state !== 'skipped');

export interface ReviewFacts {
  verdict: Verdict['verdict'];
  nativeFindingCount: number;
  checks: ChecksState;
  /** The failed state takes precedence over other checks that are still running. */
  checksPending?: boolean;
  roundsUsed: number;
  ownerControlled: boolean;
  unchangedFix: boolean;
  onlyUnrelatedFailures: boolean;
  checksWaitStartedAt: number | null;
  now: number;
}

export function nextReviewStep(input: ReviewFacts): 'ready' | 'wait_for_checks' | 'follow_up' | 'owner_decision' {
  const { verdict, checks, roundsUsed, checksWaitStartedAt, now } = input;
  if (checks === 'awaiting_approval') return 'wait_for_checks';
  if (verdict === 'changes_requested' || input.nativeFindingCount > 0 || checks === 'failed') {
    if (!input.ownerControlled && !input.unchangedFix && !input.onlyUnrelatedFailures &&
        roundsUsed < runLimits.maxReviewRounds) return 'follow_up';
    // The clean-review deadline never grants permission to accept a still-changing set of blockers.
    return checks === 'pending' || input.checksPending ? 'wait_for_checks' : 'owner_decision';
  }
  if (checks === 'pending' && (checksWaitStartedAt === null || now - checksWaitStartedAt < checksWaitMs)) return 'wait_for_checks';
  return 'ready';
}

export function reviewFacts(
  piece: PieceRecord, control: ReviewControl | null, evidence: CurrentReviewEvidence, now: number,
): ReviewFacts {
  return {
    verdict: evidence.verdict.verdict, nativeFindingCount: evidence.feedback.length,
    checks: evidence.checks.state, checksPending: evidence.checksPending ?? false,
    roundsUsed: piece.roundsUsed, ownerControlled: control?.automaticClosed ?? false,
    unchangedFix: control?.lastUnchangedFixAttempt != null, onlyUnrelatedFailures: evidence.onlyUnrelatedFailures,
    checksWaitStartedAt: piece.checksWaitStartedAt, now,
  };
}
