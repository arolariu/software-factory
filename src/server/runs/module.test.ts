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
import { createFakePorts, seedRun } from './fake-ports.js';
import { marker } from './instructions.js';
import { createRuns } from './module.js';
import type { PassPromptEnhancer } from './prompt-enhancement.js';
import { RunAccessLost, type Plan } from './types.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const alice = { id: 'alice' };
const active = { state: 'active' } as const;
const offered: TeamRunSettings = { mode: 'all' };
const plan: Plan = {
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.', acceptanceChecks: ['Pages 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'Document the cursor.', acceptanceChecks: ['Docs name it'], dependsOn: ['p1'] },
  ],
};
const catalogModel = (id: string, policy: 'enabled' | 'disabled', reasoning: string[] = []) =>
  ({ id, name: id.toUpperCase(), policy, reasoning, defaultReasoning: null });
const startRun = (patch: Partial<ApiDto<'startRun'>> = {}): ApiDto<'startRun'> => ({
  startRequestId: 'start-1', workItemKey: '42', copilotAccountId: 'copilot', workMode: 'github_managed', planner: { model: 'gpt-5' },
  ...patch,
});
const reply = ({ summary, pieces }: Plan) => `${summary}\n\n\`\`\`json\n${JSON.stringify({ pieces })}\n\`\`\``;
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

// The runs module over a real store and the fake GitHub, agent tasks and sessions of alice's org/repo (#42 is open). Without
// the access seam it opens ports with the identity's grants, of which this one has no Copilot account.
function fixture(settings: TeamRunSettings = offered,
  seams: { access?: false; catalog?: false; enhancePassPrompt?: PassPromptEnhancer } = {}) {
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
  const access = { open: async () => ports, forRequester: async () => ports };
  const runs = createRuns({
    db, options: { settings: () => state.settings }, fetcher: vi.fn<typeof fetch>(), cursorKey: new Uint8Array(32).fill(3), identity,
    now: () => clock.now,
    ...(seams.catalog !== false && { catalog }),
    ...(seams.access !== false && { access }),
    ...(seams.enhancePassPrompt && { enhancePassPrompt: seams.enhancePassPrompt }),
  });
  return { db, clock, ports, state, catalog, access, runs };
}

// A factory-managed run on #42. GitHub refuses the cloud sessions it needs, so none can be started now, but one started before
// still runs.
function factoryRun({ db, clock }: ReturnType<typeof fixture>): string {
  return seedRun(db, createRunStore(db, () => clock.now), { planner: { model: 'gpt-5', reasoningEffort: 'low' } }).id;
}

// A factory-managed run on #42 whose planner proposed the plan.
async function awaitingApproval(world: ReturnType<typeof fixture>) {
  const { runs, ports, clock } = world;
  const runId = factoryRun(world);
  await runs.runNext();
  const [planner] = ports.state.sessions;
  const [turnId] = [...planner?.turns.keys() ?? []];
  if (!planner || turnId === undefined) throw new Error('The planner did not start.');
  planner.turns.set(turnId, { status: 'ended', text: reply(plan), activity: [], usage: null });
  clock.now += pollMs.active;
  await runs.runNext();
  return runId;
}

