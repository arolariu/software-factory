import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { migrate } from '../../persistence/migrations.js';
import { createRunEffects } from '../../persistence/run-effects.js';
import { createRunStore } from '../../persistence/run-store.js';
import { createEffectsRunner } from '../effects-runner.js';
import { createFakePorts, seedRun } from '../fake-ports.js';
import type { PhaseContext, WorkModeStrategy } from '../phase.js';
import { runLimits } from '../types.js';
import { reconcileDelayMs } from '../effects-runner.js';
import { githubConflicts } from './conflicts.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const unused = () => Promise.reject(new Error('Unused by the conflict stage.'));

function fixture(conflictResolution: boolean) {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys = ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  const run = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber, taskId } = ports.copilot.openPull({ closes: 42, files: { 'src/a.ts': 'ok' } });
  ports.copilot.task(taskId, 'completed');
  const pull = ports.state.pulls[0]!;
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(run.id, ['planning'], 'working');
  const workMode: WorkModeStrategy = { conflictResolution, start: unused, observe: unused, followUp: unused, retry: unused };
  const runner = createEffectsRunner({ effects, store, now: () => clock.now });
  const ctx = (): PhaseContext => ({
    run: store.run(run.id)!, ports, store, effects: runner, workMode, now: () => clock.now,
    newId: () => 'unused', signal: undefined,
  });
  return { clock, store, effects, runner, run, ports, pull, ctx };
}

it('skips a clean pull request and reaches merge without changing its head', async () => {
  const { store, run, pull, ctx } = fixture(true);
  const originalHead = pull.headSha;

  await githubConflicts(ctx());

  expect(store.run(run.id)).toMatchObject({ state: 'ready_for_review', attentionCode: null });
  expect(pull.headSha).toBe(originalHead);
  expect(pull.draft).toBe(true);
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'skipped', attempts: 0, maxAttempts: runLimits.maxConflictAttempts, expectedHeadSha: originalHead,
    deadlineAt: 1_000_000 + runLimits.conflictStageMs, problemCode: null,
  });
  expect(store.activity(run.id, 10).map(({ label }) => label))
    .toContain('Conflict resolution skipped: no merge conflicts');
});

it('skips clean pull requests without repair even on a different target or manual recheck', async () => {
  for (const change of [{ baseRef: 'release' }, { headRepoId: 'other' }, {}]) {
    const { store, run, pull, ctx } = fixture(true);
    Object.assign(pull, change);
    store.startConflictStage(run.id, pull.headSha);
    store.resetConflictStage(run.id, pull.headSha, true);
    await githubConflicts(ctx());
    expect(store.run(run.id)?.state).toBe('ready_for_review');
    expect(store.conflictStage(run.id)?.outcome).toBe('skipped');
  }
});

it('automatically enters the resolving stage for a conflicted pull request', async () => {
  const { store, run, ports, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });

  await githubConflicts(ctx());

  expect(store.run(run.id)).toMatchObject({ state: 'resolving_conflicts', attentionCode: null });
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'running', attempts: 1, expectedBaseSha: 'base-main', problemCode: null,
  });
  expect(pull.draft).toBe(true);
  expect(ports.state.comments.at(-1)?.body).toContain('@copilot Resolve the merge conflict');
});

it('resolves a conflicted pull request after the agent pushes a marker-free mergeable head', async () => {
  const { clock, store, run, ports, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.newTask(pull.number, 'in_progress');
  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.commit(pull.number, { 'src/a.ts': 'merged\n' });
  ports.copilot.task(ports.state.tasks.at(-1)!.id, 'completed');
  Object.assign(pull, { mergeable: true, mergeableState: 'clean' });

  await githubConflicts(ctx());

  expect(store.run(run.id)).toMatchObject({ state: 'ready_for_review', attentionCode: null });
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'resolved', attempts: 1, expectedHeadSha: pull.headSha, problemCode: null,
  });
});

