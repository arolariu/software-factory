import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { migrate } from '../../persistence/migrations.js';
import { createRunEffects } from '../../persistence/run-effects.js';
import { createRunStore } from '../../persistence/run-store.js';
import { createEffectsRunner, reconcileDelayMs } from '../effects-runner.js';
import { createRunEngine, pollMs } from '../engine.js';
import { createFakePorts, seedRun } from '../fake-ports.js';
import { marker } from '../instructions.js';
import type { PhaseContext, WorkModeStrategy } from '../phase.js';
import { githubAdditionalPass } from './additional-pass.js';
import { githubConflicts } from './conflicts.js';
import { takeUpMs } from './copilot-sessions.js';
import { autoModel, mention, reserve } from './mentions.js';
import { watchPull } from './pull.js';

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
  store.createPieces(run.id, {
    summary: 'Existing plan',
    pieces: [{ id: 'p1', title: 'Existing work', scope: 'Existing scope', acceptanceChecks: ['Works'], dependsOn: [] }],
  });
  store.updatePiece(run.id, 'p1', { state: 'ready', attempts: 2, roundsUsed: 1 });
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
  const restart = () => {
    const reopenedStore = createRunStore(db, now);
    const reopenedEffects = createRunEffects(db, now);
    const reopenedRunner = createEffectsRunner({ effects: reopenedEffects, store: reopenedStore, now });
    const reopenedCtx = (): PhaseContext => ({
      run: reopenedStore.run(run.id)!, ports, store: reopenedStore, effects: reopenedRunner, workMode,
      now, newId: () => 'unused', signal: undefined,
    });
    return { store: reopenedStore, effects: reopenedEffects, runner: reopenedRunner, ctx: reopenedCtx };
  };
  const engine = () => createRunEngine({
    store, effects, access: { open: async () => ports }, now, workModes: () => workMode,
  });
  return { clock, ctx, effects, pass, ports, pull, run, runner, store, restart, engine };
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
  expect(f.store.costCheckpoints(f.run.id)).toMatchObject([{
    stage: 'implementation', source: 'tasks_api', runSessionId: session.id, sourceId: task,
    usage: { aiCredits: 1, premiumRequests: 1 },
  }]);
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
  const pieces = f.store.pieces(f.run.id);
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
  expect(f.store.pieces(f.run.id)).toEqual(pieces);
  await githubConflicts(f.ctx());
  expect(f.store.run(f.run.id)).toMatchObject({ state: 'ready_for_review', pull: { headSha: f.pull.headSha } });
  expect(f.store.conflictStage(f.run.id)).toMatchObject({ outcome: 'skipped', expectedHeadSha: f.pull.headSha });
  expect(f.store.pieces(f.run.id)).toEqual(pieces);
});

