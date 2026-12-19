import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../../../../../core/http/problems.js';
import type { PlanV2 } from '../../../instructions/plan-v2.js';
import { verdictProblemNote, type VerdictV2 } from '../../../instructions/verdict-v2.js';
import { openMigratedTestDb } from '../../../../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from '../../../store/run-effects.js';
import { createRunStore, type NewRun } from '../../../store/store.js';
import { createEffectsRunner } from '../../../effects-runner.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from '../../../fake-ports.js';
import { reviewPath } from '../../github-managed/documents.js';
import { pieceNotes } from '../../github-managed/pieces.js';
import type { PhaseContext, WorkModeStrategy } from '../../../phase.js';
import { holdScope, recheckScope } from '../../../phase-handoffs.js';
import { readReviewEvidence } from '../../../review-evidence.js';
import { runLimits, type Plan, type PullFile, type PullInfo, type RunPorts } from '../../../types.js';
import { commitSubject, workspaceRetentionMs, type LocalPhaseContext } from '../context.js';
import { toPullRequestHostPort } from '../host-port.js';
import * as localInstructions from '../instructions/builders.js';
import type { LocalSessionSupervisor, LocalTurnLaunch } from '../sessions/supervisor.js';
import { factoryPieces } from './pieces.js';
import * as visualEvidence from '../visual-evidence.js';
import { runBranchName, type GitWorkspacePort, type WorkspaceValidation } from '../workspace/workspace.js';

const databases: SQLite.Database[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const fence = '```';
const planHeadSha = '1111111111111111111111111111111111111111';

const twoPiecePlanV2: PlanV2 = {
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
    {
      id: 'paged-api',
      title: 'Expose paged import results API',
      scope: 'Return streamed import results with cursor pagination.',
      targetPaths: ['src/imports/api.ts', 'src/imports/api.test.ts'],
      acceptanceChecks: ['GET /imports returns cursor-paged rows'],
      verification: ['npx vitest run src/imports/api.test.ts'],
      dependsOn: ['stream-rows'],
      visualEvidenceRequired: false,
    },
  ],
};

const singlePiecePlanV2: PlanV2 = {
  ...twoPiecePlanV2,
  pieces: [twoPiecePlanV2.pieces[0]!],
};

const legacyPlanV1: Plan = {
  summary: 'Legacy summary for CSV streaming.',
  pieces: [
    {
      id: 'stream-rows',
      title: 'Stream rows from the CSV parser',
      scope: 'Yield rows incrementally instead of buffering the entire file.',
      acceptanceChecks: ['100,000-row imports keep memory flat'],
      dependsOn: [],
    },
  ],
};

const reviewMarkdown = (verdict: VerdictV2) => [
  '# Piece Review',
  '',
  'Reviewed the implementation against all acceptance criteria and verified tests.',
  '',
  `${fence}json`,
  JSON.stringify(verdict, null, 2),
  fence,
].join('\n');

const approveVerdict = (pieceId: string, round: number, headSha: string): VerdictV2 => ({
  schemaVersion: 2,
  pieceId,
  round,
  headSha,
  verdict: 'approve',
  criteriaChecks: [
    { index: 1, status: 'pass', evidence: 'Verified implementation and unit tests pass.' },
  ],
  findings: [],
});

const changesRequestedVerdict = (pieceId: string, round: number, headSha: string): VerdictV2 => ({
  schemaVersion: 2,
  pieceId,
  round,
  headSha,
  verdict: 'changes_requested',
  criteriaChecks: [
    { index: 1, status: 'fail', evidence: 'Parser still buffers all rows before yielding.' },
  ],
  findings: [
    {
      severity: 'high',
      criterionIndex: 1,
      path: 'src/imports/parser.ts',
      line: 42,
      summary: 'parseRows buffers every row into an array.',
      suggestion: 'Yield parsed rows lazily with an async generator.',
    },
  ],
});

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
      fileAt: fakePorts.github.fileAt,
      fileForScan: fakePorts.github.fileForScan,
      failureEvidence: (sha) => fakePorts.github.failureEvidence!(sha),
      previewPullFile: forbiddenCall('github.previewPullFile'),
      compare: fakePorts.github.compare,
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
  let currentHead = planHeadSha;
  let commitCounter = 0;
  let diverged = false;
  let validationOverride: WorkspaceValidation | null = null;
  let commitReturnsNull = false;
  let pushError: Error | null = null;
  let onEnsureWorkspace: (() => void) | null = null;
  let onResetToHead: (() => void) | null = null;
  let resetCalls: Array<{ workspacePath: string; expectedSha: string }> = [];
  let commitCalls: Array<{ workspacePath: string; message: string; authorName: string; authorEmail: string; runId: string }> = [];
  let pushCalls: Array<{ workspacePath: string; branchName: string; expectedSha: string }> = [];
  let ensureCalls: Array<{ runId: string; branchName: string; expectedHeadSha: string | null | undefined }> = [];

  committedTrees.set(fakeBaseMainSha, new Map());
  committedTrees.set(planHeadSha, new Map());

  const workspace: GitWorkspacePort = {
    ensureWorkspace: vi.fn(async ({ runId, branchName, expectedHeadSha }) => {
      ensureCalls.push({ runId, branchName, expectedHeadSha });
      if (onEnsureWorkspace) onEnsureWorkspace();
      const headSha = expectedHeadSha ?? planHeadSha;
      currentHead = headSha;
      return {
        workspacePath: join(resolve(workspacesRoot), runId),
        relativePath: runId,
        baseSha: fakeBaseMainSha,
        headSha,
        diverged,
      };
    }),
    resetToHead: vi.fn(async (workspacePath, expectedSha) => {
      resetCalls.push({ workspacePath, expectedSha });
      if (onResetToHead) onResetToHead();
      currentHead = expectedSha;
      workingTree.clear();
    }),
    validateChanges: vi.fn<GitWorkspacePort['validateChanges']>(async (_ws, _signal, options) => {
      if (validationOverride) return validationOverride;
      return {
        ok: true as const,
        files: [...workingTree.keys()].map((path) => ({ path, previousPath: null })),
        ...(options?.readHead && { headSha: currentHead }),
      };
    }),
    diffFiles: vi.fn(async (_ws, baseSha, headSha): Promise<PullFile[]> => {
      const base = committedTrees.get(baseSha) ?? new Map<string, string>();
      const head = committedTrees.get(headSha) ?? new Map<string, string>();
      return [...new Set([...base.keys(), ...head.keys()])]
        .filter((path) => base.get(path) !== head.get(path))
        .map((path) => ({ path, previousPath: null }));
    }),
    readFile: vi.fn(async (_workspacePath, relativePath, ref) => {
      if (ref !== undefined) {
        return committedTrees.get(ref)?.get(relativePath) ?? null;
      }
      return workingTree.get(relativePath) ?? committedTrees.get(currentHead)?.get(relativePath) ?? null;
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
      const sha = `a00000000000000000000000000000000000000${commitCounter}`;
      const merged = new Map(committedTrees.get(currentHead) ?? []);
      for (const [k, v] of workingTree) merged.set(k, v);
      committedTrees.set(sha, merged);
      currentHead = sha;
      const files = [...workingTree.keys()].map((path) => ({ path, previousPath: null }));
      workingTree.clear();
      return { sha, files };
    }),
    push: vi.fn(async ({ workspacePath, branchName, expectedSha }) => {
      pushCalls.push({ workspacePath, branchName, expectedSha });
      if (pushError) {
        const err = pushError;
        pushError = null;
        throw err;
      }
      const previous = fakePorts.state.branchHeads.get(branchName);
      if (previous) {
        fakePorts.state.ancestry.set(expectedSha, new Set([previous, ...(fakePorts.state.ancestry.get(previous) ?? [])]));
      }
      fakePorts.state.files.set(expectedSha, new Map(committedTrees.get(expectedSha)));
      fakePorts.state.branchHeads.set(branchName, expectedSha);
      const existingPull = fakePorts.state.pulls.find((p) => p.headRef === branchName);
      if (existingPull) {
        existingPull.headSha = expectedSha;
      }
      return { sha: expectedSha };
    }),
    syncBaseAndTestMerge: vi.fn(async () => ({
      baseSha: fakeBaseMainSha,
      headSha: planHeadSha,
      behindCount: 0,
      hasConflicts: false,
      conflictedFiles: [],
    })),
    startConflictMerge: vi.fn(async () => ({ baseSha: fakeBaseMainSha, conflictedFiles: [] })),
    resolutionDiff: vi.fn(),
    abortMergeIfActive: vi.fn(async () => undefined),
    scanConflictMarkers: vi.fn(async () => 'clean' as const),
    isAncestor: vi.fn(async () => true),
    cleanup: vi.fn(async () => undefined),
  };

  return {
    workspace,
    workingTree,
    committedTrees,
    setDiverged: (value: boolean) => { diverged = value; },
    setValidationOverride: (value: WorkspaceValidation | null) => { validationOverride = value; },
    setCommitReturnsNull: (value: boolean) => { commitReturnsNull = value; },
    setPushError: (err: Error | null) => { pushError = err; },
    setOnEnsureWorkspace: (cb: (() => void) | null) => { onEnsureWorkspace = cb; },
    setOnResetToHead: (cb: (() => void) | null) => { onResetToHead = cb; },
    get resetCalls() { return resetCalls; },
    get commitCalls() { return commitCalls; },
    get pushCalls() { return pushCalls; },
    get ensureCalls() { return ensureCalls; },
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

interface FixtureOptions {
  plan?: Plan;
  patch?: Partial<NewRun>;
  visualEvidenceEnabled?: boolean;
  workspacesRoot?: string;
  withPull?: boolean;
  withWorkspace?: boolean;
  signal?: AbortSignal;
}

function fixture(options: FixtureOptions = {}) {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 2_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const fakePorts = createFakePorts();
  fakePorts.state.now = now;
  const run = seedRun(db, store, { workMode: 'factory_managed', ...options.patch });
  const runner = createEffectsRunner({ effects, store, now });
  const strictPorts = createStrictPorts(fakePorts);
  const workspacesRoot = options.workspacesRoot ?? resolve('test-workspaces-root');
  const mockWs = createMockWorkspace(workspacesRoot, fakePorts);
  const mockSup = createMockSupervisor();
  const branchName = runBranchName(run.parentIssueNumber, run.id);

  const plan = options.plan ?? singlePiecePlanV2;
  store.appendRevision(run.id, plan, { headSha: planHeadSha, outsideFiles: 0 });
  store.transition(run.id, ['planning'], 'awaiting_approval');
  store.decideRevision(run.id, 1, 'approve', null);
  store.createPieces(run.id, plan);
  store.transition(run.id, ['awaiting_approval'], 'working');

  if (options.withPull !== false) {
    fakePorts.state.branchHeads.set(branchName, planHeadSha);
    fakePorts.state.files.set(planHeadSha, new Map());
    fakePorts.state.pulls.push({
      number: 7,
      url: 'https://github.com/org/repo/pull/7',
      headSha: planHeadSha,
      headRef: branchName,
      headRepoId: run.providerRepoId,
      baseRef: 'main',
      state: 'open',
      merged: false,
      draft: true,
      authorLogin: 'alice',
      body: 'Closes #42\n\n## Summary\n\nPlan summary.',
      files: [],
      complete: true,
      closingIssueNumbers: [42],
    });
    store.setPull(run.id, {
      number: 7,
      url: 'https://github.com/org/repo/pull/7',
      headSha: planHeadSha,
      draft: true,
    });
  }

  if (options.withWorkspace !== false) {
    store.upsertWorkspace({
      runId: run.id,
      branchName,
      workspacePath: run.id,
      baseSha: fakeBaseMainSha,
      headSha: planHeadSha,
      pushedSha: planHeadSha,
      state: 'ready',
      retainUntil: null,
    });
  }

  const onAllPiecesReady = vi.fn(async (_ctx: LocalPhaseContext, _pull: PullInfo) => undefined);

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

  const postReview = (verdict: VerdictV2) => {
    const { pieceId } = verdict;
    const reviewer = store.addSession({
      runId: run.id, pieceId, role: 'reviewer', workMode: 'factory_managed', model: 'claude-sonnet',
      reasoningEffort: null, sessionId: null, headSha: verdict.headSha, pendingTurnId: null,
    });
    store.updateSession(reviewer.id, { active: false });
    store.addRound({ runId: run.id, pieceId, headSha: verdict.headSha, reviewerSession: reviewer.id });
    const headSha = fakePorts.copilot.commit(7, { [reviewPath(42, pieceId, verdict.round)]: reviewMarkdown(verdict) });
    fakePorts.state.branchHeads.set(branchName, headSha);
    mockWs.committedTrees.set(headSha, new Map(fakePorts.state.files.get(headSha)));
    store.updateWorkspace(run.id, { headSha, pushedSha: headSha });
    store.setPull(run.id, { ...store.run(run.id)!.pull!, headSha });
    store.updateRound(run.id, pieceId, verdict.round, { state: 'posted', verdict });
    store.updatePiece(run.id, pieceId, { state: 'in_review' });
    return headSha;
  };

  return {
    db,
    clock,
    store,
    effects,
    fakePorts,
    run,
    runner,
    branchName,
    workspacesRoot,
    mockWs,
    mockSup,
    onAllPiecesReady,
    ctx,
    postReview,
    tick: () => factoryPieces(ctx(), onAllPiecesReady),
    current: () => store.run(run.id)!,
    piece: (pieceId = 'stream-rows') => store.pieces(run.id).find((p) => p.pieceId === pieceId)!,
  };
}

describe('factoryPieces — watch, completion, and blocker gating', () => {
  it('returns early when pull request is missing or closed', async () => {
    const noPull = fixture({ withPull: false });
    await noPull.tick();
    expect(noPull.mockSup.launched).toHaveLength(0);
    expect(noPull.onAllPiecesReady).not.toHaveBeenCalled();

    const closed = fixture();
    closed.fakePorts.state.pulls[0]!.state = 'closed';
    await closed.tick();
    expect(closed.current().state).toBe('needs_attention');
    expect(closed.current().attentionCode).toBe('PULL_CLOSED');
    expect(closed.mockSup.launched).toHaveLength(0);
  });

  it('returns early without acting when run is stopping', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['working'], 'stopping');
    await f.tick();
    expect(f.mockSup.launched).toHaveLength(0);
    expect(f.onAllPiecesReady).not.toHaveBeenCalled();
  });

  it('unparks a parked run and invokes onAllPiecesReady when all pieces are ready or skipped', async () => {
    const f = fixture({ plan: twoPiecePlanV2 });
    f.store.updatePiece(f.run.id, 'stream-rows', { state: 'ready', openFindings: 0 });
    f.store.updatePiece(f.run.id, 'paged-api', { state: 'skipped' });
    f.store.transition(f.run.id, ['working'], 'needs_attention', {
      attentionCode: 'PIECES_BLOCKED',
      attentionNote: null,
    });

    await f.tick();

    expect(f.current().state).toBe('working');
    expect(f.current().attentionCode).toBeNull();
    expect(f.onAllPiecesReady).toHaveBeenCalledTimes(1);
    expect(f.onAllPiecesReady.mock.calls[0]![1].number).toBe(7);
  });

  it('withholds the final handoff after a protected review file changes on the run branch', async () => {
    const f = fixture();
    f.store.updatePiece(f.run.id, 'stream-rows', { state: 'ready', openFindings: 0 });
    const path = reviewPath(42, 'stream-rows', 1);
    const changed = f.fakePorts.copilot.commit(7, { [path]: 'late edit' });
    await f.tick();
    expect(f.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PHASE_SCOPE_INVALID' });
    expect(f.store.scopeHold(f.run.id)).toMatchObject({ startSha: planHeadSha, observedHeadSha: changed, paths: [path] });
    expect(f.onAllPiecesReady).not.toHaveBeenCalled();
    expect(f.mockSup.launched).toHaveLength(0);
  });

  it('parks run when current piece has a non-moving blocker without launching sessions', async () => {
    const f = fixture();
    f.store.updatePiece(f.run.id, 'stream-rows', { blocker: 'implementer_failed' });

    await f.tick();

    expect(f.current().state).toBe('needs_attention');
    expect(f.current().attentionCode).toBe('PIECES_BLOCKED');
    expect(f.mockSup.launched).toHaveLength(0);
  });

  it('unparks run when current piece blocker was cleared and advances piece', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['working'], 'needs_attention', {
      attentionCode: 'PIECES_BLOCKED',
      attentionNote: null,
    });

    await f.tick();

    expect(f.current().state).toBe('working');
    expect(f.current().attentionCode).toBeNull();
    expect(f.piece().state).toBe('implementing');
    expect(f.mockSup.launched).toHaveLength(1);
  });
});