it('takes a factory-managed run from planning to awaiting approval', async () => {
  const world = fixture();
  const { runs, ports } = world;
  const runId = await awaitingApproval(world);
  expect(ports.state.sessions).toEqual([expect.objectContaining({ branch: 'main', model: 'gpt-5', reasoningEffort: 'low' })]);
  const detail = await runs.port.detail(alice, runId);
  expect(detail).toMatchObject({
    run: { runId, workItemKey: '42', state: 'awaiting_approval', workMode: 'factory_managed' },
    planner: { model: 'gpt-5', reasoningEffort: 'low' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    plan: { revision: 1, summary: plan.summary, pieces: plan.pieces, decision: null },
    actions: { approve: { available: true }, requestChanges: { available: true }, reject: { available: true } },
  });
  expect(await runs.port.list(alice, 'conn', active)).toMatchObject({ items: [{ runId, state: 'awaiting_approval' }], nextCursor: null });
  expect(runs.activeSessions(alice)).toEqual([expect.objectContaining({
    sessionId: `${runId}:plan`, owner: { kind: 'run', runId, pieceId: null, role: 'planner' }, connectionId: 'conn', repoId: 'repo',
    state: 'waiting_input', blocker: 'plan_approval',
  })]);
  expect(runs.statistics(alice)).toMatchObject({ active: 1, completed: 0, deliveredPrs: 0 });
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

it('files pieces after approval', async () => {
  const world = fixture();
  const { runs, ports } = world;
  const runId = await awaitingApproval(world);
  expect(await runs.port.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'approve' }))
    .toEqual({ operationId: expect.any(String) });
  await runs.runNext();
  const detail = await runs.port.detail(alice, runId);
  expect(detail.run.state).toBe('working');
  expect(detail.pieces).toMatchObject([
    { id: 'p1', state: 'filed', issue: { number: 43, url: 'https://github.com/org/repo/issues/43' } },
    { id: 'p2', state: 'blocked', issue: { number: 44, url: 'https://github.com/org/repo/issues/44' } },
  ]);
  const issue = (number: number) => ports.state.issues.find((candidate) => candidate.number === number);
  expect(issue(42)?.subIssueIds).toEqual(['100043', '100044']);
  expect(issue(44)?.blockedByIds).toEqual(['100043']);
  expect(ports.state.comments).toEqual([expect.objectContaining({ issueNumber: 42, authorLogin: 'alice' })]);
  expect(await runs.port.stop(alice, runId)).toEqual({ operationId: expect.any(String) });
  expect((await runs.port.detail(alice, runId)).run.state).toBe('stopping');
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
  const { runs, state, ports, clock } = world;
  const factory = factoryRun(world);
  state.settings = { mode: 'off' };
  await runs.runNext();
  const held = await runs.port.detail(alice, factory);
  expect(held).toMatchObject({ run: { state: 'needs_attention' }, attention: { code: 'RUNS_DISABLED', note: null } });
  expect(held.actions.stop).toEqual({ available: true });
  expect(ports.state.sessions).toEqual([]);

  state.settings = offered;
  clock.now += pollMs.parked;
  await runs.runNext();
  expect((await runs.port.detail(alice, factory)).run.state).toBe('planning');
  expect(ports.state.sessions).toHaveLength(1);

  // Only factory-managed work is enabled now, so a GitHub-managed run is held too.
  await runs.port.stop(alice, factory);
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 43, id: '100043', url: 'https://github.com/org/repo/issues/43' });
  const github = await runs.port.start(alice, 'conn', startRun({ startRequestId: 'start-2', workItemKey: '43' }));
  state.settings = { mode: 'factory_managed' };
  await runs.runNext();
  await runs.runNext();
  expect((await runs.port.detail(alice, factory)).run.state).toBe('stopping');
  expect(await runs.port.detail(alice, github.runId)).toMatchObject({ run: { state: 'needs_attention' }, attention: { code: 'RUNS_DISABLED' } });
});