it('times out if the final pull request read completes after the validation deadline', async () => {
  const { clock, store, run, ports, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.newTask(pull.number, 'in_progress');
  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.commit(pull.number, { 'src/a.ts': 'merged\n' });
  ports.copilot.task(ports.state.tasks.at(-1)!.id, 'completed');
  Object.assign(pull, { mergeable: true, mergeableState: 'clean' });

  const readPull = ports.github.pull;
  let reads = 0;
  vi.spyOn(ports.github, 'pull').mockImplementation(async (number) => {
    const result = await readPull(number);
    if (++reads === 2) clock.now = store.conflictStage(run.id)!.deadlineAt;
    return result;
  });
  await githubConflicts(ctx());

  expect(reads).toBe(2);
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT' });
  expect(store.conflictStage(run.id)).toMatchObject({ outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_TIMEOUT' });
});

it('retries failed resolver sessions up to the copied attempt limit', async () => {
  const { clock, store, run, ports, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
  await githubConflicts(ctx());
  for (let attempt = 1; attempt <= runLimits.maxConflictAttempts; attempt += 1) {
    if (attempt > 1) await githubConflicts(ctx());
    clock.now += 1_000;
    ports.copilot.newTask(pull.number, 'failed');
    await githubConflicts(ctx());
    expect(store.conflictStage(run.id)?.attempts).toBe(attempt);
  }

  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_FAILED' });
  expect(store.conflictStage(run.id)).toMatchObject({ outcome: 'failed', attempts: runLimits.maxConflictAttempts });
  expect(ports.state.comments.filter(({ body }) => body.includes('Resolve the merge conflict'))).toHaveLength(3);
  expect(store.activity(run.id, 50).map(({ label }) => label)).toContain('Conflict resolver session failed');
});

it('fails closed when a resolved head contains conflict markers', async () => {
  const { clock, store, run, ports, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.newTask(pull.number, 'in_progress');
  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.commit(pull.number, { 'src/a.ts': '<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n' });
  ports.copilot.task(ports.state.tasks.at(-1)!.id, 'completed');
  Object.assign(pull, { mergeable: true, mergeableState: 'clean' });
  await githubConflicts(ctx());

  expect(store.run(run.id)?.state).toBe('resolving_conflicts');
  expect(store.conflictStage(run.id)).toMatchObject({ attempts: 1, problemCode: null });
  expect(ports.state.pulls[0]?.headSha).toContain('commit-');
});

it('allows Markdown heading underlines but rejects longer conflict markers', async () => {
  for (const [content, expected] of [
    ['Heading\n=======\n', 'ready_for_review'],
    ['<<<<<<<< ours\nx\n========\ny\n>>>>>>>> theirs\n', 'resolving_conflicts'],
  ] as const) {
    const { clock, store, run, ports, pull, ctx } = fixture(true);
    Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
    await githubConflicts(ctx());
    clock.now += 1_000;
    ports.copilot.newTask(pull.number, 'in_progress');
    await githubConflicts(ctx());
    clock.now += 1_000;
    ports.copilot.commit(pull.number, { 'src/a.ts': content });
    ports.copilot.task(ports.state.tasks.at(-1)!.id, 'completed');
    Object.assign(pull, { mergeable: true, mergeableState: 'clean' });

    await githubConflicts(ctx());
    expect(store.run(run.id)?.state).toBe(expected);
  }
});

it('halts when marker evidence cannot be scanned completely', async () => {
  const { clock, store, run, ports, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.newTask(pull.number, 'in_progress');
  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.commit(pull.number, { 'src/a.ts': 'merged' });
  ports.copilot.task(ports.state.tasks.at(-1)!.id, 'completed');
  Object.assign(pull, { mergeable: true, mergeableState: 'clean', complete: false });
  await githubConflicts(ctx());

  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_MARKER_SCAN_INCOMPLETE' });
  expect(store.conflictStage(run.id)).toMatchObject({ outcome: 'failed' });
});

it('retries a lost resolver request by reconciling its marker without duplicating it', async () => {
  const { clock, store, run, ports, pull, ctx, runner } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
  ports.fault('github.createComment', 'lose');
  await githubConflicts(ctx());
  expect(ports.state.comments).toHaveLength(1);

  clock.now += reconcileDelayMs;
  await runner.settle(ctx());
  await githubConflicts(ctx());

  expect(ports.state.comments).toHaveLength(1);
  expect(store.conflictStage(run.id)).toMatchObject({ outcome: 'running', attempts: 1 });
});

it('retries a rate-limited resolver request under the same attempt', async () => {
  const { store, run, ports, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
  ports.fault('github.createComment', 'rate_limit');
  await githubConflicts(ctx());
  expect(ports.state.comments).toHaveLength(0);

  await githubConflicts(ctx());

  expect(ports.state.comments).toHaveLength(1);
  expect(store.conflictStage(run.id)).toMatchObject({ outcome: 'running', attempts: 1 });
});

it('keeps a prepared final attempt while another session is running and posts its reserved SHAs', async () => {
  const { clock, store, run, ports, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, { attempts: 2 });
  const originalHead = pull.headSha;
  clock.now += 1_000;
  const busy = ports.copilot.newTask(pull.number, 'in_progress');

  await githubConflicts(ctx());
  expect(store.conflictStage(run.id)?.attempts).toBe(3);
  expect(ports.state.comments).toHaveLength(0);
  ports.state.branchHeads.set('main', 'new-base');
  ports.copilot.commit(pull.number, { 'src/a.ts': 'changed' });
  clock.now += 1_000;
  ports.copilot.task(busy, 'completed');
  await githubConflicts(ctx());

  expect(store.conflictStage(run.id)).toMatchObject({ outcome: 'running', attempts: 3 });
  expect(ports.state.comments.at(-1)?.body).toContain(`head \`${originalHead}\``);
  expect(ports.state.comments.at(-1)?.body).toContain('`main` at `base-main`');
});

it('requires a resolved base, passing checks, and current mergeability before completion', async () => {
  const { clock, store, run, ports, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.newTask(pull.number, 'in_progress');
  await githubConflicts(ctx());
  clock.now += 1_000;
  const head = ports.copilot.commit(pull.number, { 'src/a.ts': 'merged' });
  ports.copilot.task(ports.state.tasks.at(-1)!.id, 'completed');
  ports.state.ancestry.set(head, new Set());
  Object.assign(pull, { mergeable: true, mergeableState: 'clean' });

  await githubConflicts(ctx());
  expect(store.conflictStage(run.id)?.attempts).toBe(1);
  expect(store.run(run.id)?.state).toBe('resolving_conflicts');

  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.newTask(pull.number, 'in_progress');
  await githubConflicts(ctx());
  clock.now += 1_000;
  const checkedHead = ports.copilot.commit(pull.number, { 'src/a.ts': 'merged again' });
  ports.state.ancestry.get(checkedHead)?.add('base-main');
  ports.copilot.task(ports.state.tasks.at(-1)!.id, 'completed');
  ports.state.checkRuns.set(checkedHead, [
    { name: 'test', status: 'completed', conclusion: 'failure', url: null },
  ]);
  await githubConflicts(ctx());

  expect(store.conflictStage(run.id)?.attempts).toBe(2);
  expect(store.run(run.id)?.state).toBe('resolving_conflicts');
});

it('does not rescan changed files while checks are pending', async () => {
  const { clock, ports, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.newTask(pull.number, 'in_progress');
  await githubConflicts(ctx());
  clock.now += 1_000;
  const head = ports.copilot.commit(pull.number, { 'src/a.ts': 'merged' });
  ports.copilot.task(ports.state.tasks.at(-1)!.id, 'completed');
  Object.assign(pull, { mergeable: true, mergeableState: 'clean' });
  ports.state.checkRuns.set(head, [{ name: 'test', status: 'in_progress', conclusion: null, url: null }]);

  await githubConflicts(ctx());
  await githubConflicts(ctx());

  expect(ports.calls.filter((call) => call === 'github.fileForScan')).toHaveLength(0);
});

it('manual recheck validates a max-attempt clean head without posting a fourth resolver request', async () => {
  const { store, run, ports, pull, ctx } = fixture(true);
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, {
    outcome: 'running', attempts: runLimits.maxConflictAttempts, expectedBaseSha: null, manualRecheck: true,
  });
  store.transition(run.id, ['working'], 'resolving_conflicts');

  await githubConflicts(ctx());

  expect(store.run(run.id)?.state).toBe('ready_for_review');
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'resolved', attempts: runLimits.maxConflictAttempts, expectedBaseSha: 'base-main',
  });
  expect(ports.state.comments).toHaveLength(0);
});

it('counts a dirty stale-head revalidation as a new resolver attempt', async () => {
  const { store, run, ports, pull, ctx } = fixture(true);
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, {
    outcome: 'resolved', attempts: 2, expectedBaseSha: 'old-base', expectedHeadSha: pull.headSha,
  });
  const changedHead = ports.copilot.commit(pull.number, { 'src/a.ts': 'new changes' });
  store.resetConflictStage(run.id, changedHead, true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });

  await githubConflicts(ctx());

  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'running', attempts: 3, expectedBaseSha: 'base-main', expectedHeadSha: changedHead,
  });
  expect(ports.state.comments.filter(({ body }) => body.includes('Resolve the merge conflict'))).toHaveLength(1);
});

it('fails clearly when the bound runtime has no conflict-resolution capability', async () => {
  const { store, run, pull, ctx } = fixture(false);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });

  await githubConflicts(ctx());

  expect(store.run(run.id)).toMatchObject({
    state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_UNAVAILABLE',
    attentionNote: 'This runtime cannot resolve merge conflicts automatically. Resolve the pull request on GitHub.',
  });
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_UNAVAILABLE',
  });
});

