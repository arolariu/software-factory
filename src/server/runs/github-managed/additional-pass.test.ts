import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { migrate } from '../../persistence/migrations.js';
import { createRunEffects } from '../../persistence/run-effects.js';
import { createRunStore } from '../../persistence/run-store.js';
import { createEffectsRunner, reconcileDelayMs } from '../effects-runner.js';
import { createFakePorts, seedRun } from '../fake-ports.js';
import { marker } from '../instructions.js';
import type { PhaseContext, WorkModeStrategy } from '../phase.js';
import { githubAdditionalPass } from './additional-pass.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const unused = () => Promise.reject(new Error('unused'));
const workMode: WorkModeStrategy = { start: unused, observe: unused, followUp: unused, retry: unused };

function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const runner = createEffectsRunner({ effects, store, now });
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store, { workMode: 'github_managed' });
  const { taskId } = ports.copilot.openPull({ closes: 42, files: {} });
  ports.copilot.task(taskId, 'idle');
  const pull = ports.state.pulls[0]!;
  store.setPull(run.id, { number: pull.number, url: pull.url, headSha: pull.headSha });
  store.transition(run.id, ['planning'], 'ready_for_review');
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, { outcome: 'skipped', testMergeBaseSha: 'old-base', testMergeSha: 'old-merge' });
  const pass = store.addAdditionalPass({
    runId: run.id, requestId: 'request-1', prompt: ' private owner instructions ', pullNumber: pull.number,
    expectedHeadSha: pull.headSha,
  });
  const ctx = (): PhaseContext => ({
    run: store.run(run.id)!, ports, store, effects: runner, workMode, now, newId: () => 'unused', signal: undefined,
  });
  return { clock, ctx, effects, pass, ports, pull, run, runner, store };
}

it('dispatches once, observes model and usage, and completes an unchanged pass', async () => {
  const f = fixture();
  // Evidence matching the live pull permits an unchanged pass to keep the merge gate.
  f.store.updateConflictStage(f.run.id, { testMergeBaseSha: null, testMergeSha: null });
  const pieces = f.store.pieces(f.run.id);
  await githubAdditionalPass(f.ctx());
  const session = f.store.activeSession(f.run.id, 'additional_pass', null)!;
  expect(f.store.activeAdditionalPass(f.run.id)).toMatchObject({ state: 'running', sessionId: session.id });
  expect(f.ports.state.comments).toHaveLength(1);
  expect(f.ports.state.comments[0]!.body).toContain(marker(f.run.id, 'mention:additional-pass:1'));
  expect(f.effects.find(f.run.id, 'post_comment', 'mention:additional-pass:1')?.state).toBe('confirmed');
  f.clock.now += 1_000;
  const task = f.ports.copilot.newTask(f.pull.number, 'in_progress');
  Object.assign(f.ports.state.tasks.find(({ id }) => id === task)!, {
    model: 'provider-model', usage: { aiCredits: 1, premiumRequests: 1 },
  });
  await githubAdditionalPass(f.ctx());
  expect(f.store.sessions(f.run.id).find(({ id }) => id === session.id)).toMatchObject({
    sessionId: task, model: 'provider-model', usage: { aiCredits: 1, premiumRequests: 1 },
  });
  expect(f.store.costCheckpoints(f.run.id)).toMatchObject([{ runSessionId: session.id, sourceId: task }]);
  f.clock.now += 1_000;
  f.ports.copilot.task(task, 'completed');
  await githubAdditionalPass(f.ctx());
  expect(f.store.additionalPasses(f.run.id)[0]).toMatchObject({ state: 'completed', outcome: 'unchanged', headChanged: false });
  expect(f.store.run(f.run.id)?.state).toBe('ready_for_review');
  expect(f.store.activeSession(f.run.id, 'additional_pass', null)).toBeUndefined();
  expect(f.store.pieces(f.run.id)).toEqual(pieces);
  expect(JSON.stringify(f.store.activity(f.run.id, 100))).not.toContain('private owner instructions');
});

it.each(['completed', 'failed'] as const)('revalidates a fresh changed head after %s including partial commits', async (terminal) => {
  const f = fixture();
  await githubAdditionalPass(f.ctx());
  f.clock.now += 1_000;
  const task = f.ports.copilot.newTask(f.pull.number, 'in_progress');
  await githubAdditionalPass(f.ctx());
  f.clock.now += 1_000;
  f.ports.copilot.task(task, terminal);
  const originalRead = f.ports.tasks.tasksSince;
  vi.spyOn(f.ports.tasks, 'tasksSince').mockImplementationOnce(async (...args) => {
    const result = await originalRead(...args);
    f.ports.copilot.commit(f.pull.number, { 'src/change.ts': 'changed' });
    return result;
  });
  await githubAdditionalPass(f.ctx());
  expect(f.store.additionalPasses(f.run.id)[0]).toMatchObject({
    state: terminal === 'failed' ? 'failed' : 'completed',
    outcome: terminal === 'failed' ? 'failed' : 'changed', headChanged: terminal === 'failed' ? null : true,
  });
  expect(f.store.run(f.run.id)).toMatchObject({ state: 'resolving_conflicts', pull: { headSha: f.pass.expectedHeadSha } });
  expect(f.store.conflictStage(f.run.id)).toMatchObject({
    outcome: 'running', expectedHeadSha: f.pull.headSha, testMergeBaseSha: null, testMergeSha: null, manualRecheck: true,
  });
});

