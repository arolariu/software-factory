import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { migrate } from '../persistence/migrations.js';
import { createRunStore, type NewRun } from '../persistence/run-store.js';
import { captureCost, costObservationMarker } from './costs.js';
import { hydrateCosts } from './hydrate-costs.js';
import type { AgentTask, RunAccess, RunPorts, SessionRecord, SessionUsage } from './types.js';

const files: string[] = [];
const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) if (db.open) db.close();
  for (const file of files.splice(0)) for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
  vi.restoreAllMocks();
});

const newRun: NewRun = {
  requesterId: 'owner', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
  copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
  requesterLogin: 'owner', requesterGithubId: '14', workItemKey: '42', parentIssueNumber: 42, title: 'Run',
  issueUrl: 'https://github.com/org/repo/issues/42', workMode: 'github_managed',
  planner: { model: 'model', reasoningEffort: null }, implementer: { model: 'model', reasoningEffort: null },
  reviewer: { model: 'model', reasoningEffort: null, sameFamily: false },
  merger: { model: 'model', reasoningEffort: null },
};

function fixture() {
  const file = `.hydrate-costs-${randomUUID()}.sqlite`;
  files.push(file);
  const open = () => {
    const db = new SQLite(file);
    databases.push(db);
    db.pragma('foreign_keys=ON');
    return db;
  };
  const db = open();
  migrate(db);
  db.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','owner','identity',1);`);
  const clock = { value: 100 };
  const makeStore = () => createRunStore(open(), () => clock.value);
  const store = createRunStore(db, () => clock.value);
  const runId = store.createRun(newRun);
  db.prepare(`INSERT INTO run_pieces (run_id,piece_id,ordinal,title,scope,acceptance_checks,depends_on,state,updated_at)
    VALUES (?, 'piece', 1, 'Piece', 'Scope', '[]', '[]', 'pending', 100)`).run(runId);
  const add = (sourceId: string, workMode: SessionRecord['workMode'] = 'github_managed',
    role: SessionRecord['role'] = 'planner') => {
    const row = store.addSession({ runId, pieceId: role === 'implementer' || role === 'reviewer' ? 'piece' : null,
      role, workMode, model: 'model',
      reasoningEffort: null, sessionId: sourceId, headSha: null, pendingTurnId: null });
    store.updateSession(row.id, { active: false });
    clock.value++;
    return row;
  };
  return { store, makeStore, runId, add, clock };
}

function task(id: string, marker = 200, credits: number | null = 2): AgentTask {
  return { id, updatedAt: marker, createdAt: 1, state: 'completed', creatorId: '14', pullNumbers: [],
    url: null, usage: { aiCredits: credits, premiumRequests: null }, error: null };
}

function access(readTask: (id: string) => Promise<AgentTask | null>,
  readUsage: () => Promise<SessionUsage | null> = async () => null): RunAccess {
  return { open: async () => ({ tasks: { task: readTask }, sessions: { readUsage } } as unknown as RunPorts) };
}
const signal = () => new AbortController().signal;

it('hydrates partial usage idempotently across reconstructed SQLite stores', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, makeStore, runId, add } = fixture();
  add('one');
  const provider = access(async (id) => task(id, 120));
  await hydrateCosts({ store, access: provider, signal: signal(), random: () => 0, now: () => 200 });
  const first = store.costCheckpoints(runId);
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({ usage: { aiCredits: 2, premiumRequests: null }, observationMarker: 200 });
  const restarted = makeStore();
  await hydrateCosts({ store: restarted, access: provider, signal: signal(), random: () => 0, now: () => 200 });
  await hydrateCosts({ store: makeStore(), access: provider, signal: signal(), random: () => 0, now: () => 200 });
  expect(restarted.costCheckpoints(runId)).toHaveLength(1);
  const stable = ({ runId, stage, runSessionId, source, sourceId, usage, sourceCoverage }: typeof first[number]) =>
    ({ runId, stage, runSessionId, source, sourceId, usage, sourceCoverage });
  expect(restarted.costCheckpoints(runId).map(stable)).toEqual(first.map(stable));
});

