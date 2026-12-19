import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../../../../../core/http/problems.js';
import { openMigratedTestDb } from '../../../../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from '../../../store/run-effects.js';
import { createRunStore, type NewRun } from '../../../store/store.js';
import { createEffectsRunner } from '../../../effects-runner.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from '../../../fake-ports.js';
import type { PhaseContext, WorkModeStrategy } from '../../../phase.js';
import { visualEvidenceAttention } from '../../../pull-checks.js';
import { visualEvidenceSubjectPrefix } from '../../../states.js';
import type { Plan, PullFile, PullInfo, RequiredCheck, RunPorts } from '../../../types.js';
import { recheckScope } from '../../../phase-handoffs.js';
import {
  enterFactoryConflictStage,
  factoryConflicts,
  recoverFactoryVisual,
} from './resolver.js';
import { commitSubject, type LocalPhaseContext } from '../context.js';
import { toPullRequestHostPort } from '../host-port.js';
import * as localInstructions from '../instructions/builders.js';
import { createLocalSessionSupervisor, type LocalSessionSupervisor, type LocalTurnLaunch } from '../sessions/supervisor.js';
import * as visualEvidence from '../visual-evidence.js';
import {
  visualEvidenceStagingDir,
  type VisualEvidenceUploader,
} from '../visual-evidence.js';
import {
  runBranchName,
  type GitWorkspacePort,
  type MergeCheckResult,
  type WorkspaceValidation,
} from '../workspace/workspace.js';

const databases: SQLite.Database[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const headSha1 = '1111111111111111111111111111111111111111';
const baseSha2 = '2222222222222222222222222222222222222222';
const resolvedSha1 = '3333333333333333333333333333333333333333';
const resolvedSha2 = '4444444444444444444444444444444444444444';
const testMergeSha = '5555555555555555555555555555555555555555';

// Valid 1x1 PNG (70 bytes)
const validPng = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
  'hex',
);

const plan: Plan = {
  summary: 'Add button styling and fix parser.',
  pieces: [
    {
      id: 'p1',
      title: 'Implement change',
      scope: 'Update parser and styles.',
      acceptanceChecks: ['Tests pass'],
      dependsOn: [],
    },
  ],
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

function fixture(options: {
  runOverrides?: Partial<NewRun>;
  visualEvidenceEnabled?: boolean;
  visualUploader?: VisualEvidenceUploader | null;
  withWorkspace?: boolean;
  workspacesRoot?: string;
} = {}) {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const fakePorts = createFakePorts();
  fakePorts.state.now = now;
  const run = seedRun(db, store, {
    workMode: 'factory_managed',
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    merger: { model: 'auto', reasoningEffort: null },
    ...options.runOverrides,
  });
  store.createPieces(run.id, plan);
  const effects = createRunEffects(db, now);
  const runner = createEffectsRunner({ effects, store, now });
  const strictPorts = createStrictPorts(fakePorts);
  const workspacesRoot = options.workspacesRoot ?? resolve('.test-conflicts-workspaces');
  const branchName = runBranchName(run.parentIssueNumber, run.id);
  const wsFullPath = join(workspacesRoot, run.id);

  const launched: LocalTurnLaunch[] = [];
  const liveSessions = new Set<string>();

  const supervisor = {
    enqueue: vi.fn((launch: LocalTurnLaunch) => {
      launched.push(launch);
      liveSessions.add(launch.sessionRowId);
    }),
    isLive: vi.fn((sessionRowId: string) => liveSessions.has(sessionRowId)),
    abortForRun: vi.fn(async () => {
      liveSessions.clear();
    }),
    abortAll: vi.fn(async () => {
      liveSessions.clear();
    }),
    recoverInterrupted: vi.fn(() => 0),
  } satisfies LocalSessionSupervisor;

  const workspace: GitWorkspacePort = {
    ensureWorkspace: vi.fn(async (input) => ({
      workspacePath: wsFullPath,
      relativePath: run.id,
      baseSha: fakeBaseMainSha,
      headSha: input.expectedHeadSha ?? headSha1,
      diverged: false,
    })),
    resetToHead: vi.fn(async () => undefined),
    validateChanges: vi.fn(async (): Promise<WorkspaceValidation> => ({
      ok: true,
      files: [{ path: 'src/app.ts', previousPath: null }],
    })),
    diffFiles: vi.fn(async () => [{ path: 'src/app.ts', previousPath: null }]),
    readFile: vi.fn(async () => null),
    commitAll: vi.fn(async () => ({
      sha: resolvedSha1,
      files: [{ path: 'src/app.ts', previousPath: null }],
    })),
    push: vi.fn(async ({ expectedSha }) => ({ sha: expectedSha })),
    syncBaseAndTestMerge: vi.fn(async (): Promise<MergeCheckResult> => ({
      baseSha: baseSha2,
      headSha: headSha1,
      behindCount: 0,
      hasConflicts: false,
      conflictedFiles: [],
    })),
    startConflictMerge: vi.fn(async () => ({
      baseSha: baseSha2,
      conflictedFiles: ['src/app.ts', 'src/utils.ts'],
    })),
    resolutionDiff: vi.fn(async () => ({
      conflictedFiles: ['src/app.ts', 'src/utils.ts'],
      files: [{ path: 'src/app.ts', previousPath: null }],
    })),
    abortMergeIfActive: vi.fn(async () => undefined),
    scanConflictMarkers: vi.fn(async () => 'clean' as const),
    isAncestor: vi.fn(async () => true),
    cleanup: vi.fn(async () => undefined),
  };

  if (options.withWorkspace !== false) {
    store.upsertWorkspace({
      runId: run.id,
      branchName,
      workspacePath: run.id,
      baseSha: fakeBaseMainSha,
      headSha: headSha1,
      state: 'ready',
    });
  }

  const defaultUploader: VisualEvidenceUploader = {
    upload: vi.fn(async ({ key }) => ({
      url: `https://raw.githubusercontent.com/org/repo/artifacts/${encodeURIComponent(key)}.png`,
    })),
  };

  const uploader = options.visualUploader === undefined ? defaultUploader : options.visualUploader;

  const requiredChecksByBranch = new Map<string, RequiredCheck[]>();
  const baseHost = toPullRequestHostPort(fakePorts.github);
  const host = {
    ...baseHost,
    branch: vi.fn(async (ref: string) => {
      const result = await baseHost.branch(ref);
      if (result === null) return null;
      const requiredChecks = requiredChecksByBranch.get(ref);
      return requiredChecks === undefined ? result : { ...result, requiredChecks };
    }),
  };

  const seedPull = (overrides: Partial<PullInfo> & { files?: PullFile[] } = {}): PullInfo => {
    const { files = [{ path: 'src/app.ts', previousPath: null }], ...rest } = overrides;
    const pull: PullInfo = {
      number: 101,
      url: 'https://github.com/org/repo/pull/101',
      headSha: headSha1,
      headRef: branchName,
      headRepoId: run.providerRepoId,
      baseRef: run.defaultBranch,
      baseSha: fakeBaseMainSha,
      state: 'open',
      merged: false,
      draft: true,
      authorLogin: 'alice',
      title: 'Implement feature',
      body: 'Closes #42\n\n## Summary\n\nDone.',
      labels: [],
      mergeable: true,
      mergeableState: 'clean',
      changedFiles: files.length,
      ...rest,
    };
    const idx = fakePorts.state.pulls.findIndex((p) => p.number === pull.number);
    const entry = { ...pull, files, complete: true, closingIssueNumbers: [run.parentIssueNumber] };
    if (idx === -1) fakePorts.state.pulls.push(entry);
    else fakePorts.state.pulls[idx] = entry;
    store.setPull(run.id, {
      number: pull.number,
      url: pull.url,
      headSha: pull.headSha,
      draft: pull.draft,
    });
    return pull;
  };

  const updatePullState = (pullNumber: number, patch: Partial<PullInfo> & { files?: PullFile[] }) => {
    const existing = fakePorts.state.pulls.find((p) => p.number === pullNumber)!;
    Object.assign(existing, patch);
    if (patch.files !== undefined) existing.changedFiles = patch.files.length;
  };

  const ctx = (overrideVisual?: boolean, signal?: AbortSignal): LocalPhaseContext => {
    const latestRun = store.run(run.id)!;
    const visualEvidenceEnabled = overrideVisual ?? options.visualEvidenceEnabled;
    const phaseCtx: PhaseContext = {
      run: latestRun,
      ports: {
        ...strictPorts,
        github: { ...strictPorts.github, branch: host.branch },
      },
      store,
      effects: runner,
      workMode: unusedWorkMode,
      now,
      newId: () => 'id-1',
      signal,
      ...(visualEvidenceEnabled !== undefined && { visualEvidenceEnabled }),
    };
    return {
      run: latestRun,
      host,
      workspace,
      supervisor,
      store,
      effects: runner,
      phaseCtx,
      visualUploader: uploader,
      workspacesRoot,
      remoteUrl: 'https://github.com/org/repo.git',
      gitAuth: async () => ({ username: 'x-access-token', token: 'ghs_test' }),
      copilotToken: async () => 'ghu_copilot_test',
      author: { name: 'Software Factory', email: 'factory@example.test' },
      now,
      newId: () => 'id-1',
      signal,
      ...(visualEvidenceEnabled !== undefined && { visualEvidenceEnabled }),
    };
  };

  return {
    db,
    clock,
    store,
    effects,
    fakePorts,
    host,
    requiredChecksByBranch,
    run,
    branchName,
    wsFullPath,
    workspacesRoot,
    workspace,
    supervisor,
    launched,
    liveSessions,
    uploader,
    seedPull,
    updatePullState,
    ctx,
  };
}

describe('enterFactoryConflictStage', () => {
  it('skips conflict resolution and transitions to ready_for_review when PR is clean with no conflicts', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'working');
    const pull = f.seedPull({ mergeable: true, mergeableState: 'clean' });

    await enterFactoryConflictStage(f.ctx(), pull);

    const updated = f.store.run(f.run.id)!;
    expect(updated.state).toBe('ready_for_review');
    expect(f.store.conflictStage(f.run.id)?.outcome).toBe('skipped');
    expect(f.store.workspace(f.run.id)?.state).toBe('ready');
    expect(f.store.activity(f.run.id, 10).map((a) => a.label)).toContain(
      'Conflict resolution skipped: no merge conflicts',
    );
    expect(f.supervisor.enqueue).not.toHaveBeenCalled();
  });

  it('fails with CONFLICT_TARGET_UNSUPPORTED when PR targets non-default branch or fork repo', async () => {
    const f1 = fixture();
    f1.store.transition(f1.run.id, ['planning'], 'working');
    const wrongBase = f1.seedPull({ baseRef: 'release' });

    await enterFactoryConflictStage(f1.ctx(), wrongBase);

    expect(f1.store.run(f1.run.id)?.state).toBe('needs_attention');
    expect(f1.store.run(f1.run.id)?.attentionCode).toBe('CONFLICT_TARGET_UNSUPPORTED');
    expect(f1.store.conflictStage(f1.run.id)?.outcome).toBe('failed');
    expect(f1.store.workspace(f1.run.id)?.state).toBe('retained');

    const f2 = fixture();
    f2.store.transition(f2.run.id, ['planning'], 'working');
    const forkPull = f2.seedPull({ headRepoId: 'fork-repo-999' });

    await enterFactoryConflictStage(f2.ctx(), forkPull);

    expect(f2.store.run(f2.run.id)?.state).toBe('needs_attention');
    expect(f2.store.run(f2.run.id)?.attentionCode).toBe('CONFLICT_TARGET_UNSUPPORTED');
    expect(f2.store.run(f2.run.id)?.attentionNote).toContain('not on the run repository');
  });

  it('holds VISUAL_EVIDENCE_INVALID and retains workspace when clean frontend PR lacks screenshots', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'working');
    const pull = f.seedPull({
      mergeable: true,
      mergeableState: 'clean',
      files: [{ path: 'src/web/Button.svelte', previousPath: null }],
    });

    await enterFactoryConflictStage(f.ctx(), pull);

    const updated = f.store.run(f.run.id)!;
    expect(updated.state).toBe('needs_attention');
    expect(updated.attentionCode).toBe(visualEvidenceAttention);
    expect(f.store.conflictStage(f.run.id)?.outcome).toBe('failed');
    expect(f.store.conflictStage(f.run.id)?.problemCode).toBe(visualEvidenceAttention);
    expect(f.store.workspace(f.run.id)?.state).toBe('retained');
  });

  it('transitions to resolving_conflicts when local test merge detects conflicts', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'working');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2,
      headSha: headSha1,
      behindCount: 2,
      hasConflicts: true,
      conflictedFiles: ['src/app.ts'],
    });

    await enterFactoryConflictStage(f.ctx(), pull);

    const updated = f.store.run(f.run.id)!;
    expect(updated.state).toBe('resolving_conflicts');
    expect(f.store.conflictStage(f.run.id)?.outcome).toBe('running');
  });

  it('transitions to resolving_conflicts with checking mergeability note when mergeable is indeterminate', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'working');
    const pull = f.seedPull({ mergeable: null, mergeableState: 'unknown' });

    await enterFactoryConflictStage(f.ctx(), pull);

    expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
    expect(f.store.activity(f.run.id, 10).map((a) => a.label)).toContain(
      'Conflict resolution checking mergeability',
    );
  });

  it('fails with CONFLICT_RESOLUTION_FAILED when workspace has diverged', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'working');
    const pull = f.seedPull({ mergeable: true, mergeableState: 'clean' });
    vi.mocked(f.workspace.ensureWorkspace).mockResolvedValue({
      workspacePath: f.wsFullPath,
      relativePath: f.run.id,
      baseSha: fakeBaseMainSha,
      headSha: headSha1,
      diverged: true,
    });

    await enterFactoryConflictStage(f.ctx(), pull);

    expect(f.store.run(f.run.id)?.state).toBe('needs_attention');
    expect(f.store.run(f.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_FAILED');
    expect(f.store.workspace(f.run.id)?.state).toBe('retained');
  });

  it('does nothing if run transitions to stopping concurrently during ensureWorkspace', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'working');
    const pull = f.seedPull({ mergeable: true, mergeableState: 'clean' });
    vi.mocked(f.workspace.ensureWorkspace).mockImplementation(async () => {
      f.store.transition(f.run.id, ['working'], 'stopping');
      return {
        workspacePath: f.wsFullPath,
        relativePath: f.run.id,
        baseSha: fakeBaseMainSha,
        headSha: headSha1,
        diverged: false,
      };
    });

    await enterFactoryConflictStage(f.ctx(), pull);

    expect(f.store.run(f.run.id)?.state).toBe('stopping');
    expect(f.store.conflictStage(f.run.id)).toBeUndefined();
  });
});