it('reconciles an uncertain write after restart without duplicating it', async () => {
  const f = fixture();
  f.ports.fault('github.createComment', 'lose');
  await githubAdditionalPass(f.ctx());
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('requested');
  expect(f.ports.state.comments).toHaveLength(1);
  f.clock.now += reconcileDelayMs;
  await f.runner.settle(f.ctx());
  await githubAdditionalPass(f.ctx());
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  expect(f.ports.state.comments).toHaveLength(1);
  expect(f.store.sessions(f.run.id)).toHaveLength(1);
});

it('does not dispatch on a stale head and revalidates before releasing the gate', async () => {
  const f = fixture();
  f.ports.copilot.commit(f.pull.number, { 'src/change.ts': 'changed' });
  await githubAdditionalPass(f.ctx());
  expect(f.ports.state.comments).toHaveLength(0);
  expect(f.store.additionalPasses(f.run.id)[0]).toMatchObject({ state: 'failed', outcome: 'failed', headChanged: null });
  expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
});

it('does not send if the head changes during session discovery', async () => {
  const f = fixture();
  const originalRead = f.ports.tasks.tasksSince;
  vi.spyOn(f.ports.tasks, 'tasksSince').mockImplementationOnce(async (...args) => {
    const result = await originalRead(...args);
    f.ports.copilot.commit(f.pull.number, { 'src/change.ts': 'changed' });
    return result;
  });
  await githubAdditionalPass(f.ctx());
  expect(f.ports.state.comments).toHaveLength(0);
  await githubAdditionalPass(f.ctx());
  expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
});

it('holds an uncertain write until its marker is reconciled, even when the head moves', async () => {
  const f = fixture();
  f.ports.fault('github.createComment', 'lose');
  await githubAdditionalPass(f.ctx());
  f.ports.copilot.commit(f.pull.number, { 'src/change.ts': 'changed' });
  await githubAdditionalPass(f.ctx());
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('requested');
  expect(f.ports.state.comments).toHaveLength(1);
  f.clock.now += reconcileDelayMs;
  await f.runner.settle(f.ctx());
  await githubAdditionalPass(f.ctx());
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  expect(f.ports.state.comments).toHaveLength(1);
});

it('isolates a refusal and a failed session, and gives later requests distinct subjects', async () => {
  const f = fixture();
  f.store.updateConflictStage(f.run.id, { testMergeBaseSha: null, testMergeSha: null });
  f.ports.fault('github.createComment', 'refuse');
  await githubAdditionalPass(f.ctx());
  expect(f.store.additionalPasses(f.run.id)[0]).toMatchObject({ state: 'failed', outcome: 'failed' });
  expect(f.store.run(f.run.id)?.state).toBe('ready_for_review');
  f.store.addAdditionalPass({
    runId: f.run.id, requestId: 'request-2', prompt: 'second pass', pullNumber: f.pull.number,
    expectedHeadSha: f.pull.headSha,
  });
  await githubAdditionalPass(f.ctx());
  expect(f.ports.state.comments[0]!.body).toContain(marker(f.run.id, 'mention:additional-pass:2'));
  f.clock.now += 1_000;
  const task = f.ports.copilot.newTask(f.pull.number, 'in_progress');
  await githubAdditionalPass(f.ctx());
  f.clock.now += 1_000;
  f.ports.state.tasks.find(({ id }) => id === task)!.error = 'private provider error';
  f.ports.copilot.task(task, 'failed');
  await githubAdditionalPass(f.ctx());
  expect(f.store.additionalPasses(f.run.id)[1]).toMatchObject({ state: 'failed', outcome: 'failed' });
  expect(f.store.run(f.run.id)?.state).toBe('ready_for_review');
  expect(JSON.stringify(f.store.activity(f.run.id, 100))).not.toContain('private provider error');
});

it('leaves the pass active while Copilot waits for the owner', async () => {
  const f = fixture();
  await githubAdditionalPass(f.ctx());
  f.clock.now += 1_000;
  const task = f.ports.copilot.newTask(f.pull.number, 'waiting_for_user');
  await githubAdditionalPass(f.ctx());
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  expect(f.store.sessions(f.run.id)[0]).toMatchObject({ sessionId: task, providerState: 'waiting_for_user', active: true });
});

it('keeps the gate closed if the terminal live pull read fails', async () => {
  const f = fixture();
  await githubAdditionalPass(f.ctx());
  f.clock.now += 1_000;
  const task = f.ports.copilot.newTask(f.pull.number, 'in_progress');
  await githubAdditionalPass(f.ctx());
  f.clock.now += 1_000;
  f.ports.copilot.task(task, 'failed');
  const originalRead = f.ports.tasks.tasksSince;
  vi.spyOn(f.ports.tasks, 'tasksSince').mockImplementationOnce(async (...args) => {
    const result = await originalRead(...args);
    f.ports.fault('github.pull', 'lose');
    return result;
  });
  await expect(githubAdditionalPass(f.ctx())).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  expect(f.store.activeSession(f.run.id, 'additional_pass', null)).toBeDefined();
  await githubAdditionalPass(f.ctx());
  expect(f.store.additionalPasses(f.run.id)[0]?.state).toBe('failed');
});

it('revalidates changed base evidence even if the pass did not change the head', async () => {
  const f = fixture();
  await githubAdditionalPass(f.ctx());
  f.clock.now += 1_000;
  const task = f.ports.copilot.newTask(f.pull.number, 'in_progress');
  await githubAdditionalPass(f.ctx());
  f.clock.now += 1_000;
  f.ports.copilot.task(task, 'completed');
  await githubAdditionalPass(f.ctx());
  expect(f.store.additionalPasses(f.run.id)[0]).toMatchObject({ state: 'completed', outcome: 'unchanged' });
  expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
});