it('never assigns a current cumulative sample to an older reused pass or invents its boundary', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add } = fixture();
  const earlier = add('shared');
  add('shared');
  await hydrateCosts({ store, access: access(async (id) => task(id)), signal: signal() });
  const rows = store.costCheckpoints(runId);
  expect(rows).toHaveLength(0);
  expect(rows.some((row) => row.runSessionId === earlier.id)).toBe(false);
});

it('cannot replace a newer live observation with a delayed older task response', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add } = fixture();
  const row = add('racing');
  const pending = Promise.withResolvers<AgentTask | null>();
  const read = vi.fn(() => pending.promise);
  const hydration = hydrateCosts({ store, access: access(read), signal: signal(), now: () => 200 });
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  const liveMarker = costObservationMarker(store, runId, 200);
  expect(liveMarker).toBeGreaterThan(200);
  captureCost(store, row, 'tasks_api', 'racing', { aiCredits: 3, premiumRequests: 1 }, liveMarker);
  pending.resolve(task('racing', 200));
  await hydration;
  expect(store.costCheckpoints(runId)[0]).toMatchObject({
    observationMarker: liveMarker, usage: { aiCredits: 3, premiumRequests: 1 },
  });
});

it('hydrates a reused current pass only with a prior boundary and evidence that the pass started', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add } = fixture();
  const earlier = add('shared');
  captureCost(store, earlier, 'tasks_api', 'shared', { aiCredits: 1, premiumRequests: null }, 100);
  const later = add('shared');
  await hydrateCosts({ store, access: access(async (id) => task(id)), signal: signal(), now: () => 200 });
  expect(store.costCheckpoints(runId)).toHaveLength(1);
  store.updateSession(later.id, { readMarker: 150 });
  await hydrateCosts({ store, access: access(async (id) => task(id)), signal: signal(), now: () => 200 });
  expect(store.costCheckpoints(runId)).toMatchObject([
    { runSessionId: earlier.id, usage: { aiCredits: 1, premiumRequests: null } },
    { runSessionId: later.id, usage: { aiCredits: 1, premiumRequests: null }, observationMarker: 201 },
  ]);
});

it('recovers measured historical boundaries across restarts without provider access', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, makeStore, runId, add, clock } = fixture();
  const planner = add('shared');
  store.updateSession(planner.id, {
    observedAt: clock.value, usageSource: 'tasks_api', usage: { aiCredits: 1, premiumRequests: null },
  });
  clock.value = 110;
  const implementer = add('shared', 'github_managed', 'implementer');
  store.updateSession(implementer.id, {
    readMarker: 111, observedAt: clock.value, usageSource: 'tasks_api', usage: { aiCredits: 2, premiumRequests: 2 },
  });
  const unavailable: RunAccess = { open: async () => { throw new Error('private access details'); } };
  await hydrateCosts({ store, access: unavailable, signal: signal(), random: () => 0 });
  const expected = [
    { runSessionId: planner.id, stage: 'planning', usage: { aiCredits: 1, premiumRequests: null } },
    { runSessionId: implementer.id, stage: 'implementation', usage: { aiCredits: 1, premiumRequests: null } },
  ];
  expect(store.costCheckpoints(runId)).toMatchObject(expected);
  for (let i = 0; i < 2; i++) {
    const reopened = makeStore();
    await hydrateCosts({ store: reopened, access: unavailable, signal: signal(), random: () => 0 });
    expect(reopened.costCheckpoints(runId)).toMatchObject(expected);
    expect(reopened.costCheckpoints(runId)).toHaveLength(2);
  }
});

it('leaves ambiguous historical boundaries unmeasured', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add, clock } = fixture();
  const planner = add('shared');
  clock.value = 110;
  const implementer = add('shared', 'github_managed', 'implementer');
  store.updateSession(planner.id, {
    observedAt: 101, usageSource: 'tasks_api', usage: { aiCredits: 1, premiumRequests: 1 },
  });
  store.updateSession(implementer.id, {
    readMarker: 111, observedAt: clock.value, usageSource: 'tasks_api', usage: { aiCredits: 2, premiumRequests: 2 },
  });
  await hydrateCosts({ store, access: access(async (id) => task(id)), signal: signal(), now: () => 200 });
  expect(store.costCheckpoints(runId)).toMatchObject([
    { runSessionId: implementer.id, usage: { aiCredits: null, premiumRequests: null },
      sourceCoverage: { aiCredits: 2, premiumRequests: 2 } },
  ]);
});

