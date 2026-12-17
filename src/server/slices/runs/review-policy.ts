import { runLimits, type ChecksState, type Verdict } from './types.js';

/** Maximum wait (`30` minutes) for pending CI checks before concluding a review round. */
export const checksWaitMs = 1_800_000;

/** Determines whether a reviewed piece should `follow_up`, `wait_for_checks`, or become `ready`. */
export function nextReviewStep(input: {
  verdict: Verdict['verdict']; checks: ChecksState; roundsUsed: number; checksWaitStartedAt: number | null; now: number;
}): 'ready' | 'wait_for_checks' | 'follow_up' | 'ready_with_findings' {
  const { verdict, checks, roundsUsed, checksWaitStartedAt, now } = input;
  if (verdict === 'changes_requested' || checks === 'failed') {
    return roundsUsed < runLimits.maxReviewRounds ? 'follow_up' : 'ready_with_findings';
  }
  if (checks === 'awaiting_approval') return 'wait_for_checks';
  if (checks === 'pending' && (checksWaitStartedAt === null || now - checksWaitStartedAt < checksWaitMs)) return 'wait_for_checks';
  return 'ready';
}
