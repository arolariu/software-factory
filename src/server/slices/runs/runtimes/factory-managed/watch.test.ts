import { join, resolve } from 'node:path';
import SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../../../core/persistence/migrations.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore, type RunPatch } from '../../store/store.js';
import { createEffectsRunner } from '../../effects-runner.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from '../../fake-ports.js';
import type { PhaseContext, WorkModeStrategy } from '../../phase.js';
import type { Plan, PullInfo, RunPorts, RunState } from '../../types.js';
import {
  effectivePhaseCtx,
  recordLocalHead,
  retainOrCleanupWorkspace,
  workspaceRetentionMs,
  type LocalPhaseContext,
} from './context.js';
import { toPullRequestHostPort } from './host-port.js';
import type { LocalSessionSupervisor } from './sessions/supervisor.js';
import { factoryWatch, watchLocalPull } from './watch.js';
import { runBranchName, type GitWorkspacePort } from './workspace/workspace.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

const plan: Plan = {
  summary: 'Stream rows, then page them.',
  pieces: [{ id: 'p1', title: 'Stream rows', scope: 'Yield rows one at a time.', acceptanceChecks: ['Memory stays flat'], dependsOn: [] }],
};

const forbiddenCall = (name: string) => () => {
  throw new Error(`FORBIDDEN_GITHUB_CODING_AGENT_CALL: ${name}`);
};

function createStrictPorts(fakePorts: ReturnType<typeof createFakePorts>): RunPorts {
  const host = toPullRequestHostPort(fakePorts.github);
  return {
    github: {
      ...host,
      viewer: forbiddenCall('github.viewer'),
      repository: forbiddenCall('github.repository'),
      createIssue: forbiddenCall('github.createIssue'),
      findIssueByMarker: forbiddenCall('github.findIssueByMarker'),
      addSubIssue: forbiddenCall('github.addSubIssue'),
      subIssueIds: forbiddenCall('github.subIssueIds'),
      addBlockedBy: forbiddenCall('github.addBlockedBy'),
      blockedByIds: forbiddenCall('github.blockedByIds'),
      createComment: forbiddenCall('github.createComment'),
      findCommentByMarker: forbiddenCall('github.findCommentByMarker'),
      assignCopilot: forbiddenCall('github.assignCopilot'),
      unassignCopilot: forbiddenCall('github.unassignCopilot'),
      copilotAssignable: forbiddenCall('github.copilotAssignable'),
      requestCopilotReview: forbiddenCall('github.requestCopilotReview'),
      observeCopilotReview: forbiddenCall('github.observeCopilotReview'),
      closingIssueNumbers: forbiddenCall('github.closingIssueNumbers'),
      fileAt: forbiddenCall('github.fileAt'),
      fileForScan: forbiddenCall('github.fileForScan'),
      previewPullFile: forbiddenCall('github.previewPullFile'),
      compare: forbiddenCall('github.compare'),
      installationPermissions: forbiddenCall('github.installationPermissions'),
    },
    tasks: {
      task: forbiddenCall('tasks.task'),
      tasksSince: forbiddenCall('tasks.tasksSince'),
    },
    sessions: {
      start: forbiddenCall('sessions.start'),
      send: forbiddenCall('sessions.send'),
      readTurn: forbiddenCall('sessions.readTurn'),
      readUsage: forbiddenCall('sessions.readUsage'),
    },
  };
}

const unusedWorkMode: WorkModeStrategy = {
  start: forbiddenCall('workMode.start'),
  observe: forbiddenCall('workMode.observe'),
  followUp: forbiddenCall('workMode.followUp'),
  retry: forbiddenCall('workMode.retry'),
};

it('observes manual integration on the reviewed ref before reading a possibly deleted branch', async () => {
  const f = fixture();
  const pull = f.open();
  f.to('ready_for_review');
  f.store.startConflictStage(f.run.id, pull.headSha);
  f.store.updateConflictStage(f.run.id, { outcome: 'skipped', expectedBaseSha: fakeBaseMainSha });
  const ctx = f.ctx();
  ctx.phaseCtx.ports.github.reviewedMerge = {
    pin: async () => {}, merge: forbiddenCall('merge'),
    async observe(number, base, head) {
      if (number === pull.number && base === fakeBaseMainSha && head === pull.headSha) {
        pull.state = 'closed';
        pull.merged = true;
      }
    },
  };
  await factoryWatch(ctx);
  expect(f.store.run(f.run.id)?.state).toBe('completed');
});