it('fills missing deltas from a later live checkpoint while recovering an earlier boundary', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, makeStore, runId, add, clock } = fixture();
  const planner = add('shared');
  store.updateSession(planner.id, {
    observedAt: clock.value, usageSource: 'tasks_api', usage: { aiCredits: 1, premiumRequests: null },
  });
  clock.value = 110;
  const implementer = add('shared', 'github_managed', 'implementer');
  store.updateSession(implementer.id, {
    readMarker: 111, observedAt: clock.value, usageSource: 'tasks_api', usage: { aiCredits: 2, premiumRequests: null },
  });
  captureCost(store, implementer, 'tasks_api', 'shared', { aiCredits: 3, premiumRequests: 1 }, 200);
  const live = store.costCheckpoints(runId)[0];
  await hydrateCosts({ store, access: { open: async () => { throw new Error('unavailable'); } },
    signal: signal(), random: () => 0 });
  expect(store.costCheckpoints(runId)).toHaveLength(2);
  expect(store.costCheckpoints(runId).find((row) => row.runSessionId === implementer.id)).toMatchObject({
    observationMarker: live?.observationMarker, sourceCoverage: live?.sourceCoverage,
    usage: { aiCredits: 2, premiumRequests: null },
  });
  expect(store.costCheckpoints(runId).find((row) => row.runSessionId === planner.id)?.usage.aiCredits).toBe(1);
  const reopened = makeStore();
  await hydrateCosts({ store: reopened, access: { open: async () => { throw new Error('unavailable'); } },
    signal: signal(), random: () => 0 });
  expect(reopened.costCheckpoints(runId)).toEqual(store.costCheckpoints(runId));
});

it('preserves known units and rejects stale fills after a newer observation', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add, clock } = fixture();
  const planner = add('shared');
  store.updateSession(planner.id, {
    observedAt: clock.value, usageSource: 'tasks_api', usage: { aiCredits: 1, premiumRequests: 1 },
  });
  clock.value = 110;
  const implementer = add('shared', 'github_managed', 'implementer');
  captureCost(store, implementer, 'tasks_api', 'shared', { aiCredits: 3, premiumRequests: 4 }, 200);
  const stale = store.costCheckpoints(runId)[0]!;
  store.upsertCostCheckpoint({ ...stale, observationMarker: 201, usage: { aiCredits: null, premiumRequests: 7 } });
  expect(store.fillMissingCostCheckpoint(stale, { aiCredits: 99, premiumRequests: 99 })).toBe(false);
  await hydrateCosts({ store, access: { open: async () => { throw new Error('unavailable'); } },
    signal: signal(), random: () => 0 });
  expect(store.costCheckpoints(runId).find((row) => row.runSessionId === implementer.id)).toMatchObject({
    observationMarker: 201, usage: { aiCredits: 2, premiumRequests: 7 },
  });
});

it('accepts newer usage even when the provider task update timestamp stays the same', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add } = fixture();
  add('same-time');
  await hydrateCosts({ store, access: access(async (id) => task(id, 10, 2)), signal: signal(), now: () => 200 });
  await hydrateCosts({ store, access: access(async (id) => task(id, 10, 4)), signal: signal(), now: () => 300 });
  expect(store.costCheckpoints(runId)[0]).toMatchObject({ observationMarker: 300, usage: { aiCredits: 4 } });
});

it('discards an in-flight response when the source becomes reused by a later pass', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add } = fixture();
  add('shared');
  const pending = Promise.withResolvers<AgentTask | null>();
  const read = vi.fn(() => pending.promise);
  const hydration = hydrateCosts({ store, access: access(read), signal: signal() });
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  add('shared');
  pending.resolve(task('shared'));
  await hydration;
  expect(store.costCheckpoints(runId)).toEqual([]);
});

