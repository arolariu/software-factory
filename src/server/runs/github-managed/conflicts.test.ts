import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { migrate } from '../../persistence/migrations.js';
import { createRunEffects } from '../../persistence/run-effects.js';
import { createRunStore } from '../../persistence/run-store.js';
import { createEffectsRunner } from '../effects-runner.js';
import { createFakePorts, seedRun } from '../fake-ports.js';
import type { PhaseContext, WorkModeStrategy } from '../phase.js';
import { runLimits } from '../types.js';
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
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'src/a.ts': 'ok' } });
  const pull = ports.state.pulls[0]!;
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(run.id, ['planning'], 'working');
  const workMode: WorkModeStrategy = { conflictResolution, start: unused, observe: unused, followUp: unused, retry: unused };
  const runner = createEffectsRunner({ effects, store, now: () => clock.now });
  const ctx = (): PhaseContext => ({
    run: store.run(run.id)!, ports, store, effects: runner, workMode, now: () => clock.now,
    newId: () => 'unused', signal: undefined,
  });
  return { clock, store, run, ports, pull, ctx };
}

it('skips a clean pull request and reaches merge without changing its head', async () => {
  const { store, run, pull, ctx } = fixture(true);
  const originalHead = pull.headSha;

  await githubConflicts(ctx());

  expect(store.run(run.id)).toMatchObject({ state: 'ready_for_review', attentionCode: null });
  expect(pull.headSha).toBe(originalHead);
  expect(pull.draft).toBe(false);
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'skipped', attempts: 0, maxAttempts: runLimits.maxConflictAttempts, expectedHeadSha: originalHead,
    deadlineAt: 1_000_000 + runLimits.conflictStageMs, problemCode: null,
  });
  expect(store.activity(run.id, 10).map(({ label }) => label))
    .toContain('Conflict resolution skipped: no merge conflicts');
});

it('automatically enters the resolving stage for a conflicted pull request', async () => {
  const { store, run, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });

  await githubConflicts(ctx());

  expect(store.run(run.id)).toMatchObject({ state: 'resolving_conflicts', attentionCode: null });
  expect(store.conflictStage(run.id)).toMatchObject({ outcome: 'running', attempts: 0, problemCode: null });
  expect(pull.draft).toBe(true);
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

it('waits on indeterminate mergeability until the copied deadline, then fails safely', async () => {
  const { clock, store, run, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: null, mergeableState: 'unknown' });

  await githubConflicts(ctx());
  expect(store.run(run.id)?.state).toBe('resolving_conflicts');
  expect(store.conflictStage(run.id)?.outcome).toBe('running');

  clock.now = store.conflictStage(run.id)!.deadlineAt;
  const newerHead = 'commit-after-conflict-check';
  pull.headSha = newerHead;
  await githubConflicts(ctx());

  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT' });
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_TIMEOUT', expectedHeadSha: newerHead,
  });
});

it('does not treat a conflict on an unsupported target branch as resolvable', async () => {
  const { store, run, pull, ctx } = fixture(true);
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty', baseRef: 'release' });

  await githubConflicts(ctx());

  expect(store.run(run.id)?.attentionCode).toBe('CONFLICT_TARGET_UNSUPPORTED');
  expect(store.conflictStage(run.id)?.outcome).toBe('failed');
});
