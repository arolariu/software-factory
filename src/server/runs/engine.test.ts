import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiFailure } from '../http/problems.js';
import { migrate } from '../persistence/migrations.js';
import { createRunEffects } from '../persistence/run-effects.js';
import { createRunStore, type RunStore } from '../persistence/run-store.js';
import { createRunEngine, pollMs } from './engine.js';
import { createFakePorts, seedRun } from './fake-ports.js';
import { marker } from './instructions.js';
import type { Phase, WorkModeStrategy } from './phase.js';
import { planning } from './phases/planning.js';
import { RunAccessLost, type AgentTask, type PieceState, type Plan, type RunAccess, type WorkMode } from './types.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks();
});

type PhaseName = 'planning' | 'filing' | 'implementing' | 'reviewing';
const plan: Plan = {
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.', acceptanceChecks: ['Pages 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'Document the cursor.', acceptanceChecks: ['Docs name it'], dependsOn: ['p1'] },
  ],
};
const unused = () => Promise.reject(new Error('The engine tests inject their phases.'));
const strategy: WorkModeStrategy = { start: unused, observe: unused, followUp: unused, retry: unused };
const task = (id: string, state: AgentTask['state']): AgentTask => ({
  id, state, createdAt: 0, updatedAt: 0, creatorId: '14', pullNumbers: [], url: null, usage: null, error: null,
});

function fixture(phases: Partial<Record<PhaseName, Phase>> = {}) {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const open = vi.fn<RunAccess['open']>(async () => ports);
  const workModes = vi.fn((_mode: WorkMode) => strategy);
  const injected = {
    planning: vi.fn<Phase>(async () => {}), filing: vi.fn<Phase>(async () => {}),
    implementing: vi.fn<Phase>(async () => {}), reviewing: vi.fn<Phase>(async () => {}), ...phases,
  };
  let ids = 0;
  const engine = createRunEngine({
    store, effects, access: { open }, workModes, now, newId: () => `id-${++ids}`, phases: injected,
  });
  return { db, clock, store, effects, ports, open, workModes, phases: injected, engine, run: seedRun(db, store) };
}

function approve(store: RunStore, runId: string) {
  store.appendRevision(runId, plan);
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  store.transition(runId, ['planning'], 'filing');
}

function work(store: RunStore, runId: string, states: readonly PieceState[]) {
  approve(store, runId);
  store.transition(runId, ['filing'], 'working');
  states.forEach((state, index) => store.updatePiece(runId, `p${index + 1}`, { state }));
}

it('advances one due run per call and never overlaps', async () => {
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];
  const held = vi.fn<Phase>(async (ctx) => {
    seen.push(ctx.run.id);
    await gate.promise;
  });
  const { engine, store, ports, db, clock, run: first } = fixture({ planning: held });
  await ports.github.createIssue({ title: 'Second issue', body: '' });
  clock.now += 1;
  const second = seedRun(db, store, { parentIssueNumber: 43 });
  clock.now += 1;

  const running = engine.runNext();
  expect(engine.runNext()).toBe(running);
  await vi.waitFor(() => expect(seen).toEqual([first.id]));
  gate.resolve();
  await running;
  expect(store.run(first.id)?.nextPollAt).toBe(clock.now + pollMs.active);
  expect(store.run(second.id)?.nextPollAt).toBe(second.createdAt);

  await engine.runNext();
  await engine.runNext();
  expect(seen).toEqual([first.id, second.id]);
  expect(store.run(second.id)?.nextPollAt).toBe(clock.now + pollMs.active);
});

it('blocks needs_auth when the grant is revoked and resumes after reconnect', async () => {
  const { engine, store, clock, open, workModes, phases, run } = fixture();
  for (const code of ['REAUTH_REQUIRED', 'ACCESS_LOST', 'ACCOUNT_CHANGED'] as const) {
    open.mockRejectedValueOnce(new RunAccessLost(code));
    await engine.runNext();
    expect(store.run(run.id)).toMatchObject({
      state: 'needs_auth', resumeState: 'planning', attentionCode: code, nextPollAt: clock.now + pollMs.auth,
    });
    await engine.runNext();
    expect(open).toHaveBeenCalledOnce();
    open.mockClear();
    clock.now += pollMs.auth;
  }
  expect(phases.planning).not.toHaveBeenCalled();

  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'planning', resumeState: null, attentionCode: null });
  expect(phases.planning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    run: expect.objectContaining({ state: 'planning' }), workMode: strategy, signal: undefined,
  }));
  expect(workModes).toHaveBeenCalledWith('factory_managed');
  expect(store.activity(run.id, 10).map(({ label }) => label)).toEqual(['Planning', 'Needs auth']);
});