describe('factoryPieces — pending -> implement_piece', () => {
  it('ensures workspace, resets dirty files, persists session + turn atomically, and enqueues implement_piece', async () => {
    const f = fixture();
    f.store.updatePiece(f.run.id, 'stream-rows', { retryGuidance: 'Use async generators.' });

    await f.tick();

    expect(f.mockWs.ensureCalls).toEqual([
      { runId: f.run.id, branchName: f.branchName, expectedHeadSha: planHeadSha },
    ]);
    expect(f.mockWs.resetCalls).toHaveLength(1);
    expect(f.mockWs.resetCalls[0]!.expectedSha).toBe(planHeadSha);

    const piece = f.piece();
    expect(piece.state).toBe('implementing');
    expect(piece.attempts).toBe(1);
    expect(piece.assignedAt).toBe(2_000_000);
    expect(piece.blocker).toBeNull();
    expect(piece.retryGuidance).toBeNull();

    expect(f.store.workspace(f.run.id)?.state).toBe('busy');
    const session = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    expect(session).toBeDefined();
    expect(session.workMode).toBe('factory_managed');
    expect(session.model).toBe(f.run.implementer.model);
    expect(session.headSha).toBe(planHeadSha);
    expect(session.pendingTurnId).toBe('implement_piece');
    expect(f.store.reviewControl(f.run.id, 'stream-rows')?.pieceStartSha).toBe(planHeadSha);

    const turn = f.store.localTurn(session.id)!;
    expect(turn.passKind).toBe('implement_piece');
    expect(turn.baseSha).toBe(planHeadSha);
    expect(turn.status).toBe('queued');

    expect(f.mockSup.launched).toHaveLength(1);
    expect(f.mockSup.launched[0]!.passKind).toBe('implement_piece');
    expect(f.mockSup.launched[0]!.pieceId).toBe('stream-rows');
    expect(f.mockSup.launched[0]!.prompt).toContain('Use async generators.');
  });

  it('supports legacy Plan V1 approved plans', async () => {
    const f = fixture({ plan: legacyPlanV1 });
    await f.tick();
    expect(f.piece().state).toBe('implementing');
    expect(f.mockSup.launched).toHaveLength(1);
    expect(f.mockSup.launched[0]!.passKind).toBe('implement_piece');
  });

  it('holds PLAN_INCOMPATIBLE when approved plan schema is invalid', async () => {
    const f = fixture();
    // Corrupt the approved plan JSON in DB so neither V2 nor legacy V1 schema matches.
    f.db.prepare('UPDATE run_plan_revisions SET plan_json = ? WHERE run_id = ?')
      .run(JSON.stringify({ summary: '', pieces: [] }), f.run.id);

    await f.tick();

    expect(f.current().state).toBe('needs_attention');
    expect(f.current().attentionCode).toBe('PLAN_INCOMPATIBLE');
    expect(f.mockSup.launched).toHaveLength(0);
  });

  it('Review Focus #3: blocks piece with actionable note and retains workspace without force-pushing when branch diverged', async () => {
    const f = fixture();
    f.mockWs.setDiverged(true);

    await f.tick();

    expect(f.piece().state).toBe('pending');
    expect(f.piece().blocker).toBe('implementer_failed');
    expect(f.current().state).toBe('needs_attention');
    expect(f.current().attentionCode).toBe('PIECES_BLOCKED');
    expect(f.store.workspace(f.run.id)?.state).toBe('retained');
    expect(f.store.workspace(f.run.id)?.retainUntil).toBe(2_000_000 + workspaceRetentionMs);
    expect(f.store.activity(f.run.id, 50).map((a) => a.label)).toContain(
      'The run branch diverged from the local workspace; reconcile or retry.',
    );
    expect(f.mockWs.pushCalls).toHaveLength(0);
    expect(f.mockSup.launched).toHaveLength(0);
  });

  it('Review Focus #4: calls workspace.resetToHead before launching replacement session on retry after failed/timed-out implementer', async () => {
    const f = fixture();
    await f.tick();
    const firstSession = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    // Simulate dirty files left behind by a timed-out implementer pass.
    f.mockWs.workingTree.set('src/imports/dirty-partial.ts', 'export const broken = ;');
    f.store.updateLocalTurn(firstSession.id, {
      status: 'timed_out',
      errorCode: 'LOCAL_SESSION_TIMEOUT',
      errorNote: 'Implementer timed out.',
      endedAt: f.clock.now,
    });
    f.mockSup.liveIds.delete(firstSession.id);

    await f.tick();
    expect(f.piece().blocker).toBe('implementer_failed');
    expect(f.current().state).toBe('needs_attention');
    expect(f.mockWs.workingTree.has('src/imports/dirty-partial.ts')).toBe(true);

    // Owner retries piece: commands.ts sets state -> pending, blocker -> null, resumes run.
    f.store.updatePiece(f.run.id, 'stream-rows', { state: 'pending', blocker: null });
    f.store.transition(f.run.id, ['needs_attention'], 'working', { attentionCode: null, attentionNote: null });
    const resetsBeforeRetry = f.mockWs.resetCalls.length;

    await f.tick();

    expect(f.mockWs.resetCalls.length).toBe(resetsBeforeRetry + 1);
    expect(f.mockWs.resetCalls.at(-1)!.expectedSha).toBe(planHeadSha);
    expect(f.mockWs.workingTree.has('src/imports/dirty-partial.ts')).toBe(false);
    expect(f.piece().state).toBe('implementing');
    expect(f.piece().attempts).toBe(2);
    expect(f.mockSup.launched).toHaveLength(2);
  });

  it('does not create or enqueue implementer session when run becomes stopping during ensureWorkspace or resetToHead', async () => {
    const f1 = fixture();
    f1.mockWs.setOnEnsureWorkspace(() => {
      f1.store.transition(f1.run.id, ['working'], 'stopping');
    });
    await f1.tick();
    expect(f1.store.sessions(f1.run.id)).toHaveLength(0);
    expect(f1.store.workspace(f1.run.id)?.state).toBe('ready');
    expect(f1.mockSup.launched).toHaveLength(0);

    const f2 = fixture();
    f2.mockWs.setOnResetToHead(() => {
      f2.store.transition(f2.run.id, ['working'], 'stopping');
    });
    await f2.tick();
    expect(f2.store.sessions(f2.run.id)).toHaveLength(0);
    expect(f2.store.workspace(f2.run.id)?.state).toBe('ready');
    expect(f2.mockSup.launched).toHaveLength(0);
  });

  it('blocks piece when implement_piece instruction exceeds size limit', async () => {
    const f = fixture();
    vi.spyOn(localInstructions, 'renderLocalInstruction').mockReturnValueOnce({
      ok: false,
      reason: 'INSTRUCTION_TOO_LARGE',
      bytes: 999_999,
      limit: 262_144,
    });

    await f.tick();

    expect(f.piece().blocker).toBe('implementer_failed');
    expect(f.piece().attempts).toBe(1);
    expect(f.store.activity(f.run.id, 50).map((a) => a.label)).toContain(pieceNotes.instructionTooLarge);
    expect(f.store.workspace(f.run.id)?.state).toBe('retained');
    expect(f.mockSup.launched).toHaveLength(0);
  });
});

