import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { CopilotAccountsDto, CopilotCatalogDto } from '../../../shared/slices/identity/schemas.js';
import type { StartRunDto } from '../../../shared/slices/runs/schemas.js';
import { parseRunBranchSnapshot, parseWorkItemBranchMetadata } from '../../../shared/slices/artifacts/branch-metadata.js';
import { TokenBrokerError } from '../runners/module.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createFactoryInstanceStore } from '../settings/instance.js';
import type { TeamRunSettings } from '../settings/types.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from './store/run-effects.js';
import { createRunStore } from './store/store.js';
import {
  createArtifactBranchStore,
  createMetadataStore,
  createMetadataSyncService,
  type ArtifactGitHubService,
  type PutMetadataBatchInput,
} from '../artifacts/module.js';
import type { RunConnection } from './capabilities.js';
import type { RunAccessService } from './access.js';
import { checkedRun, pendingPiece } from './commands/checked-run.test-helper.js';
import { ownerControlsNextFix } from './owner-cycle.test-helper.js';
import { reconcileDelayMs } from './effects-runner.js';
import { pollMs } from './engine/engine.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from './fake-ports.js';
import { toPullRequestHostPort } from './runtimes/factory-managed/host-port.js';
import type { LocalSessionSupervisor } from './runtimes/factory-managed/sessions/supervisor.js';
import type { GitWorkspacePort } from './runtimes/factory-managed/workspace/workspace.js';
import { marker } from './instructions/shared-instructions.js';
import { reviewPath } from './instructions/document-contracts.js';
import { createRuns } from './module.js';
import { RunAccessLost, type LocalRunAccessPorts, type Plan } from './types.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const alice = { id: 'alice' };
const active = { state: 'active' } as const;
const offered: TeamRunSettings = { mode: 'all' };
const plan: Plan = {
  schemaVersion: 2,
  issueNumber: 42,
  summary: 'Encode the cursor, then document large imports.',
  goal: 'Encode the import pagination cursor.',
  nonGoals: ['No UI changes.'],
  constraints: ['Keep API backward compatible.'],
  risks: [{ risk: 'Invalid cursor.', mitigation: 'Validate cursor format.' }],
  pieces: [
    {
      id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.',
      targetPaths: ['src/cursor.ts'], acceptanceChecks: ['Pages 10k rows'],
      verification: ['npm test'], dependsOn: [], visualEvidenceRequired: false,
    },
    {
      id: 'p2', title: 'Docs for large imports', scope: 'Document the cursor.',
      targetPaths: ['docs/imports.md'], acceptanceChecks: ['Docs name it'],
      verification: ['npm test'], dependsOn: ['p1'], visualEvidenceRequired: false,
    },
  ],
};
const planMarkdown = [
  '# Specification',
  '## Problem',
  'Large imports time out.',
  '## Goals',
  'Encode pagination cursor.',
  '## Non-goals',
  'No UI changes.',
  '## Approach',
  '```mermaid\nflowchart LR\n  A --> B\n```',
  '## Risks',
  'Validate cursor format.',
  '## Pieces',
  'Pieces below.',
  `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``,
].join('\n\n');
const adrMarkdown = [
  '# Decision',
  '## Context',
  'Large imports need stable cursors.',
  '## Decision',
  'Use base64url JSON cursors.',
  '## Alternatives',
  'Offset paging breaks under concurrent writes.',
  '## Consequences',
  'Stable paging with small overhead.',
].join('\n\n');
const catalogModel = (id: string, policy: 'enabled' | 'disabled', reasoning: string[] = []) =>
  ({ id, name: id.toUpperCase(), policy, reasoning, defaultReasoning: null });
const startRun = (patch: Partial<StartRunDto> = {}): StartRunDto => ({
  startRequestId: 'start-1', workItemKey: '42', copilotAccountId: 'copilot', workMode: 'github_managed', planner: { model: 'gpt-5' },
  ...patch,
});
const connection: RunConnection = {
  id: 'conn', repoId: 'repo', generation: 1, grantId: 'grant', provider: 'github', repositoryId: '7', scope: '5',
  target: { host: 'github.com', scope: 'org', project: null, name: 'repo' }, identityId: 'identity',
};

function problem(read: () => unknown): string | undefined {
  try {
    read();
  } catch (error) {
    if (error instanceof ApiFailure) return error.code;
    throw error;
  }
  return undefined;
}

// The runs module over a real store and the fake GitHub, agent tasks, local workspace and local supervisor of alice's org/repo.
function fixture(settings: TeamRunSettings = offered, seams: { access?: false; catalog?: false } = {}) {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
  `);
  const clock = { now: 1_000_000 };
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  const workspacesRoot = join(tmpdir(), 'module-workspaces');
  const committedSha = 'b'.repeat(40);
  ports.state.files.set(fakeBaseMainSha, new Map());
  const pullFiles = ports.github.pullFiles;
  ports.github.pullFiles = (number) => ports.state.pulls.find((item) => item.number === number)?.headSha === committedSha
    ? ports.github.compare(fakeBaseMainSha, committedSha) : pullFiles(number);
  const enqueued: { runId: string; sessionRowId: string; passKind: string; model: string; reasoningEffort: string | null }[] = [];
  const cleanedPaths: string[] = [];
  const workspace: GitWorkspacePort = {
    ensureWorkspace: vi.fn(async ({ runId, expectedHeadSha }) => ({
      workspacePath: join(workspacesRoot, runId), relativePath: runId,
      baseSha: fakeBaseMainSha, headSha: expectedHeadSha ?? fakeBaseMainSha, diverged: false,
    })),
    resetToHead: vi.fn(async () => {}),
    validateChanges: vi.fn(async () => ({
      ok: true as const,
      files: [{ path: 'docs/plans/issue-42/plan.md', previousPath: null }, { path: 'docs/plans/issue-42/adr.md', previousPath: null }],
    })),
    diffFiles: vi.fn(async () => [
      { path: 'docs/plans/issue-42/plan.md', previousPath: null },
      { path: 'docs/plans/issue-42/adr.md', previousPath: null },
    ]),
    readFile: vi.fn(async (_wsPath, relPath) => {
      if (relPath === 'docs/plans/issue-42/plan.md') return planMarkdown;
      if (relPath === 'docs/plans/issue-42/adr.md') return adrMarkdown;
      return null;
    }),
    commitAll: vi.fn(async () => ({
      sha: committedSha,
      files: [{ path: 'docs/plans/issue-42/plan.md', previousPath: null }, { path: 'docs/plans/issue-42/adr.md', previousPath: null }],
    })),
    push: vi.fn(async ({ branchName, expectedSha }) => {
      ports.state.files.set(expectedSha, new Map([
        ['docs/plans/issue-42/plan.md', planMarkdown], ['docs/plans/issue-42/adr.md', adrMarkdown],
      ]));
      ports.state.ancestry.set(expectedSha, new Set([fakeBaseMainSha]));
      ports.state.branchHeads.set(branchName, expectedSha);
      return { sha: expectedSha };
    }),
    syncBaseAndTestMerge: vi.fn(async () => ({
      baseSha: fakeBaseMainSha, headSha: committedSha, behindCount: 0, hasConflicts: false, conflictedFiles: [],
    })),
    startConflictMerge: vi.fn(async () => ({ baseSha: fakeBaseMainSha, conflictedFiles: [] })),
    resolutionDiff: vi.fn(),
    abortMergeIfActive: vi.fn(async () => {}),
    scanConflictMarkers: vi.fn(async () => 'clean' as const),
    isAncestor: vi.fn(async () => true),
    cleanup: vi.fn(async (wsPath: string) => { cleanedPaths.push(wsPath); }),
  };
  const supervisor: LocalSessionSupervisor = {
    enqueue: vi.fn((launch) => {
      enqueued.push({
        runId: launch.runId, sessionRowId: launch.sessionRowId, passKind: launch.passKind,
        model: launch.model, reasoningEffort: launch.reasoningEffort,
      });
    }),
    isLive: vi.fn(() => false),
    abortForRun: vi.fn(async () => {}),
    abortAll: vi.fn(async () => {}),
    recoverInterrupted: vi.fn(() => 0),
  };
  const state = {
    settings,
    connection: { ...connection },
    entitlement: 'verified' as CopilotAccountsDto['items'][number]['entitlement'],
    catalog: { models: [catalogModel('gpt-5', 'enabled', ['low', 'high']), catalogModel('claude-sonnet-4', 'enabled'),
      catalogModel('gemini-2.5-pro', 'disabled')], quota: null, credits: null } as CopilotCatalogDto,
  };
  const identity = {
    repositoryContext: (connectionId: string) => connectionId === 'conn' ? state.connection : undefined,
    readGrant: (connectionId: string) => connectionId === 'conn' ? 'valid' as const : 'denied' as const,
    readTokens: () => Promise.reject(new Error('The fake ports need no tokens.')),
    readCopilotToken: () => Promise.reject(new Error('The fake ports need no tokens.')),
    copilotLaunchAccount: () => undefined,
    copilotAccounts: (): CopilotAccountsDto => ({
      items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: state.entitlement }],
      defaultAccountId: 'copilot',
    }),
  };
  const catalog = vi.fn(async () => state.catalog);
  const access: RunAccessService = {
    open: async () => ports,
    forRequester: async () => ports,
    openLocal: async (r: { repoOwner: string; repoName: string; requesterLogin: string; requesterGithubId: string }):
      Promise<LocalRunAccessPorts> => ({
      host: toPullRequestHostPort(ports.github),
      github: ports.github,
      gitAuth: async () => ({ username: 'x-access-token', token: 'ghu_repo' }),
      copilotToken: async () => 'ghu_copilot',
      remoteUrl: `https://github.com/${r.repoOwner}/${r.repoName}.git`,
      author: { name: r.requesterLogin, email: `${r.requesterGithubId}+${r.requesterLogin}@users.noreply.github.com` },
    }),
  };
  const runs = createRuns({
    db, options: { settings: () => state.settings }, fetcher: vi.fn<typeof fetch>(), cursorKey: new Uint8Array(32).fill(3), identity,
    now: () => clock.now,
    probeGit: async () => ({ available: true, version: '2.45.0', reasonCode: null }),
    workspacesRoot,
    workspace,
    supervisor,
    ...(seams.catalog !== false && { catalog }),
    ...(seams.access !== false && { access }),
  });
  return { db, clock, ports, state, catalog, access, runs, workspacesRoot, workspace, supervisor, enqueued, cleanedPaths, committedSha };
}

function factoryRun({ db, clock }: ReturnType<typeof fixture>): string {
  return seedRun(db, createRunStore(db, () => clock.now), { planner: { model: 'gpt-5', reasoningEffort: 'low' } }).id;
}

// A factory-managed run on #42 whose local planner turn completed, committed, pushed, and opened its draft PR.
async function awaitingApproval(world: ReturnType<typeof fixture>) {
  const { runs, db, clock, enqueued } = world;
  const runId = factoryRun(world);
  await runs.runNext();
  const launched = enqueued.find((item) => item.runId === runId);
  if (!launched) throw new Error('The local planner did not start.');
  const store = createRunStore(db, () => clock.now);
  store.updateLocalTurn(launched.sessionRowId, { status: 'completed', endedAt: clock.now });
  clock.now += pollMs.active;
  await runs.runNext();
  return runId;
}

it('takes a factory-managed run from planning to awaiting approval, cleans workspace on reject, and closes supervisor', async () => {
  const world = fixture();
  const { runs, enqueued, workspacesRoot, cleanedPaths, supervisor } = world;
  const runId = await awaitingApproval(world);
  expect(enqueued).toEqual([expect.objectContaining({
    runId, passKind: 'planner_initial', model: 'gpt-5', reasoningEffort: 'low',
  })]);
  const detail = await runs.port.detail(alice, runId);
  expect(detail).toMatchObject({
    run: { runId, workItemKey: '42', state: 'awaiting_approval', workMode: 'factory_managed' },
    planner: { model: 'gpt-5', reasoningEffort: 'low' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    plan: {
      revision: 1, summary: plan.summary,
      pieces: plan.pieces.map(({ id, title, scope, acceptanceChecks, dependsOn }) => ({
        id, title, scope, acceptanceChecks, dependsOn,
      })),
      decision: null,
    },
    actions: { approve: { available: true }, requestChanges: { available: true }, reject: { available: true } },
  });
  expect(await runs.port.list(alice, 'conn', active)).toMatchObject({ items: [{ runId, state: 'awaiting_approval' }], nextCursor: null });
  expect(runs.activeSessions(alice)).toEqual([expect.objectContaining({
    sessionId: `${runId}:plan`, owner: { kind: 'run', runId, pieceId: null, role: 'planner' }, connectionId: 'conn', repoId: 'repo',
    state: 'waiting_input', blocker: 'plan_approval',
  })]);
  expect(runs.statistics(alice)).toMatchObject({ active: 1, completed: 0, deliveredPrs: 0 });

  await runs.port.decide(alice, runId, { requestId: 'reject-1', revision: 1, decision: 'reject' });
  await vi.waitFor(() => expect(cleanedPaths).toContain(join(workspacesRoot, runId)));
  await runs.close();
  expect(supervisor.abortAll).toHaveBeenCalledOnce();
});

// The identity module reports every Copilot account's cloud agent entitlement as unverified (R76).
it('starts a run end to end for an account whose entitlement is unverified', async () => {
  const world = fixture();
  const { runs, state, ports } = world;
  state.entitlement = 'unverified';
  expect((await runs.port.options(alice, 'conn', {})).start).toEqual({ available: true });
  const accepted = await runs.port.start(alice, 'conn', startRun());
  expect(accepted).toEqual({ runId: expect.any(String), state: 'planning' });
  await runs.runNext();
  expect(ports.state.issues[0]?.assignment).toMatchObject({ baseBranch: 'main', model: 'gpt-5' });
  expect(ports.state.sessions).toEqual([]);
  expect(await runs.port.detail(alice, accepted.runId)).toMatchObject({
    run: { runId: accepted.runId, workItemKey: '42', state: 'planning', workMode: 'github_managed' }, attention: null,
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
  });
  // A replayed start returns the same receipt, and the request ID can't start anything else.
  expect(await runs.port.start(alice, 'conn', startRun())).toEqual(accepted);
  await expect(runs.port.start(alice, 'conn', startRun({ workItemKey: '43' }))).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
});

it('moves a factory-managed run straight to working on approval and stops cleanly', async () => {
  const world = fixture();
  const { runs, enqueued, supervisor, workspacesRoot, cleanedPaths } = world;
  const runId = await awaitingApproval(world);
  expect(await runs.port.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'approve' }))
    .toEqual({ operationId: expect.any(String) });
  await runs.runNext();
  const detail = await runs.port.detail(alice, runId);
  expect(detail.run.state).toBe('working');
  expect(detail.pieces).toMatchObject([
    { id: 'p1', state: 'implementing' },
    { id: 'p2', state: 'pending' },
  ]);
  expect(enqueued.at(-1)).toMatchObject({ runId, passKind: 'implement_piece', model: 'gpt-5', reasoningEffort: 'high' });
  expect(await runs.port.stop(alice, runId)).toEqual({ operationId: expect.any(String) });
  expect((await runs.port.detail(alice, runId)).run.state).toBe('stopping');
  await runs.runNext();
  expect((await runs.port.detail(alice, runId)).run.state).toBe('stopped');
  expect(supervisor.abortForRun).toHaveBeenCalledWith(runId);
  expect(cleanedPaths).toContain(join(workspacesRoot, runId));
});

it('checks the live planning head before approval, then rechecks the same hold through the runs port', async () => {
  const world = fixture();
  const { runs, db, ports, enqueued } = world;
  const runId = await awaitingApproval(world);
  const store = createRunStore(db);
  const pull = ports.state.pulls[0]!;
  const initial = pull.headSha;
  ports.copilot.commit(pull.number, { 'src/late.ts': 'late' });
  const approval = { requestId: 'approve', revision: 1, decision: 'approve' } as const;
  await expect(runs.port.decide(alice, runId, approval)).rejects.toThrow('PLAN_REVISION_CHANGED');
  expect(store.pieces(runId)).toEqual([]);
  const hold = store.scopeHold(runId)!;
  expect(hold.startSha).toBe(initial);
  const held = await runs.port.detail(alice, runId);
  expect(held.phaseHold).toMatchObject({
    holdId: hold.id, pass: 'planner_revise', reasonCode: 'PHASE_DIFF_INCOMPLETE', paths: [],
  });
  expect(held.pendingItems).toMatchObject([{ type: 'phase_hold', kind: 'action', holdId: hold.id, pieceId: null }]);
  expect(held.actions).toMatchObject({ recheckScope: { available: true }, recheck: { available: false } });
  expect((await runs.port.overview!(alice, {})).runs[0]?.pendingItems).toEqual(held.pendingItems);
  world.state.connection.generation++;
  expect((await runs.port.detail(alice, runId)).actions.recheckScope)
    .toEqual({ available: false, reasonCode: 'RUN_STATE_CHANGED' });
  world.state.connection.generation--;
  await runs.port.act(alice, runId, { requestId: 'inspect', action: 'recheck_scope', holdId: hold.id });
  expect((await runs.port.detail(alice, runId)).phaseHold).toMatchObject({
    holdId: hold.id, reasonCode: 'PHASE_SCOPE_INVALID', paths: ['src/late.ts'],
  });
  pull.headSha = initial;
  await runs.port.act(alice, runId, { requestId: 'recheck', action: 'recheck_scope', holdId: hold.id });
  expect(store.run(runId)?.state).toBe('awaiting_approval');
  expect((await runs.port.detail(alice, runId)).actions.recheckScope?.available).toBe(false);
  const approved = await runs.port.decide(alice, runId, approval);
  expect(runs.operation(alice, approved.operationId)).toMatchObject({ kind: 'plan_decision', state: 'completed' });
  expect(enqueued).toHaveLength(1);
});

it.each(['clean', 'accept'] as const)('owner controls the next fix on GitHub through the runs port (%s)', async (outcome) => {
  const { runs, db, clock, access } = fixture();
  const world = checkedRun(db);
  const { store, runId, ports, pull } = world;
  access.open = async () => ports;
  ports.state.now = () => clock.now;
  const tick = async () => {
    clock.now = Math.max(clock.now, store.run(runId)!.nextPollAt);
    await runs.runNext();
    const control = store.reviewControl(runId, 'p1');
    if (control?.ownerCycles && !control.decision && store.pieces(runId)[0]?.state === 'in_review') {
      const reassessment = await runs.port.detail(alice, runId);
      expect(reassessment.pieces[0]).toMatchObject({
        decisionId: null, ownerCycles: control.ownerCycles, openFindings: null, failedChecks: null,
      });
    }
    if (control?.decision?.disposition === 'pending' && control.ownerCycles === 2) {
      const detail = await runs.port.detail(alice, runId);
      const overview = await runs.port.overview!(alice, {});
      for (const view of [detail, overview.runs[0]!]) {
        expect(view.pendingItems?.map((p) => p.type)).toEqual(['piece_decision']);
        expect(view.pieces[0]).toMatchObject({
          reviewAttempt: 5, automaticFixesUsed: 2, ownerCycles: 2, openFindings: 1, failedChecks: 1,
          acceptedRisk: false, decisionId: control.decision.id,
        });
      }
      expect(overview.summary).toMatchObject({ needsYouHasDecision: true, needsYouRuns: 1 });
    }
  };
  await ownerControlsNextFix(world, runs.port, tick, {
    prompt: () => ports.state.comments.at(-1)!.body,
    async finish(path, text) {
      clock.now += 1_000;
      const task = ports.copilot.newTask(pull.number, 'in_progress');
      await tick();
      ports.copilot.commit(pull.number, { [path]: text });
      ports.copilot.task(task, 'completed');
      await tick();
    },
  }, outcome);
  expect((await runs.port.detail(alice, runId)).pieces[0]).toMatchObject({
    reviewAttempt: 5, automaticFixesUsed: 2, ownerCycles: 2, acceptedRisk: outcome === 'accept',
    decisionId: outcome === 'accept' ? expect.any(String) : null,
  });
  expect(ports.calls.filter((call) => call === 'github.createComment')).toHaveLength(12);
});

it.each(['head', 'checks', 'connection', 'reviewer', 'stop'] as const)(
  'revalidates a receipted fix against the %s before any comment', async (change) => {
    const { runs, db, access, state } = fixture();
    const { runId, store, ports, fix, head, reviewer, pull } = await pendingPiece(db);
    access.open = async () => ports;
    const receipt = await runs.port.act(alice, runId, fix);
    if (change === 'head') ports.copilot.commit(pull.number, { 'src/p1.ts': 'changed' });
    if (change === 'reviewer') store.updateSession(reviewer.id, { active: true });
    const running = ports.tasks.tasksSince;
    ports.tasks.tasksSince = async (...args) => {
      if (change === 'checks') ports.state.statuses.set(head, [{ context: 'another-check', state: 'failure', url: null }]);
      if (change === 'connection') state.connection.generation++;
      if (change === 'stop') await runs.port.stop(alice, runId);
      return running(...args);
    };
    await runs.runNext();
    expect(ports.calls).not.toContain('github.createComment');
    expect(store.activeSession(runId, 'implementer', 'p1')).toBeUndefined();
    expect(store.reviewControl(runId, 'p1')?.ownerCycles).toBe(1);
    if (change === 'head') {
      expect(store.reviewControl(runId, 'p1')?.decision).toBeNull();
      expect(store.rounds(runId, 'p1')[0]?.state).toBe('discarded');
    }
    if (change === 'checks') {
      expect(store.run(runId)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
      expect(store.reviewControl(runId, 'p1')?.decision?.id).not.toBe(fix.decisionId);
    }
    if (change === 'stop') expect(store.run(runId)?.state).toBe('stopping');
    expect(await runs.port.act(alice, runId, fix)).toEqual(receipt);
  },
);

it('replays a checked piece decision after a refresh, even after the repository becomes unavailable', async () => {
  const { runs, db, access } = fixture();
  const { runId, store, accept, ports } = await pendingPiece(db);
  access.open = async () => ports;
  const first = await runs.port.act(alice, runId, accept);
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'ready', openFindings: 2 });
  await runs.port.refresh!(alice, runId);
  access.open = async () => { throw new RunAccessLost('ACCESS_LOST'); };
  const replay = await runs.port.act(alice, runId, accept);
  expect(replay.operationId).toBe(first.operationId);
  expect(store.pieceDecisions(runId)).toHaveLength(1);
});