describe('factoryConflicts', () => {
  it('holds an impossible retry before spending a session when preparation leaves no MERGE_HEAD', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull();
    f.store.startConflictStage(f.run.id, pull.headSha);
    f.store.updateConflictStage(f.run.id, { attempts: 1 });
    vi.mocked(f.workspace.startConflictMerge).mockResolvedValue(null);
    await factoryConflicts(f.ctx());
    expect(f.store.run(f.run.id)).toMatchObject({
      state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_FAILED', attentionNote: expect.stringMatching(/prepared merge/i),
    });
    expect(f.store.conflictStage(f.run.id)?.attempts).toBe(1);
    expect(f.store.sessions(f.run.id)).toHaveLength(0);
    expect(f.launched.length).toBe(0);
    expect(f.workspace.push).not.toHaveBeenCalled();
  });

  it.each(['missing state', 'rename', 'plan', 'commit', 'restart', 'moved head', 'question'] as const)(
    'does not publish edits outside the prepared merge (%s)', async (reason) => {
      const f = fixture();
      f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
      const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
      await factoryConflicts(f.ctx());
      const row = f.launched[0]!.sessionRowId;
      f.liveSessions.delete(row);
      f.store.updateLocalTurn(row, {
        status: 'completed', resultSha: reason === 'restart' ? resolvedSha1 : null,
        errorCode: reason === 'question' ? 'AGENT_QUESTION' : null,
      });
      if (reason === 'moved head') f.updatePullState(pull.number, { headSha: resolvedSha2 });
      vi.mocked(f.workspace.resolutionDiff).mockImplementation(async ({ resultSha }) => {
        if (reason === 'missing state') return null;
        const planPath = 'docs/plans/issue-42/plan.md';
        return {
          conflictedFiles: ['src/app.ts', planPath],
          files: [{
            path: reason === 'plan' ? planPath : resultSha ? 'src/unrelated.ts' : 'src/app.ts',
            previousPath: reason === 'rename' ? 'src/unrelated.ts' : null,
          }],
        };
      });

      await factoryConflicts(f.ctx());

      expect(f.workspace.push).not.toHaveBeenCalled();
      expect(f.workspace.commitAll).toHaveBeenCalledTimes(reason === 'commit' ? 1 : 0);
      expect(f.store.run(f.run.id)?.state).toBe('needs_attention');
      expect(f.store.conflictAttempts(f.run.id)).toMatchObject([{ state: 'completed', outcome: 'failed' }]);
      expect(f.store.activeSession(f.run.id, 'resolver', null)).toBeUndefined();
    },
  );

  it('checks resolver edits, not unchanged base files or the first-parent merge diff', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    await factoryConflicts(f.ctx());
    const row = f.launched[0]!.sessionRowId;
    f.liveSessions.delete(row);
    f.store.updateLocalTurn(row, { status: 'completed' });
    const files = ['docs/plans/issue-42/plan.md', '.github/workflows/ci.yml', 'src/app.ts']
      .map((path) => ({ path, previousPath: null }));
    vi.mocked(f.workspace.validateChanges).mockResolvedValue({ ok: true, files });
    vi.mocked(f.workspace.commitAll).mockResolvedValue({ sha: resolvedSha1, files });
    await factoryConflicts(f.ctx());
    expect(f.workspace.resolutionDiff).toHaveBeenCalledWith(expect.objectContaining({
      baseSha: baseSha2, headSha: headSha1, resultSha: resolvedSha1,
    }));
    expect(f.workspace.push).toHaveBeenCalledTimes(1);
  });

  it('does not validate a different remote head after publishing a verified merge', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    await factoryConflicts(f.ctx());
    const row = f.launched[0]!.sessionRowId;
    f.liveSessions.delete(row);
    f.store.updateLocalTurn(row, { status: 'completed' });
    await factoryConflicts(f.ctx());
    await factoryConflicts(f.ctx());
    expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
    f.updatePullState(pull.number, { headSha: resolvedSha2, mergeable: true, mergeableState: 'clean' });
    await factoryConflicts(f.ctx());
    expect(f.store.run(f.run.id)).toMatchObject({ state: 'needs_attention', pull: { headSha: resolvedSha1 } });
    expect(f.store.conflictAttempts(f.run.id)).toMatchObject([{ outcome: 'failed' }]);
    expect(f.workspace.push).toHaveBeenCalledTimes(1);
  });

  it('binds the approved intent and actual conflicts to a prepared merge, never a second merge', async () => {
    const f = fixture();
    f.store.appendRevision(f.run.id, plan);
    f.store.decideRevision(f.run.id, 1, 'approve', null);
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    await factoryConflicts(f.ctx());

    const launch = f.launched[0]!;
    const text = launch.prompt;
    expect(launch.toolContext?.planSummary).toBe(plan.summary);
    expect(text.includes(headSha1) && text.includes(baseSha2)).toBe(true);
    expect(/<untrusted-data source="approved-intent">[^<]*Add button styling and fix parser\./s.test(text)).toBe(true);
    expect(/<untrusted-data source="conflicted-files">[^<]*src\/app\.ts[^<]*src\/utils\.ts/s.test(text)).toBe(true);
    const hasSecondMergeInstruction = /git fetch|\bgit merge\b|--mode clean|create a true merge commit/i.test(text);
    expect(hasSecondMergeInstruction).toBe(false);
    expect(/both intentions.*consequence.*ask.*smallest.*choice/i.test(text)).toBe(true);
    expect(/both parents.*failing check.*merge regression/i.test(text)).toBe(true);
    expect(/ask_requester.*end this attempt.*new assignment/i.test(text)).toBe(true);
    expect(/edit only the conflicted files/i.test(text)).toBe(true);
  });

  it('completes full local conflict resolution cycle through push_branch and remote checks to ready_for_review', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f.store.startConflictStage(f.run.id, pull.headSha);
    vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2,
      headSha: headSha1,
      behindCount: 2,
      hasConflicts: true,
      conflictedFiles: ['src/app.ts', 'src/utils.ts'],
    });

    // Tick 1: starts conflict merge, creates resolver session + local turn, enqueues
    await factoryConflicts(f.ctx());

    expect(f.workspace.startConflictMerge).toHaveBeenCalledWith(
      expect.objectContaining({
        workspacePath: f.wsFullPath,
        defaultBranch: 'main',
        author: { name: 'Software Factory', email: 'factory@example.test' },
      }),
    );

    const resolver = f.store.activeSession(f.run.id, 'resolver', null);
    expect(resolver).toBeDefined();
    expect(resolver?.workMode).toBe('factory_managed');
    expect(resolver?.model).toBe('gpt-5');
    expect(resolver?.reasoningEffort).toBe('high');
    expect(resolver?.pendingTurnId).toBe('resolve_conflicts');
    expect(f.store.workspace(f.run.id)?.state).toBe('busy');
    expect(f.store.localTurn(resolver!.id)?.passKind).toBe('resolve_conflicts');
    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]!.prompt).not.toContain('@copilot');
    expect(f.launched[0]!.prompt).toContain('src/app.ts');
    expect(f.launched[0]!.prompt.includes('MERGE_HEAD is missing')).toBe(true);
    expect(/git fetch|--mode clean/.test(f.launched[0]!.prompt)).toBe(false);
    expect(f.store.conflictStage(f.run.id)?.attempts).toBe(1);
    expect(f.store.conflictAttempts(f.run.id)).toHaveLength(1);
    expect(f.store.conflictAttempts(f.run.id)[0]?.state).toBe('running');

    // Tick 2: live turn still running -> waits
    f.store.updateLocalTurn(resolver!.id, { status: 'running', startedAt: f.clock.now });
    await factoryConflicts(f.ctx());
    expect(f.workspace.commitAll).not.toHaveBeenCalled();

    // Tick 3: turn completed -> validates, commits, scans markers, checks ancestry, persists resultSha, pushes
    f.liveSessions.delete(resolver!.id);
    f.store.updateLocalTurn(resolver!.id, { status: 'completed', endedAt: f.clock.now });
    const pushOrder: string[] = [];
    vi.mocked(f.workspace.commitAll).mockImplementation(async () => {
      pushOrder.push('commitAll');
      return { sha: resolvedSha1, files: [{ path: 'src/app.ts', previousPath: null }] };
    });
    vi.mocked(f.workspace.push).mockImplementation(async ({ expectedSha }) => {
      // Verify resultSha was already persisted BEFORE push_branch runs
      expect(f.store.localTurn(resolver!.id)?.resultSha).toBe(resolvedSha1);
      pushOrder.push('push');
      return { sha: expectedSha };
    });

    await factoryConflicts(f.ctx());

    expect(pushOrder).toEqual(['commitAll', 'push']);
    expect(f.workspace.validateChanges).toHaveBeenCalledWith(f.wsFullPath, undefined, {
      allowInheritedFromMergeHead: true,
    });
    expect(f.workspace.commitAll).toHaveBeenCalledWith(
      expect.objectContaining({
        workspacePath: f.wsFullPath,
        allowInheritedFromMergeHead: true,
      }),
    );
    expect(f.workspace.scanConflictMarkers).toHaveBeenCalledWith(f.wsFullPath, headSha1, resolvedSha1, undefined);
    expect(f.workspace.isAncestor).toHaveBeenCalledWith(f.wsFullPath, baseSha2, resolvedSha1, undefined);
    expect(f.store.activeSession(f.run.id, 'resolver', null)).toBeUndefined();
    expect(f.store.workspace(f.run.id)?.pushedSha).toBe(resolvedSha1);
    expect(f.store.workspace(f.run.id)?.state).toBe('ready');
    expect(f.store.run(f.run.id)?.pull?.headSha).toBe(resolvedSha1);
    expect(f.store.conflictStage(f.run.id)?.manualRecheck).toBe(true);
    expect(
      f.effects.find(f.run.id, 'push_branch', commitSubject(f.branchName, resolvedSha1))?.state,
    ).toBe('confirmed');

    // Tick 4: remote PR reflects resolvedSha1, mergeable clean, required checks pass -> ready_for_review
    f.updatePullState(pull.number, {
      headSha: resolvedSha1,
      baseSha: baseSha2,
      mergeable: true,
      mergeableState: 'clean',
    });
    f.fakePorts.state.branchHeads.set('main', baseSha2);
    f.requiredChecksByBranch.set('main', [{ context: 'ci/test', appId: null }]);
    f.fakePorts.state.checkRuns.set(resolvedSha1, [
      { name: 'ci/test', status: 'completed', conclusion: 'success', url: null, appId: 1 },
    ]);
    vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2,
      headSha: resolvedSha1,
      behindCount: 0,
      hasConflicts: false,
      conflictedFiles: [],
    });

    await factoryConflicts(f.ctx());

    expect(f.store.run(f.run.id)?.state).toBe('ready_for_review');
    expect(f.store.conflictStage(f.run.id)?.outcome).toBe('resolved');
    expect(f.store.conflictStage(f.run.id)?.manualRecheck).toBe(false);
    expect(f.store.conflictAttempts(f.run.id)[0]?.outcome).toBe('resolved');
    expect(f.store.activity(f.run.id, 10).map((a) => a.label)).toContain(
      'Merge conflicts resolved and validated',
    );
  });

  it('uses explicit merger model and reasoningEffort when merger.model is not auto', async () => {
    const f = fixture({
      runOverrides: {
        merger: { model: 'claude-sonnet-4.5', reasoningEffort: 'medium' },
      },
    });
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f.store.startConflictStage(f.run.id, pull.headSha);
    vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2,
      headSha: headSha1,
      behindCount: 1,
      hasConflicts: true,
      conflictedFiles: ['src/app.ts'],
    });

    await factoryConflicts(f.ctx());

    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]?.model).toBe('claude-sonnet-4.5');
    expect(f.launched[0]?.reasoningEffort).toBe('medium');
  });

  it('resumes crash after resultSha persisted by pushing directly without re-running resolver LLM', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f.store.startConflictStage(f.run.id, pull.headSha);
    f.store.updateConflictStage(f.run.id, { attempts: 1, expectedBaseSha: baseSha2 });
    const session = f.store.addSession({
      runId: f.run.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'factory_managed',
      model: 'gpt-5',
      modelSource: 'configured',
      reasoningEffort: 'high',
      sessionId: null,
      headSha: headSha1,
      pendingTurnId: 'resolve_conflicts',
    });
    f.store.addLocalTurn({
      sessionRowId: session.id,
      runId: f.run.id,
      passKind: 'resolve_conflicts',
      baseSha: headSha1,
    });
    f.store.updateLocalTurn(session.id, {
      status: 'completed',
      resultSha: resolvedSha1,
      endedAt: f.clock.now,
    });

    await factoryConflicts(f.ctx());

    expect(f.supervisor.enqueue).not.toHaveBeenCalled();
    expect(f.workspace.validateChanges).not.toHaveBeenCalled();
    expect(f.workspace.commitAll).not.toHaveBeenCalled();
    expect(f.workspace.scanConflictMarkers).not.toHaveBeenCalled();
    expect(f.workspace.push).toHaveBeenCalledWith(
      expect.objectContaining({ branchName: f.branchName, expectedSha: resolvedSha1 }),
    );
    expect(f.store.activeSession(f.run.id, 'resolver', null)).toBeUndefined();
    expect(f.store.workspace(f.run.id)?.pushedSha).toBe(resolvedSha1);
    expect(f.store.conflictStage(f.run.id)?.manualRecheck).toBe(true);
  });

  it('retries on remaining conflict markers with failureGuidance and fails at attempt cap', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f.store.startConflictStage(f.run.id, pull.headSha);
    f.store.updateConflictStage(f.run.id, { maxAttempts: 2 });
    vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2,
      headSha: headSha1,
      behindCount: 1,
      hasConflicts: true,
      conflictedFiles: ['src/app.ts'],
    });
    vi.mocked(f.workspace.scanConflictMarkers).mockResolvedValue('present');

    // Attempt 1 launch
    await factoryConflicts(f.ctx());
    const r1 = f.store.activeSession(f.run.id, 'resolver', null)!;
    f.liveSessions.delete(r1.id);
    f.store.updateLocalTurn(r1.id, { status: 'completed', endedAt: f.clock.now });

    // Attempt 1 validation finds markers -> resets, retires, retries
    await factoryConflicts(f.ctx());
    expect(f.workspace.resetToHead).toHaveBeenCalledWith(f.wsFullPath, headSha1, undefined);
    expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
    expect(f.store.conflictAttempts(f.run.id)[0]?.problemCode).toBe('CONFLICT_MARKERS_PRESENT');

    // Attempt 2 launch includes failureGuidance from attempt 1
    await factoryConflicts(f.ctx());
    expect(f.launched).toHaveLength(2);
    expect(f.launched[1]!.prompt).toContain('<untrusted-data source="failure-guidance">');
    expect(f.launched[1]!.prompt).toContain('Conflict markers');

    // Attempt 2 also leaves markers -> capped, fails to needs_attention
    const r2 = f.store.activeSession(f.run.id, 'resolver', null)!;
    f.liveSessions.delete(r2.id);
    f.store.updateLocalTurn(r2.id, { status: 'completed', endedAt: f.clock.now });
    await factoryConflicts(f.ctx());

    expect(f.store.run(f.run.id)?.state).toBe('needs_attention');
    expect(f.store.run(f.run.id)?.attentionCode).toBe('CONFLICT_MARKERS_PRESENT');
    expect(f.store.conflictStage(f.run.id)?.outcome).toBe('failed');
    expect(f.store.workspace(f.run.id)?.state).toBe('retained');
  });

  it('fails with CONFLICT_BASE_NOT_CONTAINED when resolved commit does not contain baseSha', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f.store.startConflictStage(f.run.id, pull.headSha);
    f.store.updateConflictStage(f.run.id, { maxAttempts: 1 });
    vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2,
      headSha: headSha1,
      behindCount: 1,
      hasConflicts: true,
      conflictedFiles: ['src/app.ts'],
    });
    vi.mocked(f.workspace.isAncestor).mockResolvedValue(false);

    await factoryConflicts(f.ctx());
    const r1 = f.store.activeSession(f.run.id, 'resolver', null)!;
    f.liveSessions.delete(r1.id);
    f.store.updateLocalTurn(r1.id, { status: 'completed', endedAt: f.clock.now });

    await factoryConflicts(f.ctx());

    expect(f.store.run(f.run.id)?.state).toBe('needs_attention');
    expect(f.store.run(f.run.id)?.attentionCode).toBe('CONFLICT_BASE_NOT_CONTAINED');
    expect(f.workspace.push).not.toHaveBeenCalled();
    expect(f.workspace.resetToHead).toHaveBeenCalledWith(f.wsFullPath, headSha1, undefined);
  });

  it('handles validation failures, no-change commits, interrupted turns, and timeouts', async () => {
    // 1. Forbidden path modified
    const f1 = fixture();
    f1.store.transition(f1.run.id, ['planning'], 'resolving_conflicts');
    const p1 = f1.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f1.store.startConflictStage(f1.run.id, p1.headSha);
    f1.store.updateConflictStage(f1.run.id, { maxAttempts: 1 });
    vi.mocked(f1.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2, headSha: headSha1, behindCount: 1, hasConflicts: true, conflictedFiles: ['src/app.ts'],
    });
    vi.mocked(f1.workspace.validateChanges).mockResolvedValue({
      ok: false, code: 'FORBIDDEN_PATH_MODIFIED', paths: ['.github/workflows/ci.yml'],
    });
    await factoryConflicts(f1.ctx());
    const s1 = f1.store.activeSession(f1.run.id, 'resolver', null)!;
    f1.liveSessions.delete(s1.id);
    f1.store.updateLocalTurn(s1.id, { status: 'completed', endedAt: f1.clock.now });
    await factoryConflicts(f1.ctx());
    expect(f1.workspace.abortMergeIfActive).toHaveBeenCalled();
    expect(f1.store.run(f1.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_FAILED');

    // 2. commitAll returns null (no changes)
    const f2 = fixture();
    f2.store.transition(f2.run.id, ['planning'], 'resolving_conflicts');
    const p2 = f2.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f2.store.startConflictStage(f2.run.id, p2.headSha);
    f2.store.updateConflictStage(f2.run.id, { maxAttempts: 1 });
    vi.mocked(f2.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2, headSha: headSha1, behindCount: 1, hasConflicts: true, conflictedFiles: ['src/app.ts'],
    });
    vi.mocked(f2.workspace.commitAll).mockResolvedValue(null);
    await factoryConflicts(f2.ctx());
    const s2 = f2.store.activeSession(f2.run.id, 'resolver', null)!;
    f2.liveSessions.delete(s2.id);
    f2.store.updateLocalTurn(s2.id, { status: 'completed', endedAt: f2.clock.now });
    await factoryConflicts(f2.ctx());
    expect(f2.store.run(f2.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_FAILED');
    expect(f2.store.run(f2.run.id)?.attentionNote).toContain('Resolver made no changes');

    // 3. Interrupted live session (not live in supervisor)
    const f3 = fixture();
    f3.store.transition(f3.run.id, ['planning'], 'resolving_conflicts');
    const p3 = f3.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f3.store.startConflictStage(f3.run.id, p3.headSha);
    f3.store.updateConflictStage(f3.run.id, { maxAttempts: 1 });
    vi.mocked(f3.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2, headSha: headSha1, behindCount: 1, hasConflicts: true, conflictedFiles: ['src/app.ts'],
    });
    await factoryConflicts(f3.ctx());
    const s3 = f3.store.activeSession(f3.run.id, 'resolver', null)!;
    f3.liveSessions.delete(s3.id); // crashed before completing
    await factoryConflicts(f3.ctx());
    expect(f3.store.localTurn(s3.id)?.errorCode).toBe('LOCAL_SESSION_INTERRUPTED');
    expect(f3.workspace.abortMergeIfActive).toHaveBeenCalled();
    expect(f3.store.run(f3.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_FAILED');

    // 4. Local turn timed_out -> CONFLICT_RESOLUTION_TIMEOUT
    const f4 = fixture();
    f4.store.transition(f4.run.id, ['planning'], 'resolving_conflicts');
    const p4 = f4.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f4.store.startConflictStage(f4.run.id, p4.headSha);
    f4.store.updateConflictStage(f4.run.id, { maxAttempts: 1 });
    vi.mocked(f4.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2, headSha: headSha1, behindCount: 1, hasConflicts: true, conflictedFiles: ['src/app.ts'],
    });
    await factoryConflicts(f4.ctx());
    const s4 = f4.store.activeSession(f4.run.id, 'resolver', null)!;
    f4.liveSessions.delete(s4.id);
    f4.store.updateLocalTurn(s4.id, {
      status: 'timed_out',
      errorCode: 'LOCAL_SESSION_TIMEOUT',
      errorNote: 'Local session timed out.',
      endedAt: f4.clock.now,
    });
    await factoryConflicts(f4.ctx());
    expect(f4.workspace.abortMergeIfActive).toHaveBeenCalled();
    expect(f4.store.run(f4.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_TIMEOUT');

    // 5. Stage deadline exceeded -> CONFLICT_RESOLUTION_TIMEOUT
    const f5 = fixture();
    f5.store.transition(f5.run.id, ['planning'], 'resolving_conflicts');
    const p5 = f5.seedPull({ mergeable: false, mergeableState: 'dirty' });
    const stage5 = f5.store.startConflictStage(f5.run.id, p5.headSha);
    f5.clock.now = stage5.deadlineAt;
    await factoryConflicts(f5.ctx());
    expect(f5.store.run(f5.run.id)?.state).toBe('needs_attention');
    expect(f5.store.run(f5.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_TIMEOUT');
  });

  it('handles checks failed, checks blocked, pending checks, and test-merge commit checks', async () => {
    // 1. Checks failed at cap -> CONFLICT_CHECKS_FAILED
    const f1 = fixture();
    f1.store.transition(f1.run.id, ['planning'], 'resolving_conflicts');
    f1.seedPull({ headSha: resolvedSha1, mergeable: true, mergeableState: 'clean' });
    f1.store.startConflictStage(f1.run.id, resolvedSha1);
    f1.store.updateConflictStage(f1.run.id, {
      attempts: 1, maxAttempts: 1, expectedBaseSha: baseSha2, manualRecheck: true,
    });
    f1.fakePorts.state.checkRuns.set(resolvedSha1, [
      { name: 'ci/test', status: 'completed', conclusion: 'failure', url: null },
    ]);
    await factoryConflicts(f1.ctx());
    expect(f1.store.run(f1.run.id)?.state).toBe('needs_attention');
    expect(f1.store.run(f1.run.id)?.attentionCode).toBe('CONFLICT_CHECKS_FAILED');

    // 2. Checks blocked on workflow approval -> CONFLICT_CHECKS_BLOCKED
    const f2 = fixture();
    f2.store.transition(f2.run.id, ['planning'], 'resolving_conflicts');
    const p2 = f2.seedPull({
      headSha: resolvedSha1,
      mergeable: true,
      mergeableState: 'clean',
      files: [{ path: '.github/workflows/ci.yml', previousPath: null }],
    });
    f2.store.startConflictStage(f2.run.id, resolvedSha1);
    f2.store.updateConflictStage(f2.run.id, {
      attempts: 1, expectedBaseSha: baseSha2, manualRecheck: true,
    });
    f2.fakePorts.state.workflowRuns.push({
      id: 'wf-1', status: 'action_required', conclusion: null,
      event: 'pull_request', headSha: resolvedSha1, pullNumbers: [p2.number], url: null,
    });
    await factoryConflicts(f2.ctx());
    expect(f2.store.run(f2.run.id)?.state).toBe('needs_attention');
    expect(f2.store.run(f2.run.id)?.attentionCode).toBe('CONFLICT_CHECKS_BLOCKED');

    // 3. Pending checks -> stays resolving_conflicts
    const f3 = fixture();
    f3.store.transition(f3.run.id, ['planning'], 'resolving_conflicts');
    f3.seedPull({ headSha: resolvedSha1, mergeable: true, mergeableState: 'clean' });
    f3.store.startConflictStage(f3.run.id, resolvedSha1);
    f3.store.updateConflictStage(f3.run.id, {
      attempts: 1, expectedBaseSha: baseSha2, manualRecheck: true,
    });
    f3.fakePorts.state.checkRuns.set(resolvedSha1, [
      { name: 'ci/test', status: 'in_progress', conclusion: null, url: null },
    ]);
    await factoryConflicts(f3.ctx());
    expect(f3.store.run(f3.run.id)?.state).toBe('resolving_conflicts');

    // 4. Required check passing on GitHub test-merge commit -> resolves and records testMergeSha
    const f4 = fixture();
    f4.store.transition(f4.run.id, ['planning'], 'resolving_conflicts');
    f4.seedPull({
      headSha: resolvedSha1,
      baseSha: baseSha2,
      mergeCommitSha: testMergeSha,
      mergeable: true,
      mergeableState: 'clean',
    });
    f4.store.startConflictStage(f4.run.id, resolvedSha1);
    f4.store.updateConflictStage(f4.run.id, {
      attempts: 1, expectedBaseSha: baseSha2, manualRecheck: true,
    });
    f4.fakePorts.state.branchHeads.set('main', baseSha2);
    f4.requiredChecksByBranch.set('main', [{ context: 'ci/merge', appId: null }]);
    f4.fakePorts.state.checkRuns.set(resolvedSha1, []);
    f4.fakePorts.state.checkRuns.set(testMergeSha, [
      { name: 'ci/merge', status: 'completed', conclusion: 'success', url: null, appId: 1 },
    ]);
    f4.fakePorts.state.files.set(resolvedSha1, new Map());
    f4.fakePorts.state.files.set(baseSha2, new Map());
    f4.fakePorts.state.files.set(testMergeSha, new Map());
    f4.fakePorts.state.ancestry.set(testMergeSha, new Set([resolvedSha1, baseSha2]));
    await factoryConflicts(f4.ctx());
    expect(f4.store.run(f4.run.id)?.state).toBe('ready_for_review');
    expect(f4.store.conflictStage(f4.run.id)?.testMergeSha).toBe(testMergeSha);
    expect(f4.store.conflictStage(f4.run.id)?.testMergeBaseSha).toBe(baseSha2);
  });

  it('adopts owner-guided retry_conflicts attempt, passes ownerGuidance, and fails immediately on error', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f.store.startConflictStage(f.run.id, pull.headSha);
    f.store.addConflictAttempt({
      runId: f.run.id,
      trigger: 'owner',
      guidance: 'Keep the streaming API signature from main.',
      mergerModel: 'auto',
      expectedBaseSha: null,
      expectedHeadSha: pull.headSha,
    });
    vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2,
      headSha: headSha1,
      behindCount: 1,
      hasConflicts: true,
      conflictedFiles: ['src/app.ts'],
    });

    await factoryConflicts(f.ctx());

    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]!.prompt).toContain('<untrusted-data source="owner-guidance">');
    expect(f.launched[0]!.prompt).toContain('Keep the streaming API signature from main.');
    expect(f.store.conflictAttempts(f.run.id)).toHaveLength(1);
    expect(f.store.conflictAttempts(f.run.id)[0]?.trigger).toBe('owner');
    expect(f.store.conflictAttempts(f.run.id)[0]?.state).toBe('running');

    // Even with remaining maxAttempts (3), a failed owner attempt immediately fails to needs_attention
    const resolver = f.store.activeSession(f.run.id, 'resolver', null)!;
    f.liveSessions.delete(resolver.id);
    f.store.updateLocalTurn(resolver.id, {
      status: 'failed',
      errorCode: 'LOCAL_SESSION_FAILED',
      errorNote: 'Resolver crashed.',
      endedAt: f.clock.now,
    });
    await factoryConflicts(f.ctx());

    expect(f.store.run(f.run.id)?.state).toBe('needs_attention');
    expect(f.store.run(f.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_FAILED');
    expect(f.store.conflictAttempts(f.run.id)[0]?.outcome).toBe('failed');
  });

  it('guards session launch, workspace busy state, and enqueue against concurrent Stop', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f.store.startConflictStage(f.run.id, pull.headSha);
    vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2,
      headSha: headSha1,
      behindCount: 1,
      hasConflicts: true,
      conflictedFiles: ['src/app.ts'],
    });
    vi.mocked(f.workspace.startConflictMerge).mockImplementation(async () => {
      // Concurrent Stop lands while startConflictMerge is running
      f.store.transition(f.run.id, ['resolving_conflicts'], 'stopping');
      return { baseSha: baseSha2, conflictedFiles: ['src/app.ts'] };
    });

    await factoryConflicts(f.ctx());

    expect(f.store.run(f.run.id)?.state).toBe('stopping');
    expect(f.store.activeSession(f.run.id, 'resolver', null)).toBeUndefined();
    expect(f.store.workspace(f.run.id)?.state).not.toBe('busy');
    expect(f.supervisor.enqueue).not.toHaveBeenCalled();
    expect(f.workspace.abortMergeIfActive).toHaveBeenCalled();
  });

  it('handles push_branch failure and settled PR states cleanly', async () => {
    const f1 = fixture();
    f1.store.transition(f1.run.id, ['planning'], 'resolving_conflicts');
    const pull = f1.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f1.store.startConflictStage(f1.run.id, pull.headSha);
    f1.store.updateConflictStage(f1.run.id, { attempts: 1, maxAttempts: 1, expectedBaseSha: baseSha2 });
    const session = f1.store.addSession({
      runId: f1.run.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'factory_managed',
      model: 'gpt-5',
      modelSource: 'configured',
      reasoningEffort: 'high',
      sessionId: null,
      headSha: headSha1,
      pendingTurnId: 'resolve_conflicts',
    });
    f1.store.addLocalTurn({
      sessionRowId: session.id,
      runId: f1.run.id,
      passKind: 'resolve_conflicts',
      baseSha: headSha1,
    });
    f1.store.updateLocalTurn(session.id, {
      status: 'completed',
      resultSha: resolvedSha2,
      endedAt: f1.clock.now,
    });
    vi.mocked(f1.workspace.push).mockRejectedValue(new ApiFailure('INVALID_REQUEST'));

    await factoryConflicts(f1.ctx());

    expect(f1.store.activeSession(f1.run.id, 'resolver', null)).toBeUndefined();
    expect(f1.store.run(f1.run.id)?.state).toBe('needs_attention');
    expect(f1.store.run(f1.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_FAILED');

    // Merged PR concludes open attempt as resolved
    const f2 = fixture();
    f2.store.transition(f2.run.id, ['planning'], 'resolving_conflicts');
    const p2 = f2.seedPull({ state: 'closed', merged: true });
    f2.store.startConflictStage(f2.run.id, p2.headSha);
    const a2 = f2.store.addConflictAttempt({
      runId: f2.run.id, trigger: 'automatic', guidance: null, mergerModel: 'gpt-5',
      expectedBaseSha: baseSha2, expectedHeadSha: p2.headSha,
    });
    f2.store.updateConflictAttempt(f2.run.id, a2.attempt, { state: 'running' });

    await factoryConflicts(f2.ctx());

    expect(f2.store.run(f2.run.id)?.state).toBe('completed');
    expect(f2.store.conflictAttempts(f2.run.id)[0]?.outcome).toBe('resolved');

    // Closed unmerged PR concludes open attempt as failed (PULL_CLOSED)
    const f3 = fixture();
    f3.store.transition(f3.run.id, ['planning'], 'resolving_conflicts');
    const p3 = f3.seedPull({ state: 'closed', merged: false });
    f3.store.startConflictStage(f3.run.id, p3.headSha);
    const a3 = f3.store.addConflictAttempt({
      runId: f3.run.id, trigger: 'automatic', guidance: null, mergerModel: 'gpt-5',
      expectedBaseSha: baseSha2, expectedHeadSha: p3.headSha,
    });
    f3.store.updateConflictAttempt(f3.run.id, a3.attempt, { state: 'running' });

    await factoryConflicts(f3.ctx());

    expect(f3.store.run(f3.run.id)?.attentionCode).toBe('PULL_CLOSED');
    expect(f3.store.conflictAttempts(f3.run.id)[0]?.problemCode).toBe('PULL_CLOSED');
  });

  it('fails cleanly when renderLocalInstruction returns ok: false', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f.store.startConflictStage(f.run.id, pull.headSha);
    vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2, headSha: headSha1, behindCount: 1, hasConflicts: true, conflictedFiles: ['src/app.ts'],
    });
    vi.spyOn(localInstructions, 'renderLocalInstruction').mockReturnValue({
      ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes: 300_000, limit: 262_144,
    });

    await factoryConflicts(f.ctx());

    expect(f.workspace.abortMergeIfActive).toHaveBeenCalled();
    expect(f.store.run(f.run.id)?.state).toBe('needs_attention');
    expect(f.store.run(f.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_FAILED');
  });
});