it("names an issue's run and closes Start run on it, and leaves issues alone where runs aren't offered", async () => {
  const world = fixture({ mode: 'off' });
  const { runs, state } = world;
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
  await runs.runNext();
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
it('offers a reviewer of the same family when the account enables no other, but starts no factory-managed run', async () => {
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
  // Only factory-managed work takes a reviewer, and GitHub refuses the cloud sessions it needs.
  const reviewed = startRun({ workMode: 'factory_managed', implementer: { model: 'gpt-5' }, reviewer: { model: 'gpt-5-mini' } });
  await expect(runs.port.start(alice, 'conn', reviewed)).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
});

it('starts a reopened piece on the next tick, whatever its closed pull request left uncertain', async () => {
  const world = fixture();
  const { runs, db, clock } = world;
  const runId = await awaitingApproval(world);
  await runs.port.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'approve' });
  await runs.runNext();
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  // The first piece's pull request was closed while the outcome of its findings comment was unknown.
  store.updatePiece(runId, 'p1', { state: 'closed', prNumber: 61, prUrl: 'https://github.com/org/repo/pull/61', headSha: 'sha-61' });
  const findings = effects.reserve({ runId, pieceId: 'p1', kind: 'post_comment', subject: 'findings:p1:1', generation: 1 });
  effects.begin(findings.id);
  effects.uncertain(findings.id, 'PROVIDER_ERROR');
  await runs.port.act(alice, runId, { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' });
  // Late enough that the tick would reconcile the comment if it were still uncertain.
  clock.now += reconcileDelayMs;
  await runs.runNext();
  const [piece] = (await runs.port.detail(alice, runId)).pieces;
  expect(piece).toMatchObject({ id: 'p1', state: 'implementing', blocker: null, pr: null, previousPrs: [{ number: 61 }] });
  expect(effects.find(runId, 'post_comment', 'findings:p1:1')).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR' });
  expect(world.ports.state.sessions).toHaveLength(2);
});

// Acceptance: a start on an issue that is a piece of an active run.
it("refuses a start on a piece of an active run, by the run's records and by the piece's marker", async () => {
  const world = fixture();
  const { runs, ports } = world;
  const runId = await awaitingApproval(world);
  await runs.port.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'approve' });
  // Before filing, the second piece's issue already exists with its marker, but the run hasn't recorded it.
  const marked = ports.state.issues.find(({ number }) => number === 42)!;
  ports.state.issues.push({ ...marked, number: 50, id: '100050', url: 'https://github.com/org/repo/issues/50',
    body: `Document the cursor.\n\n${marker(runId, 'issue:p2')}` });
  const start = (requestId: string, workItemKey: string) =>
    Promise.resolve(runs.port.start(alice, 'conn', startRun({ startRequestId: requestId, workItemKey }))).catch((error: unknown) => error);
  expect(await start('start-2', '50')).toMatchObject({ code: 'PIECE_OF_ACTIVE_RUN' });
  await runs.runNext();
  const filed = (await runs.port.detail(alice, runId)).pieces.map(({ id, issue }) => [id, issue?.number]);
  expect(filed).toEqual([['p1', 51], ['p2', 52]]);
  // Once filed, the run's records name the piece even if its issue no longer carries the marker.
  const recorded = ports.state.issues.find(({ number }) => number === 51)!;
  recorded.body = 'The marker was edited out.';
  expect(await start('start-3', '51')).toMatchObject({ code: 'PIECE_OF_ACTIVE_RUN' });
  expect(await start('start-4', '42')).toMatchObject({ code: 'RUN_ALREADY_ACTIVE' });
  expect((await runs.port.list(alice, 'conn', active)).items.map(({ runId: id }) => id)).toEqual([runId]);
  // A piece of a run that ended is free to start its own run.
  await runs.port.stop(alice, runId);
  createRunStore(world.db, () => world.clock.now).transition(runId, ['stopping'], 'stopped');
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

it('enhances merge-stage instructions transiently for the owner and an open GitHub pull request', async () => {
  const enhancePassPrompt = vi.fn<PassPromptEnhancer>(async () => ({
    prompt: '## Goal\nFix stale findings.\n\n## Tasks\n- Inspect the current pull request.',
  }));
  const world = fixture(offered, { enhancePassPrompt });
  const { runs, db, ports, clock } = world;
  const store = createRunStore(db, () => clock.now);
  const runId = store.createRun({
    requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
    copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
    requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '42', parentIssueNumber: 42, title: 'Enhance prompt',
    issueUrl: 'https://github.com/org/repo/issues/42', workMode: 'github_managed',
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
  });
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: {} });
  const pull = ports.state.pulls[0]!;
  store.setPull(runId, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  const sessionsBefore = store.sessions(runId).length;

  await expect(runs.port.enhancePassPrompt!(alice, runId, { prompt: 'Fix stale findings' }))
    .rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(enhancePassPrompt).not.toHaveBeenCalled();

  store.transition(runId, ['planning'], 'ready_for_review');
  const activityBefore = store.activity(runId, 100).length;
  const result = await runs.port.enhancePassPrompt!(alice, runId, { prompt: 'Fix stale findings' });
  expect(result).toEqual({ prompt: expect.stringContaining('## Goal') });
  expect(enhancePassPrompt).toHaveBeenCalledExactlyOnceWith(
    alice, 'copilot', { prompt: 'Fix stale findings' }, undefined,
  );
  expect(store.sessions(runId)).toHaveLength(sessionsBefore);
  expect(store.activity(runId, 100)).toHaveLength(activityBefore);
  expect(store.run(runId)?.state).toBe('ready_for_review');
  expect(createRunEffects(db).unsettled(runId)).toEqual([]);

  await expect(runs.port.enhancePassPrompt!({ id: 'bob' }, runId, { prompt: 'x' }))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
  pull.state = 'closed';
  await expect(runs.port.enhancePassPrompt!(alice, runId, { prompt: 'x' }))
    .rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
});

function readyPassRun(world: ReturnType<typeof fixture>, workMode: 'github_managed' | 'factory_managed' = 'github_managed',
  issueNumber = 42) {
  const { db, clock, ports } = world;
  const store = createRunStore(db, () => clock.now);
  const run = seedRun(db, store, { workMode, parentIssueNumber: issueNumber });
  const { pullNumber } = ports.copilot.openPull({ closes: issueNumber, files: {} });
  const pull = ports.state.pulls.find(({ number }) => number === pullNumber)!;
  Object.assign(pull, { mergeable: true, mergeableState: 'clean', draft: false });
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(run.id, ['planning'], 'ready_for_review');
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, { outcome: 'skipped', expectedHeadSha: pull.headSha });
  return { store, runId: run.id, pull };
}

