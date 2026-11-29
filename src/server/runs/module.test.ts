import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { ApiDto } from '../../shared/api/schemas.js';
import { ApiFailure } from '../http/problems.js';
import type { TeamRunSettings } from '../management/settings.js';
import { migrate } from '../persistence/migrations.js';
import { createRunEffects } from '../persistence/run-effects.js';
import { createRunStore } from '../persistence/run-store.js';
import type { RunConnection } from './capabilities.js';
import { pollMs } from './engine.js';
import { createFakePorts } from './fake-ports.js';
import { createRuns } from './module.js';
import type { Plan } from './types.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const alice = { id: 'alice' };
const active = { state: 'active' } as const;
const offered: TeamRunSettings = { mode: 'all', repositories: new Set(['7']) };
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
  startRequestId: 'start-1', workItemKey: '42', copilotAccountId: 'copilot', workMode: 'factory_managed',
  implementer: { model: 'gpt-5', reasoningEffort: 'high' }, ...patch,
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
  const state = {
    settings,
    entitlement: 'verified' as ApiDto<'copilotAccounts'>['items'][number]['entitlement'],
    catalog: { models: [catalogModel('gpt-5', 'enabled', ['low', 'high']), catalogModel('claude-sonnet-4', 'enabled'),
      catalogModel('gemini-2.5-pro', 'disabled')] } as ApiDto<'copilotCatalog'>,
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
  const runs = createRuns({
    db, options: { settings: () => state.settings }, fetcher: vi.fn<typeof fetch>(), cursorKey: new Uint8Array(32).fill(3), identity,
    now: () => clock.now,
    ...(seams.catalog !== false && { catalog }),
    ...(seams.access !== false && { access: { open: async () => ports, forRequester: async () => ports } }),
  });
  return { db, clock, ports, state, catalog, runs };
}

// Starts a run on #42 and lets its planner propose the plan.
async function awaitingApproval(world: ReturnType<typeof fixture>) {
  const { runs, ports, clock } = world;
  const accepted = await runs.port.start(alice, 'conn', startRun());
  await runs.runNext();
  const [planner] = ports.state.sessions;
  const [turnId] = [...planner?.turns.keys() ?? []];
  if (!planner || turnId === undefined) throw new Error('The planner did not start.');
  planner.turns.set(turnId, { status: 'ended', text: reply(plan), activity: [], usage: null });
  clock.now += pollMs.active;
  await runs.runNext();
  return accepted.runId;
}

it('takes a factory-managed run from start to awaiting approval', async () => {
  const world = fixture();
  const { runs, ports } = world;
  const runId = await awaitingApproval(world);
  expect(ports.state.sessions).toEqual([expect.objectContaining({ branch: 'main', model: 'gpt-5', reasoningEffort: 'high' })]);
  const detail = await runs.port.detail(alice, runId);
  expect(detail).toMatchObject({
    run: { runId, connectionId: 'conn', repoId: 'repo', workItemKey: '42', state: 'awaiting_approval', workMode: 'factory_managed' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    plan: { revision: 1, summary: plan.summary, pieces: plan.pieces, decision: null },
    actions: { approve: { available: true }, requestChanges: { available: true }, reject: { available: true } },
  });
  expect(await runs.port.list(alice, 'conn', active)).toMatchObject({ items: [{ runId, state: 'awaiting_approval' }], nextCursor: null });
  expect(runs.activeSessions(alice)).toEqual([expect.objectContaining({
    taskId: runId, runId, connectionId: 'conn', repoId: 'repo', state: 'waiting_input', blocker: 'plan_approval', role: 'planner',
  })]);
  expect(runs.statistics(alice)).toMatchObject({ active: 1, completed: 0, deliveredPrs: 0 });
  // A replayed start returns the same receipt, and the request ID can't start anything else.
  expect(await runs.port.start(alice, 'conn', startRun())).toEqual({ runId, state: 'planning' });
  await expect(runs.port.start(alice, 'conn', startRun({ workItemKey: '43' }))).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
});

// The identity module reports every Copilot account's cloud agent entitlement as unverified (R76).
it('starts a run end to end for an account whose entitlement is unverified', async () => {
  const world = fixture();
  world.state.entitlement = 'unverified';
  expect((await world.runs.port.options(alice, 'conn', {})).start).toEqual({ available: true });
  const runId = await awaitingApproval(world);
  expect(world.ports.state.sessions).toEqual([expect.objectContaining({ branch: 'main', model: 'gpt-5' })]);
  expect((await world.runs.port.detail(alice, runId)).run).toMatchObject({ state: 'awaiting_approval', workMode: 'factory_managed' });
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
  const world = fixture({ mode: 'off', repositories: new Set(['7']) });
  const { runs, state } = world;
  expect(problem(() => runs.port.list(alice, 'conn', active))).toBe('CAPABILITY_UNAVAILABLE');
  state.settings = { mode: 'all', repositories: new Set(['8']) };
  expect(problem(() => runs.port.list(alice, 'conn', active))).toBe('CAPABILITY_UNAVAILABLE');
  expect(problem(() => runs.port.list(alice, 'gone', active))).toBe('CAPABILITY_UNAVAILABLE');
  state.settings = offered;
  expect(await runs.port.list(alice, 'conn', active)).toEqual({ items: [], nextCursor: null });
  const runId = await awaitingApproval(world);
  // The requester's own runs stay listed, so they can still be stopped once runs are turned off.
  state.settings = { mode: 'off', repositories: new Set() };
  expect(await runs.port.list(alice, 'conn', active)).toMatchObject({ items: [{ runId }] });
  await runs.port.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'reject' });
  expect(problem(() => runs.port.list(alice, 'conn', active))).toBe('CAPABILITY_UNAVAILABLE');
});