describe('factoryPieces — implementing/revising -> follow implementer', () => {
  it('blocks piece if active implementer session or local turn is missing', async () => {
    const f1 = fixture();
    f1.store.updatePiece(f1.run.id, 'stream-rows', { state: 'implementing' });
    await f1.tick();
    expect(f1.piece().blocker).toBe('implementer_failed');
    expect(f1.store.workspace(f1.run.id)?.state).toBe('retained');

    const f2 = fixture();
    f2.store.updatePiece(f2.run.id, 'stream-rows', { state: 'implementing' });
    f2.store.addSession({
      runId: f2.run.id,
      pieceId: 'stream-rows',
      role: 'implementer',
      workMode: 'factory_managed',
      model: 'gpt-5',
      reasoningEffort: null,
      sessionId: null,
      headSha: planHeadSha,
      pendingTurnId: 'implement_piece',
    });
    await f2.tick();
    expect(f2.piece().blocker).toBe('implementer_failed');
    expect(f2.store.activeSession(f2.run.id, 'implementer', 'stream-rows')).toBeUndefined();
  });

  it('waits while turn is live and marks LOCAL_SESSION_INTERRUPTED when supervisor no longer tracks it', async () => {
    const f = fixture();
    await f.tick();
    const session = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;

    // Still live -> no-op.
    await f.tick();
    expect(f.piece().state).toBe('implementing');
    expect(f.piece().blocker).toBeNull();

    // Process restart -> no longer live.
    f.mockSup.liveIds.delete(session.id);
    await f.tick();

    const turn = f.store.localTurn(session.id)!;
    expect(turn.status).toBe('failed');
    expect(turn.errorCode).toBe('LOCAL_SESSION_INTERRUPTED');
    expect(f.store.activeSession(f.run.id, 'implementer', 'stream-rows')).toBeUndefined();
    expect(f.piece().blocker).toBe('implementer_failed');
    expect(f.store.workspace(f.run.id)?.state).toBe('retained');
  });

  it('fails active followed_up round when revising implementer fails or is interrupted', async () => {
    const f = fixture();
    const revSession = f.store.addSession({
      runId: f.run.id,
      pieceId: 'stream-rows',
      role: 'reviewer',
      workMode: 'factory_managed',
      model: 'claude-sonnet',
      reasoningEffort: null,
      sessionId: null,
      headSha: planHeadSha,
      pendingTurnId: null,
    });
    f.store.updateSession(revSession.id, { active: false });
    const round = f.store.addRound({
      runId: f.run.id,
      pieceId: 'stream-rows',
      headSha: planHeadSha,
      reviewerSession: revSession.id,
    });
    f.store.updateRound(f.run.id, 'stream-rows', round.attempt, { state: 'followed_up', counted: true });

    const impl = f.store.addSession({
      runId: f.run.id,
      pieceId: 'stream-rows',
      role: 'implementer',
      workMode: 'factory_managed',
      model: 'gpt-5',
      reasoningEffort: null,
      sessionId: null,
      headSha: planHeadSha,
      pendingTurnId: 'fix_piece',
    });
    f.store.addLocalTurn({
      sessionRowId: impl.id,
      runId: f.run.id,
      passKind: 'fix_piece',
      baseSha: planHeadSha,
    });
    f.store.updateLocalTurn(impl.id, {
      status: 'failed',
      errorCode: 'SDK_ERROR',
      errorNote: 'Fix session crashed.',
      endedAt: f.clock.now,
    });
    f.store.updatePiece(f.run.id, 'stream-rows', { state: 'revising', roundsUsed: 1 });

    await f.tick();

    expect(f.piece().blocker).toBe('implementer_failed');
    expect(f.store.rounds(f.run.id, 'stream-rows')[0]!.state).toBe('failed');
    expect(f.store.activity(f.run.id, 50).map((a) => a.label)).toContain('Fix session crashed.');
  });

  it('handles visual evidence pending and failed outcomes before validating and committing', async () => {
    const tmpRoot = await mkdtemp(join(process.cwd(), '.tmp-pieces-ve-'));
    tempDirs.push(tmpRoot);
    const f = fixture({ workspacesRoot: tmpRoot });
    await mkdir(join(tmpRoot, f.run.id), { recursive: true });
    await f.tick();
    const session = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    f.store.updateLocalTurn(session.id, { status: 'completed', endedAt: f.clock.now });
    f.mockWs.workingTree.set('src/imports/parser.ts', 'export const stream = true;');

    const publishSpy = vi.spyOn(visualEvidence, 'publishStagedVisualEvidence')
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'failed', reason: 'Visual evidence manifest missing.' });

    // Tick 1: pending -> returns early without validating or committing.
    await f.tick();
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(f.mockWs.commitCalls).toHaveLength(0);
    expect(f.piece().state).toBe('implementing');

    // Tick 2: failed -> records activity note and continues to commit + push.
    await f.tick();
    expect(publishSpy).toHaveBeenCalledTimes(2);
    expect(f.store.activity(f.run.id, 50).map((a) => a.label)).toContain('Visual evidence manifest missing.');
    expect(f.mockWs.commitCalls).toHaveLength(1);
    expect(f.piece().state).toBe('in_review');
  });

  it('resets workspace and blocks piece when implementer modifies forbidden paths', async () => {
    const f = fixture();
    await f.tick();
    const session = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    f.store.updateLocalTurn(session.id, { status: 'completed', endedAt: f.clock.now });
    const manyLongPaths = Array.from(
      { length: 200 },
      (_, idx) => `.github/workflows/${'nested-'.repeat(35)}ci-${idx}.yml`,
    );
    f.mockWs.setValidationOverride({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: manyLongPaths,
    });

    await f.tick();

    expect(f.mockWs.resetCalls.at(-1)!.expectedSha).toBe(planHeadSha);
    expect(f.mockWs.commitCalls).toHaveLength(0);
    expect(f.mockWs.pushCalls).toHaveLength(0);
    expect(f.current().attentionCode).toBe('PHASE_SCOPE_INVALID');
    expect(f.store.scopeHold(f.run.id)?.paths).toHaveLength(20);
    expect(f.store.localTurn(session.id)?.errorCode).toBe('FORBIDDEN_PATH_MODIFIED');
    expect(f.store.workspace(f.run.id)?.state).toBe('retained');
  });

  it('blocks piece with noChanges note when commitAll returns null', async () => {
    const f = fixture();
    await f.tick();
    const session = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    f.store.updateLocalTurn(session.id, { status: 'completed', endedAt: f.clock.now });
    f.mockWs.setCommitReturnsNull(true);

    await f.tick();

    expect(f.piece().blocker).toBe('implementer_failed');
    expect(f.store.activity(f.run.id, 50).map((a) => a.label)).toContain(pieceNotes.noChanges);
    expect(f.store.workspace(f.run.id)?.state).toBe('retained');
  });

  it.each(['worktree', 'commit'] as const)('prevents a %s change to protected reviews before publication', async (stage) => {
    const f = fixture();
    await f.tick();
    const session = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    f.store.updateLocalTurn(session.id, { status: 'completed' });
    const path = reviewPath(42, 'stream-rows', 1);
    f.mockWs.workingTree.set('tests/caller.ts', 'caller coverage');
    if (stage === 'worktree') f.mockWs.workingTree.set(path, 'changed');
    else vi.mocked(f.mockWs.workspace.diffFiles).mockResolvedValueOnce([{ path: 'tests/caller.ts', previousPath: path }]);
    const publish = vi.spyOn(visualEvidence, 'publishStagedVisualEvidence');
    await f.tick();
    if (stage === 'worktree') expect(publish).not.toHaveBeenCalled();
    expect(f.mockWs.commitCalls).toHaveLength(stage === 'worktree' ? 0 : 1);
    expect(f.mockWs.pushCalls).toHaveLength(0);
    expect(f.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PHASE_SCOPE_INVALID' });
    expect(f.store.scopeHold(f.run.id)).toMatchObject({ startSha: planHeadSha, paths: [path] });
    expect(f.piece().state).not.toBe('in_review');
  });

  it('persists resultSha before push so transient push retry resumes without re-running LLM or commitAll', async () => {
    const f = fixture();
    await f.tick();
    const session = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    f.store.updateLocalTurn(session.id, { status: 'completed', endedAt: f.clock.now });
    f.mockWs.workingTree.set('src/imports/parser.ts', 'export const stream = true;');
    f.mockWs.workingTree.set('tests/caller.ts', 'caller coverage');
    f.mockWs.setPushError(new ApiFailure('RATE_LIMITED', 30));

    // Tick 1: commits locally, records resultSha + headSha, then push is deferred.
    await f.tick();
    const persistedSha = f.store.localTurn(session.id)!.resultSha!;
    expect(persistedSha).toBeTruthy();
    expect(f.store.workspace(f.run.id)?.headSha).toBe(persistedSha);
    expect(f.piece().state).toBe('implementing');
    expect(f.mockWs.commitCalls).toHaveLength(1);
    expect(f.mockSup.launched).toHaveLength(1);

    // Tick 2: retries push directly from persisted resultSha without re-committing or re-enqueuing LLM.
    f.clock.now += 60_000;
    await f.tick();

    expect(f.mockWs.commitCalls).toHaveLength(1);
    expect(f.mockSup.launched).toHaveLength(1);
    expect(f.mockWs.pushCalls).toHaveLength(2);
    expect(f.piece().state).toBe('in_review');
    expect(f.current().pull?.headSha).toBe(persistedSha);
    expect(f.store.workspace(f.run.id)?.pushedSha).toBe(persistedSha);
    expect(f.store.workspace(f.run.id)?.state).toBe('ready');
    expect(f.store.activeSession(f.run.id, 'implementer', 'stream-rows')).toBeUndefined();
    expect(
      f.runner.confirmedAt(f.ctx().phaseCtx, 'push_branch', commitSubject(f.branchName, persistedSha)),
    ).not.toBeNull();
  });

  it('blocks piece when push_branch is refused', async () => {
    const f = fixture();
    await f.tick();
    const session = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    f.store.updateLocalTurn(session.id, { status: 'completed', endedAt: f.clock.now });
    f.mockWs.workingTree.set('src/imports/parser.ts', 'export const stream = true;');
    f.mockWs.setPushError(new ApiFailure('ACCESS_DENIED'));

    await f.tick();

    expect(f.piece().blocker).toBe('implementer_failed');
    expect(f.store.activeSession(f.run.id, 'implementer', 'stream-rows')).toBeUndefined();
    expect(f.store.workspace(f.run.id)?.state).toBe('retained');
    expect(f.store.activity(f.run.id, 50).some((a) => a.label.includes('ACCESS_DENIED'))).toBe(true);
  });

  it('does not adopt a changed approved plan before the first local turn', async () => {
    const f = fixture();
    f.fakePorts.state.pulls[0]!.headSha = 'd'.repeat(40);
    await f.tick();
    expect(f.current().attentionCode).toBe('PHASE_SCOPE_INVALID');
    expect(f.mockSup.launched).toHaveLength(0);
  });

  it('does not push over an external edit that landed during a local turn', async () => {
    const f = fixture();
    await f.tick();
    const row = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    f.store.updateLocalTurn(row.id, { status: 'completed' });
    f.mockWs.workingTree.set('src/useful.ts', 'change');
    f.fakePorts.state.pulls[0]!.headSha = '7'.repeat(40);
    await f.tick();
    expect(f.mockWs.pushCalls).toHaveLength(0);
    expect(f.store.scopeHold(f.run.id)).toMatchObject({
      startSha: planHeadSha, observedHeadSha: '7'.repeat(40), cause: 'PHASE_DIFF_INCOMPLETE',
    });
  });

  it('does not allow stale local review evidence to ready a piece if check observation races a push', async () => {
    const f = fixture();
    const pieceId = 'stream-rows';
    f.store.updatePiece(f.run.id, pieceId, { state: 'in_review' });
    await f.tick();
    const row = f.store.activeSession(f.run.id, 'reviewer', pieceId)!;
    f.store.updateLocalTurn(row.id, { status: 'completed' });
    f.mockWs.workingTree.set(reviewPath(42, pieceId, 1), reviewMarkdown(approveVerdict(pieceId, 1, planHeadSha)));
    await f.tick();
    vi.spyOn(f.fakePorts.github, 'statuses').mockImplementationOnce(async () => {
      f.fakePorts.state.pulls[0]!.headSha = 'a'.repeat(40);
      return [];
    });
    await f.tick();
    expect(f.piece().state).toBe('in_review');
  });

  it.each(['implementer', 'reviewer'] as const)('does not commit after stop during %s validation', async (role) => {
    const f = fixture({ visualEvidenceEnabled: false });
    const id = f.run.id;
    const pieceId = 'stream-rows';
    if (role === 'reviewer') f.store.updatePiece(id, pieceId, { state: 'in_review' });
    await f.tick();
    const row = f.store.activeSession(id, role, pieceId)!;
    const path = role === 'reviewer' ? reviewPath(42, pieceId, 1) : 'src/import.ts';
    f.mockWs.workingTree.set(path, reviewMarkdown(approveVerdict(pieceId, 1, planHeadSha)));
    f.store.updateLocalTurn(row.id, { status: 'completed' });
    vi.mocked(f.mockWs.workspace.validateChanges).mockImplementationOnce(async () => {
      f.store.transition(id, ['working'], 'stopping');
      return { ok: true, files: [{ path, previousPath: null }] };
    });
    await f.tick();
    expect(f.current().state).toBe('stopping');
    expect(f.mockWs.commitCalls).toHaveLength(0);
    expect(f.mockWs.pushCalls).toHaveLength(0);
  });

  it('does not reset a divergent committed result before reconciliation settles an uncertain push', async () => {
    const f = fixture();
    await f.tick();
    const id = f.run.id;
    const pieceId = 'stream-rows';
    const row = f.store.activeSession(id, 'implementer', pieceId)!;
    const head = 'a'.repeat(40);
    const effect = f.effects.reserve({ runId: id, pieceId, generation: 1, kind: 'push_branch', subject: commitSubject(f.branchName, head) });
    f.effects.begin(effect.id);
    f.effects.uncertain(effect.id, 'PROVIDER_ERROR');
    f.store.updateLocalTurn(row.id, { status: 'completed', resultSha: head });
    vi.mocked(f.mockWs.workspace.isAncestor).mockResolvedValueOnce(false);
    const resets = f.mockWs.resetCalls.length;
    await f.tick();
    expect(f.mockWs.resetCalls).toHaveLength(resets);
    expect(f.mockWs.pushCalls).toHaveLength(0);
    expect(f.store.activeSession(id, 'implementer', pieceId)?.id).toBe(row.id);
    expect(f.store.scopeHold(id)).toBeNull();
  });

  it.each(['implementer', 'reviewer'] as const)('holds a moved PR after a confirmed %s push without pushing it again', async (role) => {
    const f = fixture();
    const pieceId = 'stream-rows';
    if (role === 'reviewer') f.store.updatePiece(f.run.id, pieceId, { state: 'in_review' });
    await f.tick();
    const row = f.store.activeSession(f.run.id, role, pieceId)!;
    if (role === 'implementer') f.mockWs.workingTree.set('src/test.ts', 'edited');
    else f.mockWs.workingTree.set(reviewPath(42, pieceId, 1), reviewMarkdown(approveVerdict(pieceId, 1, planHeadSha)));
    f.store.updateLocalTurn(row.id, { status: 'completed' });
    const push = f.mockWs.workspace.push;
    const impl = vi.mocked(push).getMockImplementation()!;
    vi.mocked(push).mockImplementationOnce(async (input) => {
      const result = await impl(input);
      f.fakePorts.state.pulls[0]!.headSha = '7'.repeat(40);
      return result;
    });
    await f.tick();
    expect(f.current().attentionCode).toBe('PHASE_DIFF_INCOMPLETE');
    expect(f.store.scopeHold(f.run.id)).toMatchObject({ startSha: planHeadSha, observedHeadSha: '7'.repeat(40) });
    await f.tick();
    expect(f.mockWs.pushCalls).toHaveLength(1);
    expect(f.store.rounds(f.run.id, pieceId).every((round) => round.verdict === null)).toBe(true);
  });
});