function fixture(options: { withWorkspace?: boolean; visualEvidenceEnabled?: boolean } = {}) {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const fakePorts = createFakePorts();
  fakePorts.state.now = now;
  const run = seedRun(db, store, { workMode: 'factory_managed' });
  store.createPieces(run.id, plan);
  const runner = createEffectsRunner({ effects: createRunEffects(db, now), store, now });
  const strictPorts = createStrictPorts(fakePorts);
  const workspacesRoot = resolve('test-watch-workspaces');

  const cleanup = vi.fn(async (_workspacePath: string) => undefined);
  const workspace = { cleanup } as unknown as GitWorkspacePort;
  const abortForRun = vi.fn(async (_runId: string) => undefined);
  const supervisor = {
    enqueue: vi.fn(),
    isLive: vi.fn(() => false),
    abortForRun,
    abortAll: vi.fn(async () => undefined),
    recoverInterrupted: vi.fn(() => 0),
  } satisfies LocalSessionSupervisor;

  if (options.withWorkspace !== false) {
    store.upsertWorkspace({
      runId: run.id,
      branchName: runBranchName(run.parentIssueNumber, run.id),
      workspacePath: run.id,
      baseSha: fakeBaseMainSha,
      headSha: fakeBaseMainSha,
      state: 'ready',
    });
  }

  const ctx = (): LocalPhaseContext => {
    const latestRun = store.run(run.id)!;
    const phaseCtx: PhaseContext = {
      run: latestRun,
      ports: strictPorts,
      store,
      effects: runner,
      workMode: unusedWorkMode,
      now,
      newId: () => 'id-1',
      signal: undefined,
      ...(options.visualEvidenceEnabled !== undefined && { visualEvidenceEnabled: options.visualEvidenceEnabled }),
    };
    return {
      run: latestRun,
      host: toPullRequestHostPort(fakePorts.github),
      workspace,
      supervisor,
      store,
      effects: runner,
      phaseCtx,
      visualUploader: null,
      workspacesRoot,
      remoteUrl: 'https://github.com/org/repo.git',
      gitAuth: async () => ({ username: 'x-access-token', token: 'ghs_test' }),
      copilotToken: async () => 'ghu_copilot_test',
      author: { name: 'Software Factory', email: 'factory@example.test' },
      now,
      newId: () => 'id-1',
      ...(options.visualEvidenceEnabled !== undefined && { visualEvidenceEnabled: options.visualEvidenceEnabled }),
    };
  };

  function open() {
    fakePorts.copilot.openPull({ closes: 42, files: { 'docs/plans/issue-42/plan.md': '# Plan' } });
    const pull = fakePorts.state.pulls[0]!;
    store.setPull(run.id, { number: pull.number, url: pull.url, headSha: pull.headSha, draft: pull.draft });
    return pull;
  }

  const to = (state: RunState, patch: RunPatch = {}) =>
    store.transition(run.id, [store.run(run.id)!.state], state, patch);

  const addActiveSession = () => store.addSession({
    runId: run.id,
    pieceId: 'p1',
    role: 'implementer',
    workMode: 'factory_managed',
    model: run.implementer.model,
    reasoningEffort: null,
    sessionId: 'sdk-1',
    headSha: store.run(run.id)!.pull!.headSha,
    pendingTurnId: 'implement_piece',
  });

  return {
    clock,
    fakePorts,
    run,
    store,
    workspacesRoot,
    cleanup,
    abortForRun,
    ctx,
    open,
    to,
    addActiveSession,
  };
}

