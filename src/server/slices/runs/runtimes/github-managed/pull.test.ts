import type SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { openMigratedTestDb } from '../../../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from '../../store/run-effects.js';
import type { RunPatch } from '../../store/row-mappers.js';
import { createRunStore } from '../../store/store.js';
import { createEffectsRunner } from '../../effects-runner.js';
import { createFakePorts, fakeBaseMainSha, seedRun, planOf } from '../../fake-ports.test-helper.js';
import type { PhaseContext } from '../../phase.js';
import type { Plan, PullInfo, RunState } from '../../types.js';
import { autoModel, reserve } from './mentions.js';
import { githubConflicts } from './conflicts.js';
import { githubWatch, recordHead, watchPull } from './pull.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const plan: Plan = planOf({
  summary: 'Stream rows, then page them.',
  pieces: [{ id: 'p1', title: 'Stream rows', scope: 'Yield rows one at a time.', acceptanceChecks: ['Memory stays flat'], dependsOn: [] }],
});

// A GitHub-managed run with the plan's pieces, still planning.
function fixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store, { workMode: 'github_managed' });
  store.createPieces(run.id, plan);
  const runner = createEffectsRunner({ effects: createRunEffects(db, now), store, now });
  const ctx = (): PhaseContext =>
    ({ run: store.run(run.id)!, ports, store, effects: runner, now, newId: () => 'unused', signal: undefined });
  // Copilot opens its draft pull request #43 for the planner, and the run records it. The developer acts on what this returns.
  function open() {
    ports.copilot.openPull({ closes: 42, files: { 'docs/plans/issue-42/plan.md': '# Plan' } });
    const pull = ports.state.pulls[0]!;
    store.setPull(run.id, { number: pull.number, url: pull.url, headSha: pull.headSha });
    return pull;
  }
  const to = (state: RunState, patch: RunPatch = {}) => store.transition(run.id, [store.run(run.id)!.state], state, patch);
  // The row of an implement request on the run's pull request.
  const request = () => reserve(ctx(), {
    role: 'implementer', pieceId: 'p1', subject: 'mention:implement:p1:1', model: autoModel, headSha: store.run(run.id)!.pull!.headSha,
  });
  return { clock, ports, run, store, ctx, open, to, request };
}

it('records a legacy run PR tip without inferring a launch commit or rewriting unchanged evidence', async () => {
  const { clock, store, run, ctx, open } = fixture();
  const pull = open();
  await watchPull(ctx());
  expect(store.run(run.id)?.planningBase).toBeUndefined();
  pull.baseSha = fakeBaseMainSha;
  await watchPull(ctx());
  const observed = store.run(run.id)!;
  expect(observed.planningBase).toMatchObject({
    quality: 'unverified', sha: null, verifiedAt: null,
    pullBase: { source: 'github_pr_base', branch: 'main', sha: fakeBaseMainSha, verifiedAt: clock.now },
  });
  clock.now += 1_000;
  await watchPull(ctx());
  expect(store.run(run.id)?.snapshotVersion).toEqual(observed.snapshotVersion);
  const notes = () => store.activity(run.id, 50).filter(({ label }) => label === 'Observed GitHub pull request base').length;
  expect(notes()).toBe(1);
  pull.baseSha = 'c'.repeat(40);
  await watchPull(ctx());
  expect(store.run(run.id)?.planningBase?.pullBase).toMatchObject({ sha: 'c'.repeat(40), verifiedAt: clock.now });
  expect(notes()).toBe(1);
  Object.assign(pull, { baseRef: 'stable', state: 'closed', merged: true });
  await watchPull(ctx());
  expect(store.run(run.id)?.planningBase?.pullBase).toMatchObject({ branch: 'stable', verifiedAt: clock.now });
  expect(notes()).toBe(2);
});

it('completes the run when its pull request is merged', async () => {
  const { ctx, run, store, open, to, request } = fixture();
  const pull = open();
  to('working');
  const row = request();
  Object.assign(pull, { state: 'closed', merged: true });
  expect(await watchPull(ctx())).toEqual({ status: 'settled', merged: true });
  expect(store.run(run.id)).toMatchObject({ state: 'completed', resumeState: null, attentionCode: null, attentionNote: null });
  expect(store.sessions(run.id)).toEqual([{ ...row, active: false, pendingTurnId: null }]);

  // A run awaiting approval completes too, and so does one held while a piece is blocked, which loses its attention code.
  for (const [state, attentionCode] of [['awaiting_approval', null], ['needs_attention', 'PIECES_BLOCKED']] as const) {
    const other = fixture();
    Object.assign(other.open(), { state: 'closed', merged: true });
    other.to(state, { attentionCode });
    await githubWatch(other.ctx());
    expect(other.store.run(other.run.id)).toMatchObject({ state: 'completed', attentionCode: null, attentionNote: null });
  }
});