it('reconciles an uncertain write after restart without duplicating it', async () => {
  const f = fixture();
  f.ports.fault('github.createComment', 'lose');
  await githubAdditionalPass(f.ctx());
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('requested');
  expect(f.ports.state.comments).toHaveLength(1);
  const restarted = f.restart();
  f.clock.now += reconcileDelayMs;
  await restarted.runner.settle(restarted.ctx());
  await githubAdditionalPass(restarted.ctx());
  expect(restarted.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  expect(f.ports.state.comments).toHaveLength(1);
  expect(f.store.sessions(f.run.id)).toHaveLength(1);
});

it('does not retry while reconciliation is unknown, even across a restart', async () => {
  const f = fixture();
  f.ports.fault('github.createComment', 'lose');
  await githubAdditionalPass(f.ctx());
  const restarted = f.restart();
  f.clock.now += reconcileDelayMs;
  f.ports.fault('github.findCommentByMarker', 'lose');
  expect(await restarted.runner.settle(restarted.ctx())).toHaveLength(1);
  await githubAdditionalPass(restarted.ctx());
  expect(f.ports.state.comments).toHaveLength(1);
  expect(restarted.store.activeAdditionalPass(f.run.id)?.state).toBe('requested');
  expect(restarted.effects.find(f.run.id, 'post_comment', 'mention:additional-pass:1')?.state).toBe('uncertain');
  await restarted.runner.settle(restarted.ctx());
  await githubAdditionalPass(restarted.ctx());
  expect(restarted.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  expect(f.ports.state.comments).toHaveLength(1);
});

it('retries an uncertain write only after reconciliation proves it absent', async () => {
  const f = fixture();
  const create = vi.spyOn(f.ports.github, 'createComment').mockRejectedValueOnce(new Error('connection lost'));
  await githubAdditionalPass(f.ctx());
  expect(f.ports.state.comments).toHaveLength(0);
  const restarted = f.restart();
  f.clock.now += reconcileDelayMs;
  await restarted.runner.settle(restarted.ctx());
  await githubAdditionalPass(restarted.ctx());
  expect(create).toHaveBeenCalledTimes(2);
  expect(f.ports.state.comments).toHaveLength(1);
  expect(restarted.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  expect(restarted.store.sessions(f.run.id)).toHaveLength(1);
});

it('recovers a confirmed mention if the process stopped before recording the running pass', async () => {
  const f = fixture();
  const subject = 'mention:additional-pass:1';
  const posted = await mention(f.ctx(), f.pull, {
    role: 'additional_pass', pieceId: null, subject, body: '@copilot perform the requested work',
  });
  expect(posted.status).toBe('sent');
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('requested');
  const restarted = f.restart();
  await githubAdditionalPass(restarted.ctx());
  expect(restarted.store.activeAdditionalPass(f.run.id)).toMatchObject({
    state: 'running', sessionId: restarted.store.sessions(f.run.id)[0]!.id,
  });
  expect(f.ports.state.comments).toHaveLength(1);
  expect(restarted.store.sessions(f.run.id)).toHaveLength(1);
});

it('engine follows an active pass rather than reentering conflict checks during the session', async () => {
  const f = fixture();
  const engine = f.engine();
  await engine.runNext();
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  f.clock.now += pollMs.parked;
  f.ports.copilot.newTask(f.pull.number, 'in_progress');
  f.ports.copilot.commit(f.pull.number, { 'src/change.ts': 'still working' });
  await engine.runNext();
  expect(f.store.run(f.run.id)?.state).toBe('ready_for_review');
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  expect(f.store.activeSession(f.run.id, 'additional_pass', null)?.providerState).toBe('in_progress');
  expect(f.ports.state.comments).toHaveLength(1);
});

it('settles pass metadata when stop waits for a running provider session', async () => {
  const f = fixture();
  const engine = f.engine();
  await engine.runNext();
  f.clock.now += pollMs.parked;
  const task = f.ports.copilot.newTask(f.pull.number, 'in_progress');
  await engine.runNext();
  f.store.transition(f.run.id, ['ready_for_review'], 'stopping');
  f.store.schedule(f.run.id, f.clock.now);
  await engine.runNext();
  expect(f.store.run(f.run.id)?.state).toBe('stopping');
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  f.clock.now = f.store.run(f.run.id)!.nextPollAt;
  f.ports.copilot.task(task, 'completed');
  await engine.runNext();
  expect(f.store.run(f.run.id)?.state).toBe('stopped');
  expect(f.store.activeAdditionalPass(f.run.id)).toBeUndefined();
  expect(f.store.additionalPasses(f.run.id)[0]).toMatchObject({ state: 'failed', outcome: 'failed' });
  expect(f.store.sessions(f.run.id)[0]).toMatchObject({ active: false, pendingTurnId: null });
});

it('atomically detaches a pass when stop loses provider access', async () => {
  const f = fixture();
  const engine = f.engine();
  await engine.runNext();
  f.clock.now += pollMs.parked;
  f.ports.copilot.newTask(f.pull.number, 'in_progress');
  await engine.runNext();
  f.store.transition(f.run.id, ['ready_for_review'], 'stopping');
  f.store.schedule(f.run.id, f.clock.now);
  f.ports.fault('tasks.task', 'reauth');
  await engine.runNext();
  expect(f.store.run(f.run.id)?.state).toBe('stopped');
  expect(f.store.activeAdditionalPass(f.run.id)).toBeUndefined();
  expect(f.store.sessions(f.run.id)[0]).toMatchObject({ active: false, pendingTurnId: null });
});

it('retries pass settlement after an interrupted stop transaction', async () => {
  const f = fixture();
  const engine = f.engine();
  await engine.runNext();
  f.store.transition(f.run.id, ['ready_for_review'], 'stopping');
  f.store.schedule(f.run.id, f.clock.now);
  const failure = vi.spyOn(f.store, 'updateAdditionalPass').mockImplementationOnce(() => { throw new Error('interrupted'); });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await engine.runNext();
  failure.mockRestore();
  log.mockRestore();
  expect(f.store.run(f.run.id)?.state).toBe('stopping');
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  f.clock.now = f.store.run(f.run.id)!.nextPollAt;
  const restarted = f.engine();
  restarted.recoverInterrupted();
  await restarted.runNext();
  expect(f.store.run(f.run.id)?.state).toBe('stopped');
  expect(f.store.activeAdditionalPass(f.run.id)).toBeUndefined();
  expect(f.store.sessions(f.run.id).every(({ active }) => !active)).toBe(true);
});

it('engine restores a recovery-held pass after uncertain reconciliation without duplicate comments', async () => {
  const f = fixture();
  f.ports.fault('github.createComment', 'lose');
  await f.engine().runNext();
  expect(f.effects.find(f.run.id, 'post_comment', 'mention:additional-pass:1')?.state).toBe('uncertain');
  f.clock.now += pollMs.parked;
  f.ports.fault('github.findCommentByMarker', 'lose');
  await f.engine().runNext();
  expect(f.store.run(f.run.id)).toMatchObject({
    state: 'needs_recovery', resumeState: 'ready_for_review', attentionCode: 'EFFECT_UNCERTAIN',
  });
  expect(f.ports.state.comments).toHaveLength(1);
  f.clock.now = f.store.run(f.run.id)!.nextPollAt;
  const restartedEngine = f.engine();
  restartedEngine.recoverInterrupted();
  await restartedEngine.runNext();
  expect(f.store.run(f.run.id)?.state).toBe('ready_for_review');
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  expect(f.effects.find(f.run.id, 'post_comment', 'mention:additional-pass:1')?.state).toBe('confirmed');
  expect(f.ports.state.comments).toHaveLength(1);
});

it('engine reconciles an in-flight pass comment on startup before dispatching it again', async () => {
  const f = fixture();
  const subject = 'mention:additional-pass:1';
  const row = reserve(f.ctx(), {
    role: 'additional_pass', pieceId: null, subject, model: autoModel, headSha: f.pull.headSha,
  });
  const effect = f.effects.reserve({ runId: f.run.id, pieceId: null, kind: 'post_comment', subject, generation: 1 });
  f.effects.begin(effect.id);
  await f.ports.github.createComment(f.pull.number, `@copilot request\n\n${marker(f.run.id, subject)}`);
  const engine = f.engine();
  engine.recoverInterrupted();
  expect(f.effects.find(f.run.id, 'post_comment', subject)?.state).toBe('uncertain');
  await engine.runNext();
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('requested');
  expect(f.ports.state.comments).toHaveLength(1);
  f.clock.now += pollMs.parked;
  await engine.runNext();
  expect(f.effects.find(f.run.id, 'post_comment', subject)).toMatchObject({ state: 'confirmed', attempts: 1 });
  expect(f.store.activeAdditionalPass(f.run.id)).toMatchObject({ state: 'running', sessionId: row.id });
  expect(f.ports.state.comments).toHaveLength(1);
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
  const engine = f.engine();
  const originalRead = f.ports.tasks.tasksSince;
  vi.spyOn(f.ports.tasks, 'tasksSince').mockImplementationOnce(async (...args) => {
    const result = await originalRead(...args);
    f.ports.copilot.commit(f.pull.number, { 'src/change.ts': 'changed' });
    return result;
  });
  await engine.runNext();
  expect(f.ports.state.comments).toHaveLength(0);
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('requested');
  f.clock.now = f.store.run(f.run.id)!.nextPollAt;
  await engine.runNext();
  expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
  expect(f.store.additionalPasses(f.run.id)[0]).toMatchObject({ state: 'failed', outcome: 'failed' });
  expect(f.store.conflictStage(f.run.id)).toMatchObject({ outcome: 'running', expectedHeadSha: f.pull.headSha });
  expect(f.ports.state.comments).toHaveLength(0);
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

it('does not release the gate if the running session record is no longer active', async () => {
  const f = fixture();
  await githubAdditionalPass(f.ctx());
  const row = f.store.activeSession(f.run.id, 'additional_pass', null)!;
  f.store.updateSession(row.id, { active: false, pendingTurnId: null });
  await githubAdditionalPass(f.ctx());
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  expect(f.store.run(f.run.id)?.state).toBe('ready_for_review');
  expect(f.ports.state.comments).toHaveLength(1);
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

it.each(['failed', 'timed_out', 'cancelled'] as const)(
  'keeps a failed pass with partial commits behind pending checks after %s',
  async (terminal) => {
    const f = fixture();
    const pieces = f.store.pieces(f.run.id);
    await githubAdditionalPass(f.ctx());
    f.clock.now += 1_000;
    const task = f.ports.copilot.newTask(f.pull.number, 'in_progress');
    const providerError = 'private provider diagnostic';
    Object.assign(f.ports.state.tasks.find(({ id }) => id === task)!, {
      error: providerError, model: 'observed-model', usage: { aiCredits: 2, premiumRequests: 1 },
    });
    await githubAdditionalPass(f.ctx());
    f.clock.now += 1_000;
    const head = f.ports.copilot.commit(f.pull.number, { 'src/change.ts': 'partial' });
    f.ports.state.checkRuns.set(head, [{ name: 'test', status: 'in_progress', conclusion: null, url: null }]);
    f.ports.copilot.task(task, terminal);
    await githubAdditionalPass(f.ctx());
    expect(f.store.additionalPasses(f.run.id)[0]).toMatchObject({ state: 'failed', outcome: 'failed' });
    const session = f.store.sessions(f.run.id).find(({ role }) => role === 'additional_pass')!;
    expect(session).toMatchObject({ model: 'observed-model', usage: { aiCredits: 2, premiumRequests: 1 }, active: false });
    expect(f.store.costCheckpoints(f.run.id)).toMatchObject([{
      stage: 'implementation', source: 'tasks_api', runSessionId: session.id, sourceId: task,
      usage: { aiCredits: 2, premiumRequests: 1 },
    }]);
    const records = {
      run: f.store.run(f.run.id), pass: f.store.additionalPasses(f.run.id), sessions: f.store.sessions(f.run.id),
      costs: f.store.costCheckpoints(f.run.id), activity: f.store.activity(f.run.id, 100),
      effect: f.effects.find(f.run.id, 'post_comment', 'mention:additional-pass:1'),
    };
    expect(JSON.stringify(records)).not.toContain(providerError);
    await githubConflicts(f.ctx());
    expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
    f.ports.state.checkRuns.set(head, [{ name: 'test', status: 'completed', conclusion: 'success', url: null }]);
    await githubConflicts(f.ctx());
    expect(f.store.run(f.run.id)).toMatchObject({ state: 'ready_for_review', pull: { headSha: head } });
    expect(f.store.pieces(f.run.id)).toEqual(pieces);
  },
);

it('fails locally after the task take-up deadline without reopening piece work', async () => {
  const f = fixture();
  f.store.updateConflictStage(f.run.id, { testMergeBaseSha: null, testMergeSha: null });
  const pieces = f.store.pieces(f.run.id);
  await githubAdditionalPass(f.ctx());
  f.clock.now += takeUpMs;
  await githubAdditionalPass(f.ctx());
  expect(f.store.additionalPasses(f.run.id)[0]).toMatchObject({ state: 'failed', outcome: 'failed' });
  expect(f.store.run(f.run.id)?.state).toBe('ready_for_review');
  expect(f.store.pieces(f.run.id)).toEqual(pieces);
});

it('revalidates a moved head even when no session takes up the request before timeout', async () => {
  const f = fixture();
  await githubAdditionalPass(f.ctx());
  f.clock.now += takeUpMs;
  const head = f.ports.copilot.commit(f.pull.number, { 'src/change.ts': 'changed before timeout' });
  await githubAdditionalPass(f.ctx());
  expect(f.store.additionalPasses(f.run.id)[0]).toMatchObject({ state: 'failed', outcome: 'failed' });
  expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
  expect(f.store.conflictStage(f.run.id)).toMatchObject({
    outcome: 'running', expectedHeadSha: head, testMergeBaseSha: null, testMergeSha: null,
  });
  await githubConflicts(f.ctx());
  expect(f.store.run(f.run.id)).toMatchObject({ state: 'ready_for_review', pull: { headSha: head } });
});

it.each([false, true])('settles the active pass when its pull closes, merged=%s', async (merged) => {
  const f = fixture();
  await githubAdditionalPass(f.ctx());
  Object.assign(f.pull, { state: 'closed', merged });
  await githubAdditionalPass(f.ctx());
  expect(f.store.additionalPasses(f.run.id)[0]).toMatchObject({ state: 'failed', outcome: 'failed' });
  expect(f.store.activeSession(f.run.id, 'additional_pass', null)).toBeUndefined();
  expect(f.store.run(f.run.id)?.state).toBe(merged ? 'completed' : 'needs_attention');
});

it.each([false, true])('atomically settles a closed pull and pass across interruption, merged=%s', async (merged) => {
  const f = fixture();
  await githubAdditionalPass(f.ctx());
  const row = f.store.activeSession(f.run.id, 'additional_pass', null)!;
  Object.assign(f.pull, { state: 'closed', merged });
  const failure = vi.spyOn(f.store, 'updateAdditionalPass').mockImplementationOnce(() => { throw new Error('interrupted'); });
  await expect(watchPull(f.ctx())).rejects.toThrow('interrupted');
  failure.mockRestore();
  expect(f.store.run(f.run.id)?.state).toBe('ready_for_review');
  expect(f.store.activeAdditionalPass(f.run.id)?.state).toBe('running');
  expect(f.store.activeSession(f.run.id, 'additional_pass', null)?.id).toBe(row.id);

  const restarted = f.restart();
  await watchPull(restarted.ctx());
  expect(restarted.store.run(f.run.id)?.state).toBe(merged ? 'completed' : 'needs_attention');
  expect(restarted.store.activeAdditionalPass(f.run.id)).toBeUndefined();
  expect(restarted.store.additionalPasses(f.run.id)[0]).toMatchObject({ state: 'failed', outcome: 'failed' });
  expect(restarted.store.sessions(f.run.id).every(({ active }) => !active)).toBe(true);
});

it('cleans stranded rows when observing an already-held closed pull', async () => {
  const f = fixture();
  await githubAdditionalPass(f.ctx());
  f.store.transition(f.run.id, ['ready_for_review'], 'needs_attention', { attentionCode: 'PULL_CLOSED' });
  f.pull.state = 'closed';
  await watchPull(f.restart().ctx());
  expect(f.store.activeAdditionalPass(f.run.id)).toBeUndefined();
  expect(f.store.sessions(f.run.id).every(({ active }) => !active)).toBe(true);
});