it('isolates unavailable sources, uses read-only SDK fallback, and logs only safe counts', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add } = fixture();
  add('missing');
  add('sdk', 'factory_managed');
  add('failure');
  const provider = access(async (id) => {
    if (id === 'failure' || id === 'sdk') throw new Error('private provider response');
    return null;
  }, vi.fn(async () => ({ aiCredits: null, premiumRequests: 1 })));
  await hydrateCosts({ store, access: provider, signal: signal(), now: () => 250, random: () => 0 });
  expect(store.costCheckpoints(runId)).toMatchObject([{
    source: 'sdk', sourceId: 'sdk', observationMarker: expect.any(Number), usage: { aiCredits: null, premiumRequests: 1 },
  }]);
  expect(JSON.stringify(log.mock.calls)).not.toContain('private');
});

it('rejects mismatched task identities and continues hydrating other sources', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add } = fixture();
  add('wrong-id');
  add('wrong-owner');
  add('valid');
  const provider = access(async (id) => {
    if (id === 'wrong-id') return task('different');
    if (id === 'wrong-owner') return { ...task(id), creatorId: 'other' };
    return { ...task(id), creatorId: null };
  });
  await hydrateCosts({ store, access: provider, signal: signal(), random: () => 0, now: () => 250 });
  expect(store.costCheckpoints(runId)).toMatchObject([{ sourceId: 'valid', usage: { aiCredits: 2 } }]);
  expect(log).toHaveBeenCalledWith('Cost hydration completed.',
    { selected: 3, captured: 1, unavailable: 2, failed: 0, timedOut: false });
});

it('does not checkpoint invalid SDK measurements and leaves prior measurements intact', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add } = fixture();
  const row = add('sdk', 'factory_managed');
  captureCost(store, row, 'sdk', 'sdk', { aiCredits: 2, premiumRequests: 1 }, 100);
  const before = store.costCheckpoints(runId);
  const provider = access(async () => null, async () => ({ aiCredits: -1, premiumRequests: Number.NaN }));
  await hydrateCosts({ store, access: provider, signal: signal(), random: () => 0, now: () => 250 });
  expect(store.costCheckpoints(runId)).toEqual(before);
  expect(log).toHaveBeenCalledWith('Cost hydration completed.',
    { selected: 1, captured: 0, unavailable: 1, failed: 0, timedOut: false });
});

it('discards an SDK response when the pass switches sources', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add } = fixture();
  const row = add('shared', 'factory_managed');
  const pending = Promise.withResolvers<SessionUsage | null>();
  const read = vi.fn(() => pending.promise);
  const hydration = hydrateCosts({ store, access: access(async () => null, read), signal: signal(), random: () => 0 });
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  store.updateSession(row.id, { sessionId: 'replacement' });
  pending.resolve({ aiCredits: 2, premiumRequests: null });
  await hydration;
  expect(store.costCheckpoints(runId)).toEqual([]);
});

it('bounds selection, rotates its starting point, and cancels an outstanding provider call', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add } = fixture();
  for (let i = 0; i < 60; i++) add(`task-${i}`);
  const first = store.costHydrationCandidates(50, () => 0);
  const second = store.costHydrationCandidates(50, () => 0.9);
  expect(first).toHaveLength(50);
  expect(second).toHaveLength(50);
  expect(second.some((row) => !first.some((other) => other.id === row.id))).toBe(true);
  const missing = vi.fn(async () => null);
  await hydrateCosts({ store, access: access(missing), signal: signal(), random: () => 0 });
  expect(missing).toHaveBeenCalledTimes(50);
  const pending = Promise.withResolvers<AgentTask | null>();
  const read = vi.fn(() => pending.promise);
  const controller = new AbortController();
  const running = hydrateCosts({ store, access: access(read), signal: controller.signal, random: () => 0 });
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  controller.abort();
  await running;
  pending.resolve(task('task-0'));
  await Promise.resolve();
  expect(store.costCheckpoints(runId)).toEqual([]);
});