describe('watchLocalPull', () => {
  it('reports none before a pull request exists and open after, syncing draft without overwriting headSha', async () => {
    const { ctx, fakePorts, run, store, open } = fixture();
    expect(await watchLocalPull(ctx())).toEqual({ status: 'none' });
    expect(fakePorts.calls).toEqual([]);

    const pull = open();
    const firstSha = pull.headSha;
    const expected: PullInfo = {
      number: 43,
      url: 'https://github.com/org/repo/pull/43',
      headSha: firstSha,
      headRef: 'copilot/pull-43',
      headRepoId: '7',
      baseRef: 'main',
      state: 'open',
      merged: false,
      draft: true,
      mergeable: true,
      mergeableState: 'clean',
      authorLogin: 'Copilot',
    };
    expect(await watchLocalPull(ctx())).toEqual({ status: 'open', pull: expected });

    pull.draft = false;
    expect(await watchLocalPull(ctx())).toEqual({ status: 'open', pull: { ...expected, draft: false } });
    expect(store.run(run.id)?.pull).toMatchObject({ headSha: firstSha, draft: false });

    const nextSha = fakePorts.copilot.commit(43, { 'src/rows.ts': 'export const rows = [];' });
    expect(await watchLocalPull(ctx())).toEqual({ status: 'open', pull: { ...expected, draft: false, headSha: nextSha } });
    expect(store.run(run.id)?.pull).toEqual({ number: 43, url: pull.url, headSha: firstSha, draft: false });

    recordLocalHead(ctx(), { ...expected, draft: false, headSha: nextSha });
    expect(store.run(run.id)?.pull).toEqual({ number: 43, url: pull.url, headSha: nextSha, draft: false });
  });

  it('completes the run, retires sessions, aborts supervisor, and cleans up workspace on merge', async () => {
    const { ctx, run, store, open, to, addActiveSession, cleanup, abortForRun, workspacesRoot } = fixture();
    const pull = open();
    to('working');
    const row = addActiveSession();
    Object.assign(pull, { state: 'closed', merged: true });

    expect(await watchLocalPull(ctx())).toEqual({ status: 'settled', merged: true });
    expect(store.run(run.id)).toMatchObject({
      state: 'completed',
      resumeState: null,
      attentionCode: null,
      attentionNote: null,
    });
    expect(store.sessions(run.id)).toEqual([{ ...row, active: false, pendingTurnId: null }]);
    expect(abortForRun).toHaveBeenCalledWith(run.id);
    expect(cleanup).toHaveBeenCalledWith(join(workspacesRoot, run.id));
    expect(store.workspace(run.id)).toMatchObject({ state: 'cleaned', retainUntil: null });

    // Idempotent on second call.
    expect(await watchLocalPull(ctx())).toEqual({ status: 'settled', merged: true });
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('completes the run and keeps the workspace eligible for expired-workspace sweep when cleanup throws on external merge', async () => {
    const { clock, ctx, run, store, open, to, addActiveSession, cleanup, abortForRun } = fixture();
    const pull = open();
    to('working');
    const row = addActiveSession();
    Object.assign(pull, { state: 'closed', merged: true });
    cleanup.mockRejectedValueOnce(new Error('EBUSY: file locked'));

    expect(await watchLocalPull(ctx())).toEqual({ status: 'settled', merged: true });
    expect(store.run(run.id)).toMatchObject({
      state: 'completed',
      resumeState: null,
      attentionCode: null,
      attentionNote: null,
    });
    expect(store.sessions(run.id)).toEqual([{ ...row, active: false, pendingTurnId: null }]);
    expect(abortForRun).toHaveBeenCalledWith(run.id);
    expect(store.workspace(run.id)).toMatchObject({ state: 'retained', retainUntil: clock.now });
    expect(store.expiredWorkspaces(clock.now).map((w) => w.runId)).toContain(run.id);
  });

  it('holds a merged frontend pull with invalid visual evidence, retaining workspace until fixed', async () => {
    const { clock, ctx, fakePorts, run, store, open, to, addActiveSession, cleanup, abortForRun, workspacesRoot } = fixture();
    const pull = open();
    fakePorts.state.issues[0]!.labels = ['frontend'];
    to('working');
    const row = addActiveSession();
    Object.assign(pull, { state: 'closed', merged: true });

    expect(await watchLocalPull(ctx())).toEqual({ status: 'settled', merged: true });
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
    expect(store.sessions(run.id)).toEqual([{ ...row, active: false, pendingTurnId: null }]);
    expect(abortForRun).toHaveBeenCalledWith(run.id);
    expect(cleanup).not.toHaveBeenCalled();
    expect(store.workspace(run.id)).toMatchObject({
      state: 'retained',
      retainUntil: clock.now + workspaceRetentionMs,
    });

    pull.body = '## Before and after\n![Before: old](https://example.test/old.png)\n![After: new](https://example.test/new.png)';
    expect(await watchLocalPull(ctx())).toEqual({ status: 'settled', merged: true });
    expect(store.run(run.id)?.state).toBe('completed');
    expect(cleanup).toHaveBeenCalledWith(join(workspacesRoot, run.id));
    expect(store.workspace(run.id)).toMatchObject({ state: 'cleaned', retainUntil: null });
  });

  it('skips visual evidence enforcement when visualEvidenceEnabled is false', async () => {
    const { ctx, fakePorts, run, store, open, to, cleanup } = fixture({ visualEvidenceEnabled: false });
    const pull = open();
    fakePorts.state.issues[0]!.labels = ['frontend'];
    to('working');
    Object.assign(pull, { state: 'closed', merged: true });

    expect(await watchLocalPull(ctx())).toEqual({ status: 'settled', merged: true });
    expect(store.run(run.id)?.state).toBe('completed');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('holds PULL_CLOSED once and retains workspace when pull is closed unmerged or missing', async () => {
    const { clock, ctx, run, store, open, to, addActiveSession, cleanup, abortForRun } = fixture();
    const pull = open();
    to('working');
    const row = addActiveSession();
    pull.state = 'closed';

    expect(await watchLocalPull(ctx())).toEqual({ status: 'settled', merged: false });
    const held = store.run(run.id)!;
    expect(held).toMatchObject({
      state: 'needs_attention',
      resumeState: 'working',
      attentionCode: 'PULL_CLOSED',
      attentionNote: null,
    });
    expect(store.sessions(run.id)).toEqual([{ ...row, active: false, pendingTurnId: null }]);
    expect(abortForRun).toHaveBeenCalledWith(run.id);
    expect(cleanup).not.toHaveBeenCalled();
    expect(store.workspace(run.id)).toMatchObject({
      state: 'retained',
      retainUntil: clock.now + workspaceRetentionMs,
    });

    const activity = store.activity(run.id, 50);
    clock.now += 30_000;
    expect(await watchLocalPull(ctx())).toEqual({ status: 'settled', merged: false });
    expect(store.run(run.id)).toEqual(held);
    expect(store.activity(run.id, 50)).toEqual(activity);

    // Missing PR also holds PULL_CLOSED, whereas provider error propagates without changing state.
    const other = fixture();
    other.open();
    other.to('working');
    other.fakePorts.fault('github.pull', 'lose');
    await expect(watchLocalPull(other.ctx())).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(other.store.run(other.run.id)?.state).toBe('working');

    other.fakePorts.state.pulls.splice(0);
    expect(await watchLocalPull(other.ctx())).toEqual({ status: 'settled', merged: false });
    expect(other.store.run(other.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PULL_CLOSED' });
  });

  it('leaves a stopping run untouched', async () => {
    const { ctx, run, store, open, to, addActiveSession, cleanup, abortForRun } = fixture();
    const pull = open();
    to('working');
    const row = addActiveSession();
    to('stopping');

    for (const merged of [false, true]) {
      Object.assign(pull, { state: 'closed', merged });
      expect(await watchLocalPull(ctx())).toEqual({ status: 'settled', merged });
      expect(store.run(run.id)?.state).toBe('stopping');
      expect(store.sessions(run.id)).toEqual([row]);
      expect(cleanup).not.toHaveBeenCalled();
      expect(abortForRun).not.toHaveBeenCalled();
    }
  });
});

describe('factoryWatch', () => {
  it('requires fresh local conflict evidence when a clean target moves and never observes an unverified pair', async () => {
    const { ctx, run, store, open, to } = fixture();
    const pull = open();
    to('ready_for_review');
    store.startConflictStage(run.id, pull.headSha);
    const current = ctx();
    current.phaseCtx.ports.github.reviewedMerge = {
      pin: forbiddenCall('pin'), observe: forbiddenCall('observe'), merge: forbiddenCall('merge'),
    };
    await factoryWatch(current);
    store.updateConflictStage(run.id, { outcome: 'running', expectedBaseSha: fakeBaseMainSha });
    await factoryWatch(current);
    expect(store.run(run.id)?.state).toBe('ready_for_review');
    store.updateConflictStage(run.id, { outcome: 'skipped' });
    current.phaseCtx.ports.github.reviewedMerge.observe = async () => {};
    Object.assign(pull, { mergeable: true, mergeableState: 'clean', baseSha: '2'.repeat(40) });
    await factoryWatch(current);
    expect(store.run(run.id)?.state).toBe('resolving_conflicts');
    expect(store.conflictStage(run.id)).toMatchObject({ outcome: 'running', manualRecheck: true });
  });

  it.each([
    { mergeable: true, mergeableState: 'clean', state: 'ready_for_review', outcome: 'skipped' },
    { mergeable: false, mergeableState: 'dirty', state: 'resolving_conflicts', outcome: 'running' },
    { mergeable: null, mergeableState: 'unknown', state: 'resolving_conflicts', outcome: 'running' },
  ] as const)('initializes missing conflict stage for $mergeableState pull', async ({ mergeable, mergeableState, state, outcome }) => {
    const { ctx, run, store, open, to } = fixture();
    const pull = open();
    to('ready_for_review');
    Object.assign(pull, { mergeable, mergeableState });

    await factoryWatch(ctx());
    expect(store.run(run.id)?.state).toBe(state);
    expect(store.conflictStage(run.id)).toMatchObject({
      outcome,
      attempts: 0,
      expectedHeadSha: pull.headSha,
      manualRecheck: false,
    });
  });

  it('revalidates missing stage when clean head changed externally', async () => {
    const { ctx, fakePorts, run, store, open, to } = fixture();
    const pull = open();
    to('ready_for_review');
    const nextHead = fakePorts.copilot.commit(pull.number, { 'src/a.ts': 'export const a = 1;\n' });

    await factoryWatch(ctx());
    expect(store.run(run.id)?.state).toBe('resolving_conflicts');
    expect(store.conflictStage(run.id)).toMatchObject({
      outcome: 'running',
      expectedHeadSha: nextHead,
      manualRecheck: true,
    });
  });

  it('re-enters conflict resolution when a ready pull becomes conflicted from skipped or resolved stage', async () => {
    const { clock, ctx, run, store, open, to } = fixture();
    const pull = open();
    to('ready_for_review');
    store.startConflictStage(run.id, pull.headSha);
    store.updateConflictStage(run.id, {
      outcome: 'resolved',
      attempts: 1,
      expectedBaseSha: fakeBaseMainSha,
      expectedHeadSha: pull.headSha,
    });
    Object.assign(pull, { mergeable: false, mergeableState: 'dirty' });

    await factoryWatch(ctx());
    expect(store.run(run.id)).toMatchObject({
      state: 'resolving_conflicts',
      attentionCode: null,
      attentionNote: null,
      nextPollAt: clock.now,
    });
    expect(store.conflictStage(run.id)).toMatchObject({
      outcome: 'running',
      attempts: 1,
      expectedBaseSha: fakeBaseMainSha,
      expectedHeadSha: pull.headSha,
      manualRecheck: true,
    });

    // Also when expectedBaseSha is null (from skipped stage).
    const other = fixture();
    const otherPull = other.open();
    other.to('ready_for_review');
    other.store.startConflictStage(other.run.id, otherPull.headSha);
    other.store.updateConflictStage(other.run.id, { outcome: 'skipped', expectedHeadSha: otherPull.headSha });
    Object.assign(otherPull, { mergeable: null, mergeableState: 'unknown' });
    await factoryWatch(other.ctx());
    expect(other.store.run(other.run.id)?.state).toBe('resolving_conflicts');
    expect(other.store.conflictStage(other.run.id)).toMatchObject({
      outcome: 'running',
      expectedBaseSha: null,
      expectedHeadSha: otherPull.headSha,
      manualRecheck: true,
    });

    // No-op when run is not in ready_for_review.
    const working = fixture();
    working.open();
    working.to('working');
    await factoryWatch(working.ctx());
    expect(working.store.run(working.run.id)?.state).toBe('working');
    expect(working.store.conflictStage(working.run.id)).toBeUndefined();
  });

  it('leaves clean current stage and failed stage alone', async () => {
    const f1 = fixture();
    const p1 = f1.open();
    f1.to('ready_for_review');
    f1.store.startConflictStage(f1.run.id, p1.headSha);
    f1.store.updateConflictStage(f1.run.id, { outcome: 'skipped', expectedHeadSha: p1.headSha });
    await factoryWatch(f1.ctx());
    expect(f1.store.run(f1.run.id)?.state).toBe('ready_for_review');

    const f2 = fixture();
    const p2 = f2.open();
    f2.to('ready_for_review');
    f2.store.startConflictStage(f2.run.id, p2.headSha);
    f2.store.updateConflictStage(f2.run.id, { outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED' });
    await factoryWatch(f2.ctx());
    expect(f2.store.run(f2.run.id)?.state).toBe('ready_for_review');
    expect(f2.store.conflictStage(f2.run.id)?.outcome).toBe('failed');
  });

  it('holds ready_for_review frontend pull with invalid visual evidence and retains workspace', async () => {
    const { clock, ctx, fakePorts, run, store, open, to } = fixture();
    open();
    fakePorts.state.issues[0]!.labels = ['frontend'];
    to('ready_for_review');

    await factoryWatch(ctx());
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
    expect(store.workspace(run.id)).toMatchObject({
      state: 'retained',
      retainUntil: clock.now + workspaceRetentionMs,
    });
  });

  it('no-ops retainOrCleanupWorkspace when no workspace exists or already cleaned', async () => {
    const fNoWs = fixture({ withWorkspace: false });
    await retainOrCleanupWorkspace(fNoWs.ctx(), 'cleanup');
    await retainOrCleanupWorkspace(fNoWs.ctx(), 'retain');
    expect(fNoWs.cleanup).not.toHaveBeenCalled();

    const fCleaned = fixture();
    await retainOrCleanupWorkspace(fCleaned.ctx(), 'cleanup');
    expect(fCleaned.cleanup).toHaveBeenCalledTimes(1);
    await retainOrCleanupWorkspace(fCleaned.ctx(), 'cleanup');
    await retainOrCleanupWorkspace(fCleaned.ctx(), 'retain');
    expect(fCleaned.cleanup).toHaveBeenCalledTimes(1);
    expect(fCleaned.store.workspace(fCleaned.run.id)?.state).toBe('cleaned');
  });

  it('aborts visual-evidence holds when run transitions to stopping during async check and forwards signal in effectivePhaseCtx', async () => {
    // 1. effectivePhaseCtx forwards ctx.signal
    const fSig = fixture();
    const controller = new AbortController();
    const phaseWithSignal = effectivePhaseCtx({ ...fSig.ctx(), signal: controller.signal });
    expect(phaseWithSignal.signal).toBe(controller.signal);

    // 2. watchLocalPull: run becomes stopping while visualEvidenceProblem awaits pull files
    const f1 = fixture();
    const pull1 = f1.open();
    f1.fakePorts.state.issues[0]!.labels = ['frontend'];
    f1.to('working');
    pull1.state = 'closed';
    pull1.merged = true;
    const origPullFiles1 = f1.fakePorts.github.pullFiles;
    f1.fakePorts.github.pullFiles = async (...args) => {
      f1.store.transition(f1.run.id, ['working'], 'stopping');
      return origPullFiles1(...args);
    };
    const res1 = await watchLocalPull(f1.ctx());
    expect(res1).toEqual({ status: 'settled', merged: true });
    expect(f1.store.run(f1.run.id)?.state).toBe('stopping');
    expect(f1.store.workspace(f1.run.id)?.state).toBe('ready');

    // 3. factoryWatch: run becomes stopping while visualEvidenceProblem awaits pull files
    const f2 = fixture();
    f2.open();
    f2.fakePorts.state.issues[0]!.labels = ['frontend'];
    f2.to('ready_for_review');
    const origPullFiles2 = f2.fakePorts.github.pullFiles;
    f2.fakePorts.github.pullFiles = async (...args) => {
      f2.store.transition(f2.run.id, ['ready_for_review'], 'stopping');
      return origPullFiles2(...args);
    };
    await factoryWatch(f2.ctx());
    expect(f2.store.run(f2.run.id)?.state).toBe('stopping');
    expect(f2.store.workspace(f2.run.id)?.state).toBe('ready');
  });
});
