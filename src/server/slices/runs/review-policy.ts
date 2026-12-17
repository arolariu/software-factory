import { CHECKS_WAIT_MS } from './constants.js';
import type { Checks } from './pull-checks.js';
import { runLimits, type ChecksState, type Verdict } from './types.js';

const maxCheckNameChars = 300;
const maxCheckUrlChars = 2_000;

/** Clip display names by code point, but omit rather than truncate an oversized URL. */
export function normalizeFailingChecks(checks: Checks['failing']): Checks['failing'] {
  return checks.map(({ name, url }) => {
    const trimmedName = name.trim() || 'Unnamed check';
    const chars = Array.from(trimmedName);
    const trimmedUrl = url?.trim() ?? '';
    return {
      name: chars.length <= maxCheckNameChars ? trimmedName : `${chars.slice(0, maxCheckNameChars - 1).join('')}…`,
      url: trimmedUrl.length > 0 && Array.from(trimmedUrl).length <= maxCheckUrlChars ? trimmedUrl : null,
    };
  });
}

/** Determines whether a reviewed piece should `follow_up`, `wait_for_checks`, or become `ready`. */
export function nextReviewStep(input: {
  verdict: Verdict['verdict']; checks: ChecksState; roundsUsed: number; checksWaitStartedAt: number | null; now: number;
}): 'ready' | 'wait_for_checks' | 'follow_up' | 'ready_with_findings' {
  const { verdict, checks, roundsUsed, checksWaitStartedAt, now } = input;
  if (verdict === 'changes_requested' || checks === 'failed') {
    return roundsUsed < runLimits.maxReviewRounds ? 'follow_up' : 'ready_with_findings';
  }
  if (checks === 'awaiting_approval') return 'wait_for_checks';
  if (checks === 'pending' && (checksWaitStartedAt === null || now - checksWaitStartedAt < CHECKS_WAIT_MS)) return 'wait_for_checks';
  return 'ready';
}