describe('factoryPieces — in_review -> local review & follow reviewer', () => {
  it('starts local review_piece session, adds round, and guards against stopping and divergence', async () => {
    const f = fixture();
    f.store.updatePiece(f.run.id, 'stream-rows', { state: 'in_review' });

    await f.tick();

    const reviewer = f.store.activeSession(f.run.id, 'reviewer', 'stream-rows')!;
    expect(reviewer).toBeDefined();
    expect(reviewer.workMode).toBe('factory_managed');
    expect(reviewer.model).toBe(f.run.reviewer.model);
    expect(reviewer.pendingTurnId).toBe('review_piece');

    const rounds = f.store.rounds(f.run.id, 'stream-rows');
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.state).toBe('reviewing');
    expect(rounds[0]!.headSha).toBe(planHeadSha);
    expect(rounds[0]!.reviewerSession).toBe(reviewer.id);
    expect(f.mockSup.launched).toHaveLength(1);
    expect(f.mockSup.launched[0]!.passKind).toBe('review_piece');
    expect(f.mockSup.launched[0]!.prompt).toContain(reviewPath(42, 'stream-rows', 1));
    expect(f.mockSup.launched[0]!.prompt.includes('submit_review')).toBe(true);
    expect(f.mockSup.launched[0]!.prompt.includes('Request missing evidence')).toBe(true);

    // Stopping guard during review start.
    const fStop = fixture();
    fStop.store.updatePiece(fStop.run.id, 'stream-rows', { state: 'in_review' });
    fStop.mockWs.setOnEnsureWorkspace(() => {
      fStop.store.transition(fStop.run.id, ['working'], 'stopping');
    });
    await fStop.tick();
    expect(fStop.store.rounds(fStop.run.id, 'stream-rows')).toHaveLength(0);
    expect(fStop.mockSup.launched).toHaveLength(0);

    // Divergence guard during review start.
    const fDiv = fixture();
    fDiv.store.updatePiece(fDiv.run.id, 'stream-rows', { state: 'in_review' });
    fDiv.mockWs.setDiverged(true);
    await fDiv.tick();
    expect(fDiv.piece().blocker).toBe('reviewer_failed');
    expect(fDiv.store.workspace(fDiv.run.id)?.state).toBe('retained');
    expect(fDiv.mockSup.launched).toHaveLength(0);
  });

  it('rebuilds a missing private clone only for the held review and only at the verified PR head', async () => {
    const f = fixture({ withWorkspace: false });
    const { store, run: { id: runId }, branchName } = f;
    const { pieceId } = f.piece();
    store.updatePiece(runId, pieceId, { state: 'in_review', roundsUsed: 2 });
    const reviewer = store.addSession({
      runId, pieceId, role: 'reviewer', workMode: 'factory_managed', model: 'auto', reasoningEffort: null,
      sessionId: null, headSha: planHeadSha, pendingTurnId: null,
    });
    store.updateSession(reviewer.id, { active: false });
    store.addRound({ runId, pieceId, headSha: planHeadSha, reviewerSession: reviewer.id });
    holdScope(f.ctx().phaseCtx, {
      id: 'held', pass: 'review_piece', sessionRowId: reviewer.id, pieceId, attempt: 1,
      startSha: planHeadSha, observedHeadSha: 'b'.repeat(40), baseSha: fakeBaseMainSha,
      pullNumber: 7, branchName, cause: 'UNPUBLISHED', paths: ['src/changed.ts'],
    });
    const hold = store.scopeHold(runId)!;
    const pull = f.fakePorts.state.pulls[0]!;
    pull.headSha = 'c'.repeat(40);
    await recheckScope(f.ctx().phaseCtx, hold);
    expect(store.scopeHold(runId)).toEqual(hold);
    pull.headSha = planHeadSha;
    await recheckScope(f.ctx().phaseCtx, hold);
    expect(store.scopeHold(runId)).toBeNull();
    expect(f.mockSup.launched).toHaveLength(0);
    await f.tick();
    expect(f.mockSup.launched.map((s) => s.passKind)).toEqual(['review_piece']);
    expect(store.rounds(runId, pieceId).at(-1)).toMatchObject({ attempt: 2, headSha: planHeadSha });
    expect(f.piece().roundsUsed).toBe(2);
  });

  it('resets and holds a reviewer edit without advancing or charging a fix, even at the fix limit', async () => {
    const f1 = fixture();
    f1.store.updatePiece(f1.run.id, 'stream-rows', { state: 'in_review', roundsUsed: 0 });
    await f1.tick();
    const reviewer1 = f1.store.activeSession(f1.run.id, 'reviewer', 'stream-rows')!;
    f1.store.updateLocalTurn(reviewer1.id, { status: 'completed', endedAt: f1.clock.now });
    const path1 = reviewPath(42, 'stream-rows', 1);
    f1.mockWs.workingTree.set(path1, reviewMarkdown(approveVerdict('stream-rows', 1, planHeadSha)));
    f1.mockWs.workingTree.set('src/imports/parser.ts', '// rogue reviewer edit');

    await f1.tick();

    expect(f1.mockWs.resetCalls.at(-1)!.expectedSha).toBe(planHeadSha);
    expect(f1.mockWs.commitCalls).toHaveLength(0);
    expect(f1.mockWs.pushCalls).toHaveLength(0);
    expect(f1.store.activeSession(f1.run.id, 'reviewer', 'stream-rows')).toBeUndefined();
    expect(f1.store.rounds(f1.run.id, 'stream-rows')[0]!).toMatchObject({ state: 'discarded', counted: false });
    expect(f1.piece().state).toBe('in_review');
    expect(f1.piece().roundsUsed).toBe(0);
    expect(f1.current().attentionCode).toBe('PHASE_SCOPE_INVALID');
    await recheckScope(f1.ctx().phaseCtx, f1.store.scopeHold(f1.run.id)!);
    await f1.tick();
    expect(f1.store.rounds(f1.run.id, 'stream-rows')[1]).toMatchObject({ state: 'reviewing', attempt: 2 });

    // At the limit, even a sibling file in the review directory is forbidden.
    const f2 = fixture();
    f2.store.updatePiece(f2.run.id, 'stream-rows', { state: 'in_review', roundsUsed: runLimits.maxReviewRounds });
    await f2.tick();
    const reviewer2 = f2.store.activeSession(f2.run.id, 'reviewer', 'stream-rows')!;
    f2.store.updateLocalTurn(reviewer2.id, { status: 'completed', endedAt: f2.clock.now });
    f2.mockWs.workingTree.set(path1, reviewMarkdown(approveVerdict('stream-rows', 1, planHeadSha)));
    f2.mockWs.workingTree.set(reviewPath(42, 'stream-rows', 2), '# unexpected');

    await f2.tick();

    expect(f2.mockWs.commitCalls).toHaveLength(0);
    expect(f2.mockWs.pushCalls).toHaveLength(0);
    expect(f2.store.rounds(f2.run.id, 'stream-rows')[0]!).toMatchObject({ state: 'discarded', counted: false });
    expect(f2.piece()).toMatchObject({ state: 'in_review', roundsUsed: 2 });
    expect(f2.current().attentionCode).toBe('PHASE_SCOPE_INVALID');
  });

  it('rechecks the committed reviewer tree and verdict before pushing an interrupted result', async () => {
    for (const outside of [true, false]) {
      const f = fixture();
      f.store.updatePiece(f.run.id, 'stream-rows', { state: 'in_review' });
      await f.tick();
      const reviewer = f.store.activeSession(f.run.id, 'reviewer', 'stream-rows')!;
      const sha = 'e'.repeat(40);
      const tree = new Map([[reviewPath(42, 'stream-rows', 1), reviewMarkdown(
        approveVerdict('stream-rows', 1, outside ? planHeadSha : sha),
      )]]);
      if (outside) tree.set('tests/unexpected.ts', 'edited');
      f.mockWs.committedTrees.set(sha, tree);
      f.store.updateLocalTurn(reviewer.id, { status: 'completed', resultSha: sha });
      await f.tick();
      expect(f.mockWs.pushCalls).toHaveLength(0);
      expect(f.store.rounds(f.run.id, 'stream-rows')[0]?.verdict).toBeNull();
      expect(f.current().state).toBe('needs_attention');
    }
  });

  it('fails review and resets workspace when review file is missing, forbidden paths changed, or verdict is invalid', async () => {
    const path1 = reviewPath(42, 'stream-rows', 1);

    // Missing review file.
    const fMissing = fixture();
    fMissing.store.updatePiece(fMissing.run.id, 'stream-rows', { state: 'in_review' });
    await fMissing.tick();
    const revMissing = fMissing.store.activeSession(fMissing.run.id, 'reviewer', 'stream-rows')!;
    fMissing.store.updateLocalTurn(revMissing.id, { status: 'completed', endedAt: fMissing.clock.now });
    await fMissing.tick();
    expect(fMissing.piece().blocker).toBe('reviewer_failed');
    expect(fMissing.store.rounds(fMissing.run.id, 'stream-rows')[0]!.state).toBe('failed');
    expect(fMissing.store.activity(fMissing.run.id, 50).map((a) => a.label)).toContain(
      verdictProblemNote('REVIEW_FILE_MISSING', path1),
    );

    // Forbidden path modified.
    const fForbidden = fixture();
    fForbidden.store.updatePiece(fForbidden.run.id, 'stream-rows', { state: 'in_review' });
    await fForbidden.tick();
    const revForb = fForbidden.store.activeSession(fForbidden.run.id, 'reviewer', 'stream-rows')!;
    fForbidden.store.updateLocalTurn(revForb.id, { status: 'completed', endedAt: fForbidden.clock.now });
    fForbidden.mockWs.setValidationOverride({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.github/workflows/test.yml'],
    });
    await fForbidden.tick();
    expect(fForbidden.current().attentionCode).toBe('PHASE_SCOPE_INVALID');
    expect(fForbidden.mockWs.commitCalls).toHaveLength(0);

    // Invalid verdict document.
    const fInvalid = fixture();
    fInvalid.store.updatePiece(fInvalid.run.id, 'stream-rows', { state: 'in_review' });
    await fInvalid.tick();
    const revInv = fInvalid.store.activeSession(fInvalid.run.id, 'reviewer', 'stream-rows')!;
    fInvalid.store.updateLocalTurn(revInv.id, { status: 'completed', endedAt: fInvalid.clock.now });
    fInvalid.mockWs.workingTree.set(path1, '# Review\n\nNo verdict block at all.');
    await fInvalid.tick();
    expect(fInvalid.piece().blocker).toBe('reviewer_failed');
    expect(
      fInvalid.store.activity(fInvalid.run.id, 50).some((a) =>
        a.label.startsWith(verdictProblemNote('NO_VERDICT_BLOCK', path1)),
      ),
    ).toBe(true);
    expect(fInvalid.mockWs.commitCalls).toHaveLength(0);
  });

  it('handles interrupted, failed, and inactive reviewer sessions', async () => {
    const f = fixture();
    f.store.updatePiece(f.run.id, 'stream-rows', { state: 'in_review' });
    await f.tick();
    const rev = f.store.activeSession(f.run.id, 'reviewer', 'stream-rows')!;

    // Live -> waits.
    await f.tick();
    expect(f.store.rounds(f.run.id, 'stream-rows')[0]!.state).toBe('reviewing');

    // Interrupted -> marks LOCAL_SESSION_INTERRUPTED and fails round.
    f.mockSup.liveIds.delete(rev.id);
    await f.tick();
    expect(f.store.localTurn(rev.id)!.errorCode).toBe('LOCAL_SESSION_INTERRUPTED');
    expect(f.piece().blocker).toBe('reviewer_failed');
    expect(f.store.rounds(f.run.id, 'stream-rows')[0]!.state).toBe('failed');

    // Retry review starts round 2; failed turn fails round 2.
    f.store.updatePiece(f.run.id, 'stream-rows', { blocker: null });
    f.store.transition(f.run.id, ['needs_attention'], 'working', { attentionCode: null, attentionNote: null });
    await f.tick();
    const rev2 = f.store.activeSession(f.run.id, 'reviewer', 'stream-rows')!;
    expect(f.store.rounds(f.run.id, 'stream-rows')).toHaveLength(2);
    f.store.updateLocalTurn(rev2.id, { status: 'timed_out', errorNote: 'Reviewer timed out.', endedAt: f.clock.now });
    await f.tick();
    expect(f.piece().blocker).toBe('reviewer_failed');
    expect(f.store.rounds(f.run.id, 'stream-rows')[1]!.state).toBe('failed');
    expect(f.store.activity(f.run.id, 50).map((a) => a.label)).toContain('Reviewer timed out.');
  });

  it('commits review file, persists resultSha before push, and posts verdict without calling Copilot review API', async () => {
    const f = fixture();
    f.store.updatePiece(f.run.id, 'stream-rows', { state: 'in_review' });
    await f.tick();
    const rev = f.store.activeSession(f.run.id, 'reviewer', 'stream-rows')!;
    const path1 = reviewPath(42, 'stream-rows', 1);
    const verdict = approveVerdict('stream-rows', 1, planHeadSha);
    f.mockWs.workingTree.set(path1, reviewMarkdown(verdict));
    f.store.updateLocalTurn(rev.id, { status: 'completed', endedAt: f.clock.now });
    f.mockWs.setPushError(new ApiFailure('RATE_LIMITED', 15));

    // Tick 1: commits locally, push deferred.
    await f.tick();
    const reviewSha = f.store.localTurn(rev.id)!.resultSha!;
    expect(reviewSha).toBeTruthy();
    expect(f.store.rounds(f.run.id, 'stream-rows')[0]!.state).toBe('reviewing');

    // Tick 2: retries push without re-committing, posts verdict.
    f.clock.now += 30_000;
    await f.tick();
    expect(f.mockWs.commitCalls).toHaveLength(1);
    expect(f.store.rounds(f.run.id, 'stream-rows')[0]!).toMatchObject({
      state: 'posted',
      verdict,
    });
    expect(f.current().pull?.headSha).toBe(reviewSha);
    expect(f.store.activeSession(f.run.id, 'reviewer', 'stream-rows')).toBeUndefined();
    const snapshot = f.current();
    const evidence = await readReviewEvidence(f.ctx().phaseCtx.ports.github, snapshot, f.piece(),
      f.store.rounds(f.run.id, 'stream-rows')[0]!, null);
    expect(evidence).toMatchObject({
      kind: 'current', reviewedSha: planHeadSha, headSha: reviewSha, verdict, checks: { state: 'none' }, feedback: [],
    });
    expect(f.current()).toEqual(snapshot);
  });
});

