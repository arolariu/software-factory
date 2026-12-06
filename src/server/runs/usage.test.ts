import { expect, it } from 'vitest';
import { countedSessions, durableUsage, pickUsage, totalUsage } from './usage.js';
import type { RunCostCheckpoint, SessionRecord } from './types.js';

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

it('counts each Copilot task once by the row observed last, and skips rows without a task', () => {
  const rows = [
    { id: 'r1', sessionId: 'task-1', observedAt: 1_000, usage: { aiCredits: 1.5, premiumRequests: null } },
    { id: 'r2', sessionId: 'task-1', observedAt: 2_000, usage: { aiCredits: 2.5, premiumRequests: null } },
    { id: 'r3', sessionId: 'task-1', observedAt: 1_500, usage: { aiCredits: 1.0, premiumRequests: null } },
    { id: 'r4', sessionId: null, observedAt: null, usage: null },
    { id: 'r5', sessionId: 'task-2', observedAt: null, usage: null },
    { id: 'r6', sessionId: 'task-2', observedAt: 500, usage: { aiCredits: 0.5, premiumRequests: 1 } },
  ];
  expect(countedSessions(rows).map(({ id }) => id)).toEqual(['r2', 'r6']);
  expect(totalUsage(countedSessions(rows))).toEqual({ aiCredits: 3, premiumRequests: 1, unmeasuredSessions: 0 });
});

it('projects distinct sources per pass with Tasks API precedence and unknown values', () => {
  const session = { id: 'pass', sessionId: 'task' } as SessionRecord;
  const checkpoint = (patch: Partial<RunCostCheckpoint>): RunCostCheckpoint => ({
    runId: 'run', runSessionId: 'pass', stage: 'planning', source: 'tasks_api', sourceId: 'task',
    usage: { aiCredits: 2, premiumRequests: null }, sourceCoverage: { aiCredits: 2, premiumRequests: null },
    observationMarker: 1, createdAt: 1, updatedAt: 1, ...patch,
  });
  const sdk = checkpoint({ source: 'sdk', usage: { aiCredits: 5, premiumRequests: 1 } });
  const tasks = checkpoint({});
  const second = checkpoint({ sourceId: 'other', usage: { aiCredits: null, premiumRequests: 2 } });
  expect(durableUsage([session], [sdk, tasks, second]).map(({ usage }) => usage)).toEqual([
    { aiCredits: 2, premiumRequests: null }, { aiCredits: null, premiumRequests: 2 },
  ]);
  const unknown = checkpoint({ usage: { aiCredits: null, premiumRequests: null }, sourceCoverage: null });
  expect(durableUsage([session], [sdk, unknown])[0]?.usage).toEqual(sdk.usage);
  expect(durableUsage([session], [unknown, sdk])[0]?.usage).toEqual(sdk.usage);
  expect(durableUsage([session], [unknown])[0]?.usage).toEqual(unknown.usage);
});