it('reads the bound verdict and checks without a tick, new effect, command, or extra observation on overview polls', async () => {
  const { runs, db, access, enqueued } = fixture();
  const { runId, pieceId, ports, fix, store, effects, code, head } = await pendingPiece(db);
  const before = store.run(runId);
  access.open = async () => {
    expect(db.inTransaction).toBe(false);
    return ports;
  };
  const read = () => runs.port.pieceDecision!(alice, runId, fix.decisionId);
  for (let i = 0; i < 3; i++) {
    await runs.port.detail(alice, runId);
    await runs.port.overview!(alice, {});
  }
  expect(ports.calls).toEqual([]);
  const result = await read();
  expect(result).toMatchObject({
    status: 'current', reasonCode: null, runId, pieceId, decisionId: fix.decisionId, ownershipEpoch: 1,
    reviewedSha: code, branchHeadSha: head, reviewAttempt: 1, automaticFixesUsed: 2, ownerCycles: 0,
    acceptedRisk: false, reason: 'fix_limit',
    findings: [{ source: 'review', severity: 'high', path: 'src/p1.ts', summary: 'Skips a row.',
      criterionIndex: 1, criterion: 'No skipped rows.', evidence: 'First row missing.', suggestion: 'Use zero.' }],
    nativeFeedback: [], failedChecks: [{ name: 'cursor-check', source: 'check', outcome: 'error', url: null, attribution: 'unknown' }],
    actions: { requestFixReview: { available: true }, acceptPieceRisk: { available: true }, recheckPiece: { available: true } },
  });
  expect(JSON.stringify(result)).not.toMatch(/digest|guidance|claimedSession|providerRef/i);
  expect(ports.calls.filter((call) => call === 'github.checkRuns')).toHaveLength(1);
  expect(ports.calls.every((call) => /^github\.(pull|compareAncestry|compare|fileAt|workflowRuns|checkRuns|statuses)$/.test(call))).toBe(true);
  expect(store.run(runId)).toEqual(before);
  expect(store.pieceDecisions(runId)).toEqual([]);
  expect(effects.all(runId)).toEqual([]);
  expect(enqueued).toHaveLength(0);
});

it('conceals other owners, unknown, replaced and spent decision IDs before opening the repository', async () => {
  const { runs, db, access } = fixture();
  const { runId, fix, recheck, ports, store, pieceId } = await pendingPiece(db);
  const open = vi.fn(async () => ports);
  access.open = open;
  const read = (id: string, owner = alice) => runs.port.pieceDecision!(owner, runId, id);
  await expect(read('wrong-id')).rejects.toThrow('NOT_FOUND');
  await expect(read(fix.decisionId, { id: 'someone-else' })).rejects.toThrow('NOT_FOUND');
  expect(open).not.toHaveBeenCalled();
  await runs.port.act(alice, runId, recheck);
  const nextId = store.reviewControl(runId, pieceId)!.decision!.id;
  await expect(read(fix.decisionId)).rejects.toThrow('NOT_FOUND');
  await runs.port.act(alice, runId, { ...fix, decisionId: nextId, guidance: 'Synthetic owner guidance.' });
  await expect(read(nextId)).rejects.toThrow('NOT_FOUND');
  expect(open).toHaveBeenCalledTimes(2);
});

it.each([
  ['changed head', 'stale', 'PULL_CHANGED'],
  ['changed checks', 'stale', 'EVIDENCE_CHANGED'],
  ['cleared checks', 'stale', 'EVIDENCE_CHANGED'],
  ['pending checks', 'unavailable', 'CHECKS_PENDING'],
  ['gated checks', 'unavailable', 'CHECKS_AWAITING_APPROVAL'],
  ['unknown outcome', 'unavailable', 'REVIEW_EVIDENCE_UNAVAILABLE'],
  ['too many checks', 'unavailable', 'CHECK_EVIDENCE_TOO_LARGE'],
  ['missing document', 'stale', 'REVIEW_CHANGED'],
  ['malformed document', 'unavailable', 'VERDICT_UNAVAILABLE'],
] as const)('keeps disclosed failures read-only on %s until an explicit recheck', async (drift, status, reasonCode) => {
  const { runs, db, access } = fixture();
  const { runId, ports, store, control, head, fix, pieceId, pull } = await pendingPiece(db, alice.id, false);
  access.open = async () => ports;
  const { state } = ports;
  if (drift === 'changed head') ports.copilot.commit(pull.number, { 'src/changed.ts': 'later' });
  if (drift === 'changed checks') state.statuses.set(head, [{ context: 'other', state: 'failure', url: null }]);
  if (drift === 'cleared checks') state.statuses.delete(head);
  if (drift === 'pending checks') state.statuses.get(head)!.push({ context: 'other', state: 'pending', url: null });
  if (drift === 'gated checks') state.workflowRuns.push({
    id: 'gate', headSha: head, pullNumbers: [pull.number], status: 'action_required',
    event: 'pull_request', conclusion: 'action_required', url: null,
  });
  if (drift === 'unknown outcome') state.checkRuns.set(head, [{ name: 'job', status: 'completed', conclusion: null, url: null }]);
  if (drift === 'too many checks') state.statuses.set(head, Array.from({ length: 101 }, (_, i) => ({
    context: `check-${i}`, state: 'failure', url: null,
  })));
  if (drift === 'missing document') state.files.get(head)!.delete(reviewPath(42, pieceId, 1));
  if (drift === 'malformed document') state.files.get(head)!.set(reviewPath(42, pieceId, 1), 'No structured evidence.');
  const evidence = await runs.port.pieceDecision!(alice, runId, fix.decisionId);
  const unavailable = { available: false, reasonCode };
  expect(evidence).toMatchObject({
    status, reasonCode, branchHeadSha: head, decisionId: fix.decisionId, failedChecks: [{ name: 'cursor-check', outcome: 'error' }],
    actions: { requestFixReview: unavailable, acceptPieceRisk: unavailable, recheckPiece: { available: true } },
  });
  expect(store.reviewControl(runId, pieceId)).toEqual(control);
  expect(store.run(runId)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
  expect(ports.calls).not.toContain('github.approveWorkflowRun');
});

it('reads accepted risk on the original head when a later piece moves the PR and the provider goes away', async () => {
  const { runs, db, access } = fixture();
  const { runId, ports, store, pull, accept, code, head } = await pendingPiece(db);
  access.open = async () => ports;
  await runs.port.act(alice, runId, accept);
  ports.copilot.commit(pull.number, { 'src/later.ts': 'later' });
  store.setPull(runId, pull);
  access.open = async () => { throw new Error('Unexpected provider access'); };
  const result = await runs.port.pieceDecision!(alice, runId, accept.decisionId);
  expect(result).toMatchObject({
    status: 'accepted', reasonCode: null, acceptedRisk: true, reviewedSha: code, branchHeadSha: head,
    findings: [{ criterion: 'No skipped rows.', evidence: 'First row missing.', suggestion: 'Use zero.' }],
    failedChecks: [{ name: 'cursor-check', outcome: 'error' }],
    actions: { requestFixReview: { available: false }, acceptPieceRisk: { available: false }, recheckPiece: { available: false } },
  });
  expect((await runs.port.detail(alice, runId)).actions.merge?.available).toBe(false);
});

it.each([
  ['mirror', 'RUN_MIRRORED'], ['terminal', 'TERMINAL'], ['superseded', 'DECISION_CHANGED'],
  ['busy', 'SESSION_ACTIVE'], ['uncertain', 'EFFECT_UNCERTAIN'], ['disabled', 'RUNS_DISABLED'],
] as const)('keeps all actions unavailable without provider access on a %s disclosure', async (condition, reasonCode) => {
  const { runs, db, access, state } = fixture();
  const { runId, ports, fix, reviewer, store, effects, pieceId } = await pendingPiece(db);
  access.open = async () => { throw new Error('Unexpected provider access'); };
  if (condition === 'mirror') db.prepare("UPDATE runs SET sync_mode='mirrored' WHERE id=?").run(runId);
  if (condition === 'superseded') db.prepare('UPDATE runs SET ownership_epoch=2 WHERE id=?').run(runId);
  if (condition === 'terminal') store.transition(runId, ['needs_attention'], 'stopped');
  if (condition === 'busy') store.updateSession(reviewer.id, { active: true });
  if (condition === 'uncertain') {
    const row = effects.reserve({ runId, pieceId, generation: 1, kind: 'post_comment', subject: 'test' });
    effects.begin(row.id);
    effects.uncertain(row.id, 'PROVIDER_ERROR');
  }
  if (condition === 'disabled') state.settings = { mode: 'off' };
  const unavailable = { available: false, reasonCode };
  const evidence = await runs.port.pieceDecision!(alice, runId, fix.decisionId);
  expect(evidence).toMatchObject({
    status: 'unavailable', reasonCode,
    actions: { requestFixReview: unavailable, acceptPieceRisk: unavailable, recheckPiece: unavailable },
  });
  if (condition === 'mirror' || condition === 'terminal' || condition === 'superseded') {
    expect((await runs.port.detail(alice, runId)).pendingItems).toEqual([]);
    expect((await runs.port.overview!(alice, {})).runs[0]?.pendingItems).toEqual([]);
  }
  expect(ports.calls).toEqual([]);
});

it('prefers read-only repository access and respects provider backoff, credential loss and connection replacement', async () => {
  const { db, state, access, runs } = fixture();
  const { runId, ports, fix } = await pendingPiece(db);
  access.open = async () => { throw new Error('No model access'); };
  const read = () => runs.port.pieceDecision!(alice, runId, fix.decisionId);
  access.openRepository = async () => ports.github;
  expect((await read()).status).toBe('current');
  ports.github.pull = async () => { throw new ApiFailure('RATE_LIMITED', 60); };
  await expect(read()).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 60 });
  access.openRepository = async () => { throw new ApiFailure('PROVIDER_ERROR'); };
  expect(await read()).toMatchObject({ status: 'unavailable', reasonCode: 'REVIEW_EVIDENCE_UNAVAILABLE' });
  access.openRepository = async () => { throw new RunAccessLost('REAUTH_REQUIRED'); };
  await expect(read()).rejects.toThrow('GRANT_REAUTH_REQUIRED');
  access.openRepository = async () => {
    state.connection.generation++;
    return ports.github;
  };
  ports.github.pull = async () => null;
  await expect(read()).rejects.toThrow('ACCESS_UNVERIFIED');
});

it('withholds only the action that cannot fit the unabridged disclosure and a claimed session', async () => {
  const { db, access, runs } = fixture();
  const { runId, store, ports, control, head, pieceId, recheck, fix } = await pendingPiece(db);
  access.open = async () => ports;
  const statuses = Array.from({ length: 32 }, (_, i) => ({
    context: `check-${i}`, state: 'failure' as const, url: `https://checks.example/${'a'.repeat(1_967)}`,
  }));
  const bytes = Buffer.byteLength(JSON.stringify({
    ...control.decision, id: '0'.repeat(36),
    failingChecks: statuses.map(({ context, state, url }) => ({ name: context, outcome: state, url })),
  }));
  statuses[0]!.url = statuses[0]!.url.slice(0, 65_530 - bytes);
  ports.state.statuses.set(head, statuses);
  await runs.port.act(alice, runId, recheck);
  const decisionId = store.reviewControl(runId, pieceId)!.decision!.id;
  const result = await runs.port.pieceDecision!(alice, runId, decisionId);
  expect(result.failedChecks).toHaveLength(32);
  await expect(runs.port.act(alice, runId, { ...fix, decisionId })).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(result.actions).toEqual({
    requestFixReview: { available: false, reasonCode: 'CHECK_EVIDENCE_TOO_LARGE' },
    acceptPieceRisk: { available: true }, recheckPiece: { available: true },
  });
});

it('replays a queued duplicate before reopening the repository after an outage', async () => {
  const { runs, db, access } = fixture();
  const { runId, store, ports, fix } = await pendingPiece(db);
  let opens = 0;
  access.open = async () => {
    expect(db.inTransaction).toBe(false);
    if (++opens > 1) throw new RunAccessLost('ACCESS_LOST');
    return ports;
  };
  const [first, replay, changed] = await Promise.allSettled([
    runs.port.act(alice, runId, fix),
    runs.port.act(alice, runId, fix),
    runs.port.act(alice, runId, { ...fix, guidance: 'Another instruction.' }),
  ]);
  expect(first).toMatchObject({ status: 'fulfilled', value: { operationId: expect.any(String) } });
  expect(replay).toEqual(first);
  expect(changed).toMatchObject({ status: 'rejected', reason: { code: 'REQUEST_ID_REUSED' } });
  expect(opens).toBe(1);
  expect(store.pieceDecisions(runId)).toHaveLength(1);
});

it('rejects a connection replacement during a piece decision and conceals generic retries under recovery', async () => {
  const { runs, db, access, state } = fixture();
  const { runId, store, ports, fix, pieceId } = await pendingPiece(db);
  access.open = async () => ports;
  vi.spyOn(ports.github, 'checkRuns').mockImplementationOnce(async () => {
    state.connection.generation++;
    return [];
  });
  await expect(runs.port.act(alice, runId, fix)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(store.pieceDecisions(runId)).toEqual([]);
  store.block(runId, 'needs_auth', 'REAUTH_REQUIRED');
  store.updatePiece(runId, pieceId, { blocker: 'reviewer_failed' });
  const detail = await runs.port.detail(alice, runId);
  expect(detail.pieces[0]?.actions).toMatchObject({
    retryPiece: { available: false }, retryReview: { available: false }, skipPiece: { available: false },
  });
  expect(detail.pendingItems?.map(({ type }) => type)).toEqual(['reconnect']);
  const overview = await runs.port.overview!(alice, {});
  expect(overview.runs[0]?.pendingItems.map(({ type }) => type)).toEqual(['reconnect']);
});

it('permits only review recovery if the independent reassessment after drift fails', async () => {
  const { runs, db, access } = fixture();
  const { runId, store, ports, pull, accept, pieceId } = await pendingPiece(db);
  access.open = async () => ports;
  ports.copilot.commit(pull.number, { 'src/p1.ts': 'different code' });
  await expect(runs.port.act(alice, runId, accept)).rejects.toThrow('ACTION_UNAVAILABLE');
  store.updatePiece(runId, pieceId, { blocker: 'reviewer_failed' });
  store.block(runId, 'needs_attention', 'PIECES_BLOCKED');
  const detail = await runs.port.detail(alice, runId);
  expect(detail.pieces[0]?.actions).toMatchObject({
    retryPiece: { available: false }, retryReview: { available: true }, skipPiece: { available: false },
  });
  expect(detail.pendingItems?.map(({ type }) => type)).toEqual(['retry_review']);
  expect(() => runs.port.act(alice, runId, { action: 'skip_piece', requestId: 'skip', pieceId })).toThrow('ACTION_UNAVAILABLE');
  await runs.port.act(alice, runId, { action: 'retry_review', requestId: 'retry', pieceId });
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'in_review', blocker: null, roundsUsed: 2 });
});

it('lists CAPABILITY_UNAVAILABLE when runs are not offered', async () => {
  const world = fixture({ mode: 'off' });
  const { runs, state } = world;
  expect(problem(() => runs.port.list(alice, 'conn', active))).toBe('CAPABILITY_UNAVAILABLE');
  state.settings = offered;
  expect(problem(() => runs.port.list(alice, 'gone', active))).toBe('CAPABILITY_UNAVAILABLE');
  expect(await runs.port.list(alice, 'conn', active)).toEqual({ items: [], nextCursor: null });
  const runId = await awaitingApproval(world);
  // The requester's own runs stay listed, so they can still be stopped once runs are turned off.
  state.settings = { mode: 'off' };
  expect(await runs.port.list(alice, 'conn', active)).toMatchObject({ items: [{ runId }] });
  await runs.port.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'reject' });
  expect(problem(() => runs.port.list(alice, 'conn', active))).toBe('CAPABILITY_UNAVAILABLE');
});

it('holds active runs while team runs are off for them, and resumes them once they are back on', async () => {
  const world = fixture();
  const { runs, state, ports, clock, enqueued } = world;
  const factory = factoryRun(world);
  state.settings = { mode: 'off' };
  await runs.runNext();
  const held = await runs.port.detail(alice, factory);
  expect(held).toMatchObject({ run: { state: 'needs_attention' }, attention: { code: 'RUNS_DISABLED', note: null } });
  expect(held.actions.stop).toEqual({ available: true });
  expect(enqueued).toEqual([]);

  state.settings = offered;
  clock.now += pollMs.parked;
  await runs.runNext();
  expect((await runs.port.detail(alice, factory)).run.state).toBe('planning');
  expect(enqueued).toHaveLength(1);

  // Only factory-managed work is enabled now, so a GitHub-managed run is held too.
  await runs.port.stop(alice, factory);
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 43, id: '100043', url: 'https://github.com/org/repo/issues/43' });
  const github = await runs.port.start(alice, 'conn', startRun({ startRequestId: 'start-2', workItemKey: '43' }));
  state.settings = { mode: 'factory_managed' };
  await runs.runNext();
  await runs.runNext();
  expect((await runs.port.detail(alice, factory)).run.state).toBe('stopped');
  expect(await runs.port.detail(alice, github.runId)).toMatchObject({ run: { state: 'needs_attention' }, attention: { code: 'RUNS_DISABLED' } });
});

it("names an issue's run and closes Start run on it, and leaves issues alone where runs aren't offered", async () => {
  const world = fixture({ mode: 'off' });
  const { runs, state, db, clock } = world;
  const row = (key: string) => ({
    key, title: `Issue ${key}`, url: `https://github.com/org/repo/issues/${key}`, state: 'open' as const, author: null,
    createdAt: '2026-11-28T10:00:00.000Z', assignees: [], revision: null, taskId: null, linkedPr: null,
    launch: { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' },
  });
  expect(runs.issueRows(alice, 'conn')(row('42'))).toEqual(row('42'));
  expect(runs.issueRows(alice, 'gone')(row('42'))).toEqual(row('42'));
  state.settings = { mode: 'factory_managed' };
  expect(runs.issueRows(alice, 'conn')(row('42'))).toEqual({ ...row('42'), run: null });
  const runId = await awaitingApproval(world);
  await runs.port.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'approve' });
  const store = createRunStore(db, () => clock.now);
  store.updatePiece(runId, 'p1', { issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43' });
  store.updatePiece(runId, 'p2', { issueNumber: 44, issueId: '100044', issueUrl: 'https://github.com/org/repo/issues/44' });
  const relate = runs.issueRows(alice, 'conn');
  expect(relate(row('42'))).toEqual({
    ...row('42'), run: { runId, relation: 'parent' }, launch: { available: false, reasonCode: 'RUN_ALREADY_ACTIVE' },
  });
  expect(relate(row('44'))).toEqual({
    ...row('44'), run: { runId, relation: 'piece' }, launch: { available: false, reasonCode: 'PIECE_OF_ACTIVE_RUN' },
  });
  expect(relate(row('45'))).toEqual({ ...row('45'), run: null });
  // Turning runs off still names the requester's run on its issues.
  state.settings = { mode: 'off' };
  expect(runs.issueRows(alice, 'conn')(row('43'))).toMatchObject({ run: { runId, relation: 'piece' } });
  expect(runs.issueRows(alice, 'conn')(row('45'))).toEqual(row('45'));
});

it("reads the requester's run commands as completed operations", async () => {
  const world = fixture();
  const { runs } = world;
  const runId = await awaitingApproval(world);
  const decision = await runs.port.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'approve' });
  const stop = await runs.port.stop(alice, runId);
  expect(runs.operation(alice, decision.operationId))
    .toEqual({ id: decision.operationId, kind: 'plan_decision', state: 'completed', problemCode: null });
  expect(runs.operation(alice, stop.operationId)).toMatchObject({ kind: 'stop_run', state: 'completed' });
  expect(runs.operation({ id: 'mallory' }, stop.operationId)).toBeUndefined();
  expect(runs.operation(alice, 'missing')).toBeUndefined();
});

// Acceptance: an account with models from only one family.
it('offers a reviewer of the same family when the account enables no other, and starts a factory-managed run with sameFamily', async () => {
  const world = fixture();
  const { runs, state } = world;
  state.catalog = {
    models: [catalogModel('gpt-5', 'enabled', ['low', 'high']), catalogModel('gpt-5-mini', 'enabled'),
      catalogModel('claude-sonnet-4', 'disabled')],
    quota: null,
    credits: null,
  } as CopilotCatalogDto;
  const options = await runs.port.options(alice, 'conn', {});
  expect(options.models.items.map(({ id, family }) => [id, family])).toEqual([['gpt-5', 'openai'], ['gpt-5-mini', 'openai']]);
  expect(options.defaults).toEqual({
    workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' }, reviewer: { model: 'gpt-5' },
    merger: { model: 'auto' },
  });
  const accepted = await runs.port.start(alice, 'conn', startRun({
    workMode: 'factory_managed',
    planner: { model: 'gpt-5', reasoningEffort: 'low' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'gpt-5-mini' },
    merger: { model: 'auto' },
  }));
  const detail = await runs.port.detail(alice, accepted.runId);
  expect(detail).toMatchObject({
    run: { workMode: 'factory_managed', state: 'planning' },
    planner: { model: 'gpt-5', reasoningEffort: 'low' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'gpt-5-mini', reasoningEffort: null, sameFamily: true },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });
});

it('re-implements a failed factory-managed piece with retry guidance on the next tick', async () => {
  const world = fixture();
  const { runs, db, clock, enqueued } = world;
  const runId = await awaitingApproval(world);
  await runs.port.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'approve' });
  const store = createRunStore(db, () => clock.now);
  store.updatePiece(runId, 'p1', { state: 'implementing', blocker: 'implementer_failed' });
  await runs.port.act(alice, runId, { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1', guidance: 'Add unit tests' });
  clock.now += reconcileDelayMs;
  await runs.runNext();
  const [piece] = (await runs.port.detail(alice, runId)).pieces;
  expect(piece).toMatchObject({ id: 'p1', state: 'implementing', blocker: null });
  expect(enqueued.at(-1)).toMatchObject({ runId, passKind: 'implement_piece' });
});

// Acceptance: a start on an issue that is a piece of an active run.
it("refuses a start on a piece of an active run, by the run's records and by the piece's marker", async () => {
  const world = fixture();
  const { runs, ports, db, clock } = world;
  const runId = await awaitingApproval(world);
  await runs.port.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'approve' });
  const store = createRunStore(db, () => clock.now);
  // Before recording piece issue numbers, a piece's issue with its marker is refused.
  const marked = ports.state.issues.find(({ number }) => number === 42)!;
  ports.state.issues.push({ ...marked, number: 50, id: '100050', url: 'https://github.com/org/repo/issues/50',
    body: `Document the cursor.\n\n${marker(runId, 'issue:p2')}` });
  const start = (requestId: string, workItemKey: string) =>
    Promise.resolve(runs.port.start(alice, 'conn', startRun({ startRequestId: requestId, workItemKey }))).catch((error: unknown) => error);
  expect(await start('start-2', '50')).toMatchObject({ code: 'PIECE_OF_ACTIVE_RUN' });
  // Once recorded on a piece, the run's records name the piece even if its issue no longer carries the marker.
  ports.state.issues.push({ ...marked, number: 51, id: '100051', url: 'https://github.com/org/repo/issues/51', body: 'The marker was edited out.' });
  store.updatePiece(runId, 'p1', { issueNumber: 51, issueId: '100051', issueUrl: 'https://github.com/org/repo/issues/51' });
  expect(await start('start-3', '51')).toMatchObject({ code: 'PIECE_OF_ACTIVE_RUN' });
  expect(await start('start-4', '42')).toMatchObject({ code: 'RUN_ALREADY_ACTIVE' });
  expect((await runs.port.list(alice, 'conn', active)).items.map(({ runId: id }) => id)).toEqual([runId]);
  // A piece of a run that ended is free to start its own run.
  await runs.port.stop(alice, runId);
  store.transition(runId, ['stopping'], 'stopped');
  expect(await start('start-5', '51')).toMatchObject({ runId: expect.any(String), state: 'planning' });
});