describe('recoverFactoryVisual', () => {
  it('rejects working-tree edits outside visual staging before publishing any screenshots', async () => {
    const f = fixture();
    f.store.block(f.run.id, 'needs_attention', visualEvidenceAttention);
    f.seedPull({ files: [{ path: 'src/web/Modal.svelte', previousPath: null }] });
    await recoverFactoryVisual(f.ctx());
    const active = f.store.activeSession(f.run.id, 'resolver', null)!;
    f.store.updateLocalTurn(active.id, { status: 'completed' });
    const publish = vi.spyOn(visualEvidence, 'publishStagedVisualEvidence');
    await recoverFactoryVisual(f.ctx());
    expect(publish).not.toHaveBeenCalled();
    expect(f.store.scopeHold(f.run.id)).toMatchObject({ pass: 'fix_visual_evidence', paths: ['src/app.ts'] });
    expect(f.store.run(f.run.id)?.attentionCode).toBe('PHASE_SCOPE_INVALID');
    expect(f.store.activeSession(f.run.id, 'resolver', null)).toBeUndefined();
    await recheckScope(f.ctx().phaseCtx, f.store.scopeHold(f.run.id)!);
    expect(f.store.run(f.run.id)?.attentionCode).toBe(visualEvidenceAttention);
  });

  it.each(['before', 'after', 'forbidden'] as const)('will not resume visual work from a moved or unverified head (%s)', async (mode) => {
    const f = fixture();
    f.store.block(f.run.id, 'needs_attention', visualEvidenceAttention);
    const pull = f.seedPull({ files: [{ path: 'src/web/Modal.svelte', previousPath: null }] });
    await recoverFactoryVisual(f.ctx());
    const active = f.store.activeSession(f.run.id, 'resolver', null)!;
    f.store.updateLocalTurn(active.id, { status: 'completed' });
    const move = () => f.updatePullState(pull.number, { headSha: 'e'.repeat(40) });
    if (mode === 'before') move();
    vi.mocked(f.workspace.validateChanges).mockResolvedValueOnce(mode === 'forbidden'
      ? { ok: false, code: 'WORKSPACE_ESCAPE', paths: ['unsafe'] }
      : { ok: true, files: [] });
    const publish = vi.spyOn(visualEvidence, 'publishStagedVisualEvidence').mockImplementationOnce(async () => {
      move();
      return { status: 'none' };
    });
    await recoverFactoryVisual(f.ctx());
    expect(publish).toHaveBeenCalledTimes(mode === 'after' ? 1 : 0);
    expect(f.store.scopeHold(f.run.id)).toMatchObject({
      pass: 'fix_visual_evidence', startSha: headSha1,
      observedHeadSha: mode === 'forbidden' ? headSha1 : 'e'.repeat(40),
    });
    expect(f.store.run(f.run.id)?.state).toBe('needs_attention');
    expect(f.store.activeSession(f.run.id, 'resolver', null)).toBeUndefined();
    publish.mockRestore();
  });

  it('runs full local fix_visual_evidence cycle, publishes staged screenshots, resets workspace, and resumes to working', async () => {
    const root = resolve(`.test-visual-ws-${Date.now()}`);
    tempDirs.push(root);
    const f = fixture({ workspacesRoot: root });
    f.store.transition(f.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing screenshots.',
    });
    const pull = f.seedPull({
      body: 'Closes #42\n\n## Summary\n\nUI tweak.',
      files: [{ path: 'src/web/Modal.svelte', previousPath: null }],
    });

    // Tick 1: launches fix_visual_evidence resolver session
    await recoverFactoryVisual(f.ctx());

    const resolver = f.store.activeSession(f.run.id, 'resolver', null);
    expect(resolver).toBeDefined();
    expect(resolver?.workMode).toBe('factory_managed');
    expect(resolver?.model).toBe('gpt-5');
    expect(resolver?.pendingTurnId).toBe('fix_visual_evidence');
    expect(f.store.localTurn(resolver!.id)?.passKind).toBe('fix_visual_evidence');
    expect(f.store.workspace(f.run.id)?.state).toBe('busy');
    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]!.prompt).not.toContain('@copilot');
    expect(f.launched[0]!.passKind).toBe('fix_visual_evidence');

    // Tick 2: still running -> waits
    f.store.updateLocalTurn(resolver!.id, { status: 'running', startedAt: f.clock.now });
    await recoverFactoryVisual(f.ctx());
    expect(f.store.run(f.run.id)?.state).toBe('needs_attention');

    // Tick 3: session stages real manifest + PNGs and completes
    const stagingDir = join(f.wsFullPath, visualEvidenceStagingDir);
    await mkdir(stagingDir, { recursive: true });
    await writeFile(join(stagingDir, 'before.png'), validPng);
    await writeFile(join(stagingDir, 'after.png'), validPng);
    await writeFile(
      join(stagingDir, 'manifest.json'),
      JSON.stringify({
        before: { path: 'before.png', alt: 'Before: modal layout' },
        after: { path: 'after.png', alt: 'After: updated modal layout' },
      }),
    );
    f.liveSessions.delete(resolver!.id);
    f.store.updateLocalTurn(resolver!.id, { status: 'completed', endedAt: f.clock.now });
    vi.mocked(f.workspace.validateChanges).mockResolvedValueOnce({
      ok: true, files: [{ path: `${visualEvidenceStagingDir}/manifest.json`, previousPath: null }],
    });

    await recoverFactoryVisual(f.ctx());

    expect(f.workspace.resetToHead).toHaveBeenCalledWith(f.wsFullPath, headSha1, undefined);
    expect(f.store.activeSession(f.run.id, 'resolver', null)).toBeUndefined();
    expect(f.store.run(f.run.id)?.state).toBe('working');
    expect(f.store.run(f.run.id)?.attentionCode).toBeNull();
    expect(f.store.conflictStage(f.run.id)?.manualRecheck).toBe(true);
    expect(f.store.workspace(f.run.id)?.state).toBe('ready');
    expect(f.fakePorts.state.pulls.find((p) => p.number === pull.number)?.body).toContain('## Before and after');
    expect(f.store.activity(f.run.id, 10).map((a) => a.label)).toContain('Visual evidence rechecked');
  });

  it('resumes to working immediately when visualEvidenceEnabled is false and retires active visual resolver', async () => {
    const f = fixture({ visualEvidenceEnabled: false });
    f.store.transition(f.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing screenshots.',
    });
    const pull = f.seedPull();
    const active = f.store.addSession({
      runId: f.run.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'factory_managed',
      model: 'gpt-5',
      modelSource: 'configured',
      reasoningEffort: 'high',
      sessionId: null,
      headSha: pull.headSha,
      pendingTurnId: 'fix_visual_evidence',
    });
    f.store.addLocalTurn({
      sessionRowId: active.id,
      runId: f.run.id,
      passKind: 'fix_visual_evidence',
      baseSha: pull.headSha,
    });

    await recoverFactoryVisual(f.ctx());

    expect(f.store.activeSession(f.run.id, 'resolver', null)).toBeUndefined();
    expect(f.supervisor.abortForRun).toHaveBeenCalledWith(f.run.id);
    expect(f.store.run(f.run.id)?.state).toBe('working');
    expect(f.store.conflictStage(f.run.id)?.manualRecheck).toBe(true);
    expect(f.store.activity(f.run.id, 10).map((a) => a.label)).toContain(
      'Visual evidence check disabled',
    );
  });

  it('holds VISUAL_EVIDENCE_INVALID when visualUploader (artifact branch) is unavailable', async () => {
    const f = fixture({ visualUploader: null });
    f.store.transition(f.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Initial hold.',
    });
    f.seedPull({
      body: 'Closes #42\n\nNo screenshots.',
      files: [{ path: 'src/web/Card.svelte', previousPath: null }],
    });

    await recoverFactoryVisual(f.ctx());

    expect(f.supervisor.enqueue).not.toHaveBeenCalled();
    expect(f.store.run(f.run.id)?.state).toBe('needs_attention');
    expect(f.store.run(f.run.id)?.attentionCode).toBe(visualEvidenceAttention);
    expect(f.store.run(f.run.id)?.attentionNote).toContain('uploader is unavailable');
    expect(f.store.workspace(f.run.id)?.state).toBe('retained');
  });

  it('does not re-launch a second automatic fix_visual_evidence session for the same headSha, but honors a queued retry session', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Initial hold.',
    });
    const pull = f.seedPull({
      body: 'Closes #42\n\nStill no screenshots.',
      files: [{ path: 'src/web/Card.svelte', previousPath: null }],
    });

    // Prior retired fix_visual_evidence session on same headSha
    const prior = f.store.addSession({
      runId: f.run.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'factory_managed',
      model: 'gpt-5',
      modelSource: 'configured',
      reasoningEffort: 'high',
      sessionId: null,
      headSha: pull.headSha,
      pendingTurnId: 'fix_visual_evidence',
    });
    f.store.addLocalTurn({
      sessionRowId: prior.id,
      runId: f.run.id,
      passKind: 'fix_visual_evidence',
      baseSha: pull.headSha,
    });
    f.store.updateLocalTurn(prior.id, { status: 'completed', endedAt: f.clock.now });
    f.store.updateSession(prior.id, { active: false, pendingTurnId: null });

    await recoverFactoryVisual(f.ctx());
    expect(f.supervisor.enqueue).not.toHaveBeenCalled();
    expect(f.store.run(f.run.id)?.state).toBe('needs_attention');

    // Now simulate commands.ts queueing an owner retry session
    f.store.addSession({
      runId: f.run.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'factory_managed',
      model: 'auto',
      reasoningEffort: null,
      sessionId: null,
      headSha: pull.headSha,
      pendingTurnId: `${visualEvidenceSubjectPrefix(pull.number)}2`,
    });

    await recoverFactoryVisual(f.ctx());
    expect(f.launched).toHaveLength(1);
    const active = f.store.activeSession(f.run.id, 'resolver', null)!;
    expect(active.pendingTurnId).toBe('fix_visual_evidence');
    expect(active.model).toBe('gpt-5');
    expect(f.store.localTurn(active.id)?.passKind).toBe('fix_visual_evidence');
  });

  it('handles active visual resolver failures, interruptions, missing staged output, and concurrent Stop', async () => {
    // 1. Failed visual resolver
    const f1 = fixture();
    f1.store.transition(f1.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing screenshots.',
    });
    f1.seedPull({
      body: 'No screenshots.',
      files: [{ path: 'src/web/App.svelte', previousPath: null }],
    });
    await recoverFactoryVisual(f1.ctx());
    const s1 = f1.store.activeSession(f1.run.id, 'resolver', null)!;
    f1.liveSessions.delete(s1.id);
    f1.store.updateLocalTurn(s1.id, { status: 'failed', errorCode: 'LOCAL_SESSION_FAILED', endedAt: f1.clock.now });

    await recoverFactoryVisual(f1.ctx());
    expect(f1.store.activeSession(f1.run.id, 'resolver', null)).toBeUndefined();
    expect(f1.store.run(f1.run.id)?.attentionCode).toBe(visualEvidenceAttention);
    expect(f1.store.run(f1.run.id)?.attentionNote).toContain('Copilot failed to add visual evidence');
    expect(f1.store.workspace(f1.run.id)?.state).toBe('retained');

    // 2. Interrupted visual resolver
    const f2 = fixture();
    f2.store.transition(f2.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing screenshots.',
    });
    f2.seedPull({
      body: 'No screenshots.',
      files: [{ path: 'src/web/App.svelte', previousPath: null }],
    });
    await recoverFactoryVisual(f2.ctx());
    const s2 = f2.store.activeSession(f2.run.id, 'resolver', null)!;
    f2.liveSessions.delete(s2.id); // interrupted while queued

    await recoverFactoryVisual(f2.ctx());
    expect(f2.workspace.resetToHead).toHaveBeenCalledWith(f2.wsFullPath, headSha1, undefined);
    expect(f2.store.localTurn(s2.id)?.errorCode).toBe('LOCAL_SESSION_INTERRUPTED');
    expect(f2.store.activeSession(f2.run.id, 'resolver', null)).toBeUndefined();
    expect(f2.store.run(f2.run.id)?.attentionCode).toBe(visualEvidenceAttention);

    // 3. Completed visual resolver with no staged files -> holds with clear note
    const root3 = resolve(`.test-visual-empty-${Date.now()}`);
    tempDirs.push(root3);
    const f3 = fixture({ workspacesRoot: root3 });
    await mkdir(f3.wsFullPath, { recursive: true });
    f3.store.transition(f3.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing screenshots.',
    });
    f3.seedPull({
      body: 'No screenshots.',
      files: [{ path: 'src/web/App.svelte', previousPath: null }],
    });
    await recoverFactoryVisual(f3.ctx());
    const s3 = f3.store.activeSession(f3.run.id, 'resolver', null)!;
    f3.liveSessions.delete(s3.id);
    f3.store.updateLocalTurn(s3.id, { status: 'completed', endedAt: f3.clock.now });

    vi.mocked(f3.workspace.validateChanges).mockResolvedValueOnce({ ok: true, files: [] });
    await recoverFactoryVisual(f3.ctx());
    expect(f3.store.activeSession(f3.run.id, 'resolver', null)).toBeUndefined();
    expect(f3.store.run(f3.run.id)?.attentionCode).toBe(visualEvidenceAttention);
    expect(f3.store.run(f3.run.id)?.attentionNote).toContain('without valid before/after screenshots');

    // 4. Concurrent Stop during ensureWorkspace prevents launch
    const f4 = fixture();
    f4.store.transition(f4.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing screenshots.',
    });
    f4.seedPull({
      body: 'No screenshots.',
      files: [{ path: 'src/web/App.svelte', previousPath: null }],
    });
    vi.mocked(f4.workspace.ensureWorkspace).mockImplementation(async () => {
      f4.store.transition(f4.run.id, ['needs_attention'], 'stopping');
      return {
        workspacePath: f4.wsFullPath,
        relativePath: f4.run.id,
        baseSha: fakeBaseMainSha,
        headSha: headSha1,
        diverged: false,
      };
    });

    await recoverFactoryVisual(f4.ctx());
    expect(f4.store.run(f4.run.id)?.state).toBe('stopping');
    expect(f4.store.activeSession(f4.run.id, 'resolver', null)).toBeUndefined();
    expect(f4.supervisor.enqueue).not.toHaveBeenCalled();
  });

  it('resumes immediately when pull request already has valid screenshots on recheck', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing screenshots.',
    });
    f.seedPull({
      body: [
        'Closes #42',
        '',
        '## Before and after',
        '',
        '### Before',
        '![Before: old modal](https://example.com/before.png)',
        '',
        '### After',
        '![After: new modal](https://example.com/after.png)',
      ].join('\n'),
      files: [{ path: 'src/web/Modal.svelte', previousPath: null }],
    });

    await recoverFactoryVisual(f.ctx());

    expect(f.supervisor.enqueue).not.toHaveBeenCalled();
    expect(f.store.run(f.run.id)?.state).toBe('working');
    expect(f.store.activity(f.run.id, 10).map((a) => a.label)).toContain('Visual evidence rechecked');
  });

  it('covers visual recovery edge cases: closed PR, non-waiting state, diverged workspace, oversized prompt, pending/failed publish, missing workspace, and already-valid queued retry', async () => {
    // 1. Non-open PR or non-visual-waiting state returns early
    const f0 = fixture();
    f0.store.transition(f0.run.id, ['planning'], 'working');
    f0.seedPull();
    await recoverFactoryVisual(f0.ctx());
    expect(f0.supervisor.enqueue).not.toHaveBeenCalled();

    const fClosed = fixture();
    fClosed.store.transition(fClosed.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing.',
    });
    fClosed.seedPull({ state: 'closed', merged: false });
    await recoverFactoryVisual(fClosed.ctx());
    expect(fClosed.store.run(fClosed.run.id)?.attentionCode).toBe('PULL_CLOSED');

    // 2. Queued retry when screenshots already appeared resumes immediately
    const fRetryValid = fixture();
    fRetryValid.store.transition(fRetryValid.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing.',
    });
    const pValid = fRetryValid.seedPull({
      body: '## Before and after\n\n### Before\n![Before: old](https://example.com/b.png)\n\n### After\n![After: new](https://example.com/a.png)',
      files: [{ path: 'src/web/App.svelte', previousPath: null }],
    });
    fRetryValid.store.addSession({
      runId: fRetryValid.run.id, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'auto', reasoningEffort: null, sessionId: null, headSha: pValid.headSha,
      pendingTurnId: `${visualEvidenceSubjectPrefix(pValid.number)}2`,
    });
    await recoverFactoryVisual(fRetryValid.ctx());
    expect(fRetryValid.store.activeSession(fRetryValid.run.id, 'resolver', null)).toBeUndefined();
    expect(fRetryValid.store.run(fRetryValid.run.id)?.state).toBe('working');

    // 3. Diverged workspace in launchVisualFix holds VISUAL_EVIDENCE_INVALID
    const fDiv = fixture();
    fDiv.store.transition(fDiv.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention, attentionNote: 'Initial.',
    });
    fDiv.seedPull({ body: 'No screenshots.', files: [{ path: 'src/web/App.svelte', previousPath: null }] });
    vi.mocked(fDiv.workspace.ensureWorkspace).mockResolvedValue({
      workspacePath: fDiv.wsFullPath, relativePath: fDiv.run.id,
      baseSha: fakeBaseMainSha, headSha: headSha1, diverged: true,
    });
    await recoverFactoryVisual(fDiv.ctx());
    expect(fDiv.store.run(fDiv.run.id)?.attentionNote).toContain('diverged');
    expect(fDiv.store.workspace(fDiv.run.id)?.state).toBe('retained');

    // 4. Oversized renderLocalInstruction in launchVisualFix holds cleanly
    const fBig = fixture();
    fBig.store.transition(fBig.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention, attentionNote: 'Initial.',
    });
    fBig.seedPull({ body: 'No screenshots.', files: [{ path: 'src/web/App.svelte', previousPath: null }] });
    vi.spyOn(localInstructions, 'renderLocalInstruction').mockReturnValueOnce({
      ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes: 300_000, limit: 262_144,
    });
    await recoverFactoryVisual(fBig.ctx());
    expect(fBig.store.run(fBig.run.id)?.attentionNote).toContain('Could not request Copilot automatically');

    // 5. Completed visual resolver with pending publish waits; failed publish holds reason; PR closed settles
    const fPub = fixture();
    fPub.store.transition(fPub.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention, attentionNote: 'Initial.',
    });
    fPub.seedPull({ body: 'No screenshots.', files: [{ path: 'src/web/App.svelte', previousPath: null }] });
    await recoverFactoryVisual(fPub.ctx());
    const sPub = fPub.store.activeSession(fPub.run.id, 'resolver', null)!;
    fPub.liveSessions.delete(sPub.id);
    fPub.store.updateLocalTurn(sPub.id, { status: 'completed', endedAt: fPub.clock.now });
    vi.mocked(fPub.workspace.validateChanges).mockResolvedValue({ ok: true, files: [] });

    const publishSpy = vi.spyOn(visualEvidence, 'publishStagedVisualEvidence')
      .mockResolvedValueOnce({ status: 'pending' });
    await recoverFactoryVisual(fPub.ctx());
    expect(fPub.store.activeSession(fPub.run.id, 'resolver', null)).toBeDefined();

    publishSpy.mockResolvedValueOnce({ status: 'failed', reason: 'Upload refused by artifact branch.' });
    await recoverFactoryVisual(fPub.ctx());
    expect(fPub.store.activeSession(fPub.run.id, 'resolver', null)).toBeUndefined();
    expect(fPub.store.run(fPub.run.id)?.attentionNote).toContain('Upload refused by artifact branch.');

    // 6. Completed visual resolver when PR closed before re-fetch
    const fCloseMid = fixture();
    fCloseMid.store.transition(fCloseMid.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention, attentionNote: 'Initial.',
    });
    const pCloseMid = fCloseMid.seedPull({ body: 'No screenshots.', files: [{ path: 'src/web/App.svelte', previousPath: null }] });
    await recoverFactoryVisual(fCloseMid.ctx());
    const sCloseMid = fCloseMid.store.activeSession(fCloseMid.run.id, 'resolver', null)!;
    fCloseMid.liveSessions.delete(sCloseMid.id);
    fCloseMid.store.updateLocalTurn(sCloseMid.id, { status: 'completed', endedAt: fCloseMid.clock.now });
    vi.mocked(fCloseMid.workspace.validateChanges).mockResolvedValueOnce({ ok: true, files: [] });
    publishSpy.mockResolvedValueOnce({ status: 'none' });
    vi.mocked(fCloseMid.workspace.resetToHead).mockImplementationOnce(async () => {
      fCloseMid.updatePullState(pCloseMid.number, { state: 'closed', merged: false });
    });
    await recoverFactoryVisual(fCloseMid.ctx());
    expect(fCloseMid.store.activeSession(fCloseMid.run.id, 'resolver', null)).toBeUndefined();
    expect(fCloseMid.store.run(fCloseMid.run.id)?.attentionCode).toBe('PULL_CLOSED');

    // 7. Completed visual resolver with missing workspace
    const fNoWs = fixture({ withWorkspace: false });
    fNoWs.store.transition(fNoWs.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention, attentionNote: 'Initial.',
    });
    const pNoWs = fNoWs.seedPull({ body: 'No screenshots.', files: [{ path: 'src/web/App.svelte', previousPath: null }] });
    const sNoWs = fNoWs.store.addSession({
      runId: fNoWs.run.id, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'gpt-5', modelSource: 'configured', reasoningEffort: 'high', sessionId: null,
      headSha: pNoWs.headSha, pendingTurnId: 'fix_visual_evidence',
    });
    fNoWs.store.addLocalTurn({
      sessionRowId: sNoWs.id, runId: fNoWs.run.id, passKind: 'fix_visual_evidence', baseSha: pNoWs.headSha,
    });
    fNoWs.store.updateLocalTurn(sNoWs.id, { status: 'completed', endedAt: fNoWs.clock.now });
    await recoverFactoryVisual(fNoWs.ctx());
    expect(fNoWs.store.run(fNoWs.run.id)?.attentionNote).toContain('workspace record is missing');

    // 8. Failed visual resolver when screenshots became valid meanwhile resumes
    const fHeal = fixture();
    fHeal.store.transition(fHeal.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention, attentionNote: 'Initial.',
    });
    const pHeal = fHeal.seedPull({ body: 'No screenshots.', files: [{ path: 'src/web/App.svelte', previousPath: null }] });
    await recoverFactoryVisual(fHeal.ctx());
    const sHeal = fHeal.store.activeSession(fHeal.run.id, 'resolver', null)!;
    fHeal.liveSessions.delete(sHeal.id);
    fHeal.store.updateLocalTurn(sHeal.id, { status: 'failed', endedAt: fHeal.clock.now });
    fHeal.updatePullState(pHeal.number, {
      body: '## Before and after\n\n### Before\n![Before: old](https://example.com/b.png)\n\n### After\n![After: new](https://example.com/a.png)',
    });
    await recoverFactoryVisual(fHeal.ctx());
    expect(fHeal.store.run(fHeal.run.id)?.state).toBe('working');
  });
});