it('reconciles in-flight effects before advancing the generation', async () => {
  const { engine, store, effects, ports, open, clock, phases, run } = fixture();
  approve(store, run.id);
  const effect = effects.reserve({ runId: run.id, pieceId: null, kind: 'create_issue', subject: 'issue:p1', generation: 1 });
  effects.begin(effect.id);
  await ports.github.createIssue({ title: 'Page cursor encoding', body: marker(run.id, 'issue:p1') });
  const generations: number[] = [];
  open.mockImplementation(async (opened) => {
    generations.push(opened.connectionGeneration);
    if (opened.connectionGeneration < 2) throw new RunAccessLost('GENERATION_ADVANCED', 2);
    return ports;
  });

  clock.now += 9_999;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'filing', connectionGeneration: 1 });
  expect(effects.find(run.id, 'create_issue', 'issue:p1')?.state).toBe('in_flight');
  expect(phases.filing).not.toHaveBeenCalled();

  clock.now += pollMs.active;
  await engine.runNext();
  expect(effects.find(run.id, 'create_issue', 'issue:p1')).toMatchObject({
    state: 'confirmed', providerRef: '100043#43', connectionGeneration: 1,
  });
  expect(store.run(run.id)?.connectionGeneration).toBe(2);
  expect(phases.filing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    run: expect.objectContaining({ connectionGeneration: 2 }),
  }));
  expect(generations).toEqual([1, 2, 1, 2]);
});

it('fails the run when the parent issue is gone', async () => {
  const { engine, store, ports, phases, clock, db, run } = fixture();
  await ports.github.createIssue({ title: 'Second issue', body: '' });
  clock.now += 1;
  const working = seedRun(db, store, { parentIssueNumber: 43 });
  work(store, working.id, ['implementing', 'blocked']);
  ports.state.issues = [];
  ports.calls.length = 0;

  await engine.runNext();
  await engine.runNext();
  for (const { id } of [run, working]) {
    expect(store.run(id)).toMatchObject({ state: 'failed', resumeState: null, attentionCode: 'ISSUE_GONE' });
  }
  for (const phase of Object.values(phases)) expect(phase).not.toHaveBeenCalled();
  clock.now += pollMs.auth;
  await engine.runNext();
  expect(ports.calls).toEqual(['github.issue', 'github.issue']);
});

it('aborts a hung provider call and leaves the effect uncertain', async () => {
  const { engine, store, effects, ports, clock, run } = fixture({ planning });
  ports.fault('sessions.start', 'hang');
  const worker = new AbortController();
  const running = engine.runNext(worker.signal);
  await vi.waitFor(() => expect(ports.calls).toContain('sessions.start'));
  worker.abort();
  await running;
  const planner = store.activeSession(run.id, 'planner', null)!;
  expect(effects.find(run.id, 'create_session', `session:${planner.id}`)).toMatchObject({
    state: 'uncertain', problemCode: 'PROVIDER_ERROR',
  });
  expect(store.run(run.id)).toMatchObject({ state: 'planning', nextPollAt: clock.now + pollMs.active });
  expect(ports.state.sessions).toEqual([]);

  clock.now += pollMs.active;
  await engine.runNext();
  expect(effects.find(run.id, 'create_session', `session:${planner.id}`)).toMatchObject({ state: 'confirmed', attempts: 2 });
  expect(ports.state.sessions.map(({ id }) => id)).toEqual([planner.sessionId]);
});

it('turns in-flight effects uncertain on restart', async () => {
  const { engine, store, effects, ports, clock, run } = fixture({ planning });
  const planner = store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high',
    sessionId: 'session-1', headSha: null, pendingTurnId: 'turn-1',
  });
  const subject = `session:${planner.id}`;
  const effect = effects.reserve({ runId: run.id, pieceId: null, kind: 'create_session', subject, generation: 1 });
  effects.begin(effect.id);
  await ports.sessions.start({ sessionId: 'session-1', branch: 'main', model: 'gpt-5', reasoningEffort: 'high', prompt: 'Plan.', turnId: 'turn-1' });
  ports.calls.length = 0;

  engine.recoverInterrupted();
  expect(effects.find(run.id, 'create_session', subject)?.state).toBe('uncertain');
  await engine.runNext();
  expect(ports.calls).toEqual(['github.issue']);

  clock.now += pollMs.active;
  await engine.runNext();
  expect(effects.find(run.id, 'create_session', subject)).toMatchObject({ state: 'confirmed', providerRef: 'session-1', attempts: 1 });
  expect(ports.state.sessions).toHaveLength(1);
  expect(store.run(run.id)?.state).toBe('planning');
});