it('offers only the enabled catalog models, and saves run defaults', async () => {
  const { runs, state, catalog } = fixture();
  const options = await runs.port.options(alice, 'conn', {});
  expect(options.models).toEqual({
    availability: { available: true },
    items: [
      { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['low', 'high'], workModes: ['github_managed', 'factory_managed', 'byoc'] },
      { id: 'claude-sonnet-4', name: 'CLAUDE-SONNET-4', family: 'anthropic', supportedEfforts: [],
        workModes: ['github_managed', 'factory_managed', 'byoc'] },
    ],
  });
  expect(catalog).toHaveBeenCalledWith(alice, 'copilot');
  expect(options.defaults).toEqual({
    workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' }, reviewer: { model: 'claude-sonnet-4' },
    merger: { model: 'auto' },
  });
  expect(await runs.port.defaults(alice)).toEqual({
    workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null, mergerModel: null,
  });
  const saved = {
    workMode: 'github_managed', plannerModel: 'gpt-5', implementerModel: 'claude-sonnet-4',
    reviewerModel: 'gpt-5', mergerModel: 'claude-sonnet-4',
  } as const;
  expect(await runs.port.saveDefaults(alice, saved)).toEqual(saved);
  expect(await runs.port.defaults(alice)).toEqual(saved);
  const legacy = {
    workMode: saved.workMode, plannerModel: saved.plannerModel, implementerModel: saved.implementerModel,
    reviewerModel: saved.reviewerModel,
  };
  expect(await runs.port.saveDefaults(alice, legacy)).toEqual(saved);
  expect(await runs.port.defaults(alice)).toEqual(saved);
  expect((await runs.port.options(alice, 'conn', {})).defaults).toEqual({
    workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'claude-sonnet-4' }, reviewer: { model: 'gpt-5' },
    merger: { model: 'claude-sonnet-4' },
  });
  state.catalog = { models: null, quota: null, credits: null };
  expect((await runs.port.options(alice, 'conn', {})).models).toEqual({
    availability: { available: false, reasonCode: 'MODELS_UNAVAILABLE' }, items: [],
  });
});

it('lists no models without a catalog', async () => {
  const { runs } = fixture(offered, { catalog: false });
  expect((await runs.port.options(alice, 'conn', {})).models.availability).toEqual({ available: false, reasonCode: 'MODELS_UNAVAILABLE' });
});

it('opens runs with the requester grants when no access is given', async () => {
  const world = fixture(offered, { access: false });
  const { runs, db, clock } = world;
  // The identity names no Copilot account for the connection's identity, so neither a start nor a run can act.
  expect((await runs.port.options(alice, 'conn', {})).start).toEqual({ available: false, reasonCode: 'ACCOUNT_CHANGED' });
  const runId = createRunStore(db, () => clock.now).createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main', requesterLogin: 'alice',
    requesterGithubId: '14', workItemKey: '42', parentIssueNumber: 42, title: 'Fix pagination on large imports',
    issueUrl: 'https://github.com/org/repo/issues/42', workMode: 'factory_managed', planner: { model: 'gpt-5', reasoningEffort: null },
    implementer: { model: 'gpt-5', reasoningEffort: null }, reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });
  const effects = createRunEffects(db, () => clock.now);
  const effect = effects.reserve({ runId, pieceId: null, kind: 'create_issue', subject: 'issue:p1', generation: 1 });
  effects.begin(effect.id);
  runs.recoverInterrupted();
  expect(effects.find(runId, 'create_issue', 'issue:p1')?.state).toBe('uncertain');
  await runs.runNext();
  expect(await runs.port.detail(alice, runId)).toMatchObject({
    run: { state: 'needs_auth' }, attention: { code: 'ACCOUNT_CHANGED', note: null },
  });
});

it('refreshes a run immediately, reads live PR details & plan docs, and merges through the ledger', async () => {
  const world = fixture();
  const { runs, db, ports, clock } = world;
  const store = createRunStore(db, () => clock.now);
  const runId = store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '42', parentIssueNumber: 42, title: 'Live flow',
    issueUrl: 'https://github.com/org/repo/issues/42', workMode: 'github_managed',
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });

  // No PR yet -> live pull returns { pull: null }
  expect(await runs.port.pull!(alice, runId)).toEqual({ pull: null });

  // Seed draft PR with plan.md, adr.md, and checks; refresh advances immediately
  const { pullNumber } = ports.copilot.openPull({
    closes: 42,
    files: {
      'docs/plans/issue-42/plan.md': '# Plan\n\n```json\n{"summary":"S","pieces":[{"id":"p1","title":"T","scope":"Sc","acceptanceChecks":["C"],"dependsOn":[]}]}\n```\n',
      'docs/plans/issue-42/adr.md': '# ADR\n\nDecision.',
    },
  });
  const pull = ports.state.pulls[0]!;
  Object.assign(pull, { title: 'Add plan for #42', mergeable: true, mergeableState: 'clean', additions: 40, deletions: 2, changedFiles: 2 });
  ports.state.checkRuns.set(pull.headSha, [
    { name: 'build', status: 'completed', conclusion: 'success', url: 'https://github.com/org/repo/runs/1' },
    { name: 'optional', status: 'completed', conclusion: 'skipped', url: null },
    { name: 'analysis', status: 'completed', conclusion: 'neutral', url: null },
  ]);
  store.setPull(runId, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(runId, ['planning'], 'ready_for_review');
  store.startConflictStage(runId, pull.headSha);
  store.updateConflictStage(runId, { outcome: 'skipped', expectedHeadSha: pull.headSha });

  const live = await runs.port.pull!(alice, runId);
  expect(live.pull).toMatchObject({
    number: pullNumber, title: 'Add plan for #42', draft: true, mergeable: true, mergeableState: 'clean',
    additions: 40, deletions: 2, changedFiles: 2,
    checks: { passed: 1, failed: 0, pending: 0, total: 3 },
    documents: { plan: expect.stringContaining('# Plan'), adr: '# ADR\n\nDecision.' },
  });

  const refreshed = await runs.port.refresh!(alice, runId);
  expect(refreshed.run.state).toBe('ready_for_review');

  const merged = await runs.port.merge!(alice, runId, {
    requestId: 'merge-1', method: 'squash', expectedHeadSha: pull.headSha,
  });
  expect(merged.statusCode).toBe(200);
  expect(merged.detail.run.state).toBe('completed');

  // After a repository reconnect (GENERATION_ADVANCED), reading live PR details on a completed run still succeeds,
  // second-attempt REAUTH_REQUIRED maps cleanly to AUTH_REQUIRED (not 500), and documents read at stored revision SHA.
  const openSpy = vi.spyOn(world.access, 'open');
  clock.now += 20_000;
  openSpy.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  const afterReconnect = await runs.port.pull!(alice, runId);
  expect(afterReconnect.pull?.number).toBe(pullNumber);
  // Within 15s TTL, repeated pull() is served from cache without extra GitHub calls.
  const callsBeforeCache = ports.calls.length;
  expect((await runs.port.pull!(alice, runId)).pull?.number).toBe(pullNumber);
  expect(ports.calls.length).toBe(callsBeforeCache);
  clock.now += 20_000;
  openSpy.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2))
    .mockRejectedValueOnce(new RunAccessLost('REAUTH_REQUIRED'));
  await expect(runs.port.pull!(alice, runId)).rejects.toMatchObject({ code: 'GRANT_REAUTH_REQUIRED' });
});

async function displayedPullFile() {
  const { db, clock, runs, ports } = fixture();
  const store = createRunStore(db, () => clock.now);
  const run = seedRun(db, store);
  ports.copilot.openPull({ closes: 42, files: { 'src/a.ts': '' } });
  const pull = ports.state.pulls[0]!;
  pull.baseSha = fakeBaseMainSha;
  store.setPull(run.id, { number: pull.number, url: pull.url, headSha: pull.headSha });
  const displayed = (await runs.port.pull!(alice, run.id)).pull!;
  const row = displayed.files[0]!;
  const query = {
    headSha: displayed.headSha, baseSnapshot: displayed.baseSnapshot!, fileId: row.fileId!, fileProof: row.fileProof!,
  };
  return { runs, ports, run, pull, query };
}