it('prioritizes missing and active passes over already hydrated historical passes', () => {
  const { store, add } = fixture();
  for (let i = 0; i < 55; i++) {
    const row = add(`done-${i}`);
    captureCost(store, row, 'tasks_api', `done-${i}`, { aiCredits: 1, premiumRequests: null }, 200 + i);
  }
  const missing = add('missing-last');
  const active = add('active-last');
  captureCost(store, active, 'tasks_api', 'active-last', { aiCredits: 1, premiumRequests: null }, 300);
  store.updateSession(active.id, { active: true });
  const selected = store.costHydrationCandidates(50, () => 0);
  expect(selected).toHaveLength(50);
  expect(selected[0]?.id).toBe(missing.id);
  expect(selected[1]?.id).toBe(active.id);
});

it('handles pre-aborted signals, oversized source IDs, sibling checkpoints, and mid-flight aborts', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const { store, runId, add } = fixture();

  // Oversized sourceId (>200 chars) is marked unavailable without opening ports.
  add('x'.repeat(201));
  // Existing checkpoint on a sibling session exercises checkpoint-matching lookups in stillLatest and matching.
  const other = add('other-src');
  const target = add('target-src');
  captureCost(store, target, 'tasks_api', 'target-src', { aiCredits: 1, premiumRequests: null }, 150);
  store.updateSession(other.id, { active: false });

  const open = vi.fn(async () => ({
    tasks: { task: async (id: string) => task(id, 200, 3) },
    sessions: { readUsage: async () => null },
  }) as unknown as RunPorts);
  await hydrateCosts({ store, access: { open }, signal: signal(), random: () => 0, now: () => 300 });
  expect(store.costCheckpoints(runId).find((c) => c.sourceId === 'target-src')?.usage.aiCredits).toBe(3);

  // Already-aborted signal breaks immediately before opening any candidate and suppresses the completion log.
  log.mockClear();
  open.mockClear();
  const preAborted = new AbortController();
  preAborted.abort();
  await hydrateCosts({ store, access: { open }, signal: preAborted.signal, random: () => 0 });
  expect(open).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();

  // Abort while access.open is pending hits the outer catch abort break.
  const openPending = Promise.withResolvers<RunPorts>();
  const openAbort = new AbortController();
  const openMock = vi.fn(() => openPending.promise);
  const opening = hydrateCosts({ store, access: { open: openMock }, signal: openAbort.signal, random: () => 0 });
  await vi.waitFor(() => expect(openMock).toHaveBeenCalledOnce());
  openAbort.abort();
  await opening;

  // Abort that lands right as tasks.task resolves hits the post-task abort check.
  const afterTaskAbort = new AbortController();
  await hydrateCosts({
    store,
    access: access(async () => {
      Promise.resolve().then(() => Promise.resolve().then(() => afterTaskAbort.abort()));
      return null;
    }),
    signal: afterTaskAbort.signal,
    random: () => 0,
  });

  // Abort that lands right as sessions.readUsage resolves hits the post-SDK-usage abort check.
  const sdkRow = add('sdk-abort', 'factory_managed');
  const afterSdkAbort = new AbortController();
  await hydrateCosts({
    store,
    access: access(
      async () => null,
      async () => {
        Promise.resolve().then(() => Promise.resolve().then(() => afterSdkAbort.abort()));
        return { aiCredits: 1, premiumRequests: null };
      },
    ),
    signal: afterSdkAbort.signal,
    random: () => 0,
  });
  expect(store.costCheckpoints(runId).some((c) => c.runSessionId === sdkRow.id)).toBe(false);

  // captureCost ignores invalid inputs and missing/mismatched sessions cleanly.
  captureCost(store, sdkRow, 'tasks_api', '', { aiCredits: 1, premiumRequests: null }, 100);
  captureCost(store, sdkRow, 'tasks_api', 'src-1', { aiCredits: 1, premiumRequests: null }, -1);
  captureCost(store, { ...sdkRow, id: 'nonexistent' }, 'tasks_api', 'src-1', { aiCredits: 1, premiumRequests: null }, 100);
  expect(store.costCheckpoints(runId).some((c) => c.runSessionId === sdkRow.id)).toBe(false);
});