it('holds a merged frontend pull until its evidence is corrected', async () => {
  const { ctx, ports, run, store, open, to } = fixture();
  const pull = open();
  ports.state.issues[0]!.labels = ['frontend'];
  to('working');
  Object.assign(pull, { state: 'closed', merged: true });
  await watchPull(ctx());
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  pull.body = '## Before and after\n![Before: old view](https://example.test/old.png)\n' +
    '![After: new view](https://example.test/new.png)';
  await watchPull(ctx());
  expect(store.run(run.id)?.state).toBe('completed');
});

it('holds an externally merged frontend pull while planning awaits approval', async () => {
  const { ctx, ports, run, store, open, to } = fixture();
  const pull = open();
  ports.state.issues[0]!.labels = ['ux'];
  to('awaiting_approval');
  Object.assign(pull, { state: 'closed', merged: true });
  await watchPull(ctx());
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
});

it('restarts conflict resolution when a ready pull request develops conflicts', async () => {
  const { ctx, run, store, open, to } = fixture();
  const pull = open();
  to('ready_for_review');
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, { outcome: 'skipped' });
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });

  await githubWatch(ctx());

  expect(store.run(run.id)?.state).toBe('resolving_conflicts');
  expect(store.conflictStage(run.id)).toMatchObject({ outcome: 'running', expectedHeadSha: pull.headSha });
});

it('holds the run once when its pull request is closed', async () => {
  const { clock, ctx, run, store, open, to, request } = fixture();
  const pull = open();
  to('working');
  const row = request();
  pull.state = 'closed';
  expect(await watchPull(ctx())).toEqual({ status: 'settled', merged: false });
  const held = store.run(run.id)!;
  expect(held).toMatchObject({ state: 'needs_attention', resumeState: 'working', attentionCode: 'PULL_CLOSED', attentionNote: null });
  expect(store.sessions(run.id)).toEqual([{ ...row, active: false, pendingTurnId: null }]);
  const activity = store.activity(run.id, 50);
  expect(activity[0]).toMatchObject({ kind: 'state', label: 'Needs attention' });

  clock.now += 30_000;
  expect(await watchPull(ctx())).toEqual({ status: 'settled', merged: false });
  expect(store.run(run.id)).toEqual(held);
  expect(store.activity(run.id, 50)).toEqual(activity);

  // A run held for another reason is held for its closed pull request instead, without the other reason's note.
  const other = fixture();
  Object.assign(other.open(), { state: 'closed' });
  other.to('needs_attention', { attentionCode: 'PLAN_INVALID', attentionNote: 'The plan has no summary.' });
  await githubWatch(other.ctx());
  expect(other.store.run(other.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PULL_CLOSED', attentionNote: null });
});

it('holds the run when GitHub no longer returns its pull request, but not when the read fails', async () => {
  const { ctx, ports, run, store, open, to } = fixture();
  open();
  to('working');
  ports.fault('github.pull', 'lose');
  await expect(watchPull(ctx())).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(store.run(run.id)?.state).toBe('working');

  ports.state.pulls.splice(0);
  expect(await watchPull(ctx())).toEqual({ status: 'settled', merged: false });
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PULL_CLOSED', attentionNote: null });
});

it('leaves a stopping run to Stop', async () => {
  const { ctx, run, store, open, to, request } = fixture();
  const pull = open();
  to('working');
  const row = request();
  to('stopping');
  for (const merged of [false, true]) {
    Object.assign(pull, { state: 'closed', merged });
    expect(await watchPull(ctx())).toEqual({ status: 'settled', merged });
    expect(store.run(run.id)?.state).toBe('stopping');
    expect(store.sessions(run.id)).toEqual([row]);
  }
});

it('reopens conflict resolution when a ready pull request becomes conflicted', async () => {
  const { clock, ctx, run, store, open, to } = fixture();
  const pull = open();
  to('ready_for_review');
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, { outcome: 'skipped', expectedHeadSha: pull.headSha });
  Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });

  await githubWatch(ctx());

  expect(store.run(run.id)).toMatchObject({
    state: 'resolving_conflicts', attentionCode: null, attentionNote: null, nextPollAt: clock.now,
  });
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'running', attempts: 0, expectedBaseSha: null, expectedHeadSha: pull.headSha, manualRecheck: true,
  });
});