it.each([
  { change: 'base commit', patch: { baseSha: 'b'.repeat(40) } },
  { change: 'base branch', patch: { baseRef: 'release' } },
])('invalidates a displayed listing when the $change moves before a file read with the same head', async ({ patch }) => {
  const { runs, ports, run, pull, query } = await displayedPullFile();
  Object.assign(pull, patch);
  await expect(runs.port.pullFile!({ id: 'bob' }, run.id, query)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(runs.port.pullFile!(alice, run.id, { ...query, fileId: 'f'.repeat(64) }))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect((await runs.port.pull!(alice, run.id)).pull?.files[0]?.fileId).toBe(query.fileId);
  await expect(runs.port.pullFile!(alice, run.id, query)).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' });
  expect(ports.calls).not.toContain('github.previewPullFile');
  const fresh = (await runs.port.pull!(alice, run.id)).pull!;
  expect(fresh.headSha).toBe(query.headSha);
  expect(fresh.baseSnapshot).not.toBe(query.baseSnapshot);
  expect(fresh.files[0]?.fileId).not.toBe(query.fileId);
});

it.each([
  { change: 'head', patch: { headSha: 'c'.repeat(40) } },
  { change: 'base', patch: { baseSha: 'b'.repeat(40) } },
])('invalidates a missing preview when the $change moves during the provider listing', async ({ patch }) => {
  const { runs, ports, run, pull, query } = await displayedPullFile();
  ports.github.previewPullFile = async () => {
    Object.assign(pull, patch);
    pull.files = [{ path: 'src/renamed.ts', previousPath: 'src/a.ts' }];
    throw new ApiFailure('NOT_FOUND');
  };
  await expect(runs.port.pullFile!(alice, run.id, query)).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' });
  const fresh = (await runs.port.pull!(alice, run.id)).pull!;
  expect(fresh.files[0]?.path).toBe('src/renamed.ts');
  expect(fresh.files[0]?.fileId).not.toBe(query.fileId);
});

it('covers live pull caching, eviction, statuses, access failures, refresh on terminal runs, uncertain merge, connections, and cost hydration', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
  `);
  const clock = { now: 1_000_000 };
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  let grantState: 'valid' | 'denied' = 'valid';
  const openRepository = vi.fn(async () => ports.github);
  const runs = createRuns({
    db,
    options: { settings: () => offered },
    fetcher: vi.fn<typeof fetch>(),
    cursorKey: new Uint8Array(32).fill(3),
    identity: {
      repositoryContext: (connectionId: string) => connectionId === 'conn' ? connection : undefined,
      readGrant: () => grantState,
      readTokens: () => Promise.reject(new Error('unused')),
      readCopilotToken: () => Promise.reject(new Error('unused')),
      copilotLaunchAccount: () => undefined,
      copilotAccounts: () => ({
        items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
        defaultAccountId: 'copilot',
      }),
      connections: () => ({
        items: [{
          id: 'conn', repoId: 'repo', name: 'org/repo', provider: 'github', host: 'github.com',
          repositoryUrl: 'https://github.com/org/repo', accountLabel: 'alice', state: 'connected', access: 'checked',
        }],
      }),
    },
    access: { open: async () => ports, openRepository, forRequester: async () => ports },
    now: () => clock.now,
  });

  // identity.connections is wired into overview.
  expect((await runs.port.overview!(alice, { days: '7' })).repositories).toMatchObject([{ connectionId: 'conn', name: 'org/repo' }]);

  const store = createRunStore(db, () => clock.now);
  const makeRun = (issue: number) => store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issue), parentIssueNumber: issue,
    title: `Run ${issue}`, issueUrl: `https://github.com/org/repo/issues/${issue}`, workMode: 'github_managed',
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });

  const runA = makeRun(42);
  const runB = makeRun(43);

  // visibleRun rejects missing runs, wrong requester, and denied grants.
  await expect(runs.port.pull!(alice, 'missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(runs.port.pull!({ id: 'bob' }, runA)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  grantState = 'denied';
  await expect(runs.port.pull!(alice, runA)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  grantState = 'valid';

  // PR deleted on GitHub returns { pull: null }.
  store.setPull(runA, { number: 999, url: 'https://github.com/org/repo/pull/999', headSha: 'deadbeef' });
  expect(await runs.port.pull!(alice, runA)).toEqual({ pull: null });
  expect(openRepository).toHaveBeenCalledOnce();

  // Open a PR with no plan/adr files, optional metadata omitted, and pending/success/failure commit statuses.
  const { pullNumber: prA } = ports.copilot.openPull({ closes: 42, files: { 'src/a.ts': '' } });
  const pullA = ports.state.pulls.find((p) => p.number === prA)!;
  pullA.baseSha = fakeBaseMainSha;
  delete pullA.title;
  delete pullA.mergeable;
  delete pullA.mergeableState;
  delete pullA.additions;
  delete pullA.deletions;
  delete pullA.changedFiles;
  ports.state.statuses.set(pullA.headSha, [
    { context: 'ci/pending', state: 'pending', url: null },
    { context: 'ci/ok', state: 'success', url: 'https://ci.example/1' },
    { context: 'ci/fail', state: 'failure', url: 'https://ci.example/2' },
  ]);
  store.setPull(runA, { number: prA, url: pullA.url, headSha: pullA.headSha });
  store.transition(runA, ['planning'], 'ready_for_review');
  store.startConflictStage(runA, pullA.headSha);
  store.updateConflictStage(runA, { outcome: 'skipped', expectedHeadSha: pullA.headSha });

  const liveA = await runs.port.pull!(alice, runA);
  expect(liveA.pull).toMatchObject({
    title: `Pull request #${prA}`,
    mergeable: null, mergeableState: null, additions: null, deletions: null, changedFiles: 1,
    checks: { passed: 1, failed: 1, pending: 1, total: 3 },
    documents: { plan: null, adr: null, planTruncated: false, adrTruncated: false },
  });

  const row = liveA.pull!.files[0]!;
  const query = { fileId: row.fileId!, fileProof: row.fileProof!, headSha: pullA.headSha, baseSnapshot: liveA.pull!.baseSnapshot! };
  expect(query.fileId).toMatch(/^[a-f0-9]{64}$/);
  await expect(runs.port.pullFile!(alice, runA, query)).resolves.toEqual({
    headSha: query.headSha, fileId: query.fileId, source: { state: 'text', text: '' }, diff: { state: 'unavailable' },
  });
  await expect(runs.port.pullFile!(alice, runA, { ...query, fileId: 'b'.repeat(64) })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(runs.port.pullFile!(alice, runA, { ...query, baseSnapshot: 'b'.repeat(64) })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  const files = pullA.files;
  pullA.files = [];
  await expect(runs.port.pullFile!(alice, runA, query)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  pullA.files = files;
  await expect(runs.port.pullFile!(alice, runB, query)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  grantState = 'denied';
  await expect(runs.port.pullFile!(alice, runA, query)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  grantState = 'valid';
  pullA.headRepoId = 'fork';
  await expect(runs.port.pullFile!(alice, runA, query)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  pullA.headRepoId = '7';
  await expect(runs.port.pullFile!(alice, runA, { ...query, headSha: 'a'.repeat(40) })).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' });
  const preview = ports.github.previewPullFile;
  for (const [move, code] of [
    [() => { pullA.baseSha = 'b'.repeat(40); }, 'SNAPSHOT_CHANGED'],
    [() => { pullA.baseRef = 'release'; }, 'SNAPSHOT_CHANGED'],
    [() => { pullA.headSha = 'c'.repeat(40); }, 'SNAPSHOT_CHANGED'],
    [() => { grantState = 'denied'; }, 'NOT_FOUND'],
  ] as const) {
    ports.github.previewPullFile = async (...args) => {
      const data = await preview(...args);
      move();
      return data;
    };
    await expect(runs.port.pullFile!(alice, runA, query)).rejects.toMatchObject({ code });
    if (code === 'SNAPSHOT_CHANGED') {
      const fresh = await runs.port.pull!(alice, runA);
      expect(fresh.pull?.headSha).toBe(pullA.headSha);
      expect(fresh.pull?.files[0]?.fileId).not.toBe(query.fileId);
    }
    pullA.headSha = query.headSha;
    pullA.baseSha = fakeBaseMainSha;
    pullA.baseRef = liveA.pull!.baseRef;
    grantState = 'valid';
  }
  ports.github.previewPullFile = preview;

  // After TTL expires (without clearing run caches), filesBySha and docsBySha serve cached entries.
  clock.now += 20_000;
  const pullFilesBefore = ports.calls.filter((c) => c === 'github.pullFiles').length;
  await runs.port.pull!(alice, runA);
  expect(ports.calls.filter((c) => c === 'github.pullFiles').length).toBe(pullFilesBefore);

  // Cache a second run so clearRunCaches skips unrelated run keys when refreshing runA.
  const { pullNumber: prB } = ports.copilot.openPull({ closes: 43, files: { 'src/b.ts': '2' } });
  const pullB = ports.state.pulls.find((p) => p.number === prB)!;
  store.setPull(runB, { number: prB, url: pullB.url, headSha: pullB.headSha });
  await runs.port.pull!(alice, runB);

  // Exceed maxCacheEntries (64) to exercise oldest-entry eviction in cacheSet.
  for (let i = 0; i < 65; i += 1) {
    ports.copilot.commit(prB, { 'src/b.ts': `v${i}` });
    clock.now += 20_000;
    await runs.port.pull!(alice, runB);
  }

  // openForLivePull rethrows non-GENERATION_ADVANCED RunAccessLost mapped via pullAccessProblem, and rethrows unknown errors raw.
  clock.now += 20_000;
  openRepository.mockRejectedValueOnce(new RunAccessLost('ACCESS_LOST'));
  await expect(runs.port.pull!(alice, runA)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  const rawError = new ApiFailure('PROVIDER_ERROR');
  openRepository.mockRejectedValueOnce(rawError);
  await expect(runs.port.pull!(alice, runA)).rejects.toBe(rawError);

  // Uncertain merge returns 202.
  pullA.draft = false;
  pullA.mergeable = true;
  pullA.mergeableState = 'clean';
  ports.fault('github.mergePull', 'lose');
  const uncertain = await runs.port.merge!(alice, runA, {
    requestId: 'merge-uncertain', method: 'squash', expectedHeadSha: pullA.headSha,
  });
  expect(uncertain.statusCode).toBe(202);

  // Refreshing a terminal run returns its detail without advancing the engine.
  store.transition(runB, ['planning'], 'stopped');
  const callsBeforeTerminalRefresh = ports.calls.length;
  const terminalDetail = await runs.port.refresh!(alice, runB);
  expect(terminalDetail.run.state).toBe('stopped');
  expect(ports.calls.length).toBe(callsBeforeTerminalRefresh);

  // hydrateCosts runs with the provided signalScope.
  await runs.hydrateCosts(new AbortController().signal, (_sig, work) => work());

  // Omitted optional identity.connections falls back cleanly to empty connections, insightsSource reads cleanly, and defaults returns empty defaults for a new user.
  const noConns = fixture();
  expect((await noConns.runs.port.overview!({ id: 'nobody' }, { days: '7' })).repositories).toEqual([]);
  expect([
    ...noConns.runs.insightsSource.insightsMaterials({
      requesterId: 'nobody',
      connectionIds: [],
      start: 0,
      end: 1_000_000,
    }),
  ]).toEqual([]);
  expect(noConns.runs.insightsSource.insightsRevision()).toBeTypeOf('string');
  expect(await noConns.runs.port.defaults!({ id: 'nobody' })).toEqual({
    workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null, mergerModel: null,
  });
  vi.restoreAllMocks();
});

function syncFixture(extra?: { activityBus?: import('./activity/bus.js').ActivityEventBus }) {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
  `);
  const clock = { now: 1_000_000 };
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  ports.state.files.set(fakeBaseMainSha, new Map());
  const instance = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Alex-Workstation',
    newId: () => 'instance-device-1',
    now: () => clock.now,
  });
  const metadataStore = createMetadataStore(db, () => clock.now);
  const enqueued: Array<{
    connectionId: string; userId: string; runId: string; snapshotVersion: number; urgent: boolean; at: number;
  }> = [];
  const recordedWorkItems: Array<{ workItemKey: string; issueUrl: string; title: string; origin: string }> = [];
  const workItemRunChanges: Array<{ connectionId: string; userId: string; workItemKey: string }> = [];

  const metadataSync = {
    enqueueRunSnapshot: vi.fn((
      connectionId: string,
      userId: string,
      runId: string,
      snapshotVersion: number,
      opts?: { urgent?: boolean },
    ) => {
      const urgent = opts?.urgent ?? true;
      enqueued.push({ connectionId, userId, runId, snapshotVersion, urgent, at: clock.now });
      metadataStore.enqueueOutbox({
        connectionId,
        userId,
        entityKind: 'run',
        entityKey: runId,
        repositoryPath: `runs/${runId}.json`,
        targetVersion: snapshotVersion,
        readyAt: urgent ? clock.now : clock.now + 60_000,
      });
    }),
    recordCreatedWorkItem: vi.fn((_requester, _conn, input) => {
      recordedWorkItems.push({
        workItemKey: input.workItemKey,
        issueUrl: input.issueUrl,
        title: input.title,
        origin: input.origin,
      });
    }),
    notifyWorkItemRunChanged: vi.fn((connectionId: string, userId: string, workItemKey: string) => {
      workItemRunChanges.push({ connectionId, userId, workItemKey });
    }),
  };

  const identity = {
    repositoryContext: (connectionId: string) => connectionId === 'conn' ? connection : undefined,
    readGrant: (connectionId: string) => connectionId === 'conn' ? 'valid' as const : 'denied' as const,
    readTokens: () => Promise.reject(new Error('unused')),
    readCopilotToken: () => Promise.reject(new Error('unused')),
    copilotLaunchAccount: () => undefined,
    copilotAccounts: (): CopilotAccountsDto => ({
      items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
      defaultAccountId: 'copilot',
    }),
  };
  const catalog = vi.fn(async () => ({
    models: [
      catalogModel('gpt-5', 'enabled', ['low', 'high']),
      catalogModel('claude-sonnet-4', 'enabled'),
    ],
    quota: null,
    credits: null,
  }));
  const access = { open: async () => ports, forRequester: async () => ports };
  const runs = createRuns({
    db,
    options: { settings: () => offered },
    fetcher: vi.fn<typeof fetch>(),
    cursorKey: new Uint8Array(32).fill(3),
    identity,
    catalog,
    access,
    instance,
    metadataSync,
    ...(extra?.activityBus ? { activityBus: extra.activityBus } : {}),
    now: () => clock.now,
  });
  const store = createRunStore(db, () => clock.now);
  return { db, clock, ports, instance, metadataStore, metadataSync, enqueued, recordedWorkItems, workItemRunChanges, runs, store };
}

it('records owner device on start, publishes urgent milestones, skips no-op ticks, and coalesces routine cost updates to >= 60s', async () => {
  const { db, runs, store, ports, clock, enqueued, recordedWorkItems, workItemRunChanges, metadataStore } = syncFixture();

  // 1. Start a run -> records ownerDeviceId/ownerDeviceName, enqueues urgent v1, notifies work item.
  const started = await runs.port.start(alice, 'conn', startRun());
  const stored = store.run(started.runId)!;
  expect(stored.ownerDeviceId).toBe('instance-device-1');
  expect(stored.ownerDeviceName).toBe('Alex-Workstation');
  expect(stored.snapshotVersion).toBe(1);
  expect(enqueued).toEqual([
    { connectionId: 'conn', userId: 'alice', runId: started.runId, snapshotVersion: 1, urgent: true, at: 1_000_000 },
  ]);
  expect(workItemRunChanges).toEqual([{ connectionId: 'conn', userId: 'alice', workItemKey: '42' }]);

  // Replaying start with the same startRequestId does NOT enqueue again.
  await runs.port.start(alice, 'conn', startRun());
  expect(enqueued).toHaveLength(1);

  // 2. serializeRunForBranch returns valid RunBranchSnapshot with repositoryPath.
  const serialized = runs.serializeRunForBranch(started.runId);
  expect(serialized).not.toBeNull();
  expect(serialized!.repositoryPath).toBe(`runs/${started.runId}.json`);
  expect(serialized!.snapshotVersion).toBe(1);
  expect(
    parseRunBranchSnapshot(serialized!.bytes.toString('utf8'), {
      provider: 'github',
      repositoryId: '7',
      runId: started.runId,
    }),
  ).toMatchObject({
    runId: started.runId,
    ownership: { deviceId: 'instance-device-1', deviceName: 'Alex-Workstation', epoch: 1 },
    snapshotVersion: 1,
    status: { state: 'planning' },
  });

  // 3. Stop the github_managed run -> urgent enqueue on stop and on transition to stopped.
  enqueued.length = 0;
  await runs.port.stop(alice, started.runId);
  expect(enqueued).toEqual([
    expect.objectContaining({ runId: started.runId, snapshotVersion: 2, urgent: true }),
  ]);
  await runs.runNext(); // stopping -> stopped
  expect(enqueued.at(-1)).toMatchObject({ runId: started.runId, snapshotVersion: 3, urgent: true });
  expect(store.run(started.runId)?.state).toBe('stopped');

  // 4. GitHub-managed run: planner start -> no-op poll -> plan revision -> decide -> working.
  enqueued.length = 0;
  recordedWorkItems.length = 0;
  const runId = seedRun(db, store, { workMode: 'github_managed', planner: { model: 'gpt-5', reasoningEffort: 'low' } }).id;
  await runs.runNext(); // assigns Copilot and starts planner session (no state change -> coalesced)
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]).toMatchObject({ runId, urgent: false });

  // Subsequent no-op poll tick while waiting for Copilot PR -> enqueues NOTHING!
  enqueued.length = 0;
  clock.now += pollMs.active;
  await runs.runNext();
  expect(enqueued).toEqual([]);

  // Copilot opens the draft PR with plan + ADR and completes planning -> transitions to awaiting_approval (urgent!)
  const { taskId: plannerTaskId } = ports.copilot.openPull({
    closes: 42,
    files: {
      'docs/plans/issue-42/plan.md': planMarkdown,
      'docs/plans/issue-42/adr.md': adrMarkdown,
    },
  });
  clock.now += pollMs.active;
  await runs.runNext(); // links task + PR (state still planning while task is in_progress)
  expect(store.run(runId)?.state).toBe('planning');

  enqueued.length = 0;
  ports.copilot.task(plannerTaskId, 'completed');
  clock.now += pollMs.active;
  await runs.runNext();
  expect(enqueued).toEqual([expect.objectContaining({ runId, urgent: true })]);
  expect(store.run(runId)?.state).toBe('awaiting_approval');

  // Deciding plan -> transitions directly to working with urgent enqueue (and replay does NOT enqueue again).
  enqueued.length = 0;
  await runs.port.decide(alice, runId, { requestId: 'dec-1', revision: 1, decision: 'approve' });
  expect(store.run(runId)?.state).toBe('working');
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]).toMatchObject({ runId, urgent: true });
  await runs.port.decide(alice, runId, { requestId: 'dec-1', revision: 1, decision: 'approve' });
  expect(enqueued).toHaveLength(1);

  // 5. Routine cost-only updates via hydrateCosts are coalesced to >= 60s.
  // Clear prior outbox entries so we can inspect next_attempt_at for this run directly.
  metadataStore.cancelOutbox('conn', 'run', started.runId);
  metadataStore.cancelOutbox('conn', 'run', runId);
  enqueued.length = 0;
  const plannerSession = store.sessions(runId)[0]!;
  const plannerTask = ports.state.tasks.find((t) => t.id === plannerSession.sessionId)!;
  plannerTask.state = 'completed';
  plannerTask.usage = { aiCredits: 2.5, premiumRequests: 1 };
  const costTickAt = clock.now;
  await runs.hydrateCosts(new AbortController().signal, (_sig, work) => work());
  expect(enqueued).toEqual([expect.objectContaining({ runId, urgent: false })]);
  // Outbox item must NOT be due before costTickAt + 60_000!
  expect(metadataStore.listDueOutbox()).toEqual([]);

  // A second cost-only update 20s later with higher usage stays coalesced (still not due before costTickAt + 60_000).
  clock.now = costTickAt + 20_000;
  plannerTask.usage = { aiCredits: 4.0, premiumRequests: 2 };
  await runs.hydrateCosts(new AbortController().signal, (_sig, work) => work());
  expect(enqueued).toHaveLength(2);
  expect(enqueued[1]).toMatchObject({ runId, urgent: false });
  expect(metadataStore.listDueOutbox()).toEqual([]);

  // At costTickAt + 60_000, the coalesced outbox entry becomes due (single merged row with latest targetVersion).
  clock.now = costTickAt + 60_000;
  const due = metadataStore.listDueOutbox();
  expect(due).toHaveLength(1);
  expect(due[0]!.items).toEqual([
    expect.objectContaining({
      entityKind: 'run',
      entityKey: runId,
      targetVersion: enqueued[1]!.snapshotVersion,
    }),
  ]);

  // Re-hydrating identical cost values enqueues NOTHING (no-op).
  enqueued.length = 0;
  await runs.hydrateCosts(new AbortController().signal, (_sig, work) => work());
  expect(enqueued).toEqual([]);

  // 6. Completing a run via merge enqueues an urgent update.
  const mergeRunId = store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '99', parentIssueNumber: 99, title: 'Merge test',
    issueUrl: 'https://github.com/org/repo/issues/99', workMode: 'github_managed',
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });
  const { pullNumber } = ports.copilot.openPull({ closes: 99, files: { 'src/a.ts': 'ok' } });
  const pull = ports.state.pulls.find((p) => p.number === pullNumber)!;
  pull.draft = false;
  pull.mergeable = true;
  pull.mergeableState = 'clean';
  store.setPull(mergeRunId, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(mergeRunId, ['planning'], 'ready_for_review');
  store.startConflictStage(mergeRunId, pull.headSha);
  store.updateConflictStage(mergeRunId, { outcome: 'skipped', expectedHeadSha: pull.headSha });
  enqueued.length = 0;
  await runs.port.merge!(alice, mergeRunId, { requestId: 'merge-99', method: 'squash', expectedHeadSha: pull.headSha });
  expect(store.run(mergeRunId)?.state).toBe('completed');
  expect(enqueued).toEqual([expect.objectContaining({ runId: mergeRunId, urgent: true })]);
});

it('enqueueStartupBackfill enqueues unsynced owned runs and skips already-synced or mirrored runs', () => {
  const { db, runs, store, enqueued, clock } = syncFixture();
  const makeLocal = (issue: number) => store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issue), parentIssueNumber: issue,
    title: `Issue ${issue}`, issueUrl: `https://github.com/org/repo/issues/${issue}`, workMode: 'github_managed',
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });

  const pendingA = makeLocal(42);
  clock.now += 100;
  const syncedB = makeLocal(43);
  store.markSnapshotSynced(syncedB, 'a'.repeat(40));
  clock.now += 100;
  const pendingC = makeLocal(44);
  store.bumpSnapshotVersion(pendingC);

  // Hydrate a mirrored run (must NEVER be backfilled or serialized as owned).
  store.hydrateMirroredRun({
    run: {
      id: 'mirrored-run-1',
      requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
      copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
      requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '45', parentIssueNumber: 45,
      title: 'Mirrored issue', issueUrl: 'https://github.com/org/repo/issues/45', workMode: 'github_managed',
      customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false, pull: null,
      nextPollAt: clock.now, createdAt: clock.now, updatedAt: clock.now,
      ownerDeviceId: 'other-device', ownerDeviceName: 'Other-Laptop',
      ownershipEpoch: 1, snapshotVersion: 4, remoteBlobSha: null,
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });
  // Verify mirrored run returns null from serializeRunForBranch.
  expect(runs.serializeRunForBranch('mirrored-run-1')).toBeNull();
  expect(runs.serializeRunForBranch('nonexistent-run')).toBeNull();
  expect(db.prepare("SELECT sync_mode FROM runs WHERE id = 'mirrored-run-1'").get()).toEqual({ sync_mode: 'mirrored' });

  enqueued.length = 0;
  const count = runs.enqueueStartupBackfill();
  expect(count).toBe(2);
  expect(enqueued).toEqual([
    { connectionId: 'conn', userId: 'alice', runId: pendingA, snapshotVersion: 1, urgent: false, at: clock.now },
    { connectionId: 'conn', userId: 'alice', runId: pendingC, snapshotVersion: 2, urgent: false, at: clock.now },
  ]);

  // Without metadataSync wired, enqueueStartupBackfill returns 0 safely.
  expect(fixture().runs.enqueueStartupBackfill()).toBe(0);
});

it('integrates directly with MetadataSyncService to refresh work-items/<key>.json runs[] only for existing work_item_metadata rows', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
  `);
  const clock = { now: 1_800_000_000_000 };
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  ports.state.issues.push({
    ...ports.state.issues[0]!,
    number: 99,
    id: '100099',
    url: 'https://github.com/org/repo/issues/99',
    title: 'GitHub-native issue',
  });

  const instance = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Alex-Workstation',
    newId: () => 'instance-device-1',
    now: () => clock.now,
  });
  const metadataStore = createMetadataStore(db, () => clock.now);
  const branches = createArtifactBranchStore(db, () => clock.now);
  const baseCommit = 'a'.repeat(40);
  branches.ensureRecord({ connectionId: 'conn', userId: 'alice', host: 'github.com', ownerAlias: 'alice' });
  branches.markReady('conn', {
    rootCommitSha: baseCommit,
    lastFactoryCommitSha: baseCommit,
    observedHeadSha: baseCommit,
    etag: '"etag-1"',
  });
  db.prepare('UPDATE artifact_branches SET manifest_version = 2 WHERE connection_id = ?').run('conn');

  const store = createRunStore(db, () => clock.now);
  const flushedFiles: Array<{ repositoryPath: string; bytes: Buffer }> = [];
  const gitBlob = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const artifacts = {
    putMetadataBatch: vi.fn(async (_req: unknown, _connId: string, input: PutMetadataBatchInput) => {
      flushedFiles.push(...input.files);
      return {
        commitSha: 'b'.repeat(40),
        headEtag: '"etag-2"',
        blobs: input.files.map((file) => ({ repositoryPath: file.repositoryPath, blobSha: gitBlob(file.bytes) })),
      };
    }),
  } as unknown as ArtifactGitHubService;

  let runsRef: ReturnType<typeof createRuns> | undefined;
  const metadataSync = createMetadataSyncService({
    db,
    metadata: metadataStore,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'alice' }),
    runSerializer: (_conn, _userId, runId) => runsRef?.serializeRunForBranch(runId)?.snapshot ?? null,
    listWorkItemRuns: (connectionId, workItemKey) =>
      store.runs('alice', { connectionId, active: false }, null, 50)
        .filter((run) => run.workItemKey === workItemKey)
        .map((run) => ({
          runId: run.id,
          relation: 'parent' as const,
          state: run.state,
          startedAt: new Date(run.createdAt).toISOString(),
        })),
    now: () => clock.now,
  });

  const runs = createRuns({
    db,
    options: { settings: () => offered },
    fetcher: vi.fn<typeof fetch>(),
    cursorKey: new Uint8Array(32).fill(3),
    identity: {
      repositoryContext: (connectionId: string) => (connectionId === 'conn' ? connection : undefined),
      readGrant: (connectionId: string) => (connectionId === 'conn' ? 'valid' as const : 'denied' as const),
      readTokens: () => Promise.reject(new Error('unused')),
      readCopilotToken: () => Promise.reject(new Error('unused')),
      copilotLaunchAccount: () => undefined,
      copilotAccounts: (): CopilotAccountsDto => ({
        items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
        defaultAccountId: 'copilot',
      }),
    },
    catalog: vi.fn(async () => ({
      models: [
        catalogModel('gpt-5', 'enabled', ['low', 'high']),
        catalogModel('claude-sonnet-4', 'enabled'),
      ],
      quota: null,
      credits: null,
    })),
    access: { open: async () => ports, forRequester: async () => ports },
    instance,
    metadataSync,
    now: () => clock.now,
  });
  runsRef = runs;

  // Record a Factory-created work item for #42 and flush initial metadata.
  metadataSync.recordCreatedWorkItem(alice, connection, {
    workItemKey: '42',
    issueUrl: 'https://github.com/org/repo/issues/42',
    title: 'Fix pagination on large imports',
    origin: 'composer',
    createdAt: clock.now,
  });
  await metadataSync.flushDueOutbox();
  expect(metadataStore.pendingCount('conn')).toBe(0);

  // Starting a run on #42 enqueues both runs/<id>.json and work-items/42.json with updated runs[].
  flushedFiles.length = 0;
  const started42 = await runs.port.start(alice, 'conn', startRun({ startRequestId: 'start-42', workItemKey: '42' }));
  await metadataSync.flushDueOutbox();
  const workItem42Start = flushedFiles.find((file) => file.repositoryPath === 'work-items/42.json');
  expect(workItem42Start).toBeDefined();
  expect(
    parseWorkItemBranchMetadata(workItem42Start!.bytes.toString('utf8'), {
      provider: 'github',
      repositoryId: '7',
      workItemKey: '42',
    })?.runs,
  ).toEqual([{
    runId: started42.runId,
    relation: 'parent',
    state: 'planning',
    startedAt: new Date(clock.now).toISOString(),
  }]);

  // Stopping the run transitions state to stopped and refreshes work-items/42.json runs[].
  flushedFiles.length = 0;
  await runs.port.stop(alice, started42.runId);
  await runs.runNext();
  expect(store.run(started42.runId)?.state).toBe('stopped');
  await metadataSync.flushDueOutbox();
  const workItem42Stopped = flushedFiles.find((file) => file.repositoryPath === 'work-items/42.json');
  expect(workItem42Stopped).toBeDefined();
  expect(
    parseWorkItemBranchMetadata(workItem42Stopped!.bytes.toString('utf8'), {
      provider: 'github',
      repositoryId: '7',
      workItemKey: '42',
    })?.runs,
  ).toEqual([{
    runId: started42.runId,
    relation: 'parent',
    state: 'stopped',
    startedAt: new Date(clock.now).toISOString(),
  }]);

  // Starting and stopping a run on GitHub-native issue #99 creates neither work_item_metadata nor any work_item outbox row.
  flushedFiles.length = 0;
  const started99 = await runs.port.start(alice, 'conn', startRun({ startRequestId: 'start-99', workItemKey: '99' }));
  await runs.port.stop(alice, started99.runId);
  await runs.runNext();
  expect(metadataStore.getWorkItem('conn', '99')).toBeUndefined();
  const dueKeys = metadataStore.listDueOutbox().flatMap((group) => group.items.map((item) => item.repositoryPath));
  expect(dueKeys).toEqual([`runs/${started99.runId}.json`]);
  await metadataSync.flushDueOutbox();
  expect(flushedFiles.map((file) => file.repositoryPath)).toEqual([`runs/${started99.runId}.json`]);
});

it('refreshes mirrored runs read-only via metadataSync, rejects mirrored merge, and links mirrored runs on issueRows', async () => {
  const world = syncFixture();
  const { runs, store, ports, clock, metadataSync } = world;
  const mirroredId = 'mirrored-refresh-run';
  const refreshConnection = vi.fn(async () => {
    store.hydrateMirroredRun({
      run: {
        id: mirroredId,
        requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
        copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
        requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '42', parentIssueNumber: 42,
        title: 'Mirrored issue 42', issueUrl: 'https://github.com/org/repo/issues/42', workMode: 'github_managed',
        customInstructions: null,
        planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
        reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
        merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        state: 'ready_for_review', resumeState: null, attentionCode: null, attentionNote: null,
        pendingFeedback: null, planCorrectionUsed: false,
        pull: { number: 84, url: 'https://github.com/org/repo/pull/84', headSha: 'a'.repeat(40), draft: false },
        nextPollAt: clock.now, createdAt: clock.now, updatedAt: clock.now + 1000,
        ownerDeviceId: 'device-b', ownerDeviceName: 'Work-Laptop',
        ownershipEpoch: 2, snapshotVersion: 2, remoteBlobSha: 'd'.repeat(40),
      },
      revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
      conflictStage: null, conflictAttempts: [], effects: [], activity: [],
    });
  });
  (metadataSync as unknown as { refreshConnection: typeof refreshConnection }).refreshConnection = refreshConnection;

  store.hydrateMirroredRun({
    run: {
      id: mirroredId,
      requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
      copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
      requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '42', parentIssueNumber: 42,
      title: 'Mirrored issue 42', issueUrl: 'https://github.com/org/repo/issues/42', workMode: 'github_managed',
      customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false,
      pull: { number: 84, url: 'https://github.com/org/repo/pull/84', headSha: 'a'.repeat(40), draft: true },
      nextPollAt: clock.now, createdAt: clock.now, updatedAt: clock.now,
      ownerDeviceId: 'device-b', ownerDeviceName: 'Work-Laptop',
      ownershipEpoch: 2, snapshotVersion: 1, remoteBlobSha: 'c'.repeat(40),
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });

  // issueRows links the mirrored active run and disables launch.
  const annotate = runs.issueRows(alice, 'conn');
  expect(annotate({
    key: '42', title: 'Issue 42', url: 'https://github.com/org/repo/issues/42', state: 'open', author: null,
    createdAt: new Date(clock.now).toISOString(), assignees: [], revision: null, taskId: null, linkedPr: null,
    launch: { available: true },
  })).toMatchObject({
    run: { runId: mirroredId, relation: 'parent' },
    launch: { available: false, reasonCode: 'RUN_ALREADY_ACTIVE' },
  });

  // listWorkItemRuns includes the mirrored run.
  expect(runs.listWorkItemRuns('conn', '42')).toEqual([
    expect.objectContaining({ runId: mirroredId, relation: 'parent', state: 'working' }),
  ]);

  // Refresh calls read-only metadataSync.refreshConnection without invoking engine/GitHub ports.
  const portCallsBefore = ports.calls.length;
  const refreshed = await runs.port.refresh!(alice, mirroredId);
  expect(refreshConnection).toHaveBeenCalledExactlyOnceWith(alice, 'conn');
  expect(ports.calls.length).toBe(portCallsBefore);
  expect(refreshed.run.state).toBe('ready_for_review');
  expect(refreshed.ownership).toEqual({
    syncMode: 'mirrored', deviceId: 'device-b', deviceName: 'Work-Laptop', epoch: 2,
  });

  // Merging a mirrored run rejects with RUN_MIRRORED.
  await expect(runs.port.merge!(alice, mirroredId, {
    requestId: 'merge-mirrored', method: 'squash', expectedHeadSha: 'a'.repeat(40),
  })).rejects.toMatchObject({ code: 'RUN_MIRRORED' });
});

it('forwards verifyOwnershipBeforeWrite through createRuns and exposes runSyncMode', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
  `);
  const clock = { now: 1_000_000 };
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  const store = createRunStore(db, () => clock.now);
  const verifyOwnershipBeforeWrite = vi.fn(async () => 'stepped_down' as const);
  const identity = {
    repositoryContext: (connectionId: string) => connectionId === 'conn' ? connection : undefined,
    readGrant: (connectionId: string) => connectionId === 'conn' ? 'valid' as const : 'denied' as const,
    readTokens: () => Promise.reject(new Error('unused')),
    readCopilotToken: () => Promise.reject(new Error('unused')),
    copilotLaunchAccount: () => undefined,
    copilotAccounts: (): CopilotAccountsDto => ({
      items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
      defaultAccountId: 'copilot',
    }),
  };
  const runs = createRuns({
    db,
    options: { settings: () => offered },
    fetcher: vi.fn<typeof fetch>(),
    cursorKey: new Uint8Array(32).fill(3),
    identity,
    access: { open: async () => ports, forRequester: async () => ports },
    catalog: async () => ({ models: [catalogModel('gpt-5', 'enabled', ['high'])] }),
    verifyOwnershipBeforeWrite,
    now: () => clock.now,
  });

  const started = await runs.port.start(alice, 'conn', startRun());
  expect(runs.runSyncMode(started.runId)).toBe('owned');
  expect(runs.runSyncMode('missing-run')).toBeNull();

  ports.calls.length = 0;
  await runs.runNext();
  expect(verifyOwnershipBeforeWrite).toHaveBeenCalledTimes(1);
  expect(ports.calls).toEqual([]);

  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'a.ts': 'ok' } });
  const pull = ports.state.pulls.find((p) => p.number === pullNumber)!;
  pull.draft = false;
  store.setPull(started.runId, { number: pullNumber, url: pull.url, headSha: pull.headSha, draft: false });
  store.transition(started.runId, ['planning'], 'ready_for_review');
  store.startConflictStage(started.runId, pull.headSha);
  store.updateConflictStage(started.runId, { outcome: 'skipped', expectedHeadSha: pull.headSha });
  ports.calls.length = 0;

  await expect(runs.port.merge!(alice, started.runId, {
    requestId: 'merge-via-module', method: 'squash', expectedHeadSha: pull.headSha,
  })).rejects.toMatchObject({ code: 'RUN_MIRRORED' });
  expect(verifyOwnershipBeforeWrite).toHaveBeenCalledTimes(2);
  expect(ports.calls).toEqual([]);
  expect(pull.merged).toBe(false);
});

it('fails closed when connection.subject is missing on takeoverPreview and hydrates outside putMetadataBatch on conflict/TOCTOU', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
  `);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const runId = 'run-mirrored-guard';
  const head1 = '1'.repeat(40);
  const head2 = '2'.repeat(40);
  const head3 = '3'.repeat(40);
  const nowIso = new Date(clock.now).toISOString();
  const snapBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    kind: 'software-factory-run',
    runId,
    provider: 'github',
    repository: { repositoryId: '7', owner: 'org', name: 'repo', defaultBranch: 'main' },
    ownership: { deviceId: 'device-remote', deviceName: 'Work-Laptop', epoch: 1, claimedAt: nowIso, lastHeartbeatAt: nowIso },
    snapshotVersion: 2,
    updatedAt: nowIso,
    createdAt: nowIso,
    requester: { login: 'alice', githubId: '999999' },
    workItem: { key: '42', parentIssueNumber: 42, title: 'Guarded run', issueUrl: 'https://github.com/org/repo/issues/42' },
    config: {
      workMode: 'github_managed', customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false, pull: null,
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  }), 'utf8');
  const blobSha = createHash('sha1').update(`blob ${snapBytes.length}\0`).update(snapBytes).digest('hex');

  store.hydrateMirroredRun({
    run: {
      id: runId, requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity',
      connectionGeneration: 1, copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7',
      defaultBranch: 'main', requesterLogin: 'alice', requesterGithubId: '999999', workItemKey: '42',
      parentIssueNumber: 42, title: 'Guarded run', issueUrl: 'https://github.com/org/repo/issues/42',
      workMode: 'github_managed', customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false, pull: null,
      nextPollAt: clock.now, createdAt: clock.now, updatedAt: clock.now,
      ownerDeviceId: 'device-remote', ownerDeviceName: 'Work-Laptop', ownershipEpoch: 1,
      snapshotVersion: 2, remoteBlobSha: blobSha,
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });

  const events: string[] = [];
  let branchHead = head1;
  let putMode: 'fast_forward_conflict' | 'toctou_mismatch' = 'fast_forward_conflict';
  const inspectProvenanceMock = vi.fn(async () => ({
    verified: true, reason: 'verified_owner' as const, commitSha: head1, authorLogin: 'alice',
  }));
  const hydrateConnection = vi.fn(async (_req: unknown, _connId: string, headSha: string) => {
    events.push(`hydrate:${headSha}`);
    return { workItemsHydrated: 0, runsHydrated: 1, skippedInvalid: 0 };
  });
  const putMetadataBatch = vi.fn(async (_req: unknown, _connId: string, input: PutMetadataBatchInput) => {
    events.push(`put:enter:${input.expectedHeadSha}`);
    try {
      if (putMode === 'fast_forward_conflict') {
        await input.onFastForward?.({
          previousHeadSha: head1,
          newHeadSha: head2,
          etag: '"etag-2"',
          changedPaths: [`runs/${runId}.json`],
          manifestVersion: 2,
        });
      }
      branchHead = head3;
      throw new ApiFailure('RUN_STATE_CHANGED');
    } finally {
      events.push('put:exit');
    }
  });

  const runs = createRuns({
    db,
    options: { settings: () => offered },
    fetcher: vi.fn<typeof fetch>(),
    cursorKey: new Uint8Array(32).fill(4),
    identity: {
      // connection intentionally omits `subject` to verify fail-closed provenance
      repositoryContext: (connectionId: string) => connectionId === 'conn' ? connection : undefined,
      readGrant: (connectionId: string) => connectionId === 'conn' ? 'valid' as const : 'denied' as const,
      readTokens: () => Promise.reject(new Error('unused')),
      readCopilotToken: () => Promise.reject(new Error('unused')),
      copilotLaunchAccount: (_req, id) => id === 'copilot' ? { id: 'copilot', identityId: 'identity', host: 'github.com' } : undefined,
      copilotAccounts: (): CopilotAccountsDto => ({
        items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
        defaultAccountId: 'copilot',
      }),
    },
    artifacts: {
      getBranchStatus: () => ({
        connectionId: 'conn', branchName: 'software-factory-artifacts-alice', ownerAlias: 'alice',
        state: 'ready', reasonCode: null, rootCommitSha: head1, lastFactoryCommitSha: branchHead,
        observedHeadSha: branchHead, lastVerifiedAt: nowIso,
      }),
      inspectBranchWithDelta: async () => ({
        status: {
          connectionId: 'conn', branchName: 'software-factory-artifacts-alice', ownerAlias: 'alice',
          state: 'ready', reasonCode: null, rootCommitSha: head1, lastFactoryCommitSha: head1,
          observedHeadSha: head1, lastVerifiedAt: nowIso,
        },
        headChanged: false, fastForwarded: false, headSha: head1,
      }),
      listMetadataTree: async () => [{ repositoryPath: `runs/${runId}.json`, blobSha, size: snapBytes.length }],
      readBlobBySha: async () => snapBytes,
      inspectFileCommitProvenance: inspectProvenanceMock,
      putMetadataBatch,
    },
    metadataSync: {
      enqueueRunSnapshot: vi.fn(),
      recordCreatedWorkItem: vi.fn(),
      notifyWorkItemRunChanged: vi.fn(),
      hydrateConnection,
    },
    now: () => clock.now,
  });

  // 1. Missing connection.subject fails closed without calling inspectFileCommitProvenance with untrusted requesterGithubId
  const preview = await runs.port.takeoverPreview!(alice, runId);
  expect(preview).toMatchObject({ provenanceVerified: false, provenanceReason: 'PROVIDER_ERROR' });
  expect(inspectProvenanceMock).not.toHaveBeenCalled();

  // 2. onFastForward conflict MUST exit putMetadataBatch (releasing lock) BEFORE calling hydrateConnection
  putMode = 'fast_forward_conflict';
  await expect(runs.port.takeover!(alice, runId, {
    requestId: 'req-ff-order', expectedEpoch: 1, expectedBlobSha: blobSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
  expect(events).toEqual([`put:enter:${head1}`, 'put:exit', `hydrate:${head2}`]);

  // 3. TOCTOU expectedHeadSha mismatch hydrates latest branch head outside putMetadataBatch
  events.length = 0;
  putMode = 'toctou_mismatch';
  await expect(runs.port.takeover!(alice, runId, {
    requestId: 'req-toctou-order', expectedEpoch: 1, expectedBlobSha: blobSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
  expect(events).toEqual([`put:enter:${head1}`, 'put:exit', `hydrate:${head3}`]);
});

it('hydrates remote metadata when readRemoteSnapshot detects headChanged or commitSnapshot retries after an unrelated fast-forward', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
  `);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const runId = 'run-mirrored-ff-hydrate';
  const head1 = '1'.repeat(40);
  const head2 = '2'.repeat(40);
  const head3 = '3'.repeat(40);
  const head4 = '4'.repeat(40);
  const nowIso = new Date(clock.now).toISOString();
  const snapBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    kind: 'software-factory-run',
    runId,
    provider: 'github',
    repository: { repositoryId: '7', owner: 'org', name: 'repo', defaultBranch: 'main' },
    ownership: { deviceId: 'device-remote', deviceName: 'Work-Laptop', epoch: 1, claimedAt: nowIso, lastHeartbeatAt: nowIso },
    snapshotVersion: 2,
    updatedAt: nowIso,
    createdAt: nowIso,
    requester: { login: 'alice', githubId: '14' },
    workItem: { key: '42', parentIssueNumber: 42, title: 'Hydrate on ff', issueUrl: 'https://github.com/org/repo/issues/42' },
    config: {
      workMode: 'github_managed', customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false, pull: null,
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  }), 'utf8');
  const blobSha = createHash('sha1').update(`blob ${snapBytes.length}\0`).update(snapBytes).digest('hex');

  store.hydrateMirroredRun({
    run: {
      id: runId, requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity',
      connectionGeneration: 1, copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7',
      defaultBranch: 'main', requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '42',
      parentIssueNumber: 42, title: 'Hydrate on ff', issueUrl: 'https://github.com/org/repo/issues/42',
      workMode: 'github_managed', customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false, pull: null,
      nextPollAt: clock.now, createdAt: clock.now, updatedAt: clock.now,
      ownerDeviceId: 'device-remote', ownerDeviceName: 'Work-Laptop', ownershipEpoch: 1,
      snapshotVersion: 2, remoteBlobSha: blobSha,
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });

  const events: string[] = [];
  let headChanged = true;
  let inspectedHead = head2;
  const hydrateConnection = vi.fn(async (_req: unknown, _connId: string, headSha: string) => {
    events.push(`hydrate:${headSha}`);
    return { workItemsHydrated: 0, runsHydrated: 1, skippedInvalid: 0 };
  });
  const putMetadataBatch = vi.fn(async (_req: unknown, _connId: string, input: PutMetadataBatchInput) => {
    events.push(`put:enter:${input.expectedHeadSha}`);
    try {
      // Simulate an unrelated run changing remotely between readRemoteSnapshot and commitSnapshot
      const nextFiles = await input.onFastForward?.({
        previousHeadSha: head2,
        newHeadSha: head3,
        etag: '"etag-3"',
        changedPaths: ['runs/unrelated-owned-run.json'],
        manifestVersion: 2,
      });
      expect(nextFiles).toHaveLength(1);
      return {
        commitSha: head4,
        headEtag: '"etag-4"',
        blobs: nextFiles!.map((file) => ({
          repositoryPath: file.repositoryPath,
          blobSha: createHash('sha1').update(`blob ${file.bytes.length}\0`).update(file.bytes).digest('hex'),
        })),
      };
    } finally {
      events.push('put:exit');
    }
  });

  const runs = createRuns({
    db,
    options: { settings: () => offered },
    fetcher: vi.fn<typeof fetch>(),
    cursorKey: new Uint8Array(32).fill(5),
    identity: {
      repositoryContext: (connectionId: string) => connectionId === 'conn' ? { ...connection, subject: '14' } : undefined,
      readGrant: (connectionId: string) => connectionId === 'conn' ? 'valid' as const : 'denied' as const,
      readTokens: () => Promise.reject(new Error('unused')),
      readCopilotToken: () => Promise.reject(new Error('unused')),
      copilotLaunchAccount: (_req, id) => id === 'copilot' ? { id: 'copilot', identityId: 'identity', host: 'github.com' } : undefined,
      copilotAccounts: (): CopilotAccountsDto => ({
        items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
        defaultAccountId: 'copilot',
      }),
    },
    artifacts: {
      getBranchStatus: () => ({
        connectionId: 'conn', branchName: 'software-factory-artifacts-alice', ownerAlias: 'alice',
        state: 'ready', reasonCode: null, rootCommitSha: head1, lastFactoryCommitSha: inspectedHead,
        observedHeadSha: inspectedHead, lastVerifiedAt: nowIso,
      }),
      inspectBranchWithDelta: async () => ({
        status: {
          connectionId: 'conn', branchName: 'software-factory-artifacts-alice', ownerAlias: 'alice',
          state: 'ready', reasonCode: null, rootCommitSha: head1, lastFactoryCommitSha: inspectedHead,
          observedHeadSha: inspectedHead, lastVerifiedAt: nowIso,
        },
        headChanged, fastForwarded: headChanged, headSha: inspectedHead,
      }),
      listMetadataTree: async () => {
        events.push(`list:${inspectedHead}`);
        return [{ repositoryPath: `runs/${runId}.json`, blobSha, size: snapBytes.length }];
      },
      readBlobBySha: async () => snapBytes,
      inspectFileCommitProvenance: vi.fn(async (_req, _connId, _path, _owner, atCommitSha) => {
        events.push(`provenance:${atCommitSha ?? 'branch'}`);
        return {
          verified: true, reason: 'verified_owner' as const, commitSha: atCommitSha ?? inspectedHead, authorLogin: 'alice',
        };
      }),
      putMetadataBatch,
    },
    metadataSync: {
      enqueueRunSnapshot: vi.fn(),
      recordCreatedWorkItem: vi.fn(),
      notifyWorkItemRunChanged: vi.fn(),
      hydrateConnection,
    },
    now: () => clock.now,
  });

  // 2a: takeoverPreview triggers readRemoteSnapshot; headChanged === true hydrates head2 before listing tree and queries provenance at exact head2
  const preview = await runs.port.takeoverPreview!(alice, runId);
  expect(preview).toMatchObject({ snapshotBlobSha: blobSha, lastSnapshotAt: nowIso });
  expect(events).toEqual([`hydrate:${head2}`, `list:${head2}`, `provenance:${head2}`]);

  // 2b: takeover with unrelated fast-forward during putMetadataBatch succeeds AND hydrates pre-commit head3 (NOT committed head4) AFTER putMetadataBatch exits
  events.length = 0;
  headChanged = false;
  await runs.port.takeover!(alice, runId, {
    requestId: 'req-unrelated-ff', expectedEpoch: 1, expectedBlobSha: blobSha, copilotAccountId: 'copilot', intent: 'resume',
  });
  expect(events).toEqual([`list:${head2}`, `put:enter:${head2}`, 'put:exit', `hydrate:${head3}`]);
  expect(store.run(runId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2 });
});

