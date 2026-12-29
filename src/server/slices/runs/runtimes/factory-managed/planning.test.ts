import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ApiFailure } from '../../../../core/http/problems.js';
import { openMigratedTestDb } from '../../../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore, type NewRun } from '../../store/store.js';
import { createEffectsRunner, RunStopping } from '../../effects-runner.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from '../../fake-ports.test-helper.js';
import { marker } from '../../instructions/shared-instructions.js';
import type { PhaseContext } from '../../phase.js';
import { RunAccessLost, type Plan, type PullFile, type RefreshOutcome, type RunPorts } from '../../types.js';
import {
  commitSubject,
  pullMarkerSubject,
  pullSubject,
  resolveWorkspacePath,
  workspaceRetentionMs,
  type LocalPhaseContext,
} from './context.js';
import { toPullRequestHostPort } from './host-port.js';
import { GitExecError, runGit } from './git-exec.js';
import * as localInstructions from './instructions/builders.js';
import type { LocalTurnLaunch } from './sessions/types.js';
import type { LocalSessionSupervisor } from './sessions/supervisor.js';
import { factoryPlanning } from './planning.js';
import { createGitWorkspacePort, runBranchName, type GitWorkspacePort, type WorkspaceValidation } from './workspace/workspace.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

const fence = '```';
const planV2: Plan = {
  schemaVersion: 2,
  issueNumber: 42,
  summary: 'Stream CSV rows incrementally, then expose paged API results.',
  goal: 'Avoid timeouts on large CSV imports by streaming rows and paging responses.',
  nonGoals: ['No portal UI changes.'],
  constraints: ['Preserve existing API compatibility.'],
  risks: [{ risk: 'Slow consumers stall parsing.', mitigation: 'Add backpressure tests.' }],
  pieces: [
    {
      id: 'stream-rows',
      title: 'Stream rows from the CSV parser',
      scope: 'Yield rows incrementally instead of buffering the entire file.',
      targetPaths: ['src/imports/parser.ts', 'src/imports/parser.test.ts'],
      acceptanceChecks: ['100,000-row imports keep memory flat'],
      verification: ['npx vitest run src/imports/parser.test.ts'],
      dependsOn: [],
      visualEvidenceRequired: false,
    },
  ],
};

const revisedPlanV2: Plan = {
  ...planV2,
  summary: 'Stream CSV rows incrementally with configurable batch size.',
};

const planPath = 'docs/plans/issue-42/plan.md';
const adrPath = 'docs/plans/issue-42/adr.md';
const planMarkdown = (block: unknown) => [
  '# Specification',
  '## Problem',
  'Large imports time out.',
  '## Goals',
  'Stream rows.',
  '## Non-goals',
  'No UI changes.',
  '## Approach',
  `${fence}mermaid\nflowchart LR\n  A --> B\n${fence}`,
  '## Risks',
  'Backpressure.',
  '## Pieces',
  'Pieces below.',
  `${fence}json\n${JSON.stringify(block)}\n${fence}`,
].join('\n\n');

const adrMarkdown = [
  '# Decision',
  '## Context',
  'Imports buffer all rows in memory.',
  '## Decision',
  'Stream rows incrementally.',
  '## Alternatives considered',
  'Raise heap limits.',
  '## Consequences',
  'Memory usage stays flat.',
].join('\n\n');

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
  };
}

function createMockWorkspace(workspacesRoot: string, fakePorts: ReturnType<typeof createFakePorts>) {
  const workingTree = new Map<string, string>();
  const committedTrees = new Map<string, Map<string, string>>();
  let commitCounter = 0;
  let diverged = false;
  let validationOverride: WorkspaceValidation | null = null;
  let commitReturnsNull = false;
  let pushError: Error | null = null;
  let pushedCount = 0;
  let cleanedPaths: string[] = [];
  let resetCalls: Array<{ workspacePath: string; expectedSha: string }> = [];
  let commitCalls: Array<{ workspacePath: string; message: string; authorName: string; authorEmail: string; runId: string }> = [];
  let pushCalls: Array<{ workspacePath: string; branchName: string; expectedSha: string }> = [];
  let extraDiffFiles: PullFile[] = [];

  committedTrees.set(fakeBaseMainSha, new Map());

  const workspace: GitWorkspacePort = {
    ensureWorkspace: vi.fn(async ({ runId, expectedHeadSha }) => ({
      workspacePath: join(resolve(workspacesRoot), runId),
      relativePath: runId,
      baseSha: fakeBaseMainSha,
      headSha: expectedHeadSha ?? fakeBaseMainSha,
      diverged,
    })),
    resetToHead: vi.fn(async (workspacePath, expectedSha) => {
      resetCalls.push({ workspacePath, expectedSha });
      workingTree.clear();
      const tree = committedTrees.get(expectedSha);
      if (tree) {
        for (const [k, v] of tree) workingTree.set(k, v);
      }
    }),
    validateChanges: vi.fn(async () => {
      if (validationOverride) return validationOverride;
      return {
        ok: true as const,
        files: [...workingTree.keys()].map((path) => ({ path, previousPath: null })),
      };
    }),
    diffFiles: vi.fn(async (_workspacePath, baseSha, headSha) => {
      const base = committedTrees.get(baseSha) ?? new Map<string, string>();
      const head = committedTrees.get(headSha) ?? new Map<string, string>();
      const paths = new Set([...base.keys(), ...head.keys()]);
      const diff: PullFile[] = [...paths]
        .filter((path) => base.get(path) !== head.get(path))
        .map((path) => ({ path, previousPath: null }));
      return [...diff, ...extraDiffFiles];
    }),
    readFile: vi.fn(async (_workspacePath, relativePath, ref) => {
      if (ref !== undefined) {
        return committedTrees.get(ref)?.get(relativePath) ?? null;
      }
      return workingTree.get(relativePath) ?? null;
    }),
    commitAll: vi.fn(async (input) => {
      commitCalls.push({
        workspacePath: input.workspacePath,
        message: input.message,
        authorName: input.authorName,
        authorEmail: input.authorEmail,
        runId: input.runId,
      });
      if (commitReturnsNull) return null;
      commitCounter += 1;
      const sha = `c00000000000000000000000000000000000000${commitCounter}`;
      committedTrees.set(sha, new Map(workingTree));
      const files = [...workingTree.keys()].map((path) => ({ path, previousPath: null }));
      return { sha, files };
    }),
    push: vi.fn(async ({ workspacePath, branchName, expectedSha }) => {
      pushCalls.push({ workspacePath, branchName, expectedSha });
      if (pushError) {
        const err = pushError;
        pushError = null;
        throw err;
      }
      pushedCount += 1;
      fakePorts.state.branchHeads.set(branchName, expectedSha);
      const existingPull = fakePorts.state.pulls.find((p) => p.headRef === branchName);
      if (existingPull) {
        existingPull.headSha = expectedSha;
      }
      return { sha: expectedSha };
    }),
    syncBaseAndTestMerge: vi.fn(async () => ({
      baseSha: fakeBaseMainSha,
      headSha: fakeBaseMainSha,
      behindCount: 0,
      hasConflicts: false,
      conflictedFiles: [],
    })),
    startConflictMerge: vi.fn(async () => ({ baseSha: fakeBaseMainSha, conflictedFiles: [] })),
    abortMergeIfActive: vi.fn(async () => undefined),
    scanConflictMarkers: vi.fn(async () => 'clean' as const),
    isAncestor: vi.fn(async () => true),
    cleanup: vi.fn(async (workspacePath) => {
      cleanedPaths.push(workspacePath);
    }),
  };

  return {
    workspace,
    workingTree,
    committedTrees,
    setDiverged: (value: boolean) => { diverged = value; },
    setValidationOverride: (value: WorkspaceValidation | null) => { validationOverride = value; },
    setCommitReturnsNull: (value: boolean) => { commitReturnsNull = value; },
    setPushError: (err: Error | null) => { pushError = err; },
    setExtraDiffFiles: (files: PullFile[]) => { extraDiffFiles = files; },
    get pushedCount() { return pushedCount; },
    get cleanedPaths() { return cleanedPaths; },
    get resetCalls() { return resetCalls; },
    get commitCalls() { return commitCalls; },
    get pushCalls() { return pushCalls; },
  };
}