it('stops once no session is queued or in progress', async () => {
  const { engine, store, ports, clock, phases, run } = fixture();
  work(store, run.id, ['implementing', 'implementing']);
  const session = (role: 'planner' | 'implementer' | 'reviewer', pieceId: string | null, sessionId: string | null, headSha: string | null) =>
    store.addSession({
      runId: run.id, pieceId, role, workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high', sessionId, headSha,
      pendingTurnId: null,
    });
  session('planner', null, null, null);
  session('implementer', 'p1', 'task-1', null);
  session('implementer', 'p2', 'task-2', null);
  session('reviewer', 'p1', 'task-3', 'abc');
  session('reviewer', 'p2', 'task-4', 'def');
  ports.state.tasks.push(task('task-1', 'in_progress'), task('task-2', 'completed'), task('task-3', 'queued'));
  store.transition(run.id, ['working'], 'stopping');

  await engine.runNext();
  expect(store.sessions(run.id).map(({ sessionId, active }) => [sessionId, active])).toEqual([
    [null, false], ['task-1', true], ['task-2', false], ['task-3', true], ['task-4', false],
  ]);
  expect(store.run(run.id)?.state).toBe('stopping');

  ports.state.tasks[0]!.state = 'cancelled';
  ports.state.tasks[2]!.state = 'failed';
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopped');
  expect(store.sessions(run.id).every(({ active }) => !active)).toBe(true);
  expect(ports.calls).toEqual(['tasks.task', 'tasks.task', 'tasks.task', 'tasks.task', 'tasks.task', 'tasks.task']);
  for (const phase of Object.values(phases)) expect(phase).not.toHaveBeenCalled();
});

it('blocks needs_recovery naming an effect that cannot be reconciled', async () => {
  const { engine, store, effects, ports, clock, phases, run } = fixture();
  approve(store, run.id);
  const effect = effects.reserve({ runId: run.id, pieceId: null, kind: 'create_issue', subject: 'issue:p2', generation: 1 });
  effects.begin(effect.id);
  effects.uncertain(effect.id, 'PROVIDER_ERROR');
  clock.now += 10_000;
  ports.fault('github.findIssueByMarker', 'refuse', 'PROVIDER_ERROR');

  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_recovery', resumeState: 'filing', attentionCode: 'EFFECT_UNCERTAIN',
    attentionNote: "Couldn't confirm: create issue for piece p2",
  });
  expect(effects.find(run.id, 'create_issue', 'issue:p2')?.state).toBe('uncertain');
  expect(phases.filing).not.toHaveBeenCalled();
});

it('keeps the old generation while an effect made under it cannot be reconciled', async () => {
  const { engine, store, effects, ports, open, clock, phases, run } = fixture();
  approve(store, run.id);
  const effect = effects.reserve({ runId: run.id, pieceId: null, kind: 'post_comment', subject: 'comment:plan', generation: 1 });
  effects.begin(effect.id);
  effects.uncertain(effect.id, 'PROVIDER_ERROR');
  clock.now += 10_000;
  open.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  ports.fault('github.findCommentByMarker', 'refuse', 'PROVIDER_ERROR');

  await engine.runNext();
  expect(open.mock.calls.map(([opened]) => opened.connectionGeneration)).toEqual([1, 2]);
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN', attentionNote: "Couldn't confirm: post comment",
    connectionGeneration: 1,
  });
  expect(phases.filing).not.toHaveBeenCalled();
});

it('blocks only the piece whose effect cannot be reconciled', async () => {
  const order: string[] = [];
  const implementing = vi.fn<Phase>(async () => { order.push('implementing'); });
  const reviewing = vi.fn<Phase>(async () => { order.push('reviewing'); });
  const { engine, store, effects, ports, clock, run } = fixture({ implementing, reviewing });
  work(store, run.id, ['implementing', 'blocked']);
  store.updatePiece(run.id, 'p1', { issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43' });
  const effect = effects.reserve({ runId: run.id, pieceId: 'p1', kind: 'assign_copilot', subject: 'assign:p1:1', generation: 1 });
  effects.begin(effect.id);
  effects.uncertain(effect.id, 'PROVIDER_ERROR');
  clock.now += 10_000;
  ports.fault('github.issue', 'refuse', 'PROVIDER_ERROR');

  await engine.runNext();
  expect(store.pieces(run.id).map(({ pieceId, blocker }) => [pieceId, blocker])).toEqual([['p1', 'effect_uncertain'], ['p2', null]]);
  expect(order).toEqual(['implementing', 'reviewing']);
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_attention', resumeState: 'working', attentionCode: 'PIECES_BLOCKED', attentionNote: null,
  });
});