it('enqueueStartupBackfill recovers already-synced runs mutated before outbox enqueue, skips schedule-only runs, and hydrateRunSnapshot cancels in-flight ticks on step-down', async () => {
  const { db, runs, store, enqueued, clock, ports } = syncFixture();

  // 1. Synced run that only gets schedule() is NOT returned by enqueueStartupBackfill()
  const cleanId = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 81, workItemKey: '81' }).id;
  store.markSnapshotSynced(cleanId, 'a'.repeat(40), store.run(cleanId)!.snapshotVersion);
  store.schedule(cleanId, clock.now + 30_000);

  // 2. Synced run that undergoes a state transition in SQLite without enqueuing an outbox row IS recovered by enqueueStartupBackfill()
  const dirtyId = seedRun(db, store, { parentIssueNumber: 82, workItemKey: '82' }).id;
  store.markSnapshotSynced(dirtyId, 'b'.repeat(40), store.run(dirtyId)!.snapshotVersion);
  store.transition(dirtyId, ['planning'], 'awaiting_approval');
  const dirtyVersion = store.run(dirtyId)!.snapshotVersion;
  expect(dirtyVersion).toBeGreaterThan(store.run(dirtyId)!.syncedSnapshotVersion);

  enqueued.length = 0;
  expect(runs.enqueueStartupBackfill()).toBe(1);
  expect(enqueued).toEqual([
    { connectionId: 'conn', userId: 'alice', runId: dirtyId, snapshotVersion: dirtyVersion, urgent: false, at: clock.now },
  ]);

  // 3. hydrateRunSnapshot stepping down an owned run cancels its in-flight runNext() tick via cancelRun()
  const openGate = Promise.withResolvers<void>();
  let observedSignal: AbortSignal | undefined;
  const stepDownRuns = createRuns({
    db,
    options: { settings: () => offered },
    fetcher: vi.fn<typeof fetch>(),
    cursorKey: new Uint8Array(32).fill(7),
    identity: {
      repositoryContext: (connectionId: string) => connectionId === 'conn' ? connection : undefined,
      readGrant: (connectionId: string) => connectionId === 'conn' ? 'valid' as const : 'denied' as const,
      readTokens: () => Promise.reject(new Error('unused')),
      readCopilotToken: () => Promise.reject(new Error('unused')),
      copilotLaunchAccount: () => undefined,
      copilotAccounts: (): CopilotAccountsDto => ({
        items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
        defaultAccountId: 'copilot',
      }),
    },
    access: {
      open: async (_run, signal) => {
        observedSignal = signal;
        await openGate.promise;
        return ports;
      },
      forRequester: async () => ports,
    },
    now: () => clock.now,
  });

  // Make cleanId due so runNext() picks it up
  store.schedule(cleanId, clock.now);
  const ticking = stepDownRuns.runNext();
  await vi.waitFor(() => expect(observedSignal).toBeDefined());
  expect(observedSignal!.aborted).toBe(false);

  const remoteSnapshot = stepDownRuns.serializeRunForBranch(cleanId)!.snapshot;
  const stepDownOutcome = stepDownRuns.hydrateRunSnapshot({
    snapshot: {
      ...remoteSnapshot,
      ownership: {
        ...remoteSnapshot.ownership,
        deviceId: 'remote-device-99',
        deviceName: 'Remote-Box',
        epoch: remoteSnapshot.ownership.epoch + 1,
      },
      snapshotVersion: remoteSnapshot.snapshotVersion + 1,
    },
    blobSha: 'c'.repeat(40),
    connection,
    requesterId: 'alice',
  });
  expect(stepDownOutcome).toBe('stepped_down');
  expect(observedSignal!.aborted).toBe(true);
  openGate.resolve();
  await ticking;
  expect(store.run(cleanId)).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 2 });
});

