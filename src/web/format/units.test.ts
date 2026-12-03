import { expect, it } from 'vitest';
import { formatAiCredits, formatUsage } from './units.js';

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