it('waits on indeterminate mergeability without posting a resolver until the copied deadline', async () => {
  const { clock, store, run, ports, pull, ctx } = fixture(false);
  Object.assign(pull, { mergeable: null, mergeableState: 'unknown' });

  await githubConflicts(ctx());
  expect(store.run(run.id)?.state).toBe('resolving_conflicts');
  expect(store.conflictStage(run.id)?.outcome).toBe('running');
  expect(ports.state.comments).toHaveLength(0);

  clock.now = store.conflictStage(run.id)!.deadlineAt;
  const newerHead = 'commit-after-conflict-check';
  pull.headSha = newerHead;
  await githubConflicts(ctx());

  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT' });
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_TIMEOUT', expectedHeadSha: newerHead,
  });
  expect(ports.state.comments).toHaveLength(0);
});

it('follows an active resolver even when the pull request is temporarily clean', async () => {
  const { clock, store, run, ports, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });
  await githubConflicts(ctx());
  clock.now += 1_000;
  ports.copilot.newTask(pull.number, 'in_progress');
  Object.assign(pull, { mergeable: true, mergeableState: 'clean' });

  await githubConflicts(ctx());

  expect(store.run(run.id)?.state).toBe('resolving_conflicts');
  expect(store.conflictStage(run.id)?.outcome).toBe('running');
  expect(store.activeSession(run.id, 'resolver', null)?.active).toBe(true);
});

it('does not treat a conflict on an unsupported target branch as resolvable', async () => {
  const { store, run, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty', baseRef: 'release' });

  await githubConflicts(ctx());

  expect(store.run(run.id)?.attentionCode).toBe('CONFLICT_TARGET_UNSUPPORTED');
  expect(store.conflictStage(run.id)?.outcome).toBe('failed');
});
