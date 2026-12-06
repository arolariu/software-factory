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
    { id: 'r7', sessionId: 'task-2', observedAt: null, usage: null },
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

it('preserves unambiguous historical usage but does not attribute reused cumulative samples to a stage', () => {
  const first = { id: 'first', sessionId: 'task', usageSource: 'tasks_api',
    usage: { aiCredits: 2, premiumRequests: 1 } } as SessionRecord;
  const second = { ...first, id: 'second', usage: { aiCredits: 4, premiumRequests: 2 } };
  expect(durableUsage([first], [])[0]).toMatchObject({ usage: first.usage, aggregateUsage: first.usage, source: 'tasks_api' });
  expect(durableUsage([first, second], []).map(({ usage }) => usage)).toEqual([null, null]);
  expect(totalUsage(durableUsage([first, second], []))).toEqual({ aiCredits: 4, premiumRequests: 2, unmeasuredSessions: 2 });
});

it('retains cumulative coverage in aggregates without assigning the unknown part to a stage', () => {
  const first = { id: 'first', sessionId: 'task', usage: null } as SessionRecord;
  const second = { ...first, id: 'second' };
  const checkpoint = (patch: Partial<RunCostCheckpoint>): RunCostCheckpoint => ({
    runId: 'run', runSessionId: 'first', stage: 'planning', source: 'tasks_api', sourceId: 'task',
    usage: { aiCredits: 2, premiumRequests: 1 }, sourceCoverage: { aiCredits: 2, premiumRequests: 1 },
    observationMarker: 1, createdAt: 1, updatedAt: 1, ...patch,
  });
  const next = checkpoint({ runSessionId: 'second', stage: 'review',
    usage: { aiCredits: null, premiumRequests: null }, sourceCoverage: { aiCredits: 4, premiumRequests: 3 },
    observationMarker: 2 });
  const projected = durableUsage([first, second], [checkpoint({}), next]);
  expect(projected.map(({ usage }) => usage)).toEqual([
    { aiCredits: 2, premiumRequests: 1 }, { aiCredits: null, premiumRequests: null },
  ]);
  expect(totalUsage(projected)).toEqual({ aiCredits: 4, premiumRequests: 3, unmeasuredSessions: 1 });
  expect(totalUsage(durableUsage([first, second], [next]))).toEqual({
    aiCredits: 4, premiumRequests: 3, unmeasuredSessions: 2,
  });
});

it('does not hide a new unmeasured task behind a previous task checkpoint', () => {
  const session = { id: 'pass', sessionId: 'new', usage: null } as SessionRecord;
  const checkpoint: RunCostCheckpoint = {
    runId: 'run', runSessionId: 'pass', stage: 'implementation', source: 'tasks_api', sourceId: 'old',
    usage: { aiCredits: 2, premiumRequests: null }, sourceCoverage: { aiCredits: 2, premiumRequests: null },
    observationMarker: 1, createdAt: 1, updatedAt: 1,
  };
  const rows = durableUsage([session], [checkpoint]);
  expect(rows.map(({ usage }) => usage)).toEqual([{ aiCredits: 2, premiumRequests: null }, null]);
  expect(totalUsage(rows)).toEqual({ aiCredits: 2, premiumRequests: null, unmeasuredSessions: 1 });
  const unknown = { ...checkpoint, usage: { aiCredits: null, premiumRequests: null }, sourceCoverage: null };
  expect(totalUsage(durableUsage([session], [unknown])).unmeasuredSessions).toBe(1);
});

it('retains a later persisted cumulative Tasks API sample without assigning its remainder to a stage', () => {
  const first = { id: 'first', sessionId: 'task', createdAt: 100, observedAt: 120, updatedAt: 120,
    usageSource: 'tasks_api', usage: { aiCredits: 2, premiumRequests: 1 } } as SessionRecord;
  const second = { ...first, id: 'second', createdAt: 200, observedAt: 220, updatedAt: 220,
    usage: { aiCredits: 4, premiumRequests: 3 } };
  const checkpoint: RunCostCheckpoint = {
    runId: 'run', runSessionId: 'first', stage: 'planning', source: 'tasks_api', sourceId: 'task',
    usage: first.usage!, sourceCoverage: first.usage, observationMarker: 120, createdAt: 120, updatedAt: 120,
  };
  const project = (row: SessionRecord, entry = checkpoint) => durableUsage([first, row], [entry]);
  const rows = project(second);
  expect(rows.map(({ usage }) => usage)).toEqual([first.usage, null]);
  expect(totalUsage(rows)).toEqual({ aiCredits: 4, premiumRequests: 3, unmeasuredSessions: 1 });
  expect(totalUsage(project({ ...second, observedAt: 110 }))).toEqual({
    aiCredits: 2, premiumRequests: 1, unmeasuredSessions: 1,
  });
  expect(totalUsage(project({ ...second, usageSource: 'sdk' }))).toEqual({
    aiCredits: 2, premiumRequests: 1, unmeasuredSessions: 1,
  });
  expect(totalUsage(project(second, { ...checkpoint, sourceCoverage: null }))).toEqual({
    aiCredits: 4, premiumRequests: 3, unmeasuredSessions: 1,
  });
  expect(totalUsage(project(second, { ...checkpoint, observationMarker: 230, sourceCoverage: null }))).toEqual({
    aiCredits: 2, premiumRequests: 1, unmeasuredSessions: 1,
  });
  expect(totalUsage(project(second, { ...checkpoint, observationMarker: 230, sourceCoverage: { aiCredits: 5, premiumRequests: 4 } })))
    .toEqual({ aiCredits: 5, premiumRequests: 4, unmeasuredSessions: 1 });
});