describe('factoryConflicts additional validation & edge cases', () => {
  it('covers checksReady branches: auto-approved held run, appId/status required checks, base_missing, test-merge failure/blocked/uncovered pending', async () => {
    // 1. Auto-approved held run (no workflow files touched) returns pending
    const f1 = fixture();
    f1.store.transition(f1.run.id, ['planning'], 'resolving_conflicts');
    const p1 = f1.seedPull({ headSha: resolvedSha1, mergeable: true, mergeableState: 'clean' });
    f1.store.startConflictStage(f1.run.id, resolvedSha1);
    f1.store.updateConflictStage(f1.run.id, { attempts: 1, expectedBaseSha: baseSha2, manualRecheck: true });
    f1.fakePorts.state.workflowRuns.push({
      id: 'wf-auto', status: 'action_required', conclusion: null,
      event: 'pull_request', headSha: resolvedSha1, pullNumbers: [p1.number], url: null,
    });
    await factoryConflicts(f1.ctx());
    expect(f1.store.run(f1.run.id)?.state).toBe('resolving_conflicts');

    // 2. Missing base branch -> CONFLICT_BASE_NOT_CONTAINED
    const f2 = fixture();
    f2.store.transition(f2.run.id, ['planning'], 'resolving_conflicts');
    f2.seedPull({ headSha: resolvedSha1, mergeable: true, mergeableState: 'clean' });
    f2.store.startConflictStage(f2.run.id, resolvedSha1);
    f2.store.updateConflictStage(f2.run.id, { attempts: 1, expectedBaseSha: baseSha2, manualRecheck: true });
    f2.fakePorts.state.branchHeads.delete('main');
    await factoryConflicts(f2.ctx());
    expect(f2.store.run(f2.run.id)?.attentionCode).toBe('CONFLICT_BASE_NOT_CONTAINED');

    // 3. Required check satisfied via appId + commit status, plus missing required check pending
    const f3 = fixture();
    f3.store.transition(f3.run.id, ['planning'], 'resolving_conflicts');
    f3.seedPull({ headSha: resolvedSha1, mergeable: true, mergeableState: 'clean' });
    f3.store.startConflictStage(f3.run.id, resolvedSha1);
    f3.store.updateConflictStage(f3.run.id, { attempts: 0, manualRecheck: true });
    f3.requiredChecksByBranch.set('main', [
      { context: 'ci/app', appId: 42 },
      { context: 'ci/status', appId: null },
    ]);
    // Initially missing -> stays resolving_conflicts
    await factoryConflicts(f3.ctx());
    expect(f3.store.run(f3.run.id)?.state).toBe('resolving_conflicts');

    // Now both satisfy -> Conflict validation refreshed
    f3.fakePorts.state.checkRuns.set(resolvedSha1, [
      { name: 'ci/app', status: 'completed', conclusion: 'success', url: null, appId: 42 },
    ]);
    f3.fakePorts.state.statuses.set(resolvedSha1, [
      { context: 'ci/status', state: 'success', url: null },
    ]);
    await factoryConflicts(f3.ctx());
    expect(f3.store.run(f3.run.id)?.state).toBe('ready_for_review');
    expect(f3.store.conflictStage(f3.run.id)?.outcome).toBe('skipped');
    expect(f3.store.activity(f3.run.id, 10).map((a) => a.label)).toContain('Conflict validation refreshed');

    // 4. Test-merge checks failed -> CONFLICT_CHECKS_FAILED; test-merge checks blocked -> CONFLICT_CHECKS_BLOCKED; uncovered pending -> pending
    const f4 = fixture();
    f4.store.transition(f4.run.id, ['planning'], 'resolving_conflicts');
    f4.seedPull({
      headSha: resolvedSha1, baseSha: baseSha2, mergeCommitSha: testMergeSha,
      mergeable: true, mergeableState: 'clean',
    });
    f4.store.startConflictStage(f4.run.id, resolvedSha1);
    f4.store.updateConflictStage(f4.run.id, { attempts: 1, maxAttempts: 1, expectedBaseSha: baseSha2, manualRecheck: true });
    f4.fakePorts.state.branchHeads.set('main', baseSha2);
    f4.requiredChecksByBranch.set('main', [{ context: 'ci/merge', appId: null }]);
    f4.fakePorts.state.files.set(resolvedSha1, new Map());
    f4.fakePorts.state.files.set(baseSha2, new Map());
    f4.fakePorts.state.files.set(testMergeSha, new Map());
    f4.fakePorts.state.ancestry.set(testMergeSha, new Set([resolvedSha1, baseSha2]));
    f4.fakePorts.state.checkRuns.set(resolvedSha1, [
      { name: 'ci/merge', status: 'in_progress', conclusion: null, url: null, appId: 1 },
    ]);
    f4.fakePorts.state.statuses.set(resolvedSha1, [
      { context: 'other/pending', state: 'pending', url: null },
    ]);
    f4.fakePorts.state.checkRuns.set(testMergeSha, [
      { name: 'ci/merge', status: 'completed', conclusion: 'success', url: null, appId: 1 },
    ]);
    // Uncovered pending status keeps it pending
    await factoryConflicts(f4.ctx());
    expect(f4.store.run(f4.run.id)?.state).toBe('resolving_conflicts');

    // Held workflow run on test-merge commit -> CONFLICT_CHECKS_BLOCKED
    f4.fakePorts.state.workflowRuns.push({
      id: 'wf-tm', status: 'action_required', conclusion: null,
      event: 'pull_request', headSha: testMergeSha, pullNumbers: [101], url: null,
    });
    await factoryConflicts(f4.ctx());
    expect(f4.store.run(f4.run.id)?.attentionCode).toBe('CONFLICT_CHECKS_BLOCKED');

    // Test-merge check failed -> CONFLICT_CHECKS_FAILED
    const f5 = fixture();
    f5.store.transition(f5.run.id, ['planning'], 'resolving_conflicts');
    f5.seedPull({
      headSha: resolvedSha1, baseSha: baseSha2, mergeCommitSha: testMergeSha,
      mergeable: true, mergeableState: 'clean',
    });
    f5.store.startConflictStage(f5.run.id, resolvedSha1);
    f5.store.updateConflictStage(f5.run.id, { attempts: 1, maxAttempts: 1, expectedBaseSha: baseSha2, manualRecheck: true });
    f5.fakePorts.state.branchHeads.set('main', baseSha2);
    f5.requiredChecksByBranch.set('main', [{ context: 'ci/merge', appId: null }]);
    f5.fakePorts.state.files.set(resolvedSha1, new Map());
    f5.fakePorts.state.files.set(baseSha2, new Map());
    f5.fakePorts.state.files.set(testMergeSha, new Map());
    f5.fakePorts.state.ancestry.set(testMergeSha, new Set([resolvedSha1, baseSha2]));
    f5.fakePorts.state.checkRuns.set(testMergeSha, [
      { name: 'ci/merge', status: 'completed', conclusion: 'failure', url: null, appId: 1 },
    ]);
    await factoryConflicts(f5.ctx());
    expect(f5.store.run(f5.run.id)?.attentionCode).toBe('CONFLICT_CHECKS_FAILED');
  });

  it('covers validateCleanPull failures, fresh pull race checks, and stage/resolver edge cases', async () => {
    // 1. Clean validation with missing base ancestry, markers present, visual failure, manualRecheck attempts=0 check failure
    const f1 = fixture();
    f1.store.transition(f1.run.id, ['planning'], 'resolving_conflicts');
    f1.seedPull({ headSha: resolvedSha1, mergeable: true, mergeableState: 'clean' });
    f1.store.startConflictStage(f1.run.id, resolvedSha1);
    f1.store.updateConflictStage(f1.run.id, { attempts: 1, maxAttempts: 1, expectedBaseSha: baseSha2, manualRecheck: true });
    vi.mocked(f1.workspace.isAncestor).mockResolvedValueOnce(false);
    await factoryConflicts(f1.ctx());
    expect(f1.store.run(f1.run.id)?.attentionCode).toBe('CONFLICT_BASE_NOT_CONTAINED');

    const f2 = fixture();
    f2.store.transition(f2.run.id, ['planning'], 'resolving_conflicts');
    f2.seedPull({ headSha: resolvedSha1, mergeable: true, mergeableState: 'clean' });
    f2.store.startConflictStage(f2.run.id, resolvedSha1);
    f2.store.updateConflictStage(f2.run.id, { attempts: 1, maxAttempts: 1, expectedBaseSha: baseSha2, manualRecheck: true });
    vi.mocked(f2.workspace.scanConflictMarkers).mockResolvedValueOnce('present');
    await factoryConflicts(f2.ctx());
    expect(f2.store.run(f2.run.id)?.attentionCode).toBe('CONFLICT_MARKERS_PRESENT');

    // 2. manualRecheck with attempts === 0 and failed check bumps attempts to 1 and clears manualRecheck
    const f3 = fixture();
    f3.store.transition(f3.run.id, ['planning'], 'resolving_conflicts');
    f3.seedPull({ headSha: resolvedSha1, mergeable: true, mergeableState: 'clean' });
    f3.store.startConflictStage(f3.run.id, resolvedSha1);
    f3.store.updateConflictStage(f3.run.id, { attempts: 0, maxAttempts: 3, manualRecheck: true });
    f3.fakePorts.state.checkRuns.set(resolvedSha1, [
      { name: 'ci/test', status: 'completed', conclusion: 'failure', url: null },
    ]);
    await factoryConflicts(f3.ctx());
    expect(f3.store.conflictStage(f3.run.id)?.attempts).toBe(1);
    expect(f3.store.conflictStage(f3.run.id)?.manualRecheck).toBe(false);

    // 3. Fresh pull changed head, became conflicted, became unsupported target, or failed visual evidence
    const f4 = fixture();
    f4.store.transition(f4.run.id, ['planning'], 'resolving_conflicts');
    const p4 = f4.seedPull({ headSha: resolvedSha1, mergeable: true, mergeableState: 'clean' });
    f4.store.startConflictStage(f4.run.id, resolvedSha1);
    f4.store.updateConflictStage(f4.run.id, { attempts: 1, maxAttempts: 2, expectedBaseSha: baseSha2, manualRecheck: true });
    let pullCalls = 0;
    const origPull = f4.host.pull;
    f4.host.pull = vi.fn(async (n: number) => {
      pullCalls += 1;
      const base = await origPull(n);
      if (pullCalls === 2) return base ? { ...base, headSha: resolvedSha2 } : null;
      return base;
    });
    await factoryConflicts(f4.ctx());
    expect(f4.store.run(f4.run.id)?.state).toBe('resolving_conflicts');

    // Fresh pull became conflicted
    pullCalls = 0;
    f4.host.pull = vi.fn(async (n: number) => {
      pullCalls += 1;
      const base = await origPull(n);
      if (pullCalls === 2) return base ? { ...base, mergeable: false, mergeableState: 'dirty' } : null;
      return base;
    });
    await factoryConflicts(f4.ctx());
    expect(f4.store.conflictStage(f4.run.id)?.manualRecheck).toBe(false);

    // Fresh pull became unsupported target
    f4.store.updateConflictStage(f4.run.id, { manualRecheck: true });
    pullCalls = 0;
    f4.host.pull = vi.fn(async (n: number) => {
      pullCalls += 1;
      const base = await origPull(n);
      if (pullCalls === 2) return base ? { ...base, baseRef: 'develop' } : null;
      return base;
    });
    await factoryConflicts(f4.ctx());
    expect(f4.store.run(f4.run.id)?.attentionCode).toBe('CONFLICT_TARGET_UNSUPPORTED');

    // Visual failure during validateCleanPull
    const fVis = fixture();
    fVis.store.transition(fVis.run.id, ['planning'], 'resolving_conflicts');
    fVis.seedPull({
      headSha: resolvedSha1, mergeable: true, mergeableState: 'clean',
      files: [{ path: 'src/web/Button.svelte', previousPath: null }],
    });
    fVis.store.startConflictStage(fVis.run.id, resolvedSha1);
    fVis.store.updateConflictStage(fVis.run.id, { attempts: 1, expectedBaseSha: baseSha2, manualRecheck: true });
    await factoryConflicts(fVis.ctx());
    expect(fVis.store.run(fVis.run.id)?.attentionCode).toBe(visualEvidenceAttention);
    expect(p4.number).toBe(101);
  });

  it('covers factoryConflicts edge cases: no PR, stopping, active-resolver timeout, missing turn/workspace, uncertain push, diverged workspace, indeterminate mergeability, manualRecheck conflicted, exhausted attempts, and timeout after merge', async () => {
    // 1. Run with no PR returns early
    const fNoPr = fixture();
    fNoPr.store.transition(fNoPr.run.id, ['planning'], 'resolving_conflicts');
    await factoryConflicts(fNoPr.ctx());
    expect(fNoPr.workspace.ensureWorkspace).not.toHaveBeenCalled();

    // 2. Stopping run returns early
    const fStop = fixture();
    fStop.store.transition(fStop.run.id, ['planning'], 'stopping');
    fStop.seedPull();
    await factoryConflicts(fStop.ctx());
    expect(fStop.workspace.ensureWorkspace).not.toHaveBeenCalled();

    // 3. Unsupported target in factoryConflicts
    const fTarget = fixture();
    fTarget.store.transition(fTarget.run.id, ['planning'], 'resolving_conflicts');
    fTarget.seedPull({ baseRef: 'release' });
    await factoryConflicts(fTarget.ctx());
    expect(fTarget.store.run(fTarget.run.id)?.attentionCode).toBe('CONFLICT_TARGET_UNSUPPORTED');

    // 4. Deadline expired with active resolver aborts supervisor
    const fExp = fixture();
    fExp.store.transition(fExp.run.id, ['planning'], 'resolving_conflicts');
    const pExp = fExp.seedPull({ mergeable: false, mergeableState: 'dirty' });
    const stageExp = fExp.store.startConflictStage(fExp.run.id, pExp.headSha);
    fExp.store.addSession({
      runId: fExp.run.id, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'gpt-5', modelSource: 'configured', reasoningEffort: 'high',
      sessionId: null, headSha: pExp.headSha, pendingTurnId: 'resolve_conflicts',
    });
    fExp.clock.now = stageExp.deadlineAt + 1;
    await factoryConflicts(fExp.ctx());
    expect(fExp.supervisor.abortForRun).toHaveBeenCalledWith(fExp.run.id);
    expect(fExp.store.run(fExp.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_TIMEOUT');

    // 5. Active resolver missing localTurn record
    const fNoTurn = fixture();
    fNoTurn.store.transition(fNoTurn.run.id, ['planning'], 'resolving_conflicts');
    const pNoTurn = fNoTurn.seedPull({ mergeable: false, mergeableState: 'dirty' });
    fNoTurn.store.startConflictStage(fNoTurn.run.id, pNoTurn.headSha);
    fNoTurn.store.updateConflictStage(fNoTurn.run.id, { attempts: 1, maxAttempts: 1 });
    fNoTurn.store.addSession({
      runId: fNoTurn.run.id, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'gpt-5', modelSource: 'configured', reasoningEffort: 'high',
      sessionId: null, headSha: pNoTurn.headSha, pendingTurnId: 'resolve_conflicts',
    });
    await factoryConflicts(fNoTurn.ctx());
    expect(fNoTurn.store.run(fNoTurn.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_FAILED');

    // 6. Active resolver completed with missing workspace
    const fNoWs = fixture({ withWorkspace: false });
    fNoWs.store.transition(fNoWs.run.id, ['planning'], 'resolving_conflicts');
    const pNoWs = fNoWs.seedPull({ mergeable: false, mergeableState: 'dirty' });
    fNoWs.store.startConflictStage(fNoWs.run.id, pNoWs.headSha);
    const sNoWs = fNoWs.store.addSession({
      runId: fNoWs.run.id, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'gpt-5', modelSource: 'configured', reasoningEffort: 'high',
      sessionId: null, headSha: pNoWs.headSha, pendingTurnId: 'resolve_conflicts',
    });
    fNoWs.store.addLocalTurn({
      sessionRowId: sNoWs.id, runId: fNoWs.run.id, passKind: 'resolve_conflicts', baseSha: pNoWs.headSha,
    });
    fNoWs.store.updateLocalTurn(sNoWs.id, { status: 'completed', endedAt: fNoWs.clock.now });
    await factoryConflicts(fNoWs.ctx());
    expect(fNoWs.store.run(fNoWs.run.id)?.attentionNote).toContain('workspace record is missing');

    // 7. Uncertain push_branch keeps resolver active without retiring
    const fUnc = fixture();
    fUnc.store.transition(fUnc.run.id, ['planning'], 'resolving_conflicts');
    const pUnc = fUnc.seedPull({ mergeable: false, mergeableState: 'dirty' });
    fUnc.store.startConflictStage(fUnc.run.id, pUnc.headSha);
    fUnc.store.updateConflictStage(fUnc.run.id, { attempts: 1, expectedBaseSha: baseSha2 });
    const sUnc = fUnc.store.addSession({
      runId: fUnc.run.id, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'gpt-5', modelSource: 'configured', reasoningEffort: 'high',
      sessionId: null, headSha: pUnc.headSha, pendingTurnId: 'resolve_conflicts',
    });
    fUnc.store.addLocalTurn({
      sessionRowId: sUnc.id, runId: fUnc.run.id, passKind: 'resolve_conflicts', baseSha: pUnc.headSha,
    });
    fUnc.store.updateLocalTurn(sUnc.id, { status: 'completed', resultSha: resolvedSha1, endedAt: fUnc.clock.now });
    vi.mocked(fUnc.workspace.push).mockRejectedValue(new ApiFailure('PROVIDER_ERROR'));
    await factoryConflicts(fUnc.ctx());
    expect(fUnc.store.activeSession(fUnc.run.id, 'resolver', null)).toBeDefined();

    // 8. Diverged workspace, indeterminate mergeability, manualRecheck conflicted, exhausted attempts, and timeout after startConflictMerge
    const fDiv = fixture();
    fDiv.store.transition(fDiv.run.id, ['planning'], 'resolving_conflicts');
    fDiv.seedPull({ mergeable: false, mergeableState: 'dirty' });
    vi.mocked(fDiv.workspace.ensureWorkspace).mockResolvedValue({
      workspacePath: fDiv.wsFullPath, relativePath: fDiv.run.id,
      baseSha: fakeBaseMainSha, headSha: headSha1, diverged: true,
    });
    await factoryConflicts(fDiv.ctx());
    expect(fDiv.store.run(fDiv.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_FAILED');

    const fInd = fixture();
    fInd.store.transition(fInd.run.id, ['planning'], 'resolving_conflicts');
    fInd.seedPull({ mergeable: null, mergeableState: 'unknown' });
    await factoryConflicts(fInd.ctx());
    expect(fInd.supervisor.enqueue).not.toHaveBeenCalled();

    const fRecheckConf = fixture();
    fRecheckConf.store.transition(fRecheckConf.run.id, ['planning'], 'resolving_conflicts');
    const pRC = fRecheckConf.seedPull({ mergeable: false, mergeableState: 'dirty' });
    fRecheckConf.store.startConflictStage(fRecheckConf.run.id, pRC.headSha);
    fRecheckConf.store.updateConflictStage(fRecheckConf.run.id, { attempts: 1, maxAttempts: 1, manualRecheck: true });
    await factoryConflicts(fRecheckConf.ctx());
    expect(fRecheckConf.store.run(fRecheckConf.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_FAILED');

    const fCap = fixture();
    fCap.store.transition(fCap.run.id, ['planning'], 'resolving_conflicts');
    const pCap = fCap.seedPull({ mergeable: false, mergeableState: 'dirty' });
    fCap.store.startConflictStage(fCap.run.id, pCap.headSha);
    fCap.store.updateConflictStage(fCap.run.id, { attempts: 3, maxAttempts: 3 });
    await factoryConflicts(fCap.ctx());
    expect(fCap.store.run(fCap.run.id)?.attentionNote).toContain('attempts are exhausted');

    const fMergeTimeout = fixture();
    fMergeTimeout.store.transition(fMergeTimeout.run.id, ['planning'], 'resolving_conflicts');
    const pMT = fMergeTimeout.seedPull({ mergeable: false, mergeableState: 'dirty' });
    const sMT = fMergeTimeout.store.startConflictStage(fMergeTimeout.run.id, pMT.headSha);
    vi.mocked(fMergeTimeout.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2, headSha: headSha1, behindCount: 1, hasConflicts: true, conflictedFiles: ['src/app.ts'],
    });
    vi.mocked(fMergeTimeout.workspace.startConflictMerge).mockImplementation(async () => {
      fMergeTimeout.clock.now = sMT.deadlineAt + 10;
      return { baseSha: baseSha2, conflictedFiles: ['src/app.ts'] };
    });
    await factoryConflicts(fMergeTimeout.ctx());
    expect(fMergeTimeout.workspace.abortMergeIfActive).toHaveBeenCalled();
    expect(fMergeTimeout.store.run(fMergeTimeout.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_TIMEOUT');
  });

  it('covers remaining stop races, timeouts during checks/merge-check, missing workspace resets, and signal forwarding', async () => {
    // 1. enterFactoryConflictStage: already stopping, no workspace + AbortSignal, existing manualRecheck stage, stopping during syncBaseAndTestMerge
    const fStopEntry = fixture();
    fStopEntry.store.transition(fStopEntry.run.id, ['planning'], 'stopping');
    await enterFactoryConflictStage(fStopEntry.ctx(), fStopEntry.seedPull());
    expect(fStopEntry.workspace.ensureWorkspace).not.toHaveBeenCalled();

    const fNoWsEntry = fixture({ withWorkspace: false });
    fNoWsEntry.store.transition(fNoWsEntry.run.id, ['planning'], 'working');
    const ac = new AbortController();
    const pNoWsEntry = fNoWsEntry.seedPull({ mergeable: true, mergeableState: 'clean' });
    fNoWsEntry.store.startConflictStage(fNoWsEntry.run.id, pNoWsEntry.headSha);
    fNoWsEntry.store.updateConflictStage(fNoWsEntry.run.id, { manualRecheck: true });
    await enterFactoryConflictStage(fNoWsEntry.ctx(undefined, ac.signal), pNoWsEntry);
    expect(fNoWsEntry.store.run(fNoWsEntry.run.id)?.state).toBe('resolving_conflicts');

    const fStopSync = fixture();
    fStopSync.store.transition(fStopSync.run.id, ['planning'], 'working');
    const pStopSync = fStopSync.seedPull({ mergeable: true, mergeableState: 'clean' });
    vi.mocked(fStopSync.workspace.syncBaseAndTestMerge).mockImplementationOnce(async () => {
      fStopSync.store.transition(fStopSync.run.id, ['working'], 'stopping');
      return { baseSha: baseSha2, headSha: headSha1, behindCount: 0, hasConflicts: false, conflictedFiles: [] };
    });
    await enterFactoryConflictStage(fStopSync.ctx(), pStopSync);
    expect(fStopSync.store.run(fStopSync.run.id)?.state).toBe('stopping');

    // 2. factoryConflicts: settled PR with no attempt; clean skip with attempts=0 & manualRecheck=false; timeout during checksReady & syncBaseAndTestMerge; indeterminate fresh pull
    const fMergedNoAttempt = fixture();
    fMergedNoAttempt.store.transition(fMergedNoAttempt.run.id, ['planning'], 'resolving_conflicts');
    fMergedNoAttempt.seedPull({ state: 'closed', merged: true });
    await factoryConflicts(fMergedNoAttempt.ctx());
    expect(fMergedNoAttempt.store.run(fMergedNoAttempt.run.id)?.state).toBe('completed');

    const fSkip = fixture();
    fSkip.store.transition(fSkip.run.id, ['planning'], 'resolving_conflicts');
    fSkip.seedPull({ mergeable: true, mergeableState: 'clean' });
    await factoryConflicts(fSkip.ctx());
    expect(fSkip.store.run(fSkip.run.id)?.state).toBe('ready_for_review');
    expect(fSkip.store.activity(fSkip.run.id, 10).map((a) => a.label)).toContain(
      'Conflict resolution skipped: no merge conflicts',
    );

    const fTimeoutSync = fixture();
    fTimeoutSync.store.transition(fTimeoutSync.run.id, ['planning'], 'resolving_conflicts');
    const pTS = fTimeoutSync.seedPull({ mergeable: true, mergeableState: 'clean' });
    const stageTS = fTimeoutSync.store.startConflictStage(fTimeoutSync.run.id, pTS.headSha);
    vi.mocked(fTimeoutSync.workspace.syncBaseAndTestMerge).mockImplementationOnce(async () => {
      fTimeoutSync.clock.now = stageTS.deadlineAt + 1;
      return { baseSha: baseSha2, headSha: headSha1, behindCount: 0, hasConflicts: false, conflictedFiles: [] };
    });
    await factoryConflicts(fTimeoutSync.ctx());
    expect(fTimeoutSync.store.run(fTimeoutSync.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_TIMEOUT');

    const fTimeoutChecks = fixture();
    fTimeoutChecks.store.transition(fTimeoutChecks.run.id, ['planning'], 'resolving_conflicts');
    const pTC = fTimeoutChecks.seedPull({ mergeable: true, mergeableState: 'clean' });
    const stageTC = fTimeoutChecks.store.startConflictStage(fTimeoutChecks.run.id, pTC.headSha);
    fTimeoutChecks.host.workflowRuns = vi.fn(async () => {
      fTimeoutChecks.clock.now = stageTC.deadlineAt + 1;
      return [];
    });
    await factoryConflicts(fTimeoutChecks.ctx());
    expect(fTimeoutChecks.store.run(fTimeoutChecks.run.id)?.attentionCode).toBe('CONFLICT_RESOLUTION_TIMEOUT');

    const fIndFresh = fixture();
    fIndFresh.store.transition(fIndFresh.run.id, ['planning'], 'resolving_conflicts');
    fIndFresh.seedPull({ mergeable: true, mergeableState: 'clean' });
    const origPull = fIndFresh.host.pull;
    let calls = 0;
    fIndFresh.host.pull = vi.fn(async (n: number) => {
      calls += 1;
      const base = await origPull(n);
      return calls === 2 && base ? { ...base, mergeable: null, mergeableState: 'unknown' } : base;
    });
    await factoryConflicts(fIndFresh.ctx());
    expect(fIndFresh.store.run(fIndFresh.run.id)?.state).toBe('resolving_conflicts');

    // 3. Failed/timed_out resolver with null errorNote and no workspace, plus stop during commitAll and ensureWorkspace
    const fTimeoutNull = fixture({ withWorkspace: false });
    fTimeoutNull.store.transition(fTimeoutNull.run.id, ['planning'], 'resolving_conflicts');
    const pTN = fTimeoutNull.seedPull({ mergeable: false, mergeableState: 'dirty' });
    fTimeoutNull.store.startConflictStage(fTimeoutNull.run.id, pTN.headSha);
    fTimeoutNull.store.updateConflictStage(fTimeoutNull.run.id, { attempts: 1, maxAttempts: 1 });
    const sTN = fTimeoutNull.store.addSession({
      runId: fTimeoutNull.run.id, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'gpt-5', modelSource: 'configured', reasoningEffort: 'high',
      sessionId: null, headSha: pTN.headSha, pendingTurnId: 'resolve_conflicts',
    });
    fTimeoutNull.store.addLocalTurn({
      sessionRowId: sTN.id, runId: fTimeoutNull.run.id, passKind: 'resolve_conflicts', baseSha: pTN.headSha,
    });
    fTimeoutNull.store.updateLocalTurn(sTN.id, { status: 'timed_out', endedAt: fTimeoutNull.clock.now });
    await factoryConflicts(fTimeoutNull.ctx());
    expect(fTimeoutNull.store.run(fTimeoutNull.run.id)?.attentionNote).toContain('timed out');

    const fStopCommit = fixture();
    fStopCommit.store.transition(fStopCommit.run.id, ['planning'], 'resolving_conflicts');
    const pSC = fStopCommit.seedPull({ mergeable: false, mergeableState: 'dirty' });
    fStopCommit.store.startConflictStage(fStopCommit.run.id, pSC.headSha);
    fStopCommit.store.updateConflictStage(fStopCommit.run.id, { attempts: 1, expectedBaseSha: baseSha2 });
    const sSC = fStopCommit.store.addSession({
      runId: fStopCommit.run.id, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'gpt-5', modelSource: 'configured', reasoningEffort: 'high',
      sessionId: null, headSha: pSC.headSha, pendingTurnId: 'resolve_conflicts',
    });
    fStopCommit.store.addLocalTurn({
      sessionRowId: sSC.id, runId: fStopCommit.run.id, passKind: 'resolve_conflicts', baseSha: pSC.headSha,
    });
    fStopCommit.store.updateLocalTurn(sSC.id, { status: 'completed', endedAt: fStopCommit.clock.now });
    vi.mocked(fStopCommit.workspace.commitAll).mockImplementationOnce(async () => {
      fStopCommit.store.transition(fStopCommit.run.id, ['resolving_conflicts'], 'stopping');
      return { sha: resolvedSha1, files: [{ path: 'src/app.ts', previousPath: null }] };
    });
    await factoryConflicts(fStopCommit.ctx());
    expect(fStopCommit.workspace.push).not.toHaveBeenCalled();

    const fStopEnsure = fixture();
    fStopEnsure.store.transition(fStopEnsure.run.id, ['planning'], 'resolving_conflicts');
    fStopEnsure.seedPull({ mergeable: false, mergeableState: 'dirty' });
    vi.mocked(fStopEnsure.workspace.ensureWorkspace).mockImplementationOnce(async () => {
      fStopEnsure.store.transition(fStopEnsure.run.id, ['resolving_conflicts'], 'stopping');
      return {
        workspacePath: fStopEnsure.wsFullPath, relativePath: fStopEnsure.run.id,
        baseSha: fakeBaseMainSha, headSha: headSha1, diverged: false,
      };
    });
    await factoryConflicts(fStopEnsure.ctx());
    expect(fStopEnsure.workspace.syncBaseAndTestMerge).not.toHaveBeenCalled();

    // 4. recoverFactoryVisual: disabled without active session, queued retry with null uploader, stop during resetToHead, failed without workspace, resume without workspace
    const fDisNoSession = fixture({ visualEvidenceEnabled: false, withWorkspace: false });
    fDisNoSession.store.transition(fDisNoSession.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention, attentionNote: 'Missing.',
    });
    fDisNoSession.seedPull();
    await recoverFactoryVisual(fDisNoSession.ctx());
    expect(fDisNoSession.store.run(fDisNoSession.run.id)?.state).toBe('working');
    expect(fDisNoSession.supervisor.abortForRun).not.toHaveBeenCalled();

    const fRetryNoUp = fixture({ visualUploader: null });
    fRetryNoUp.store.transition(fRetryNoUp.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention, attentionNote: 'Missing.',
    });
    const pRNU = fRetryNoUp.seedPull({ body: 'No screenshots.', files: [{ path: 'src/web/App.svelte', previousPath: null }] });
    fRetryNoUp.store.addSession({
      runId: fRetryNoUp.run.id, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'auto', reasoningEffort: null, sessionId: null, headSha: pRNU.headSha,
      pendingTurnId: `${visualEvidenceSubjectPrefix(pRNU.number)}2`,
    });
    await recoverFactoryVisual(fRetryNoUp.ctx());
    expect(fRetryNoUp.store.activeSession(fRetryNoUp.run.id, 'resolver', null)).toBeUndefined();

    const fStopReset = fixture();
    fStopReset.store.transition(fStopReset.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention, attentionNote: 'Missing.',
    });
    fStopReset.seedPull({ body: 'No screenshots.', files: [{ path: 'src/web/App.svelte', previousPath: null }] });
    vi.mocked(fStopReset.workspace.resetToHead).mockImplementationOnce(async () => {
      fStopReset.store.transition(fStopReset.run.id, ['needs_attention'], 'stopping');
    });
    await recoverFactoryVisual(fStopReset.ctx());
    expect(fStopReset.supervisor.enqueue).not.toHaveBeenCalled();

    const fFailNoWs = fixture({ withWorkspace: false });
    fFailNoWs.store.transition(fFailNoWs.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention, attentionNote: 'Missing.',
    });
    const pFNW = fFailNoWs.seedPull({
      body: '## Before and after\n\n### Before\n![Before: x](https://example.com/b.png)\n\n### After\n![After: y](https://example.com/a.png)',
      files: [{ path: 'src/web/App.svelte', previousPath: null }],
    });
    const sFNW = fFailNoWs.store.addSession({
      runId: fFailNoWs.run.id, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'gpt-5', modelSource: 'configured', reasoningEffort: 'high',
      sessionId: null, headSha: pFNW.headSha, pendingTurnId: 'fix_visual_evidence',
    });
    fFailNoWs.store.addLocalTurn({
      sessionRowId: sFNW.id, runId: fFailNoWs.run.id, passKind: 'fix_visual_evidence', baseSha: pFNW.headSha,
    });
    fFailNoWs.store.updateLocalTurn(sFNW.id, { status: 'failed', endedAt: fFailNoWs.clock.now });
    await recoverFactoryVisual(fFailNoWs.ctx());
    expect(fFailNoWs.store.run(fFailNoWs.run.id)?.state).toBe('working');
  });

  it('applies model-aware merger reasoningEffort fallback (preserves explicit null/effort, inherits implementer effort only for auto)', async () => {
    const launchWith = async (merger: { model: string; reasoningEffort: string | null }) => {
      const f = fixture({
        runOverrides: {
          implementer: { model: 'gpt-5', reasoningEffort: 'high' },
          merger,
        },
      });
      f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
      const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
      f.store.startConflictStage(f.run.id, pull.headSha);
      vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
        baseSha: baseSha2, headSha: headSha1, behindCount: 1, hasConflicts: true, conflictedFiles: ['src/app.ts'],
      });
      await factoryConflicts(f.ctx());
      return { launched: f.launched[0]!, session: f.store.activeSession(f.run.id, 'resolver', null)! };
    };

    // Explicit merger model with default (null) effort does NOT inherit implementer's 'high' effort.
    const explicitNull = await launchWith({ model: 'claude-sonnet-4', reasoningEffort: null });
    expect(explicitNull.launched).toMatchObject({ model: 'claude-sonnet-4', reasoningEffort: null });
    expect(explicitNull.session).toMatchObject({ model: 'claude-sonnet-4', reasoningEffort: null });

    // Explicit merger model with persisted effort 'high' sends 'high'.
    const explicitHigh = await launchWith({ model: 'claude-sonnet-4', reasoningEffort: 'high' });
    expect(explicitHigh.launched).toMatchObject({ model: 'claude-sonnet-4', reasoningEffort: 'high' });
    expect(explicitHigh.session).toMatchObject({ model: 'claude-sonnet-4', reasoningEffort: 'high' });

    // 'auto' merger inherits both implementer.model and implementer.reasoningEffort.
    const autoFallback = await launchWith({ model: 'auto', reasoningEffort: null });
    expect(autoFallback.launched).toMatchObject({ model: 'gpt-5', reasoningEffort: 'high' });
    expect(autoFallback.session).toMatchObject({ model: 'gpt-5', reasoningEffort: 'high' });
  });

  it('bounds persisted problemNote and attentionNote when 200 long forbidden paths fail conflict validation', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    f.store.startConflictStage(f.run.id, pull.headSha);
    f.store.updateConflictStage(f.run.id, { attempts: 1, maxAttempts: 1, expectedBaseSha: baseSha2 });
    const attempt = f.store.addConflictAttempt({
      runId: f.run.id, trigger: 'automatic', guidance: null, mergerModel: 'gpt-5',
      expectedBaseSha: baseSha2, expectedHeadSha: pull.headSha,
    });
    f.store.updateConflictAttempt(f.run.id, attempt.attempt, { state: 'running' });
    const session = f.store.addSession({
      runId: f.run.id, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'gpt-5', modelSource: 'configured', reasoningEffort: 'high',
      sessionId: null, headSha: headSha1, pendingTurnId: 'resolve_conflicts',
    });
    f.store.addLocalTurn({
      sessionRowId: session.id, runId: f.run.id, passKind: 'resolve_conflicts', baseSha: headSha1,
    });
    f.store.updateLocalTurn(session.id, { status: 'completed', endedAt: f.clock.now });
    const manyLongPaths = Array.from(
      { length: 200 },
      (_, idx) => `.github/workflows/${'nested-'.repeat(35)}conflict-${idx}.yml`,
    );
    vi.mocked(f.workspace.validateChanges).mockResolvedValueOnce({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: manyLongPaths,
    });

    await factoryConflicts(f.ctx());

    expect(f.store.run(f.run.id)).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'CONFLICT_RESOLUTION_FAILED',
    });
    const attentionNote = f.store.run(f.run.id)?.attentionNote ?? '';
    const problemNote = f.store.conflictAttempts(f.run.id)[0]?.problemNote ?? '';
    expect(attentionNote).toContain('FORBIDDEN_PATH_MODIFIED');
    expect(attentionNote).toContain('(+190 more)');
    expect(Array.from(attentionNote).length).toBeLessThanOrEqual(1_500);
    expect(problemNote).toBe(attentionNote);
  });
});

describe('Task 8 review regression tests', () => {
  it('retries a clean PR into Attempt 2 after CONFLICT_CHECKS_FAILED without an infinite loop', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ headSha: resolvedSha1, mergeable: true, mergeableState: 'clean' });
    f.store.startConflictStage(f.run.id, resolvedSha1);
    const attempt1 = f.store.addConflictAttempt({
      runId: f.run.id,
      trigger: 'automatic',
      guidance: null,
      mergerModel: 'gpt-5',
      expectedBaseSha: baseSha2,
      expectedHeadSha: resolvedSha1,
    });
    f.store.updateConflictAttempt(f.run.id, attempt1.attempt, { state: 'running' });
    f.store.updateConflictStage(f.run.id, {
      attempts: 1,
      maxAttempts: 3,
      expectedBaseSha: baseSha2,
      expectedHeadSha: resolvedSha1,
      manualRecheck: true,
    });
    f.fakePorts.state.checkRuns.set(resolvedSha1, [
      { name: 'ci/test', status: 'completed', conclusion: 'failure', url: null },
    ]);

    // Tick 1: validateCleanPull sees failing checks -> marks Attempt 1 failed and clears manualRecheck
    await factoryConflicts(f.ctx());

    expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
    expect(f.store.conflictStage(f.run.id)?.attempts).toBe(1);
    expect(f.store.conflictStage(f.run.id)?.manualRecheck).toBe(false);
    expect(f.store.conflictStage(f.run.id)?.expectedBaseSha).toBeNull();
    expect(f.store.conflictAttempts(f.run.id)[0]?.outcome).toBe('failed');
    expect(f.store.conflictAttempts(f.run.id)[0]?.problemCode).toBe('CONFLICT_CHECKS_FAILED');
    expect(f.launched).toHaveLength(0);

    // Tick 2: PR is still clean, attempts === 1 && !manualRecheck -> launches Attempt 2 resolver (no infinite loop)
    await factoryConflicts(f.ctx());

    expect(f.store.conflictStage(f.run.id)?.attempts).toBe(2);
    expect(f.store.conflictAttempts(f.run.id)).toHaveLength(2);
    expect(f.store.conflictAttempts(f.run.id)[1]?.state).toBe('running');
    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]?.prompt).toContain('<untrusted-data source="failure-guidance">');
    expect(f.store.activeSession(f.run.id, 'resolver', null)?.pendingTurnId).toBe('resolve_conflicts');
    expect(pull.number).toBe(101);
  });

  it('always checks isAncestor on clean PR validation when attempts > 0 even if expectedBaseSha is null, then retries on CONFLICT_BASE_NOT_CONTAINED', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    f.seedPull({ headSha: resolvedSha1, mergeable: true, mergeableState: 'clean' });
    f.store.startConflictStage(f.run.id, resolvedSha1);
    const attempt1 = f.store.addConflictAttempt({
      runId: f.run.id,
      trigger: 'automatic',
      guidance: null,
      mergerModel: 'gpt-5',
      expectedBaseSha: null,
      expectedHeadSha: resolvedSha1,
    });
    f.store.updateConflictAttempt(f.run.id, attempt1.attempt, { state: 'running' });
    f.store.updateConflictStage(f.run.id, {
      attempts: 1,
      maxAttempts: 3,
      expectedBaseSha: null,
      expectedHeadSha: resolvedSha1,
      manualRecheck: true,
    });
    vi.mocked(f.workspace.isAncestor).mockResolvedValue(false);

    // Tick 1: expectedBaseSha is null, but stage.attempts > 0 so isAncestor MUST still run with mergeCheck.baseSha
    await factoryConflicts(f.ctx());

    expect(f.workspace.isAncestor).toHaveBeenCalledWith(f.wsFullPath, baseSha2, resolvedSha1, undefined);
    expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
    expect(f.store.conflictAttempts(f.run.id)[0]?.problemCode).toBe('CONFLICT_BASE_NOT_CONTAINED');
    expect(f.store.conflictStage(f.run.id)?.manualRecheck).toBe(false);

    // Tick 2: does not re-enter validateCleanPull; launches Attempt 2 resolver instead of bypassing isAncestor
    await factoryConflicts(f.ctx());

    expect(f.store.conflictStage(f.run.id)?.attempts).toBe(2);
    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]?.prompt).toContain('<untrusted-data source="failure-guidance">');
  });

  it('launches resolver with owner guidance when owner requests retry_conflicts on a clean PR', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ headSha: headSha1, mergeable: true, mergeableState: 'clean' });
    f.store.startConflictStage(f.run.id, pull.headSha);
    f.store.addConflictAttempt({
      runId: f.run.id,
      trigger: 'owner',
      guidance: 'Re-run conflict resolution and keep the new parser export.',
      mergerModel: 'auto',
      expectedBaseSha: null,
      expectedHeadSha: pull.headSha,
    });

    await factoryConflicts(f.ctx());

    expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]?.prompt).toContain('<untrusted-data source="owner-guidance">');
    expect(f.launched[0]?.prompt).toContain('Re-run conflict resolution and keep the new parser export.');
    expect(f.store.conflictStage(f.run.id)?.attempts).toBe(1);
    expect(f.store.conflictAttempts(f.run.id)[0]?.state).toBe('running');
  });

  it('forwards owner retry guidance fenced into fix_visual_evidence prompts and clears pendingFeedback on launch', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Which viewport?',
      pendingFeedback: 'Capture /settings/agents at 1440x900 in light theme.',
    });
    const pull = f.seedPull({ body: 'No screenshots.', files: [{ path: 'src/web/App.svelte', previousPath: null }] });
    f.store.addSession({
      runId: f.run.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'factory_managed',
      model: 'gpt-5',
      reasoningEffort: 'high',
      sessionId: null,
      headSha: pull.headSha,
      pendingTurnId: `mention:visual-evidence:${pull.number}:1`,
    });

    await recoverFactoryVisual(f.ctx());

    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]?.passKind).toBe('fix_visual_evidence');
    expect(f.launched[0]?.prompt).toContain('<untrusted-data source="requester-guidance">');
    expect(f.launched[0]?.prompt).toContain('Capture /settings/agents at 1440x900 in light theme.');
    expect(f.store.run(f.run.id)?.pendingFeedback).toBeNull();
  });

  it('guards against concurrent Stop during push_branch, visualEvidenceProblem, and recoverFactoryVisual', async () => {
    // 1. Concurrent Stop during push_branch prevents workspace reset to ready or scheduling
    const fPush = fixture();
    fPush.store.transition(fPush.run.id, ['planning'], 'resolving_conflicts');
    const pPush = fPush.seedPull({ mergeable: false, mergeableState: 'dirty' });
    fPush.store.startConflictStage(fPush.run.id, pPush.headSha);
    fPush.store.updateConflictStage(fPush.run.id, { attempts: 1, expectedBaseSha: baseSha2 });
    fPush.store.updateWorkspace(fPush.run.id, { state: 'busy' });
    const sPush = fPush.store.addSession({
      runId: fPush.run.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'factory_managed',
      model: 'gpt-5',
      modelSource: 'configured',
      reasoningEffort: 'high',
      sessionId: null,
      headSha: pPush.headSha,
      pendingTurnId: 'resolve_conflicts',
    });
    fPush.store.addLocalTurn({
      sessionRowId: sPush.id,
      runId: fPush.run.id,
      passKind: 'resolve_conflicts',
      baseSha: pPush.headSha,
    });
    fPush.store.updateLocalTurn(sPush.id, {
      status: 'completed',
      resultSha: resolvedSha1,
      endedAt: fPush.clock.now,
    });
    vi.mocked(fPush.workspace.push).mockImplementationOnce(async ({ expectedSha }) => {
      fPush.store.transition(fPush.run.id, ['resolving_conflicts'], 'stopping');
      return { sha: expectedSha };
    });

    await factoryConflicts(fPush.ctx());

    expect(fPush.store.run(fPush.run.id)?.state).toBe('stopping');
    expect(fPush.store.workspace(fPush.run.id)?.state).toBe('busy');
    expect(fPush.store.workspace(fPush.run.id)?.pushedSha).toBeNull();
    expect(fPush.store.conflictStage(fPush.run.id)?.manualRecheck).toBe(false);

    // 2. Concurrent Stop during visualEvidenceProblem in visualReady skips stage mutation and workspace retention
    const fVis = fixture();
    fVis.store.transition(fVis.run.id, ['planning'], 'working');
    const pVis = fVis.seedPull({
      mergeable: true,
      mergeableState: 'clean',
      files: [{ path: 'src/web/Button.svelte', previousPath: null }],
    });
    const origPullFiles = fVis.fakePorts.github.pullFiles;
    fVis.fakePorts.github.pullFiles = async (n: number) => {
      fVis.store.transition(fVis.run.id, ['working'], 'stopping');
      return origPullFiles(n);
    };

    await enterFactoryConflictStage(fVis.ctx(), pVis);

    expect(fVis.store.run(fVis.run.id)?.state).toBe('stopping');
    expect(fVis.store.conflictStage(fVis.run.id)).toBeUndefined();
    expect(fVis.store.workspace(fVis.run.id)?.state).toBe('ready');

    // 3. Concurrent Stop during recoverFactoryVisual resumeVerified path
    const fRecResume = fixture();
    fRecResume.store.transition(fRecResume.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing screenshots.',
    });
    fRecResume.store.updateWorkspace(fRecResume.run.id, { state: 'retained', retainUntil: fRecResume.clock.now + 1000 });
    fRecResume.seedPull({
      body: '## Before and after\n\n### Before\n![Before: a](https://example.com/b.png)\n\n### After\n![After: b](https://example.com/a.png)',
      files: [{ path: 'src/web/Modal.svelte', previousPath: null }],
    });
    const origRecFiles = fRecResume.fakePorts.github.pullFiles;
    fRecResume.fakePorts.github.pullFiles = async (n: number) => {
      fRecResume.store.transition(fRecResume.run.id, ['needs_attention'], 'stopping');
      return origRecFiles(n);
    };

    await recoverFactoryVisual(fRecResume.ctx());

    expect(fRecResume.store.run(fRecResume.run.id)?.state).toBe('stopping');
    expect(fRecResume.store.workspace(fRecResume.run.id)?.state).toBe('retained');
    expect(fRecResume.store.conflictStage(fRecResume.run.id)).toBeUndefined();

    // 4. Concurrent Stop during recoverFactoryVisual visualEvidenceEnabled === false path
    const fRecDis = fixture({ visualEvidenceEnabled: false });
    fRecDis.store.transition(fRecDis.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing screenshots.',
    });
    const pRecDis = fRecDis.seedPull();
    fRecDis.store.updateWorkspace(fRecDis.run.id, { state: 'busy' });
    const sRecDis = fRecDis.store.addSession({
      runId: fRecDis.run.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'factory_managed',
      model: 'gpt-5',
      modelSource: 'configured',
      reasoningEffort: 'high',
      sessionId: null,
      headSha: pRecDis.headSha,
      pendingTurnId: 'fix_visual_evidence',
    });
    fRecDis.store.addLocalTurn({
      sessionRowId: sRecDis.id,
      runId: fRecDis.run.id,
      passKind: 'fix_visual_evidence',
      baseSha: pRecDis.headSha,
    });
    vi.mocked(fRecDis.supervisor.abortForRun).mockImplementationOnce(async () => {
      fRecDis.store.transition(fRecDis.run.id, ['needs_attention'], 'stopping');
    });

    await recoverFactoryVisual(fRecDis.ctx());

    expect(fRecDis.store.run(fRecDis.run.id)?.state).toBe('stopping');
    expect(fRecDis.store.workspace(fRecDis.run.id)?.state).toBe('busy');
    expect(fRecDis.store.conflictStage(fRecDis.run.id)).toBeUndefined();
  });

  it('resets workspace state from busy to ready when visual evidence is disabled with an active visual session', async () => {
    const f = fixture({ visualEvidenceEnabled: false });
    f.store.transition(f.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing screenshots.',
    });
    const pull = f.seedPull();
    f.store.updateWorkspace(f.run.id, { state: 'busy' });
    const active = f.store.addSession({
      runId: f.run.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'factory_managed',
      model: 'gpt-5',
      modelSource: 'configured',
      reasoningEffort: 'high',
      sessionId: null,
      headSha: pull.headSha,
      pendingTurnId: 'fix_visual_evidence',
    });
    f.store.addLocalTurn({
      sessionRowId: active.id,
      runId: f.run.id,
      passKind: 'fix_visual_evidence',
      baseSha: pull.headSha,
    });

    await recoverFactoryVisual(f.ctx());

    expect(f.supervisor.abortForRun).toHaveBeenCalledWith(f.run.id);
    expect(f.store.activeSession(f.run.id, 'resolver', null)).toBeUndefined();
    expect(f.store.workspace(f.run.id)?.state).toBe('ready');
    expect(f.store.workspace(f.run.id)?.retainUntil).toBeNull();
    expect(f.store.run(f.run.id)?.state).toBe('working');
  });

  it('advances attempts from 0 to 1 when validateCleanPull fails with manualRecheck false after indeterminate mergeability, then launches resolver Attempt 2', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'working');
    const pull = f.seedPull({ headSha: headSha1, mergeable: null, mergeableState: 'unknown' });

    // Enter resolving_conflicts via indeterminate mergeability (attempts === 0, manualRecheck === false)
    await enterFactoryConflictStage(f.ctx(), pull);

    expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
    expect(f.store.conflictStage(f.run.id)?.attempts).toBe(0);
    expect(f.store.conflictStage(f.run.id)?.manualRecheck).toBe(false);

    // GitHub later reports clean mergeability, but checks fail on the PR head
    f.updatePullState(pull.number, { mergeable: true, mergeableState: 'clean' });
    f.fakePorts.state.checkRuns.set(headSha1, [
      { name: 'ci/test', status: 'completed', conclusion: 'failure', url: null },
    ]);

    // Tick 1: validateCleanPull sees failing checks -> advances attempts to 1 (manualRecheck remains false)
    await factoryConflicts(f.ctx());

    expect(f.store.run(f.run.id)?.state).toBe('resolving_conflicts');
    expect(f.store.conflictStage(f.run.id)?.attempts).toBe(1);
    expect(f.store.conflictStage(f.run.id)?.manualRecheck).toBe(false);
    expect(f.store.conflictStage(f.run.id)?.expectedBaseSha).toBeNull();
    expect(f.store.conflictStage(f.run.id)?.expectedHeadSha).toBe(headSha1);
    expect(f.store.conflictStage(f.run.id)?.problemCode).toBeNull();
    expect(f.workspace.scanConflictMarkers).toHaveBeenCalledTimes(1);
    expect(f.launched).toHaveLength(0);

    // Tick 2: attempts === 1 && !manualRecheck -> launches resolver Attempt 2 instead of looping in validateCleanPull
    await factoryConflicts(f.ctx());

    expect(f.workspace.scanConflictMarkers).toHaveBeenCalledTimes(1);
    expect(f.workspace.startConflictMerge).toHaveBeenCalledTimes(1);
    expect(f.store.conflictStage(f.run.id)?.attempts).toBe(2);
    expect(f.store.conflictAttempts(f.run.id)).toHaveLength(1);
    expect(f.store.conflictAttempts(f.run.id)[0]?.state).toBe('running');
    expect(f.launched).toHaveLength(1);
    expect(f.store.activeSession(f.run.id, 'resolver', null)?.pendingTurnId).toBe('resolve_conflicts');
    expect(f.store.activity(f.run.id, 10).map((a) => a.label)).toContain('Conflict resolution retry 2 of 3');
  });

  it('omits prepareRetry on resolve_conflicts (Review Focus #5), passes workspacePath & promptSummary, and records validation telemetry on conflict markers', async () => {
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2,
      headSha: pull.headSha,
      behindCount: 1,
      hasConflicts: true,
      conflictedFiles: ['src/app.ts'],
    });
    vi.mocked(f.workspace.startConflictMerge).mockResolvedValue({
      baseSha: baseSha2,
      conflictedFiles: ['src/app.ts'],
    });
    await factoryConflicts(f.ctx());

    const launch = f.launched[0]!;
    expect(launch.passKind).toBe('resolve_conflicts');
    expect(launch.prompt).toContain(f.wsFullPath);
    expect(launch.promptSummary).toBeTruthy();
    expect(launch.prepareRetry).toBeUndefined();

    // Resolver completes with remaining conflict markers -> records failureCategory = 'validation' + console error event
    const resolver = f.store.activeSession(f.run.id, 'resolver', null)!;
    f.liveSessions.delete(resolver.id);
    f.store.updateLocalTurn(resolver.id, { status: 'completed', endedAt: f.clock.now });
    vi.mocked(f.workspace.scanConflictMarkers).mockResolvedValueOnce('present');
    await factoryConflicts(f.ctx());

    expect(f.store.localTurn(resolver.id)).toMatchObject({
      status: 'completed',
      failureCategory: 'validation',
      errorCode: 'CONFLICT_MARKERS_PRESENT',
    });
    expect(f.store.localSessionEvents(f.run.id).some((e) => e.kind === 'error')).toBe(true);
  });

  it('wires factory-merger/factory-implementer agents, bundledScripts, toolContext, and surfaces AGENT_QUESTION immediately in needs_attention', async () => {
    // 1. resolve_conflicts wires factory-merger, conflict toolContext, bundledScripts, and fails immediately (no auto-retry) on AGENT_QUESTION
    const f = fixture();
    f.store.transition(f.run.id, ['planning'], 'resolving_conflicts');
    const pull = f.seedPull({ mergeable: false, mergeableState: 'dirty' });
    vi.mocked(f.workspace.syncBaseAndTestMerge).mockResolvedValue({
      baseSha: baseSha2,
      headSha: pull.headSha,
      behindCount: 1,
      hasConflicts: true,
      conflictedFiles: ['src/app.ts'],
    });
    vi.mocked(f.workspace.startConflictMerge).mockResolvedValue({
      baseSha: baseSha2,
      conflictedFiles: ['src/app.ts'],
    });
    await factoryConflicts(f.ctx());

    const launch = f.launched[0]!;
    expect(launch.agent?.packageName).toBe('factory-merger');
    expect(launch.agent?.agentName).toBe('merger');
    expect(launch.toolContext).toMatchObject({
      issueNumber: 42,
      repository: 'org/repo',
      conflict: {
        pullNumber: pull.number,
        baseBranch: 'main',
        expectedBaseSha: baseSha2,
        expectedHeadSha: pull.headSha,
      },
    });
    expect(launch.prompt).toContain('Bundled verification scripts');
    expect(launch.prompt).toContain('check-merge-state.mjs');

    const resolver = f.store.activeSession(f.run.id, 'resolver', null)!;
    expect(f.store.localTurn(resolver.id)).toMatchObject({
      agentPackage: 'factory-merger',
      agentName: 'merger',
    });

    f.liveSessions.delete(resolver.id);
    const supervisor = createLocalSessionSupervisor({
      store: f.store, platform: 'linux', now: () => f.clock.now,
      createClient: async () => ({
        start: async () => {}, forceStop: async () => {},
        createSession: async ({ tools }) => ({
          sessionId: 'resolver', on: () => () => {}, disconnect: async () => {}, abort: async () => {},
          rpc: { usage: { getMetrics: async () => null } },
          sendAndWait: async () => tools!.find(({ name }) => name === 'ask_requester')!.handler({
            question: 'Keep main branch parser signature or PR signature?',
          }),
        }),
      }),
    });
    supervisor.enqueue({ ...launch, workspacePath: process.cwd() });
    await vi.waitFor(() => expect(supervisor.isLive(resolver.id)).toBe(false));
    expect(f.store.localTurn(resolver.id)).toMatchObject({ status: 'failed', errorCode: 'AGENT_QUESTION', retryCount: 0 });
    await factoryConflicts(f.ctx());

    // Immediately transitions to needs_attention on attempt 1 (does not retry up to maxAttempts=3)
    expect(f.store.run(f.run.id)).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'CONFLICT_RESOLUTION_FAILED',
      attentionNote: 'Keep main branch parser signature or PR signature?',
    });
    expect(f.store.activeSession(f.run.id, 'resolver', null)).toBeUndefined();
    expect(f.store.conflictAttempts(f.run.id)).toMatchObject([{ state: 'completed', outcome: 'failed' }]);
    expect(f.workspace.commitAll).not.toHaveBeenCalled();
    expect(f.workspace.push).not.toHaveBeenCalled();

    // 2. fix_visual_evidence wires factory-implementer, bundledScripts, toolContext, and surfaces AGENT_QUESTION in attentionNote
    const fVis = fixture();
    fVis.store.transition(fVis.run.id, ['planning'], 'needs_attention', {
      attentionCode: visualEvidenceAttention,
      attentionNote: 'Missing screenshots.',
    });
    fVis.seedPull({
      body: 'No screenshots.',
      files: [{ path: 'src/web/App.svelte', previousPath: null }],
    });
    await recoverFactoryVisual(fVis.ctx());

    const visLaunch = fVis.launched[0]!;
    expect(visLaunch.agent?.packageName).toBe('factory-implementer');
    expect(visLaunch.toolContext).toMatchObject({
      issueNumber: 42,
      repository: 'org/repo',
    });
    expect(visLaunch.prompt).toContain('Bundled verification scripts');
    expect(visLaunch.prompt).toContain('stage-evidence.mjs');

    const visResolver = fVis.store.activeSession(fVis.run.id, 'resolver', null)!;
    fVis.liveSessions.delete(visResolver.id);
    fVis.store.updateLocalTurn(visResolver.id, {
      status: 'failed',
      errorCode: 'AGENT_QUESTION',
      errorNote: 'Which demo route should I screenshot?',
      endedAt: fVis.clock.now,
    });
    await recoverFactoryVisual(fVis.ctx());
    expect(fVis.store.run(fVis.run.id)?.attentionCode).toBe(visualEvidenceAttention);
    expect(fVis.store.run(fVis.run.id)?.attentionNote).toContain('Which demo route should I screenshot?');
  });
});