describe('factoryPieces — posted verdict, checks, and fix_piece rounds', () => {
  it('recovers only the rejected unpublished fix on recheck without re-implementing or charging a third fix', async () => {
    const f = fixture();
    const id = f.run.id;
    const pieceId = 'stream-rows';
    f.store.updatePiece(id, pieceId, { state: 'in_review', roundsUsed: 1 });
    await f.tick();
    const review = f.store.activeSession(id, 'reviewer', pieceId)!;
    const path = reviewPath(42, pieceId, 1);
    f.mockWs.workingTree.set(path, reviewMarkdown(changesRequestedVerdict(pieceId, 1, planHeadSha)));
    f.store.updateLocalTurn(review.id, { status: 'completed' });
    await f.tick();
    await f.tick();
    const fix = f.store.activeSession(id, 'implementer', pieceId)!;
    f.store.updateLocalTurn(fix.id, { status: 'completed' });
    f.mockWs.workingTree.set(path, 'rewritten');
    await f.tick();
    expect(f.current().attentionCode).toBe('PHASE_SCOPE_INVALID');
    expect(f.store.scopeHold(id)).toMatchObject({ pass: 'fix_piece', attempt: 1 });
    await recheckScope(f.ctx().phaseCtx, f.store.scopeHold(id)!);
    await f.tick();
    expect(f.mockSup.launched.map((turn) => turn.passKind)).toEqual(['review_piece', 'fix_piece', 'fix_piece']);
    expect(f.piece()).toMatchObject({ state: 'revising', roundsUsed: 2 });
  });

  it('discards round without counting when remote PR head moved externally', async () => {
    const f = fixture();
    const rev = f.store.addSession({
      runId: f.run.id,
      pieceId: 'stream-rows',
      role: 'reviewer',
      workMode: 'factory_managed',
      model: 'claude-sonnet',
      reasoningEffort: null,
      sessionId: null,
      headSha: planHeadSha,
      pendingTurnId: null,
    });
    f.store.updateSession(rev.id, { active: false });
    const round = f.store.addRound({
      runId: f.run.id,
      pieceId: 'stream-rows',
      headSha: planHeadSha,
      reviewerSession: rev.id,
    });
    f.store.updateRound(f.run.id, 'stream-rows', round.attempt, {
      state: 'posted',
      verdict: approveVerdict('stream-rows', 1, planHeadSha),
    });
    f.store.updatePiece(f.run.id, 'stream-rows', { state: 'in_review', checksWaitStartedAt: f.clock.now });

    // External push moves PR headSha.
    const externalSha = '9999999999999999999999999999999999999999';
    f.fakePorts.state.files.set(externalSha, new Map([['tests/external.ts', 'external']]));
    f.fakePorts.state.ancestry.set(externalSha, new Set([planHeadSha]));
    f.fakePorts.state.pulls[0]!.headSha = externalSha;

    await f.tick();

    expect(f.store.rounds(f.run.id, 'stream-rows')[0]!).toMatchObject({ state: 'discarded', counted: false });
    expect(f.current().pull?.headSha).toBe(externalSha);
    expect(f.piece().checksWaitStartedAt).toBeNull();
  });

  it('waits for pending checks and marks piece ready with openFindings 0 once checks pass', async () => {
    const f = fixture();
    const head = f.postReview(approveVerdict('stream-rows', 1, planHeadSha));

    // Pending check run.
    f.fakePorts.state.checkRuns.set(head, [
      { name: 'CI', status: 'in_progress', conclusion: null, url: 'https://github.com/org/repo/actions/runs/1' },
    ]);
    await f.tick();
    expect(f.piece().state).toBe('in_review');
    expect(f.piece().checksWaitStartedAt).toBe(2_000_000);

    // Check passes -> piece ready, round concluded, zero Copilot review API calls.
    f.fakePorts.state.checkRuns.set(head, [
      { name: 'CI', status: 'completed', conclusion: 'success', url: 'https://github.com/org/repo/actions/runs/1' },
    ]);
    await f.tick();
    expect(f.piece()).toMatchObject({ state: 'ready', openFindings: 0, blocker: null });
    expect(f.store.rounds(f.run.id, 'stream-rows')[0]!.state).toBe('concluded');
  });

  it('parks a mixed review at the limit without launching another local turn or advancing the next piece', async () => {
    const f = fixture({ plan: twoPiecePlanV2 });
    const verdict = changesRequestedVerdict('stream-rows', 1, planHeadSha);
    const head = f.postReview(verdict);
    f.store.updatePiece(f.run.id, 'stream-rows', { roundsUsed: runLimits.maxReviewRounds });
    f.fakePorts.state.checkRuns.set(head, [
      { name: 'Unit tests', status: 'completed', conclusion: 'failure', url: 'https://github.com/org/repo/actions/runs/2' },
    ]);

    await f.tick();
    expect(f.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECE_DECISION_REQUIRED' });
    expect(f.piece()).toMatchObject({ state: 'in_review', roundsUsed: 2, openFindings: 2, blocker: null });
    expect(f.store.rounds(f.run.id, 'stream-rows')[0]).toMatchObject({ state: 'posted', counted: false, verdict });
    const control = f.store.reviewControl(f.run.id, 'stream-rows');
    expect(control).toMatchObject({
      automaticClosed: true, pieceStartSha: null,
      decision: {
        reviewedSha: planHeadSha, branchHeadSha: head, nativeReview: null, disposition: 'pending',
        failingChecks: [{ name: 'Unit tests', outcome: 'failure' }],
      },
    });
    await f.tick();
    await f.tick();
    expect(f.store.reviewControl(f.run.id, 'stream-rows')).toEqual(control);
    expect(f.piece('paged-api').state).toBe('pending');
    expect(f.mockSup.launched).toHaveLength(0);
    expect(f.onAllPiecesReady).not.toHaveBeenCalled();
  });

  it('will not use an unexpected imported native marker to skip local review verification or invoke Copilot PR review', async () => {
    const f = fixture();
    const head = f.postReview(approveVerdict('stream-rows', 1, planHeadSha));
    f.store.updateRound(f.run.id, 'stream-rows', 1, {
      apiReviewStatus: 'completed', apiReviewHeadSha: head, apiReviewProviderRef: 'RR_foreign', apiReviewFindingCount: 1,
    });
    await f.tick();
    expect(f.piece()).toMatchObject({ state: 'in_review', blocker: 'reviewer_failed', roundsUsed: 0 });
    expect(f.store.reviewControl(f.run.id, 'stream-rows')).toBeNull();
    expect(f.mockSup.launched).toHaveLength(0);
  });

  it.each(['held', 'owner cycle', 'unchanged fix', 'clean owner cycle'] as const)(
    'preserves local waiting and owner-control gates (%s)', async (mode) => {
      const f = fixture();
      const id = f.run.id;
      const head = f.postReview(approveVerdict('stream-rows', 1, planHeadSha));
      const afterOwner = mode === 'owner cycle' || mode === 'clean owner cycle';
      f.store.saveReviewControl(id, 'stream-rows', null, {
        version: 5, pieceStartSha: null, automaticClosed: afterOwner, ownerCycles: afterOwner ? 3 : 0,
        lastUnchangedFixAttempt: mode === 'unchanged fix' ? 1 : null, decision: null,
      });
      if (mode !== 'clean owner cycle') f.fakePorts.state.statuses.set(head, [{ context: 'build', state: 'failure', url: null }]);
      if (mode === 'held') {
        f.fakePorts.state.workflowRuns.push({
          id: 'gate', status: 'waiting', event: 'pull_request', headSha: head, conclusion: null, pullNumbers: [7], url: null,
        });
      }
      await f.tick();
      const control = f.store.reviewControl(id, 'stream-rows');
      expect(f.mockSup.launched).toHaveLength(0);
      if (mode === 'held') {
        expect(f.current().attentionCode).toBe('PIECES_BLOCKED');
        expect(f.piece().blocker).toBe('deployment_approval');
        expect(control?.decision).toBeNull();
      } else if (mode === 'clean owner cycle') {
        expect(f.piece()).toMatchObject({ state: 'ready', openFindings: 0 });
        expect(control?.decision).toBeNull();
      } else {
        expect(f.current().attentionCode).toBe('PIECE_DECISION_REQUIRED');
        expect(f.piece()).toMatchObject({ state: 'in_review', openFindings: 1 });
        expect(control).toMatchObject({
          ownerCycles: afterOwner ? 3 : 0, automaticClosed: true, version: 6,
          decision: { reason: afterOwner ? 'owner_cycle' : 'unchanged_fix', failingChecks: [{ name: 'build' }] },
        });
      }
    },
  );

  it('keeps only actionable checks in a mixed local fix and preserves the original start', async () => {
    const f = fixture();
    const path = 'legacy.txt';
    f.fakePorts.state.files.get(planHeadSha)!.set(path, 'old');
    const head = f.postReview(changesRequestedVerdict('stream-rows', 1, planHeadSha));
    f.store.saveReviewControl(f.run.id, 'stream-rows', null, {
      version: 1, pieceStartSha: planHeadSha, automaticClosed: false, ownerCycles: 0, lastUnchangedFixAttempt: null, decision: null,
    });
    const identity = {
      appId: 9, name: 'legacy-lint', path, sourceRule: 'missing_final_newline' as const, diagnosticDigest: 'b'.repeat(64),
      location: { startLine: 1, endLine: 1, startColumn: null, endColumn: null },
    };
    f.fakePorts.state.failureEvidence.set(planHeadSha, [{ ...identity, checkRunId: 10 }]);
    f.fakePorts.state.failureEvidence.set(head, [{ ...identity, checkRunId: 20 }]);
    f.fakePorts.state.checkRuns.set(head, [{ name: 'legacy-lint', id: 20, appId: 9, status: 'completed', conclusion: 'failure', url: null }]);
    f.fakePorts.state.statuses.set(head, [{ context: 'build-failure', state: 'failure', url: null }]);
    await f.tick();
    expect(f.piece()).toMatchObject({ state: 'revising', roundsUsed: 1, checksTotal: 2 });
    const prompt = f.mockSup.launched[0]!.prompt;
    expect(prompt.includes('legacy-lint')).toBe(false);
    expect(prompt.includes('build-failure')).toBe(true);
  });

  it.each(['head', 'control'] as const)('rechecks the %s before handing a verified fix to the local supervisor', async (change) => {
    const f = fixture();
    f.postReview(changesRequestedVerdict('stream-rows', 1, planHeadSha));
    f.mockWs.setOnResetToHead(() => {
      if (change === 'head') f.fakePorts.copilot.commit(7, { 'src/late.ts': 'new' });
      else f.store.saveReviewControl(f.run.id, 'stream-rows', null, {
        version: 1, pieceStartSha: null, automaticClosed: true, ownerCycles: 1, lastUnchangedFixAttempt: null, decision: null,
      });
    });
    await f.tick();
    expect(f.mockSup.launched).toHaveLength(0);
    expect(f.piece()).toMatchObject({ state: 'in_review', roundsUsed: 0 });
    expect(f.store.rounds(f.run.id, 'stream-rows')[0]?.counted).toBe(false);
  });

  it('launches fix_piece turn with normalized failing checks and guards against stopping and divergence', async () => {
    const f = fixture();
    const head = f.postReview(changesRequestedVerdict('stream-rows', 1, planHeadSha));
    f.store.updatePiece(f.run.id, 'stream-rows', {
      state: 'in_review', roundsUsed: 0, retryGuidance: 'Test an empty stream.',
    });
    f.fakePorts.state.checkRuns.set(head, [
      { name: '  Tests  ', status: 'completed', conclusion: 'failure', url: 'x'.repeat(2_500) },
      { name: 'A'.repeat(300), status: 'completed', conclusion: 'failure', url: 'https://github.com/org/repo/runs/3' },
    ]);

    await f.tick();

    expect(f.piece()).toMatchObject({
      state: 'revising',
      roundsUsed: 1,
      checksWaitStartedAt: null,
      blocker: null,
    });
    expect(f.store.rounds(f.run.id, 'stream-rows')[0]!).toMatchObject({ state: 'followed_up', counted: true });
    const impl = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    expect(impl.pendingTurnId).toBe('fix_piece');
    expect(f.store.localTurn(impl.id)!.passKind).toBe('fix_piece');
    expect(f.mockSup.launched).toHaveLength(1);
    expect(f.mockSup.launched[0]!.passKind).toBe('fix_piece');
    expect(f.mockSup.launched[0]!.prompt.includes('"name": "Tests"')).toBe(true);
    expect(f.mockSup.launched[0]!.prompt.includes('x'.repeat(2_500))).toBe(false);
    expect(f.mockSup.launched[0]!.prompt.includes('<untrusted-data source="requester-guidance">\nTest an empty stream.')).toBe(true);
    expect(f.piece().retryGuidance).toBeNull();

    // Stopping guard during fix_piece start.
    const fStop = fixture();
    fStop.postReview(changesRequestedVerdict('stream-rows', 1, planHeadSha));
    fStop.mockWs.setOnResetToHead(() => {
      fStop.store.transition(fStop.run.id, ['working'], 'stopping');
    });
    await fStop.tick();
    expect(fStop.store.activeSession(fStop.run.id, 'implementer', 'stream-rows')).toBeUndefined();
    expect(fStop.mockSup.launched).toHaveLength(0);

    // Divergence guard during fix_piece start.
    const fDiv = fixture();
    fDiv.postReview(changesRequestedVerdict('stream-rows', 1, planHeadSha));
    fDiv.mockWs.setDiverged(true);
    await fDiv.tick();
    expect(fDiv.piece().blocker).toBe('implementer_failed');
    expect(fDiv.store.rounds(fDiv.run.id, 'stream-rows')[0]!.state).toBe('failed');
    expect(fDiv.mockSup.launched).toHaveLength(0);
  });
});

describe('factoryPieces — end-to-end sequential multi-piece flow', () => {
  it('one reassessment after no change in a validated workspace never creates or pushes an empty commit', async () => {
    const f = fixture({ plan: twoPiecePlanV2, visualEvidenceEnabled: false });
    const pieceId = 'stream-rows';
    const head = f.postReview(changesRequestedVerdict(pieceId, 1, planHeadSha));
    await f.tick();
    const fix = f.store.activeSession(f.run.id, 'implementer', pieceId)!;
    f.store.updateLocalTurn(fix.id, { status: 'completed' });
    await f.tick();
    expect(f.store.localTurn(fix.id)?.resultSha).toBe(head);
    expect(f.mockWs.commitCalls).toHaveLength(0);
    expect(f.mockWs.pushCalls).toHaveLength(0);
    expect(f.piece()).toMatchObject({ state: 'in_review', roundsUsed: 1, blocker: null });
    await f.tick();
    await f.tick();
    const next = f.mockSup.launched.at(-1)!;
    expect(next.passKind).toBe('review_piece');
    expect(next.prompt.includes(reviewPath(42, pieceId, 1)) && next.prompt.includes(reviewPath(42, pieceId, 2))).toBe(true);
    f.mockWs.workingTree.set(reviewPath(42, pieceId, 2), reviewMarkdown(changesRequestedVerdict(pieceId, 2, head)));
    f.store.updateLocalTurn(next.sessionRowId, { status: 'completed' });
    await f.tick();
    await f.tick();
    expect(f.current().attentionCode).toBe('PIECE_DECISION_REQUIRED');
    expect(f.store.reviewControl(f.run.id, pieceId)).toMatchObject({
      lastUnchangedFixAttempt: 1, automaticClosed: true, ownerCycles: 0, decision: { reason: 'unchanged_fix', reviewAttempt: 2 },
    });
    expect(f.piece().roundsUsed).toBe(1);
    expect(f.mockSup.launched.map((item) => item.passKind)).toEqual(['fix_piece', 'review_piece']);
  });

  it.each(['moved', 'missing', 'failed', 'staging'] as const)('does not infer unchanged work from a null local commit (%s)', async (mode) => {
    const f = fixture({ visualEvidenceEnabled: false });
    const pieceId = 'stream-rows';
    f.postReview(changesRequestedVerdict(pieceId, 1, planHeadSha));
    await f.tick();
    const fix = f.store.activeSession(f.run.id, 'implementer', pieceId)!;
    f.store.updateLocalTurn(fix.id, { status: mode === 'failed' ? 'failed' : 'completed' });
    f.mockWs.setCommitReturnsNull(true);
    if (mode === 'moved') f.mockWs.setValidationOverride({ ok: true, files: [], headSha: 'd'.repeat(40) });
    if (mode === 'missing') f.mockWs.setValidationOverride({ ok: true, files: [] });
    if (mode === 'staging') f.mockWs.workingTree.set('src/caller.ts', 'new');
    await f.tick();
    await f.tick();
    expect(f.current().state).toBe('needs_attention');
    expect(f.store.reviewControl(f.run.id, pieceId)?.lastUnchangedFixAttempt ?? null).toBeNull();
    expect(f.mockSup.launched.map((item) => item.passKind)).toEqual(['fix_piece']);
    expect(f.mockWs.pushCalls).toHaveLength(0);
  });

  function expectBoundScopeCommand(launch: LocalTurnLaunch, startSha: string, fix: boolean) {
    const command = launch.prompt.match(/`node "[^"]*check-scope\.mjs" [^`]+`/)?.[0] ?? '';
    const hasBoundBase = command.includes(`--workspace "${launch.workspacePath}" --base "${startSha}"`);
    const hasStartPlaceholder = launch.prompt.includes('<start-sha>');
    expect(hasBoundBase && !hasStartPlaceholder).toBe(true);
    expect(command.includes('--allow-empty-fix')).toBe(fix);
  }

  it('runs two dependent pieces through implement -> review -> fix -> re-review -> ready -> onAllPiecesReady with zero forbidden API calls', async () => {
    const f = fixture({ plan: twoPiecePlanV2, visualEvidenceEnabled: false });

    // Piece 1: implement
    await f.tick();
    expect(f.piece('stream-rows').state).toBe('implementing');
    expect(f.piece('paged-api').state).toBe('pending');
    const impl1 = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    expectBoundScopeCommand(f.mockSup.launched.at(-1)!, planHeadSha, false);
    f.mockWs.workingTree.set('src/imports/parser.ts', 'export function parse() { return []; }');
    f.store.updateLocalTurn(impl1.id, { status: 'completed', endedAt: f.clock.now });
    await f.tick();
    expect(f.piece('stream-rows').state).toBe('in_review');
    const impl1Sha = f.current().pull!.headSha;

    // Piece 1: review round 1 -> changes_requested
    await f.tick();
    const rev1 = f.store.activeSession(f.run.id, 'reviewer', 'stream-rows')!;
    f.mockWs.workingTree.set(
      reviewPath(42, 'stream-rows', 1),
      reviewMarkdown(changesRequestedVerdict('stream-rows', 1, impl1Sha)),
    );
    f.store.updateLocalTurn(rev1.id, { status: 'completed', endedAt: f.clock.now });
    await f.tick();
    expect(f.store.rounds(f.run.id, 'stream-rows')[0]!.state).toBe('posted');
    const reviewCommit = f.current().pull!.headSha;
    expect(reviewCommit).not.toBe(impl1Sha);

    // Piece 1: actOnVerdict -> fix_piece (revising)
    await f.tick();
    expect(f.piece('stream-rows').state).toBe('revising');
    expect(f.piece('stream-rows').roundsUsed).toBe(1);
    const fix1 = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    expectBoundScopeCommand(f.mockSup.launched.at(-1)!, reviewCommit, true);
    f.mockWs.workingTree.set('src/imports/parser.ts', 'export async function* parse() { yield 1; }');
    f.store.updateLocalTurn(fix1.id, { status: 'completed', endedAt: f.clock.now });
    await f.tick();
    expect(f.piece('stream-rows').state).toBe('in_review');
    const fix1Sha = f.current().pull!.headSha;

    // Piece 1: review round 2 (includes previousReviewPath) -> approve
    await f.tick();
    const rev2Launch = f.mockSup.launched.at(-1)!;
    expect(rev2Launch.passKind).toBe('review_piece');
    expect(rev2Launch.prompt).toContain(reviewPath(42, 'stream-rows', 1));
    expect(rev2Launch.prompt).toContain(reviewPath(42, 'stream-rows', 2));
    const rev2 = f.store.activeSession(f.run.id, 'reviewer', 'stream-rows')!;
    f.mockWs.workingTree.set(
      reviewPath(42, 'stream-rows', 2),
      reviewMarkdown(approveVerdict('stream-rows', 2, fix1Sha)),
    );
    f.store.updateLocalTurn(rev2.id, { status: 'completed', endedAt: f.clock.now });
    await f.tick();

    // Piece 1: actOnVerdict -> ready
    await f.tick();
    expect(f.piece('stream-rows')).toMatchObject({ state: 'ready', openFindings: 0 });
    expect(f.onAllPiecesReady).not.toHaveBeenCalled();

    // Piece 2: implement
    await f.tick();
    expect(f.piece('paged-api').state).toBe('implementing');
    const impl2 = f.store.activeSession(f.run.id, 'implementer', 'paged-api')!;
    f.mockWs.workingTree.set('src/imports/api.ts', 'export const pageSize = 50;');
    f.store.updateLocalTurn(impl2.id, { status: 'completed', endedAt: f.clock.now });
    await f.tick();
    const impl2Sha = f.current().pull!.headSha;

    // Piece 2: review round 1 -> approve
    await f.tick();
    const rev3 = f.store.activeSession(f.run.id, 'reviewer', 'paged-api')!;
    f.mockWs.workingTree.set(
      reviewPath(42, 'paged-api', 1),
      reviewMarkdown(approveVerdict('paged-api', 1, impl2Sha)),
    );
    f.store.updateLocalTurn(rev3.id, { status: 'completed', endedAt: f.clock.now });
    await f.tick();

    // Piece 2: actOnVerdict -> ready
    await f.tick();
    expect(f.piece('paged-api')).toMatchObject({ state: 'ready', openFindings: 0 });

    // Next tick: all pieces ready -> invokes onAllPiecesReady!
    await f.tick();
    expect(f.onAllPiecesReady).toHaveBeenCalledTimes(1);
    expect(f.onAllPiecesReady.mock.calls[0]![1].headSha).toBe(f.current().pull!.headSha);
  });

  it('covers edge cases: signal propagation, first-time workspace branch derivation, skipped piece progress, missing workspaces, reviewer errors, and gate unparking', async () => {
    // Signal + no existing workspace row + skipped piece progress
    const ac = new AbortController();
    const fNoWs = fixture({ plan: twoPiecePlanV2, withWorkspace: false, signal: ac.signal });
    fNoWs.store.updatePiece(fNoWs.run.id, 'stream-rows', { state: 'skipped' });
    await fNoWs.tick();
    expect(fNoWs.piece('paged-api').state).toBe('implementing');
    expect(fNoWs.store.workspace(fNoWs.run.id)?.branchName).toBe(fNoWs.branchName);

    // PLAN_INCOMPATIBLE retires active sessions and works in review_piece and fix_piece
    const fIncomp = fixture();
    const stray = fIncomp.store.addSession({
      runId: fIncomp.run.id, pieceId: 'stream-rows', role: 'implementer', workMode: 'factory_managed',
      model: 'gpt-5', reasoningEffort: null, sessionId: null, headSha: planHeadSha, pendingTurnId: 'implement_piece',
    });
    fIncomp.db.prepare('UPDATE run_plan_revisions SET plan_json = ? WHERE run_id = ?')
      .run(JSON.stringify({ summary: '', pieces: [] }), fIncomp.run.id);
    fIncomp.store.updatePiece(fIncomp.run.id, 'stream-rows', { state: 'in_review' });
    await fIncomp.tick();
    expect(fIncomp.current().attentionCode).toBe('PLAN_INCOMPATIBLE');
    expect(fIncomp.store.sessions(fIncomp.run.id).find((s) => s.id === stray.id)?.active).toBe(false);

    // review_piece instructionTooLarge
    const fRevBig = fixture();
    fRevBig.store.updatePiece(fRevBig.run.id, 'stream-rows', { state: 'in_review' });
    vi.spyOn(localInstructions, 'renderLocalInstruction').mockReturnValueOnce({
      ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes: 999_999, limit: 262_144,
    });
    await fRevBig.tick();
    expect(fRevBig.piece().blocker).toBe('reviewer_failed');

    // fix_piece PLAN_INCOMPATIBLE & instructionTooLarge
    for (const mode of ['incompat', 'tooLarge'] as const) {
      const ff = fixture();
      ff.postReview(changesRequestedVerdict('stream-rows', 1, planHeadSha));
      if (mode === 'incompat') {
        ff.db.prepare('UPDATE run_plan_revisions SET plan_json = ? WHERE run_id = ?')
          .run(JSON.stringify({ summary: '', pieces: [] }), ff.run.id);
      } else {
        vi.spyOn(localInstructions, 'renderLocalInstruction').mockReturnValueOnce({
          ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes: 999_999, limit: 262_144,
        });
      }
      await ff.tick();
      if (mode === 'incompat') {
        expect(ff.current().attentionCode).toBe('PLAN_INCOMPATIBLE');
      } else {
        expect(ff.piece().blocker).toBe('implementer_failed');
        expect(ff.store.rounds(ff.run.id, 'stream-rows')[0]!.state).toBe('failed');
      }
    }

    // Missing workspace in followImplementer + interrupted while revising
    const fImplNoWs = fixture({ withWorkspace: false });
    const implS = fImplNoWs.store.addSession({
      runId: fImplNoWs.run.id, pieceId: 'stream-rows', role: 'implementer', workMode: 'factory_managed',
      model: 'gpt-5', reasoningEffort: null, sessionId: null, headSha: planHeadSha, pendingTurnId: 'implement_piece',
    });
    fImplNoWs.store.addLocalTurn({
      sessionRowId: implS.id, runId: fImplNoWs.run.id, passKind: 'implement_piece', baseSha: planHeadSha,
    });
    fImplNoWs.store.updateLocalTurn(implS.id, { status: 'completed', endedAt: fImplNoWs.clock.now });
    fImplNoWs.store.updatePiece(fImplNoWs.run.id, 'stream-rows', { state: 'implementing' });
    await fImplNoWs.tick();
    expect(fImplNoWs.piece().blocker).toBe('implementer_failed');

    const fRevInter = fixture();
    const revPrev = fRevInter.store.addSession({
      runId: fRevInter.run.id, pieceId: 'stream-rows', role: 'reviewer', workMode: 'factory_managed',
      model: 'claude-sonnet', reasoningEffort: null, sessionId: null, headSha: planHeadSha, pendingTurnId: null,
    });
    fRevInter.store.updateSession(revPrev.id, { active: false });
    const rdInter = fRevInter.store.addRound({
      runId: fRevInter.run.id, pieceId: 'stream-rows', headSha: planHeadSha, reviewerSession: revPrev.id,
    });
    fRevInter.store.updateRound(fRevInter.run.id, 'stream-rows', rdInter.attempt, { state: 'followed_up', counted: true });
    const fixS = fRevInter.store.addSession({
      runId: fRevInter.run.id, pieceId: 'stream-rows', role: 'implementer', workMode: 'factory_managed',
      model: 'gpt-5', reasoningEffort: null, sessionId: null, headSha: planHeadSha, pendingTurnId: 'fix_piece',
    });
    fRevInter.store.addLocalTurn({
      sessionRowId: fixS.id, runId: fRevInter.run.id, passKind: 'fix_piece', baseSha: planHeadSha,
    });
    fRevInter.store.updatePiece(fRevInter.run.id, 'stream-rows', { state: 'revising', roundsUsed: 1 });
    await fRevInter.tick();
    expect(fRevInter.store.rounds(fRevInter.run.id, 'stream-rows')[0]!.state).toBe('failed');
    expect(fRevInter.piece().blocker).toBe('implementer_failed');

    // followReviewer edge cases: inactive session, missing turn, missing workspace, commitAll null, push refused, bad committed verdict
    const fInactive = fixture();
    const revIn = fInactive.store.addSession({
      runId: fInactive.run.id, pieceId: 'stream-rows', role: 'reviewer', workMode: 'factory_managed',
      model: 'claude-sonnet', reasoningEffort: null, sessionId: null, headSha: planHeadSha, pendingTurnId: null,
    });
    fInactive.store.updateSession(revIn.id, { active: false });
    fInactive.store.addRound({
      runId: fInactive.run.id, pieceId: 'stream-rows', headSha: planHeadSha, reviewerSession: revIn.id,
    });
    fInactive.store.updatePiece(fInactive.run.id, 'stream-rows', { state: 'in_review' });
    await fInactive.tick();
    expect(fInactive.piece().blocker).toBe('reviewer_failed');

    const fNoTurn = fixture();
    const revNT = fNoTurn.store.addSession({
      runId: fNoTurn.run.id, pieceId: 'stream-rows', role: 'reviewer', workMode: 'factory_managed',
      model: 'claude-sonnet', reasoningEffort: null, sessionId: null, headSha: planHeadSha, pendingTurnId: 'review_piece',
    });
    fNoTurn.store.addRound({
      runId: fNoTurn.run.id, pieceId: 'stream-rows', headSha: planHeadSha, reviewerSession: revNT.id,
    });
    fNoTurn.store.updatePiece(fNoTurn.run.id, 'stream-rows', { state: 'in_review' });
    await fNoTurn.tick();
    expect(fNoTurn.piece().blocker).toBe('reviewer_failed');

    const fRevNoWs = fixture({ withWorkspace: false });
    const revNW = fRevNoWs.store.addSession({
      runId: fRevNoWs.run.id, pieceId: 'stream-rows', role: 'reviewer', workMode: 'factory_managed',
      model: 'claude-sonnet', reasoningEffort: null, sessionId: null, headSha: planHeadSha, pendingTurnId: 'review_piece',
    });
    fRevNoWs.store.addLocalTurn({
      sessionRowId: revNW.id, runId: fRevNoWs.run.id, passKind: 'review_piece', baseSha: planHeadSha,
    });
    fRevNoWs.store.updateLocalTurn(revNW.id, { status: 'completed', endedAt: fRevNoWs.clock.now });
    fRevNoWs.store.addRound({
      runId: fRevNoWs.run.id, pieceId: 'stream-rows', headSha: planHeadSha, reviewerSession: revNW.id,
    });
    fRevNoWs.store.updatePiece(fRevNoWs.run.id, 'stream-rows', { state: 'in_review' });
    await fRevNoWs.tick();
    expect(fRevNoWs.piece().blocker).toBe('reviewer_failed');

    const fRevNullCommit = fixture();
    fRevNullCommit.store.updatePiece(fRevNullCommit.run.id, 'stream-rows', { state: 'in_review' });
    await fRevNullCommit.tick();
    const revNC = fRevNullCommit.store.activeSession(fRevNullCommit.run.id, 'reviewer', 'stream-rows')!;
    const p1 = reviewPath(42, 'stream-rows', 1);
    fRevNullCommit.mockWs.workingTree.set(p1, reviewMarkdown(approveVerdict('stream-rows', 1, planHeadSha)));
    fRevNullCommit.store.updateLocalTurn(revNC.id, { status: 'completed', endedAt: fRevNullCommit.clock.now });
    fRevNullCommit.mockWs.setCommitReturnsNull(true);
    await fRevNullCommit.tick();
    expect(fRevNullCommit.piece().blocker).toBe('reviewer_failed');

    const fRevPushFail = fixture();
    fRevPushFail.store.updatePiece(fRevPushFail.run.id, 'stream-rows', { state: 'in_review' });
    await fRevPushFail.tick();
    const revPF = fRevPushFail.store.activeSession(fRevPushFail.run.id, 'reviewer', 'stream-rows')!;
    fRevPushFail.mockWs.workingTree.set(p1, reviewMarkdown(approveVerdict('stream-rows', 1, planHeadSha)));
    fRevPushFail.store.updateLocalTurn(revPF.id, { status: 'completed', endedAt: fRevPushFail.clock.now });
    fRevPushFail.mockWs.setPushError(new ApiFailure('ACCESS_DENIED'));
    await fRevPushFail.tick();
    expect(fRevPushFail.piece().blocker).toBe('reviewer_failed');

    const fRevBadReread = fixture();
    fRevBadReread.store.updatePiece(fRevBadReread.run.id, 'stream-rows', { state: 'in_review' });
    await fRevBadReread.tick();
    const revBR = fRevBadReread.store.activeSession(fRevBadReread.run.id, 'reviewer', 'stream-rows')!;
    fRevBadReread.mockWs.workingTree.set(p1, reviewMarkdown(approveVerdict('stream-rows', 1, planHeadSha)));
    fRevBadReread.store.updateLocalTurn(revBR.id, { status: 'completed', endedAt: fRevBadReread.clock.now });
    vi.spyOn(fRevBadReread.mockWs.workspace, 'readFile').mockImplementation(async (_wp, rp, ref) => {
      if (ref !== undefined) return '# Corrupted committed review';
      return fRevBadReread.mockWs.workingTree.get(rp) ?? null;
    });
    await fRevBadReread.tick();
    expect(fRevBadReread.piece().blocker).toBe('reviewer_failed');

    // discardRound retires active implementer session
    const fDiscard = fixture();
    const revD = fDiscard.store.addSession({
      runId: fDiscard.run.id, pieceId: 'stream-rows', role: 'reviewer', workMode: 'factory_managed',
      model: 'claude-sonnet', reasoningEffort: null, sessionId: null, headSha: planHeadSha, pendingTurnId: null,
    });
    fDiscard.store.updateSession(revD.id, { active: false });
    const rdD = fDiscard.store.addRound({
      runId: fDiscard.run.id, pieceId: 'stream-rows', headSha: planHeadSha, reviewerSession: revD.id,
    });
    fDiscard.store.updateRound(fDiscard.run.id, 'stream-rows', rdD.attempt, {
      state: 'posted', verdict: approveVerdict('stream-rows', 1, planHeadSha),
    });
    fDiscard.store.addSession({
      runId: fDiscard.run.id, pieceId: 'stream-rows', role: 'implementer', workMode: 'factory_managed',
      model: 'gpt-5', reasoningEffort: null, sessionId: null, headSha: planHeadSha, pendingTurnId: 'fix_piece',
    });
    fDiscard.store.updatePiece(fDiscard.run.id, 'stream-rows', { state: 'in_review' });
    fDiscard.fakePorts.state.pulls[0]!.headSha = '8888888888888888888888888888888888888888';
    await fDiscard.tick();
    expect(fDiscard.store.activeSession(fDiscard.run.id, 'implementer', 'stream-rows')).toBeUndefined();

    // awaiting_approval gate parks run via settle, then unparks via settle once gate clears
    const fGate = fixture();
    const gateHead = fGate.postReview(approveVerdict('stream-rows', 1, planHeadSha));
    fGate.store.updatePiece(fGate.run.id, 'stream-rows', { state: 'in_review', checksWaitStartedAt: fGate.clock.now });
    fGate.fakePorts.state.workflowRuns.push({
      id: 'wf-1', status: 'waiting', conclusion: null, event: 'pull_request', headSha: gateHead, pullNumbers: [7], url: null,
    });
    await fGate.tick();
    expect(fGate.piece().blocker).toBe('deployment_approval');
    expect(fGate.piece().checksWaitStartedAt).toBeNull();
    expect(fGate.current().state).toBe('needs_attention');
    expect(fGate.current().attentionCode).toBe('PIECES_BLOCKED');

    // Clear deployment gate -> moving blocker advances, marks piece ready, settle unparks run to working.
    fGate.fakePorts.state.workflowRuns.length = 0;
    await fGate.tick();
    expect(fGate.piece().state).toBe('ready');
    expect(fGate.current().state).toBe('working');
  });

  it('passes workspacePath, promptSummary, and prepareRetry on piece passes and records post-turn validation telemetry', async () => {
    const f = fixture();
    await f.tick();
    const launch = f.mockSup.launched[0]!;
    expect(launch.prompt).toContain(launch.workspacePath);
    expect(launch.promptSummary).toBeTruthy();
    expect(typeof launch.prepareRetry).toBe('function');

    // Calling prepareRetry resets the workspace to base HEAD
    const resetsBefore = f.mockWs.resetCalls.length;
    await launch.prepareRetry!(new AbortController().signal);
    expect(f.mockWs.resetCalls.length).toBe(resetsBefore + 1);

    // Completing implementer with no changes records failureCategory = 'validation' while keeping status = 'completed'
    const impl = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    f.mockWs.setCommitReturnsNull(true);
    f.store.updateLocalTurn(impl.id, { status: 'completed', endedAt: f.clock.now });
    await f.tick();
    expect(f.store.localTurn(impl.id)).toMatchObject({
      status: 'completed',
      failureCategory: 'validation',
    });
    expect(f.store.localSessionEvents(f.run.id).some((e) => e.kind === 'error')).toBe(true);
  });

  it('wires phase agent, bundledScripts, toolContext on implement/review/fix and surfaces AGENT_QUESTION errorNote on needs_attention', async () => {
    const f = fixture();
    await f.tick();

    const implLaunch = f.mockSup.launched[0]!;
    expect(implLaunch.agent?.packageName).toBe('factory-implementer');
    expect(implLaunch.agent?.agentName).toBe('implementer');
    expect(implLaunch.toolContext).toMatchObject({
      issueNumber: 42,
      repository: 'org/repo',
      piece: expect.objectContaining({ id: 'stream-rows' }),
    });
    expect(implLaunch.prompt).toContain('Bundled verification scripts');
    expect(implLaunch.prompt).toContain('check-scope.mjs');

    const impl = f.store.activeSession(f.run.id, 'implementer', 'stream-rows')!;
    expect(f.store.localTurn(impl.id)).toMatchObject({
      agentPackage: 'factory-implementer',
      agentName: 'implementer',
    });

    // Implementer escalates via AGENT_QUESTION -> surfaces question in run.attentionNote
    f.mockSup.liveIds.delete(impl.id);
    f.store.updateLocalTurn(impl.id, {
      status: 'failed',
      errorCode: 'AGENT_QUESTION',
      errorNote: 'Keep backwards-compatible CSV header?\nChoices:\n1. Yes\n2. No',
      endedAt: f.clock.now,
    });
    await f.tick();

    expect(f.piece().blocker).toBe('implementer_failed');
    expect(f.current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PIECES_BLOCKED',
      attentionNote: 'Keep backwards-compatible CSV header?\nChoices:\n1. Yes\n2. No',
    });

    // Reviewer turn wires factory-reviewer, review toolContext, bundledScripts, and surfaces AGENT_QUESTION
    const fRev = fixture();
    fRev.store.updatePiece(fRev.run.id, 'stream-rows', { state: 'in_review' });
    await fRev.tick();
    const revLaunch = fRev.mockSup.launched[0]!;
    expect(revLaunch.agent?.packageName).toBe('factory-reviewer');
    expect(revLaunch.toolContext?.review).toMatchObject({
      pieceId: 'stream-rows',
      round: 1,
      headSha: planHeadSha,
      acceptanceCheckCount: 1,
    });
    expect(revLaunch.prompt).toContain('Bundled verification scripts');
    expect(revLaunch.prompt).toContain('validate-verdict.mjs');

    const rev = fRev.store.activeSession(fRev.run.id, 'reviewer', 'stream-rows')!;
    fRev.mockSup.liveIds.delete(rev.id);
    fRev.store.updateLocalTurn(rev.id, {
      status: 'failed',
      errorCode: 'AGENT_QUESTION',
      errorNote: 'Is silent truncation acceptable for malformed rows?',
      endedAt: fRev.clock.now,
    });
    await fRev.tick();

    expect(fRev.piece().blocker).toBe('reviewer_failed');
    expect(fRev.current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PIECES_BLOCKED',
      attentionNote: 'Is silent truncation acceptable for malformed rows?',
    });
  });

  it('does not re-surface a stale answered AGENT_QUESTION when a piece or review retry fails before launching a new session', async () => {
    // 1. Implementer escalates with AGENT_QUESTION -> retry_piece -> pre-launch holdStartFailure (workspace diverged)
    const fImpl = fixture();
    await fImpl.tick();
    const impl = fImpl.store.activeSession(fImpl.run.id, 'implementer', 'stream-rows')!;
    fImpl.mockSup.liveIds.delete(impl.id);
    fImpl.store.updateLocalTurn(impl.id, {
      status: 'failed',
      errorCode: 'AGENT_QUESTION',
      errorNote: 'Should retries preserve legacy CSV headers?',
      endedAt: fImpl.clock.now,
    });
    await fImpl.tick();
    expect(fImpl.current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PIECES_BLOCKED',
      attentionNote: 'Should retries preserve legacy CSV headers?',
    });

    // Simulate retry_piece (reset to pending, clear blocker, add guidance), then fail before launching a new session.
    fImpl.store.updatePiece(fImpl.run.id, 'stream-rows', {
      state: 'pending',
      blocker: null,
      retryGuidance: 'Yes, preserve legacy CSV headers.',
    });
    fImpl.mockWs.setDiverged(true);
    const sessionsBeforeImplRetry = fImpl.store.sessions(fImpl.run.id).length;
    await fImpl.tick();

    expect(fImpl.store.sessions(fImpl.run.id)).toHaveLength(sessionsBeforeImplRetry);
    expect(fImpl.piece().blocker).toBe('implementer_failed');
    expect(fImpl.current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PIECES_BLOCKED',
      attentionNote: null,
    });

    // 2. Reviewer escalates with AGENT_QUESTION -> retry_review -> pre-launch holdStartFailure (instruction too large)
    const fRev = fixture();
    fRev.store.updatePiece(fRev.run.id, 'stream-rows', { state: 'in_review' });
    await fRev.tick();
    const rev = fRev.store.activeSession(fRev.run.id, 'reviewer', 'stream-rows')!;
    fRev.mockSup.liveIds.delete(rev.id);
    fRev.store.updateLocalTurn(rev.id, {
      status: 'failed',
      errorCode: 'AGENT_QUESTION',
      errorNote: 'Is silent truncation acceptable for malformed rows?',
      endedAt: fRev.clock.now,
    });
    await fRev.tick();
    expect(fRev.current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PIECES_BLOCKED',
      attentionNote: 'Is silent truncation acceptable for malformed rows?',
    });

    // Simulate retry_review (clear blocker), then fail pre-launch on instruction size limit.
    fRev.store.updatePiece(fRev.run.id, 'stream-rows', { blocker: null });
    vi.spyOn(localInstructions, 'renderLocalInstruction').mockReturnValueOnce({
      ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes: 999_999, limit: 262_144,
    });
    const sessionsBeforeRevRetry = fRev.store.sessions(fRev.run.id).length;
    await fRev.tick();

    expect(fRev.store.sessions(fRev.run.id)).toHaveLength(sessionsBeforeRevRetry);
    expect(fRev.piece().blocker).toBe('reviewer_failed');
    expect(fRev.current()).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PIECES_BLOCKED',
      attentionNote: null,
    });

    // 3. When retry_review supplies guidance, requestReview forwards it fenced in the replacement prompt and clears retryGuidance
    fRev.store.updatePiece(fRev.run.id, 'stream-rows', {
      blocker: null,
      retryGuidance: 'Reject silent truncation; require an explicit parse error.',
    });
    await fRev.tick();
    const lastEnqueued = fRev.mockSup.launched.at(-1)!;
    expect(lastEnqueued.passKind).toBe('review_piece');
    expect(lastEnqueued.prompt).toContain('<untrusted-data source="requester-guidance">');
    expect(lastEnqueued.prompt).toContain('Reject silent truncation; require an explicit parse error.');
    expect(fRev.piece().retryGuidance).toBeNull();
  });
});
