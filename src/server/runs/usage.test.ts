import { expect, it } from 'vitest';
import { pickUsage, totalUsage } from './usage.js';

it('prefers tasks API usage and never adds the SDK sample', () => {
  expect(pickUsage({ aiCredits: 2, premiumRequests: null }, { aiCredits: 5, premiumRequests: 3 }))
    .toEqual({ source: 'tasks_api', usage: { aiCredits: 2, premiumRequests: null } });
  expect(pickUsage({ aiCredits: null, premiumRequests: 0 }, { aiCredits: 5, premiumRequests: 3 }))
    .toEqual({ source: 'tasks_api', usage: { aiCredits: null, premiumRequests: 0 } });
});

it('uses the SDK sample only when the tasks API has no value', () => {
  expect(pickUsage(null, { aiCredits: 1.5, premiumRequests: null }))
    .toEqual({ source: 'sdk', usage: { aiCredits: 1.5, premiumRequests: null } });
  expect(pickUsage({ aiCredits: null, premiumRequests: null }, { aiCredits: null, premiumRequests: 2 }))
    .toEqual({ source: 'sdk', usage: { aiCredits: null, premiumRequests: 2 } });
});

it('reports no usage when neither source measured anything', () => {
  expect(pickUsage(null, null)).toBeNull();
  expect(pickUsage({ aiCredits: null, premiumRequests: null }, { aiCredits: null, premiumRequests: null })).toBeNull();
});

it('sums each unit over the sessions that measured it', () => {
  expect(totalUsage([
    { usage: { aiCredits: 1.5, premiumRequests: null } }, { usage: { aiCredits: 2.25, premiumRequests: 1 } },
    { usage: { aiCredits: null, premiumRequests: 0.5 } },
  ])).toEqual({ aiCredits: 3.75, premiumRequests: 1.5, unmeasuredSessions: 0 });
});

it('counts unmeasured sessions instead of zero', () => {
  expect(totalUsage([{ usage: null }, { usage: { aiCredits: null, premiumRequests: null } }]))
    .toEqual({ aiCredits: null, premiumRequests: null, unmeasuredSessions: 2 });
  expect(totalUsage([{ usage: null }, { usage: { aiCredits: 0, premiumRequests: null } }]))
    .toEqual({ aiCredits: 0, premiumRequests: null, unmeasuredSessions: 1 });
});