it('evaluates wouldStepDownOwnedRun, listWorkItemRuns tie-breaks, and takeoverPort validation/read/fallback branches', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice'), ('bob');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES
      ('identity','alice','github','github.com','14'),
      ('identity-other','alice','github','github.com','99');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url) VALUES
      ('repo','github','github.com','5','7','https://github.com/org/repo'),
      ('repo-2','github','github.com','5','8','https://github.com/org/other');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES
      ('conn','repo','alice','identity',1),
      ('conn-2','repo-2','alice','identity',1);
  `);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const instanceStore = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Desktop-A',
    newId: () => 'device-local-a',
    now: () => clock.now,
  });

  // Seed two owned runs on same timestamp to test listWorkItemRuns parent + piece + tie-break sorting
  const rA = seedRun(db, store, { parentIssueNumber: 42, workItemKey: '42' }).id;
  const rB = seedRun(db, store, { parentIssueNumber: 43, workItemKey: '43' }).id;
  store.createPieces(rB, {
    summary: 's',
    pieces: [{ id: 'p1', title: 'P1', scope: 's', acceptanceChecks: [], dependsOn: [] }],
  });
  store.updatePiece(rB, 'p1', { issueNumber: 42, issueId: 'I_42' });

  // Seed a mirrored run for takeoverPort read/validate/commit branches
  const mirroredId = 'run-port-branches';
  const head1 = '1'.repeat(40);
  const nowIso = new Date(clock.now).toISOString();
  const makeRemoteSnap = (runId: string) => ({
    schemaVersion: 1 as const,
    kind: 'software-factory-run' as const,
    runId,
    provider: 'github' as const,
    repository: { repositoryId: '7', owner: 'org', name: 'repo', defaultBranch: 'main' },
    ownership: { deviceId: 'device-remote', deviceName: 'Laptop', epoch: 1, claimedAt: nowIso, lastHeartbeatAt: nowIso },
    snapshotVersion: 2,
    updatedAt: nowIso,
    createdAt: nowIso,
    requester: { login: 'alice', githubId: '14' },
    workItem: { key: '55', parentIssueNumber: 55, title: 'Mirrored', issueUrl: 'https://github.com/org/repo/issues/55' },
    config: {
      workMode: 'github_managed' as const, customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state: 'working' as const, resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false, pull: null,
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });
  const mirroredSnap = makeRemoteSnap(mirroredId);
  const mirroredBytes = Buffer.from(JSON.stringify(mirroredSnap), 'utf8');
  const mirroredBlobSha = createHash('sha1').update(`blob ${mirroredBytes.length}\0`).update(mirroredBytes).digest('hex');

  store.hydrateMirroredRun({
    run: {
      id: mirroredId, requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity',
      connectionGeneration: 1, copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7',
      defaultBranch: 'main', requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '55',
      parentIssueNumber: 55, title: 'Mirrored', issueUrl: 'https://github.com/org/repo/issues/55',
      workMode: 'github_managed', customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false, pull: null,
      nextPollAt: clock.now, createdAt: clock.now, updatedAt: clock.now,
      ownerDeviceId: 'device-remote', ownerDeviceName: 'Laptop', ownershipEpoch: 1,
      snapshotVersion: 2, remoteBlobSha: mirroredBlobSha,
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });

  let grantState: 'valid' | 'denied' | 'unverified' = 'valid';
  let repoCtxAvailable = true;
  let copilotLaunch: { id: string; identityId: string; host: string } | undefined = { id: 'copilot', identityId: 'identity', host: 'github.com' };
  let copilotState: 'connected' | 'needs_auth' = 'connected';

  let branchState: 'ready' | 'drifted' | null = 'ready';
  let deltaReady = true;
  let treeContainsFile = true;
  let blobContent: Buffer | null = mirroredBytes;
  const notifiedWorkItems: string[] = [];

  const runs = createRuns({
    db,
    options: { settings: () => offered },
    fetcher: vi.fn<typeof fetch>(),
    cursorKey: new Uint8Array(32).fill(8),
    instance: instanceStore,
    identity: {
      repositoryContext: (connectionId: string) => (repoCtxAvailable && connectionId === 'conn' ? { ...connection, subject: '14' } : undefined),
      readGrant: () => grantState,
      readTokens: () => Promise.reject(new Error('unused')),
      readCopilotToken: () => Promise.reject(new Error('unused')),
      copilotLaunchAccount: () => copilotLaunch,
      copilotAccounts: (): CopilotAccountsDto => ({
        items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: copilotState, entitlement: 'verified' }],
        defaultAccountId: 'copilot',
      }),
    },
    artifacts: {
      getBranchStatus: () => (branchState === null
        ? null
        : {
          connectionId: 'conn', branchName: 'software-factory-artifacts-alice', ownerAlias: 'alice',
          state: branchState, reasonCode: null, rootCommitSha: head1, lastFactoryCommitSha: head1,
          observedHeadSha: head1, lastVerifiedAt: nowIso,
        }),
      inspectBranchWithDelta: async () => ({
        status: {
          connectionId: 'conn', branchName: 'software-factory-artifacts-alice', ownerAlias: 'alice',
          state: deltaReady ? 'ready' : 'drifted', reasonCode: null, rootCommitSha: head1, lastFactoryCommitSha: head1,
          observedHeadSha: head1, lastVerifiedAt: nowIso,
        },
        headChanged: false, fastForwarded: false, headSha: deltaReady ? head1 : null,
      }),
      listMetadataTree: async () => (treeContainsFile ? [{ repositoryPath: `runs/${mirroredId}.json`, blobSha: mirroredBlobSha, size: mirroredBytes.length }] : []),
      readBlobBySha: async () => blobContent,
      inspectFileCommitProvenance: async () => ({ verified: true, reason: 'verified_owner' as const, commitSha: head1, authorLogin: 'alice' }),
      // Omit the path from result.blobs to verify local git-blob SHA fallback computation!
      putMetadataBatch: async () => ({ commitSha: '2'.repeat(40), headEtag: '"etag-2"', blobs: [] }),
    },
    metadataSync: {
      enqueueRunSnapshot: vi.fn(),
      recordCreatedWorkItem: vi.fn(),
      notifyWorkItemRunChanged: (_connId, _uid, key) => { notifiedWorkItems.push(key); },
    },
    now: () => clock.now,
  });

  // 1. defaults returns noDefaults when unset
  expect(runs.port.defaults(alice)).toEqual({
    workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null, mergerModel: null,
  });

  // 2. listWorkItemRuns includes parent and piece relations and sorts deterministically when createdAt ties
  const workItemRuns = runs.listWorkItemRuns('conn', '42');
  expect(workItemRuns).toHaveLength(2);
  expect(workItemRuns.map((item) => item.relation).sort()).toEqual(['parent', 'piece']);
  expect(runs.listWorkItemRuns('conn', 'non-numeric')).toEqual([]);

  // 3. wouldStepDownOwnedRun covers missing, mirrored, mismatched repo/requester/providerRepoId, same epoch, same device, and genuine step-down
  const ownedSnap = runs.serializeRunForBranch(rA)!.snapshot;
  const higherRemoteSnap = {
    ...ownedSnap,
    ownership: { ...ownedSnap.ownership, deviceId: 'device-other', epoch: ownedSnap.ownership.epoch + 1 },
  };
  expect(runs.wouldStepDownOwnedRun({ snapshot: { ...higherRemoteSnap, runId: 'run-missing' }, connection, requesterId: 'alice' })).toBe(false);
  expect(runs.wouldStepDownOwnedRun({ snapshot: mirroredSnap, connection, requesterId: 'alice' })).toBe(false);
  expect(runs.wouldStepDownOwnedRun({ snapshot: higherRemoteSnap, connection: { ...connection, repoId: 'repo-2' }, requesterId: 'alice' })).toBe(false);
  expect(runs.wouldStepDownOwnedRun({ snapshot: higherRemoteSnap, connection, requesterId: 'bob' })).toBe(false);
  expect(runs.wouldStepDownOwnedRun({ snapshot: higherRemoteSnap, connection: { ...connection, repositoryId: '999' }, requesterId: 'alice' })).toBe(false);
  expect(runs.wouldStepDownOwnedRun({ snapshot: ownedSnap, connection, requesterId: 'alice' })).toBe(false);
  expect(runs.wouldStepDownOwnedRun({
    snapshot: { ...ownedSnap, ownership: { ...ownedSnap.ownership, deviceId: 'device-local-a', epoch: ownedSnap.ownership.epoch + 1 } },
    connection,
    requesterId: 'alice',
  })).toBe(false);
  expect(runs.wouldStepDownOwnedRun({ snapshot: higherRemoteSnap, connection, requesterId: 'alice' })).toBe(true);

  // 4. takeoverPort.readRemoteSnapshot null-return branches all map to TAKEOVER_UNAVAILABLE
  branchState = null;
  await expect(runs.port.takeoverPreview!(alice, mirroredId)).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  branchState = 'ready';
  deltaReady = false;
  await expect(runs.port.takeoverPreview!(alice, mirroredId)).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  deltaReady = true;
  treeContainsFile = false;
  await expect(runs.port.takeoverPreview!(alice, mirroredId)).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  treeContainsFile = true;
  blobContent = null;
  await expect(runs.port.takeoverPreview!(alice, mirroredId)).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  blobContent = Buffer.from('{bad json', 'utf8');
  await expect(runs.port.takeoverPreview!(alice, mirroredId)).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  blobContent = mirroredBytes;

  // 5. takeoverPort.validateAccount error branches
  const takeStop = (reqId: string) => runs.port.takeover!(alice, mirroredId, {
    requestId: reqId, expectedEpoch: 1, copilotAccountId: 'copilot', intent: 'stop',
  });
  repoCtxAvailable = false;
  await expect(takeStop('req-v1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  repoCtxAvailable = true;
  grantState = 'unverified';
  await expect(takeStop('req-v2')).rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
  grantState = 'valid';
  copilotLaunch = undefined;
  copilotState = 'needs_auth';
  await expect(takeStop('req-v3')).rejects.toMatchObject({ code: 'COPILOT_REAUTH_REQUIRED' });
  copilotState = 'connected';
  await expect(takeStop('req-v4')).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  copilotLaunch = { id: 'copilot', identityId: 'identity-other', host: 'github.com' };
  await expect(takeStop('req-v5')).rejects.toMatchObject({ code: 'COPILOT_REPO_IDENTITY_MISMATCH' });

  // 6. Successful intent: 'stop' exercises commitSnapshot fallback blobSha computation AND recordCommitted notifyWorkItemRunChanged(stateChanged: true)!
  copilotLaunch = { id: 'copilot', identityId: 'identity', host: 'github.com' };
  await takeStop('req-v6-ok');
  expect(notifiedWorkItems).toEqual(['55']);
  expect(store.run(mirroredId)).toMatchObject({ syncMode: 'owned', state: 'stopping', ownershipEpoch: 2 });
  expect(store.run(mirroredId)?.remoteBlobSha).toMatch(/^[0-9a-f]{40}$/);
});

it('guards takeoverPort.readRemoteSnapshot against drifted branches after headChanged hydration, guards hydrateRemote against stepping down owned runs, and deduplicates pendingTakeoverConnections', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
  `);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const instanceStore = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Desktop-A',
    newId: () => 'device-local-a',
    now: () => clock.now,
  });

  const head1 = '1'.repeat(40);
  const head2 = '2'.repeat(40);
  const nowIso = new Date(clock.now).toISOString();
  const makeSnap = (runId: string, issueNum: number, epoch: number, deviceId = 'device-remote') => ({
    schemaVersion: 1 as const,
    kind: 'software-factory-run' as const,
    runId,
    provider: 'github' as const,
    repository: { repositoryId: '7', owner: 'org', name: 'repo', defaultBranch: 'main' },
    ownership: { deviceId, deviceName: 'Laptop', epoch, claimedAt: nowIso, lastHeartbeatAt: nowIso },
    snapshotVersion: epoch + 1,
    updatedAt: nowIso,
    createdAt: nowIso,
    requester: { login: 'alice', githubId: '14' },
    workItem: { key: String(issueNum), parentIssueNumber: issueNum, title: `Run ${issueNum}`, issueUrl: `https://github.com/org/repo/issues/${issueNum}` },
    config: {
      workMode: 'github_managed' as const, customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state: 'working' as const, resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false, pull: null,
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });

  const driftRunId = 'run-guard-drift';
  const ownedGuardId = 'run-guard-owned';
  const driftBytes = Buffer.from(JSON.stringify(makeSnap(driftRunId, 61, 1)), 'utf8');
  const driftBlobSha = createHash('sha1').update(`blob ${driftBytes.length}\0`).update(driftBytes).digest('hex');
  const ownedRemoteBytes = Buffer.from(JSON.stringify(makeSnap(ownedGuardId, 62, 5, 'device-attacker')), 'utf8');
  const ownedRemoteBlobSha = createHash('sha1').update(`blob ${ownedRemoteBytes.length}\0`).update(ownedRemoteBytes).digest('hex');

  for (const [id, issue, sha] of [[driftRunId, 61, driftBlobSha], [ownedGuardId, 62, ownedRemoteBlobSha]] as const) {
    store.hydrateMirroredRun({
      run: {
        id, requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity',
        connectionGeneration: 1, copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7',
        defaultBranch: 'main', requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issue),
        parentIssueNumber: issue, title: `Run ${issue}`, issueUrl: `https://github.com/org/repo/issues/${issue}`,
        workMode: 'github_managed', customInstructions: null,
        planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
        reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
        pendingFeedback: null, planCorrectionUsed: false, pull: null,
        nextPollAt: clock.now, createdAt: clock.now, updatedAt: clock.now,
        ownerDeviceId: 'device-remote', ownerDeviceName: 'Laptop', ownershipEpoch: 1,
        snapshotVersion: 2, remoteBlobSha: sha,
      },
      revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
      conflictStage: null, conflictAttempts: [], effects: [], activity: [],
    });
  }

  let branchState: 'ready' | 'drifted' = 'ready';
  let headChanged = true;
  let promoteToOwnedOnList = false;
  const listMetadataTree = vi.fn(async () => {
    if (promoteToOwnedOnList) {
      // Simulate run becoming locally owned while readRemoteSnapshot is in flight, before hydrateRemote runs on epoch mismatch.
      store.claimTakeover(ownedGuardId, {
        ownerDeviceId: 'device-local-a',
        ownerDeviceName: 'Desktop-A',
        expectedEpoch: 1,
        ownershipEpoch: 2,
        snapshotVersion: 3,
        copilotAccountId: 'copilot',
        connectionGeneration: 1,
        remoteBlobSha: 'a'.repeat(40),
        intent: 'resume',
        clearGuidance: false,
        factoryManagedTransfer: false,
      });
      return [{ repositoryPath: `runs/${ownedGuardId}.json`, blobSha: ownedRemoteBlobSha, size: ownedRemoteBytes.length }];
    }
    return [{ repositoryPath: `runs/${driftRunId}.json`, blobSha: driftBlobSha, size: driftBytes.length }];
  });
  const recordSyncedBlobs = vi.fn();

  const runs = createRuns({
    db,
    options: { settings: () => offered },
    fetcher: vi.fn<typeof fetch>(),
    cursorKey: new Uint8Array(32).fill(9),
    instance: instanceStore,
    identity: {
      repositoryContext: (connectionId: string) => connectionId === 'conn' ? { ...connection, subject: '14' } : undefined,
      readGrant: () => 'valid',
      readTokens: () => Promise.reject(new Error('unused')),
      readCopilotToken: () => Promise.reject(new Error('unused')),
      copilotLaunchAccount: () => ({ id: 'copilot', identityId: 'identity', host: 'github.com' }),
      copilotAccounts: (): CopilotAccountsDto => ({
        items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
        defaultAccountId: 'copilot',
      }),
    },
    artifacts: {
      getBranchStatus: () => ({
        connectionId: 'conn', branchName: 'software-factory-artifacts-alice', ownerAlias: 'alice',
        state: branchState, reasonCode: branchState === 'drifted' ? 'EXTERNAL_COMMITS_DETECTED' : null,
        rootCommitSha: head1, lastFactoryCommitSha: head1, observedHeadSha: head2, lastVerifiedAt: nowIso,
      }),
      inspectBranchWithDelta: async () => ({
        status: {
          connectionId: 'conn', branchName: 'software-factory-artifacts-alice', ownerAlias: 'alice',
          state: 'ready', reasonCode: null, rootCommitSha: head1, lastFactoryCommitSha: head2,
          observedHeadSha: head2, lastVerifiedAt: nowIso,
        },
        headChanged, fastForwarded: headChanged, headSha: head2,
      }),
      listMetadataTree,
      readBlobBySha: async (_req, _connId, sha) => (sha === ownedRemoteBlobSha ? ownedRemoteBytes : driftBytes),
      inspectFileCommitProvenance: async () => ({ verified: true, reason: 'verified_owner' as const, commitSha: head2, authorLogin: 'alice' }),
      putMetadataBatch: async () => ({ commitSha: '3'.repeat(40), headEtag: '"etag-3"', blobs: [] }),
    },
    metadata: { recordSyncedBlobs, cancelOutbox: vi.fn() },
    metadataSync: {
      enqueueRunSnapshot: vi.fn(),
      recordCreatedWorkItem: vi.fn(),
      notifyWorkItemRunChanged: vi.fn(),
      hydrateConnection: async () => {
        // Untrusted commit discovered during hydration marks the branch drifted!
        branchState = 'drifted';
        return { workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 1 };
      },
    },
    now: () => clock.now,
  });

  // 1. readRemoteSnapshot returns null (TAKEOVER_UNAVAILABLE) if hydration marked the branch drifted; listMetadataTree is never called.
  await expect(runs.port.takeoverPreview!(alice, driftRunId)).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  expect(listMetadataTree).not.toHaveBeenCalled();

  // 2. hydrateRemote refuses to step down a locally owned run without going through provenance-verified hydration.
  branchState = 'ready';
  headChanged = false;
  promoteToOwnedOnList = true;
  await expect(runs.port.takeover!(alice, ownedGuardId, {
    requestId: 'req-owned-guard', expectedEpoch: 1, expectedBlobSha: ownedRemoteBlobSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
  expect(store.run(ownedGuardId)).toMatchObject({
    syncMode: 'owned',
    ownerDeviceId: 'device-local-a',
    ownershipEpoch: 2,
  });
  expect(recordSyncedBlobs).not.toHaveBeenCalled();

  // 3. pendingTakeoverConnections deduplicates multiple intents on the same connection.
  store.saveTakeoverIntent({
    runId: driftRunId, requesterId: 'alice', requestId: 'req-p1', fingerprint: 'fp-1',
    expectedEpoch: 1, targetEpoch: 2, expectedBlobSha: driftBlobSha, targetBlobSha: 'b'.repeat(40),
    copilotAccountId: 'copilot', connectionGeneration: 1, intent: 'resume', clearGuidance: false, factoryManagedTransfer: false,
  });
  store.saveTakeoverIntent({
    runId: ownedGuardId, requesterId: 'alice', requestId: 'req-p2', fingerprint: 'fp-2',
    expectedEpoch: 1, targetEpoch: 2, expectedBlobSha: ownedRemoteBlobSha, targetBlobSha: 'c'.repeat(40),
    copilotAccountId: 'copilot', connectionGeneration: 1, intent: 'resume', clearGuidance: false, factoryManagedTransfer: false,
  });
  expect(runs.pendingTakeoverConnections()).toEqual([{ requesterId: 'alice', connectionId: 'conn' }]);
});

it('exposes activity and activityStream on runs.port for both factory_managed and github_managed runs, filters replay & live events, closes streams on close(), and never leaks local session events or errorDetail into branch snapshots', async () => {
  const { runs, store } = syncFixture();
  const runId = store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '88', parentIssueNumber: 88, title: 'Local run 88',
    issueUrl: 'https://github.com/org/repo/issues/88', workMode: 'factory_managed',
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });
  const sess = store.addSession({
    runId, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5',
    modelSource: 'configured', reasoningEffort: null, sessionId: 'sdk-88', headSha: null, pendingTurnId: 'planner_initial',
  });
  store.addLocalTurn({ sessionRowId: sess.id, runId, passKind: 'planner_initial', baseSha: 'a'.repeat(40), promptSummary: 'LOCAL_ONLY_PROMPT' });
  store.updateLocalTurn(sess.id, {
    errorDetail: 'LOCAL_ONLY_STACK_TRACE',
    lastOutputExcerpt: 'LOCAL_ONLY_OUTPUT_EXCERPT',
  });
  store.appendActivityEvent({
    runId,
    pieceId: null,
    sessionRowId: sess.id,
    runtimeSource: 'factory_managed',
    eventId: 'tool:local-only',
    sdkType: 'tool.execution_complete',
    category: 'tool',
    level: 3,
    status: 'succeeded',
    title: 'LOCAL_ONLY_ACTIVITY_EVENT',
    payload: { summary: 'LOCAL_ONLY_ACTIVITY_EVENT' },
  });
  store.appendActivityEvent({
    runId,
    pieceId: null,
    sessionRowId: sess.id,
    runtimeSource: 'factory_managed',
    eventId: 'trace:local-only',
    sdkType: 'assistant.message_delta',
    category: 'message',
    level: 5,
    status: 'info',
    title: 'LOCAL_ONLY_TRACE_EVENT',
    payload: { summary: 'LOCAL_ONLY_TRACE_EVENT' },
  });

  // 1. ADR 0023 boundary: branch snapshot MUST NEVER include local activity events, errorDetail, or lastOutputExcerpt
  const serialized = runs.serializeRunForBranch(runId);
  expect(serialized).not.toBeNull();
  const snapText = serialized!.bytes.toString('utf8');
  expect(snapText).not.toContain('LOCAL_ONLY_ACTIVITY_EVENT');
  expect(snapText).not.toContain('LOCAL_ONLY_STACK_TRACE');
  expect(snapText).not.toContain('LOCAL_ONLY_OUTPUT_EXCERPT');
  expect(snapText).not.toContain('LOCAL_ONLY_PROMPT');

  // 2. activity and activityStream work for factory_managed runs (default minLevel=info hides trace)
  const snap = await runs.port.activity!(alice, runId, {});
  expect(snap.events).toHaveLength(1);
  expect(snap.levelCounts).toMatchObject({ info: 1, trace: 1 });
  expect(snap.finalized).toBe(false);
  expect(snap.mirrored).toBe(false);
  const stream = await runs.port.activityStream!(alice, runId, { minLevel: 'info', categories: 'tool' });
  expect(stream.initial).toHaveLength(1);
  expect(stream.live).toBe(true);
  expect(stream.finalized).toBe(false);
  const onClose = vi.fn();
  stream.trackStream(onClose);
  await runs.close();
  expect(onClose).toHaveBeenCalledOnce();

  // 3. activity and activityStream work for github_managed runs even when local workspaces are NOT configured,
  //    and live plan reject finalizes and emits done with finalized: true via activityBus!
  const ghRunId = store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '90', parentIssueNumber: 90, title: 'GitHub run 90',
    issueUrl: 'https://github.com/org/repo/issues/90', workMode: 'github_managed',
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });
  store.transition(ghRunId, ['planning'], 'awaiting_approval', { attentionCode: null, attentionNote: null });
  store.appendRevision(ghRunId, {
    summary: 's',
    pieces: [{ id: 'p1', title: 'P1', scope: 's', acceptanceChecks: ['a'], dependsOn: [] }],
  }, { headSha: 'b'.repeat(40), outsideFiles: 0 });
  const ghStream = await runs.port.activityStream!(alice, ghRunId, { minLevel: 'info' });
  expect(ghStream.live).toBe(true);
  expect(ghStream.finalized).toBe(false);
  const ghMessages: import('./activity/bus.js').ActivityStreamMessage[] = [];
  const unsubGh = ghStream.subscribe((msg) => ghMessages.push(msg));
  await runs.port.decide(alice, ghRunId, { requestId: 'req-reject-90', revision: 1, decision: 'reject' });
  unsubGh();
  expect(ghMessages.some((m) => m.type === 'done' && m.runId === ghRunId && m.state === 'rejected' && m.finalized === true)).toBe(true);
  const ghAfter = await runs.port.activity!(alice, ghRunId, {});
  expect(ghAfter.finalized).toBe(true);
  expect(ghAfter.live).toBe(false);
  const ghPostStream = await runs.port.activityStream!(alice, ghRunId, {});
  expect(ghPostStream.live).toBe(false);
  expect(ghPostStream.finalized).toBe(true);
  expect(ghPostStream.terminalState).toBe('rejected');

  // 4. Multi-page replay (>500 persisted events) without cap gaps, and closeStreams() drains streams
  const runIdMany = store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '89', parentIssueNumber: 89, title: 'Local run 89',
    issueUrl: 'https://github.com/org/repo/issues/89', workMode: 'factory_managed',
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });
  const sessMany = store.addSession({
    runId: runIdMany, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5',
    modelSource: 'configured', reasoningEffort: null, sessionId: 'sdk-89', headSha: null, pendingTurnId: 'planner_initial',
  });
  for (let i = 1; i <= 1_050; i += 1) {
    store.appendActivityEvent({
      runId: runIdMany,
      pieceId: null,
      sessionRowId: sessMany.id,
      runtimeSource: 'factory_managed',
      eventId: `ev:${i}`,
      sdkType: 'supervisor.status',
      category: 'lifecycle',
      level: 3,
      status: 'info',
      title: `Event ${i}`,
      payload: { summary: `Event ${i}` },
    });
  }
  const bigStream = await runs.port.activityStream!(alice, runIdMany, {});
  const replayed = [...bigStream.initial];
  for (const page of bigStream.replayMore!()) {
    replayed.push(...page);
  }
  expect(replayed).toHaveLength(1_050);
  expect(bigStream.isAuthorized!()).toBe(true);
  const onClose2 = vi.fn();
  bigStream.trackStream(onClose2);
  runs.closeStreams();
  expect(onClose2).toHaveBeenCalledOnce();
});

