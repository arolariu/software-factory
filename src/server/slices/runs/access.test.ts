import { expect, it, vi } from 'vitest';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createRunAccess, type AccessIdentity } from './access.js';
import type { RunConnection } from './capabilities.js';
import { RunStopping } from './effects-runner.js';
import { createFakePorts, seedRun } from './fake-ports.test-helper.js';
import { refreshPlanningBase } from './planning-base.js';
import { createRunStore } from './store/store.js';
import { RunAccessLost, type RefreshForRun, type RunRecord } from './types.js';

const alice = { id: 'alice' };
const connection: RunConnection = {
  id: 'conn', repoId: 'repo', generation: 2, grantId: 'repository-grant', provider: 'github', repositoryId: '7', scope: '5',
  target: { host: 'github.com', scope: 'org', project: null, name: 'repo' }, identityId: 'identity',
};
const run: RunRecord = {
  id: 'run-1', requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 2,
  copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main', requesterLogin: 'alice',
  requesterGithubId: '14', workItemKey: '42', parentIssueNumber: 42, title: 'Fix pagination on large imports',
  issueUrl: 'https://github.com/org/repo/issues/42', workMode: 'factory_managed', customInstructions: null,
  planner: { model: 'gpt-5', reasoningEffort: 'high' },
  implementer: { model: 'gpt-5', reasoningEffort: 'high' },
  reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
  merger: { model: 'gpt-5', reasoningEffort: null }, state: 'planning', resumeState: null,
  conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
  attentionCode: null, attentionNote: null, pendingFeedback: null, planCorrectionUsed: false, pull: null, nextPollAt: 0, createdAt: 0,
  updatedAt: 0, syncMode: 'owned', ownerDeviceId: null, ownerDeviceName: null, ownershipEpoch: 1, snapshotVersion: 1,
  syncedSnapshotVersion: 0, legacyFreeTextRedacted: false, remoteBlobSha: null, activityFinalizedAt: null,
};

function world() {
  const state = {
    connection: connection as RunConnection | undefined,
    grant: 'valid' as 'valid' | 'denied' | 'unverified',
    account: { id: 'copilot', identityId: 'identity' } as { id: string; identityId: string } | undefined,
  };
  const identity = {
    repositoryContext: vi.fn((connectionId: string, _requester: Requester) => connectionId === 'conn' ? state.connection : undefined),
    readGrant: vi.fn((_connectionId: string, _requester: Requester) => state.grant),
    readTokens: vi.fn(async (_grantId: string, _requester: Requester) => ({ accessToken: 'ghu_repository' })),
    readCopilotToken: vi.fn(async (_accountId: string, _requester: Requester) => 'ghu_copilot'),
    copilotLaunchAccount: vi.fn((_requester: Requester, accountId: string) => accountId === 'copilot' ? state.account : undefined),
  } satisfies AccessIdentity;
  const fetcher = vi.fn<typeof fetch>(async () => new Response('', { status: 500 }));
  return { state, identity, fetcher, access: createRunAccess({ identity, fetcher }) };
}

async function refusal(pending: Promise<unknown>): Promise<RunAccessLost> {
  const outcome: unknown = await pending.catch((error: unknown) => error);
  if (!(outcome instanceof RunAccessLost)) throw new Error('Expected the run to lose its access.');
  return outcome;
}

it.each(['local', 'cloud'])('checks the bound connection before and after a %s launch refresh', async mode => {
  const { identity, fetcher, state } = world();
  let mutate = () => {};
  const refreshForRun = vi.fn<RefreshForRun>(async () => {
    mutate();
    return { kind: 'stale', reason: 'NETWORK', source: { branch: 'main', sha: 'a'.repeat(40), verifiedAt: 1 } };
  });
  const access = createRunAccess({ identity, fetcher, refreshForRun });
  const ports = await (mode === 'local' ? access.openLocal!(run) : access.open(run));
  const signal = new AbortController().signal;
  const refresh = () => ports.planning!.refresh(signal);
  await expect(refresh()).resolves.toMatchObject({ kind: 'stale' });
  expect(refreshForRun).toHaveBeenCalledWith(alice, 'conn', 2, signal);
  state.grant = 'unverified';
  await expect(refresh()).rejects.toMatchObject({ code: 'ACCESS_LOST' });
  expect(refreshForRun).toHaveBeenCalledOnce();
  for (const change of [
    () => { state.grant = 'denied'; },
    () => { state.grant = 'unverified'; },
    () => { state.account = undefined; },
    () => { state.connection = { ...connection, identityId: 'other' }; },
    () => { state.connection = { ...connection, generation: 3 }; },
    () => { state.connection = { ...connection, repositoryId: '8' }; },
    () => { state.connection = { ...connection, grantId: 'other' }; },
  ]) {
    state.grant = 'valid';
    state.account = { id: 'copilot', identityId: 'identity' };
    state.connection = connection;
    mutate = change;
    await expect(refresh()).rejects.toBeInstanceOf(RunAccessLost);
    expect(() => ports.planning!.check()).toThrow(RunAccessLost);
  }
});