it('holds active runs while team runs are off for them, and resumes them once they are back on', async () => {
  const world = fixture();
  const { runs, state, ports, clock } = world;
  const factory = await runs.port.start(alice, 'conn', startRun());
  state.settings = { mode: 'off', repositories: new Set(['7']) };
  await runs.runNext();
  const held = await runs.port.detail(alice, factory.runId);
  expect(held).toMatchObject({ run: { state: 'needs_attention' }, attention: { code: 'RUNS_DISABLED', note: null } });
  expect(held.actions.stop).toEqual({ available: true });
  expect(ports.state.sessions).toEqual([]);

  state.settings = offered;
  clock.now += pollMs.parked;
  await runs.runNext();
  expect((await runs.port.detail(alice, factory.runId)).run.state).toBe('planning');
  expect(ports.state.sessions).toHaveLength(1);

  // Only factory-managed work is enabled now, so a GitHub-managed run is held too.
  await runs.port.stop(alice, factory.runId);
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 43, id: '100043', url: 'https://github.com/org/repo/issues/43' });
  const github = await runs.port.start(alice, 'conn', startRun({ startRequestId: 'start-2', workItemKey: '43', workMode: 'github_managed' }));
  state.settings = { mode: 'factory_managed', repositories: new Set(['7']) };
  await runs.runNext();
  await runs.runNext();
  expect((await runs.port.detail(alice, factory.runId)).run.state).toBe('stopping');
  expect(await runs.port.detail(alice, github.runId)).toMatchObject({ run: { state: 'needs_attention' }, attention: { code: 'RUNS_DISABLED' } });
});

it('offers no runId when the setting is off', async () => {
  const world = fixture({ mode: 'off', repositories: new Set(['7']) });
  const { runs, state } = world;
  expect(runs.issueRunId(alice, 'conn', '42')).toBeUndefined();
  state.settings = { mode: 'factory_managed', repositories: new Set(['7']) };
  expect(runs.issueRunId(alice, 'conn', '42')).toBeNull();
  expect(runs.issueRunId(alice, 'gone', '42')).toBeUndefined();
  const runId = await awaitingApproval(world);
  expect(runs.issueRunId(alice, 'conn', '42')).toBe(runId);
  expect(runs.issueRunId(alice, 'conn', '43')).toBeNull();
  state.settings = { mode: 'off', repositories: new Set(['7']) };
  expect(runs.issueRunId(alice, 'conn', '42')).toBeUndefined();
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
  expect(options.defaults).toEqual({ workMode: 'factory_managed', implementer: { model: 'gpt-5' }, reviewer: { model: 'claude-sonnet-4' } });
  expect(await runs.port.defaults(alice)).toEqual({ workMode: null, implementerModel: null, reviewerModel: null });
  const saved = { workMode: 'github_managed', implementerModel: 'claude-sonnet-4', reviewerModel: 'gpt-5' } as const;
  expect(await runs.port.saveDefaults(alice, saved)).toEqual(saved);
  expect(await runs.port.defaults(alice)).toEqual(saved);
  expect((await runs.port.options(alice, 'conn', {})).defaults).toEqual({
    workMode: 'github_managed', implementer: { model: 'claude-sonnet-4' }, reviewer: { model: 'gpt-5' },
  });
  state.catalog = { models: null, quota: null };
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
    issueUrl: 'https://github.com/org/repo/issues/42', workMode: 'factory_managed', implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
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