function createMockSupervisor() {
  const launched: LocalTurnLaunch[] = [];
  const liveIds = new Set<string>();
  const abortedRuns: string[] = [];
  const supervisor: LocalSessionSupervisor = {
    enqueue: vi.fn((input) => {
      launched.push(input);
      liveIds.add(input.sessionRowId);
    }),
    isLive: vi.fn((sessionRowId) => liveIds.has(sessionRowId)),
    abortForRun: vi.fn(async (runId) => {
      abortedRuns.push(runId);
    }),
    abortAll: vi.fn(async () => undefined),
    recoverInterrupted: vi.fn(() => 0),
  };
  return { supervisor, launched, liveIds, abortedRuns };
}

function fixture(patch: Partial<NewRun> = {}, options: { visualEvidenceEnabled?: boolean; signal?: AbortSignal } = {}) {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const fakePorts = createFakePorts();
  fakePorts.state.now = now;
  const run = seedRun(db, store, { workMode: 'factory_managed', ...patch });
  const runner = createEffectsRunner({ effects, store, now });
  const strictPorts = createStrictPorts(fakePorts);
  const workspacesRoot = resolve('test-workspaces-root');
  const mockWs = createMockWorkspace(workspacesRoot, fakePorts);
  const mockSup = createMockSupervisor();

  const ctx = (): LocalPhaseContext => {
    const latestRun = store.run(run.id)!;
    const phaseCtx: PhaseContext = {
      run: latestRun,
      ports: strictPorts,
      store,
      effects: runner,
      now,
      newId: () => 'id-1',
      signal: options.signal,
      ...(options.visualEvidenceEnabled !== undefined && { visualEvidenceEnabled: options.visualEvidenceEnabled }),
    };
    return {
      run: latestRun,
      host: toPullRequestHostPort(fakePorts.github),
      workspace: mockWs.workspace,
      supervisor: mockSup.supervisor,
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
      ...(options.signal !== undefined && { signal: options.signal }),
      ...(options.visualEvidenceEnabled !== undefined && { visualEvidenceEnabled: options.visualEvidenceEnabled }),
    };
  };

  return {
    db,
    clock,
    store,
    effects,
    fakePorts,
    run,
    runner,
    workspacesRoot,
    mockWs,
    mockSup,
    ctx,
    tick: () => factoryPlanning(ctx()),
    current: () => store.run(run.id)!,
    planner: () => store.activeSession(run.id, 'planner', null),
  };
}

describe('context helpers', () => {
  it('resolves workspace paths safely and rejects escapes', () => {
    const root = resolve('test-workspaces-root');
    expect(resolveWorkspacePath({ workspacesRoot: root }, 'run-12345678')).toBe(join(root, 'run-12345678'));
    expect(() => resolveWorkspacePath({ workspacesRoot: root }, '../escape')).toThrow('WORKSPACE_ESCAPE');
    expect(() => resolveWorkspacePath({ workspacesRoot: root }, '.')).toThrow('WORKSPACE_ESCAPE');
  });

  it('formats ledger subjects and marker subjects deterministically', () => {
    expect(commitSubject('factory/issue-42-abcd1234', 'abc1234')).toBe('push:factory/issue-42-abcd1234:abc1234');
    expect(pullSubject('factory/issue-42-abcd1234')).toBe('pull:factory/issue-42-abcd1234');
    expect(pullMarkerSubject('factory/issue-42-abcd1234')).toBe('pull:factory-issue-42-abcd1234');
  });
});

function launchFixture(result: RefreshOutcome) {
  const f = fixture({ defaultBranch: 'stable' });
  f.fakePorts.state.repository.defaultBranch = 'stable';
  const ctx = f.ctx();
  ctx.phaseCtx.ports.github.repository = f.fakePorts.github.repository;
  const refresh = vi.fn(async () => result);
  ctx.phaseCtx.ports.planning = { refresh, check() {} };
  return { ...f, refresh, ctx };
}