it('moves a working run to the state its pieces imply', async () => {
  const order: string[] = [];
  const implementing = vi.fn<Phase>(async () => { order.push('implementing'); });
  const reviewing = vi.fn<Phase>(async () => { order.push('reviewing'); });
  const { engine, store, clock, run } = fixture({ implementing, reviewing });
  work(store, run.id, []);
  const steps = [
    [['implementing', 'blocked'], 'working'],
    [['ready', 'blocked'], 'waiting_for_merge'],
    [['merged', 'ready'], 'ready_for_review'],
    [['merged', 'closed'], 'completed'],
  ] as const;
  for (const [states, expected] of steps) {
    states.forEach((state, index) => store.updatePiece(run.id, `p${index + 1}`, { state }));
    await engine.runNext();
    expect(store.run(run.id)?.state).toBe(expected);
    clock.now += pollMs.active;
  }
  expect(order).toEqual(steps.flatMap(() => ['implementing', 'reviewing']));
  expect(store.activity(run.id, 4).map(({ label }) => label)).toEqual(['Completed', 'Ready for review', 'Waiting for merge', 'Working']);
});

it('ends the run when the repository or the connection is gone', async () => {
  const { engine, store, ports, open, clock, db, run } = fixture();
  await ports.github.createIssue({ title: 'Second issue', body: '' });
  clock.now += 1;
  const removed = seedRun(db, store, { parentIssueNumber: 43 });
  open.mockRejectedValueOnce(new RunAccessLost('TARGET_GONE')).mockRejectedValueOnce(new RunAccessLost('CONNECTION_REMOVED'));
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'failed', attentionCode: 'REPOSITORY_GONE' });
  expect(store.run(removed.id)).toMatchObject({ state: 'stopped', attentionCode: 'CONNECTION_REMOVED' });
});

it('leaves a run needing auth when its generation cannot be read', async () => {
  const { engine, store, open, run } = fixture();
  open.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED'));
  await engine.runNext();
  expect(open).toHaveBeenCalledOnce();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_auth', attentionCode: 'GENERATION_ADVANCED', connectionGeneration: 1 });
});

it('logs an unexpected phase error without details and retries later', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failing = vi.fn<Phase>(async () => { throw new Error('Plan text and ghu_secret'); });
  const { engine, store, clock, run } = fixture({ planning: failing });
  await engine.runNext();
  expect(log).toHaveBeenCalledExactlyOnceWith('Team run worker failed.');
  expect(store.run(run.id)).toMatchObject({ state: 'planning', nextPollAt: clock.now + pollMs.waiting });

  const { engine: other, open } = fixture();
  open.mockRejectedValueOnce(new ApiFailure('ACCESS_UNVERIFIED'));
  await other.runNext();
  expect(log).toHaveBeenCalledTimes(2);
});

it('treats a rejected grant or a rate limit during a phase as the provider asks', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failures = [new ApiFailure('RATE_LIMITED', 30), new ApiFailure('COPILOT_REAUTH_REQUIRED'), new ApiFailure('AUTH_REQUIRED')];
  const failing = vi.fn<Phase>(async () => { throw failures.shift(); });
  const { engine, store, clock, run } = fixture({ planning: failing });
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'planning', nextPollAt: clock.now + 30_000 });
  clock.now += 30_000;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_auth', attentionCode: 'REAUTH_REQUIRED', nextPollAt: clock.now + pollMs.auth });
  clock.now += pollMs.auth;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_auth', attentionCode: 'REAUTH_REQUIRED', resumeState: 'planning' });
  expect(log).not.toHaveBeenCalled();
});

it('stays quiet when the worker stops mid-read', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const reading = vi.fn<Phase>(async (ctx) => {
    await ctx.ports.sessions.readTurn({ sessionId: 'session-1', turnId: 'turn-1' }, ctx.signal);
  });
  const { engine, store, ports, clock, run } = fixture({ planning: reading });
  ports.fault('sessions.readTurn', 'hang');
  const worker = new AbortController();
  const running = engine.runNext(worker.signal);
  await vi.waitFor(() => expect(ports.calls).toContain('sessions.readTurn'));
  worker.abort();
  await running;
  expect(log).not.toHaveBeenCalled();
  expect(store.run(run.id)).toMatchObject({ state: 'planning', nextPollAt: clock.now + pollMs.active });
});

it('resumes a run that was awaiting approval without running a phase', async () => {
  const { engine, store, ports, phases, run } = fixture();
  store.transition(run.id, ['planning'], 'awaiting_approval');
  store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'awaiting_approval', attentionCode: null });
  expect(ports.calls).toEqual([]);
  for (const phase of Object.values(phases)) expect(phase).not.toHaveBeenCalled();
});