it('handles zero-coverage checkpoints, historical tie-breaking, and cross-session checkpoint guards', () => {
  // Unique session with an unrelated checkpoint still preserves its historical usage; a checkpoint on its sourceId blocks uniqueness.
  const lone = {
    id: 'lone', sessionId: 'task-lone', createdAt: 10, observedAt: 20, updatedAt: 20,
    usageSource: 'tasks_api', usage: { aiCredits: 3, premiumRequests: null },
  } as SessionRecord;
  const unrelated: RunCostCheckpoint = {
    runId: 'run', runSessionId: 'other', stage: 'planning', source: 'tasks_api', sourceId: 'task-other',
    usage: { aiCredits: 1, premiumRequests: null }, sourceCoverage: { aiCredits: 1, premiumRequests: null },
    observationMarker: 15, createdAt: 15, updatedAt: 15,
  };
  expect(durableUsage([lone], [unrelated])[0]).toMatchObject({ usage: { aiCredits: 3, premiumRequests: null }, source: 'tasks_api' });
  expect(durableUsage([lone], [{ ...unrelated, sourceId: 'task-lone' }])[0]).toMatchObject({ usage: null, source: null });

  // Multiple historical passes without checkpoints: pick the higher observedAt (first > second), and skip when none are measured.
  const newer = {
    id: 'newer', sessionId: 'shared', createdAt: 100, observedAt: 300, updatedAt: 300,
    usageSource: 'tasks_api', usage: { aiCredits: 6, premiumRequests: 2 },
  } as SessionRecord;
  const older = {
    id: 'older', sessionId: 'shared', createdAt: 150, observedAt: 200, updatedAt: 200,
    usageSource: 'tasks_api', usage: { aiCredits: 2, premiumRequests: 1 },
  } as SessionRecord;
  expect(totalUsage(durableUsage([newer, older], []))).toEqual({ aiCredits: 6, premiumRequests: 2, unmeasuredSessions: 2 });
  const unmeasuredA = { id: 'ua', sessionId: 'empty', createdAt: 10, observedAt: null, updatedAt: 10, usageSource: null, usage: null } as SessionRecord;
  const unmeasuredB = { ...unmeasuredA, id: 'ub' };
  expect(totalUsage(durableUsage([unmeasuredA, unmeasuredB], []))).toEqual({ aiCredits: null, premiumRequests: null, unmeasuredSessions: 2 });

  // Coverage reduction keeps the higher observationMarker (a.marker >= b.marker) and preserves zero coverage when all stage usages are null.
  const s1 = { id: 's1', sessionId: 'z', createdAt: 10, observedAt: 20, updatedAt: 20, usageSource: null, usage: null } as SessionRecord;
  const s2 = { ...s1, id: 's2', createdAt: 30 };
  const cpHigh: RunCostCheckpoint = {
    runId: 'run', runSessionId: 's1', stage: 'planning', source: 'tasks_api', sourceId: 'z',
    usage: { aiCredits: null, premiumRequests: null }, sourceCoverage: { aiCredits: 0, premiumRequests: null },
    observationMarker: 200, createdAt: 10, updatedAt: 10,
  };
  const cpLow: RunCostCheckpoint = {
    ...cpHigh, runSessionId: 's2', stage: 'implementation',
    sourceCoverage: { aiCredits: 5, premiumRequests: null }, observationMarker: 100,
  };
  expect(totalUsage(durableUsage([s1, s2], [cpHigh, cpLow]))).toEqual({ aiCredits: 0, premiumRequests: null, unmeasuredSessions: 2 });
});
