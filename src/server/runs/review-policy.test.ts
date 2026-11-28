import { expect, it } from 'vitest';
import { nextReviewStep } from './review-policy.js';

const thirtyMinutes = 30 * 60_000;
const step = (input: Partial<Parameters<typeof nextReviewStep>[0]>) =>
  nextReviewStep({ verdict: 'approve', checks: 'passed', roundsUsed: 0, checksWaitStartedAt: null, now: 0, ...input });

it.each(['passed', 'none'] as const)('marks an approved piece ready when checks are %s', (checks) => {
  expect(step({ checks })).toBe('ready');
});

it('waits for checks for at most 30 minutes after approval', () => {
  const started = 5_000;
  expect(step({ checks: 'pending', checksWaitStartedAt: null, now: started + thirtyMinutes })).toBe('wait_for_checks');
  expect(step({ checks: 'pending', checksWaitStartedAt: started, now: started + thirtyMinutes - 1 })).toBe('wait_for_checks');
  expect(step({ checks: 'pending', checksWaitStartedAt: started, now: started + thirtyMinutes })).toBe('ready');
});

it('keeps waiting while checks await approval on GitHub', () => {
  expect(step({ checks: 'awaiting_approval', checksWaitStartedAt: 0, now: 10 * thirtyMinutes })).toBe('wait_for_checks');
});

it.each([
  { verdict: 'changes_requested', checks: 'passed' }, { verdict: 'changes_requested', checks: 'pending' },
  { verdict: 'approve', checks: 'failed' },
] as const)('follows up while review rounds remain ($verdict, checks $checks)', (input) => {
  expect(step({ ...input, roundsUsed: 0 })).toBe('follow_up');
  expect(step({ ...input, roundsUsed: 1 })).toBe('follow_up');
});

it('is ready with findings once both review rounds are used', () => {
  expect(step({ verdict: 'changes_requested', roundsUsed: 2 })).toBe('ready_with_findings');
  expect(step({ verdict: 'approve', checks: 'failed', roundsUsed: 2 })).toBe('ready_with_findings');
});