it('admits a pass once on the verified live head, replaying before another live read', async () => {
  const world = fixture();
  const { runs, ports } = world;
  const { store, runId, pull } = readyPassRun(world);
  const input = { expectedHeadSha: pull.headSha, prompt: '  Test instructions  ', requestId: 'pass-1', action: 'additional_pass' } as const;
  const accepted = await runs.port.act(alice, runId, input);
  expect(store.additionalPasses(runId)).toMatchObject([{
    number: 1, prompt: input.prompt, state: 'requested', pullNumber: pull.number, expectedHeadSha: pull.headSha,
  }]);
  expect(store.run(runId)?.state).toBe('ready_for_review');
  expect(store.activity(runId, 100).every(({ label }) => !label.includes(input.prompt))).toBe(true);
  pull.state = 'closed';
  const calls = ports.calls.length;
  await expect(runs.port.act(alice, runId, input)).resolves.toEqual(accepted);
  const reordered = { action: input.action, requestId: input.requestId, prompt: input.prompt, expectedHeadSha: input.expectedHeadSha };
  await expect(runs.port.act(alice, runId, reordered)).resolves.toEqual(accepted);
  expect(store.additionalPasses(runId)).toHaveLength(1);
  expect(ports.calls).toHaveLength(calls);
  await expect(runs.port.act(alice, runId, { ...input, prompt: 'changed' })).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
  await expect(runs.port.act(alice, runId, { ...reordered, prompt: input.prompt.trim() }))
    .rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
  await expect(runs.port.act(alice, runId, { ...reordered, expectedHeadSha: 'different-head' }))
    .rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
  await expect(runs.port.act({ id: 'bob' }, runId, input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(runs.port.act(alice, runId, { ...input, requestId: 'pass-2' }))
    .rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  await expect(runs.port.merge!(alice, runId, { requestId: 'merge', method: 'squash', expectedHeadSha: pull.headSha }))
    .rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  store.updateAdditionalPass(runId, 1, { state: 'failed', outcome: 'failed' });
  pull.state = 'open';
  await expect(runs.port.act(alice, runId, { ...input, requestId: 'pass-2' })).resolves.toHaveProperty('operationId');
  expect(store.additionalPasses(runId).map(({ number }) => number)).toEqual([1, 2]);
});

it('gates pass admission and projection when team runs are disabled, but replays receipts', async () => {
  const world = fixture();
  const { store, runId, pull } = readyPassRun(world);
  const input = { action: 'additional_pass', requestId: 'pass', prompt: 'instructions', expectedHeadSha: pull.headSha } as const;
  world.state.settings = { mode: 'off' };
  expect((await world.runs.port.detail(alice, runId)).actions.additionalPass)
    .toEqual({ available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' });
  await expect(world.runs.port.act(alice, runId, input)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(store.additionalPasses(runId)).toEqual([]);
  expect(store.run(runId)?.state).toBe('ready_for_review');
  world.state.settings = offered;
  const receipt = await world.runs.port.act(alice, runId, input);
  store.updateAdditionalPass(runId, 1, { state: 'failed', outcome: 'failed' });
  world.state.settings = { mode: 'off' };
  await expect(world.runs.port.act(alice, runId, input)).resolves.toEqual(receipt);
  await expect(world.runs.port.act(alice, runId, { ...input, requestId: 'new-pass' }))
    .rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(store.additionalPasses(runId)).toHaveLength(1);
});

it('rejects invalid passes and active or uncertain merges without creating history', async () => {
  const world = fixture();
  const { runs, db } = world;
  const { store, runId, pull } = readyPassRun(world);
  const input = { action: 'additional_pass', requestId: 'pass-1', prompt: 'instructions', expectedHeadSha: pull.headSha } as const;
  for (const prompt of ['  ', 'x'.repeat(4001), 'text\0text']) {
    await expect(runs.port.act(alice, runId, { ...input, prompt })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  }
  await expect(runs.port.act(alice, runId, { ...input, expectedHeadSha: 'x'.repeat(201) }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(runs.port.act(alice, runId, { ...input, expectedHeadSha: 'stale' }))
    .rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  pull.headSha = 'new-live-head';
  await expect(runs.port.act(alice, runId, input)).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  await expect(runs.port.act(alice, runId, { ...input, expectedHeadSha: pull.headSha }))
    .rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  pull.headSha = input.expectedHeadSha;
  pull.state = 'closed';
  await expect(runs.port.act(alice, runId, input)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  pull.state = 'open';
  const effects = createRunEffects(db);
  const reserved = effects.reserve({ runId, pieceId: null, kind: 'merge_pull', subject: 'merge:test', generation: 1 });
  effects.begin(reserved.id);
  await expect(runs.port.act(alice, runId, input)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  effects.uncertain(reserved.id, 'PROVIDER_ERROR');
  await expect(runs.port.act(alice, runId, input)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(store.additionalPasses(runId)).toEqual([]);
});

it('rechecks admission after a stop races the live pull read', async () => {
  const world = fixture();
  const { store, runId, pull } = readyPassRun(world);
  let release!: () => void;
  let readStarted!: () => void;
  const started = new Promise<void>((resolve) => { readStarted = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const originalPull = world.ports.github.pull;
  vi.spyOn(world.ports.github, 'pull').mockImplementationOnce(async (number) => {
    readStarted();
    await proceed;
    return originalPull(number);
  });
  const pass = world.runs.port.act(alice, runId, {
    action: 'additional_pass', requestId: 'pass', prompt: 'instructions', expectedHeadSha: pull.headSha,
  });
  await started;
  await world.runs.port.stop(alice, runId);
  release();
  await expect(pass).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(store.additionalPasses(runId)).toEqual([]);
});

it('projects merge and pass unavailable while merge validation is awaiting GitHub', async () => {
  const world = fixture();
  const { runId, pull } = readyPassRun(world);
  let release!: () => void;
  let readStarted!: () => void;
  const started = new Promise<void>((resolve) => { readStarted = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(world.ports.github, 'pull').mockImplementationOnce(async () => {
    readStarted();
    await proceed;
    return null;
  });
  const merge = world.runs.port.merge!(alice, runId, {
    requestId: 'merge', method: 'squash', expectedHeadSha: pull.headSha,
  });
  await started;
  const detail = await world.runs.port.detail(alice, runId);
  expect(detail.actions.merge).toEqual({ available: false, reasonCode: 'ACTION_IN_PROGRESS' });
  expect(detail.actions.additionalPass).toEqual({ available: false, reasonCode: 'ACTION_IN_PROGRESS' });
  release();
  await expect(merge).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  const after = await world.runs.port.detail(alice, runId);
  expect(after.actions.merge).toEqual({ available: true });
  expect(after.actions.additionalPass).toEqual({ available: true });
});

it('serializes a merge behind an admitted pass and rejects a pass during an in-flight merge', async () => {
  const first = fixture();
  const a = readyPassRun(first);
  let releasePull!: () => void;
  let pullStarted!: () => void;
  const started = new Promise<void>((resolve) => { pullStarted = resolve; });
  const proceed = new Promise<void>((resolve) => { releasePull = resolve; });
  const originalPull = first.ports.github.pull;
  vi.spyOn(first.ports.github, 'pull').mockImplementationOnce(async (number) => {
    pullStarted();
    await proceed;
    return originalPull(number);
  });
  const pass = first.runs.port.act(alice, a.runId, {
    action: 'additional_pass', requestId: 'pass', prompt: 'instructions', expectedHeadSha: a.pull.headSha,
  });
  await started;
  const merge = first.runs.port.merge!(alice, a.runId, { requestId: 'merge', method: 'squash', expectedHeadSha: a.pull.headSha });
  releasePull();
  await pass;
  await expect(merge).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(a.pull.merged).toBe(false);

  const second = fixture();
  const b = readyPassRun(second);
  let releaseMerge!: () => void;
  let mergeStarted!: () => void;
  const merging = new Promise<void>((resolve) => { mergeStarted = resolve; });
  const continueMerge = new Promise<void>((resolve) => { releaseMerge = resolve; });
  vi.spyOn(second.ports.github, 'pull').mockImplementationOnce(async () => {
    mergeStarted();
    await continueMerge;
    return null;
  });
  const mergingResult = second.runs.port.merge!(alice, b.runId, { requestId: 'merge', method: 'squash', expectedHeadSha: b.pull.headSha });
  const mergeFailure = expect(mergingResult).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  await merging;
  await expect(second.runs.port.act(alice, b.runId, {
    action: 'additional_pass', requestId: 'pass', prompt: 'instructions', expectedHeadSha: b.pull.headSha,
  })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  releaseMerge();
  await mergeFailure;
  expect(b.store.additionalPasses(b.runId)).toEqual([]);
});

it('replays a pass receipt during an active merge and rejects reuse with a different body', async () => {
  const world = fixture();
  const { store, runId, pull } = readyPassRun(world);
  const input = { action: 'additional_pass', requestId: 'pass', prompt: 'instructions', expectedHeadSha: pull.headSha } as const;
  const receipt = await world.runs.port.act(alice, runId, input);
  store.updateAdditionalPass(runId, 1, { state: 'failed', outcome: 'failed' });
  let release!: () => void;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(world.ports.github, 'pull').mockImplementationOnce(async () => {
    started();
    await proceed;
    return null;
  });
  const merge = world.runs.port.merge!(alice, runId, { requestId: 'merge', method: 'squash', expectedHeadSha: pull.headSha });
  const failure = expect(merge).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  await reading;
  try {
    await expect(world.runs.port.act(alice, runId, input)).resolves.toEqual(receipt);
    await expect(world.runs.port.act(alice, runId, { ...input, prompt: 'different' }))
      .rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
  } finally {
    release();
  }
  await failure;
});

it('does not hold the worker or unrelated merges during a pass read', async () => {
  const world = fixture();
  const a = readyPassRun(world);
  const b = readyPassRun(world, 'github_managed', 43);
  const c = readyPassRun(world, 'github_managed', 44);
  a.store.schedule(a.runId, world.clock.now + 100_000);
  a.store.schedule(b.runId, world.clock.now);
  a.store.schedule(c.runId, world.clock.now + 100_000);
  let release!: () => void;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const originalPull = world.ports.github.pull;
  vi.spyOn(world.ports.github, 'pull').mockImplementationOnce(async (number) => {
    started();
    await proceed;
    return originalPull(number);
  });
  const pass = world.runs.port.act(alice, a.runId, {
    action: 'additional_pass', requestId: 'pass', prompt: 'instructions', expectedHeadSha: a.pull.headSha,
  });
  await reading;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Unrelated work was blocked by the pass read')), 1_000);
  });
  try {
    await Promise.race([world.runs.runNext(), deadline]);
    expect(a.store.run(b.runId)?.nextPollAt).toBeGreaterThan(world.clock.now);
    await Promise.race([
      world.runs.port.merge!(alice, c.runId, { requestId: 'merge', method: 'squash', expectedHeadSha: c.pull.headSha }),
      deadline,
    ]);
    expect(c.pull.merged).toBe(true);
  } finally {
    clearTimeout(timer);
    release();
  }
  await expect(pass).resolves.toHaveProperty('operationId');
});

it('rejects stale pass reads after a same-run worker tick, even when the head is unchanged', async () => {
  const world = fixture();
  const { store, runId, pull } = readyPassRun(world);
  let release!: () => void;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const oldPull = { ...pull };
  vi.spyOn(world.ports.github, 'pull').mockImplementationOnce(async () => {
    started();
    await proceed;
    return oldPull;
  });
  const pass = world.runs.port.act(alice, runId, {
    action: 'additional_pass', requestId: 'pass', prompt: 'instructions', expectedHeadSha: pull.headSha,
  });
  await reading;
  try {
    await world.runs.port.refresh!(alice, runId);
  } finally {
    release();
  }
  await expect(pass).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(store.additionalPasses(runId)).toEqual([]);
  expect(store.run(runId)?.state).toBe('ready_for_review');
  await expect(world.runs.port.act(alice, runId, {
    action: 'additional_pass', requestId: 'retry', prompt: 'instructions', expectedHeadSha: pull.headSha,
  })).resolves.toHaveProperty('operationId');
});

it('waits for a same-run worker already in flight before reading the pass head', async () => {
  const world = fixture();
  const { store, runId, pull } = readyPassRun(world);
  let release!: () => void;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const originalPull = world.ports.github.pull;
  const spy = vi.spyOn(world.ports.github, 'pull').mockImplementationOnce(async (number) => {
    started();
    await proceed;
    return originalPull(number);
  });
  const refresh = world.runs.port.refresh!(alice, runId);
  await reading;
  const pass = world.runs.port.act(alice, runId, {
    action: 'additional_pass', requestId: 'pass', prompt: 'instructions', expectedHeadSha: pull.headSha,
  });
  expect(spy).toHaveBeenCalledTimes(1);
  pull.headSha = 'new-head';
  release();
  await refresh;
  await expect(pass).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(spy).toHaveBeenCalledTimes(1);
  expect(store.additionalPasses(runId)).toEqual([]);
});

it('coalesces concurrent duplicate pass requests into one receipt', async () => {
  const world = fixture();
  const { store, runId, pull } = readyPassRun(world);
  let release!: () => void;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const originalPull = world.ports.github.pull;
  const spy = vi.spyOn(world.ports.github, 'pull').mockImplementationOnce(async (number) => {
    started();
    await proceed;
    return originalPull(number);
  });
  const input = { action: 'additional_pass', requestId: 'pass', prompt: 'instructions', expectedHeadSha: pull.headSha } as const;
  const first = world.runs.port.act(alice, runId, input);
  await reading;
  const second = world.runs.port.act(alice, runId, {
    expectedHeadSha: input.expectedHeadSha, prompt: input.prompt, requestId: input.requestId, action: input.action,
  });
  const different = world.runs.port.act(alice, runId, { ...input, prompt: 'different' });
  const rejected = expect(different).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
  release();
  const [a, b] = await Promise.all([first, second]);
  await rejected;
  expect(a).toEqual(b);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(store.additionalPasses(runId)).toHaveLength(1);
});

it('admits only one of two distinct concurrent passes on the same run', async () => {
  const world = fixture();
  const { store, runId, pull } = readyPassRun(world);
  let release!: () => void;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const originalPull = world.ports.github.pull;
  const spy = vi.spyOn(world.ports.github, 'pull').mockImplementationOnce(async (number) => {
    started();
    await proceed;
    return originalPull(number);
  });
  const input = { action: 'additional_pass', requestId: 'first', prompt: 'instructions', expectedHeadSha: pull.headSha } as const;
  const first = world.runs.port.act(alice, runId, input);
  await reading;
  const second = world.runs.port.act(alice, runId, { ...input, requestId: 'second' });
  const rejected = expect(second).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  release();
  await expect(first).resolves.toHaveProperty('operationId');
  await rejected;
  expect(spy).toHaveBeenCalledTimes(1);
  expect(store.additionalPasses(runId)).toHaveLength(1);
});

it('rejects a pass on a runtime without the capability or before review', async () => {
  const world = fixture();
  const { store, runId, pull } = readyPassRun(world, 'factory_managed');
  const input = { action: 'additional_pass', requestId: 'pass', prompt: 'instructions', expectedHeadSha: pull.headSha } as const;
  await expect(world.runs.port.act(alice, runId, input)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  store.transition(runId, ['ready_for_review'], 'working');
  await expect(world.runs.port.act(alice, runId, input)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(store.additionalPasses(runId)).toEqual([]);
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
  vi.restoreAllMocks();
});
