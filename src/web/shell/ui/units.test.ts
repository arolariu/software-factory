import { expect, it } from 'vitest';
import { creditText, formatAiCredits, formatAiCreditsUsdEstimate, formatUsage, hiddenCharactersLabel, USD_PER_AI_CREDIT } from './units.js';

it('labels single and multiple hidden characters in customization files', () => {
  expect(hiddenCharactersLabel(1)).toBe('1 hidden character');
  expect(hiddenCharactersLabel(2)).toBe('2 hidden characters');
});

it('distinguishes small positive credits from zero without rounding lower bounds up', () => {
  expect([0, 0.004, 0.04, null].map((amount) => creditText(amount, 0))).toEqual(['0', '< 0.01', '0.04', '—']);
  expect([0, 0.004, 1.239, null].map((amount) => creditText(amount, 1))).toEqual(['≥ 0', '> 0', '≥ 1.23', '—']);
});

it('shows nano-AIU as AI credits, to two decimals', () => {
  expect(formatAiCredits(812_000_000)).toBe('0.81 AI credits');
  expect(formatAiCredits(1_000_000_000)).toBe('1 AI credit');
  expect(formatAiCredits(999_999_999)).toBe('1 AI credit');
});

it('shows a tiny amount as under 0.01, and a measured zero as 0', () => {
  expect(formatAiCredits(120)).toBe('< 0.01 AI credits');
  expect(formatAiCredits(0)).toBe('0 AI credits');
});

it('formats reported usage in singular or plural for each unit', () => {
  expect(formatUsage(1, 'ai_credits')).toBe('1 AI credit');
  expect(formatUsage(0, 'ai_credits')).toBe('0 AI credits');
  expect(formatUsage(0.004, 'ai_credits')).toBe('< 0.01 AI credits');
  expect(formatUsage(1, 'premium_requests')).toBe('1 premium request');
  expect(formatUsage(0.999, 'premium_requests')).toBe('1 premium request');
  expect(formatUsage(1.25, 'premium_requests')).toBe('1.25 premium requests');
  expect(formatUsage(0, 'premium_requests')).toBe('0 premium requests');
  expect(formatUsage(0.004, 'premium_requests')).toBe('< 0.01 premium requests');
  expect(formatUsage(3, 'tokens')).toBe('Usage unit not recognized');
});

it('converts AI credits to estimated USD with two decimal places', () => {
  expect(USD_PER_AI_CREDIT).toBe(0.01);
  expect(formatAiCreditsUsdEstimate(0)).toBe('$0.00');
  expect(formatAiCreditsUsdEstimate(-0)).toBe('$0.00');
  expect(formatAiCreditsUsdEstimate(1)).toBe('$0.01');
  expect(formatAiCreditsUsdEstimate(46.2)).toBe('$0.46');
  expect(formatAiCreditsUsdEstimate(125)).toBe('$1.25');
});

it('shows a positive estimate below one cent as a lower-bound value', () => {
  expect(formatAiCreditsUsdEstimate(0.5)).toBe('< $0.01');
  expect(formatAiCreditsUsdEstimate(Number.MIN_VALUE)).toBe('< $0.01');
});

it('does not format missing or invalid AI credit values', () => {
  expect(formatAiCreditsUsdEstimate(null)).toBeNull();
  expect(formatAiCreditsUsdEstimate(undefined)).toBeNull();
  expect(formatAiCreditsUsdEstimate(Number.NaN)).toBeNull();
  expect(formatAiCreditsUsdEstimate(Number.POSITIVE_INFINITY)).toBeNull();
  expect(formatAiCreditsUsdEstimate(-1)).toBeNull();
});