it.each(['stop', 'epoch', 'abort', 'generation'])('discards a refresh after a run %s change', async change => {
  const db = openMigratedTestDb();
  try {
    const store = createRunStore(db);
    const initial = seedRun(db, store);
    const controller = new AbortController();
    const ports = createFakePorts();
    const refresh: () => ReturnType<RefreshForRun> = async () => {
      if (change === 'stop') store.transition(initial.id, ['planning'], 'stopping');
      if (change === 'epoch') db.prepare('UPDATE runs SET ownership_epoch = 2 WHERE id = ?').run(initial.id);
      if (change === 'abort') controller.abort();
      if (change === 'generation') store.advanceGeneration(initial.id, 2);
      return { kind: 'fresh', source: { branch: 'main', sha: 'a'.repeat(40), verifiedAt: 1 } };
    };
    await expect(refreshPlanningBase({
      store, run: initial, signal: controller.signal, ports: { ...ports, planning: { check() {}, refresh } },
    })).rejects.toBeInstanceOf(RunStopping);
    expect(store.run(initial.id)?.planningBase).toBeUndefined();
    expect(ports.calls).toEqual([]);
  } finally {
    db.close();
  }
});

it('loses access with CONNECTION_REMOVED once the connection is gone', async () => {
  const { state, identity, access } = world();
  state.connection = undefined;
  expect(await refusal(access.open(run))).toMatchObject({ code: 'CONNECTION_REMOVED', generation: null });
  expect(await refusal(access.forRequester(alice, 'conn', 'copilot'))).toMatchObject({ code: 'CONNECTION_REMOVED' });
  expect(identity.repositoryContext).toHaveBeenCalledWith('conn', alice);
  expect(identity.readTokens).not.toHaveBeenCalled();
});

it('never substitutes a hosted repository token for missing Classic Git authority', async () => {
  const { state, identity, access } = world();
  state.connection = { ...connection, provider: 'local_git', grantId: null, targetBranch: 'main',
    runModes: ['factory_managed'], target: { ...connection.target, host: 'local' } };
  await expect(access.openRepository!(run)).rejects.toMatchObject({ code: 'TARGET_GONE' });
  state.account = undefined;
  await expect(access.forRequester(alice, 'conn', 'copilot')).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
  expect(identity.readTokens).not.toHaveBeenCalled();
  expect(identity.readCopilotToken).not.toHaveBeenCalled();
});

it('loses access with TARGET_GONE when the connection no longer reaches the run repository on github.com', async () => {
  const { state, identity, access } = world();
  state.connection = { ...connection, repositoryId: '8' };
  expect(await refusal(access.open(run))).toMatchObject({ code: 'TARGET_GONE' });
  for (const moved of [
    { ...connection, target: { ...connection.target, host: 'tenant.ghe.com' } },
    { ...connection, provider: 'azure_devops' as const },
  ]) {
    state.connection = moved;
    expect(await refusal(access.open(run))).toMatchObject({ code: 'TARGET_GONE' });
    expect(await refusal(access.forRequester(alice, 'conn', 'copilot'))).toMatchObject({ code: 'TARGET_GONE' });
  }
  expect(identity.readTokens).not.toHaveBeenCalled();
  expect(identity.readCopilotToken).not.toHaveBeenCalled();
});

it('loses access with ACCESS_LOST when the grant is denied or the connection went back a generation', async () => {
  const { state, identity, access } = world();
  state.grant = 'denied';
  expect(await refusal(access.open(run))).toMatchObject({ code: 'ACCESS_LOST' });
  expect(await refusal(access.forRequester(alice, 'conn', 'copilot'))).toMatchObject({ code: 'ACCESS_LOST' });
  expect(identity.readGrant).toHaveBeenCalledWith('conn', alice);
  state.grant = 'valid';
  state.connection = { ...connection, generation: 1, identityId: 'someone-else' };
  expect(await refusal(access.open(run))).toMatchObject({ code: 'ACCESS_LOST' });
  expect(identity.readTokens).not.toHaveBeenCalled();
  // An unverified grant is still the requester's: only a denial ends access.
  state.grant = 'unverified';
  state.connection = connection;
  await expect(access.open(run)).resolves.toMatchObject({ github: expect.any(Object), tasks: expect.any(Object) });
});

