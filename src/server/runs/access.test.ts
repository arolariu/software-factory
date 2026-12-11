import { expect, it, vi } from 'vitest';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import { createRunAccess, type AccessIdentity } from './access.js';
import type { RunConnection } from './capabilities.js';
import type { createSessionPort } from './copilot/sessions.js';
import { RunAccessLost, type RunRecord, type SessionPort } from './types.js';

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
  syncedSnapshotVersion: 0, legacyFreeTextRedacted: false, remoteBlobSha: null,
};
const turn = { sessionId: 'session-1', turnId: 'turn-1' };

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
  const sessions: SessionPort = {
    start: vi.fn(async () => ({ sessionUrl: null })), send: vi.fn(async () => {}), readTurn: vi.fn(async () => ({ status: 'missing' as const })),
  };
  const sessionPort = vi.fn<typeof createSessionPort>(() => sessions);
  return { state, identity, fetcher, sessions, sessionPort, access: createRunAccess({ identity, fetcher, sessionPort }) };
}

async function refusal(pending: Promise<unknown>): Promise<RunAccessLost> {
  const outcome: unknown = await pending.catch((error: unknown) => error);
  if (!(outcome instanceof RunAccessLost)) throw new Error('Expected the run to lose its access.');
  return outcome;
}

it('loses access with CONNECTION_REMOVED once the connection is gone', async () => {
  const { state, identity, access } = world();
  state.connection = undefined;
  expect(await refusal(access.open(run))).toMatchObject({ code: 'CONNECTION_REMOVED', generation: null });
  expect(await refusal(access.forRequester(alice, 'conn', 'copilot'))).toMatchObject({ code: 'CONNECTION_REMOVED' });
  expect(identity.repositoryContext).toHaveBeenCalledWith('conn', alice);
  expect(identity.readTokens).not.toHaveBeenCalled();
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
  await expect(access.open(run)).resolves.toMatchObject({ sessions: expect.any(Object) });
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

it('binds GitHub writes to the repository grant and sessions to the Copilot grant', async () => {
  const { identity, fetcher, sessions, sessionPort, access } = world();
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
    if (pathname === '/user') return Response.json({ login: 'alice', id: 14 });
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
  expect(ports.sessions).toBe(sessions);
  expect(sessionPort).toHaveBeenCalledExactlyOnceWith({
    token: 'ghu_copilot', repository: { owner: 'org', name: 'repo' }, expectedLogin: 'alice',
  });
  expect(identity.readTokens).toHaveBeenCalledExactlyOnceWith('repository-grant', alice);
  expect(identity.readCopilotToken).toHaveBeenCalledExactlyOnceWith('copilot', alice);

  // Before a run exists, a session is bound to the GitHub user behind the repository grant, read only when it is used.
  fetcher.mockClear();
  sessionPort.mockClear();
  const before = await access.forRequester(alice, 'conn', 'copilot');
  expect(sessionPort).not.toHaveBeenCalled();
  const start = { ...turn, branch: 'main', model: 'gpt-5', reasoningEffort: null, prompt: 'Plan the issue.' };
  const signal = new AbortController().signal;
  expect(await before.sessions.start(start, signal)).toEqual({ sessionUrl: null });
  await before.sessions.send({ ...turn, prompt: 'Revise the plan.' }, signal);
  expect(await before.sessions.readTurn(turn, signal)).toEqual({ status: 'missing' });
  expect(sessions.start).toHaveBeenLastCalledWith(start, signal);
  expect(sessions.send).toHaveBeenLastCalledWith({ ...turn, prompt: 'Revise the plan.' }, signal);
  expect(sessions.readTurn).toHaveBeenLastCalledWith(turn, signal);
  expect(sessionPort.mock.calls.map(([input]) => input)).toEqual(Array.from({ length: 3 }, () => ({
    token: 'ghu_copilot', repository: { owner: 'org', name: 'repo' }, expectedLogin: 'alice',
  })));
  expect(sent()).toEqual(Array.from({ length: 3 }, () => ['GET', 'https://api.github.com/user', 'Bearer ghu_repository']));

  // readUsage returns null when the underlying session port does not implement it, and delegates when it does.
  expect(await before.sessions.readUsage?.('session-1', signal)).toBeNull();
  const readUsage = vi.fn(async () => ({ aiCredits: 2, premiumRequests: 1 }));
  sessions.readUsage = readUsage;
  expect(await before.sessions.readUsage?.('session-1', signal)).toEqual({ aiCredits: 2, premiumRequests: 1 });
  expect(readUsage).toHaveBeenCalledWith('session-1', signal);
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
