import { expect, it } from 'vitest';
import { nextReviewStep } from './review-policy.js';

const thirtyMinutes = 30 * 60_000;
const step = (input: Partial<Parameters<typeof nextReviewStep>[0]>) =>
  nextReviewStep({
    verdict: 'approve', nativeFindingCount: 0, checks: 'passed', roundsUsed: 0, checksWaitStartedAt: null,
    ownerControlled: false, unchangedFix: false, onlyUnrelatedFailures: false, now: 0, ...input,
  });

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

it.each([
  { source: 'native only', nativeFindingCount: 2 },
  { source: 'structured only', verdict: 'changes_requested' },
  { source: 'checks only', checks: 'failed' },
  { source: 'mixed', verdict: 'changes_requested', nativeFindingCount: 1, checks: 'failed' },
] as const)('two fixes across all sources: $source', ({ source: _, ...facts }) => {
  const steps = [0, 1, 2].map((roundsUsed) => step({ ...facts, roundsUsed }));
  expect(steps).toEqual(['follow_up', 'follow_up', 'owner_decision']);
});

it('asks immediately about proven unrelated failures and never replenishes an owner-controlled budget', () => {
  expect(step({ checks: 'failed', onlyUnrelatedFailures: true })).toBe('owner_decision');
  for (const closed of [{ ownerControlled: true }, { unchangedFix: true }]) {
    expect(step({ ...closed, verdict: 'changes_requested' })).toBe('owner_decision');
    expect(step({ ...closed, checks: 'failed' })).toBe('owner_decision');
    expect(step({ ...closed, nativeFindingCount: 1 })).toBe('owner_decision');
    expect(step({ ...closed, roundsUsed: 2 })).toBe('ready');
  }
});

it('never offers acceptance while checks are held or still running, even after the clean-review deadline', () => {
  const blocked = { nativeFindingCount: 1, checksWaitStartedAt: 0, now: 2 * thirtyMinutes };
  expect(step({ ...blocked, checks: 'awaiting_approval' })).toBe('wait_for_checks');
  expect(step({ ...blocked, checks: 'awaiting_approval', roundsUsed: 2 })).toBe('wait_for_checks');
  expect(step({ ...blocked, checks: 'pending', ownerControlled: true })).toBe('wait_for_checks');
  expect(step({ ...blocked, checks: 'pending', roundsUsed: 2 })).toBe('wait_for_checks');
  expect(step({ checks: 'failed', checksPending: true, roundsUsed: 2 })).toBe('wait_for_checks');
});