it('wires BYOC bridge callbacks (tokens, push effects, lease updates, questions, tool audit/changes, and runner loss) through createRuns', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  const runnerId = '11111111-1111-4111-8111-111111111111';
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
    INSERT INTO runners (id,user_id,name,public_key,platform,arch,version,protocol_version,state,is_default,capacity,created_at,updated_at)
      VALUES ('${runnerId}','alice','dev-box','pk-1','linux','x64','1.0.0',1,'paired',1,2,1,1);
  `);
  const clock = { now: 500_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const answeredRecord = {
    id: 'q-1', runId: '', leaseId: 'lease-1', sessionRowId: '', question: 'Continue?',
    choices: ['Yes', 'No'], state: 'answered' as const, answer: 'Yes', delivered: true,
    createdAt: 500_000, answeredAt: 500_100,
  };
  const leasesById = new Map<string, { sessionRowId: string }>();
  const fakeByoc = {
    availableRunnersForRun: vi.fn(() => [{
      id: runnerId, name: 'dev-box', online: true, linkPath: 'direct' as const,
      capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: true,
      state: 'paired' as const, copilotGrantState: 'active' as const,
    }]),
    enqueueLease: vi.fn(),
    getLease: vi.fn((leaseId: string) => leasesById.get(leaseId) ?? null),
    getActiveLeaseForSession: vi.fn(() => null),
    revokeRunLeases: vi.fn(async () => {}),
    listOpenQuestions: vi.fn(() => []),
    answerQuestion: vi.fn((_req, runId, _qId, answer) => ({ ...answeredRecord, runId, answer })),
  };
  const fakeMcp = { closeForRun: vi.fn() };
  const pinForRun = vi.fn(() => ({
    planner: { digest: 'd-plan' },
    implementer: { digest: 'd-impl' },
    reviewer: { digest: 'd-rev' },
  }));

  const runs = createRuns({
    db,
    options: {
      settings: () => offered,
      byoc: {
        byoc: () => fakeByoc as unknown as import('../runners/module.js').ByocModule,
        mcpGateway: () => fakeMcp,
        runLoadouts: {
          pinForRun, getDigest: () => 'd-plan',
          getManifest: () => ({ digest: 'd-plan', files: [], builtinTools: ['get_run_context'], mcpTools: [] }),
        },
      },
    },
    fetcher: vi.fn<typeof fetch>(),
    cursorKey: new Uint8Array(32).fill(3),
    identity: {
      repositoryContext: (id) => (id === 'conn' ? connection : undefined),
      readGrant: () => 'valid',
      readTokens: async () => ({ accessToken: 'repo-access-token-test' }),
      readCopilotToken: async () => 'copilot-token-unused',
      copilotLaunchAccount: () => ({ id: 'copilot', identityId: 'identity' }),
      copilotAccounts: () => ({
        items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
        defaultAccountId: 'copilot',
      }),
    },
    now: () => clock.now,
  });

  const runId = store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '42', parentIssueNumber: 42,
    title: 'BYOC wired run', issueUrl: 'https://github.com/org/repo/issues/42', workMode: 'byoc', runnerId,
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });
  const sess = store.addSession({
    runId, pieceId: null, role: 'planner', workMode: 'byoc', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: fakeBaseMainSha, pendingTurnId: 'planner_initial',
  });
  store.addLocalTurn({ sessionRowId: sess.id, runId, passKind: 'planner_initial', baseSha: fakeBaseMainSha });

  const bridge = runs.byocBridge;
  expect(bridge.isRunActive(runId)).toBe(true);
  // ADR 0022: verifyRepositoryAccess checks ownership/connection access without reading or lending the owner connection grant.
  expect(() => bridge.verifyRepositoryAccess({
    leaseId: 'lease-1', runId, epoch: 1, sessionId: sess.id, branchName: 'factory/issue-42-abcd1234', pushBranch: true,
  })).not.toThrow();

  const headSha = 'a'.repeat(40);
  leasesById.set('lease-1', { sessionRowId: sess.id });
  bridge.reservePushBranch({ runId, leaseId: 'lease-1', branch: 'factory/issue-42-abcd1234', headSha });
  expect(effects.find(runId, 'push_branch', `push:factory/issue-42-abcd1234:${headSha}`)).toMatchObject({
    state: 'in_flight',
    pieceId: null,
  });

  // Piece-scoped push resolves pieceId from the lease's sessionRowId consistently with confirmPush
  store.createPieces(runId, plan);
  const implSess = store.addSession({
    runId, pieceId: 'p1', role: 'implementer', workMode: 'byoc', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: fakeBaseMainSha, pendingTurnId: 'implement_piece',
  });
  leasesById.set('lease-piece-1', { sessionRowId: implSess.id });
  const pieceSha = 'b'.repeat(40);
  bridge.reservePushBranch({ runId, leaseId: 'lease-piece-1', branch: 'factory/issue-42-abcd1234', headSha: pieceSha });
  expect(effects.find(runId, 'push_branch', `push:factory/issue-42-abcd1234:${pieceSha}`)).toMatchObject({
    state: 'in_flight',
    pieceId: 'p1',
  });

  const fix = store.addSession({
    runId, pieceId: 'p2', role: 'implementer', workMode: 'byoc', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: pieceSha, pendingTurnId: 'fix_piece',
  });
  store.addLocalTurn({ sessionRowId: fix.id, runId, passKind: 'fix_piece', baseSha: pieceSha });
  leasesById.set('lease-fix', { sessionRowId: fix.id });
  const empty = { runId, leaseId: 'lease-fix', branch: 'factory/issue-42-abcd1234', headSha: pieceSha };
  expect(() => bridge.reservePushBranch(empty)).toThrow(TokenBrokerError);
  bridge.runPorts.confirmPush!({ ...empty, sessionRowId: fix.id, baseSha: pieceSha, changedFiles: [] });
  expect(store.localTurn(fix.id)!.resultSha).toBeNull();
  expect(effects.find(runId, 'push_branch', `push:factory/issue-42-abcd1234:${pieceSha}`)?.state).toBe('in_flight');

  // Unsettled ('uncertain' or 'failed') push_branch effects must throw TokenBrokerError instead of permitting blind retry
  const pieceEffect = effects.find(runId, 'push_branch', `push:factory/issue-42-abcd1234:${pieceSha}`)!;
  effects.uncertain(pieceEffect.id, 'PROVIDER_ERROR');
  expect(() => bridge.reservePushBranch({
    runId, leaseId: 'lease-piece-1', branch: 'factory/issue-42-abcd1234', headSha: pieceSha,
  })).toThrow(new TokenBrokerError('PROVIDER_ERROR', 'Push branch effect is unsettled and cannot be retried blindly.'));

  const failedSha = 'c'.repeat(40);
  const failedEff = effects.reserve({
    runId, pieceId: 'p1', kind: 'push_branch', subject: `push:factory/issue-42-abcd1234:${failedSha}`, generation: 1,
  });
  effects.begin(failedEff.id);
  effects.fail(failedEff.id, 'PROVIDER_ERROR');
  expect(() => bridge.reservePushBranch({
    runId, leaseId: 'lease-piece-1', branch: 'factory/issue-42-abcd1234', headSha: failedSha,
  })).toThrow(new TokenBrokerError('PROVIDER_ERROR', 'Push branch effect is unsettled and cannot be retried blindly.'));

  // BYOC runs are excluded from cross-device branch snapshot serialization and backfill
  expect(runs.serializeRunForBranch(runId)).toBeNull();
  expect(store.listRunsPendingBackfill()).toEqual([]);

  bridge.runPorts.confirmPush!({
    runId, leaseId: 'lease-1', sessionRowId: sess.id,
    branch: 'factory/issue-42-abcd1234', baseSha: fakeBaseMainSha, headSha, changedFiles: [],
  });
  expect(effects.find(runId, 'push_branch', `push:factory/issue-42-abcd1234:${headSha}`)?.state).toBe('confirmed');
  // Confirmed push effect returns idempotently on subsequent reservePushBranch calls
  expect(() => bridge.reservePushBranch({
    runId, leaseId: 'lease-1', branch: 'factory/issue-42-abcd1234', headSha,
  })).not.toThrow();
  expect(store.localTurn(sess.id)!.resultSha).toBe(headSha);

  const ctx = bridge.runPorts.getRunContext!(runId, sess.id, 'planner');
  expect(ctx).toMatchObject({ runId, parentIssueNumber: 42, role: 'planner' });

  bridge.runPorts.recordProgress!(runId, sess.id, 'Halfway done');
  bridge.runPorts.recordFinding!(runId, sess.id, { path: 'src/a.ts', summary: 'Watch nulls', suggestion: 'Guard null' });
  bridge.runPorts.appendSessionEvent!({
    runId, sessionRowId: sess.id, seq: 1, kind: 'assistant_message', payload: { text: 'hello' }, occurredAt: clock.now,
  });
  // SDK-normalized BYOC event (with sdkType/eventId/parentEventId) + idempotent reconnect dedup on seq
  bridge.runPorts.appendSessionEvent!({
    runId, sessionRowId: sess.id, seq: 2, kind: 'tool_start',
    sdkType: 'tool.execution_start', eventId: 'ev-byoc-2', parentEventId: 'sub-1',
    payload: { toolCallId: 'tc-byoc-1', toolName: 'view' }, occurredAt: clock.now,
  });
  bridge.runPorts.appendSessionEvent!({
    runId, sessionRowId: sess.id, seq: 2, kind: 'tool_start',
    sdkType: 'tool.execution_start', eventId: 'ev-byoc-2', parentEventId: 'sub-1',
    payload: { toolCallId: 'tc-byoc-1', toolName: 'view' }, occurredAt: clock.now,
  });
  bridge.runPorts.recordUsage!({
    runId, sessionRowId: sess.id, role: 'planner', aiCredits: 1.5, premiumRequests: 2, source: 'sdk',
  });
  bridge.onToolChanged(runId, 'docs-mcp', { added: [], removed: [], changed: ['search'] });
  bridge.onToolActivity({
    id: 'audit-1', runId, sessionRowId: sess.id, role: 'planner', serverId: 'srv-1',
    toolName: 'docs__search', outcome: 'ok', errorCode: null, durationMs: 42,
    requestBytes: 20, responseBytes: 100, occurredAt: clock.now,
  });
  bridge.runPorts.onQuestionAsked!({
    id: 'q-1', runId, leaseId: 'lease-1', sessionRowId: sess.id,
    question: 'Continue?', choices: ['Yes', 'No'], state: 'open', answer: null,
    delivered: false, createdAt: clock.now, answeredAt: null,
  });
  const ans = await runs.port.answerQuestion!(alice, runId, 'q-1', { answer: 'Yes' });
  expect(ans.state).toBe('answered');
  expect(ans.answer).toBe('Yes');

  bridge.runPorts.onLeaseChanged!({
    id: 'lease-1', runId, sessionRowId: sess.id, runnerId, epoch: 1, role: 'planner', passKind: 'planner_initial',
    state: 'completed', offer: {} as never, lastAckedSeq: 1, resultSha: headSha,
    errorCode: null, errorCategory: null, errorNote: null, consecutiveDeclines: 0,
    offeredAt: clock.now, acceptedAt: clock.now, lapsedAt: null, lapseDeadlineAt: null,
    endedAt: clock.now, createdAt: clock.now, updatedAt: clock.now,
  });
  expect(store.localTurn(sess.id)!.status).toBe('completed');

  bridge.runPorts.onRunnerLost!(runId, runnerId, ['lease-1']);
  expect(store.run(runId)).toMatchObject({ state: 'needs_recovery', attentionCode: 'RUNNER_LOST' });

  const activitySnap = await runs.port.activity!(alice, runId, { minLevel: 'trace' });
  expect(activitySnap.events.length).toBeGreaterThanOrEqual(5);
  expect(activitySnap.events.filter((e) => e.sdkType === 'tool.execution_start')).toHaveLength(1);
  expect(activitySnap.events.find((e) => e.sdkType === 'tool.execution_start')).toMatchObject({
    runtimeSource: 'byoc',
    category: 'tool',
    status: 'running',
  });
  expect(activitySnap.events.some((e) => e.sdkType === 'byoc.assistant_message' && e.runtimeSource === 'byoc')).toBe(true);
});

it('covers BYOC bridge edge cases, lease state mappings, engine/command wiring, and answerQuestion guards', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  const runnerDefault = '11111111-1111-4111-8111-111111111111';
  const runnerAlt = '22222222-2222-4222-8222-222222222222';
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
    INSERT INTO runners (id,user_id,name,public_key,platform,arch,version,protocol_version,state,is_default,capacity,created_at,updated_at)
      VALUES ('${runnerDefault}','alice','dev-box','pk-1','linux','x64','1.0.0',1,'paired',1,2,1,1);
    INSERT INTO runners (id,user_id,name,public_key,platform,arch,version,protocol_version,state,is_default,capacity,created_at,updated_at)
      VALUES ('${runnerAlt}','alice','alt-box','pk-2','linux','x64','1.0.0',1,'paired',0,2,1,1);
  `);
  const clock = { now: 600_000 };
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  ports.state.issues.push(
    { ...ports.state.issues[0]!, number: 43, id: '100043', url: 'https://github.com/org/repo/issues/43' },
    { ...ports.state.issues[0]!, number: 44, id: '100044', url: 'https://github.com/org/repo/issues/44' },
    { ...ports.state.issues[0]!, number: 45, id: '100045', url: 'https://github.com/org/repo/issues/45' },
  );
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);

  let grantState: 'valid' | 'denied' = 'valid';
  let tokenExpiresAt: number | undefined = 999_999;
  let byocAvailable = true;
  let digestValue: string | null = 'digest-plan-v1';
  const getManifest = vi.fn((_runId: string, _role: string, digest: string) => ({
    digest, files: [], builtinTools: ['get_run_context', 'submit_plan'], mcpTools: [],
  }));
  let runnersList: Array<{
    id: string; name: string; online: boolean; linkPath: 'direct' | 'relay' | null;
    capacity: number; runningSessions: number; engineAvailable: boolean; isDefault: boolean;
    state: 'paired' | 'needs_copilot' | 'unpaired'; copilotGrantState: 'active' | 'none' | 'needs_reauth';
  }> = [
    {
      id: runnerDefault, name: 'dev-box', online: true, linkPath: 'direct',
      capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: true,
      state: 'paired', copilotGrantState: 'active',
    },
    {
      id: runnerAlt, name: 'alt-box', online: true, linkPath: 'relay',
      capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: false,
      state: 'paired', copilotGrantState: 'active',
    },
  ];
  const activeLeasesBySession = new Map<string, import('../runners/module.js').ByocLeaseRecord>();
  const fakeByoc = {
    availableRunnersForRun: vi.fn(() => runnersList),
    enqueueLease: vi.fn((input: {
      runId: string; sessionRowId: string; runnerId: string; role: 'planner' | 'implementer' | 'reviewer' | 'resolver';
      passKind: string; offer: unknown;
    }) => {
      const rec = {
        id: `lease-${input.sessionRowId}`, runId: input.runId, sessionRowId: input.sessionRowId,
        runnerId: input.runnerId, epoch: 1, role: input.role, passKind: input.passKind,
        state: 'queued' as const, offer: input.offer, lastAckedSeq: 0, resultSha: null,
        errorCode: null, errorCategory: null, errorNote: null, consecutiveDeclines: 0,
        offeredAt: null, acceptedAt: null, lapsedAt: null, lapseDeadlineAt: null,
        endedAt: null, createdAt: clock.now, updatedAt: clock.now,
      } as unknown as import('../runners/module.js').ByocLeaseRecord;
      activeLeasesBySession.set(input.sessionRowId, rec);
      return rec;
    }),
    getLease: vi.fn(() => null),
    getActiveLeaseForSession: vi.fn((sessionRowId: string) => activeLeasesBySession.get(sessionRowId) ?? null),
    revokeRunLeases: vi.fn(async () => {}),
    listOpenQuestions: vi.fn(() => []),
    answerQuestion: vi.fn((_req: unknown, runId: string, questionId: string, answer: string) => ({
      id: questionId, runId, leaseId: 'lease-1', sessionRowId: 's-1', question: 'Q?',
      choices: null, state: 'answered' as const, answer, delivered: true,
      createdAt: clock.now, answeredAt: clock.now,
    })),
  };
  const fakeMcp = { closeForRun: vi.fn() };
  const pinForRun = vi.fn(() => ({
    planner: { digest: 'digest-plan-v1' },
    implementer: { digest: 'digest-impl-v1' },
    reviewer: { digest: 'digest-rev-v1' },
  }));
  const previewLoadouts = vi.fn(() => ({
    ready: true,
    roles: {
      planner: { ready: true, skills: [], plugins: [], tools: [], problems: [] },
      implementer: { ready: true, skills: [], plugins: [], tools: [], problems: [] },
      reviewer: { ready: true, skills: [], plugins: [], tools: [], problems: [] },
    },
  }));
  const onBridgeReady = vi.fn();

  const runs = createRuns({
    db,
    options: {
      settings: () => offered,
      byoc: {
        byoc: () => (byocAvailable ? (fakeByoc as unknown as import('../runners/module.js').ByocModule) : undefined),
        mcpGateway: () => fakeMcp,
        loadouts: { preview: previewLoadouts as unknown as import('../loadouts/module.js').LoadoutStore['preview'] },
        runLoadouts: { pinForRun, getDigest: () => digestValue, getManifest },
        onBridgeReady,
      },
    },
    fetcher: vi.fn<typeof fetch>(),
    cursorKey: new Uint8Array(32).fill(3),
    identity: {
      repositoryContext: (id) => (id === 'conn' ? connection : undefined),
      readGrant: () => grantState,
      readTokens: async () => (tokenExpiresAt !== undefined
        ? { accessToken: 'repo-tok-exp', expiresAt: tokenExpiresAt }
        : { accessToken: 'repo-tok-no-exp' }),
      readCopilotToken: async () => 'copilot-token-unused',
      copilotLaunchAccount: () => ({ id: 'copilot', identityId: 'identity' }),
      copilotAccounts: () => ({
        items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
        defaultAccountId: 'copilot',
      }),
    },
    catalog: async () => ({
      models: [catalogModel('gpt-5', 'enabled', ['low', 'high']), catalogModel('claude-sonnet-4', 'enabled')],
      quota: null, credits: null,
    }),
    access: {
      open: async () => ports,
      forRequester: async () => ports,
      openLocal: async (r) => ({
        host: toPullRequestHostPort(ports.github),
        github: ports.github,
        gitAuth: async () => ({ username: 'x-access-token', token: 'ghu_repo' }),
        copilotToken: async () => 'ghu_copilot',
        remoteUrl: `https://github.com/${r.repoOwner}/${r.repoName}.git`,
        author: { name: r.requesterLogin, email: `${r.requesterGithubId}+${r.requesterLogin}@users.noreply.github.com` },
      }),
    },
    now: () => clock.now,
  });

  expect(onBridgeReady).toHaveBeenCalledWith(runs.byocBridge);
  const bridge = runs.byocBridge;

  // 1. Options calls byocRunners and previewLoadouts (both when byoc is present and undefined)
  const opts = await runs.port.options(alice, 'conn', {});
  expect(opts.workModes.byoc).toEqual({ available: true });
  expect(previewLoadouts).toHaveBeenCalled();

  // 2. Start a BYOC run choosing explicit runnerAlt, then another choosing default runnerDefault, then fallback to first eligible
  const startedAlt = await runs.port.start(alice, 'conn', startRun({
    startRequestId: 'byoc-alt', workItemKey: '42', workMode: 'byoc', runnerId: runnerAlt,
    planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' }, reviewer: { model: 'claude-sonnet-4' },
  }));
  expect(store.run(startedAlt.runId)?.runnerId).toBe(runnerAlt);
  expect(pinForRun).toHaveBeenCalledWith(alice, startedAlt.runId);

  const startedDefault = await runs.port.start(alice, 'conn', startRun({
    startRequestId: 'byoc-def', workItemKey: '43', workMode: 'byoc',
    planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' }, reviewer: { model: 'claude-sonnet-4' },
  }));
  expect(store.run(startedDefault.runId)?.runnerId).toBe(runnerDefault);

  // Fallback to first eligible when no runner is marked default
  runnersList = [{ ...runnersList[1]!, isDefault: false }];
  const startedFirst = await runs.port.start(alice, 'conn', startRun({
    startRequestId: 'byoc-first', workItemKey: '44', workMode: 'byoc',
    planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' }, reviewer: { model: 'claude-sonnet-4' },
  }));
  expect(store.run(startedFirst.runId)?.runnerId).toBe(runnerAlt);

  // 3. Dispatch reads the immutable pin, not a fresh preview of owner defaults.
  previewLoadouts.mockClear();
  await runs.runNext();
  expect(fakeByoc.enqueueLease).toHaveBeenCalled();
  expect(getManifest).toHaveBeenCalledExactlyOnceWith(fakeByoc.enqueueLease.mock.calls[0]![0].runId, 'planner', 'digest-plan-v1');
  expect(previewLoadouts).not.toHaveBeenCalled();
  // Advance remaining queued runs once, then tick startedAlt again while its lease is still active to hit getActiveLeaseForSession
  await runs.runNext();
  await runs.runNext();
  clock.now += pollMs.active;
  await runs.runNext();
  expect(fakeByoc.getActiveLeaseForSession).toHaveBeenCalled();
  expect((await runs.port.detail(alice, startedAlt.runId)).runnerId).toBe(runnerAlt);
  expect(fakeByoc.listOpenQuestions).toHaveBeenCalledWith(startedAlt.runId);

  // 4. Stop BYOC run -> exercises onStopByoc, revokeRunLeases, onTerminal, and mcpGateway.closeForRun
  await runs.port.stop(alice, startedDefault.runId);
  expect(fakeByoc.revokeRunLeases).toHaveBeenCalledWith(startedDefault.runId, 'RUN_STOPPED');
  clock.now += pollMs.active;
  for (let i = 0; i < 4 && store.run(startedDefault.runId)?.state !== 'stopped'; i += 1) {
    await runs.runNext();
  }
  expect(store.run(startedDefault.runId)?.state).toBe('stopped');
  expect(fakeMcp.closeForRun).toHaveBeenCalledWith(startedDefault.runId);

  // 5. Reject BYOC plan -> exercises onRejected BYOC lease revocation + mcpGateway.closeForRun
  const rejectRunId = startedFirst.runId;
  store.appendRevision(rejectRunId, plan, { headSha: 'a'.repeat(40), outsideFiles: 0 });
  store.transition(rejectRunId, ['planning'], 'awaiting_approval');
  await runs.port.decide(alice, rejectRunId, { requestId: 'rej-byoc-1', revision: 1, decision: 'reject' });
  expect(fakeByoc.revokeRunLeases).toHaveBeenCalledWith(rejectRunId, 'PLAN_REJECTED');
  expect(fakeMcp.closeForRun).toHaveBeenCalledWith(rejectRunId);

  // 6. Bridge edge cases on startedAlt.runId
  const runId = startedAlt.runId;
  expect(bridge.runPorts.isRunActive!(runId)).toBe(true);
  expect(bridge.runPorts.isRunActive!('missing-run')).toBe(false);

  // verifyRepositoryAccess checks active run + non-denied grant without lending connection tokens
  expect(() => bridge.verifyRepositoryAccess({
    leaseId: 'l1', runId, epoch: 1, sessionId: 's1', branchName: 'factory/issue-42-12345678', pushBranch: false,
  })).not.toThrow();

  grantState = 'denied';
  expect(() => bridge.verifyRepositoryAccess({
    leaseId: 'l1', runId, epoch: 1, sessionId: 's1', branchName: 'factory/issue-42-12345678', pushBranch: false,
  })).toThrow(TokenBrokerError);
  grantState = 'valid';
  expect(() => bridge.verifyRepositoryAccess({
    leaseId: 'l1', runId: startedDefault.runId, epoch: 1, sessionId: 's1', branchName: 'factory/issue-43-12345678', pushBranch: false,
  })).toThrow(TokenBrokerError);

  // reservePushBranch ignores unknown run and falls back to pieceId: null when lease not found
  bridge.reservePushBranch({ runId: 'missing', leaseId: 'l-missing', branch: 'b', headSha: 'd'.repeat(40) });
  bridge.reservePushBranch({ runId, leaseId: 'l-missing', branch: 'factory/issue-42-12345678', headSha: 'd'.repeat(40) });
  expect(effects.find(runId, 'push_branch', `push:factory/issue-42-12345678:${'d'.repeat(40)}`)?.pieceId).toBeNull();

  // getRunContext: missing run -> null; run with pull, approved plan, and piece session -> full context
  expect(bridge.runPorts.getRunContext!('missing', 's', 'planner')).toBeNull();
  store.setPull(runId, { number: 88, url: 'https://github.com/org/repo/pull/88', headSha: 'e'.repeat(40) });
  store.appendRevision(runId, plan, { headSha: 'e'.repeat(40), outsideFiles: 0 });
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  const pieceSess = store.addSession({
    runId, pieceId: 'p1', role: 'implementer', workMode: 'byoc', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: 'e'.repeat(40), pendingTurnId: 'implement_piece',
  });
  store.addLocalTurn({ sessionRowId: pieceSess.id, runId, passKind: 'implement_piece', baseSha: 'e'.repeat(40) });
  expect(bridge.runPorts.getRunContext!(runId, pieceSess.id, 'implementer')).toMatchObject({
    runId,
    pull: { number: 88, url: 'https://github.com/org/repo/pull/88', headSha: 'e'.repeat(40) },
    planSummary: plan.summary,
    piece: { id: 'p1', title: 'Page cursor encoding' },
  });

  // recordFinding with severity & line, early returns on missing run / missing session
  bridge.runPorts.recordFinding!(runId, pieceSess.id, {
    path: 'src/cursor.ts', summary: 'Null check', suggestion: 'Add guard', severity: 'high', line: 12,
  });
  bridge.runPorts.appendSessionEvent!({
    runId: 'missing', sessionRowId: 's', seq: 1, kind: 'status', payload: {}, occurredAt: clock.now,
  });
  bridge.runPorts.recordUsage!({
    runId, sessionRowId: 'missing-session', role: 'implementer', aiCredits: 1, premiumRequests: 1, source: 'sdk',
  });
  // Persisting BYOC sessionId before captureCost records durable cost checkpoints for run totals & Insights
  expect(store.sessions(runId).find((item) => item.id === pieceSess.id)?.sessionId).toBeNull();
  bridge.runPorts.recordUsage!({
    runId, sessionRowId: pieceSess.id, role: 'implementer', aiCredits: 4.5, premiumRequests: 2, source: 'sdk',
  });
  expect(store.sessions(runId).find((item) => item.id === pieceSess.id)).toMatchObject({
    sessionId: pieceSess.id,
    usageSource: 'sdk',
    usage: { aiCredits: 4.5, premiumRequests: 2 },
  });
  expect(store.costCheckpoints(runId)).toEqual(expect.arrayContaining([
    expect.objectContaining({
      runSessionId: pieceSess.id,
      source: 'sdk',
      sourceId: pieceSess.id,
      usage: { aiCredits: 4.5, premiumRequests: 2 },
    }),
  ]));
  bridge.onToolChanged('missing', 'docs', { added: [], removed: [], changed: ['x'] });
  bridge.onToolActivity({
    id: 'audit-err', runId, sessionRowId: pieceSess.id, role: 'implementer', serverId: 'srv-1',
    toolName: 'docs__search', outcome: 'refused', errorCode: 'TOOL_CHANGED', durationMs: 5,
    requestBytes: 10, responseBytes: 0, occurredAt: clock.now,
  });
  bridge.onToolActivity({
    id: 'audit-missing', runId: 'missing', sessionRowId: 's', role: 'implementer', serverId: 'srv-1',
    toolName: 'docs__search', outcome: 'ok', errorCode: null, durationMs: 1,
    requestBytes: 1, responseBytes: 1, occurredAt: clock.now,
  });

  // confirmPush: missing run, unreserved push (reserved -> begin -> confirm), duplicate confirm, and missing turn/session
  bridge.runPorts.confirmPush!({
    runId: 'missing', leaseId: 'l1', sessionRowId: 's1', branch: 'b', baseSha: '0'.repeat(40), headSha: 'f'.repeat(40), changedFiles: [],
  });
  const freshSha = '1'.repeat(40);
  bridge.runPorts.confirmPush!({
    runId, leaseId: 'l1', sessionRowId: 'no-such-session', branch: 'factory/issue-42-12345678',
    baseSha: 'e'.repeat(40), headSha: freshSha, changedFiles: [],
  });
  expect(effects.find(runId, 'push_branch', `push:factory/issue-42-12345678:${freshSha}`)?.state).toBe('confirmed');
  // Calling confirmPush a second time hits the already-confirmed branch without duplicating activity
  bridge.runPorts.confirmPush!({
    runId, leaseId: 'l1', sessionRowId: pieceSess.id, branch: 'factory/issue-42-12345678',
    baseSha: 'e'.repeat(40), headSha: freshSha, changedFiles: [],
  });

  // onLeaseChanged: missing run + every lease state mapping (queued, offered, active, waiting_owner, lapsed, revoked, failed)
  const makeLease = (
    state: import('../runners/module.js').ByocLeaseRecord['state'],
    patch: Partial<import('../runners/module.js').ByocLeaseRecord> = {},
  ): import('../runners/module.js').ByocLeaseRecord => ({
    id: 'lease-map', runId, sessionRowId: pieceSess.id, runnerId: runnerAlt, epoch: 1, role: 'implementer',
    passKind: 'implement_piece', state, offer: {} as never, lastAckedSeq: 1, resultSha: null,
    errorCode: null, errorCategory: null, errorNote: null, consecutiveDeclines: 0,
    offeredAt: clock.now, acceptedAt: null, lapsedAt: null, lapseDeadlineAt: null,
    endedAt: null, createdAt: clock.now, updatedAt: clock.now,
    ...patch,
  });
  bridge.runPorts.onLeaseChanged!(makeLease('queued', { runId: 'missing' }));
  bridge.runPorts.onLeaseChanged!(makeLease('queued'));
  expect(store.localTurn(pieceSess.id)?.status).toBe('queued');
  bridge.runPorts.onLeaseChanged!(makeLease('offered'));
  expect(store.localTurn(pieceSess.id)?.status).toBe('queued');
  bridge.runPorts.onLeaseChanged!(makeLease('active', { acceptedAt: clock.now }));
  expect(store.localTurn(pieceSess.id)?.status).toBe('running');
  expect(store.localTurn(pieceSess.id)?.startedAt).toBe(clock.now);
  bridge.runPorts.onLeaseChanged!(makeLease('waiting_owner'));
  expect(store.sessions(runId).find((s) => s.id === pieceSess.id)?.providerState).toBe('waiting_for_user');
  bridge.runPorts.onLeaseChanged!(makeLease('lapsed'));
  expect(store.sessions(runId).find((s) => s.id === pieceSess.id)?.providerState).toBe('in_progress');
  bridge.runPorts.onLeaseChanged!(makeLease('revoked'));
  expect(store.localTurn(pieceSess.id)?.status).toBe('aborted');
  bridge.runPorts.onLeaseChanged!(makeLease('failed', {
    errorCode: 'CONTAINER_OOM', errorCategory: 'process_exit', errorNote: 'Killed', endedAt: null,
  }));
  expect(store.localTurn(pieceSess.id)).toMatchObject({
    status: 'failed', errorCode: 'CONTAINER_OOM', failureCategory: 'process_exit', errorNote: 'Killed',
  });
  bridge.runPorts.onLeaseChanged!(makeLease('completed', { sessionRowId: 'missing-session' }));

  // A partial heartbeat with a result is not the completed lease's proof of no change.
  store.updateSession(pieceSess.id, { active: false });
  const pendingFix = store.addSession({
    runId, pieceId: 'p1', role: 'implementer', workMode: 'byoc', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: freshSha, pendingTurnId: 'fix_piece',
  });
  store.addLocalTurn({ sessionRowId: pendingFix.id, runId, passKind: 'fix_piece', baseSha: freshSha });
  const fixLease = { sessionRowId: pendingFix.id, passKind: 'fix_piece' as const };
  bridge.runPorts.onLeaseChanged!(makeLease('active', { ...fixLease, resultSha: freshSha }));
  bridge.runPorts.onLeaseChanged!(makeLease('completed', fixLease));
  expect(store.localTurn(pendingFix.id)).toMatchObject({ status: 'completed', resultSha: null });

  // onRunnerLost: missing run, live run -> needs_recovery, and terminal run (transitioned = false)
  bridge.runPorts.onRunnerLost!('missing', runnerAlt, ['l1']);
  bridge.runPorts.onRunnerLost!(startedDefault.runId, runnerDefault, ['l1']); // already stopped -> transitioned false
  expect(store.run(startedDefault.runId)?.state).toBe('stopped');

  // Recheck after RUNNER_LOST exercises selectOnlineRunner (preferred online -> default fallback -> first eligible -> none)
  bridge.runPorts.onRunnerLost!(runId, runnerAlt, ['l1']);
  expect(store.run(runId)?.state).toBe('needs_recovery');
  // 1) Preferred runnerAlt is online -> stays on runnerAlt
  runnersList = [
    { id: runnerDefault, name: 'dev-box', online: true, linkPath: 'direct', capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: true, state: 'paired', copilotGrantState: 'active' },
    { id: runnerAlt, name: 'alt-box', online: true, linkPath: 'relay', capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: false, state: 'paired', copilotGrantState: 'active' },
  ];
  await runs.port.act(alice, runId, { requestId: 'recheck-pref', action: 'recheck' });
  expect(store.run(runId)?.runnerId).toBe(runnerAlt);

  // 2) Preferred runnerAlt goes offline -> rebinds to default runnerDefault
  bridge.runPorts.onRunnerLost!(runId, runnerAlt, ['l2']);
  runnersList = [
    { id: runnerDefault, name: 'dev-box', online: true, linkPath: 'direct', capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: true, state: 'paired', copilotGrantState: 'active' },
    { id: runnerAlt, name: 'alt-box', online: false, linkPath: null, capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: false, state: 'paired', copilotGrantState: 'active' },
  ];
  await runs.port.act(alice, runId, { requestId: 'recheck-def', action: 'recheck' });
  expect(store.run(runId)?.runnerId).toBe(runnerDefault);

  // 3) No default eligible -> falls back to first eligible (runnerAlt)
  bridge.runPorts.onRunnerLost!(runId, runnerDefault, ['l3']);
  runnersList = [
    { id: runnerAlt, name: 'alt-box', online: true, linkPath: 'relay', capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: false, state: 'paired', copilotGrantState: 'active' },
  ];
  await runs.port.act(alice, runId, { requestId: 'recheck-first', action: 'recheck' });
  expect(store.run(runId)?.runnerId).toBe(runnerAlt);

  // 4) No eligible runner when byoc() is undefined -> recheck fails with CAPABILITY_UNAVAILABLE
  bridge.runPorts.onRunnerLost!(runId, runnerAlt, ['l4']);
  byocAvailable = false;
  expect(() => runs.port.act(alice, runId, { requestId: 'recheck-none', action: 'recheck' }))
    .toThrow(expect.objectContaining({ code: 'CAPABILITY_UNAVAILABLE' }));
  expect((await runs.port.detail(alice, runId)).byocQuestions).toEqual([]);
  byocAvailable = true;

  // answerQuestion guards: non-byoc -> ACTION_UNAVAILABLE, mirrored -> RUN_MIRRORED, missing byoc module -> CAPABILITY_UNAVAILABLE
  const nonByocId = store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '45', parentIssueNumber: 45,
    title: 'Non-BYOC run', issueUrl: 'https://github.com/org/repo/issues/45', workMode: 'github_managed',
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });
  expect(() => runs.port.answerQuestion!(alice, nonByocId, 'q-1', { answer: 'ok' }))
    .toThrow(expect.objectContaining({ code: 'ACTION_UNAVAILABLE' }));

  db.prepare("UPDATE runs SET sync_mode = 'mirrored' WHERE id = ?").run(runId);
  expect(() => runs.port.answerQuestion!(alice, runId, 'q-1', { answer: 'ok' }))
    .toThrow(expect.objectContaining({ code: 'RUN_MIRRORED' }));
  db.prepare("UPDATE runs SET sync_mode = 'owned' WHERE id = ?").run(runId);

  // Missing byoc module & missing digest edge branches
  byocAvailable = false;
  expect(() => runs.port.answerQuestion!(alice, runId, 'q-1', { answer: 'ok' }))
    .toThrow(expect.objectContaining({ code: 'CAPABILITY_UNAVAILABLE' }));
  expect((await runs.port.options(alice, 'conn', {})).byocRunners).toEqual([]);
  await runs.port.stop(alice, runId); // onStopByoc when byoc() is undefined -> no-op
  store.transition(runId, ['stopping'], 'stopped');
  store.transition(nonByocId, ['planning'], 'stopped');

  // A missing immutable pin cannot recover by polling or consulting the latest defaults.
  const noDigestRunId = store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '46', parentIssueNumber: 46,
    title: 'No digest run', issueUrl: 'https://github.com/org/repo/issues/46', workMode: 'byoc', runnerId: runnerAlt,
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 46, id: '100046', url: 'https://github.com/org/repo/issues/46' });
  digestValue = null;
  await runs.runNext();
  expect(store.run(noDigestRunId)).toMatchObject({
    state: 'needs_attention', attentionCode: 'BYOC_LOADOUT_INVALID',
    attentionNote: expect.stringContaining('start a new run'),
  });
  expect(store.nextDue(clock.now + 60_000)?.id).not.toBe(noDigestRunId);
  expect(store.sessions(noDigestRunId)).toHaveLength(0);
  digestValue = 'digest-plan-v1';
  store.transition(noDigestRunId, ['needs_attention'], 'planning');
  store.schedule(noDigestRunId, clock.now);
  await runs.runNext(); // hits enqueueLease when byoc() is undefined (throws CAPABILITY_UNAVAILABLE)
  // With an existing active session + local turn, byoc() undefined hits getActiveLeaseForSession ?? null
  const existingSess = store.sessions(noDigestRunId)[0];
  if (existingSess) {
    store.updateSession(existingSess.id, { active: true });
    store.schedule(noDigestRunId, clock.now);
    await runs.runNext();
  }
  expect(store.run(noDigestRunId)).toBeDefined();
});