async function planningOrigin() {
  const root = mkdtempSync(join(tmpdir(), 'factory-base-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const remote = join(root, 'remote.git');
  await runGit(['init', '--initial-branch=stable', remote], { cwd: root });
  const commit = async (value: string) => {
    writeFileSync(join(remote, 'value.txt'), value);
    await runGit(['add', 'value.txt'], { cwd: remote });
    await runGit(['-c', 'user.name=Factory', '-c', 'user.email=factory@example.test', 'commit', '-m', value], { cwd: remote });
    return (await runGit(['rev-parse', 'HEAD'], { cwd: remote })).stdout.trim();
  };
  const workspacesRoot = join(root, 'workspaces');
  const workspace = createGitWorkspacePort({ workspacesRoot, allowLocalRemotes: true });
  return { root, remote, commit, sha: await commit('before'), workspace, workspacesRoot };
}

describe('factoryPlanning', () => {
  it('starts the planner at the actual non-main origin commit and persists it before dispatch', async () => {
    const { root, remote, commit, sha, workspace, workspacesRoot } = await planningOrigin();
    const source = { branch: 'stable', sha, verifiedAt: 1 };
    const f = launchFixture({ kind: 'stale', source, reason: 'NETWORK' });
    f.ctx.workspacesRoot = workspacesRoot;
    f.ctx.workspace = workspace;
    f.ctx.remoteUrl = remote;
    let tip = '';
    f.ctx.gitAuth = async () => ({
      username: 'test', token: 'unused',
      seed: async (path, branch, origin, _signal, expected) => {
        expect(expected).toEqual(source);
        await runGit(['clone', '--no-local', '--no-checkout', '--branch', branch, origin, path], { cwd: root });
        tip = await commit('after');
        return true;
      },
    });
    const enqueue = f.ctx.supervisor.enqueue;
    f.ctx.supervisor.enqueue = input => {
      expect(f.current().planningBase).toEqual({
        quality: 'fresh', source: 'origin', branch: 'stable', sha: tip, verifiedAt: f.clock.now, reason: 'NETWORK',
      });
      expect(f.store.workspace(f.run.id)).toMatchObject({ baseSha: tip, headSha: tip, state: 'busy' });
      expect(f.store.localTurn(input.sessionRowId)?.baseSha).toBe(tip);
      expect(readFileSync(join(input.workspacePath, 'value.txt'), 'utf8')).toBe('after');
      enqueue(input);
    };
    await factoryPlanning(f.ctx);
    await factoryPlanning(f.ctx);
    expect(f.refresh).toHaveBeenCalledOnce();
    expect(f.mockSup.launched).toHaveLength(1);
  });

  it('uses the admitted origin directly when the stale copy predates a default branch rename', async () => {
    const { remote, sha, workspace, workspacesRoot } = await planningOrigin();
    const old = { branch: 'main', sha: 'a'.repeat(40), verifiedAt: 1 };
    const f = launchFixture({ kind: 'stale', source: old, reason: 'NETWORK' });
    await factoryPlanning({
      ...f.ctx, workspace, workspacesRoot, remoteUrl: remote,
      gitAuth: async () => ({ username: 'test', token: 'unused', seed: async () => { throw new Error('Wrong branch'); } }),
    });
    expect(f.planner()?.headSha).toBe(sha);
    expect(f.current().planningBase).toEqual({
      quality: 'fresh', source: 'origin', branch: 'stable', sha, verifiedAt: f.clock.now, reason: 'NETWORK',
    });
  });

  it('rejects repository replacement during direct origin checkout before dispatch', async () => {
    const f = launchFixture({ kind: 'unavailable', reason: 'FETCH_FAILED' });
    const ensure = f.ctx.workspace.ensureWorkspace;
    f.ctx.workspace.ensureWorkspace = async input => {
      const result = await ensure(input);
      f.fakePorts.state.repository.id = 'other';
      return result;
    };
    await expect(factoryPlanning(f.ctx)).rejects.toMatchObject({ code: 'TARGET_GONE' });
    expect(f.mockSup.launched).toHaveLength(0);
    expect(f.current().planningBase).toBeUndefined();
  });

  it.each(['advanced', 'rewritten'])('retries an interrupted planner after cleanup with %s history', async change => {
    const { remote, sha, commit, workspace, workspacesRoot } = await planningOrigin();
    const f = launchFixture({ kind: 'unavailable', reason: 'CACHE_FULL' });
    const tick = () => {
      const run = f.current();
      return factoryPlanning({ ...f.ctx, run, phaseCtx: { ...f.ctx.phaseCtx, run }, workspace, workspacesRoot, remoteUrl: remote });
    };
    await tick();
    const original = f.current().planningBase;
    const path = f.mockSup.launched[0]!.workspacePath;
    f.mockSup.liveIds.delete(f.planner()!.id);
    await tick();
    expect(f.current().state).toBe('needs_attention');
    await workspace.cleanup(path);
    f.store.updateWorkspace(f.run.id, { state: 'cleaned', retainUntil: null });
    if (change === 'rewritten') await runGit(['switch', '--orphan', 'new-root'], { cwd: remote });
    await commit('after');
    if (change === 'rewritten') await runGit(['branch', '-M', 'stable'], { cwd: remote });
    f.store.transition(f.run.id, ['needs_attention'], 'planning', { attentionCode: null, attentionNote: null });
    await tick();

    expect(f.refresh).toHaveBeenCalledOnce();
    expect(f.current().planningBase).toEqual(original);
    if (change === 'rewritten') {
      expect(f.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'WORKSPACE_DIVERGED' });
      expect(f.store.workspace(f.run.id)?.headSha).toBe(sha);
      expect(f.mockSup.launched).toHaveLength(1);
      return;
    }
    expect(f.store.localTurn(f.planner()!.id)?.baseSha).toBe(sha);
    expect(f.store.workspace(f.run.id)).toMatchObject({ baseSha: sha, headSha: sha });
    expect(readFileSync(join(path, 'value.txt'), 'utf8')).toBe('before');
    expect(f.mockSup.launched).toHaveLength(2);
  });

  it('reports the retained SHA, age and actual fetch failure, but only for an exact verified checkout', async () => {
    const source = { branch: 'stable', sha: fakeBaseMainSha, verifiedAt: 1 };
    const f = launchFixture({ kind: 'fresh', source });
    const result = { workspacePath: join(f.workspacesRoot, f.run.id), relativePath: f.run.id,
      baseSha: source.sha, headSha: source.sha, diverged: false, staleReason: 'PROVIDER_UNAVAILABLE' } as const;
    vi.mocked(f.ctx.workspace.ensureWorkspace).mockResolvedValueOnce(result);
    await factoryPlanning(f.ctx);
    expect(f.current().planningBase).toEqual({ ...source, quality: 'stale', source: 'cache', reason: 'PROVIDER_UNAVAILABLE' });
    expect(f.planner()?.headSha).toBe(source.sha);
    expect(f.mockSup.launched).toHaveLength(1);

    const mismatch = launchFixture({ kind: 'fresh', source });
    vi.mocked(mismatch.ctx.workspace.ensureWorkspace).mockResolvedValueOnce({ ...result, headSha: 'f'.repeat(40) });
    await factoryPlanning(mismatch.ctx);
    expect(mismatch.mockSup.launched).toHaveLength(0);
    expect(mismatch.current().state).toBe('needs_attention');
  });

  it.each(['clone', 'ls-remote', 'fetch'])('holds a failed launch %s for retry without exposing Git output', async subcommand => {
    const f = launchFixture({ kind: 'unavailable', reason: 'NETWORK' });
    vi.mocked(f.ctx.workspace.ensureWorkspace).mockRejectedValueOnce(new GitExecError('diagnostic', {
      code: 128, subcommand, stderr: 'private diagnostic', stdout: '',
    }));
    await factoryPlanning(f.ctx);
    expect(f.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED', attentionNote: expect.stringMatching(/retry/i) });
    expect(f.current().attentionNote).not.toContain('diagnostic');
    expect(f.current().planningBase).toBeUndefined();
    expect(f.mockSup.launched).toHaveLength(0);
  });

  it('holds a default branch change and does not trust the cache for an inaccessible repository', async () => {
    const f = launchFixture({ kind: 'fresh', source: { branch: 'new', sha: fakeBaseMainSha, verifiedAt: 1 } });
    await factoryPlanning(f.ctx);
    expect(f.current()).toMatchObject({ state: 'needs_attention', attentionNote: expect.stringMatching(/default branch/i) });
    expect(f.mockSup.launched).toHaveLength(0);
    expect(f.ctx.workspace.ensureWorkspace).not.toHaveBeenCalled();
    const revoked = launchFixture({ kind: 'unavailable', reason: 'NETWORK' });
    revoked.fakePorts.state.repository.canPush = false;
    await expect(factoryPlanning(revoked.ctx)).rejects.toBeInstanceOf(RunAccessLost);
    expect(revoked.mockSup.launched).toHaveLength(0);
    const closed = launchFixture({ kind: 'stale', source: { branch: 'stable', sha: fakeBaseMainSha, verifiedAt: 1 }, reason: 'NETWORK' });
    closed.fakePorts.state.issues[0]!.state = 'closed';
    await factoryPlanning(closed.ctx);
    expect(closed.mockSup.launched).toHaveLength(0);
    expect(closed.current().state).toBe('needs_attention');
  });

  it('does not commit launch evidence or enqueue after ownership or access changes during preparation', async () => {
    const f = launchFixture({ kind: 'unavailable', reason: 'CACHE_FULL' });
    f.ctx.phaseCtx.verifyOwnershipBeforeWrite = async () => 'stepped_down';
    await expect(factoryPlanning(f.ctx)).rejects.toBeInstanceOf(RunStopping);
    expect(f.planner()).toBeUndefined();
    expect(f.current().planningBase).toBeUndefined();
    const revoked = launchFixture({ kind: 'unavailable', reason: 'FETCH_FAILED' });
    revoked.ctx.host.requesterComments = async () => {
      revoked.ctx.phaseCtx.ports.planning!.check = () => { throw new RunAccessLost('ACCESS_LOST'); };
      return [];
    };
    await expect(factoryPlanning(revoked.ctx)).rejects.toBeInstanceOf(RunAccessLost);
    expect(revoked.mockSup.launched).toHaveLength(0);
  });

  it('does not change the starting source for a resumed planner or use the GitHub cache for Classic Git', async () => {
    const f = launchFixture({ kind: 'unavailable', reason: 'CACHE_FULL' });
    await factoryPlanning(f.ctx);
    const initial = f.current().planningBase;
    f.store.updateSession(f.planner()!.id, { active: false });
    await f.tick();
    expect(f.refresh).toHaveBeenCalledOnce();
    expect(f.current().planningBase).toEqual(initial);
    const local = launchFixture({ kind: 'unavailable', reason: 'CACHE_FULL' });
    local.ctx.remoteUrl = null;
    await factoryPlanning(local.ctx);
    expect(local.refresh).not.toHaveBeenCalled();
    expect(local.current().planningBase).toBeUndefined();
  });

  it('runs initial planning end-to-end without calling any GitHub coding agent APIs', async () => {
    const controller = new AbortController();
    const { clock, fakePorts, store, effects, run, mockWs, mockSup, tick, current, planner, workspacesRoot } = fixture(
      { customInstructions: 'Prefer small testable modules.' },
      { signal: controller.signal },
    );
    fakePorts.state.issues[0]!.labels = ['backend'];
    fakePorts.state.comments.push({
      id: 'c1',
      issueNumber: 42,
      authorLogin: 'alice',
      body: 'Keep batching optional.',
    });

    // Tick 1: provisions workspace and enqueues planner_initial turn.
    await tick();
    const branchName = runBranchName(42, run.id);
    const active = planner()!;
    expect(active).toMatchObject({
      role: 'planner',
      workMode: 'factory_managed',
      model: run.planner.model,
      pendingTurnId: 'planner_initial',
      headSha: fakeBaseMainSha,
    });
    expect(store.workspace(run.id)).toMatchObject({
      branchName,
      workspacePath: run.id,
      baseSha: fakeBaseMainSha,
      headSha: fakeBaseMainSha,
      state: 'busy',
    });
    expect(store.localTurn(active.id)).toMatchObject({
      passKind: 'planner_initial',
      baseSha: fakeBaseMainSha,
      resultSha: null,
      status: 'queued',
    });
    expect(mockSup.launched).toHaveLength(1);
    expect(mockSup.launched[0]).toMatchObject({
      runId: run.id,
      sessionRowId: active.id,
      passKind: 'planner_initial',
      workspacePath: join(workspacesRoot, run.id),
    });
    expect(mockSup.launched[0]!.prompt).toContain('Prefer small testable modules.');
    expect(mockSup.launched[0]!.prompt).toContain('Keep batching optional.');

    // Tick 2 while live: no-op.
    await tick();
    expect(mockSup.launched).toHaveLength(1);
    expect(current().state).toBe('planning');

    // Agent finishes writing plan.md, adr.md, plus one extra file.
    mockSup.liveIds.delete(active.id);
    mockWs.workingTree.set(planPath, planMarkdown(planV2));
    mockWs.workingTree.set(adrPath, adrMarkdown);
    mockWs.setExtraDiffFiles([{ path: 'README.md', previousPath: null }]);
    store.updateLocalTurn(active.id, { status: 'completed', endedAt: clock.now });

    // Tick 3: validates, commits locally, pushes branch, opens draft PR, transitions to awaiting_approval.
    await tick();
    const expectedSha = 'c000000000000000000000000000000000000001';
    expect(current()).toMatchObject({
      state: 'awaiting_approval',
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: null,
      planCorrectionUsed: false,
      pull: { number: 43, headSha: expectedSha, draft: true },
    });
    expect(planner()).toBeUndefined();
    expect(store.localTurn(active.id)?.resultSha).toBe(expectedSha);
    expect(store.workspace(run.id)).toMatchObject({
      headSha: expectedSha,
      pushedSha: expectedSha,
      state: 'ready',
      retainUntil: null,
    });
    expect(effects.find(run.id, 'push_branch', commitSubject(branchName, expectedSha))?.state).toBe('confirmed');
    expect(effects.find(run.id, 'create_pull', pullSubject(branchName))?.state).toBe('confirmed');

    const pr = fakePorts.state.pulls[0]!;
    expect(pr.draft).toBe(true);
    expect(pr.headRef).toBe(branchName);
    expect(pr.baseRef).toBe('main');
    expect(pr.body).toContain('Closes #42');
    expect(pr.body).toContain(planV2.summary);
    expect(pr.body).toContain(marker(run.id, pullMarkerSubject(branchName)));

    const revisions = store.revisions(run.id);
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({
      revision: 1,
      headSha: expectedSha,
      outsideFiles: 1,
    });

    // Zero GitHub coding-agent API calls.
    expect(fakePorts.calls.every((call) =>
      !call.startsWith('tasks.') &&
      call !== 'github.assignCopilot' &&
      call !== 'github.unassignCopilot' &&
      call !== 'github.requestCopilotReview' &&
      call !== 'github.createComment',
    )).toBe(true);
  });

  it('auto-fixes an invalid plan once with planner_fix, then succeeds when repaired', async () => {
    const { clock, store, run, mockWs, mockSup, tick, current, planner } = fixture();
    await tick();
    const first = planner()!;
    mockSup.liveIds.delete(first.id);
    // Write plan.md but omit adr.md so validation fails with ADR_FILE_MISSING.
    mockWs.workingTree.set(planPath, planMarkdown(planV2));
    store.updateLocalTurn(first.id, { status: 'completed', endedAt: clock.now });

    await tick();
    expect(current()).toMatchObject({ state: 'planning', planCorrectionUsed: true });
    expect(mockWs.resetCalls).toHaveLength(1); // Only the initial ensureWorkspace reset; draft edits kept for planner_fix!
    const fixSession = planner()!;
    expect(fixSession.id).not.toBe(first.id);
    expect(fixSession.pendingTurnId).toBe('planner_fix');
    expect(store.localTurn(fixSession.id)).toMatchObject({
      passKind: 'planner_fix',
      baseSha: fakeBaseMainSha,
    });
    expect(mockSup.launched).toHaveLength(2);
    expect(mockSup.launched[1]!.passKind).toBe('planner_fix');
    expect(mockSup.launched[1]!.prompt).toContain('adr.md');

    // Agent repairs adr.md and finishes.
    mockSup.liveIds.delete(fixSession.id);
    mockWs.workingTree.set(adrPath, adrMarkdown);
    store.updateLocalTurn(fixSession.id, { status: 'completed', endedAt: clock.now });

    await tick();
    expect(current()).toMatchObject({
      state: 'awaiting_approval',
      planCorrectionUsed: false,
    });
    expect(store.revisions(run.id)).toHaveLength(1);
  });

  it('holds PLAN_INVALID and retains workspace when the second plan attempt is still invalid', async () => {
    const { clock, store, run, mockWs, mockSup, tick, current, planner } = fixture();
    await tick();
    const first = planner()!;
    mockSup.liveIds.delete(first.id);
    mockWs.workingTree.set(planPath, planMarkdown(planV2));
    store.updateLocalTurn(first.id, { status: 'completed', endedAt: clock.now });
    await tick();

    const fixSession = planner()!;
    mockSup.liveIds.delete(fixSession.id);
    // Still missing adr.md.
    store.updateLocalTurn(fixSession.id, { status: 'completed', endedAt: clock.now });

    await tick();
    expect(current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PLAN_INVALID',
      attentionNote:
        'The local planner did not produce docs/plans/issue-42/adr.md. adr.md is missing or empty.',
    });
    expect(planner()).toBeUndefined();
    expect(mockWs.resetCalls.at(-1)?.expectedSha).toBe(fakeBaseMainSha);
    expect(store.workspace(run.id)).toMatchObject({
      state: 'retained',
      retainUntil: clock.now + workspaceRetentionMs,
    });
  });

  it('revises an existing plan on request_changes and replans when pendingFeedback is absent', async () => {
    const { clock, fakePorts, store, run, mockWs, mockSup, tick, current, planner } = fixture();

    // Initial planning completes.
    await tick();
    const first = planner()!;
    mockSup.liveIds.delete(first.id);
    mockWs.workingTree.set(planPath, planMarkdown(planV2));
    mockWs.workingTree.set(adrPath, adrMarkdown);
    store.updateLocalTurn(first.id, { status: 'completed', endedAt: clock.now });
    await tick();
    expect(current().state).toBe('awaiting_approval');

    // Owner requests changes -> planner_revise.
    store.decideRevision(run.id, 1, 'request_changes', 'Add configurable batch size.');
    store.transition(run.id, ['awaiting_approval'], 'planning', { pendingFeedback: 'Add configurable batch size.' });

    await tick();
    const reviseSession = planner()!;
    expect(reviseSession.pendingTurnId).toBe('planner_revise');
    expect(mockSup.launched.at(-1)!.passKind).toBe('planner_revise');
    expect(mockSup.launched.at(-1)!.prompt).toContain('Add configurable batch size.');

    mockSup.liveIds.delete(reviseSession.id);
    mockWs.workingTree.set(planPath, planMarkdown(revisedPlanV2));
    store.updateLocalTurn(reviseSession.id, { status: 'completed', endedAt: clock.now });

    await tick();
    expect(current()).toMatchObject({
      state: 'awaiting_approval',
      pendingFeedback: null,
      pull: { number: 43, headSha: 'c000000000000000000000000000000000000002' },
    });
    expect(fakePorts.state.pulls).toHaveLength(1); // Single PR reused!
    expect(store.revisions(run.id)).toHaveLength(2);

    // Retry planning without pendingFeedback -> planner_replan, and complete it to commit revision 3.
    store.transition(run.id, ['awaiting_approval'], 'planning', { pendingFeedback: null });
    await tick();
    const replanSession = planner()!;
    expect(replanSession.pendingTurnId).toBe('planner_replan');
    expect(mockSup.launched.at(-1)!.passKind).toBe('planner_replan');

    mockSup.liveIds.delete(replanSession.id);
    mockWs.workingTree.set(planPath, planMarkdown({ ...revisedPlanV2, summary: 'Replanned summary.' }));
    store.updateLocalTurn(replanSession.id, { status: 'completed', endedAt: clock.now });
    await tick();
    expect(current().state).toBe('awaiting_approval');
    expect(mockWs.commitCalls.at(-1)?.message).toContain('replan issue #42');
    expect(store.revisions(run.id)).toHaveLength(3);
  });

  it('rejects forbidden path modifications, resets workspace, and retains workspace', async () => {
    const { clock, store, run, mockWs, mockSup, tick, current, planner } = fixture();
    await tick();
    const active = planner()!;
    mockSup.liveIds.delete(active.id);
    mockWs.setValidationOverride({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.github/workflows/ci.yml'],
    });
    store.updateLocalTurn(active.id, { status: 'completed', endedAt: clock.now });

    await tick();
    expect(current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PLANNING_FAILED',
    });
    expect(current().attentionNote).toContain('FORBIDDEN_PATH_MODIFIED');
    expect(planner()).toBeUndefined();
    expect(mockWs.resetCalls.at(-1)?.expectedSha).toBe(fakeBaseMainSha);
    expect(mockWs.commitCalls).toHaveLength(0);
    expect(mockWs.pushCalls).toHaveLength(0);
    expect(store.workspace(run.id)).toMatchObject({
      state: 'retained',
      retainUntil: clock.now + workspaceRetentionMs,
    });
  });

  it('bounds persisted attentionNote when 200 long forbidden paths are modified during planning', async () => {
    const { clock, store, run, mockWs, mockSup, tick, current, planner } = fixture();
    await tick();
    const active = planner()!;
    mockSup.liveIds.delete(active.id);
    const manyLongPaths = Array.from(
      { length: 200 },
      (_, idx) => `.github/workflows/${'nested-'.repeat(35)}file-${idx}.yml`,
    );
    mockWs.setValidationOverride({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: manyLongPaths,
    });
    store.updateLocalTurn(active.id, { status: 'completed', endedAt: clock.now });

    await tick();
    expect(current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PLANNING_FAILED',
    });
    const note = current().attentionNote ?? '';
    expect(note).toContain('FORBIDDEN_PATH_MODIFIED');
    expect(note).toContain('(+190 more)');
    expect(Array.from(note).length).toBeLessThanOrEqual(1_500);
    expect(planner()).toBeUndefined();
    expect(store.workspace(run.id)?.state).toBe('retained');
  });

  it('holds PLAN_UNCHANGED when commitAll returns null', async () => {
    const { clock, store, run, mockWs, mockSup, tick, current, planner } = fixture();
    await tick();
    const active = planner()!;
    mockSup.liveIds.delete(active.id);
    mockWs.workingTree.set(planPath, planMarkdown(planV2));
    mockWs.workingTree.set(adrPath, adrMarkdown);
    mockWs.setCommitReturnsNull(true);
    store.updateLocalTurn(active.id, { status: 'completed', endedAt: clock.now });

    await tick();
    expect(current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PLAN_UNCHANGED',
      attentionNote: null,
    });
    expect(planner()).toBeUndefined();
    expect(mockWs.pushCalls).toHaveLength(0);
    expect(store.workspace(run.id)).toMatchObject({
      state: 'retained',
      retainUntil: clock.now + workspaceRetentionMs,
    });
  });

  it('Review Focus #2: resumes from committed resultSha after crash/restart without re-running LLM', async () => {
    const { clock, store, effects, run, mockWs, mockSup, tick, current, planner, workspacesRoot } = fixture();
    const branchName = runBranchName(42, run.id);
    const committedSha = 'deadbeef00000000000000000000000000000001';

    // Simulate state persisted right after commitAll and BEFORE push_branch/create_pull ran.
    mockWs.committedTrees.set(committedSha, new Map([
      [planPath, planMarkdown(planV2)],
      [adrPath, adrMarkdown],
    ]));
    store.upsertWorkspace({
      runId: run.id,
      branchName,
      workspacePath: run.id,
      baseSha: fakeBaseMainSha,
      headSha: committedSha,
      state: 'busy',
    });
    const session = store.addSession({
      runId: run.id,
      pieceId: null,
      role: 'planner',
      workMode: 'factory_managed',
      model: run.planner.model,
      modelSource: 'configured',
      reasoningEffort: run.planner.reasoningEffort,
      sessionId: 'sdk-session-1',
      headSha: fakeBaseMainSha,
      pendingTurnId: 'planner_initial',
    });
    store.addLocalTurn({
      sessionRowId: session.id,
      runId: run.id,
      passKind: 'planner_initial',
      baseSha: fakeBaseMainSha,
    });
    store.updateLocalTurn(session.id, {
      status: 'completed',
      resultSha: committedSha,
      endedAt: clock.now,
    });

    // First tick after restart hits a transient rate-limit on push; must NOT re-run LLM or retire planner.
    mockWs.setPushError(new ApiFailure('RATE_LIMITED', 10));
    await tick();
    expect(mockSup.supervisor.enqueue).toHaveBeenCalledTimes(0);
    expect(mockWs.commitCalls).toHaveLength(0);
    expect(current().state).toBe('planning');
    expect(planner()?.id).toBe(session.id);

    // Second tick succeeds: pushes branch, opens draft PR, transitions to awaiting_approval, ZERO LLM re-runs!
    await tick();
    expect(mockSup.supervisor.enqueue).toHaveBeenCalledTimes(0);
    expect(mockWs.commitCalls).toHaveLength(0);
    expect(mockWs.pushCalls.at(-1)?.workspacePath).toBe(join(workspacesRoot, run.id));
    expect(effects.find(run.id, 'push_branch', commitSubject(branchName, committedSha))?.state).toBe('confirmed');
    expect(effects.find(run.id, 'create_pull', pullSubject(branchName))?.state).toBe('confirmed');
    expect(current()).toMatchObject({
      state: 'awaiting_approval',
      pull: { number: 43, headSha: committedSha, draft: true },
    });
    expect(planner()).toBeUndefined();
    expect(store.revisions(run.id)).toHaveLength(1);
  });

  it('handles diverged workspace, missing issue, orphaned turn, failed turn, timed out turn, and missing turn row', async () => {
    // 1. Diverged workspace
    const f1 = fixture();
    f1.mockWs.setDiverged(true);
    await f1.tick();
    expect(f1.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'WORKSPACE_DIVERGED' });
    expect(f1.store.workspace(f1.run.id)).toMatchObject({ state: 'retained' });

    // 2. Missing parent issue
    const f2 = fixture();
    f2.fakePorts.state.issues.splice(0);
    await f2.tick();
    expect(f2.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
    expect(f2.store.workspace(f2.run.id)?.state).toBe('retained');

    // 3. Orphaned queued/running turn (not live in supervisor)
    const f3 = fixture();
    await f3.tick();
    const s3 = f3.planner()!;
    f3.mockSup.liveIds.delete(s3.id);
    await f3.tick();
    expect(f3.store.localTurn(s3.id)).toMatchObject({ status: 'failed', errorCode: 'LOCAL_SESSION_INTERRUPTED' });
    expect(f3.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
    expect(f3.planner()).toBeUndefined();
    expect(f3.store.workspace(f3.run.id)?.state).toBe('retained');

    // 4. Failed turn
    const f4 = fixture();
    await f4.tick();
    const s4 = f4.planner()!;
    f4.mockSup.liveIds.delete(s4.id);
    f4.store.updateLocalTurn(s4.id, { status: 'failed', errorCode: 'LOCAL_SESSION_FAILED', errorNote: 'Boom.' });
    await f4.tick();
    expect(f4.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED', attentionNote: 'Boom.' });
    expect(f4.store.workspace(f4.run.id)?.state).toBe('retained');

    // 5. Timed out turn
    const f5 = fixture();
    await f5.tick();
    const s5 = f5.planner()!;
    f5.mockSup.liveIds.delete(s5.id);
    f5.store.updateLocalTurn(s5.id, {
      status: 'timed_out',
      errorCode: 'LOCAL_SESSION_TIMEOUT',
      errorNote: 'Local Copilot session timed out.',
    });
    await f5.tick();
    expect(f5.current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'LOCAL_SESSION_TIMEOUT',
      attentionNote: 'Local Copilot session timed out.',
    });

    // 6. Missing localTurn row retires orphan session cleanly
    const f6 = fixture();
    f6.store.addSession({
      runId: f6.run.id,
      pieceId: null,
      role: 'planner',
      workMode: 'factory_managed',
      model: f6.run.planner.model,
      reasoningEffort: null,
      sessionId: null,
      headSha: fakeBaseMainSha,
      pendingTurnId: 'planner_initial',
    });
    await f6.tick();
    expect(f6.planner()).toBeUndefined();
    expect(f6.current().state).toBe('planning');
  });

  it('handles refused push, refused/deferred create_pull, instruction size overflow, and closed pull during planning', async () => {
    // 1. Push refused (ACCESS_DENIED)
    const f1 = fixture();
    await f1.tick();
    const s1 = f1.planner()!;
    f1.mockSup.liveIds.delete(s1.id);
    f1.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f1.mockWs.workingTree.set(adrPath, adrMarkdown);
    f1.store.updateLocalTurn(s1.id, { status: 'completed', endedAt: f1.clock.now });
    f1.mockWs.setPushError(new ApiFailure('ACCESS_DENIED'));
    await f1.tick();
    expect(f1.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
    expect(f1.current().attentionNote).toContain('ACCESS_DENIED');
    expect(f1.store.workspace(f1.run.id)?.state).toBe('retained');

    // 2. create_pull deferred then refused
    const f2 = fixture();
    await f2.tick();
    const s2 = f2.planner()!;
    f2.mockSup.liveIds.delete(s2.id);
    f2.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f2.mockWs.workingTree.set(adrPath, adrMarkdown);
    f2.store.updateLocalTurn(s2.id, { status: 'completed', endedAt: f2.clock.now });
    f2.fakePorts.fault('github.createPull', 'rate_limit');
    await f2.tick();
    expect(f2.current().state).toBe('planning');
    expect(f2.planner()?.id).toBe(s2.id);

    f2.fakePorts.fault('github.createPull', 'refuse', 'ACCESS_DENIED');
    await f2.tick();
    expect(f2.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
    expect(f2.current().attentionNote).toContain('ACCESS_DENIED');
    expect(f2.mockSup.launched).toHaveLength(1); // Still never re-ran LLM!

    // 3. Instruction too large on initial and on planner_fix
    const f3 = fixture();
    vi.spyOn(localInstructions, 'renderLocalInstruction').mockReturnValueOnce({
      ok: false,
      reason: 'INSTRUCTION_TOO_LARGE',
      bytes: 300_000,
      limit: 262_144,
    });
    await f3.tick();
    expect(f3.current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PLANNING_FAILED',
      attentionNote: 'Planning instructions exceed the size limit.',
    });

    const f4 = fixture();
    await f4.tick();
    const s4 = f4.planner()!;
    f4.mockSup.liveIds.delete(s4.id);
    f4.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f4.store.updateLocalTurn(s4.id, { status: 'completed', endedAt: f4.clock.now });
    vi.spyOn(localInstructions, 'renderLocalInstruction').mockReturnValueOnce({
      ok: false,
      reason: 'INSTRUCTION_TOO_LARGE',
      bytes: 300_000,
      limit: 262_144,
    });
    await f4.tick();
    expect(f4.current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PLANNING_FAILED',
      attentionNote: 'Planning instructions exceed the size limit.',
    });

    // 4. Existing PR closed before planning tick -> watchLocalPull settles run without launching workspace.
    const f5 = fixture();
    f5.fakePorts.copilot.openPull({ closes: 42, files: { [planPath]: planMarkdown(planV2) } });
    const pull = f5.fakePorts.state.pulls[0]!;
    pull.state = 'closed';
    f5.store.setPull(f5.run.id, { number: pull.number, url: pull.url, headSha: pull.headSha, draft: true });
    await f5.tick();
    expect(f5.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PULL_CLOSED' });
    expect(f5.mockWs.workspace.ensureWorkspace).not.toHaveBeenCalled();

    // 5. Missing workspace record on completed turn holds PLANNING_FAILED without throwing.
    const f6 = fixture();
    const s6 = f6.store.addSession({
      runId: f6.run.id,
      pieceId: null,
      role: 'planner',
      workMode: 'factory_managed',
      model: f6.run.planner.model,
      reasoningEffort: null,
      sessionId: 'sdk-missing-ws',
      headSha: fakeBaseMainSha,
      pendingTurnId: 'planner_initial',
    });
    f6.store.addLocalTurn({ sessionRowId: s6.id, runId: f6.run.id, passKind: 'planner_initial', baseSha: fakeBaseMainSha });
    f6.store.updateLocalTurn(s6.id, { status: 'completed', endedAt: f6.clock.now });
    await f6.tick();
    expect(f6.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
    // Calling again with same hold reason is idempotent.
    f6.mockWs.setDiverged(true);
    await f6.tick();
    expect(f6.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'WORKSPACE_DIVERGED' });
    const activityBefore = f6.store.activity(f6.run.id, 50);
    await f6.tick();
    expect(f6.store.activity(f6.run.id, 50)).toEqual(activityBefore);

    // 6. Corrupted committed plan at resultSha holds PLAN_INVALID on resume.
    const f7 = fixture();
    const b7 = runBranchName(42, f7.run.id);
    const badSha = 'bad0000000000000000000000000000000000001';
    f7.mockWs.committedTrees.set(badSha, new Map([[planPath, '# Incomplete']]));
    f7.store.upsertWorkspace({
      runId: f7.run.id,
      branchName: b7,
      workspacePath: f7.run.id,
      baseSha: null,
      headSha: badSha,
      state: 'busy',
    });
    const s7 = f7.store.addSession({
      runId: f7.run.id,
      pieceId: null,
      role: 'planner',
      workMode: 'factory_managed',
      model: f7.run.planner.model,
      reasoningEffort: null,
      sessionId: 'sdk-bad-sha',
      headSha: fakeBaseMainSha,
      pendingTurnId: 'planner_initial',
    });
    f7.store.addLocalTurn({ sessionRowId: s7.id, runId: f7.run.id, passKind: 'planner_initial', baseSha: fakeBaseMainSha });
    f7.store.updateLocalTurn(s7.id, { status: 'completed', resultSha: badSha, endedAt: f7.clock.now });
    await f7.tick();
    expect(f7.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLAN_INVALID' });

    // 7. Missing pull after create_pull throws PROVIDER_ERROR so next tick retries cleanly.
    const f8 = fixture();
    const b8 = runBranchName(42, f8.run.id);
    const goodSha = '900d000000000000000000000000000000000001';
    f8.mockWs.committedTrees.set(goodSha, new Map([
      [planPath, planMarkdown(planV2)],
      [adrPath, adrMarkdown],
    ]));
    f8.store.upsertWorkspace({
      runId: f8.run.id,
      branchName: b8,
      workspacePath: f8.run.id,
      baseSha: null,
      headSha: goodSha,
      state: 'busy',
    });
    const s8 = f8.store.addSession({
      runId: f8.run.id,
      pieceId: null,
      role: 'planner',
      workMode: 'factory_managed',
      model: f8.run.planner.model,
      reasoningEffort: null,
      sessionId: 'sdk-good-sha',
      headSha: fakeBaseMainSha,
      pendingTurnId: 'planner_initial',
    });
    f8.store.addLocalTurn({ sessionRowId: s8.id, runId: f8.run.id, passKind: 'planner_initial', baseSha: fakeBaseMainSha });
    f8.store.updateLocalTurn(s8.id, { status: 'completed', resultSha: goodSha, endedAt: f8.clock.now });
    const origPull = f8.fakePorts.github.pull;
    vi.spyOn(f8.fakePorts.github, 'pull').mockResolvedValueOnce(null);
    await expect(f8.tick()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    vi.spyOn(f8.fakePorts.github, 'pull').mockImplementation(origPull);
    await f8.tick();
    expect(f8.current().state).toBe('awaiting_approval');
  });

  it('persists provisioning workspace before ensureWorkspace and leaves it tracked when run transitions to stopping during clone', async () => {
    const { store, run, mockWs, mockSup, tick, current } = fixture();
    const origEnsure = mockWs.workspace.ensureWorkspace;
    let stateBeforeResolve: string | undefined;
    vi.spyOn(mockWs.workspace, 'ensureWorkspace').mockImplementationOnce(async (input) => {
      stateBeforeResolve = store.workspace(run.id)?.state;
      const result = await origEnsure(input);
      store.transition(run.id, ['planning'], 'stopping', {});
      return result;
    });

    await tick();

    expect(stateBeforeResolve).toBe('provisioning');
    expect(current().state).toBe('stopping');
    expect(store.sessions(run.id)).toHaveLength(0);
    expect(store.workspace(run.id)).toMatchObject({
      runId: run.id,
      workspacePath: run.id,
      state: 'provisioning',
      retainUntil: null,
    });
    expect(mockWs.workspace.resetToHead).not.toHaveBeenCalled();
    expect(mockSup.supervisor.enqueue).not.toHaveBeenCalled();

    // If the run is already stopping before startPlanningTurn begins, it never reserves a workspace or clones.
    const fAlreadyStopped = fixture();
    fAlreadyStopped.store.transition(fAlreadyStopped.run.id, ['planning'], 'stopping', {});
    await fAlreadyStopped.tick();
    expect(fAlreadyStopped.store.workspace(fAlreadyStopped.run.id)).toBeUndefined();
    expect(fAlreadyStopped.mockWs.workspace.ensureWorkspace).not.toHaveBeenCalled();
  });

  it('does not create a session, mark workspace busy, or enqueue when run transitions to stopping during host.issue', async () => {
    // 1. host.issue returns issue while Stop lands concurrently -> launchPlannerTurn aborts atomically, leaving tracked provisioning row.
    const f1 = fixture();
    const origIssue1 = f1.fakePorts.github.issue;
    vi.spyOn(f1.fakePorts.github, 'issue').mockImplementationOnce(async (issueNumber) => {
      const issue = await origIssue1(issueNumber);
      f1.store.transition(f1.run.id, ['planning'], 'stopping', {});
      return issue;
    });

    await f1.tick();

    expect(f1.current().state).toBe('stopping');
    expect(f1.store.sessions(f1.run.id)).toHaveLength(0);
    expect(f1.store.workspace(f1.run.id)?.state).toBe('provisioning');
    expect(f1.mockSup.supervisor.enqueue).not.toHaveBeenCalled();

    // 2. host.issue returns null while Stop lands concurrently -> holdStartFailure leaves provisioning workspace untouched.
    const f2 = fixture();
    vi.spyOn(f2.fakePorts.github, 'issue').mockImplementationOnce(async () => {
      f2.store.transition(f2.run.id, ['planning'], 'stopping', {});
      return null;
    });

    await f2.tick();

    expect(f2.current().state).toBe('stopping');
    expect(f2.store.sessions(f2.run.id)).toHaveLength(0);
    expect(f2.store.workspace(f2.run.id)?.state).toBe('provisioning');
    expect(f2.mockSup.supervisor.enqueue).not.toHaveBeenCalled();
  });

  it('does not create a planner_fix session, mark workspace busy, or enqueue when run transitions to stopping during validation', async () => {
    const { store, run, clock, mockWs, mockSup, tick, current, planner } = fixture();

    await tick();
    const initial = planner()!;
    mockSup.liveIds.delete(initial.id);
    // Missing adr.md would normally trigger 1-shot planner_fix.
    mockWs.workingTree.set(planPath, planMarkdown(planV2));
    store.updateLocalTurn(initial.id, { status: 'completed', endedAt: clock.now });
    store.updateWorkspace(run.id, { state: 'ready' });
    vi.mocked(mockSup.supervisor.enqueue).mockClear();

    const origValidate = mockWs.workspace.validateChanges;
    vi.spyOn(mockWs.workspace, 'validateChanges').mockImplementationOnce(async (wsPath, signal) => {
      const result = await origValidate(wsPath, signal);
      store.transition(run.id, ['planning'], 'stopping', {});
      return result;
    });

    await tick();

    expect(current()).toMatchObject({ state: 'stopping', planCorrectionUsed: false });
    expect(store.sessions(run.id)).toHaveLength(1);
    expect(store.workspace(run.id)?.state).toBe('ready');
    expect(mockSup.supervisor.enqueue).not.toHaveBeenCalled();
  });

  it('pre-creates docs/plans/issue-<N>/, passes workspacePath & promptSummary, attaches prepareRetry on initial but omits on planner_fix (Review Focus #5), and records post-turn validation telemetry', async () => {
    const { existsSync, mkdirSync, mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createActivityEventBus } = await import('../../activity/bus.js');
    const { createActivityIngest } = await import('../../activity/ingest.js');

    const tempRoot = mkdtempSync(join(tmpdir(), 'factory-plan-dir-'));
    try {
      const bus = createActivityEventBus();
      const published: unknown[] = [];
      const f = fixture();
      const activityIngest = createActivityIngest({ store: f.store, bus, now: () => f.clock.now });
      bus.subscribe(f.run.id, (msg) => published.push(msg));
      const realWsPath = join(tempRoot, f.run.id);
      mkdirSync(realWsPath, { recursive: true });
      vi.mocked(f.mockWs.workspace.ensureWorkspace).mockResolvedValueOnce({
        workspacePath: realWsPath,
        relativePath: f.run.id,
        baseSha: fakeBaseMainSha,
        headSha: fakeBaseMainSha,
        diverged: false,
      });

      const baseCtx = f.ctx();
      const realWsPort = (await import('./workspace/workspace.js')).createGitWorkspacePort({ workspacesRoot: tempRoot });
      const ctxWithRealRoot = (): LocalPhaseContext => {
        const next = f.ctx();
        return {
          ...next,
          workspace: {
            ...f.mockWs.workspace,
            ...(realWsPort.ensureDirectory ? { ensureDirectory: realWsPort.ensureDirectory } : {}),
          },
          workspacesRoot: tempRoot,
          phaseCtx: { ...next.phaseCtx, activityIngest },
        };
      };
      expect(baseCtx).toBeDefined();

      // Tick 1: planner_initial pre-creates docs/plans/issue-42/, passes workspacePath & promptSummary & prepareRetry
      await factoryPlanning(ctxWithRealRoot());
      expect(existsSync(join(realWsPath, 'docs', 'plans', 'issue-42'))).toBe(true);
      const launch1 = f.mockSup.launched[0]!;
      expect(launch1.prompt).toContain(realWsPath);
      expect(launch1.promptSummary).toBeTruthy();
      expect(typeof launch1.prepareRetry).toBe('function');

      // Executing prepareRetry resets workspace and re-ensures docs/plans/issue-42/
      rmSync(join(realWsPath, 'docs', 'plans', 'issue-42'), { recursive: true, force: true });
      await launch1.prepareRetry!(new AbortController().signal);
      expect(existsSync(join(realWsPath, 'docs', 'plans', 'issue-42'))).toBe(true);

      // Complete planner_initial with missing plan.md -> triggers planner_fix WITHOUT prepareRetry and records validation telemetry
      const s1 = f.planner()!;
      f.mockSup.liveIds.delete(s1.id);
      f.store.updateLocalTurn(s1.id, { status: 'completed', endedAt: f.clock.now });
      await factoryPlanning(ctxWithRealRoot());

      const launch2 = f.mockSup.launched[1]!;
      expect(launch2.passKind).toBe('planner_fix');
      expect(launch2.prompt).toContain(realWsPath);
      expect(launch2.prepareRetry).toBeUndefined();
      expect(f.store.localTurn(s1.id)).toMatchObject({
        status: 'completed',
        failureCategory: 'validation',
        errorCode: 'PLAN_INVALID',
      });

      // Complete planner_fix still missing plan.md -> holds PLAN_INVALID with local wording + validation telemetry + validation activity event
      const s2 = f.planner()!;
      f.mockSup.liveIds.delete(s2.id);
      f.store.updateLocalTurn(s2.id, { status: 'completed', endedAt: f.clock.now });
      await factoryPlanning(ctxWithRealRoot());

      expect(f.current()).toMatchObject({
        state: 'needs_attention',
        attentionCode: 'PLAN_INVALID',
      });
      expect(f.current().attentionNote).toContain('The local planner did not produce docs/plans/issue-42/plan.md.');
      expect(f.current().attentionNote).not.toContain('pull request');
      expect(f.store.localTurn(s2.id)).toMatchObject({
        status: 'completed',
        failureCategory: 'validation',
        errorCode: 'PLAN_INVALID',
      });
      expect(f.store.activityEvents(f.run.id, { minLevel: 'error' }).some((e) => e.sdkType === 'supervisor.validation_error')).toBe(true);
      expect(published.length).toBeGreaterThan(0);

      // Thread 9 regression: WORKSPACE_ESCAPE from ensureDirectory holds WORKSPACE_ERROR and retains workspace
      const fBadDir = fixture();
      const badCtx: LocalPhaseContext = {
        ...fBadDir.ctx(),
        workspace: {
          ...fBadDir.mockWs.workspace,
          ensureDirectory: vi.fn(async () => {
            throw new Error('WORKSPACE_ESCAPE: Refusing to traverse non-directory or symlink "docs".');
          }),
        },
      };
      await factoryPlanning(badCtx);
      expect(fBadDir.current()).toMatchObject({
        state: 'needs_attention',
        attentionCode: 'WORKSPACE_ERROR',
      });
      expect(fBadDir.store.workspace(fBadDir.run.id)?.state).toBe('retained');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('wires factory-planner agent, bundledScripts, toolContext, and surfaces AGENT_QUESTION errorNote in needs_attention', async () => {
    const f = fixture();
    await f.tick();

    const launch = f.mockSup.launched[0]!;
    expect(launch.agent?.packageName).toBe('factory-planner');
    expect(launch.agent?.agentName).toBe('planner');
    expect(launch.toolContext).toMatchObject({
      issueNumber: 42,
      repository: 'org/repo',
    });
    expect(launch.prompt).toContain('Bundled verification scripts');
    expect(launch.prompt).toContain('validate-plan.mjs');

    const plannerSession = f.planner()!;
    const turn = f.store.localTurn(plannerSession.id)!;
    expect(turn.agentPackage).toBe('factory-planner');
    expect(turn.agentName).toBe('planner');
    expect(turn.agentScripts).toContain('validate-plan.mjs');

    // AGENT_QUESTION escalation transitions to needs_attention surfacing formatted question
    f.mockSup.liveIds.delete(plannerSession.id);
    f.store.updateLocalTurn(plannerSession.id, {
      status: 'failed',
      errorCode: 'AGENT_QUESTION',
      errorNote: 'Which auth provider?\nChoices:\n1. OAuth\n2. PAT',
      endedAt: f.clock.now,
    });
    await f.tick();

    expect(f.current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PLANNING_FAILED',
      attentionNote: 'Which auth provider?\nChoices:\n1. OAuth\n2. PAT',
    });

    // Retry planning with owner answer persisted in pendingFeedback -> replacement planner_initial turn includes fenced answer
    f.store.transition(f.run.id, ['needs_attention'], 'planning', {
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: 'Use OAuth (option 1).',
    });
    await f.tick();
    const retryLaunch = f.mockSup.launched.at(-1)!;
    expect(retryLaunch.passKind).toBe('planner_initial');
    expect(retryLaunch.prompt).toContain('<untrusted-data source="requester-guidance">');
    expect(retryLaunch.prompt).toContain('Use OAuth (option 1).');
  });
});
