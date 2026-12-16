import { expect, it } from 'vitest';
import { railCreditsDisplay, railCreditsResetTooltip, type CopilotCredits } from './rail-credits.js';

const finite = (used: number, limit: number | null): CopilotCredits => ({
  unit: 'ai_credits', used, limit, unlimited: false, resetsAt: null,
});

it('calculates and clamps finite credit percentages without changing true values', () => {
  expect(railCreditsDisplay(finite(25, 100))).toEqual({
    kind: 'progress', text: '25 / 100 AI credits', percentage: 25, used: 25, limit: 100,
  });
  expect(railCreditsDisplay(finite(125, 100))).toMatchObject({ kind: 'progress', text: '125 / 100 AI credits', percentage: 100 });
  expect(railCreditsDisplay(finite(0.004, 1))).toMatchObject({ kind: 'progress', text: '0.004 / 1 AI credits' });
});

it('represents loading, unavailable, unlimited, missing-limit, and zero-limit states as text', () => {
  expect(railCreditsDisplay(null, true)).toEqual({ kind: 'loading', text: 'Loading credits…' });
  expect(railCreditsDisplay(null)).toEqual({ kind: 'unavailable', text: 'Credits unavailable' });
  expect(railCreditsDisplay({ unit: 'ai_credits', used: 12, limit: null, unlimited: true, resetsAt: null }))
    .toEqual({ kind: 'text', text: '12 AI credits used · Unlimited' });
  expect(railCreditsDisplay(finite(12, null))).toEqual({ kind: 'text', text: '12 AI credits used · Limit unavailable' });
  expect(railCreditsDisplay(finite(12, 0))).toEqual({ kind: 'text', text: '12 / 0 AI credits' });
});

it('treats non-finite values as unavailable instead of producing invalid progress', () => {
  expect(railCreditsDisplay(finite(Number.NaN, 100))).toEqual({ kind: 'unavailable', text: 'Credits unavailable' });
  expect(railCreditsDisplay(finite(12, Number.POSITIVE_INFINITY))).toEqual({ kind: 'unavailable', text: 'Credits unavailable' });
});

it('formats a valid reset timestamp as UTC tooltip text and omits missing or invalid dates', () => {
  expect(railCreditsResetTooltip('2027-01-01T00:00:00.000Z')).toBe('Resets Jan 1, 2027, 00:00 UTC');
  expect(railCreditsResetTooltip(null)).toBeNull();
  expect(railCreditsResetTooltip('not-a-date')).toBeNull();
});