it.each([
  { mergeable: true, mergeableState: 'clean', state: 'ready_for_review', outcome: 'skipped' },
  { mergeable: false, mergeableState: 'dirty', state: 'resolving_conflicts', outcome: 'running' },
  { mergeable: null, mergeableState: 'unknown', state: 'resolving_conflicts', outcome: 'running' },
] as const)(
  'initializes a missing ready-stage record from $mergeableState mergeability',
  async ({ mergeable, mergeableState, state, outcome }) => {
    const { ctx, run, store, open, to } = fixture();
    const pull = open();
    to('ready_for_review');
    Object.assign(pull, { mergeable, mergeableState });

    await githubWatch(ctx());

    expect(store.run(run.id)?.state).toBe(state);
    expect(store.conflictStage(run.id)).toMatchObject({
      outcome, attempts: 0, expectedHeadSha: pull.headSha, manualRecheck: false,
    });
  },
);

it('revalidates a missing stage when the clean live pull head changed', async () => {
  const { ctx, run, store, ports, open, to } = fixture();
  const pull = open();
  const reviewedHead = pull.headSha;
  to('ready_for_review');
  const replacementHead = ports.copilot.commit(pull.number, { 'src/a.ts': 'replacement\n' });
  ports.state.ancestry.set(replacementHead, new Set([fakeBaseMainSha]));

  await githubWatch(ctx());
  expect(store.run(run.id)).toMatchObject({
    state: 'resolving_conflicts',
    pull: { headSha: reviewedHead },
  });
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'running', attempts: 0, expectedHeadSha: replacementHead, manualRecheck: true,
  });

  await githubConflicts(ctx());
  expect(store.run(run.id)?.state).toBe('resolving_conflicts');
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'running', attempts: 1, expectedHeadSha: replacementHead, manualRecheck: false,
  });
});

it('revalidates a ready pull request while GitHub mergeability is indeterminate', async () => {
  const { ctx, run, store, open, to } = fixture();
  const pull = open();
  to('ready_for_review');
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, {
    outcome: 'resolved', attempts: 1, expectedBaseSha: fakeBaseMainSha, expectedHeadSha: pull.headSha,
  });
  Object.assign(pull, { mergeable: null, mergeableState: 'unknown' });

  await githubWatch(ctx());

  expect(store.run(run.id)?.state).toBe('resolving_conflicts');
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'running', attempts: 1, expectedBaseSha: fakeBaseMainSha, expectedHeadSha: pull.headSha, manualRecheck: true,
  });
});

it('reports no pull request before the planner opens one, and the open one after', async () => {
  const { ctx, ports, run, store, open } = fixture();
  expect(await watchPull(ctx())).toEqual({ status: 'none' });
  expect(ports.calls).toEqual([]);

  const first = open().headSha;
  const pull: PullInfo = {
    number: 43, url: 'https://github.com/org/repo/pull/43', headSha: first, headRef: 'copilot/pull-43', headRepoId: '7',
    baseRef: 'main', state: 'open', merged: false, draft: true, mergeable: true, mergeableState: 'clean',
    authorLogin: 'Copilot',
  };
  expect(await watchPull(ctx())).toEqual({ status: 'open', pull });
  pull.draft = false;
  ports.state.pulls[0]!.draft = false;
  expect(await watchPull(ctx())).toEqual({ status: 'open', pull });
  expect(store.run(run.id)?.pull).toMatchObject({ headSha: first, draft: false });

  // The watch reports Copilot's later commits, and the run records a head only when a phase acts on it.
  const head = ports.copilot.commit(43, { 'src/rows.ts': 'export const rows = [];' });
  expect(await watchPull(ctx())).toEqual({ status: 'open', pull: { ...pull, headSha: head } });
  expect(store.run(run.id)?.pull).toEqual({ number: 43, url: pull.url, headSha: first, draft: false });
  recordHead(ctx(), { ...pull, headSha: head });
  expect(store.run(run.id)).toMatchObject({
    state: 'planning', pull: { number: 43, url: pull.url, headSha: head, draft: false },
  });
});

it('holds an open ready_for_review frontend pull when visual evidence is invalid', async () => {
  const { ctx, ports, run, store, open, to } = fixture();
  open();
  ports.state.issues[0]!.labels = ['frontend'];
  to('ready_for_review');

  await githubWatch(ctx());

  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
});

it('leaves a ready_for_review pull alone when its conflict stage is neither skipped nor resolved', async () => {
  const { ctx, run, store, open, to } = fixture();
  const pull = open();
  to('ready_for_review');
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, { outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED' });

  await githubWatch(ctx());

  expect(store.run(run.id)?.state).toBe('ready_for_review');
  expect(store.conflictStage(run.id)?.outcome).toBe('failed');
});