it('loses access with ACCOUNT_CHANGED when the connection or the Copilot account belongs to another identity', async () => {
  const { state, identity, access } = world();
  state.connection = { ...connection, identityId: 'someone-else', generation: 3 };
  expect(await refusal(access.open(run))).toMatchObject({ code: 'ACCOUNT_CHANGED' });
  state.connection = connection;
  state.account = undefined;
  expect(await refusal(access.open(run))).toMatchObject({ code: 'ACCOUNT_CHANGED' });
  expect(await refusal(access.forRequester(alice, 'conn', 'copilot'))).toMatchObject({ code: 'ACCOUNT_CHANGED' });
  state.account = { id: 'copilot', identityId: 'someone-else' };
  expect(await refusal(access.open(run))).toMatchObject({ code: 'ACCOUNT_CHANGED' });
  expect(await refusal(access.forRequester(alice, 'conn', 'copilot'))).toMatchObject({ code: 'ACCOUNT_CHANGED' });
  expect(identity.copilotLaunchAccount).toHaveBeenCalledWith(alice, 'copilot');
  expect(identity.readTokens).not.toHaveBeenCalled();
});

it('loses access with GENERATION_ADVANCED after a reconnect, and opens the run at the new generation', async () => {
  const { state, identity, access } = world();
  state.connection = { ...connection, generation: 3 };
  expect(await refusal(access.open(run))).toMatchObject({ code: 'GENERATION_ADVANCED', generation: 3 });
  expect(identity.readTokens).not.toHaveBeenCalled();
  await expect(access.open({ ...run, connectionGeneration: 3 })).resolves.toMatchObject({ github: expect.any(Object) });
  await expect(access.forRequester(alice, 'conn', 'copilot')).resolves.toMatchObject({ tasks: expect.any(Object) });
});

it.each(['AUTH_REQUIRED', 'COPILOT_REAUTH_REQUIRED', 'ACCESS_DENIED'] as const)(
  'loses access with REAUTH_REQUIRED when a token read fails with %s',
  async (code) => {
    const { identity, access } = world();
    identity.readTokens.mockRejectedValueOnce(new ApiFailure(code));
    expect(await refusal(access.open(run))).toMatchObject({ code: 'REAUTH_REQUIRED' });
    identity.readCopilotToken.mockRejectedValueOnce(new ApiFailure(code));
    expect(await refusal(access.open(run))).toMatchObject({ code: 'REAUTH_REQUIRED' });
    identity.readCopilotToken.mockRejectedValueOnce(new ApiFailure(code));
    expect(await refusal(access.forRequester(alice, 'conn', 'copilot'))).toMatchObject({ code: 'REAUTH_REQUIRED' });
    expect(identity.readTokens).toHaveBeenCalledWith('repository-grant', alice);
    expect(identity.readCopilotToken).toHaveBeenCalledWith('copilot', alice);
  },
);

it('leaves other token failures to the engine', async () => {
  const { identity, access } = world();
  const unverified = new ApiFailure('ACCESS_UNVERIFIED');
  identity.readTokens.mockRejectedValueOnce(unverified);
  await expect(access.open(run)).rejects.toBe(unverified);
  const outage = new ApiFailure('PROVIDER_ERROR');
  identity.readCopilotToken.mockRejectedValueOnce(outage);
  await expect(access.forRequester(alice, 'conn', 'copilot')).rejects.toBe(outage);
});

it('binds GitHub writes to the repository grant and agent tasks to the Copilot grant', async () => {
  const { identity, fetcher, access } = world();
  fetcher.mockImplementation(async (url, init) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/repos/org/repo/issues' && init?.method === 'POST') {
      return Response.json({ number: 57, id: 100057, html_url: 'https://github.com/org/repo/issues/57' }, { status: 201 });
    }
    if (pathname === '/agents/repos/org/repo/tasks/task-1') {
      return Response.json({
        id: 'task-1', state: 'in_progress', created_at: '2026-11-28T10:00:00Z', creator: { id: 14 },
        artifacts: [{ type: 'pull', data: { id: 7061, global_id: 'PR_kwDOpiece61' } }],
      });
    }
    if (pathname === '/graphql') return Response.json({ data: { node: { number: 61, repository: { databaseId: 7 } } } });
    return new Response('', { status: 404 });
  });
  const sent = () => fetcher.mock.calls.map(([url, init]) => [
    init?.method, String(url).replace(/\?.*$/, ''), new Headers(init?.headers).get('authorization'),
  ]);

  const ports = await access.open(run);
  expect(await ports.github.createIssue({ title: 'Page cursor encoding', body: 'Scope' })).toEqual({
    number: 57, id: '100057', url: 'https://github.com/org/repo/issues/57',
  });
  expect(await ports.tasks.task('task-1')).toMatchObject({ id: 'task-1', creatorId: '14', pullNumbers: [61] });
  expect(sent()).toEqual([
    ['POST', 'https://api.github.com/repos/org/repo/issues', 'Bearer ghu_repository'],
    ['GET', 'https://api.github.com/agents/repos/org/repo/tasks/task-1', 'Bearer ghu_copilot'],
    ['POST', 'https://api.github.com/graphql', 'Bearer ghu_repository'],
  ]);
  expect(identity.readTokens).toHaveBeenCalledExactlyOnceWith('repository-grant', alice);
  expect(identity.readCopilotToken).toHaveBeenCalledExactlyOnceWith('copilot', alice);
});

