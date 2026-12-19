import { join, resolve } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../../../../core/http/problems.js';
import { type PlanV2 } from '../../instructions/plan-v2.js';
import { openMigratedTestDb } from '../../../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore, type NewRun } from '../../store/store.js';
import { createEffectsRunner } from '../../effects-runner.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from '../../fake-ports.js';
import { marker } from '../../instructions/shared-instructions.js';
import type { PhaseContext, WorkModeStrategy } from '../../phase.js';
import type { PullFile, RunPorts } from '../../types.js';
import {
  commitSubject,
  pullMarkerSubject,
  pullSubject,
  resolveWorkspacePath,
  workspaceRetentionMs,
  type LocalPhaseContext,
} from './context.js';
import { toPullRequestHostPort } from './host-port.js';
import * as localInstructions from './instructions/builders.js';
import type { LocalSessionSupervisor, LocalTurnLaunch } from './sessions/supervisor.js';
import { factoryPlanning } from './planning.js';
import { recheckScope } from '../../phase-handoffs.js';
import { factoryWatch } from './watch.js';
import { runBranchName, type GitWorkspacePort, type WorkspaceValidation } from './workspace/workspace.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

const fence = '```';
const planV2: PlanV2 = {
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

const revisedPlanV2: PlanV2 = {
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
    resolutionDiff: vi.fn(),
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
  fakePorts.github.pullFiles = async (number) => {
    const pull = fakePorts.state.pulls.find((item) => item.number === number)!;
    const files = await mockWs.workspace.diffFiles(run.id, pull.baseSha!, pull.headSha);
    return { files, complete: true };
  };
  const mockSup = createMockSupervisor();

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

describe('factoryPlanning', () => {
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
    expect(mockSup.launched[0]!.prompt.includes('submit_plan')).toBe(true);
    expect(mockSup.launched[0]!.prompt.includes('## When to stop')).toBe(true);

    // Tick 2 while live: no-op.
    await tick();
    expect(mockSup.launched).toHaveLength(1);
    expect(current().state).toBe('planning');

    // Agent finishes writing only the two assigned documents.
    mockSup.liveIds.delete(active.id);
    mockWs.workingTree.set(planPath, planMarkdown(planV2));
    mockWs.workingTree.set(adrPath, adrMarkdown);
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
      outsideFiles: 0,
    });

    // Zero GitHub coding-agent API calls.
    expect(fakePorts.calls.every((call) =>
      !call.startsWith('tasks.') &&
      !call.startsWith('sessions.') &&
      call !== 'github.assignCopilot' &&
      call !== 'github.unassignCopilot' &&
      call !== 'github.requestCopilotReview' &&
      call !== 'github.createComment',
    )).toBe(true);
  });

  it.each(['worktree', 'commit'] as const)('valid plan plus source in the %s never reaches approval or publication', async (stage) => {
    const f = fixture();
    await f.tick();
    const active = f.planner()!;
    f.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f.mockWs.workingTree.set(adrPath, adrMarkdown);
    if (stage === 'worktree') f.mockWs.workingTree.set('src/rows.ts', 'edited');
    else f.mockWs.setExtraDiffFiles([{ path: planPath, previousPath: 'src/rows.ts' }]);
    f.store.updateLocalTurn(active.id, { status: 'completed', endedAt: f.clock.now });

    await f.tick();
    expect(f.mockWs.pushedCount).toBe(0);
    expect(f.mockWs.commitCalls).toHaveLength(stage === 'worktree' ? 0 : 1);
    expect(f.store.revisions(f.run.id)).toHaveLength(0);
    expect(f.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PHASE_SCOPE_INVALID' });
    expect(f.planner()).toBeUndefined();
    expect(f.mockWs.resetCalls.at(-1)?.expectedSha).toBe(fakeBaseMainSha);
    expect(f.store.workspace(f.run.id)).toMatchObject({ headSha: fakeBaseMainSha, state: 'retained' });
    await recheckScope(f.ctx().phaseCtx, f.store.scopeHold(f.run.id)!);
    expect(f.current().state).toBe('planning');
    expect(f.mockSup.launched).toHaveLength(1);
    f.mockWs.setExtraDiffFiles([]);
    await f.tick();
    expect(f.mockSup.launched.at(-1)?.passKind).toBe('planner_initial');
  });

  it('validates the committed plan and ADR before a resumed push, not only the draft', async () => {
    const f = fixture();
    await f.tick();
    const active = f.planner()!;
    const sha = 'e'.repeat(40);
    f.mockWs.committedTrees.set(sha, new Map([[planPath, planMarkdown(planV2)]]));
    f.store.updateLocalTurn(active.id, { status: 'completed', resultSha: sha });
    await f.tick();
    expect(f.mockWs.pushedCount).toBe(0);
    expect(f.store.revisions(f.run.id)).toHaveLength(0);
    expect(f.current().state).toBe('needs_attention');
  });

  it('does not retry an isolated unpublished planner on a branch created by somebody else', async () => {
    const f = fixture();
    await f.tick();
    f.mockWs.workingTree.set('src/rows.ts', 'unapproved');
    f.store.updateLocalTurn(f.planner()!.id, { status: 'completed' });
    await f.tick();
    const hold = f.store.scopeHold(f.run.id)!;
    f.fakePorts.state.branchHeads.set(hold.branchName!, 'e'.repeat(40));
    await recheckScope(f.ctx().phaseCtx, hold);
    expect(f.current().state).toBe('needs_attention');
    expect(f.mockWs.pushedCount).toBe(0);
  });

  it('requires explicit recovery when the transferred unpublished planner can no longer clone its baseline', async () => {
    const f = fixture();
    const runId = f.run.id;
    const planner = f.store.addSession({
      runId, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'auto',
      reasoningEffort: null, sessionId: null, headSha: fakeBaseMainSha, pendingTurnId: null,
    });
    f.store.updateSession(planner.id, { active: false });
    f.store.setScopeHold(runId, {
      id: 'restored', pass: 'planner_initial', pieceId: null, attempt: null, sessionRowId: planner.id,
      branchName: runBranchName(42, runId), pullNumber: null, startSha: fakeBaseMainSha,
      baseSha: fakeBaseMainSha, observedHeadSha: fakeBaseMainSha, cause: 'UNPUBLISHED', paths: [],
    });
    f.store.block(runId, 'needs_attention', 'PHASE_SCOPE_INVALID');
    const hold = f.store.scopeHold(runId)!;
    for (const patch of [{ sessionRowId: null }, { baseSha: null }]) {
      const incomplete = { ...hold, ...patch };
      f.store.setScopeHold(runId, incomplete);
      await expect(recheckScope(f.ctx().phaseCtx, incomplete)).rejects.toThrow('ARTIFACT_BRANCH_NEEDS_RECOVERY');
      expect(f.store.scopeHold(runId)).toEqual(incomplete);
    }
    f.store.setScopeHold(runId, hold);
    f.fakePorts.state.branchHeads.set('main', 'f'.repeat(40));
    await expect(recheckScope(f.ctx().phaseCtx, hold)).rejects.toThrow('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    expect(f.store.scopeHold(runId)).toEqual(hold);
    f.fakePorts.state.branchHeads.set('main', fakeBaseMainSha);
    await recheckScope(f.ctx().phaseCtx, hold);
    expect(f.store.scopeHold(runId)).toBeNull();
    expect(f.mockSup.launched).toHaveLength(0);
    vi.mocked(f.mockWs.workspace.ensureWorkspace).mockResolvedValueOnce({
      workspacePath: join(f.workspacesRoot, runId), relativePath: runId,
      headSha: 'f'.repeat(40), baseSha: 'f'.repeat(40), diverged: false,
    });
    await f.tick();
    expect(f.mockSup.launched).toHaveLength(0);
    expect(f.current().attentionCode).toBe('WORKSPACE_DIVERGED');
  });

  it('treats inherited edits on an existing run branch as published before opening a PR', async () => {
    const f = fixture();
    const headSha = 'd'.repeat(40);
    const branchName = runBranchName(42, f.run.id);
    f.mockWs.committedTrees.set(headSha, new Map([['src/extra.ts', 'existing code']]));
    f.fakePorts.state.branchHeads.set(branchName, headSha);
    vi.mocked(f.mockWs.workspace.ensureWorkspace).mockResolvedValueOnce({
      workspacePath: join(f.workspacesRoot, f.run.id), relativePath: f.run.id,
      headSha, baseSha: fakeBaseMainSha, diverged: false,
    });
    await f.tick();
    expect(f.current().attentionCode).toBe('PHASE_SCOPE_INVALID');
    expect(f.store.scopeHold(f.run.id)).toMatchObject({
      branchName, baseSha: fakeBaseMainSha, startSha: headSha, cause: 'PHASE_SCOPE_INVALID', paths: ['src/extra.ts'],
    });
    expect(f.mockSup.launched).toHaveLength(0);
    expect(f.mockWs.resetCalls).toHaveLength(0);
    expect(f.mockWs.pushedCount).toBe(0);
  });

  it('preserves the launch base separately from a pre-existing run branch after workspace loss', async () => {
    const f = fixture();
    const headSha = 'd'.repeat(40);
    f.mockWs.committedTrees.set(headSha, new Map([[adrPath, adrMarkdown]]));
    vi.mocked(f.mockWs.workspace.ensureWorkspace).mockResolvedValueOnce({
      workspacePath: join(f.workspacesRoot, f.run.id), relativePath: f.run.id,
      headSha, baseSha: fakeBaseMainSha, diverged: false,
    });
    await f.tick();
    const planner = f.planner()!;
    expect(f.store.localTurn(planner.id)?.baseSha).toBe(headSha);
    f.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f.store.updateLocalTurn(planner.id, { status: 'completed' });
    await f.tick();
    expect(f.current().state).toBe('awaiting_approval');
    f.store.updateWorkspace(f.run.id, { baseSha: null });
    f.fakePorts.state.pulls[0]!.headSha = 'e'.repeat(40);
    await factoryWatch(f.ctx());
    expect(f.store.scopeHold(f.run.id)?.baseSha).toBe(fakeBaseMainSha);
  });

  it.each(['recorded', 'missing'] as const)('never rebases a revision onto a new target when the original SHA is %s', async (base) => {
    const f = fixture();
    const id = f.run.id;
    await f.tick();
    f.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f.mockWs.workingTree.set(adrPath, adrMarkdown);
    f.store.updateLocalTurn(f.planner()!.id, { status: 'completed' });
    await f.tick();
    const headSha = f.current().pull!.headSha;
    f.store.decideRevision(id, 1, 'request_changes', 'Clarify the approach.');
    f.store.transition(id, ['awaiting_approval'], 'planning', { pendingFeedback: 'Clarify the approach.' });
    f.store.updateWorkspace(id, { baseSha: null });
    if (base === 'missing') f.db.prepare('UPDATE run_sessions SET head_sha=NULL WHERE run_id=?').run(id);
    vi.mocked(f.mockWs.workspace.ensureWorkspace).mockResolvedValueOnce({
      workspacePath: join(f.workspacesRoot, id), relativePath: id, headSha, baseSha: 'e'.repeat(40), diverged: false,
    });
    await f.tick();
    if (base === 'missing') {
      expect(f.store.scopeHold(id)).toMatchObject({ cause: 'PHASE_DIFF_INCOMPLETE', baseSha: null });
      expect(f.mockSup.launched).toHaveLength(1);
    } else {
      expect(f.store.workspace(id)?.baseSha).toBe(fakeBaseMainSha);
      expect(f.store.localTurn(f.planner()!.id)?.baseSha).toBe(headSha);
    }
  });

  it.each(['completed', 'failed'] as const)('cannot replace a missing launch SHA after a %s pre-PR turn', async (status) => {
    const f = fixture();
    await f.tick();
    f.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f.mockWs.workingTree.set(adrPath, adrMarkdown);
    f.store.updateLocalTurn(f.planner()!.id, { status });
    f.store.updateWorkspace(f.run.id, { baseSha: null });
    f.db.prepare('UPDATE run_sessions SET head_sha=NULL WHERE run_id=?').run(f.run.id);
    await f.tick();
    if (status === 'failed') {
      f.store.transition(f.run.id, ['needs_attention'], 'planning', { attentionCode: null });
      await f.tick();
    }
    expect(f.store.scopeHold(f.run.id)).toMatchObject({ cause: 'PHASE_DIFF_INCOMPLETE', baseSha: null });
    expect(f.mockSup.launched).toHaveLength(1);
    expect(f.mockWs.pushedCount).toBe(0);
    expect(f.store.revisions(f.run.id)).toEqual([]);
  });

  it('does not create a PR after a stop during the branch freshness read', async () => {
    const f = fixture();
    await f.tick();
    f.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f.mockWs.workingTree.set(adrPath, adrMarkdown);
    f.store.updateLocalTurn(f.planner()!.id, { status: 'completed' });
    const read = f.fakePorts.github.branch;
    vi.spyOn(f.fakePorts.github, 'branch').mockImplementationOnce(async (ref) => {
      f.store.transition(f.run.id, ['planning'], 'stopping');
      return read(ref);
    });
    await f.tick();
    expect(f.current().state).toBe('stopping');
    expect(f.fakePorts.state.pulls).toHaveLength(0);
    expect(f.store.revisions(f.run.id)).toHaveLength(0);
  });

  it.each(['validation', 'listing'] as const)('respects a concurrent stop during publication %s', async (at) => {
    const f = fixture();
    await f.tick();
    f.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f.mockWs.workingTree.set(adrPath, adrMarkdown);
    f.store.updateLocalTurn(f.planner()!.id, { status: 'completed' });
    const stop = () => f.store.transition(f.run.id, ['planning'], 'stopping');
    if (at === 'validation') {
      vi.mocked(f.mockWs.workspace.isAncestor).mockImplementationOnce(async () => {
        stop();
        return true;
      });
    } else {
      const read = f.fakePorts.github.pullFiles;
      vi.spyOn(f.fakePorts.github, 'pullFiles').mockImplementationOnce(async (number) => {
        stop();
        return read(number);
      });
    }
    await f.tick();
    expect(f.current().state).toBe('stopping');
    expect(f.store.revisions(f.run.id)).toHaveLength(0);
    expect(f.mockWs.pushedCount).toBe(at === 'validation' ? 0 : 1);
  });

  it('does not push an ADR-only revision, or retain approval after a subsequent external edit', async () => {
    const f = fixture();
    await f.tick();
    f.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f.mockWs.workingTree.set(adrPath, adrMarkdown);
    f.store.updateLocalTurn(f.planner()!.id, { status: 'completed' });
    await f.tick();
    const id = f.run.id;
    await factoryWatch(f.ctx());
    expect(f.current().state).toBe('awaiting_approval');
    f.store.decideRevision(id, 1, 'request_changes', 'Revise the plan');
    f.store.transition(id, ['awaiting_approval'], 'planning', { pendingFeedback: 'Revise the plan' });
    await f.tick();
    f.mockWs.workingTree.set(adrPath, `${adrMarkdown}\n\nOnly an ADR edit.`);
    f.store.updateLocalTurn(f.planner()!.id, { status: 'completed' });
    await f.tick();
    expect(f.mockWs.pushedCount).toBe(1);
    expect(f.current().attentionCode).toBe('PLAN_UNCHANGED');
    expect(f.store.revisions(id)).toHaveLength(1);
    f.store.transition(id, ['needs_attention'], 'awaiting_approval', { attentionCode: null });
    f.fakePorts.state.pulls[0]!.headSha = 'e'.repeat(40);
    await factoryWatch(f.ctx());
    expect(f.current().attentionCode).toBe('PHASE_SCOPE_INVALID');
  });

  it('holds a committed tree that is not descended from the turn start before any push', async () => {
    const f = fixture();
    await f.tick();
    f.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f.mockWs.workingTree.set(adrPath, adrMarkdown);
    f.store.updateLocalTurn(f.planner()!.id, { status: 'completed' });
    vi.mocked(f.mockWs.workspace.isAncestor).mockResolvedValueOnce(false);
    await f.tick();
    expect(f.mockWs.pushedCount).toBe(0);
    expect(f.current().state).toBe('needs_attention');
  });

  it('rechecks the published PR after creating it instead of overwriting a moved head', async () => {
    const f = fixture();
    await f.tick();
    f.mockWs.workingTree.set(planPath, planMarkdown(planV2));
    f.mockWs.workingTree.set(adrPath, adrMarkdown);
    f.store.updateLocalTurn(f.planner()!.id, { status: 'completed' });
    const create = f.fakePorts.github.createPull;
    vi.spyOn(f.fakePorts.github, 'createPull').mockImplementationOnce(async (input) => {
      const pr = await create(input);
      f.fakePorts.state.pulls[0]!.headSha = 'e'.repeat(40);
      return pr;
    });
    await f.tick();
    expect(f.mockWs.pushedCount).toBe(1);
    expect(f.store.revisions(f.run.id)).toHaveLength(0);
    expect(f.current().attentionCode).toBe('PHASE_DIFF_INCOMPLETE');
    expect(f.store.scopeHold(f.run.id)).toMatchObject({ pullNumber: 43, observedHeadSha: 'e'.repeat(40) });
  });

  it('recovers an already confirmed pre-PR push without resetting its branch, repeating the push or launching another planner', async () => {
    const f = fixture();
    const id = f.run.id;
    const branch = runBranchName(42, id);
    const bad = '1'.repeat(40);
    await f.tick();
    const row = f.planner()!;
    const docs = new Map([[planPath, planMarkdown(planV2)], [adrPath, adrMarkdown]]);
    f.mockWs.committedTrees.set(bad, new Map(docs).set('src/extra.ts', 'unexpected'));
    f.store.updateLocalTurn(row.id, { status: 'completed', resultSha: bad });
    const push = f.effects.reserve({ runId: id, pieceId: null, generation: 1, kind: 'push_branch', subject: commitSubject(branch, bad) });
    f.effects.begin(push.id);
    f.effects.confirm(push.id, bad);
    f.fakePorts.state.branchHeads.set(branch, bad);
    await f.tick();
    expect(f.current().attentionCode).toBe('PHASE_SCOPE_INVALID');
    expect(f.mockWs.resetCalls).toHaveLength(1);
    const corrected = '2'.repeat(40);
    f.fakePorts.state.files.set(fakeBaseMainSha, new Map());
    f.fakePorts.state.ancestry.set(corrected, new Set([bad, fakeBaseMainSha]));
    f.fakePorts.state.files.set(corrected, docs);
    f.mockWs.committedTrees.set(corrected, docs);
    f.fakePorts.state.branchHeads.set(branch, corrected);
    const ctx = f.ctx();
    ctx.phaseCtx.ports = f.fakePorts;
    await recheckScope(ctx.phaseCtx, f.store.scopeHold(id)!);
    expect(f.fakePorts.state.pulls).toHaveLength(0);
    await factoryPlanning({ ...ctx, run: f.current(), phaseCtx: { ...ctx.phaseCtx, run: f.current() } });
    expect(f.current()).toMatchObject({ state: 'awaiting_approval', pull: { headSha: corrected } });
    expect(f.store.revisions(id)).toHaveLength(1);
    expect(f.mockSup.launched).toHaveLength(1);
    expect(f.mockWs.pushedCount).toBe(0);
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
      attentionCode: 'PHASE_SCOPE_INVALID',
    });
    expect(current().attentionNote).toContain('.github/workflows/ci.yml');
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
      attentionCode: 'PHASE_SCOPE_INVALID',
    });
    const note = current().attentionNote ?? '';
    expect(note).toContain('.github/workflows/');
    expect(store.scopeHold(run.id)?.paths).toHaveLength(20);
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

      // Complete planner_fix still missing plan.md -> holds PLAN_INVALID with local wording + validation telemetry + console error event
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
      expect(f.store.localSessionEvents(f.run.id)).toEqual([]);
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