it('releases activityBus subscription and clears buffered events when an activityStream closes before subscribe() runs', async () => {
  const { createActivityEventBus } = await import('./activity/bus.js');
  const realBus = createActivityEventBus();
  const subscriptions: Array<{
    listenerSpy: ReturnType<typeof vi.fn>;
    unsubSpy: ReturnType<typeof vi.fn>;
  }> = [];
  const trackedBus: import('./activity/bus.js').ActivityEventBus = {
    publish: (event) => realBus.publish(event),
    notifyFinalized: (id, state) => realBus.notifyFinalized(id, state),
    subscribe: (id, listener) => {
      const listenerSpy = vi.fn(listener);
      const realUnsub = realBus.subscribe(id, listenerSpy);
      const unsubSpy = vi.fn(realUnsub);
      subscriptions.push({ listenerSpy, unsubSpy });
      return unsubSpy;
    },
    trackStream: (closeFn) => realBus.trackStream(closeFn),
    closeAllStreams: () => realBus.closeAllStreams(),
    activeStreamCount: () => realBus.activeStreamCount(),
  };

  const { runs, store } = syncFixture({ activityBus: trackedBus });
  const runId = store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '91', parentIssueNumber: 91, title: 'Leak check run',
    issueUrl: 'https://github.com/org/repo/issues/91', workMode: 'factory_managed',
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });

  const publishLive = (seq: number): void => {
    trackedBus.publish({
      seq,
      runId,
      pieceId: null,
      sessionRowId: 'sess-91',
      runtimeSource: 'factory_managed',
      eventId: `ev:${seq}`,
      sourceVersion: null,
      parentEventId: null,
      sdkType: 'supervisor.status',
      category: 'lifecycle',
      level: 3,
      status: 'info',
      title: `Live ${seq}`,
      payload: {},
      occurredAt: 1_000 + seq,
    });
  };

  // 1. Explicit dispose() before subscribe() (e.g. mid-replay client disconnect or logout)
  const s1 = await runs.port.activityStream!(alice, runId, {});
  expect(s1.live).toBe(true);
  expect(subscriptions).toHaveLength(1);
  publishLive(1);
  expect(subscriptions[0]!.listenerSpy).toHaveBeenCalledTimes(1);
  expect(subscriptions[0]!.unsubSpy).not.toHaveBeenCalled();

  s1.dispose!();
  expect(subscriptions[0]!.unsubSpy).toHaveBeenCalledOnce();
  publishLive(2);
  expect(subscriptions[0]!.listenerSpy).toHaveBeenCalledTimes(1);
  const lateListener1 = vi.fn();
  s1.subscribe(lateListener1)();
  expect(lateListener1).not.toHaveBeenCalled();

  // 2. trackStream close callback via runs.closeStreams() before subscribe() (e.g. server close mid-replay)
  const s2 = await runs.port.activityStream!(alice, runId, {});
  expect(s2.live).toBe(true);
  expect(subscriptions).toHaveLength(2);
  const onClose = vi.fn();
  s2.trackStream(onClose);
  publishLive(3);
  expect(subscriptions[1]!.listenerSpy).toHaveBeenCalledTimes(1);

  runs.closeStreams();
  expect(onClose).toHaveBeenCalledOnce();
  expect(subscriptions[1]!.unsubSpy).toHaveBeenCalledOnce();
  publishLive(4);
  expect(subscriptions[1]!.listenerSpy).toHaveBeenCalledTimes(1);
  const lateListener2 = vi.fn();
  s2.subscribe(lateListener2)();
  expect(lateListener2).not.toHaveBeenCalled();
});

it('streams live hydrated snapshot updates and done on activityStream for non-terminal mirrored runs while keeping REST activity.live false', async () => {
  const { createActivityEventBus } = await import('./activity/bus.js');
  const activityBus = createActivityEventBus();
  const { runs, store } = syncFixture({ activityBus });
  const mirroredId = 'mirrored-sse-run';
  store.hydrateMirroredRun({
    run: {
      id: mirroredId, requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity',
      connectionGeneration: 1, copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7',
      defaultBranch: 'main', requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '92',
      parentIssueNumber: 92, title: 'Mirrored run 92', issueUrl: 'https://github.com/org/repo/issues/92',
      workMode: 'github_managed', customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false, pull: null,
      nextPollAt: 10_000, createdAt: 10_000, updatedAt: 10_000,
      ownerDeviceId: 'device-remote', ownerDeviceName: 'Remote-Mac', ownershipEpoch: 1,
      snapshotVersion: 2, remoteBlobSha: 'a'.repeat(40),
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });
  store.appendActivityEvent({
    runId: mirroredId, pieceId: null, sessionRowId: null, runtimeSource: 'engine',
    eventId: 'mirror:init', sdkType: 'engine.snapshot_hydrated', category: 'lifecycle',
    level: 3, status: 'info', title: 'Initial mirrored snapshot', payload: {},
  });

  // REST read still reports mirrored: true, live: false per Spec §6.5
  const snap = await runs.port.activity!(alice, mirroredId, {});
  expect(snap.mirrored).toBe(true);
  expect(snap.live).toBe(false);
  expect(snap.finalized).toBe(false);

  // SSE stream stays open (live: true) and delivers live hydrated updates + done
  const stream = await runs.port.activityStream!(alice, mirroredId, {});
  expect(stream.live).toBe(true);
  expect(stream.finalized).toBe(false);
  expect(stream.initial).toHaveLength(1);

  const received: import('./activity/bus.js').ActivityStreamMessage[] = [];
  const unsub = stream.subscribe((msg) => received.push(msg));

  const hydrated = store.appendActivityEvent({
    runId: mirroredId, pieceId: null, sessionRowId: null, runtimeSource: 'engine',
    eventId: 'mirror:update', sdkType: 'engine.snapshot_hydrated', category: 'lifecycle',
    level: 3, status: 'info', title: 'Hydrated snapshot update', payload: {},
  })!;
  activityBus.publish(hydrated);
  store.transition(mirroredId, ['working'], 'completed', {});
  store.markActivityFinalized(mirroredId, 20_000);
  activityBus.notifyFinalized(mirroredId, 'completed');
  unsub();

  expect(received).toEqual([
    { type: 'event', event: hydrated },
    { type: 'done', runId: mirroredId, state: 'completed', finalized: true },
  ]);

  // Once terminal + finalized, subsequent activityStream closes immediately with terminalState
  const postStream = await runs.port.activityStream!(alice, mirroredId, {});
  expect(postStream.live).toBe(false);
  expect(postStream.finalized).toBe(true);
  expect(postStream.terminalState).toBe('completed');
});

it('defers BYOC session activity bus notifications until the shared SQLite transaction commits and suppresses them on rollback', async () => {
  const { createActivityEventBus } = await import('./activity/bus.js');
  const { createByocLeaseStore } = await import('../runners/leases.js');
  const activityBus = createActivityEventBus();
  const { db, runs, store } = syncFixture({ activityBus });
  const runnerId = '33333333-3333-4333-8333-333333333333';
  db.exec(`
    INSERT INTO runners (id,user_id,name,public_key,platform,arch,version,protocol_version,state,is_default,capacity,created_at,updated_at)
      VALUES ('${runnerId}','alice','tx-box','pk-tx','linux','x64','1.0.0',1,'paired',1,2,1,1);
  `);

  const run = seedRun(db, store, { workMode: 'byoc', runnerId });
  const session = store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'byoc', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: 'a'.repeat(40), pendingTurnId: 'plan',
  });
  const leaseStore = createByocLeaseStore(db, () => 20_000);
  const lease = leaseStore.enqueueLease({
    runId: run.id,
    sessionRowId: session.id,
    runnerId,
    role: 'planner',
    passKind: 'planner_initial',
    offer: {
      repoUrl: 'https://github.com/org/repo.git',
      defaultBranch: 'main',
      branchName: 'factory/issue-42-tx',
      baseSha: 'a'.repeat(40),
      expectedHeadSha: null,
      headMustExist: false,
      allowedWritePrefixes: ['docs/plans/issue-42/'],
      model: 'gpt-5',
      reasoningEffort: 'medium',
      instructions: 'Plan instructions',
      prompt: 'Plan the issue',
      loadoutDigest: '0'.repeat(64),
      author: { name: 'Factory', email: 'factory@example.com' },
      commitMessage: 'plan',
      pushBranch: true,
      timeoutSecs: 1800,
    },
  });
  leaseStore.markOffered(lease.id);
  leaseStore.markAccepted(lease.id, 1);

  const bridge = runs.byocBridge;

  const published: unknown[] = [];
  const unsub = activityBus.subscribe(run.id, (msg) => { published.push(msg); });

  const batch = [
    { seq: 1, kind: 'status', payload: { summary: 'Event 1' }, occurredAt: '2026-12-16T00:00:01Z' },
    { seq: 2, kind: 'status', payload: { summary: 'Event 2' }, occurredAt: '2026-12-16T00:00:02Z' },
  ] as const;

  // If a later event throws, SQLite rolls back both activity persistence and ackedSeq AND zero live events publish.
  expect(() => leaseStore.processSessionEvents(
    lease.id,
    1,
    batch,
    (ev) => {
      bridge.runPorts.appendSessionEvent!({
        runId: run.id,
        sessionRowId: session.id,
        seq: ev.seq,
        kind: 'status',
        payload: ev.payload as Record<string, unknown>,
        occurredAt: Date.parse(ev.occurredAt),
      });
      if (ev.seq === 2) throw new Error('simulated failure mid-batch');
    },
    bridge.runPorts.runInTransaction,
  )).toThrow('simulated failure mid-batch');

  expect(published).toEqual([]);
  expect(store.activityEvents(run.id)).toEqual([]);
  expect(leaseStore.getLease(lease.id)?.lastAckedSeq).toBe(0);

  // When the shared transaction commits, events persist, lastAckedSeq advances, and live subscribers receive them after commit.
  let seenDuringCallback = -1;
  const ack = leaseStore.processSessionEvents(
    lease.id,
    1,
    batch,
    (ev) => {
      bridge.runPorts.appendSessionEvent!({
        runId: run.id,
        sessionRowId: session.id,
        seq: ev.seq,
        kind: 'status',
        payload: ev.payload as Record<string, unknown>,
        occurredAt: Date.parse(ev.occurredAt),
      });
      seenDuringCallback = published.length;
    },
    bridge.runPorts.runInTransaction,
  );
  unsub();

  expect(ack).toEqual({ ackedSeq: 2 });
  expect(seenDuringCallback).toBe(0);
  expect(published).toHaveLength(2);
  expect(leaseStore.getLease(lease.id)?.lastAckedSeq).toBe(2);
  expect(store.activityEvents(run.id)).toHaveLength(2);
});