it('opens local access with PullRequestHostPort, fresh gitAuth/copilotToken, remoteUrl, and author without agent tasks', async () => {
  const { state, identity, fetcher, access } = world();
  fetcher.mockResolvedValueOnce(Response.json({
    number: 42, id: 100042, html_url: 'https://github.com/org/repo/issues/42', state: 'open', title: 'Issue', body: '', assignees: [],
  }));
  identity.readTokens
    .mockResolvedValueOnce({ accessToken: 'ghu_repo_1' })
    .mockResolvedValueOnce({ accessToken: 'ghu_repo_2' });
  identity.readCopilotToken
    .mockResolvedValueOnce('ghu_copilot_1')
    .mockResolvedValueOnce('ghu_copilot_2');

  const local = await access.openLocal!(run);
  expect(local.remoteUrl).toBe('https://github.com/org/repo.git');
  expect(local.author).toEqual({ name: 'alice', email: '14+alice@users.noreply.github.com' });
  expect(await local.host.issue(42)).toMatchObject({ number: 42, title: 'Issue' });
  expect(await local.gitAuth()).toEqual({ username: 'x-access-token', token: 'ghu_repo_2' });
  expect(await local.copilotToken()).toBe('ghu_copilot_2');
  expect('tasks' in local).toBe(false);
  expect('sessions' in local).toBe(false);

  // Access guards apply both on openLocal and when reading fresh tokens.
  state.account = { id: 'copilot', identityId: 'someone-else' };
  expect(await refusal(local.copilotToken())).toMatchObject({ code: 'ACCOUNT_CHANGED' });
  expect(await refusal(access.openLocal!(run))).toMatchObject({ code: 'ACCOUNT_CHANGED' });
  state.account = { id: 'copilot', identityId: 'identity' };
  state.connection = { ...connection, generation: 3 };
  expect(await refusal(access.openLocal!(run))).toMatchObject({ code: 'GENERATION_ADVANCED', generation: 3 });
  state.connection = { ...connection, grantId: null, provider: 'local_git', targetBranch: 'main', runModes: ['factory_managed'] };
  expect(await refusal(local.gitAuth())).toMatchObject({ code: 'ACCOUNT_CHANGED' });
  state.connection = connection;
  identity.readTokens.mockRejectedValueOnce(new ApiFailure('AUTH_REQUIRED'));
  expect(await refusal(local.gitAuth())).toMatchObject({ code: 'REAUTH_REQUIRED' });
});

it('opens repository-only access without Copilot grants and enforces connection and generation checks', async () => {
  const { state, identity, fetcher, access } = world();
  fetcher.mockResolvedValueOnce(Response.json({ number: 57, id: 100057, html_url: 'https://github.com/org/repo/issues/57' }, { status: 201 }));
  // Copilot account absence or failure never blocks openRepository.
  state.account = undefined;
  identity.readCopilotToken.mockRejectedValue(new ApiFailure('COPILOT_REAUTH_REQUIRED'));

  const github = await access.openRepository!(run);
  expect(await github.createIssue({ title: 'Repo only', body: 'Body' })).toEqual({
    number: 57, id: '100057', url: 'https://github.com/org/repo/issues/57',
  });
  expect(identity.readCopilotToken).not.toHaveBeenCalled();

  // Connection generation and identity checks match open().
  state.connection = { ...connection, generation: 1 };
  expect(await refusal(access.openRepository!(run))).toMatchObject({ code: 'ACCESS_LOST' });
  state.connection = { ...connection, identityId: 'someone-else' };
  expect(await refusal(access.openRepository!(run))).toMatchObject({ code: 'ACCOUNT_CHANGED' });
  state.connection = { ...connection, generation: 3 };
  expect(await refusal(access.openRepository!(run))).toMatchObject({ code: 'GENERATION_ADVANCED', generation: 3 });

  state.connection = connection;
  identity.readTokens.mockRejectedValueOnce(new ApiFailure('AUTH_REQUIRED'));
  expect(await refusal(access.openRepository!(run))).toMatchObject({ code: 'REAUTH_REQUIRED' });
});
