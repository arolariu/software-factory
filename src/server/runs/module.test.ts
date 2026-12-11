import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { ApiDto } from '../../shared/api/schemas.js';
import { ApiFailure } from '../http/problems.js';
import type { TeamRunSettings } from '../management/settings.js';
import { migrate } from '../persistence/migrations.js';
import { createRunEffects } from '../persistence/run-effects.js';
import { createRunStore } from '../persistence/run-store.js';
import type { RunConnection } from './capabilities.js';
import { reconcileDelayMs } from './effects-runner.js';
import { pollMs } from './engine.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from './fake-ports.js';
import { toPullRequestHostPort } from './factory-managed/host-port.js';
import type { LocalSessionSupervisor } from './factory-managed/local-sessions.js';
import type { GitWorkspacePort } from './factory-managed/workspace.js';
import { marker } from './instructions.js';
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
const startRun = (patch: Partial<ApiDto<'startRun'>> = {}): ApiDto<'startRun'> => ({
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
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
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
  const enqueued: { runId: string; sessionRowId: string; passKind: string; model: string; reasoningEffort: string | null }[] = [];
  const cleanedPaths: string[] = [];
  const workspace: GitWorkspacePort = {
    ensureWorkspace: vi.fn(async ({ runId }) => ({
      workspacePath: join(workspacesRoot, runId), relativePath: runId,
      baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, diverged: false,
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
      ports.state.branchHeads.set(branchName, expectedSha);
      return { sha: expectedSha };
    }),
    syncBaseAndTestMerge: vi.fn(async () => ({
      baseSha: fakeBaseMainSha, headSha: committedSha, behindCount: 0, hasConflicts: false, conflictedFiles: [],
    })),
    startConflictMerge: vi.fn(async () => ({ baseSha: fakeBaseMainSha, conflictedFiles: [] })),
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
    entitlement: 'verified' as ApiDto<'copilotAccounts'>['items'][number]['entitlement'],
    catalog: { models: [catalogModel('gpt-5', 'enabled', ['low', 'high']), catalogModel('claude-sonnet-4', 'enabled'),
      catalogModel('gemini-2.5-pro', 'disabled')], quota: null, credits: null } as ApiDto<'copilotCatalog'>,
  };
  const identity = {
    repositoryContext: (connectionId: string) => connectionId === 'conn' ? connection : undefined,
    readGrant: (connectionId: string) => connectionId === 'conn' ? 'valid' as const : 'denied' as const,
    readTokens: () => Promise.reject(new Error('The fake ports need no tokens.')),
    readCopilotToken: () => Promise.reject(new Error('The fake ports need no tokens.')),
    copilotLaunchAccount: () => undefined,
    copilotAccounts: (): ApiDto<'copilotAccounts'> => ({
      items: [{ id: 'copilot', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: state.entitlement }],
      defaultAccountId: 'copilot',
    }),
  };
  const catalog = vi.fn(async () => state.catalog);
  const access = {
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
  } as ApiDto<'copilotCatalog'>;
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
      { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['low', 'high'], workModes: ['github_managed', 'factory_managed'] },
      { id: 'claude-sonnet-4', name: 'CLAUDE-SONNET-4', family: 'anthropic', supportedEfforts: [],
        workModes: ['github_managed', 'factory_managed'] },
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
  ]);
  store.setPull(runId, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(runId, ['planning'], 'ready_for_review');
  store.startConflictStage(runId, pull.headSha);
  store.updateConflictStage(runId, { outcome: 'skipped', expectedHeadSha: pull.headSha });

  const live = await runs.port.pull!(alice, runId);
  expect(live.pull).toMatchObject({
    number: pullNumber, title: 'Add plan for #42', draft: true, mergeable: true, mergeableState: 'clean',
    additions: 40, deletions: 2, changedFiles: 2,
    checks: { passed: 1, failed: 0, pending: 0, total: 1 },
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

it('covers live pull caching, eviction, statuses, access failures, refresh on terminal runs, uncertain merge, connections, and cost hydration', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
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
  const { pullNumber: prA } = ports.copilot.openPull({ closes: 42, files: { 'src/a.ts': '1' } });
  const pullA = ports.state.pulls.find((p) => p.number === prA)!;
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

  // Omitted optional identity.connections falls back cleanly to empty connections, and defaults returns empty defaults for a new user.
  const noConns = fixture();
  expect((await noConns.runs.port.insights!({ id: 'nobody' }, { range: '7d' })).totals.runs).toBe(0);
  expect(await noConns.runs.port.defaults!({ id: 'nobody' })).toEqual({
    workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null, mergerModel: null,
  });
  vi.restoreAllMocks();
});
