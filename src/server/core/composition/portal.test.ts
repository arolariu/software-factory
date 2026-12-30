import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logs } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { expect, it, vi } from 'vitest';
import { buildArtifactManifest, RUN_METADATA_SCHEMA_PATH } from '../../../shared/slices/artifacts/manifest.js';
import { getBranchMetadataSchemaArtifacts } from '../../../shared/slices/artifacts/branch-metadata.js';
import type { DraftedIssueFieldDto, IssueCreatedDto, IssuesSnapshotDto } from '../../../shared/slices/issues/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import { buildApp } from '../app.js';
import { openMigratedFileTestDb } from '../persistence/test-db.test-helper.js';
import {
  createArtifactBranchStore,
  createArtifactEffectStore,
  createArtifactVisualUploader,
} from '../../slices/artifacts/module.js';
import { createMetadataStore } from '../../slices/artifacts/metadata-store.js';
import { draftWorkItemWithClient } from '../../slices/issues/drafting/drafter.js';
import type {
  FieldDraftContext,
  OfflineDraftClient,
  OfflineDraftSession,
} from '../../slices/issues/types.js';
import { createConfiguredPortal } from './portal.js';
import { openIdentityPortal } from './portal.test-helper.js';
import { openManagementRuntime } from './management-runtime.js';
import { openCredentialVault } from '../../slices/identity/credentials.js';
import { createRegistry } from '../../slices/identity/github-hosts.js';
import { localEmbedding } from '../../slices/repository-information/module.js';
import { createAuthorizationService, createFactoryInstanceStore, createSetupStore } from '../../slices/settings/module.js';
import type { TeamRunSettings } from '../../slices/settings/types.js';
import { createRunEffects } from '../../slices/runs/store/run-effects.js';
import { createRunStore } from '../../slices/runs/store/store.js';
import type { Plan, WorkMode } from '../../slices/runs/types.js';
import type { CatalogInspection } from '../../slices/identity/module.js';
import type { WorkItemDrafter, WorkItemFieldDrafter } from '../../slices/issues/module.js';
import { planOf } from '../../slices/runs/fake-ports.test-helper.js';

const documentation = vi.hoisted(() => ({ index: vi.fn(), invalidate: vi.fn() }));
const ranking = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../slices/repository-information/ranking.js', async original => {
  const actual = await original<typeof import('../../slices/repository-information/ranking.js')>();
  return { ...actual, rank(...args: Parameters<typeof actual.rank>) {
    ranking.calls++;
    return actual.rank(...args);
  } };
});
vi.mock('../../slices/repositories/documentation/github-documentation.js', () => ({ createGitHubDocumentation: () => documentation }));

const startupRankCalls = ranking.calls;
const origin = 'https://factory.example';

it('signs in, connects and syncs through the app', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-live-composition-'));
  const data = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Portal</main>');
  const configFile = join(root, 'config.json');
  const keyFile = join(root, 'key');
  writeFileSync(keyFile, randomBytes(32));
  const app = (id: string) => ({ id, clientId: id, secret: 'local-fixture' });
  writeFileSync(configFile, JSON.stringify({
    publicOrigin: origin, github: [{
      hostname: 'github.com', label: 'GitHub', registrations: { portal: app('portal'), repository: app('repository') },
    }],
  }));
  const tokens = () => Response.json({ access_token: 'ghu_fixture', token_type: 'bearer' });
  const user = () => Response.json({ id: 42, login: 'me' });
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(tokens()).mockResolvedValueOnce(user())
    .mockResolvedValueOnce(tokens()).mockResolvedValueOnce(user())
    .mockResolvedValueOnce(Response.json({ id: 91, name: 'repo', owner: { id: 13, login: 'org' } }))
    .mockResolvedValueOnce(Response.json({ installations: [{
      id: 21, account: { id: 13 }, permissions: { issues: 'read', pull_requests: 'read' },
    }] }))
    .mockResolvedValueOnce(Response.json({ repositories: [{ id: 91 }] }))
    .mockResolvedValueOnce(Response.json({ id: 91, name: 'repo', owner: { id: 13, login: 'org' }, permissions: { push: false } }))
    .mockResolvedValueOnce(new Response('', { status: 404 }));
  const auth = openIdentityPortal(data, root, { configFile, keyFile }, transport);
  const server = await buildApp({
    db: data, staticRoot: root, build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null }, portal: auth.portal,
  });
  try {
    const csrf = await server.inject('/api/auth/csrf');
    const signedCookie = (value: unknown) => String(value).split(';')[0] ?? '';
    const start = (cookie: string, csrfToken: string, payload: object) => server.inject({
      method: 'POST', url: '/api/auth/github/start', headers: { cookie, origin, 'x-csrf-token': csrfToken }, payload,
    });
    const callback = async (authorizationUrl: string, cookie: string) => {
      const state = new URL(authorizationUrl).searchParams.get('state');
      return server.inject({ url: `/auth/github/callback?state=${state}&code=verify`, headers: { cookie } });
    };
    const anon = signedCookie(csrf.headers['set-cookie']);
    const login = await start(anon, csrf.json().csrfToken, { intent: 'sign_in', hostId: 'github.com' });
    const signed = await callback(login.json().authorizationUrl, anon);
    expect(signed.statusCode).toBe(303);
    const cookie = signedCookie(signed.headers['set-cookie']);
    expect(cookie).not.toBe(anon);
    expect(cookie).not.toContain('ghu_');
    expect((await server.inject({ url: '/api/me', headers: { cookie } })).json().user.displayName).toBe('me');
    const signedCsrf = (await server.inject({ url: '/api/auth/csrf', headers: { cookie } })).json().csrfToken;
    const connect = await start(cookie, signedCsrf, { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' });
    const connected = await callback(connect.json().authorizationUrl, cookie);
    expect(connected.headers.location).toBe('/settings/repository');
    expect(connected.headers['set-cookie']).toBeUndefined();
    const repo = (await server.inject({ url: '/api/connections', headers: { cookie } })).json().items[0];
    expect(repo.repositoryUrl).toBe('https://github.com/org/repo');
    const headers = { cookie, origin, 'x-csrf-token': signedCsrf };
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(9));
    const gated = async (repoId: string, action: string) => (await server.inject({
      method: 'POST', url: `/api/connections/${repoId}/${action}`, headers, payload: { confirmed: true },
    })).json().code;
    expect(await gated('unknown', 'issues/42/close')).toBe('NOT_FOUND');
    expect(await gated(repo.id, 'issues/42/close')).toBe('INVALID_REQUEST');
    const issues = await server.inject({ url: `/api/connections/${repo.id}/issues?state=open`, headers });
    expect(issues.json().freshness).toBe('not_synced');
    const accepted = await server.inject({ method: 'POST', url: `/api/connections/${repo.id}/sync`, headers });
    expect(accepted.statusCode).toBe(202);
    expect(transport).toHaveBeenCalledTimes(9);
    const receipt = accepted.headers.location;
    if (typeof receipt !== 'string') throw new Error('Missing receipt');
    transport.mockResolvedValueOnce(Response.json({ id: 91, name: 'repo', owner: { id: 13, login: 'org' } }))
      .mockResolvedValueOnce(Response.json({ installations: [{
        id: 21, account: { id: 13 }, permissions: { issues: 'read', pull_requests: 'read' },
      }] }))
      .mockResolvedValueOnce(Response.json({ repositories: [{ id: 91 }] }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json({ id: 91, name: 'repo', owner: { id: 13, login: 'org' }, permissions: { push: false } }))
      .mockResolvedValueOnce(new Response('', { status: 404 }));
    auth.start();
    await vi.waitFor(async () => {
      expect((await server.inject({ url: receipt, headers })).json().state).toBe('completed');
    }, { timeout: 3000 });
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(16), { timeout: 3000 });
    const cached = await server.inject({ url: `/api/connections/${repo.id}/issues?state=open`, headers });
    expect(cached.json()).toMatchObject({ freshness: 'current', items: [] });

    transport.mockResolvedValueOnce(Response.json({
      number: 42, state: 'open', title: 'Document startup', user: null, body: '', assignees: [],
      created_at: '2026-11-26T22:00:00.000Z', updated_at: '2026-11-26T22:00:00.000Z',
    })).mockResolvedValueOnce(Response.json([]));
    const issueResponse = await server.inject({ url: `/api/connections/${repo.id}/issues/42`, headers });
    expect(issueResponse.json()).toMatchObject({ issue: { launch: { available: false } } });

    transport.mockResolvedValueOnce(new Response('', { status: 502 }));
    const outage = await server.inject({ method: 'POST', url: `/api/connections/${repo.id}/sync`, headers });
    const outageReceipt = outage.headers.location;
    if (typeof outageReceipt !== 'string') throw new Error('Missing outage receipt');
    await vi.waitFor(async () => {
      expect((await server.inject({ url: outageReceipt, headers })).json()).toMatchObject({
        state: 'failed', problemCode: 'PROVIDER_ERROR',
      });
    }, { timeout: 3000 });
    expect((await server.inject({ url: `/api/connections/${repo.id}/issues?state=open`, headers })).statusCode).toBe(200);

    transport.mockResolvedValueOnce(new Response('', { status: 404 }));
    expect((await server.inject({ method: 'POST', url: `/api/connections/${repo.id}/sync`, headers })).statusCode).toBe(202);
    await vi.waitFor(async () => {
      expect((await server.inject({ url: `/api/connections/${repo.id}/issues?state=open`, headers })).json().code).toBe('ACCESS_DENIED');
    }, { timeout: 3000 });
  } finally {
    await server.close();
    await auth.close();
    data.close();
    rmSync(root, { recursive: true });
  }
});

const teamRunPlan: Plan = planOf({
  summary: 'Document startup.',
  pieces: [{ id: 'p1', title: 'Startup docs', scope: 'README', acceptanceChecks: ['Docs build'], dependsOn: [] }],
});

// A portal serving team runs for "me", who signed in, connected me/disposable (GitHub ID 91) and linked Copilot. Issue #17 is
// open and #19 closed, and the reads that verify access to me/disposable answer; every other GitHub read answers 404.
async function teamRunPortal(settings: () => TeamRunSettings, draft?: WorkItemDrafter, inspectCopilot?: CatalogInspection,
  fieldDraft?: WorkItemFieldDrafter, withCache = false) {
  const root = mkdtempSync(join(tmpdir(), 'factory-team-runs-'));
  const data = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Portal</main>');
  const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'staging-app', copilotEnabled: true }]);
  const verification = new Map<string, unknown>([
    ['/repos/me/disposable', { id: 91, name: 'disposable', owner: { id: 42, login: 'me' } }],
    ['/user/installations', {
      installations: [{ id: 13, account: { id: 42 }, permissions: { issues: 'read', pull_requests: 'read' } }],
    }],
    ['/user/installations/13/repositories', { repositories: [{ id: 91 }] }],
  ]);
  const transport = vi.fn<typeof fetch>(async (url) => {
    const path = new URL(String(url)).pathname;
    if (verification.has(path)) return Response.json(verification.get(path));
    const [, number, comments] = /^\/repositories\/91\/issues\/(17|19)(\/comments)?$/.exec(path) ?? [];
    if (number === undefined) return new Response('', { status: 404 });
    if (comments) return Response.json([]);
    return Response.json({
      number: Number(number), state: number === '17' ? 'open' : 'closed', title: 'Update docs', user: null, body: '', assignees: [],
      created_at: '2026-11-26T22:00:00.000Z', updated_at: '2026-11-26T22:00:00.000Z',
    });
  });
  const auth = createConfiguredPortal(data, { origin, registry, ...(withCache && { repositoriesRoot: join(root, 'repositories') }) },
    openCredentialVault(join(root, 'credentials.sqlite'), randomBytes(32)),
    randomBytes(32), transport, inspectCopilot, { settings, workspacesRoot: join(root, 'workspaces') }, undefined, draft, fieldDraft);
  const server = await buildApp({ db: data, staticRoot: root, build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null }, portal: auth.portal });
  const { identity } = auth;
  const pre = identity.csrf(undefined).sessionId!;
  const person = (purpose: string) => ({
    subject: '42', label: 'me', avatarUrl: null, tokens: { accessToken: `ghu_${purpose}`, refreshToken: null, expiresAt: null },
  });
  const signIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
  const signed = identity.persistAuthorization(pre, signIn.pending, signIn.registration, person('portal')).sessionId!;
  const principal = identity.resolveRequester(signed)!;
  const repositoryUrl = 'https://github.com/me/disposable';
  const connect = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl }, signed, principal);
  identity.persistAuthorization(signed, connect.pending, connect.registration, {
    ...person('repository'), repo: { id: '91', scope: '42', name: 'disposable', host: 'github.com', url: repositoryUrl },
  });
  const link = identity.selectAuthorization('github', { intent: 'link_copilot', hostId: 'github.com' }, signed, principal);
  identity.persistAuthorization(signed, link.pending, link.registration, person('copilot'));
  const account = identity.copilotAccounts(principal).items[0]!;
  const connection = identity.repositoryContext(identity.connections(principal).items[0]!.id, principal)!;
  const store = createRunStore(data);
  return {
    data, transport, auth, server, connection, store, principal,
    headers: { origin, cookie: `factory_session=${signed}`, 'x-csrf-token': identity.csrf(signed).csrfToken },
    // A run the requester started on the issue, bound to their connection and Copilot account.
    seed: (issue: number, workMode: WorkMode = 'factory_managed') => store.createRun({
      requesterId: principal.id, connectionId: connection.id, repoId: connection.repoId, identityId: connection.identityId,
      connectionGeneration: connection.generation, copilotAccountId: account.id, repoOwner: 'me', repoName: 'disposable',
      providerRepoId: '91', defaultBranch: 'main', requesterLogin: 'me', requesterGithubId: '42', workItemKey: String(issue),
      parentIssueNumber: issue, title: 'Update docs', issueUrl: `${repositoryUrl}/issues/${issue}`, workMode,
      planner: { model: 'm1', reasoningEffort: null }, implementer: { model: 'm1', reasoningEffort: null },
      reviewer: { model: 'm2', reasoningEffort: null, sameFamily: false },
      merger: { model: 'm1', reasoningEffort: null },
    }),
    async close() {
      await server.close();
      await auth.close();
      data.close();
      rmSync(root, { recursive: true });
    },
  };
}

it('starts GitHub preparation independently and retires the local status on disconnect', async () => {
  const world = await teamRunPortal(() => ({ mode: 'off' }), undefined, undefined, undefined, true);
  const { server, auth, connection, principal, headers, transport } = world;
  const url = `/api/connections/${connection.id}/github-cache`;
  const pending = Promise.withResolvers<void>();
  transport.mockImplementation(async () => { await pending.promise; return new Response('', { status: 503 }); });
  try {
    auth.initializeArtifactBranch(principal, connection.id);
    expect((await server.inject({ headers, url })).json().state).toBe('preparing');
    pending.resolve();
    await vi.waitFor(async () => expect((await server.inject({ headers, url })).json().state).toBe('failed'));
    const retry = await server.inject({ method: 'POST', headers, url, payload: { generation: connection.generation } });
    expect(retry.json().state).toBe('preparing');
    auth.disconnectRepository(connection.id, principal);
    expect((await server.inject({ headers, url })).statusCode).not.toBe(200);
  } finally { pending.resolve(); await world.close(); }
});

it.each(['OAuth', 'device'])('retires evidence only after a matching %s reconnect denial commits', async flow => {
  const root = mkdtempSync(join(tmpdir(), 'factory-reconnect-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  const vault = openCredentialVault(join(root, 'credentials.sqlite'), randomBytes(32));
  const app = (id: string) => ({ id, clientId: id, secret: 'fixture' });
  const host = { hostname: 'github.com', label: 'GitHub' } as const;
  const registry = createRegistry([flow === 'OAuth'
    ? { ...host, registrations: { portal: app('portal'), repository: app('repo') } }
    : { ...host, deviceClientId: 'device' }]);
  const fetcher = vi.fn<typeof fetch>();
  const auth = createConfiguredPortal(db, { origin, registry }, vault, randomBytes(32), fetcher);
  const { identity, transport } = auth;
  try {
    const setup = createSetupStore(db);
    const pre = identity.csrf(undefined).sessionId!;
    const tokens = { accessToken: 'ghu_fixture', refreshToken: null, expiresAt: null };
    const proof = { subject: '42', label: 'me', avatarUrl: null, tokens };
    const login = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
    setup.grantNativeClaim(pre);
    setup.claimOwner(pre, { provider: 'github', host: 'github.com', subject: '42', registrationId: login.registration.binding });
    const session = identity.persistAuthorization(pre, login.pending, login.registration, proof).sessionId!;
    const owner = identity.resolveRequester(session)!;
    const repositoryUrl = 'https://github.com/me/repo';
    const connect = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl }, session, owner);
    const id = identity.persistAuthorization(session, connect.pending, connect.registration, {
      ...proof, repo: { id: '91', scope: '42', name: 'repo', host: 'github.com', url: repositoryUrl },
    }).connectionId!;
    const information = auth.portal.slices.repositoryInformation!;
    const clear = information.clearRetry;
    const invalidations: unknown[] = [];
    vi.spyOn(information, 'clearRetry').mockImplementation(connection => {
      invalidations.push([connection, db.inTransaction, identity.readGrant(id, owner)]);
      clear(connection);
    });
    const intent = { intent: 'reconnect', connectionId: id } as const;
    const service = createAuthorizationService({ db, vault, setup, registry, identity, transport, device: {
      start: async () => ({ deviceCode: 'device', userCode: 'ABCD-1234', expiresAt: Date.now() + 60_000, intervalMs: 0 }),
      poll: async () => ({ kind: 'authorized', tokens }),
    } });
    if (flow === 'device') {
      const { flowId } = await service.start(session, intent);
      fetcher.mockResolvedValueOnce(Response.json({ id: 42, login: 'me' })).mockImplementationOnce(async () => {
        service.cancel(session, flowId);
        return new Response('', { status: 404 });
      });
      await service.pollNext();
      expect(service.status(session, flowId).state).toBe('cancelled');
      expect(identity.readGrant(id, owner)).toBe('valid');
      expect(invalidations).toEqual([]);
    }
    for (const subject of [41, 42]) {
      if (flow === 'OAuth') fetcher.mockResolvedValueOnce(Response.json({ access_token: tokens.accessToken, token_type: 'bearer' }));
      fetcher.mockResolvedValueOnce(Response.json({ id: subject, login: 'me' })).mockResolvedValueOnce(new Response('', { status: 404 }));
      if (flow === 'OAuth') {
        const { authorizationUrl } = identity.beginAuthorization('github', intent, session, owner);
        const state = new URL(authorizationUrl).searchParams.get('state')!;
        await expect(identity.completeAuthorization('github', session, { state, code: 'fixture' })).rejects.toThrow('ACCESS_DENIED');
      } else {
        const { flowId } = await service.start(session, intent);
        await service.pollNext();
        expect(service.status(session, flowId).state).toBe('failed');
      }
      expect(identity.readGrant(id, owner)).toBe(subject === 42 ? 'denied' : 'valid');
      expect(invalidations).toEqual(subject === 42 ? [[id, false, 'denied']] : []);
    }
  } finally {
    await auth.close();
    vault.close();
    db.close();
    rmSync(root, { recursive: true });
  }
});

it('retires the exact generation on a definitive cache authorization denial', async () => {
  const world = await teamRunPortal(() => ({ mode: 'off' }), undefined, undefined, undefined, true);
  const { server, connection, headers, transport, data } = world;
  const url = `/api/connections/${connection.id}/github-cache`;
  transport.mockImplementation(async () => new Response(null, { status: 404 }));
  try {
    const refresh = (generation: number) => server.inject({ method: 'POST', headers, url, payload: { generation } });
    expect((await refresh(connection.generation + 1)).json().code).toBe('ACTION_UNAVAILABLE');
    expect((await refresh(connection.generation)).statusCode).toBe(202);
    await vi.waitFor(async () => expect((await server.inject({ headers, url })).json().state).not.toBe('preparing'));
    expect(data.prepare('SELECT denied_at FROM connection_access WHERE connection_id=?').get(connection.id))
      .toMatchObject({ denied_at: expect.any(Number) });
    expect((await server.inject({ headers, url })).json().code).toBe('ACCESS_DENIED');
  } finally { await world.close(); }
});

it('withholds a standalone PR review when repository access expires during the file read', async () => {
  const world = await teamRunPortal(() => ({ mode: 'off' }));
  const { server, connection, headers, transport, data } = world;
  try {
    const read = async (id: string) => (await server.inject({ headers, url: `/api/connections/${id}/pull-requests/8` })).json();
    const ref = { sha: 'a'.repeat(40), repo: { id: 91 } };
    let expire = false;
    transport.mockImplementation(async url => {
      const path = new URL(String(url)).pathname;
      if (path === '/repos/me/disposable') return Response.json({ id: 91, default_branch: 'main' });
      if (path.endsWith('/pulls/8')) return Response.json({
        number: 8, title: 'Topic', body: null, state: 'open', merged: false, draft: false,
        head: { ...ref, ref: 'topic' }, base: { ...ref, ref: 'main', sha: 'b'.repeat(40) },
        updated_at: '2026-12-25T00:00:00Z', changed_files: 1,
      });
      if (path.endsWith('/pulls/8/files')) {
        if (expire) data.prepare('UPDATE connection_access SET access_verified_at=0 WHERE connection_id=?').run(connection.id);
        return Response.json([{ filename: 'a', patch: '+line', additions: 1, deletions: 0 }]);
      }
      return new Response(null, { status: 404 });
    });
    expect(await read('missing')).toMatchObject({ code: 'NOT_FOUND' });
    expect(await read(connection.id)).toMatchObject({ key: '8', complete: true, body: '', diff: 'a\n+line\n' });
    expire = true;
    expect(await read(connection.id)).toMatchObject({ code: 'ACCESS_UNVERIFIED' });
    transport.mockClear();
    expect(await read(connection.id)).toMatchObject({ code: 'ACCESS_UNVERIFIED' });
    expect(transport).not.toHaveBeenCalled();
  } finally { await world.close(); }
});

it('sends selected ADR context to the offline turn and falls back when documentation is missing or unavailable', async () => {
  expect(startupRankCalls).toBe(0);
  const before = ranking.calls;
  using open = vi.spyOn(localEmbedding, 'open').mockRejectedValue(new Error('MODEL_UNAVAILABLE'));
  const sendAndWait = vi.fn<OfflineDraftSession['sendAndWait']>(async () => ({
    data: { content: '{"title":"Add webhook","body":"Details","labels":[]}' },
  }));
  const client: OfflineDraftClient = {
    start: async () => undefined,
    forceStop: async () => undefined,
    getAuthStatus: async () => ({ isAuthenticated: true, authType: 'token' }),
    listModels: async () => [],
    createSession: async () => ({ sendAndWait, disconnect: async () => undefined }),
  };
  const draft = vi.fn<WorkItemDrafter>(async (_token, context, signal) =>
    draftWorkItemWithClient(client, context, signal));
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const world = await teamRunPortal(() => ({ mode: 'off' }), draft);
  const information = world.auth.portal.slices.repositoryInformation!;
  using candidates = vi.spyOn(information, 'candidates');
  using search = vi.spyOn(information, 'search');
  using resolve = vi.spyOn(information, 'resolve');
  try {
    const text = '# Webhook\n\nUse the outbox for webhook delivery.';
    const bytes = Buffer.from(text);
    const blobSha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const rootSha = '1'.repeat(40);
    const docsSha = '2'.repeat(40);
    const adrSha = '3'.repeat(40);
    let missing = false;
    const fetcher: typeof fetch = async (url) => {
      const path = new URL(String(url)).pathname.replace('/repositories/91', '');
      const tree = (sha: string, entries: unknown[]) => ({ sha, tree: entries, truncated: false });
      const dir = (path: string, sha: string) => ({ path, sha, mode: '040000', type: 'tree' });
      const responses: Record<string, unknown> = {
        '': { id: 91, default_branch: 'main' },
        '/commits/main': { sha: (missing ? '5' : '4').repeat(40), commit: { tree: { sha: rootSha } } },
        [`/git/trees/${rootSha}`]: tree(rootSha, missing ? [] : [dir('docs', docsSha)]),
        [`/git/trees/${docsSha}`]: tree(docsSha, [dir('adr', adrSha)]),
        [`/git/trees/${adrSha}`]: tree(adrSha, [
          { path: 'webhook.md', sha: blobSha, size: bytes.length, mode: '100644', type: 'blob' },
        ]),
        [`/git/blobs/${blobSha}`]: { sha: blobSha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') },
      };
      return responses[path] ? Response.json(responses[path]) : new Response(null, { status: 404 });
    };
    const { createGitHubDocumentation } = await vi.importActual<typeof import('../../slices/repositories/documentation/github-documentation.js')>(
      '../../slices/repositories/documentation/github-documentation.js');
    const source = createGitHubDocumentation({ fetcher });
    documentation.index.mockImplementation((repository: Parameters<typeof source.index>[0], token: string, signal?: AbortSignal) =>
      source.index(repository, token, signal));
    const send = () => world.server.inject({
      method: 'POST', url: `/api/connections/${world.connection.id}/issues/draft`, headers: world.headers,
      payload: { prompt: 'Add a webhook' },
    });
    const docLogExporter = new InMemoryLogRecordExporter();
    logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: docLogExporter })] }));
    try {
      const firstResponse = await send();
      expect(firstResponse.statusCode, JSON.stringify(firstResponse.json())).toBe(200);
      expect(draft.mock.calls[0]![1].repositoryDocuments?.map(({ path }) => path)).toEqual(['docs/adr/webhook.md']);
      const groundedPrompt = sendAndWait.mock.calls[0]![0].prompt;
      expect(groundedPrompt).toContain('<untrusted-data source="repository-documents">');
      expect(groundedPrompt).toContain('Use the outbox for webhook delivery.');
      expect(documentation.index).toHaveBeenCalledWith(
        { connectionId: world.connection.id, repositoryId: '91', host: 'github.com' }, expect.any(String), expect.any(AbortSignal));
      expect(docLogExporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
        severityText: 'INFO',
        body: 'REPOSITORY_DOCUMENTATION_RETRIEVED',
        attributes: expect.objectContaining({ cache: 'miss', characters: text.length }),
      }));

      missing = true;
      expect((await send()).statusCode).toBe(200);
      const ideaOnlyPrompt = sendAndWait.mock.calls[1]![0].prompt;
      expect(ideaOnlyPrompt).not.toContain('source="repository-documents"');
      expect(ideaOnlyPrompt).toContain('Add a webhook');

      documentation.index.mockRejectedValueOnce(new Error('unavailable'));
      expect((await send()).statusCode).toBe(200);
      expect(draft.mock.calls[2]![1].repositoryDocuments).toEqual([]);
      expect(sendAndWait.mock.calls[2]![0].prompt).toBe(ideaOnlyPrompt);
      expect(open).not.toHaveBeenCalled();
      expect(candidates).not.toHaveBeenCalled();
      expect(search.mock.calls.length).toBe(0);
      expect(ranking.calls).toBe(before);
      expect(resolve).not.toHaveBeenCalled();
      const docLogs = docLogExporter.getFinishedLogRecords().filter((r) => r.body === 'REPOSITORY_DOCUMENTATION_RETRIEVED');
      expect(docLogs.at(-1)).toMatchObject({
        severityText: 'INFO',
        body: 'REPOSITORY_DOCUMENTATION_RETRIEVED',
        attributes: expect.objectContaining({ cache: 'unavailable', characters: 0 }),
      });
    } finally {
      logs.disable();
    }
    expect(JSON.stringify(info.mock.calls)).not.toContain('Add a webhook');
    expect(JSON.stringify(info.mock.calls)).not.toContain('Use the outbox for webhook delivery.');
  } finally {
    await world.close();
    documentation.index.mockReset();
    info.mockRestore();
  }
});

it('aborts documentation retrieval when the draft client disconnects', async () => {
  const draft = vi.fn<WorkItemDrafter>(async () => ({ title: 'Title', body: 'Body', labels: [] }));
  const world = await teamRunPortal(() => ({ mode: 'off' }), draft);
  let started!: () => void;
  const retrieving = new Promise<void>((resolve) => { started = resolve; });
  let cancelled!: () => void;
  const stopped = new Promise<void>((resolve) => { cancelled = resolve; });
  documentation.index.mockImplementationOnce(async (_source, _token, signal: AbortSignal) => {
    started();
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => { cancelled(); resolve(); }, { once: true }));
    return { entries: [], cache: 'unavailable', durationMs: 1 };
  });
  try {
    const address = await world.server.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    const response = fetch(`${address}/api/connections/${world.connection.id}/issues/draft`, {
      method: 'POST', headers: { ...world.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'Add webhook' }), signal: controller.signal,
    }).catch(() => undefined);
    await retrieving;
    controller.abort();
    await stopped;
    await response;
    expect(draft).not.toHaveBeenCalled();
  } finally {
    await world.close();
    documentation.index.mockReset();
  }
});

it('does not wait for an unresponsive label request after cancellation', async () => {
  const draft = vi.fn<WorkItemDrafter>(async () => ({ title: 'Title', body: 'Body', labels: [] }));
  const world = await teamRunPortal(() => ({ mode: 'off' }), draft);
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal>();
  world.transport.mockImplementationOnce(async (_url, init) => {
    started.resolve(init!.signal as AbortSignal);
    return pending.promise;
  });
  const controller = new AbortController();
  try {
    const result = world.auth.portal.slices.issues.draftIssue!(
      world.principal, world.connection.id, { prompt: 'Add webhook' }, controller.signal);
    const signal = await started.promise;
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(signal.aborted).toBe(true);
    expect(documentation.index).not.toHaveBeenCalled();
    expect(draft).not.toHaveBeenCalled();
    pending.resolve(Response.json([]));
  } finally {
    await world.close();
    documentation.index.mockReset();
  }
});

it('measures retrieval latency and drafts without documents when retrieval is unavailable', async () => {
  const draft = vi.fn<WorkItemDrafter>(async () => ({ title: 'Title', body: 'Body', labels: [] }));
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  const world = await teamRunPortal(() => ({ mode: 'off' }), draft);
  documentation.index.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { entries: [], cache: 'unavailable', durationMs: 30 };
  });
  try {
    const response = await world.server.inject({
      method: 'POST', url: `/api/connections/${world.connection.id}/issues/draft`, headers: world.headers,
      payload: { prompt: 'A private idea' },
    });
    expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
    expect(draft.mock.calls[0]![1].repositoryDocuments).toEqual([]);
    const log = exporter.getFinishedLogRecords().find((r) => r.body === 'REPOSITORY_DOCUMENTATION_RETRIEVED');
    expect(log?.attributes).toMatchObject({ cache: 'unavailable', characters: 0 });
    expect(Number(log?.attributes['durationMs'])).toBeGreaterThanOrEqual(20);
    expect(JSON.stringify(exporter.getFinishedLogRecords())).not.toContain('A private idea');
  } finally {
    await world.close();
    documentation.index.mockReset();
    logs.disable();
  }
});

it('names the run on issue rows and details where runs are offered, and reads run commands as operations', async () => {
  let settings: TeamRunSettings = { mode: 'off' };
  const world = await teamRunPortal(() => settings);
  try {
    const { server, headers, connection, seed, store, data } = world;
    const overview = async () => (await server.inject({ url: '/api/runs', headers })).json();
    const issue = async (number = 17) =>
      (await server.inject({ url: `/api/connections/${connection.id}/issues/${number}`, headers })).json().issue;
    // The last Sync listed #17, #57 and #60 as open.
    const listed = [17, 57, 60].map((key) => ({
      key: String(key), title: `Issue ${key}`, url: `https://github.com/me/disposable/issues/${key}`, state: 'open', author: null,
      createdAt: '2026-11-26T22:00:00.000Z', assignees: [], revision: null, linkedPr: null,
      launch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
    }));
    data.prepare('INSERT INTO repository_sources VALUES (?,?,?,?,?,0)').run(connection.id, 'work_items', connection.generation, 'r1', Date.now());
    listed.forEach((row, index) => data.prepare('INSERT INTO repository_rows VALUES (?,?,?,?,?)')
      .run(connection.id, 'work_items', 'open', index, JSON.stringify(row)));
    const rows = async () => (await server.inject({ url: `/api/connections/${connection.id}/issues?state=open`, headers })).json().items;
    expect(await issue()).not.toHaveProperty('run');
    expect(await rows()).toEqual(listed);
    settings = { mode: 'all' };
    expect(await issue()).toMatchObject({ key: '17', state: 'open', run: null });
    expect(await issue(19)).toMatchObject({ key: '19', state: 'closed', run: null });
    expect((await overview()).runs).toEqual([]);
    const runId = seed(17);
    store.createPieces(runId, teamRunPlan);
    store.updatePiece(runId, 'p1', { issueNumber: 57, issueId: 'I_57', issueUrl: 'https://github.com/me/disposable/issues/57' });
    const parent = { run: { runId, relation: 'parent' }, launch: { available: false, reasonCode: 'RUN_ALREADY_ACTIVE' } };
    expect(await issue()).toMatchObject(parent);
    const [first, piece, free] = listed;
    expect(await rows()).toEqual([
      { ...first, ...parent }, { ...piece, run: { runId, relation: 'piece' }, launch: { available: false, reasonCode: 'PIECE_OF_ACTIVE_RUN' } },
      { ...free, run: null },
    ]);
    store.appendRevision(runId, teamRunPlan);
    store.transition(runId, ['planning'], 'awaiting_approval');
    const repository = { id: connection.repoId, connectionId: connection.id, name: 'disposable', provider: 'github' };
    const awaitingApproval = { repositories: [repository], unchecked: [], runs: [{ runId, state: 'awaiting_approval' }] };
    expect(await overview()).toMatchObject({ ...awaitingApproval, summary: { runsInFlight: 1, needsYouRuns: 1 } });
    // Turned off, runs still name the requester's own run on its issues, and nothing else.
    settings = { mode: 'off' };
    expect(await issue()).toMatchObject(parent);
    expect((await rows())[2]).toEqual(free);
    expect(await overview()).toMatchObject(awaitingApproval);
    // A connection being removed still shows its runs and names their repository.
    data.prepare('UPDATE repo_connections SET removal_requested_at=? WHERE id=?').run(Date.now(), connection.id);
    expect(await overview()).toMatchObject(awaitingApproval);
    const decided = await server.inject({
      method: 'POST', url: `/api/runs/${runId}/plan-decisions`, headers, payload: { requestId: 'decision-1', revision: 1, decision: 'reject' },
    });
    expect(decided.statusCode).toBe(202);
    const { operationId } = decided.json();
    expect((await server.inject({ url: `/api/operations/${operationId}`, headers })).json())
      .toEqual({ id: operationId, kind: 'plan_decision', state: 'completed', problemCode: null });
    expect((await server.inject({ url: '/api/operations/unknown', headers })).statusCode).toBe(404);
  } finally {
    await world.close();
  }
});

it("checks a lapsed repository's access and brings it back", async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, data } = world;
    const read = async (url: string) => (await server.inject({ url, headers })).json();
    data.prepare('UPDATE connection_access SET access_verified_at=0 WHERE connection_id=?').run(connection.id);
    expect((await read('/api/connections')).items).toMatchObject([{ id: connection.id, access: 'unchecked' }]);
    expect(await read('/api/runs')).toMatchObject({
      repositories: [], runs: [],
      unchecked: [{ id: connection.repoId, connectionId: connection.id, name: 'disposable', provider: 'github' }],
    });
    const checked = await server.inject({ method: 'POST', url: '/api/access-checks', headers, payload: {} });
    expect(checked.statusCode).toBe(200);
    expect(checked.json().items).toMatchObject([{ id: connection.id, access: 'checked' }]);
    expect(await read('/api/runs')).toMatchObject({
      repositories: [{ id: connection.repoId, connectionId: connection.id, name: 'disposable', provider: 'github' }], unchecked: [], runs: [],
    });
  } finally {
    await world.close();
  }
});

it('advances team runs on the worker loop', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, seed, store, data, transport, auth } = world;
    const stopping = seed(17);
    const gone = seed(18);
    const stop = await server.inject({ method: 'POST', url: `/api/runs/${stopping}/stop`, headers, payload: { confirmed: true } });
    expect(stop.statusCode).toBe(202);
    expect(stop.headers.location).toBe(`/api/runs/${stopping}`);
    const stopOperation = await server.inject({ url: `/api/operations/${stop.json().operationId}`, headers });
    expect(stopOperation.json()).toEqual({ id: stop.json().operationId, kind: 'stop_run', state: 'completed', problemCode: null });
    const effects = createRunEffects(data);
    const interrupted = effects.reserve({
      runId: stopping, pieceId: null, kind: 'post_comment', subject: 'comment:plan', generation: connection.generation,
    });
    effects.begin(interrupted.id);
    auth.start();
    expect(effects.find(stopping, 'post_comment', 'comment:plan')?.state).toBe('uncertain');
    await vi.waitFor(() => {
      expect(store.run(stopping)).toMatchObject({ state: 'stopped' });
      expect(store.run(gone)).toMatchObject({ state: 'failed', attentionCode: 'ISSUE_GONE' });
    }, { timeout: 3000 });
    expect((await server.inject({ url: `/api/runs/${gone}`, headers })).json().run.state).toBe('failed');
    const reads = transport.mock.calls.filter(([url]) => new URL(String(url)).pathname === '/repos/me/disposable/issues/18');
    expect(reads.map(([, init]) => new Headers(init?.headers).get('authorization'))).toEqual(['Bearer ghu_repository']);
    const signal = reads[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    const exporter = new InMemoryLogRecordExporter();
    logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
    data.close();
    await vi.waitFor(() => expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'ERROR',
      body: 'OPERATION_FAILED',
      attributes: expect.objectContaining({ 'error.code': 'TEAM_RUN_WORKER_FAILED' }),
    })), { timeout: 3000 });
    logs.disable();
    auth.stop();
    // The worker's abort signal reached the run's GitHub read.
    expect(signal?.aborted).toBe(true);
  } finally {
    vi.restoreAllMocks();
    await world.close();
  }
});

it('serves team runs with the owner setting in management mode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-team-runs-managed-'));
  const managedData = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  const managed = openManagementRuntime(managedData, root, { publicOrigin: origin, githubClientId: 'factory-client' });
  try {
    const runs = managed.portal?.slices.runs;
    if (!runs) throw new Error('Management mode serves no team runs.');
    const someone = { id: 'someone' };
    // Team runs are on until the owner turns them off, so the unknown connection is what refuses.
    await expect(Promise.resolve().then(() => runs.options(someone, 'unknown', {}))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    managedData.prepare("INSERT INTO management_settings (singleton,version,repository_enabled,team_runs) VALUES (1,1,1,'off')").run();
    expect((await runs.options(someone, 'unknown', {})).start).toEqual({ available: false, reasonCode: 'RUNS_DISABLED' });
  } finally {
    await managed.close();
    managedData.close();
    rmSync(root, { recursive: true });
  }
});

it('creates a GitHub issue with neutralized text, shared rate-limit handling, and safe background sync', async () => {
  let visualEvidenceEnabled = false;
  const world = await teamRunPortal(() => ({ mode: 'all', visualEvidenceEnabled }));
  try {
    const { server, headers, connection, data, transport } = world;
    let postedBody: Record<string, unknown> | undefined;
    let omitProviderBody = false;
    let issuePosts = 0;
    let rateLimitNextPost = false;
    transport.mockImplementation(async (url, init) => {
      if (init?.method === 'GET' && String(url).endsWith('/repos/me/disposable')) return Response.json({ id: 91 });
      if (init?.method === 'POST' && String(url).endsWith('/repos/me/disposable/issues')) {
        if (rateLimitNextPost) {
          rateLimitNextPost = false;
          return new Response('', { status: 429, headers: { 'retry-after': '12' } });
        }
        issuePosts += 1;
        postedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return Response.json({
          number: 99, title: String(postedBody['title']), html_url: 'https://github.com/me/disposable/issues/99',
          created_at: '2026-12-03T22:00:00.000Z', updated_at: '2026-12-03T22:01:00.000Z',
          user: { id: 42, login: 'me' }, assignees: [{ id: 42, login: 'me' }],
          ...(!omitProviderBody && { body: postedBody['body'] ?? null }),
        }, { status: 201 });
      }
      return new Response('', { status: 404 });
    });

    const created = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Fix @copilot &#64;mention', body: '<!-- forged --> ping @owner', labels: ['bug'] },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().issue).toMatchObject({ key: '99', state: 'open', author: { id: '42', displayName: 'me' } });
    expect(created.json().description).toEqual({ format: 'markdown', content: postedBody?.['body'] });
    expect(String(postedBody?.['title'])).toContain('@\u200bcopilot');
    expect(String(postedBody?.['title'])).toContain('&\u200b#64;');
    expect(String(postedBody?.['body'])).toContain('&lt;!-- forged -->');
    expect(String(postedBody?.['body'])).toContain('@\u200bowner');

    omitProviderBody = true;
    const fallback = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Missing provider body', body: 'Fallback @owner body' },
    });
    expect(fallback.statusCode).toBe(201);
    expect(fallback.json().description).toEqual({ format: 'markdown', content: 'Fallback @\u200bowner body' });

    const withoutBody = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'No description' },
    });
    expect(withoutBody.statusCode).toBe(201);
    expect(withoutBody.json().description).toEqual({ format: 'markdown', content: '' });

    // When visual evidence is off (default), frontend issues publish verbatim without appending Before and after.
    const frontendWhenDisabled = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Add settings toggle', labels: ['ui'], body: '## Summary\nAdd a switch.' },
    });
    expect(frontendWhenDisabled.statusCode).toBe(201);
    expect(postedBody?.['body']).toBe('## Summary\nAdd a switch.');
    expect(issuePosts).toBe(4);

    // When visual evidence is enabled, frontend issues without a Before and after section append the bonus template.
    visualEvidenceEnabled = true;
    const frontendNoSection = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Add settings toggle', labels: ['ui'], body: '## Summary\nAdd a switch.' },
    });
    expect(frontendNoSection.statusCode).toBe(201);
    expect(String(postedBody?.['body'])).toContain('## Summary\nAdd a switch.\n\n## Before and after\n');
    expect(String(postedBody?.['body'])).toContain('BEFORE_SCREENSHOT_URL');
    expect(String(postedBody?.['body'])).toContain('AFTER_SCREENSHOT_URL');
    expect(issuePosts).toBe(5);

    // Frontend issue with an existing (even custom/incomplete) Before and after section is published verbatim without duplication.
    const customFrontend = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Add settings toggle', labels: ['ui'], body: '## Before and after\nOwner notes only.' },
    });
    expect(customFrontend.statusCode).toBe(201);
    expect(postedBody?.['body']).toBe('## Before and after\nOwner notes only.');
    expect(issuePosts).toBe(6);

    // Near-limit frontend body whose neutralization expands past 65,536 with the bonus skips auto-appending.
    const expandableBody = `${'@u '.repeat(200)}${'a'.repeat(64_600)}`;
    const nearLimitFrontend = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Add settings toggle', labels: ['ui'], body: expandableBody },
    });
    expect(nearLimitFrontend.statusCode).toBe(201);
    expect(String(postedBody?.['body']).length).toBeLessThanOrEqual(65_536);
    expect(String(postedBody?.['body'])).not.toContain('## Before and after');
    expect(issuePosts).toBe(7);

    // Rate-limited GitHub response maps to 429 RATE_LIMITED with Retry-After.
    rateLimitNextPost = true;
    const limited = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Rate limited' },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ code: 'RATE_LIMITED' });

    // Unknown connection -> 404; unverified grant -> 503; denied grant -> 403.
    expect((await server.inject({ method: 'POST', url: '/api/connections/missing/issues', headers, payload: { title: 'x' } })).statusCode).toBe(404);
    data.prepare('UPDATE connection_access SET access_verified_at=0 WHERE connection_id=?').run(connection.id);
    expect((await server.inject({ method: 'POST', url: `/api/connections/${connection.id}/issues`, headers, payload: { title: 'x' } })).statusCode).toBe(503);
    data.prepare('UPDATE connection_access SET denied_at=? WHERE connection_id=?').run(Date.now(), connection.id);
    expect((await server.inject({ method: 'POST', url: `/api/connections/${connection.id}/issues`, headers, payload: { title: 'x' } })).statusCode).toBe(403);
  } finally {
    await world.close();
  }
});

it('binds private repository attachment receipts before publishing an issue', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, data, transport, principal } = world;
    const effects = createArtifactEffectStore(data);
    const reserve = (requestId: string) => effects.reserve({
      userId: principal.id, connectionId: connection.id, scopeId: 'batch', namespace: 'attachments',
      operation: 'put_artifact', requestId, branchName: 'software-factory-artifacts-alice',
      displayName: 'screen.png', mimeType: 'image/png', sizeBytes: 10, contentDigest: 'a'.repeat(64),
      host: 'github.com',
    });
    const receipt = reserve('first');
    reserve('orphan');
    effects.begin(receipt.id, 'software-factory-artifacts-alice');
    effects.confirm(receipt.id, { kind: 'path_confirmed', providerRef: 'software-factory-artifacts-alice',
      path: receipt.repositoryPath, blobSha: 'b'.repeat(40), commitSha: 'c'.repeat(40), observedAt: Date.now() });
    const url = `https://github.com/me/disposable/raw/${'c'.repeat(40)}/${receipt.repositoryPath}`;
    const posts: Record<string, unknown>[] = [];
    let providerId = 91;
    transport.mockImplementation(async (href, init) => {
      if (init?.method === 'GET' && String(href).endsWith('/repos/me/disposable')) return Response.json({ id: providerId });
      if (init?.method === 'POST' && String(href).endsWith('/repos/me/disposable/issues')) {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({ number: 99, title: 'Private issue', created_at: '2026-12-03T22:00:00Z' }, { status: 201 });
      }
      return new Response('', { status: 404 });
    });
    const submit = (body: string, ids = [receipt.id], batch = 'batch') => server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Private issue', body, attachmentBatchId: batch, attachmentReceiptIds: ids },
    });
    expect((await submit(`![screen](${url})`, [receipt.id], 'other')).statusCode).toBe(400);
    expect((await submit(`![screen](${url})`, [receipt.id, receipt.id])).statusCode).toBe(400);
    expect((await submit(`\`![screen](${url})\``)).statusCode).toBe(400);
    providerId = 999;
    expect((await submit(`![screen](${url})`)).statusCode).toBe(404);
    expect(posts).toHaveLength(0);
    providerId = 91;
    expect((await submit(`![screen @owner](${url})`)).statusCode).toBe(201);
    expect(posts).toEqual([{ title: 'Private issue', body: `![screen @\u200bowner](${url})` }]);
  } finally {
    await world.close();
  }
});

it('uploads, previews and publishes a receipt through the private repository boundary', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, transport, principal, data } = world;
    data.prepare("UPDATE identities SET login='alice' WHERE user_id=? AND issuer LIKE 'portal:%'").run(principal.id);
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const blob = createHash('sha1').update(`blob ${image.length}\0`).update(image).digest('hex');
    const baseCommit = 'a'.repeat(40);
    const treeSha = 'b'.repeat(40);
    const commit = 'd'.repeat(40);
    const manifestBytes = Buffer.from(`${JSON.stringify(buildArtifactManifest({
      ownerAlias: 'alice', provider: 'github', repositoryId: '91', createdAt: '2026-12-09T00:00:00.000Z',
    }), null, 2)}\n`, 'utf8');
    const manifestBlobSha = createHash('sha1').update(`blob ${manifestBytes.length}\0`).update(manifestBytes).digest('hex');
    let headSha = baseCommit;
    let uploadedPath: string | undefined;
    let published: Record<string, unknown> | undefined;
    transport.mockImplementation(async (href, init) => {
      const request = new URL(String(href));
      const method = init?.method ?? 'GET';
      expect(new Headers(init?.headers).has('authorization')).toBe(true);
      if (request.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, node_id: 'R_kgDO91', private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (request.pathname.endsWith('/git/ref/heads/software-factory-artifacts-alice') && method === 'GET') {
        return Response.json({ object: { sha: headSha } });
      }
      if (request.pathname === '/repos/me/disposable/git/blobs' && method === 'POST') {
        expect(JSON.parse(String(init?.body)).content).toBe(image.toString('base64'));
        return Response.json({ sha: blob }, { status: 201 });
      }
      if (request.pathname === '/repos/me/disposable/git/trees' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { base_tree?: string; tree: { path: string }[] };
        expect(body.base_tree).toBe(baseCommit);
        uploadedPath = body.tree[0]!.path;
        return Response.json({ sha: treeSha }, { status: 201 });
      }
      if (request.pathname === '/repos/me/disposable/git/commits' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { parents: string[] };
        expect(body.parents).toEqual([baseCommit]);
        return Response.json({ sha: commit }, { status: 201 });
      }
      if (request.pathname === '/graphql' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          query?: string;
          variables?: {
            input?: {
              branch?: { repositoryNameWithOwner?: string; branchName?: string };
              expectedHeadOid?: string;
              fileChanges?: { additions?: Array<{ path: string; contents: string }> };
            };
          };
        };
        expect(String(body.query)).toContain('createCommitOnBranch');
        const input = body.variables?.input;
        expect(input?.branch).toEqual({
          repositoryNameWithOwner: 'me/disposable',
          branchName: 'software-factory-artifacts-alice',
        });
        expect(input?.expectedHeadOid).toBe(baseCommit);
        const addition = input?.fileChanges?.additions?.[0];
        expect(addition?.contents).toBe(image.toString('base64'));
        uploadedPath = addition?.path;
        headSha = commit;
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: commit } } } });
      }
      if (request.pathname.endsWith('/git/refs/heads/software-factory-artifacts-alice') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { sha: string; force: boolean };
        expect(body).toEqual({ sha: commit, force: false });
        headSha = commit;
        return Response.json({ object: { sha: headSha } });
      }
      const prefix = '/repos/me/disposable/contents/';
      if (request.pathname.startsWith(prefix) && method === 'GET') {
        const requestedPath = decodeURIComponent(request.pathname.slice(prefix.length));
        if (requestedPath === 'manifest.json') {
          return Response.json({ type: 'file', sha: manifestBlobSha });
        }
        if (uploadedPath === requestedPath && request.searchParams.get('ref') === commit) {
          return Response.json({ type: 'file', sha: blob });
        }
        return new Response('', { status: 404 });
      }
      if (request.pathname === `/repos/me/disposable/git/commits/${baseCommit}` && method === 'GET') {
        return Response.json({ sha: baseCommit, tree: { sha: 'b'.repeat(40) }, parents: [] });
      }
      if (request.pathname === `/repos/me/disposable/git/trees/${'b'.repeat(40)}` && method === 'GET') {
        return Response.json({
          sha: 'b'.repeat(40), truncated: false,
          tree: [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha }],
        });
      }
      if (request.pathname === `/repos/me/disposable/git/blobs/${manifestBlobSha}`) {
        return Response.json({ sha: manifestBlobSha, size: manifestBytes.length, encoding: 'base64', content: manifestBytes.toString('base64') });
      }
      if (request.pathname === `/repos/me/disposable/git/blobs/${blob}`) {
        return Response.json({ sha: blob, size: image.length, encoding: 'base64', content: image.toString('base64') });
      }
      if (request.pathname === '/repos/me/disposable/issues' && method === 'POST') {
        published = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ number: 100, title: 'Private issue', created_at: '2026-12-03T22:00:00Z' }, { status: 201 });
      }
      return new Response('', { status: 404 });
    });
    const uploaded = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/attachments`, headers,
      payload: { requestId: 'upload-one', batchId: 'batch', displayName: 'screen.png',
        mimeType: 'image/png', contentBase64: image.toString('base64') },
    });
    expect(uploaded.statusCode).toBe(201);
    const receipt = uploaded.json() as { id: string; url: string; previewUrl: string };
    expect(receipt.url).toBe(`https://github.com/me/disposable/raw/${commit}/${uploadedPath}`);
    expect(uploadedPath).toMatch(/^attachments\/[0-9a-f-]+\.png$/);
    expect((await server.inject({ url: receipt.previewUrl })).statusCode).toBe(401);
    const preview = await server.inject({ url: receipt.previewUrl, headers });
    expect(preview.statusCode).toBe(200);
    expect(preview.rawPayload).toEqual(image);
    expect(preview.headers).toMatchObject({
      'content-type': 'image/png', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    });
    const body = `![screen](${receipt.url})`;
    const created = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Private issue', body, attachmentBatchId: 'batch', attachmentReceiptIds: [receipt.id] },
    });
    expect(created.statusCode).toBe(201);
    expect(published).toEqual({ title: 'Private issue', body });

    // PR #109 Thread 10: confirmed receipts cannot be reused after publication, and uploads to an ended batch fail.
    const reuse = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Reused receipt', body, attachmentBatchId: 'batch', attachmentReceiptIds: [receipt.id] },
    });
    expect(reuse.statusCode).toBe(400);
    expect(reuse.json()).toMatchObject({ code: 'INVALID_REQUEST' });

    const uploadEnded = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/attachments`, headers,
      payload: { requestId: 'upload-after-publish', batchId: 'batch', displayName: 'screen.png',
        mimeType: 'image/png', contentBase64: image.toString('base64') },
    });
    expect(uploadEnded.statusCode).toBe(400);
    expect(uploadEnded.json()).toMatchObject({ code: 'INVALID_REQUEST' });

    // Abandoning a batch prevents subsequent publication or uploads on that batch.
    const abandonRes = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/attachments/batches/abandoned-batch/abandon`, headers,
    });
    expect(abandonRes.statusCode).toBe(204);
    const uploadAbandoned = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/attachments`, headers,
      payload: { requestId: 'upload-abandoned', batchId: 'abandoned-batch', displayName: 'screen.png',
        mimeType: 'image/png', contentBase64: image.toString('base64') },
    });
    expect(uploadAbandoned.statusCode).toBe(400);
  } finally {
    await world.close();
  }
});

it('revalidates connection generation and authorization at issue write dispatch and reconciles uncertain/concurrent batch publications', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, data, transport } = world;
    let issuePosts = 0;
    let failFirstIssueWith502 = false;
    let bumpGenerationDuringRepoRead = false;
    let remoteIssues: Array<Record<string, unknown>> = [];
    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        if (bumpGenerationDuringRepoRead) {
          bumpGenerationDuringRepoRead = false;
          data.prepare('UPDATE repo_connections SET generation = generation + 1 WHERE id = ?').run(connection.id);
        }
        return Response.json({ id: 91 });
      }
      if (url.pathname === '/repos/me/disposable/issues' && method === 'GET') {
        return Response.json(remoteIssues);
      }
      if (url.pathname === '/repos/me/disposable/issues' && method === 'POST') {
        issuePosts += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { title?: string; body?: string };
        if (failFirstIssueWith502) {
          failFirstIssueWith502 = false;
          return new Response('bad gateway', { status: 502 });
        }
        const created = {
          number: 100 + issuePosts, title: parsed.title ?? 'Recovered', body: parsed.body ?? '',
          html_url: `https://github.com/me/disposable/issues/${100 + issuePosts}`,
          created_at: '2026-12-03T22:00:00.000Z',
        };
        remoteIssues = [created, ...remoteIssues];
        return Response.json(created, { status: 201 });
      }
      return new Response('', { status: 404 });
    });

    const row = data.prepare('SELECT user_id FROM repo_connections WHERE id = ?').get(connection.id) as { user_id: string };

    // Case 1: uncertain 502 where issue did NOT land -> GET /issues proves absence -> retry posts cleanly.
    data.prepare(`INSERT INTO attachment_batches (user_id, connection_id, batch_id, state, issue_url, created_at, updated_at)
      VALUES (?, ?, 'batch-absent', 'active', NULL, 1, 1)`).run(row.user_id, connection.id);
    failFirstIssueWith502 = true;
    const uncertainAbsent = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Absent recovery', attachmentBatchId: 'batch-absent', attachmentReceiptIds: [] },
    });
    expect(uncertainAbsent.statusCode).toBe(502);
    expect(data.prepare("SELECT state FROM attachment_batches WHERE batch_id = 'batch-absent'").get())
      .toEqual({ state: 'publishing' });

    const recoveredAbsent = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Absent recovery', attachmentBatchId: 'batch-absent', attachmentReceiptIds: [] },
    });
    expect(recoveredAbsent.statusCode).toBe(201);
    expect(data.prepare("SELECT state FROM attachment_batches WHERE batch_id = 'batch-absent'").get())
      .toEqual({ state: 'published' });

    data.prepare(`INSERT INTO attachment_batches (user_id, connection_id, batch_id, state, issue_url, created_at, updated_at)
      VALUES (?, ?, 'batch-marked', 'active', NULL, 1, 1)`).run(row.user_id, connection.id);
    failFirstIssueWith502 = true;
    const marked = { title: 'Marked', attachmentBatchId: 'batch-marked', attachmentReceiptIds: [] };
    for (const payload of [{ ...marked, requestId: 'marked' }, marked]) {
      const response = await server.inject({ method: 'POST', url: `/api/connections/${connection.id}/issues`, headers, payload });
      expect(response.json().code).toBe('ISSUE_UPDATE_UNCERTAIN');
    }

    // Case 2: uncertain 502 where issue DID land on GitHub -> retry reconciles and returns existing issue with NO duplicate POST.
    data.prepare(`INSERT INTO attachment_batches (user_id, connection_id, batch_id, state, issue_url, created_at, updated_at)
      VALUES (?, ?, 'batch-landed', 'publishing', NULL, 1, 1)`).run(row.user_id, connection.id);
    remoteIssues = [{
      number: 555, title: 'Already landed', body: '', html_url: 'https://github.com/me/disposable/issues/555',
      created_at: '2026-12-03T22:00:00.000Z',
    }];
    const postsBeforeReconcile = issuePosts;
    const reconciled = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Already landed', attachmentBatchId: 'batch-landed', attachmentReceiptIds: [] },
    });
    expect(reconciled.statusCode).toBe(201);
    expect(reconciled.json().issue.key).toBe('555');
    expect(issuePosts).toBe(postsBeforeReconcile);
    expect(data.prepare("SELECT state, issue_url FROM attachment_batches WHERE batch_id = 'batch-landed'").get())
      .toEqual({ state: 'published', issue_url: 'https://github.com/me/disposable/issues/555' });

    // Case 3: two concurrent POST /issues on the same batch serialize so only one posts and the second fails with 400.
    data.prepare(`INSERT INTO attachment_batches (user_id, connection_id, batch_id, state, issue_url, created_at, updated_at)
      VALUES (?, ?, 'batch-race', 'active', NULL, 1, 1)`).run(row.user_id, connection.id);
    const postsBeforeRace = issuePosts;
    const [r1, r2] = await Promise.all([
      server.inject({
        method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
        payload: { title: 'Single flight', attachmentBatchId: 'batch-race', attachmentReceiptIds: [] },
      }),
      server.inject({
        method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
        payload: { title: 'Single flight', attachmentBatchId: 'batch-race', attachmentReceiptIds: [] },
      }),
    ]);
    expect([r1.statusCode, r2.statusCode].sort((a, b) => a - b)).toEqual([201, 400]);
    expect(issuePosts).toBe(postsBeforeRace + 1);

    // PR #109 Thread 3: generation bump during GET /repos/... aborts before POST /issues hits the wire.
    const postsBeforeStale = issuePosts;
    bumpGenerationDuringRepoRead = true;
    const stale = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/issues`, headers,
      payload: { title: 'Should not post' },
    });
    expect(stale.statusCode).toBe(503);
    expect(stale.json()).toMatchObject({ code: 'ACCESS_UNVERIFIED' });
    expect(issuePosts).toBe(postsBeforeStale);
  } finally {
    await world.close();
  }
});

it('verifies multi-provider connections, enforces host guards on issue creation, and drafts issues safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-portal-multi-'));
  const data = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Portal</main>');
  const app = (id: string) => ({ id, clientId: id, secret: 'local-fixture' });
  const registry = createRegistry([
    { hostname: 'github.com', label: 'GitHub', registrations: { portal: app('gh-p'), repository: app('gh-r'), copilot: app('gh-c') } },
    { hostname: 'tenant.ghe.com', label: 'GHE', registrations: { portal: app('ghe-p'), repository: app('ghe-r') } },
  ], { tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', registration: app('entra') });

  const transport = vi.fn<typeof fetch>(async () => new Response('', { status: 404 }));
  const draftWorkItem = vi.fn(async (_token: string, ctx: { repoName: string; recentIssues: readonly string[]; availableLabels?: readonly string[] }) => ({
    title: `Draft for ${ctx.repoName}`, body: `Issues:${ctx.recentIssues.join(',')}|Labels:${(ctx.availableLabels ?? []).join(',')}`, labels: [],
  }));
  const draftWorkItemField = vi.fn(async (_token: string, ctx: FieldDraftContext) => {
    if (ctx.field === 'title') return { field: 'title' as const, value: `${ctx.title} focused` };
    if (ctx.field === 'description') return { field: 'description' as const, value: ctx.body };
    if (ctx.field === 'labels') return { field: 'labels' as const, value: [...ctx.labels] };
    return { field: 'assignees' as const, value: [...ctx.assignees] };
  });
  const unavailable = { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' } as const;
  const auth = createConfiguredPortal(
    data, { origin, registry }, openCredentialVault(join(root, 'credentials.sqlite'), randomBytes(32)),
    randomBytes(32), transport, undefined, undefined, undefined, draftWorkItem, draftWorkItemField,
  );
  const server = await buildApp({ db: data, staticRoot: root, build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null }, portal: auth.portal });
  try {
    const { identity } = auth;
    const pre = identity.csrf(undefined).sessionId!;
    const person = (purpose: string) => ({
      subject: '42', label: 'me', avatarUrl: null, tokens: { accessToken: `ghu_${purpose}`, refreshToken: null, expiresAt: null },
    });
    const signIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
    const signed = identity.persistAuthorization(pre, signIn.pending, signIn.registration, person('portal')).sessionId!;
    const principal = identity.resolveRequester(signed)!;

    const ghUrl = 'https://github.com/me/repo';
    const ghSel = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl: ghUrl }, signed, principal);
    identity.persistAuthorization(signed, ghSel.pending, ghSel.registration, {
      ...person('gh'), repo: { id: '91', scope: '42', name: 'repo', host: 'github.com', url: ghUrl },
    });
    const gheUrl = 'https://tenant.ghe.com/org/ghe-repo';
    const gheSel = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl: gheUrl }, signed, principal);
    identity.persistAuthorization(signed, gheSel.pending, gheSel.registration, {
      ...person('ghe'), repo: { id: '92', scope: '43', name: 'ghe-repo', host: 'tenant.ghe.com', url: gheUrl },
    });
    const adoUrl = 'https://dev.azure.com/org/proj/_git/ado-repo';
    const adoSel = identity.selectAuthorization('azure-devops', { intent: 'connect', repositoryUrl: adoUrl }, signed, principal);
    identity.persistAuthorization(signed, adoSel.pending, adoSel.registration, {
      subject: 'ado-user', label: 'me', avatarUrl: null,
      tokens: { accessToken: 'entra-token', refreshToken: null, expiresAt: null },
      repo: { id: 'ado-repo-id', scope: 'ado-proj-id', name: 'ado-repo', host: 'dev.azure.com', url: adoUrl },
    });
    const copilotSel = identity.selectAuthorization('github', { intent: 'link_copilot', hostId: 'github.com' }, signed, principal);
    identity.persistAuthorization(signed, copilotSel.pending, copilotSel.registration, person('copilot'));

    const conns = identity.connections(principal).items;
    const ghConn = conns.find((c) => c.host === 'github.com')!;
    const gheConn = conns.find((c) => c.host === 'tenant.ghe.com')!;
    const adoConn = conns.find((c) => c.provider === 'azure_devops')!;
    const headers = { origin, cookie: `factory_session=${signed}`, 'x-csrf-token': identity.csrf(signed).csrfToken };

    const indexUrl = `/api/connections/${ghConn.id}/repository-information`;
    const indexStatus = () => server.inject({ url: indexUrl, headers });
    transport.mockResolvedValueOnce(Response.json({ id: 91, default_branch: 'stable', permissions: { push: true } }))
      .mockResolvedValueOnce(Response.json({ id: 42, login: 'fixture', name: 'Fixture' }))
      .mockResolvedValueOnce(Response.json({ ref: 'refs/heads/stable', object: { type: 'commit', sha: 'a'.repeat(40) } }))
      .mockResolvedValueOnce(Response.json({}, { status: 404 }));
    expect((await indexStatus()).json()).toMatchObject({
      state: 'not_indexed', source: { ref: 'refs/heads/stable', commit: 'a'.repeat(40) },
    });
    transport.mockResolvedValueOnce(Response.json({ id: 91, permissions: { push: true } }))
      .mockResolvedValueOnce(Response.json({ id: 99, login: 'other' }));
    expect((await indexStatus()).statusCode).toBe(403);
    expect((await server.inject({ url: `/api/connections/${adoConn.id}/repository-information`, headers })).json().code)
      .toBe('CAPABILITY_UNAVAILABLE');

    expect((await server.inject({ url: `/api/connections/${adoConn.id}/issue-create-options`, headers })).json().code).toBe('CAPABILITY_UNAVAILABLE');
    data.prepare("UPDATE identities SET login='alice' WHERE user_id=? AND issuer LIKE 'portal:%'").run(principal.id);
    const adoArtifacts = await server.inject({
      method: 'POST', url: `/api/connections/${adoConn.id}/artifacts/branch/initialize`, headers,
    });
    expect(adoArtifacts.statusCode).toBe(200);
    expect(adoArtifacts.json()).toMatchObject({ state: 'unavailable', reasonCode: 'PLATFORM_UNSUPPORTED' });
    transport.mockResolvedValueOnce(Response.json([{ name: 'ghe-label' }]));
    expect((await server.inject({ url: `/api/connections/${gheConn.id}/issue-create-options`, headers })).json()).toEqual({ labels: ['ghe-label'], hasMore: false });
    data.prepare('UPDATE connection_access SET access_verified_at=0 WHERE connection_id=?').run(ghConn.id);

    // Open issues on non-github.com hosts can't launch agent work
    transport.mockResolvedValueOnce(Response.json({
      number: 7, state: 'open', title: 'GHE open', user: null, body: '', assignees: [],
      created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    })).mockResolvedValueOnce(Response.json([]));
    expect((await server.inject({ url: `/api/connections/${gheConn.id}/issues/7`, headers })).json().issue.launch)
      .toEqual({ available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' });

    // verifyConnection handles Azure DevOps and denies mismatched GitHub repository identity
    data.prepare('UPDATE connection_access SET access_verified_at=0 WHERE connection_id=?').run(adoConn.id);
    transport.mockImplementation(async (url) => {
      const href = String(url);
      if (href.includes('dev.azure.com')) {
        return Response.json({ id: 'ado-repo-id', name: 'ado-repo', project: { id: 'ado-proj-id', name: 'proj' } });
      }
      if (href.endsWith('/repos/me/repo')) return Response.json({ id: 999, name: 'repo', owner: { id: 42, login: 'me' } });
      if (href.includes('/user/installations/13/repositories')) return Response.json({ repositories: [{ id: 999 }] });
      if (href.includes('/user/installations')) {
        return Response.json({ installations: [{ id: 13, account: { id: 42 }, permissions: { issues: 'read', pull_requests: 'read' } }] });
      }
      return new Response('', { status: 404 });
    });
    const checked = await server.inject({ method: 'POST', url: '/api/access-checks', headers, payload: {} });
    expect(checked.statusCode).toBe(200);
    expect(checked.json().items.find((c: { id: string }) => c.id === adoConn.id).access).toBe('checked');
    expect(checked.json().items.find((c: { id: string }) => c.id === ghConn.id).access).toBe('denied');
    // Restore ghConn to valid for subsequent tests
    data.prepare('UPDATE connection_access SET access_verified_at=?, denied_at=NULL WHERE connection_id=?').run(Date.now(), ghConn.id);

    // createIssue rejects Azure DevOps, handles malformed GitHub payload, and handles GHE minimal payload + failed bg sync
    expect((await server.inject({
      method: 'POST', url: `/api/connections/${adoConn.id}/issues`, headers, payload: { title: 'ADO' },
    })).json().code).toBe('CAPABILITY_UNAVAILABLE');

    transport.mockResolvedValueOnce(Response.json({ id: 91 }))
      .mockResolvedValueOnce(Response.json({ unexpected: true }, { status: 201 }));
    expect((await server.inject({
      method: 'POST', url: `/api/connections/${ghConn.id}/issues`, headers, payload: { title: 'Bad payload' },
    })).json().code).toBe('PROVIDER_ERROR');

    transport.mockResolvedValueOnce(Response.json({ id: 92 })).mockImplementationOnce(async (url) => {
      expect(String(url)).toBe('https://api.tenant.ghe.com/repos/org/ghe-repo/issues');
      // Deny connection right before background sync microtask executes so its catch handler runs safely.
      data.prepare('UPDATE connection_access SET denied_at=? WHERE connection_id=?').run(Date.now(), gheConn.id);
      return Response.json({ number: 5, title: 'Minimal GHE', created_at: '2026-12-03T00:00:00Z' }, { status: 201 });
    });
    const gheCreated = await server.inject({
      method: 'POST', url: `/api/connections/${gheConn.id}/issues`, headers, payload: { title: 'Minimal GHE' },
    });
    expect(gheCreated.statusCode).toBe(201);
    expect(gheCreated.json().issue).toMatchObject({ key: '5', author: null, assignees: [], revision: '2026-12-03T00:00:00Z' });
    await new Promise<void>((resolve) => setTimeout(resolve, 10));

    // draftIssue: missing connection, denied connection, valid GitHub (unsynced + mixed labels),
    // valid GitHub (synced + non-array labels), GHE (label fetch failure), unverified GitHub, and Azure DevOps
    expect((await server.inject({
      method: 'POST', url: '/api/connections/missing/issues/draft', headers, payload: { prompt: 'x' },
    })).statusCode).toBe(404);
    expect((await server.inject({
      method: 'POST', url: `/api/connections/${gheConn.id}/issues/draft`, headers, payload: { prompt: 'x' },
    })).statusCode).toBe(409);
    data.prepare('UPDATE connection_access SET denied_at=NULL, access_verified_at=? WHERE connection_id=?').run(Date.now(), gheConn.id);

    transport.mockResolvedValueOnce(Response.json([
      { name: ' bug ' }, { name: '   ' }, { name: 'x'.repeat(51) }, { name: 123 }, {},
    ]));
    const d1 = await server.inject({
      method: 'POST', url: `/api/connections/${ghConn.id}/issues/draft`, headers, payload: { prompt: 'fix crash' },
    });
    expect(d1.statusCode).toBe(200);
    expect(d1.json()).toEqual({ title: 'Draft for me/repo', body: 'Issues:|Labels:bug', labels: [] });

    data.prepare('INSERT INTO repository_sources VALUES (?,?,?,?,?,0)').run(ghConn.id, 'work_items', 1, 'r1', Date.now());
    data.prepare('INSERT INTO repository_rows VALUES (?,?,?,?,?)').run(
      ghConn.id, 'work_items', 'open', 0,
      JSON.stringify({ key: '1', title: 'Existing issue', url: `${ghUrl}/issues/1`, state: 'open', author: null, createdAt: '2026-12-01T00:00:00Z', assignees: [], revision: null, linkedPr: null, launch: unavailable }),
    );
    transport.mockResolvedValueOnce(Response.json({ notAnArray: true }));
    const d2 = await server.inject({
      method: 'POST', url: `/api/connections/${ghConn.id}/issues/draft`, headers, payload: { prompt: 'another' },
    });
    expect(d2.statusCode).toBe(200);
    expect(d2.json().body).toBe('Issues:Existing issue|Labels:');

    transport.mockResolvedValueOnce(new Response('', { status: 500 }));
    const d3 = await server.inject({
      method: 'POST', url: `/api/connections/${gheConn.id}/issues/draft`, headers, payload: { prompt: 'ghe draft' },
    });
    expect(d3.statusCode).toBe(200);
    expect(d3.json()).toEqual({ title: 'Draft for org/ghe-repo', body: 'Issues:|Labels:', labels: [] });

    data.prepare('UPDATE connection_access SET access_verified_at=0 WHERE connection_id=?').run(ghConn.id);
    const d4 = await server.inject({
      method: 'POST', url: `/api/connections/${ghConn.id}/issues/draft`, headers, payload: { prompt: 'unverified' },
    });
    expect(d4.statusCode).toBe(200);
    expect(d4.json().body).toBe('Issues:|Labels:');

    const d5 = await server.inject({
      method: 'POST', url: `/api/connections/${adoConn.id}/issues/draft`, headers, payload: { prompt: 'ado draft' },
    });
    expect(d5.statusCode).toBe(200);
    expect(d5.json()).toEqual({ title: 'Draft for org/ado-repo', body: 'Issues:|Labels:', labels: [] });

    const docsBeforeFields = documentation.index.mock.calls.length;
    const createField = await server.inject({
      method: 'POST', url: `/api/connections/${ghConn.id}/issues/draft-field`, headers,
      payload: { field: 'title', prompt: 'Make it concise', title: 'Existing', body: 'Keep this body', labels: ['bug'] },
    });
    expect(createField.statusCode).toBe(200);
    expect(createField.json()).toEqual({ field: 'title', value: 'Existing focused' });
    expect(documentation.index).toHaveBeenCalledTimes(docsBeforeFields);

    data.prepare('UPDATE connection_access SET access_verified_at=?, denied_at=NULL WHERE connection_id=?')
      .run(Date.now(), ghConn.id);
    transport.mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/repositories/91/issues/7')) return Response.json({
        number: 7, state: 'open', title: 'Live title', body: 'Live body', user: null,
        labels: [{ name: 'bug' }], assignees: [{ id: 42, login: 'me' }],
        created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-02T00:00:00Z',
      });
      if (path.endsWith('/comments')) return Response.json([]);
      if (path.endsWith('/labels')) return Response.json([{ name: 'bug' }, { name: 'frontend' }]);
      if (path.endsWith('/assignees')) return Response.json([{ id: 42, login: 'me' }]);
      return new Response('', { status: 404 });
    });
    const editField = await server.inject({
      method: 'POST', url: `/api/connections/${ghConn.id}/issues/draft-field`, headers,
      payload: { field: 'title', issueKey: '7', title: 'Unsaved title', body: 'Unsaved body', labels: ['frontend'] },
    });
    expect(editField.statusCode).toBe(200);
    expect(editField.json()).toEqual({ field: 'title', value: 'Unsaved title focused' });
    expect(draftWorkItemField.mock.calls.at(-1)?.[1]).toMatchObject({
      field: 'title', title: 'Unsaved title', body: 'Unsaved body', labels: ['frontend'],
      choices: { labels: ['bug', 'frontend'] },
    });
    expect(documentation.index).toHaveBeenCalledTimes(docsBeforeFields);
  } finally {
    await server.close();
    await auth.close();
    data.close();
    rmSync(root, { recursive: true });
  }
});

it('skips overlapping sync ticks and logs sync worker failures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-portal-worker-'));
  const data = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'staging-app', copilotEnabled: true }]);
  const pendingFetch = Promise.withResolvers<Response>();
  const fetcher = vi.fn<typeof fetch>(async () => pendingFetch.promise);
  const auth = createConfiguredPortal(
    data, { origin, registry }, openCredentialVault(join(root, 'credentials.sqlite'), randomBytes(32)),
    randomBytes(32), fetcher,
  );
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const { identity } = auth;
    const pre = identity.csrf(undefined).sessionId!;
    const person = (accessToken: string) => ({
      subject: '42', label: 'me', avatarUrl: null, tokens: { accessToken, refreshToken: null, expiresAt: null },
    });
    const signIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
    const signed = identity.persistAuthorization(pre, signIn.pending, signIn.registration, person('ghu_portal')).sessionId!;
    const principal = identity.resolveRequester(signed)!;
    const repoUrl = 'https://github.com/me/disposable';
    const connect = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl: repoUrl }, signed, principal);
    identity.persistAuthorization(signed, connect.pending, connect.registration, {
      ...person('ghu_repo'), repo: { id: '91', scope: '42', name: 'disposable', host: 'github.com', url: repoUrl },
    });
    const conn = identity.repositoryContext(identity.connections(principal).items[0]!.id, principal)!;

    // Queue a sync so running stays active across two worker ticks, then close DB to trigger sync error logging.
    await auth.portal.slices.repositories.sync(principal, conn.id);
    vi.useFakeTimers();
    auth.start();
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetcher).toHaveBeenCalledTimes(1);

    pendingFetch.reject(new Error('abort'));
    await vi.advanceTimersByTimeAsync(0);
    const exporter = new InMemoryLogRecordExporter();
    logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
    data.close();
    await vi.advanceTimersByTimeAsync(500);
    expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'ERROR',
      body: 'OPERATION_FAILED',
      attributes: expect.objectContaining({ 'error.code': 'REPOSITORY_SYNC_WORKER_FAILED' }),
    }));
    logs.disable();
  } finally {
    vi.useRealTimers();
    errors.mockRestore();
    await auth.close();
    if (data.open) data.close();
    rmSync(root, { recursive: true });
  }
});

it('loads bounded exact create label choices for an accessible repository', async () => {
  const world = await teamRunPortal(() => ({ mode: 'off' }));
  try {
    world.transport.mockImplementationOnce(async (url) => {
      expect(String(url)).toContain('/repos/me/disposable/labels');
      return Response.json([{ name: 'bug, urgent' }, { name: 'bug, urgent' }, { name: '' }, { name: 'x'.repeat(51) }]);
    });
    expect(world.auth.portal.slices.issues.updateIssue).toBeDefined();
    await expect(world.auth.portal.slices.issues.issueCreateOptions!(world.principal, world.connection.id))
      .resolves.toEqual({ labels: ['bug, urgent'], hasMore: false });
    await expect(world.auth.portal.slices.issues.issueCreateOptions!(world.principal, 'missing'))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  } finally {
    await world.close();
  }
});

it('loads later create label pages and supplies the same authoritative page to field generation', async () => {
  const draft = vi.fn<WorkItemFieldDrafter>(async (_token, context) => ({ field: 'labels', value: [...(context.choices?.labels ?? [])] }));
  const world = await teamRunPortal(() => ({ mode: 'off' }), undefined, undefined, draft);
  try {
    world.transport.mockImplementation(async (url) => {
      const request = new URL(String(url));
      expect(request.searchParams.get('per_page')).toBe('100');
      if (request.searchParams.get('page') === '2') return Response.json([{ name: 'later' }]);
      return Response.json(Array.from({ length: 100 }, (_, i) => ({ name: `label-${i}` })), {
        headers: { link: '<https://api.github.com/repos/me/disposable/labels?page=2>; rel="next"' },
      });
    });
    const repository = world.auth.portal.slices.issues;
    expect(await repository.issueCreateOptions!(world.principal, world.connection.id)).toMatchObject({ hasMore: true });
    expect(await repository.issueCreateOptions!(world.principal, world.connection.id, { page: '2' }))
      .toEqual({ labels: ['later'], hasMore: false });
    expect(await repository.draftIssueField!(world.principal, world.connection.id, { field: 'labels', title: 'Example', labelPage: 2 }))
      .toEqual({ field: 'labels', value: ['later'] });
    expect(draft.mock.calls[0]?.[1].choices?.labels).toEqual(['later']);
  } finally {
    await world.close();
  }
});

it('drafts directly without an AbortSignal, wires catalog into runs, and guards start/stop hydration timers', async () => {
  const draft = vi.fn<WorkItemDrafter>(async (_token, ctx) => ({
    title: `Draft ${ctx.repoName}`, body: `Labels:${(ctx.availableLabels ?? []).join(',')}`, labels: [],
  }));
  const inspect = vi.fn<CatalogInspection>(async () => ({ models: [], quota: [], credits: null }));
  const world = await teamRunPortal(() => ({ mode: 'all' }), draft, inspect);
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    world.transport.mockImplementationOnce(async (url) => {
      expect(String(url)).toContain('/repos/me/disposable/labels');
      return Response.json([{ name: 'enhancement' }]);
    });
    documentation.index.mockResolvedValueOnce({ entries: [], cache: 'miss', durationMs: 1 });
    const drafted = await world.auth.portal.slices.issues.draftIssue!(
      world.principal, world.connection.id, { prompt: 'direct draft without signal' },
    );
    expect(drafted).toEqual({ title: 'Draft me/disposable', body: 'Labels:enhancement', labels: [] });

    // Second start() is a no-op, and synchronous stop() clears the pending hydration immediate.
    world.auth.start();
    world.auth.start();
    world.auth.stop();
    world.auth.start();
  } finally {
    info.mockRestore();
    documentation.index.mockReset();
    await world.close();
  }
});

it('hydrates run session costs inside the worker signal scope and logs hydration failures', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const runId = world.seed(17, 'github_managed');
    world.store.addSession({
      runId, pieceId: null, role: 'planner', workMode: 'github_managed', model: 'm1', reasoningEffort: null,
      sessionId: 'sess-hydrate-1', headSha: null, pendingTurnId: null,
    });
    const baseTransport = world.transport.getMockImplementation();
    world.transport.mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname === '/agents/repos/me/disposable/tasks/sess-hydrate-1') {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return Response.json({
          id: 'sess-hydrate-1', state: 'completed', creator: { id: 42 },
          sessions: [{ id: 'sess-hydrate-1', usage: { type: 'premium_requests', amount: 0.5 } }],
        });
      }
      return baseTransport ? baseTransport(url, init) : new Response('', { status: 404 });
    });
    const hydrateLogs = new InMemoryLogRecordExporter();
    logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: hydrateLogs })] }));
    world.auth.start();
    await vi.waitFor(() => expect(hydrateLogs.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'INFO',
      body: 'COST_HYDRATION_COMPLETED',
      attributes: expect.objectContaining({ selected: 1 }),
    })), { timeout: 3000 });
  } finally {
    logs.disable();
    await world.close();
  }

  const failing = await teamRunPortal(() => ({ mode: 'all' }));
  const failLogs = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: failLogs })] }));
  try {
    failing.auth.start();
    failing.data.close();
    await vi.waitFor(() => expect(failLogs.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'ERROR',
      body: 'OPERATION_FAILED',
      attributes: expect.objectContaining({ 'error.code': 'HYDRATION_FAILED' }),
    })), { timeout: 3000 });
  } finally {
    logs.disable();
    info.mockRestore();
    errors.mockRestore();
    await failing.close();
  }
});

it('guards issueCreateOptions and draftIssueField access, provider errors, and existing-issue edit fields', async () => {
  const fieldDraft = vi.fn<WorkItemFieldDrafter>(async (_token, ctx) => (
    ctx.field === 'labels' || ctx.field === 'assignees'
      ? { field: ctx.field, value: ['bug'] }
      : { field: ctx.field, value: `Drafted ${ctx.title}` }
  ) as DraftedIssueFieldDto);
  const world = await teamRunPortal(() => ({ mode: 'all' }), undefined, undefined, fieldDraft);
  try {
    const repo = world.auth.portal.slices.issues;
    // Non-array label response throws PROVIDER_ERROR; non-string entries are filtered out.
    world.transport.mockImplementationOnce(async () => Response.json({ not: 'an array' }));
    await expect(repo.issueCreateOptions!(world.principal, world.connection.id))
      .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    world.transport.mockImplementationOnce(async () => Response.json([{ name: 123 }, { name: 'bug' }]));
    const controller = new AbortController();
    await expect(repo.issueCreateOptions!(world.principal, world.connection.id, {}, controller.signal))
      .resolves.toEqual({ labels: ['bug'], hasMore: false });

    // Labels field draft without labelPage uses default page options.
    world.transport.mockImplementationOnce(async () => Response.json([{ name: 'bug' }]));
    await expect(repo.draftIssueField!(world.principal, world.connection.id, { field: 'labels', title: 'Hi' }, controller.signal))
      .resolves.toEqual({ field: 'labels', value: ['bug'] });

    // Unknown connection & unsupported assignees field without issueKey.
    await expect(repo.draftIssueField!(world.principal, 'missing', { field: 'title', title: 'Hi' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(repo.draftIssueField!(world.principal, world.connection.id, { field: 'assignees', title: 'Hi' }))
      .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

    // Existing issueKey: closed issue -> edit.available false -> CAPABILITY_UNAVAILABLE.
    world.transport
      .mockImplementationOnce(async () => Response.json({
        number: 5, title: 'Closed', state: 'closed', body: 'Old', user: { id: 42, login: 'me' },
        created_at: '2026-11-27T01:00:00Z', updated_at: '2026-11-27T01:00:00Z', assignees: [], labels: [],
      }))
      .mockImplementationOnce(async () => Response.json([]));
    await expect(repo.draftIssueField!(world.principal, world.connection.id, { field: 'description', issueKey: '5' }))
      .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

    // Existing open issueKey: hydrates title/body/labels/assignees from issue detail; assignees generation unavailable.
    const openGh = {
      number: 6, title: 'Open title', state: 'open', body: 'Open body', user: { id: 42, login: 'me' },
      created_at: '2026-11-27T01:00:00Z', updated_at: '2026-11-27T01:00:00Z',
      assignees: [{ id: 42, login: 'me' }], labels: [{ name: 'bug' }],
    };
    const baseImpl = world.transport.getMockImplementation();
    world.transport.mockImplementation(async (url, init) => {
      const href = String(url);
      if (href.includes('/issues/6/comments')) return Response.json([]);
      if (href.includes('/issues/6')) return Response.json(openGh);
      if (href.includes('/labels')) return Response.json([{ name: 'bug' }]);
      if (href.includes('/assignees')) return Response.json([{ id: 42, login: 'me' }]);
      return baseImpl ? baseImpl(url, init) : new Response('', { status: 404 });
    });
    await expect(repo.draftIssueField!(world.principal, world.connection.id, { field: 'description', issueKey: '6' }))
      .resolves.toEqual({ field: 'description', value: 'Drafted Open title' });
    await expect(repo.draftIssueField!(world.principal, world.connection.id, { field: 'assignees', issueKey: '6' }))
      .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    if (baseImpl) world.transport.mockImplementation(baseImpl);

    // Unverified and denied grant paths on issueCreateOptions and draftIssueField.
    world.data.prepare('UPDATE connection_access SET access_verified_at=0 WHERE connection_id=?').run(world.connection.id);
    await expect(repo.issueCreateOptions!(world.principal, world.connection.id))
      .rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
    await expect(repo.draftIssueField!(world.principal, world.connection.id, { field: 'labels', title: 'Hi' }))
      .rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });

    world.data.prepare('UPDATE connection_access SET denied_at=1 WHERE connection_id=?').run(world.connection.id);
    await expect(repo.issueCreateOptions!(world.principal, world.connection.id))
      .rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(repo.draftIssueField!(world.principal, world.connection.id, { field: 'title', title: 'Hi' }))
      .rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  } finally {
    await world.close();
  }
});

it('uploads visual evidence via ArtifactGitHubService with deterministic keys and commit-pinned raw URLs', async () => {
  const sha = 'a'.repeat(40);
  const putArtifact = vi.fn(async (_req, _connId, input: { repositoryPath: string }) => ({
    effect: { commitSha: sha, repositoryPath: input.repositoryPath },
    branch: {},
    connection: { target: { host: 'github.com', scope: 'me', name: 'disposable' } },
  }));
  const uploader = createArtifactVisualUploader({ putArtifact: putArtifact as never });
  const result = await uploader.upload({
    requesterId: 'u1', connectionId: 'c1', runId: 'run-1', key: 'visual:before:1',
    bytes: Buffer.from([1, 2, 3]), mimeType: 'image/png', displayName: 'before.png',
  });
  expect(putArtifact).toHaveBeenCalledOnce();
  expect(putArtifact.mock.calls[0]?.[2]).toMatchObject({
    scopeId: 'run:run-1', namespace: 'jobs', requestId: 'visual:before:1', mimeType: 'image/png', displayName: 'before.png',
  });
  expect(result.url).toMatch(new RegExp(`^https://github\\.com/me/disposable/raw/${sha}/jobs/run-1/visual-evidence/[0-9a-f]{32}\\.png$`));

  // Invalid commitSha rejects with PROVIDER_ERROR.
  putArtifact.mockResolvedValueOnce({
    effect: { commitSha: null as unknown as string, repositoryPath: 'jobs/run-1/visual-evidence/x.png' },
    branch: {},
    connection: { target: { host: 'github.com', scope: 'me', name: 'disposable' } },
  });
  await expect(uploader.upload({
    requesterId: 'u1', connectionId: 'c1', runId: 'run-1', key: 'visual:after:1',
    bytes: Buffer.from([1, 2, 3]), mimeType: 'image/webp', displayName: 'after.webp',
  })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('keeps read-only and empty repos connected on eager artifact init and returns 409 CAPABILITY_UNAVAILABLE on attachment upload', async () => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

  // 1. Read-only repo (403 on write while read succeeds) stays connected with MISSING_WRITE_PERMISSION.
  const readOnlyWorld = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, principal, transport, auth, data } = readOnlyWorld;
    data.prepare("UPDATE identities SET login='alice' WHERE user_id=? AND issuer LIKE 'portal:%'").run(principal.id);
    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, node_id: 'R_kgDO91', private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-alice') && method === 'GET') {
        return new Response('', { status: 404 });
      }
      if (url.pathname === '/repos/me/disposable/git/blobs' && method === 'POST') {
        return Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
      }
      return new Response('', { status: 404 });
    });

    auth.initializeArtifactBranch(principal, connection.id);
    await vi.waitFor(async () => {
      const conns = (await server.inject({ url: '/api/connections', headers })).json() as ConnectionsDto;
      expect(conns.items[0]?.state).toBe('connected');
      expect(conns.items[0]?.artifactBranch).toMatchObject({
        connectionId: connection.id,
        branchName: 'software-factory-artifacts-alice',
        ownerAlias: 'alice',
        state: 'unavailable',
        reasonCode: 'MISSING_WRITE_PERMISSION',
      });
    });
  } finally {
    await readOnlyWorld.close();
  }

  // 2. Empty repo (409 on git blob) stays connected with EMPTY_REPOSITORY and attachment upload returns 409 CAPABILITY_UNAVAILABLE.
  const emptyWorld = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, principal, transport, auth, data } = emptyWorld;
    data.prepare("UPDATE identities SET login='alice' WHERE user_id=? AND issuer LIKE 'portal:%'").run(principal.id);
    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, node_id: 'R_kgDO91', private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-alice') && method === 'GET') {
        return new Response('', { status: 404 });
      }
      if (url.pathname === '/repos/me/disposable/git/blobs' && method === 'POST') {
        return Response.json({ message: 'Git Repository is empty.' }, { status: 409 });
      }
      return new Response('', { status: 404 });
    });

    auth.initializeArtifactBranch(principal, connection.id);
    await vi.waitFor(async () => {
      const conns = (await server.inject({ url: '/api/connections', headers })).json() as ConnectionsDto;
      expect(conns.items[0]?.state).toBe('connected');
      expect(conns.items[0]?.artifactBranch).toMatchObject({
        connectionId: connection.id,
        state: 'unavailable',
        reasonCode: 'EMPTY_REPOSITORY',
      });
    });

    const upload = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/attachments`, headers,
      payload: {
        requestId: 'req-empty', batchId: 'batch-empty', displayName: 'screen.png',
        mimeType: 'image/png', contentBase64: image.toString('base64'),
      },
    });
    expect(upload.statusCode).toBe(409);
    expect(upload.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  } finally {
    await emptyWorld.close();
  }
});

it('recovers interrupted artifact rows on startup and drains pending post-connect initialization on close', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const { connection, principal, data, transport, auth } = world;
  data.prepare("UPDATE identities SET login='alice' WHERE user_id=? AND issuer LIKE 'portal:%'").run(principal.id);

  // Verify close() awaits pending post-connect initializeArtifactBranch before resolving.
  const gate = Promise.withResolvers<Response>();
  let fetched = false;
  transport.mockImplementationOnce(async () => {
    fetched = true;
    return gate.promise;
  });
  auth.initializeArtifactBranch(principal, connection.id);
  await vi.waitFor(() => expect(fetched).toBe(true));
  let closed = false;
  const closing = world.close().then(() => { closed = true; });
  await new Promise<void>((resolveTick) => setTimeout(resolveTick, 25));
  expect(closed).toBe(false);
  gate.resolve(new Response('', { status: 500 }));
  await closing;
  expect(closed).toBe(true);

  // Verify startup calls recoverInterrupted() on both artifact_branches and artifact_effects.
  const root = mkdtempSync(join(tmpdir(), 'factory-artifact-recovery-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  try {
    db.exec(`INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject,display_name,login) VALUES ('i1','u1','github','portal:github.com','42','Alice','alice');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url,name) VALUES ('r1','github','github.com','42','91','https://github.com/alice/repo','alice/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO artifact_branches (connection_id,user_id,host,owner_alias,branch_name,manifest_version,state,created_at,updated_at)
        VALUES ('c1','u1','github.com','alice','software-factory-artifacts-alice',1,'provisioning',1,1);
      INSERT INTO artifact_effects (id,user_id,connection_id,scope_id,namespace,operation,request_id,branch_name,repository_path,display_name,mime_type,size_bytes,content_digest,host,attempts,state,reserved_at,updated_at)
        VALUES ('11111111-1111-4111-8111-111111111111','u1','c1','c1','manifest','init_branch','req-1','software-factory-artifacts-alice','manifest.json','manifest.json','application/json',10,'${'a'.repeat(64)}','github.com',1,'in_flight',1,1);`);
    const vault = openCredentialVault(join(root, 'credentials.sqlite'), randomBytes(32));
    const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'app-id' }]);
    const recovered = createConfiguredPortal(db, { origin: 'https://factory.example', registry }, vault, randomBytes(32), vi.fn());
    try {
      expect(db.prepare("SELECT state, reason_code FROM artifact_branches WHERE connection_id='c1'").get())
        .toEqual({ state: 'needs_recovery', reason_code: 'PROVISIONING_UNCERTAIN' });
      expect(db.prepare("SELECT state FROM artifact_effects WHERE id='11111111-1111-4111-8111-111111111111'").get())
        .toEqual({ state: 'uncertain' });
    } finally {
      await recovered.close();
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true });
  }
});

it('serves artifact branch lifecycle routes (get, initialize, recheck, acknowledge-drift) and access guards through portal', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, principal, data, transport } = world;
    data.prepare("UPDATE identities SET login='alice' WHERE user_id=? AND issuer LIKE 'portal:%'").run(principal.id);

    // Unknown connection -> 404; uninitialized owned connection -> 200 null.
    expect((await server.inject({ url: '/api/connections/missing/artifacts/branch', headers })).statusCode).toBe(404);
    const initial = await server.inject({ url: `/api/connections/${connection.id}/artifacts/branch`, headers });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toBeNull();

    const commit1 = '1'.repeat(40);
    const commit2 = '2'.repeat(40);
    let headSha: string | null = null;
    let manifestBytes: Buffer | null = null;
    let manifestBlobSha: string | null = null;
    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, name: 'disposable', owner: { id: 42, login: 'me' }, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-alice') && method === 'GET') {
        if (headSha === null) return new Response('', { status: 404 });
        return Response.json({ object: { sha: headSha } });
      }
      if (url.pathname === '/repos/me/disposable/git/blobs' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { content: string };
        manifestBytes = Buffer.from(body.content, 'base64');
        manifestBlobSha = createHash('sha1').update(`blob ${manifestBytes.length}\0`).update(manifestBytes).digest('hex');
        return Response.json({ sha: manifestBlobSha }, { status: 201 });
      }
      if (url.pathname === '/repos/me/disposable/git/trees' && method === 'POST') {
        return Response.json({ sha: '3'.repeat(40) }, { status: 201 });
      }
      if (url.pathname === '/repos/me/disposable/git/commits' && method === 'POST') {
        return Response.json({ sha: commit1 }, { status: 201 });
      }
      if (url.pathname === '/repos/me/disposable/git/refs' && method === 'POST') {
        headSha = commit1;
        return Response.json({ object: { sha: headSha } }, { status: 201 });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/commits/') && method === 'GET') {
        const cSha = url.pathname.slice('/repos/me/disposable/git/commits/'.length);
        return Response.json({
          sha: cSha,
          tree: { sha: '3'.repeat(40) },
          parents: cSha === commit2 ? [{ sha: commit1 }] : [],
        });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${'3'.repeat(40)}` && method === 'GET') {
        return Response.json({
          sha: '3'.repeat(40),
          truncated: false,
          tree: manifestBlobSha ? [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha }] : [],
        });
      }
      if (url.pathname.endsWith('/contents/manifest.json') && method === 'GET' && manifestBlobSha) {
        return Response.json({ type: 'file', sha: manifestBlobSha });
      }
      if (manifestBlobSha && manifestBytes && url.pathname === `/repos/me/disposable/git/blobs/${manifestBlobSha}`) {
        return Response.json({
          sha: manifestBlobSha, size: manifestBytes.length, encoding: 'base64', content: manifestBytes.toString('base64'),
        });
      }
      return new Response('', { status: 404 });
    });

    // Recheck on missing branch is read-only (does not create a remote branch); Initialize provisions it.
    const recheckedMissing = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/artifacts/branch/recheck`, headers,
    });
    expect(recheckedMissing.statusCode).toBe(200);
    expect(recheckedMissing.json()).toMatchObject({
      connectionId: connection.id,
      branchName: 'software-factory-artifacts-alice',
      state: 'pending',
      lastFactoryCommitSha: null,
    });
    expect(headSha).toBeNull();

    const initialized = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/artifacts/branch/initialize`, headers,
    });
    expect(initialized.statusCode).toBe(200);
    expect(initialized.json()).toMatchObject({
      connectionId: connection.id,
      branchName: 'software-factory-artifacts-alice',
      state: 'ready',
      rootCommitSha: commit1,
      lastFactoryCommitSha: commit1,
    });

    // GET now returns the ready branch status.
    const fetched = await server.inject({ url: `/api/connections/${connection.id}/artifacts/branch`, headers });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json()).toMatchObject({ state: 'ready', lastFactoryCommitSha: commit1 });

    // External commit detected on recheck -> drifted; acknowledge-drift returns ready at commit2.
    headSha = commit2;
    const drifted = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/artifacts/branch/recheck`, headers,
    });
    expect(drifted.statusCode).toBe(200);
    expect(drifted.json()).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: commit2,
    });

    const acked = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/artifacts/branch/acknowledge-drift`, headers,
    });
    expect(acked.statusCode).toBe(200);
    expect(acked.json()).toMatchObject({
      state: 'ready',
      lastFactoryCommitSha: commit2,
      observedHeadSha: commit2,
    });

    // Branch deleted -> recheck detects BRANCH_DELETED -> initialize re-provisions with allowReinitAfterDelete.
    headSha = null;
    const deleted = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/artifacts/branch/recheck`, headers,
    });
    expect(deleted.json()).toMatchObject({ state: 'drifted', reasonCode: 'BRANCH_DELETED' });

    const reinit = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/artifacts/branch/initialize`, headers,
    });
    expect(reinit.statusCode).toBe(200);
    expect(reinit.json()).toMatchObject({ state: 'ready', lastFactoryCommitSha: commit1 });

    // Explicit sync on a pre-existing connection with no artifact_branches row calls ensureBranch via sync hook.
    data.prepare('DELETE FROM artifact_branches WHERE connection_id=?').run(connection.id);
    const baseTransport = transport.getMockImplementation()!;
    transport.mockImplementation(async (href, init) => {
      const path = new URL(String(href)).pathname;
      if (path === '/user/installations') {
        return Response.json({ installations: [{ id: 13, account: { id: 42 }, permissions: { issues: 'read', pull_requests: 'read' } }] });
      }
      if (path === '/user/installations/13/repositories') return Response.json({ repositories: [{ id: 91 }] });
      if (path === '/repositories/91/issues' || path === '/repositories/91/pulls') return Response.json([]);
      return baseTransport(href, init);
    });
    const syncAccepted = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/sync`, headers,
    });
    expect(syncAccepted.statusCode).toBe(202);
    world.auth.start();
    await vi.waitFor(async () => {
      const branch = (await server.inject({ url: `/api/connections/${connection.id}/artifacts/branch`, headers })).json();
      expect(branch).toMatchObject({ state: 'ready', lastFactoryCommitSha: commit1 });
    }, { timeout: 3000 });
    world.auth.stop();

    // Unverified and denied grant paths on artifact branch operations.
    data.prepare('UPDATE connection_access SET access_verified_at=0 WHERE connection_id=?').run(connection.id);
    expect((await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/artifacts/branch/recheck`, headers,
    })).statusCode).toBe(503);
    data.prepare('UPDATE connection_access SET denied_at=1 WHERE connection_id=?').run(connection.id);
    expect((await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/artifacts/branch/recheck`, headers,
    })).statusCode).toBe(403);
  } finally {
    await world.close();
  }
});

it('exposes jobs port and getArtifactBranchDrift on portal and runs startup recovery, 30s tick, and clean shutdown', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { auth, connection, principal, data, transport } = world;
    const jobs = auth.portal.slices.jobs;
    expect(jobs).toBeDefined();
    expect(auth.portal.slices.artifacts?.getDrift).toBeDefined();

    // Lists connected repository before artifact branch is initialized.
    const listed = await jobs!.list(principal);
    expect(listed.items).toEqual([]);
    expect(listed.repositories).toHaveLength(1);
    expect(listed.repositories[0]).toMatchObject({
      connectionId: connection.id,
      provider: 'github',
      artifactBranch: null,
    });

    // getArtifactBranchDrift throws NOT_FOUND when no artifact branch row exists yet.
    await expect(
      auth.portal.slices.artifacts!.getDrift!(principal, connection.id),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const headSha = '1'.repeat(40);
    // Seed a ready artifact branch row + cached job to verify drift diff, runNow adapters, recovery, and 30s tick.
    data.prepare(
      `INSERT INTO artifact_branches (
        connection_id, user_id, host, owner_alias, branch_name,
        state, root_commit_sha, last_factory_commit_sha, observed_head_sha, last_verified_at,
        created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'alice', 'software-factory-artifacts-alice',
        'ready', ?, ?, ?, 1, 1, 1)`,
    ).run(connection.id, principal.id, headSha, headSha, headSha);

    const drift = await auth.portal.slices.artifacts!.getDrift!(principal, connection.id);
    expect(drift).toEqual({
      baseSha: headSha,
      headSha,
      files: [],
      valid: true,
      totalFiles: 0,
      offset: 0,
      limit: 50,
      hasMore: false,
      truncated: false,
      omittedCount: 0,
    });

    // Seed branch sync + a factory_managed job so runNow exercises resolveRepository and resolveCopilotToken.
    data.prepare(
      `INSERT INTO job_branch_sync (connection_id, user_id, synced_head_sha, last_synced_at, sync_error_code)
       VALUES (?, ?, ?, 1, NULL)`,
    ).run(connection.id, principal.id, headSha);
    data.prepare(
      `INSERT INTO job_records (
        connection_id, user_id, job_id, blob_sha, name, description, status, current_version,
        cron, timezone, target_branch, model, reasoning_effort, runtime,
        output_policy, created_at, updated_at, deleted_at
      ) VALUES (?, ?, 'portal-job', ?, 'Portal Job', 'Test job', 'paused', 1,
        '0 9 * * *', 'UTC', 'main', 'claude-sonnet-4.5', 'medium', 'factory_managed',
        'draft_issues', 1796860800000, 1796860800000, NULL)`,
    ).run(connection.id, principal.id, 'a'.repeat(40));

    transport.mockImplementation(async (href) => {
      const url = new URL(String(href));
      if (url.pathname === '/repos/me/disposable') {
        return Response.json({ id: 91, name: 'disposable', owner: { id: 42, login: 'me' }, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-alice')) {
        return Response.json({ object: { sha: headSha } });
      }
      return new Response('', { status: 404 });
    });

    // Exercises resolveRepository + resolveCopilotToken through runNow (missing v1 fails closed with JOB_INVALID_YAML).
    await expect(
      jobs!.runNow(principal, connection.id, 'portal-job', { requestId: 'req-portal-1' }),
    ).rejects.toMatchObject({ code: 'JOB_INVALID_YAML' });

    // Verify start() schedules non-blocking recovery + 30s tick interval and drains cleanly on close().
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      auth.start();
      auth.start();
      await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(30_000);
      await new Promise((resolve) => setImmediate(resolve));
      auth.stop();
      auth.stop();
    } finally {
      vi.useRealTimers();
    }
  } finally {
    await world.close();
  }
});

it('resolves the claimed management_owner instead of an earlier legacy user row for jobs background workers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-portal-owner-resolve-'));
  const data = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  const registry = createRegistry([{
    hostname: 'github.com', label: 'GitHub', deviceClientId: 'staging-app', copilotEnabled: true,
  }]);
  const vaultKey = randomBytes(32);
  const openVault = () => openCredentialVault(join(root, 'credentials.sqlite'), Buffer.from(vaultKey));
  const requestedRepos: string[] = [];
  const transport = vi.fn<typeof fetch>(async (href) => {
    const url = new URL(String(href));
    if (url.pathname.startsWith('/repos/')) requestedRepos.push(url.pathname);
    return new Response('', { status: 503 });
  });
  const auth = createConfiguredPortal(data, { origin, registry }, openVault(), randomBytes(32), transport);
  try {
    const { identity } = auth;
    const tokens = (tag: string) => ({ accessToken: `ghu_${tag}`, refreshToken: null, expiresAt: null });

    // 1. Seed an earlier pre-claim / legacy user row with its own connected repo.
    const preLegacy = identity.csrf(undefined).sessionId!;
    const legacySignIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, preLegacy, null);
    const legacySession = identity.persistAuthorization(preLegacy, legacySignIn.pending, legacySignIn.registration, {
      subject: '10', label: 'legacy', avatarUrl: null, tokens: tokens('legacy_portal'),
    }).sessionId!;
    const legacyPrincipal = identity.resolveRequester(legacySession)!;
    const legacyRepoUrl = 'https://github.com/legacy/old-repo';
    const legacyConnSel = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl: legacyRepoUrl }, legacySession, legacyPrincipal);
    identity.persistAuthorization(legacySession, legacyConnSel.pending, legacyConnSel.registration, {
      subject: '10', label: 'legacy', avatarUrl: null, tokens: tokens('legacy_repo'),
      repo: { id: '100', scope: '10', name: 'old-repo', host: 'github.com', url: legacyRepoUrl },
    });
    const legacyConn = identity.connections(legacyPrincipal).items[0]!;

    // 2. Seed a later user and claim them as management_owner.
    const preOwner = identity.csrf(undefined).sessionId!;
    const ownerSignIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, preOwner, null);
    const ownerSession = identity.persistAuthorization(preOwner, ownerSignIn.pending, ownerSignIn.registration, {
      subject: '42', label: 'owner', avatarUrl: null, tokens: tokens('owner_portal'),
    }).sessionId!;
    const ownerPrincipal = identity.resolveRequester(ownerSession)!;
    const ownerRepoUrl = 'https://github.com/owner/active-repo';
    const ownerConnSel = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl: ownerRepoUrl }, ownerSession, ownerPrincipal);
    identity.persistAuthorization(ownerSession, ownerConnSel.pending, ownerConnSel.registration, {
      subject: '42', label: 'owner', avatarUrl: null, tokens: tokens('owner_repo'),
      repo: { id: '200', scope: '42', name: 'active-repo', host: 'github.com', url: ownerRepoUrl },
    });
    const ownerConn = identity.connections(ownerPrincipal).items[0]!;
    data.prepare("INSERT INTO management_owner (singleton, provider, host, subject, registration_id) VALUES (1, 'github', 'github.com', '42', ?)")
      .run(ownerSignIn.registration.binding);

    // Force both connections stale so checkAccess during background recovery clearly reveals which user was resolved.
    const staleAt = Date.now() - 20 * 60_000;
    data.prepare('UPDATE connection_access SET access_verified_at=? WHERE connection_id IN (?, ?)').run(staleAt, legacyConn.id, ownerConn.id);

    auth.start();
    await vi.waitFor(() => {
      expect(requestedRepos).toContain('/repos/owner/active-repo');
    });
    expect(requestedRepos).not.toContain('/repos/legacy/old-repo');
    auth.stop();

    // 3. When management_owner's portal grant is revoked, resolver returns null and NEVER falls back to legacy user.
    requestedRepos.length = 0;
    data.prepare("UPDATE delegated_grants SET revoked_at=1 WHERE user_id=? AND purpose='portal'").run(ownerPrincipal.id);
    const authRevoked = createConfiguredPortal(data, { origin, registry }, openVault(), randomBytes(32), transport);
    try {
      authRevoked.start();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(requestedRepos).toEqual([]);
    } finally {
      await authRevoked.close();
    }

    // 4. Without a management_owner and with >1 users, a single active portal grant disambiguates;
    //    when 2 active portal grants exist, resolver returns null instead of guessing.
    data.prepare('DELETE FROM management_owner').run();
    const authSingleActiveGrant = createConfiguredPortal(data, { origin, registry }, openVault(), randomBytes(32), transport);
    try {
      authSingleActiveGrant.start();
      await vi.waitFor(() => {
        expect(requestedRepos).toContain('/repos/legacy/old-repo');
      });
      expect(requestedRepos).not.toContain('/repos/owner/active-repo');
    } finally {
      await authSingleActiveGrant.close();
    }

    data.prepare("UPDATE delegated_grants SET revoked_at=NULL WHERE user_id=? AND purpose='portal'").run(ownerPrincipal.id);
    requestedRepos.length = 0;
    const authAmbiguous = createConfiguredPortal(data, { origin, registry }, openVault(), randomBytes(32), transport);
    try {
      authAmbiguous.start();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(requestedRepos).toEqual([]);
    } finally {
      await authAmbiguous.close();
    }
  } finally {
    await auth.close();
    data.close();
    rmSync(root, { recursive: true });
  }
});

it('refreshes stale repository access via throttled checkAccess before startup recovery and scheduled job ticks', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { auth, connection, principal, data, transport } = world;
    let verifyCalls = 0;
    const headSha = '1'.repeat(40);
    data.prepare(
      `INSERT INTO artifact_branches (
        connection_id, user_id, host, owner_alias, branch_name,
        state, root_commit_sha, last_factory_commit_sha, observed_head_sha, last_verified_at,
        created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'alice', 'software-factory-artifacts-alice',
        'ready', ?, ?, ?, 1, 1, 1)`,
    ).run(connection.id, principal.id, headSha, headSha, headSha);

    transport.mockImplementation(async (href) => {
      const url = new URL(String(href));
      if (url.pathname === '/repos/me/disposable') {
        verifyCalls += 1;
        return Response.json({ id: 91, name: 'disposable', owner: { id: 42, login: 'me' }, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname === '/user/installations') {
        return Response.json({ installations: [{ id: 13, account: { id: 42 }, permissions: { issues: 'read', pull_requests: 'read' } }] });
      }
      if (url.pathname === '/user/installations/13/repositories') {
        return Response.json({ repositories: [{ id: 91 }] });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-alice')) {
        return Response.json({ object: { sha: headSha } });
      }
      return new Response('', { status: 404 });
    });

    // Make the connection unverified (> 15 minutes stale) before startup.
    const staleAt = Date.now() - 20 * 60_000;
    data.prepare('UPDATE connection_access SET access_verified_at=? WHERE connection_id=?').run(staleAt, connection.id);
    expect(auth.identity.readGrant(connection.id, principal)).toBe('unverified');

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      auth.start();
      // Startup recovery refreshes stale access via checkAccess first.
      await vi.waitFor(() => {
        expect(auth.identity.readGrant(connection.id, principal)).toBe('valid');
      });
      expect(verifyCalls).toBeGreaterThanOrEqual(1);

      // Expire access again (> 15 minutes stale) and advance the 30s jobs tick interval.
      const callsBeforeTick = verifyCalls;
      data.prepare('UPDATE connection_access SET access_verified_at=? WHERE connection_id=?').run(staleAt, connection.id);
      expect(auth.identity.readGrant(connection.id, principal)).toBe('unverified');

      vi.advanceTimersByTime(30_000);
      await vi.waitFor(() => {
        expect(auth.identity.readGrant(connection.id, principal)).toBe('valid');
      });
      expect(verifyCalls).toBeGreaterThan(callsBeforeTick);

      // Stopping while an access refresh is in flight skips the follow-up job task cleanly.
      const gate = Promise.withResolvers<Response>();
      const baseTransport = transport.getMockImplementation()!;
      transport.mockImplementationOnce(async () => gate.promise);
      data.prepare('UPDATE connection_access SET access_verified_at=? WHERE connection_id=?').run(staleAt, connection.id);
      vi.advanceTimersByTime(30_000);
      await vi.waitFor(() => expect(transport.mock.calls.length).toBeGreaterThan(0));
      auth.stop();
      gate.reject(new Error('aborted'));
      transport.mockImplementation(baseTransport);
    } finally {
      vi.useRealTimers();
    }
  } finally {
    await world.close();
  }
});

it('passes targetBranch as ref into documentation.index from jobs readDocumentation', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { auth, connection, principal, data, transport } = world;
    const headSha = '1'.repeat(40);
    const commitSha = '2'.repeat(40);
    const treeSha = '3'.repeat(40);

    data.prepare(
      `INSERT INTO artifact_branches (
        connection_id, user_id, host, owner_alias, branch_name,
        state, root_commit_sha, last_factory_commit_sha, observed_head_sha, last_verified_at,
        created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'alice', 'software-factory-artifacts-alice',
        'ready', ?, ?, ?, 1, 1, 1)`,
    ).run(connection.id, principal.id, headSha, headSha, headSha);
    data.prepare(
      `INSERT INTO job_branch_sync (connection_id, user_id, synced_head_sha, last_synced_at, sync_error_code)
       VALUES (?, ?, ?, 1, NULL)`,
    ).run(connection.id, principal.id, headSha);
    data.prepare(
      `INSERT INTO job_records (
        connection_id, user_id, job_id, blob_sha, name, description, status, current_version,
        cron, timezone, target_branch, model, reasoning_effort, runtime,
        output_policy, created_at, updated_at, deleted_at
      ) VALUES (?, ?, 'docs-branch-job', ?, 'Docs Branch Job', 'Check release docs', 'active', 1,
        '0 9 * * *', 'UTC', 'release/v2', 'claude-sonnet-4.5', 'medium', 'factory_managed',
        'report_only', 1796860800000, 1796860800000, NULL)`,
    ).run(connection.id, principal.id, 'a'.repeat(40));
    data.prepare(
      `INSERT INTO job_versions (
        connection_id, job_id, version, blob_sha, saved_at, note, cron, timezone, target_branch, model, reasoning_effort,
        runtime, output_policy, instructions
      ) VALUES (?, 'docs-branch-job', 1, ?, 1796860800000, '', '0 9 * * *', 'UTC', 'release/v2', 'claude-sonnet-4.5', 'medium',
        'factory_managed', 'report_only', 'Review docs on release/v2.')`,
    ).run(connection.id, 'b'.repeat(40));

    let currentHeadSha = headSha;
    const blobsByPath = new Map<string, { sha: string; bytes: Buffer }>();
    const blobsBySha = new Map<string, Buffer>();
    const docsCalled = Promise.withResolvers<void>();
    documentation.index.mockClear();
    documentation.index.mockImplementation(async () => {
      docsCalled.resolve();
      return { entries: [], cache: 'miss', durationMs: 1 };
    });

    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({
          id: 91, full_name: 'me/disposable', name: 'disposable',
          owner: { id: 42, login: 'me' }, private: true, default_branch: 'main', permissions: { push: true },
        });
      }
      if (url.pathname === '/graphql' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          variables?: { input?: { fileChanges?: { additions?: Array<{ path: string; contents: string }> } } };
        };
        for (const addition of body.variables?.input?.fileChanges?.additions ?? []) {
          const bytes = Buffer.from(addition.contents, 'base64');
          const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
          blobsByPath.set(addition.path, { sha, bytes });
          blobsBySha.set(sha, bytes);
        }
        currentHeadSha = commitSha;
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: commitSha } } } });
      }
      if (url.pathname.startsWith('/repos/me/disposable/contents/') && method === 'GET') {
        const filePath = decodeURIComponent(url.pathname.slice('/repos/me/disposable/contents/'.length));
        const entry = blobsByPath.get(filePath);
        if (entry) return Response.json({ type: 'file', sha: entry.sha });
        return new Response('', { status: 404 });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/blobs/') && method === 'GET') {
        const sha = url.pathname.slice('/repos/me/disposable/git/blobs/'.length);
        const bytes = blobsBySha.get(sha);
        if (bytes) {
          return Response.json({ sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') });
        }
        return new Response('', { status: 404 });
      }
      if (url.pathname === '/repos/me/disposable/branches/release%2Fv2' && method === 'GET') {
        return Response.json({ commit: { sha: commitSha } });
      }
      if (url.pathname === '/repos/me/disposable/pulls' || url.pathname === '/repos/me/disposable/issues' ||
        url.pathname === '/repos/me/disposable/commits' || url.pathname === '/repos/me/disposable/labels') {
        return Response.json([]);
      }
      if (url.pathname === '/repos/me/disposable/actions/runs') {
        return Response.json({ workflow_runs: [] });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-alice') && method === 'GET') {
        return Response.json({ object: { sha: currentHeadSha } });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/commits/') && method === 'GET') {
        return Response.json({ sha: currentHeadSha, tree: { sha: treeSha }, parents: [] });
      }
      return new Response('', { status: 404 });
    });

    await auth.portal.slices.jobs!.runNow(principal, connection.id, 'docs-branch-job', { requestId: 'req-docs-branch-1' });
    await docsCalled.promise;
    expect(documentation.index).toHaveBeenCalledWith(
      {
        connectionId: connection.id,
        repositoryId: '91',
        host: 'github.com',
        ref: 'release/v2',
      },
      expect.any(String),
      expect.any(AbortSignal),
    );
  } finally {
    await world.close();
  }
});

it('reconciles an expired publishing job draft via portal findIssueByMarker without creating a duplicate issue', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { auth, connection, principal, data, transport } = world;
    const headSha = '1'.repeat(40);
    const nextCommitSha = '2'.repeat(40);
    const treeSha = '3'.repeat(40);
    const marker = '<!-- software-factory:job-draft:portal-reconcile:sched-20261210T0730Z:draft-1 -->';

    const jobYaml = Buffer.from([
      'schemaVersion: 1',
      'kind: software-factory-job',
      'id: portal-reconcile',
      'name: Portal Reconcile',
      'description: Reconcile draft via marker',
      'status: active',
      'currentVersion: 1',
      'createdAt: 2026-12-10T00:00:00.000Z',
      'updatedAt: 2026-12-10T00:00:00.000Z',
      'deletedAt: null',
      'contract:',
      '  cron: "0 9 * * *"',
      '  timezone: UTC',
      '  targetBranch: main',
      '  model: claude-sonnet-4.5',
      '  reasoningEffort: medium',
      '  runtime: factory_managed',
      '  skills: []',
      '  mcpServers: []',
      '  outputPolicy: draft_issues',
      '',
    ].join('\n'), 'utf8');
    const versionYaml = Buffer.from([
      'schemaVersion: 1',
      'kind: software-factory-job-version',
      'jobId: portal-reconcile',
      'version: 1',
      'savedAt: 2026-12-10T00:00:00.000Z',
      'note: Initial',
      'contractSnapshot:',
      '  cron: "0 9 * * *"',
      '  timezone: UTC',
      '  targetBranch: main',
      '  model: claude-sonnet-4.5',
      '  reasoningEffort: medium',
      '  runtime: factory_managed',
      '  skills: []',
      '  mcpServers: []',
      '  outputPolicy: draft_issues',
      'instructions: Check issues.',
      '',
    ].join('\n'), 'utf8');
    const runYaml = Buffer.from([
      'schemaVersion: 1',
      'kind: software-factory-job-run',
      'jobId: portal-reconcile',
      'runKey: sched-20261210T0730Z',
      'runNumber: 1',
      'trigger: schedule',
      'scheduledSlot: 2026-12-10T07:30:00.000Z',
      'version: 1',
      'claimedByInstanceId: inst-remote-a',
      'leaseExpiresAt: 2026-12-10T08:15:00.000Z',
      'startedAt: 2026-12-10T07:30:00.000Z',
      'finishedAt: 2026-12-10T07:31:00.000Z',
      'durationSec: 60',
      'runtime: factory_managed',
      'model: claude-sonnet-4.5',
      'reasoningEffort: medium',
      'outputPolicy: draft_issues',
      'credits: 0.4',
      'outcome: needs_decision',
      'summary: Staged 1 draft',
      'errorDetail: null',
      'externalRef: null',
      'inputSnapshot: null',
      'output: null',
      'drafts:',
      '  - id: draft-1',
      '    kind: issue',
      '    title: Reconcile me',
      '    summary: Summary',
      '    body: Details',
      '    labels: []',
      '    status: publishing',
      '    publishedAt: null',
      '    publishedUrl: null',
      '    publishedNumber: null',
      '    publishClaimedBy: inst-remote-a',
      '    publishClaimExpiresAt: 2020-01-01T00:00:00.000Z',
      '',
    ].join('\n'), 'utf8');

    const blobsByPath = new Map<string, { sha: string; bytes: Buffer }>();
    const blobsBySha = new Map<string, Buffer>();
    for (const [p, bytes] of [
      ['jobs/portal-reconcile/job.yaml', jobYaml],
      ['jobs/portal-reconcile/versions/v1.yaml', versionYaml],
      ['jobs/portal-reconcile/runs/sched-20261210T0730Z.yaml', runYaml],
    ] as const) {
      const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      blobsByPath.set(p, { sha, bytes });
      blobsBySha.set(sha, bytes);
    }

    data.prepare(
      `INSERT INTO artifact_branches (
        connection_id, user_id, host, owner_alias, branch_name,
        state, root_commit_sha, last_factory_commit_sha, observed_head_sha, last_verified_at,
        created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'alice', 'software-factory-artifacts-alice',
        'ready', ?, ?, ?, 1, 1, 1)`,
    ).run(connection.id, principal.id, headSha, headSha, headSha);

    let currentHeadSha = headSha;
    let createIssueCalls = 0;

    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/user' && method === 'GET') {
        return Response.json({ id: 42, login: 'me' });
      }
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({
          id: 91,
          name: 'disposable',
          owner: { id: 42, login: 'me' },
          private: true,
          default_branch: 'main',
          permissions: { push: true },
        });
      }
      if (url.pathname === '/repos/me/disposable/issues' && method === 'POST') {
        createIssueCalls += 1;
        return new Response('', { status: 500 });
      }
      if (url.pathname === '/repos/me/disposable/issues' && method === 'GET') {
        return Response.json([
          {
            number: 888,
            id: 1888,
            html_url: 'https://github.com/me/disposable/issues/888',
            body: `Details\n\n${marker}`,
          },
        ]);
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-alice') && method === 'GET') {
        return Response.json({ object: { sha: currentHeadSha } });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/commits/') && method === 'GET') {
        return Response.json({ sha: currentHeadSha, tree: { sha: treeSha }, parents: [] });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/trees/') && method === 'GET') {
        return Response.json({
          sha: treeSha,
          truncated: false,
          tree: [...blobsByPath.entries()].map(([path, entry]) => ({
            path,
            type: 'blob',
            sha: entry.sha,
            size: entry.bytes.byteLength,
          })),
        });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/blobs/') && method === 'GET') {
        const sha = url.pathname.slice('/repos/me/disposable/git/blobs/'.length);
        const bytes = blobsBySha.get(sha);
        if (bytes) {
          return Response.json({ sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') });
        }
        return new Response('', { status: 404 });
      }
      if (url.pathname === '/graphql' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          variables?: { input?: { fileChanges?: { additions?: Array<{ path: string; contents: string }> } } };
        };
        for (const addition of body.variables?.input?.fileChanges?.additions ?? []) {
          const bytes = Buffer.from(addition.contents, 'base64');
          const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
          blobsByPath.set(addition.path, { sha, bytes });
          blobsBySha.set(sha, bytes);
        }
        currentHeadSha = nextCommitSha;
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: nextCommitSha } } } });
      }
      if (url.pathname.startsWith('/repos/me/disposable/contents/') && method === 'GET') {
        const filePath = decodeURIComponent(url.pathname.slice('/repos/me/disposable/contents/'.length));
        const entry = blobsByPath.get(filePath);
        if (entry) return Response.json({ type: 'file', sha: entry.sha });
        return new Response('', { status: 404 });
      }
      return new Response('', { status: 404 });
    });

    const published = await auth.portal.slices.jobs!.publishDraft(
      principal,
      connection.id,
      'portal-reconcile',
      'sched-20261210T0730Z',
      'draft-1',
      { requestId: 'req-portal-reconcile-1' },
    );

    expect(createIssueCalls).toBe(0);
    expect(published.executions[0]?.outcome).toBe('succeeded');
    expect(published.executions[0]?.drafts[0]).toMatchObject({
      id: 'draft-1',
      status: 'published',
      publishedNumber: 888,
      publishedUrl: 'https://github.com/me/disposable/issues/888',
    });
  } finally {
    await world.close();
  }
});

it('records createdInFactory provenance when creating an issue via POST /api/connections/:id/issues and preserves it across snapshot refreshes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-issue-provenance-'));
  const data = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<main>Portal</main>');
  const registry = createRegistry([{
    hostname: 'github.com', label: 'GitHub', deviceClientId: 'staging-app', copilotEnabled: false,
  }]);
  const ownerId = '42';
  const repoId = '91';
  const repoUrl = 'https://github.com/me/widgets';
  const transport = vi.fn<typeof fetch>(async (url, init) => {
    const parsed = new URL(String(url));
    const method = init?.method ?? 'GET';
    if (parsed.pathname === '/user/installations') {
      return Response.json({ installations: [{ id: 13, account: { id: 42 }, permissions: { issues: 'write', pull_requests: 'read' } }] });
    }
    if (parsed.pathname === '/user/installations/13/repositories') {
      return Response.json({ repositories: [{ id: 91 }] });
    }
    if (parsed.pathname === '/repos/me/widgets' && method === 'GET') {
      return Response.json({ id: 91, name: 'widgets', owner: { id: 42, login: 'me' }, permissions: { push: true } });
    }
    if (parsed.pathname === '/repos/me/widgets/issues' && method === 'POST') {
      return Response.json({
        number: 42,
        title: 'Created in Software Factory',
        body: 'Body text',
        html_url: 'https://github.com/me/widgets/issues/42',
        created_at: '2026-12-10T10:00:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        user: { id: 42, login: 'me' },
        assignees: [],
      }, { status: 201 });
    }
    if (parsed.pathname === '/repositories/91/issues' && method === 'GET') {
      return Response.json([
        {
          number: 42, state: 'open', title: 'Created in Software Factory',
          html_url: 'https://github.com/me/widgets/issues/42',
          user: { id: 42, login: 'me' }, assignees: [],
          created_at: '2026-12-10T10:00:00.000Z', updated_at: '2026-12-10T10:00:00.000Z',
        },
        {
          number: 43, state: 'open', title: 'Created directly on GitHub',
          html_url: 'https://github.com/me/widgets/issues/43',
          user: { id: 42, login: 'me' }, assignees: [],
          created_at: '2026-12-10T09:00:00.000Z', updated_at: '2026-12-10T09:00:00.000Z',
        },
      ]);
    }
    if (parsed.pathname === '/repositories/91/pulls' && method === 'GET') {
      return Response.json([]);
    }
    return new Response(null, { status: 404 });
  });

  const auth = createConfiguredPortal(
    data,
    { origin, registry },
    openCredentialVault(join(root, 'credentials.sqlite'), randomBytes(32)),
    randomBytes(32),
    transport,
  );
  const server = await buildApp({
    db: data, staticRoot: root, build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null }, portal: auth.portal,
  });
  try {
    const identity = auth.identity;
    const pre = identity.csrf(undefined).sessionId!;
    const person = (purpose: string) => ({
      subject: ownerId, label: 'me', avatarUrl: null,
      tokens: { accessToken: `ghu_${purpose}`, refreshToken: null, expiresAt: null },
    });
    const signIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
    const signed = identity.persistAuthorization(pre, signIn.pending, signIn.registration, person('portal')).sessionId!;
    const principal = identity.resolveRequester(signed)!;
    const connect = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl: repoUrl }, signed, principal);
    identity.persistAuthorization(signed, connect.pending, connect.registration, {
      ...person('repository'), repo: { id: repoId, scope: ownerId, name: 'widgets', host: 'github.com', url: repoUrl },
    });
    const connection = identity.connections(principal).items[0]!;
    const headers = { origin, cookie: `factory_session=${signed}`, 'x-csrf-token': identity.csrf(signed).csrfToken };

    const created = await server.inject({
      method: 'POST',
      url: `/api/connections/${connection.id}/issues`,
      headers,
      payload: { title: 'Created in Software Factory', body: 'Body text' },
    });
    expect(created.statusCode).toBe(201);
    expect((created.json() as IssueCreatedDto).issue.createdInFactory).toBe(true);

    // Seed a ready artifact branch row to verify pendingMetadataCount surfaces on branch status & connections.
    data.prepare(`INSERT INTO artifact_branches
      (connection_id, user_id, host, owner_alias, branch_name, manifest_version, state,
       last_factory_commit_sha, observed_head_sha, created_at, updated_at)
      VALUES (?, ?, 'github.com', 'me', 'software-factory-artifacts-me', 2, 'ready', ?, ?, 1000, 1000)`)
      .run(connection.id, principal.id, 'a'.repeat(40), 'a'.repeat(40));
    const branchRes = await server.inject({
      url: `/api/connections/${connection.id}/artifacts/branch`,
      headers,
    });
    expect(branchRes.statusCode).toBe(200);
    expect(branchRes.json()).toMatchObject({ pendingMetadataCount: 1 });
    const connsRes = await server.inject({ url: '/api/connections', headers });
    expect((connsRes.json() as ConnectionsDto).items[0]?.artifactBranch).toMatchObject({ pendingMetadataCount: 1 });

    // Run background sync to populate snapshots from GitHub API (which has no createdInFactory flag).
    auth.start();
    await vi.waitFor(async () => {
      const listRes = await server.inject({ url: `/api/connections/${connection.id}/issues?state=open`, headers });
      expect(listRes.statusCode).toBe(200);
      const list = listRes.json() as IssuesSnapshotDto;
      expect(list.freshness).toBe('current');
      const issue42 = list.items?.find((item) => item.key === '42');
      const issue43 = list.items?.find((item) => item.key === '43');
      expect(issue42?.createdInFactory).toBe(true);
      expect(issue43?.createdInFactory).toBeUndefined();
    }, { timeout: 3000 });
    auth.stop();
  } finally {
    await server.close();
    await auth.close();
    data.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('does not block acknowledgeArtifactBranchDrift on remote hydration and tracks background hydration under workerSignal', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, transport, principal, data, auth } = world;
    data.prepare("UPDATE identities SET login='alice' WHERE user_id=? AND issuer LIKE 'portal:%'").run(principal.id);
    const commit1 = '1'.repeat(40);
    const commit2 = '2'.repeat(40);
    const treeSha = '3'.repeat(40);
    const manifestBytes = Buffer.from(`${JSON.stringify(buildArtifactManifest({
      ownerAlias: 'alice', provider: 'github', repositoryId: '91', createdAt: '2026-12-09T00:00:00.000Z',
    }), null, 2)}\n`, 'utf8');
    const manifestBlobSha = createHash('sha1').update(`blob ${manifestBytes.length}\0`).update(manifestBytes).digest('hex');
    const workItemBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      kind: 'software-factory-work-item',
      provider: 'github',
      repositoryId: '91',
      workItemKey: '77',
      issueUrl: 'https://github.com/me/disposable/issues/77',
      title: 'Hydrated in background',
      createdInFactory: true,
      origin: 'composer',
      createdAt: '2026-12-10T10:00:00.000Z',
      updatedAt: '2026-12-10T10:00:00.000Z',
      createdBy: { ownerAlias: 'alice', deviceId: 'dev-remote', deviceName: 'Remote' },
      attachments: [],
      runs: [],
    }), 'utf8');
    const workItemBlobSha = createHash('sha1').update(`blob ${workItemBytes.length}\0`).update(workItemBytes).digest('hex');

    data.prepare(`INSERT INTO artifact_branches
      (connection_id, user_id, host, owner_alias, branch_name, manifest_version, state, reason_code,
       root_commit_sha, last_factory_commit_sha, observed_head_sha, created_at, updated_at)
      VALUES (?, ?, 'github.com', 'alice', 'software-factory-artifacts-alice', 2, 'drifted', 'EXTERNAL_COMMITS_DETECTED',
       ?, ?, ?, 1000, 1000)`)
      .run(connection.id, principal.id, commit1, commit1, commit2);

    let releaseTreeFetch!: () => void;
    const treeBlocked = new Promise<void>((resolve) => { releaseTreeFetch = resolve; });
    let treeSignal: AbortSignal | null | undefined;
    let treeStarted!: () => void;
    const treeFetchStarted = new Promise<void>((resolve) => { treeStarted = resolve; });

    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-alice') && method === 'GET') {
        return Response.json({ object: { sha: commit2 } });
      }
      if (url.pathname === `/repos/me/disposable/git/commits/${commit2}` && method === 'GET') {
        return Response.json({ sha: commit2, tree: { sha: treeSha }, parents: [{ sha: commit1 }] });
      }
      if (url.pathname.endsWith('/contents/manifest.json') && method === 'GET') {
        return Response.json({ type: 'file', sha: manifestBlobSha });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${treeSha}` && method === 'GET') {
        return Response.json({
          sha: treeSha,
          truncated: false,
          tree: [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha }],
        });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${commit2}` && url.searchParams.get('recursive') === '1' && method === 'GET') {
        treeSignal = init?.signal;
        treeStarted();
        await treeBlocked;
        return Response.json({
          sha: treeSha,
          truncated: false,
          tree: [
            { path: 'manifest.json', type: 'blob', sha: manifestBlobSha, size: manifestBytes.length },
            { path: 'work-items/77.json', type: 'blob', sha: workItemBlobSha, size: workItemBytes.length },
          ],
        });
      }
      if (url.pathname === `/repos/me/disposable/git/blobs/${manifestBlobSha}` && method === 'GET') {
        return Response.json({
          sha: manifestBlobSha, size: manifestBytes.length, encoding: 'base64', content: manifestBytes.toString('base64'),
        });
      }
      if (url.pathname === `/repos/me/disposable/git/blobs/${workItemBlobSha}` && method === 'GET') {
        return Response.json({
          sha: workItemBlobSha, size: workItemBytes.length, encoding: 'base64', content: workItemBytes.toString('base64'),
        });
      }
      return new Response('', { status: 404 });
    });

    // acknowledge-drift resolves immediately while remote tree hydration is still blocked.
    const acked = await server.inject({
      method: 'POST', url: `/api/connections/${connection.id}/artifacts/branch/acknowledge-drift`, headers,
    });
    expect(acked.statusCode).toBe(200);
    expect(acked.json()).toMatchObject({
      state: 'ready',
      lastFactoryCommitSha: commit2,
      observedHeadSha: commit2,
    });

    await treeFetchStarted;
    expect(treeSignal).toBeInstanceOf(AbortSignal);
    expect(treeSignal?.aborted).toBe(false);

    // Unblock hydration and confirm background hydration completes.
    releaseTreeFetch();
    await vi.waitFor(() => {
      const row = data.prepare('SELECT title, created_in_factory FROM work_item_metadata WHERE connection_id = ? AND work_item_key = ?')
        .get(connection.id, '77') as { title: string; created_in_factory: number } | undefined;
      expect(row).toEqual({ title: 'Hydrated in background', created_in_factory: 1 });
    }, { timeout: 3000 });

    // Stopping/closing aborts workerSignal cleanly.
    auth.stop();
    expect(treeSignal?.aborted).toBe(true);
  } finally {
    await world.close();
  }
});

it('still returns 201 from createIssue when recordCreatedWorkItem throws, without logging secrets or issue text', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const { server, headers, connection, transport, auth } = world;
    transport.mockImplementation(async (href, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && String(href).endsWith('/repos/me/disposable')) return Response.json({ id: 91 });
      if (method === 'POST' && String(href).endsWith('/repos/me/disposable/issues')) {
        return Response.json({
          number: 101,
          title: 'Sensitive Issue Title',
          body: 'Sensitive Issue Body',
          html_url: 'https://github.com/me/disposable/issues/101',
          created_at: '2026-12-10T10:00:00.000Z',
          updated_at: '2026-12-10T10:00:00.000Z',
          user: { id: 42, login: 'me' },
          assignees: [],
        }, { status: 201 });
      }
      return new Response('', { status: 404 });
    });

    vi.spyOn(auth.metadataSync, 'recordCreatedWorkItem').mockImplementationOnce(() => {
      throw new Error('database busy');
    });

    const provLogs = new InMemoryLogRecordExporter();
    logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: provLogs })] }));
    const created = await server.inject({
      method: 'POST',
      url: `/api/connections/${connection.id}/issues`,
      headers,
      payload: { title: 'Sensitive Issue Title', body: 'Sensitive Issue Body' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().issue).toMatchObject({ key: '101', title: 'Sensitive Issue Title', createdInFactory: true });
    expect(provLogs.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'ERROR',
      body: 'OPERATION_FAILED',
      attributes: expect.objectContaining({ 'error.code': 'WORK_ITEM_PROVENANCE_CAPTURE_FAILED' }),
    }));
    const serializedLogs = JSON.stringify(provLogs.getFinishedLogRecords());
    expect(serializedLogs).not.toContain('Sensitive Issue');
    expect(serializedLogs).not.toContain('ghu_');
    logs.disable();
  } finally {
    errorSpy.mockRestore();
    await world.close();
  }
});

it('hydrates cross-device runs across portal views, skips invalid sibling blobs, refreshes mirrored runs read-only, rejects mirrored writes, steps down owned runs, and runs startup backfill', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, transport, auth, data, principal: requester } = world;
    const nowIso = new Date().toISOString();
    const recentIso = new Date(Date.now() - 60_000).toISOString();

    const makeRunBlob = (overrides: Record<string, unknown> = {}) => ({
      schemaVersion: 1,
      kind: 'software-factory-run',
      runId: 'run-remote-88',
      provider: 'github',
      repository: { repositoryId: '91', owner: 'me', name: 'disposable', defaultBranch: 'main' },
      ownership: {
        deviceId: 'device-remote-mac',
        deviceName: 'MacBook-Pro',
        epoch: 2,
        claimedAt: recentIso,
        lastHeartbeatAt: nowIso,
      },
      snapshotVersion: 1,
      updatedAt: nowIso,
      createdAt: recentIso,
      requester: { login: 'me', githubId: '42' },
      workItem: {
        key: '88',
        parentIssueNumber: 88,
        title: 'Cross-device mirrored run',
        issueUrl: 'https://github.com/me/disposable/issues/88',
      },
      config: {
        workMode: 'github_managed',
        customInstructions: 'Follow strict checks',
        planner: { model: 'claude-sonnet-5', reasoningEffort: null },
        implementer: { model: 'auto', reasoningEffort: null },
        reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
        merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      },
      status: {
        state: 'awaiting_approval',
        resumeState: null,
        attentionCode: null,
        attentionNote: null,
        pendingFeedback: null,
        planCorrectionUsed: false,
        pull: { number: 188, url: 'https://github.com/me/disposable/pull/188', headSha: 'a'.repeat(40), draft: true },
      },
      revisions: [{
        revision: 1,
        plan: {
          schemaVersion: 2,
          issueNumber: 88,
          summary: 'Cross-device plan',
          pieces: [{ id: 'p1', title: 'Implement change', scope: 'core', acceptanceChecks: ['tests'], dependsOn: [] }],
        },
        headSha: 'a'.repeat(40),
        outsideFiles: 0,
        decision: null,
        feedback: null,
        decidedAt: null,
        createdAt: recentIso,
      }],
      pieces: [],
      sessions: [{
        id: 'sess-remote-planner',
        pieceId: null,
        role: 'planner',
        workMode: 'github_managed',
        model: 'claude-sonnet-5',
        modelSource: 'configured',
        reasoningEffort: null,
        sessionId: 'task-remote-88',
        sessionUrl: 'https://github.com/me/disposable/copilot/tasks/task-remote-88',
        headSha: 'a'.repeat(40),
        pendingTurnId: null,
        providerState: 'completed',
        observedAt: nowIso,
        readMarker: null,
        turnEndedAt: nowIso,
        active: false,
        usageSource: 'tasks_api',
        usage: { aiCredits: 4.5, premiumRequests: 2 },
        createdAt: recentIso,
        updatedAt: nowIso,
      }],
      reviewRounds: [],
      costCheckpoints: [{
        stage: 'planning',
        runSessionId: 'sess-remote-planner',
        source: 'tasks_api',
        sourceId: 'task-remote-88',
        usage: { aiCredits: 4.5, premiumRequests: 2 },
        sourceCoverage: { aiCredits: 4.5, premiumRequests: 2 },
        observationMarker: 1,
        createdAt: recentIso,
        updatedAt: nowIso,
      }],
      conflictStage: null,
      conflictAttempts: [],
      effects: [{
        id: 'eff-remote-1',
        pieceId: null,
        kind: 'post_comment',
        subject: 'plan:1',
        state: 'in_flight',
        providerRef: null,
        problemCode: null,
        attempts: 1,
        reservedAt: recentIso,
        updatedAt: nowIso,
      }],
      activity: [{ pieceId: null, kind: 'note', label: 'Opened plan', occurredAt: nowIso }],
      ...overrides,
    });

    // Seed artifact branch ready + cached issue #88 so Issues endpoint returns it.
    const commit1 = '1'.repeat(40);
    const commit2 = '2'.repeat(40);
    const treeSha = '3'.repeat(40);
    const manifestBytes = Buffer.from(
      `${JSON.stringify(buildArtifactManifest({ ownerAlias: 'me', provider: 'github', repositoryId: '91', createdAt: recentIso }), null, 2)}\n`,
      'utf8',
    );
    const gitBlobSha = (bytes: Buffer) =>
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const manifestBlobSha = gitBlobSha(manifestBytes);

    const run1Bytes = Buffer.from(JSON.stringify(makeRunBlob()), 'utf8');
    const run1BlobSha = gitBlobSha(run1Bytes);
    const badJsonBytes = Buffer.from('{malformed json', 'utf8');
    const badJsonSha = gitBlobSha(badJsonBytes);
    const wrongRepoBytes = Buffer.from(JSON.stringify(makeRunBlob({
      runId: 'run-wrong-repo',
      repository: { repositoryId: '999', owner: 'other', name: 'other', defaultBranch: 'main' },
    })), 'utf8');
    const wrongRepoSha = gitBlobSha(wrongRepoBytes);
    const oversizedSha = 'f'.repeat(40);

    // Seed a locally owned run that will later be stepped down AND another unsynced owned run for startup backfill.
    const runStore = createRunStore(data);
    const ownedRow = data.prepare('SELECT repo_id, identity_id FROM repo_connections WHERE id = ?')
      .get(connection.id) as { repo_id: string; identity_id: string };
    const localSteppedRunId = runStore.createRun({
      requesterId: requester.id,
      connectionId: connection.id,
      repoId: ownedRow.repo_id,
      identityId: ownedRow.identity_id,
      connectionGeneration: 1,
      copilotAccountId: 'copilot-1',
      repoOwner: 'me',
      repoName: 'disposable',
      providerRepoId: '91',
      defaultBranch: 'main',
      requesterLogin: 'me',
      requesterGithubId: '42',
      workItemKey: '90',
      parentIssueNumber: 90,
      title: 'Local run to step down',
      issueUrl: 'https://github.com/me/disposable/issues/90',
      workMode: 'github_managed',
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      ownerDeviceId: 'local-device',
      ownerDeviceName: 'Local-PC',
    });
    auth.metadataSync.enqueueRunSnapshot(connection.id, requester.id, localSteppedRunId, 1, { urgent: true });

    const localBackfillRunId = runStore.createRun({
      requesterId: requester.id,
      connectionId: connection.id,
      repoId: ownedRow.repo_id,
      identityId: ownedRow.identity_id,
      connectionGeneration: 1,
      copilotAccountId: 'copilot-1',
      repoOwner: 'me',
      repoName: 'disposable',
      providerRepoId: '91',
      defaultBranch: 'main',
      requesterLogin: 'me',
      requesterGithubId: '42',
      workItemKey: '91',
      parentIssueNumber: 91,
      title: 'Pre-existing local run',
      issueUrl: 'https://github.com/me/disposable/issues/91',
      workMode: 'github_managed',
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      ownerDeviceId: 'local-device',
      ownerDeviceName: 'Local-PC',
    });

    const stepDownBytes = Buffer.from(JSON.stringify(makeRunBlob({
      runId: localSteppedRunId,
      workItem: { key: '90', parentIssueNumber: 90, title: 'Taken over run 90', issueUrl: 'https://github.com/me/disposable/issues/90' },
      ownership: {
        deviceId: 'device-remote-mac',
        deviceName: 'MacBook-Pro',
        epoch: 2,
        claimedAt: nowIso,
        lastHeartbeatAt: nowIso,
      },
      snapshotVersion: 2,
      status: {
        state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
        pendingFeedback: null, planCorrectionUsed: false, pull: null,
      },
      revisions: [],
      sessions: [],
      costCheckpoints: [],
      effects: [],
    })), 'utf8');
    const stepDownSha = gitBlobSha(stepDownBytes);

    const run1UpdatedBytes = Buffer.from(JSON.stringify(makeRunBlob({
      snapshotVersion: 2,
      status: {
        state: 'ready_for_review',
        resumeState: null,
        attentionCode: null,
        attentionNote: null,
        pendingFeedback: null,
        planCorrectionUsed: false,
        pull: { number: 188, url: 'https://github.com/me/disposable/pull/188', headSha: 'a'.repeat(40), draft: false },
      },
    })), 'utf8');
    const run1UpdatedSha = gitBlobSha(run1UpdatedBytes);

    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, '"etag-1"', ?, ?)
    `).run(connection.id, requester.id, commit1, commit1, commit1, Date.now(), Date.now());

    // Seed cached open issue #88 in repository_sources / repository_rows for GET /issues.
    data.prepare(`
      INSERT OR REPLACE INTO repository_sources (connection_id, source, generation, revision, fetched_at, failed)
      VALUES (?, 'work_items', 1, 'rev-1', ?, 0)
    `).run(connection.id, Date.now());
    data.prepare(`
      INSERT INTO repository_rows (connection_id, source, view_state, ordinal, payload_json)
      VALUES (?, 'work_items', 'open', 0, ?)
    `).run(connection.id, JSON.stringify({
      key: '88', title: 'Cross-device mirrored run', url: 'https://github.com/me/disposable/issues/88',
      state: 'open', author: null, createdAt: recentIso, assignees: [], revision: null, linkedPr: null,
      launch: { available: true },
    }));

    let remoteHead = commit1;
    let pullEndpointCalls = 0;
    const blobs = new Map<string, Buffer>([
      [manifestBlobSha, manifestBytes],
      [run1BlobSha, run1Bytes],
      [badJsonSha, badJsonBytes],
      [wrongRepoSha, wrongRepoBytes],
      [stepDownSha, stepDownBytes],
      [run1UpdatedSha, run1UpdatedBytes],
    ]);

    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = init?.method ?? 'GET';
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.includes('/pulls/')) {
        pullEndpointCalls += 1;
        return new Response('', { status: 500 });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
        return Response.json({ object: { sha: remoteHead } }, { headers: { etag: `"etag-${remoteHead.slice(0, 4)}"` } });
      }
      if (url.pathname === `/repos/me/disposable/git/commits/${remoteHead}` && method === 'GET') {
        return Response.json({ sha: remoteHead, tree: { sha: treeSha }, parents: [{ sha: commit1 }] });
      }
      if (url.pathname === `/repos/me/disposable/compare/${commit1}...${commit2}` && method === 'GET') {
        return Response.json({
          status: 'ahead',
          ahead_by: 1,
          behind_by: 0,
          total_commits: 1,
          base_commit: { sha: commit1 },
          commits: [{ sha: commit2, parents: [{ sha: commit1 }] }],
          files: [{ filename: 'runs/run-remote-88.json', status: 'modified', sha: run1UpdatedSha }],
        });
      }
      if (url.pathname.endsWith('/contents/manifest.json') && method === 'GET') {
        return Response.json({ type: 'file', sha: manifestBlobSha });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${treeSha}` && method === 'GET') {
        return Response.json({
          sha: treeSha, truncated: false,
          tree: [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha }],
        });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${commit1}` && url.searchParams.get('recursive') === '1') {
        return Response.json({
          sha: treeSha,
          truncated: false,
          tree: [
            { path: 'manifest.json', type: 'blob', sha: manifestBlobSha, size: manifestBytes.length },
            { path: 'runs/run-remote-88.json', type: 'blob', sha: run1BlobSha, size: run1Bytes.length },
            { path: 'runs/run-bad-json.json', type: 'blob', sha: badJsonSha, size: badJsonBytes.length },
            { path: 'runs/run-wrong-repo.json', type: 'blob', sha: wrongRepoSha, size: wrongRepoBytes.length },
            { path: 'runs/run-oversized.json', type: 'blob', sha: oversizedSha, size: 600 * 1024 },
            { path: `runs/${localSteppedRunId}.json`, type: 'blob', sha: stepDownSha, size: stepDownBytes.length },
          ],
        });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${commit2}` && url.searchParams.get('recursive') === '1') {
        return Response.json({
          sha: treeSha,
          truncated: false,
          tree: [
            { path: 'manifest.json', type: 'blob', sha: manifestBlobSha, size: manifestBytes.length },
            { path: 'runs/run-remote-88.json', type: 'blob', sha: run1UpdatedSha, size: run1UpdatedBytes.length },
          ],
        });
      }
      if (url.pathname === '/repos/me/disposable/commits' && method === 'GET') {
        const requestedSha = url.searchParams.get('sha') ?? remoteHead;
        return Response.json([{
          sha: requestedSha,
          author: { id: 42, login: 'me' },
          committer: { id: 19864447, login: 'web-flow' },
          commit: { verification: { verified: true, reason: 'valid' } },
        }]);
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/blobs/')) {
        const sha = url.pathname.split('/').at(-1)!;
        const buf = blobs.get(sha);
        if (!buf) return new Response('', { status: 404 });
        return Response.json({ sha, size: buf.length, encoding: 'base64', content: buf.toString('base64') });
      }
      return new Response('', { status: 404 });
    });

    // 1. Hydrate connection: valid runs hydrate, invalid sibling blobs skipped without crashing, local run steps down & cancels outbox.
    const hydrated = await auth.metadataSync.hydrateConnection(requester, connection.id, commit1);
    expect(hydrated).toEqual({ workItemsHydrated: 0, runsHydrated: 2, skippedInvalid: 3 });

    // Invalid sibling runs were never written to SQLite.
    expect(runStore.run('run-bad-json')).toBeUndefined();
    expect(runStore.run('run-wrong-repo')).toBeUndefined();
    expect(runStore.run('run-oversized')).toBeUndefined();

    // Locally owned run stepped down to mirrored and its queued local outbox item was cancelled!
    expect(runStore.run(localSteppedRunId)).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 2 });
    const remainingOutbox = data.prepare(
      "SELECT entity_key FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_kind = 'run' AND entity_key = ?",
    ).all(connection.id, localSteppedRunId);
    expect(remainingOutbox).toEqual([]);

    // 2. Verify hydrated mirrored run appears across Runs Overview, Run Detail, Connection Runs, Insights (with costs!), and Issues.
    const overviewRes = await server.inject({ url: '/api/runs?range=7d', headers });
    expect(overviewRes.statusCode).toBe(200);
    expect(overviewRes.json().runs).toContainEqual(expect.objectContaining({
      runId: 'run-remote-88',
      ownership: { syncMode: 'mirrored', deviceId: 'device-remote-mac', deviceName: 'MacBook-Pro', epoch: 2 },
    }));

    const detailRes = await server.inject({ url: '/api/runs/run-remote-88', headers });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json()).toMatchObject({
      ownership: { syncMode: 'mirrored', deviceId: 'device-remote-mac', deviceName: 'MacBook-Pro', epoch: 2 },
      duplicateCollisionRunId: null,
      costTotals: { aiCredits: 4.5, premiumRequests: 2, unmeasuredSessions: 0 },
    });

    const insightsRes = await server.inject({ url: '/api/insights?range=7d', headers });
    expect(insightsRes.statusCode).toBe(200);
    expect(insightsRes.json().totals).toMatchObject({ runs: 1, credits: 4.5, premiumRequests: 2 });

    const issuesRes = await server.inject({ url: `/api/connections/${connection.id}/issues?state=open`, headers });
    expect(issuesRes.statusCode).toBe(200);
    expect(issuesRes.json().items[0]).toMatchObject({
      key: '88',
      run: { runId: 'run-remote-88', relation: 'parent' },
      launch: { available: false, reasonCode: 'RUN_ALREADY_ACTIVE' },
    });

    // 3. Mutating commands on a mirrored run return 409 RUN_MIRRORED.
    const decideRes = await server.inject({
      method: 'POST', url: '/api/runs/run-remote-88/plan-decisions', headers,
      payload: { requestId: 'mirrored-dec', revision: 1, decision: 'approve' },
    });
    expect(decideRes.statusCode).toBe(409);
    expect(decideRes.json().code).toBe('RUN_MIRRORED');

    const actRes = await server.inject({
      method: 'POST', url: '/api/runs/run-remote-88/actions', headers,
      payload: { requestId: 'mirrored-act', action: 'recheck' },
    });
    expect(actRes.statusCode).toBe(409);
    expect(actRes.json().code).toBe('RUN_MIRRORED');

    const stopRes = await server.inject({
      method: 'POST', url: '/api/runs/run-remote-88/stop', headers,
      payload: { confirmed: true },
    });
    expect(stopRes.statusCode).toBe(409);
    expect(stopRes.json().code).toBe('RUN_MIRRORED');

    const mergeRes = await server.inject({
      method: 'POST', url: '/api/runs/run-remote-88/merge', headers,
      payload: { requestId: 'mirrored-merge', method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    });
    expect(mergeRes.statusCode).toBe(409);
    expect(mergeRes.json().code).toBe('RUN_MIRRORED');

    // 4. POST /api/runs/:id/refresh on mirrored run refreshes read-only from artifact branch without invoking engine/PR APIs.
    remoteHead = commit2;
    const refreshRes = await server.inject({ method: 'POST', url: '/api/runs/run-remote-88/refresh', headers });
    expect(refreshRes.statusCode).toBe(200);
    expect(refreshRes.json().run.state).toBe('ready_for_review');
    expect(pullEndpointCalls).toBe(0);

    // 5. Startup backfill enqueues pre-existing unsynced owned run (localBackfillRunId) and ignores mirrored runs.
    auth.start();
    const backfilled = data.prepare(
      "SELECT entity_key FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_kind = 'run'",
    ).all(connection.id) as Array<{ entity_key: string }>;
    expect(backfilled.map((r) => r.entity_key)).toEqual([localBackfillRunId]);
  } finally {
    await world.close();
  }
});

it('guards owned runs with pre-write conditional ETag checks, steps down automatically on takeover, cancels outbox, and fails open on branch outages', async () => {
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, transport, auth, data, principal: requester } = world;
    const runStore = createRunStore(data);
    const ownedRow = data.prepare('SELECT repo_id, identity_id FROM repo_connections WHERE id = ?')
      .get(connection.id) as { repo_id: string; identity_id: string };
    const copilotAccountId = auth.identity.copilotAccounts(requester).items[0]!.id;
    const nowIso = new Date().toISOString();
    const recentIso = new Date(Date.now() - 60_000).toISOString();
    const headSha = 'a'.repeat(40);
    const commit1 = '1'.repeat(40);
    const commit2 = '2'.repeat(40);
    const commit3 = '3'.repeat(40);
    const commit4 = '5'.repeat(40);
    const treeSha = '4'.repeat(40);

    const seedOwnedReadyRun = (issueNumber: number, pullNumber: number) => {
      const runId = runStore.createRun({
        requesterId: requester.id,
        connectionId: connection.id,
        repoId: ownedRow.repo_id,
        identityId: ownedRow.identity_id,
        connectionGeneration: 1,
        copilotAccountId,
        repoOwner: 'me',
        repoName: 'disposable',
        providerRepoId: '91',
        defaultBranch: 'main',
        requesterLogin: 'me',
        requesterGithubId: '42',
        workItemKey: String(issueNumber),
        parentIssueNumber: issueNumber,
        title: `Owned issue ${issueNumber}`,
        issueUrl: `https://github.com/me/disposable/issues/${issueNumber}`,
        workMode: 'github_managed',
        planner: { model: 'claude-sonnet-5', reasoningEffort: null },
        implementer: { model: 'auto', reasoningEffort: null },
        reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
        merger: { model: 'gpt-5', reasoningEffort: null },
        ownerDeviceId: 'local-device',
        ownerDeviceName: 'Local-PC',
      });
      runStore.setPull(runId, {
        number: pullNumber,
        url: `https://github.com/me/disposable/pull/${pullNumber}`,
        headSha,
        draft: false,
      });
      runStore.transition(runId, ['planning'], 'ready_for_review');
      runStore.startConflictStage(runId, headSha);
      runStore.updateConflictStage(runId, { outcome: 'skipped', expectedHeadSha: headSha });
      return runId;
    };

    const runStepDownMerge = seedOwnedReadyRun(101, 201);
    const runStepDownRefresh = runStore.createRun({
      requesterId: requester.id,
      connectionId: connection.id,
      repoId: ownedRow.repo_id,
      identityId: ownedRow.identity_id,
      connectionGeneration: 1,
      copilotAccountId,
      repoOwner: 'me',
      repoName: 'disposable',
      providerRepoId: '91',
      defaultBranch: 'main',
      requesterLogin: 'me',
      requesterGithubId: '42',
      workItemKey: '102',
      parentIssueNumber: 102,
      title: 'Owned planning run 102',
      issueUrl: 'https://github.com/me/disposable/issues/102',
      workMode: 'github_managed',
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      ownerDeviceId: 'local-device',
      ownerDeviceName: 'Local-PC',
    });
    const runFailOpenMerge = seedOwnedReadyRun(103, 203);
    const runNotModifiedMerge = seedOwnedReadyRun(104, 204);
    const runMovedOtherMerge = seedOwnedReadyRun(105, 205);
    const runDriftedBranchMerge = seedOwnedReadyRun(106, 206);

    auth.metadataSync.enqueueRunSnapshot(connection.id, requester.id, runStepDownMerge, 1, { urgent: true });
    auth.metadataSync.enqueueRunSnapshot(connection.id, requester.id, runStepDownRefresh, 1, { urgent: true });

    const manifestBytes = Buffer.from(
      `${JSON.stringify(buildArtifactManifest({ ownerAlias: 'me', provider: 'github', repositoryId: '91', createdAt: recentIso }), null, 2)}\n`,
      'utf8',
    );
    const gitBlobSha = (bytes: Buffer) =>
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const manifestBlobSha = gitBlobSha(manifestBytes);

    const makeTakeoverBlob = (runId: string, issueNumber: number, state: 'ready_for_review' | 'working', pullNumber: number | null) =>
      Buffer.from(JSON.stringify({
        schemaVersion: 1,
        kind: 'software-factory-run',
        runId,
        provider: 'github',
        repository: { repositoryId: '91', owner: 'me', name: 'disposable', defaultBranch: 'main' },
        ownership: {
          deviceId: 'device-remote-mac',
          deviceName: 'MacBook-Pro',
          epoch: 2,
          claimedAt: nowIso,
          lastHeartbeatAt: nowIso,
        },
        snapshotVersion: 2,
        updatedAt: nowIso,
        createdAt: recentIso,
        requester: { login: 'me', githubId: '42' },
        workItem: {
          key: String(issueNumber),
          parentIssueNumber: issueNumber,
          title: `Taken over ${issueNumber}`,
          issueUrl: `https://github.com/me/disposable/issues/${issueNumber}`,
        },
        config: {
          workMode: 'github_managed',
          customInstructions: null,
          planner: { model: 'claude-sonnet-5', reasoningEffort: null },
          implementer: { model: 'auto', reasoningEffort: null },
          reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
          merger: { model: 'gpt-5', reasoningEffort: null },
          conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        },
        status: {
          state,
          resumeState: null,
          attentionCode: null,
          attentionNote: null,
          pendingFeedback: null,
          planCorrectionUsed: false,
          pull: pullNumber === null
            ? null
            : { number: pullNumber, url: `https://github.com/me/disposable/pull/${pullNumber}`, headSha, draft: false },
        },
        revisions: [],
        pieces: [],
        sessions: [],
        reviewRounds: [],
        costCheckpoints: [],
        conflictStage: null,
        conflictAttempts: [],
        effects: [],
        activity: [{ pieceId: null, kind: 'note', label: 'Taken over by MacBook-Pro (epoch 2)', occurredAt: nowIso }],
      }), 'utf8');

    const mergeTakeoverBytes = makeTakeoverBlob(runStepDownMerge, 101, 'ready_for_review', 201);
    const mergeTakeoverSha = gitBlobSha(mergeTakeoverBytes);
    const refreshTakeoverBytes = makeTakeoverBlob(runStepDownRefresh, 102, 'working', null);
    const refreshTakeoverSha = gitBlobSha(refreshTakeoverBytes);
    const unrelatedRunBytes = makeTakeoverBlob('some-other-run', 999, 'working', null);
    const unrelatedRunSha = gitBlobSha(unrelatedRunBytes);

    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, last_hydrated_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, ?, '"etag-1"', ?, ?)
    `).run(connection.id, requester.id, commit1, commit1, commit1, commit1, Date.now(), Date.now());

    type RefMode = 'not_modified' | 'moved_merge' | 'moved_refresh' | 'moved_unrelated' | 'outage_503';
    let refMode: RefMode = 'not_modified';
    const refIfNoneMatch: Array<string | null> = [];
    const pullCalls: string[] = [];
    const mergeCalls: string[] = [];
    const issueWriteCalls: string[] = [];

    const blobs = new Map<string, Buffer>([
      [manifestBlobSha, manifestBytes],
      [mergeTakeoverSha, mergeTakeoverBytes],
      [refreshTakeoverSha, refreshTakeoverBytes],
      [unrelatedRunSha, unrelatedRunBytes],
    ]);

    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
        const header = new Headers(init?.headers).get('if-none-match');
        refIfNoneMatch.push(header);
        if (refMode === 'not_modified') {
          return new Response(null, { status: 304, headers: { etag: '"etag-1"' } });
        }
        if (refMode === 'outage_503') {
          return new Response('upstream unavailable', { status: 503 });
        }
        const sha = refMode === 'moved_merge' ? commit2 : refMode === 'moved_refresh' ? commit3 : commit4;
        return Response.json({ object: { sha } }, { headers: { etag: `"etag-${sha.slice(0, 4)}"` } });
      }
      if (url.pathname === `/repos/me/disposable/git/commits/${commit2}` && method === 'GET') {
        return Response.json({ sha: commit2, tree: { sha: treeSha }, parents: [{ sha: commit1 }] });
      }
      if (url.pathname === `/repos/me/disposable/git/commits/${commit3}` && method === 'GET') {
        return Response.json({ sha: commit3, tree: { sha: treeSha }, parents: [{ sha: commit2 }] });
      }
      if (url.pathname === `/repos/me/disposable/git/commits/${commit4}` && method === 'GET') {
        return Response.json({ sha: commit4, tree: { sha: treeSha }, parents: [{ sha: commit3 }] });
      }
      if (url.pathname === `/repos/me/disposable/compare/${commit1}...${commit2}` && method === 'GET') {
        return Response.json({
          status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1,
          base_commit: { sha: commit1 }, commits: [{ sha: commit2, parents: [{ sha: commit1 }] }],
          files: [{ filename: `runs/${runStepDownMerge}.json`, status: 'modified', sha: mergeTakeoverSha }],
        });
      }
      if (url.pathname === `/repos/me/disposable/compare/${commit2}...${commit3}` && method === 'GET') {
        return Response.json({
          status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1,
          base_commit: { sha: commit2 }, commits: [{ sha: commit3, parents: [{ sha: commit2 }] }],
          files: [{ filename: `runs/${runStepDownRefresh}.json`, status: 'modified', sha: refreshTakeoverSha }],
        });
      }
      if (url.pathname === `/repos/me/disposable/compare/${commit3}...${commit4}` && method === 'GET') {
        return Response.json({
          status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1,
          base_commit: { sha: commit3 }, commits: [{ sha: commit4, parents: [{ sha: commit3 }] }],
          files: [{ filename: 'runs/some-other-run.json', status: 'added', sha: unrelatedRunSha }],
        });
      }
      if (url.pathname.endsWith('/contents/manifest.json') && method === 'GET') {
        return Response.json({ type: 'file', sha: manifestBlobSha });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${treeSha}` && method === 'GET') {
        return Response.json({ sha: treeSha, truncated: false, tree: [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha }] });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${commit2}` && url.searchParams.get('recursive') === '1') {
        return Response.json({
          sha: treeSha, truncated: false,
          tree: [
            { path: 'manifest.json', type: 'blob', sha: manifestBlobSha, size: manifestBytes.length },
            { path: `runs/${runStepDownMerge}.json`, type: 'blob', sha: mergeTakeoverSha, size: mergeTakeoverBytes.length },
          ],
        });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${commit3}` && url.searchParams.get('recursive') === '1') {
        return Response.json({
          sha: treeSha, truncated: false,
          tree: [
            { path: 'manifest.json', type: 'blob', sha: manifestBlobSha, size: manifestBytes.length },
            { path: `runs/${runStepDownRefresh}.json`, type: 'blob', sha: refreshTakeoverSha, size: refreshTakeoverBytes.length },
          ],
        });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${commit4}` && url.searchParams.get('recursive') === '1') {
        return Response.json({
          sha: treeSha, truncated: false,
          tree: [
            { path: 'manifest.json', type: 'blob', sha: manifestBlobSha, size: manifestBytes.length },
            { path: 'runs/some-other-run.json', type: 'blob', sha: unrelatedRunSha, size: unrelatedRunBytes.length },
          ],
        });
      }
      if (url.pathname === '/repos/me/disposable/commits' && method === 'GET') {
        const requestedSha = url.searchParams.get('sha') ?? commit2;
        return Response.json([{
          sha: requestedSha,
          author: { id: 42, login: 'me' },
          committer: { id: 19864447, login: 'web-flow' },
          commit: { verification: { verified: true, reason: 'valid' } },
        }]);
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/blobs/')) {
        const sha = url.pathname.split('/').at(-1)!;
        const buf = blobs.get(sha);
        if (!buf) return new Response('', { status: 404 });
        return Response.json({ sha, size: buf.length, encoding: 'base64', content: buf.toString('base64') });
      }
      const pullMatch = /^\/repos\/me\/disposable\/pulls\/(\d+)$/.exec(url.pathname);
      if (pullMatch && method === 'GET') {
        const num = Number(pullMatch[1]);
        pullCalls.push(`${method} ${url.pathname}`);
        return Response.json({
          number: num, html_url: `https://github.com/me/disposable/pull/${num}`, title: `PR #${num}`,
          body: 'Done', state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'clean',
          base: { ref: 'main', sha: 'b'.repeat(40) },
          head: { ref: `branch-${num}`, sha: headSha, repo: { id: 91 } },
        });
      }
      if (/^\/repos\/me\/disposable\/pulls\/\d+\/files$/.test(url.pathname) && method === 'GET') {
        return Response.json([{ filename: 'src/server/a.ts' }]);
      }
      const mergeMatch = /^\/repos\/me\/disposable\/pulls\/(\d+)\/merge$/.exec(url.pathname);
      if (mergeMatch && method === 'PUT') {
        mergeCalls.push(`${method} ${url.pathname}`);
        return Response.json({ merged: true, sha: '9'.repeat(40) });
      }
      if (url.pathname.includes('/issues/') && method !== 'GET') {
        issueWriteCalls.push(`${method} ${url.pathname}`);
        return Response.json({});
      }
      if (/^\/repos\/me\/disposable\/issues\/\d+$/.test(url.pathname) && method === 'GET') {
        const num = Number(url.pathname.split('/').at(-1));
        return Response.json({
          number: num, id: 500 + num, html_url: `https://github.com/me/disposable/issues/${num}`,
          state: 'open', title: `Owned issue ${num}`, body: '', labels: [], user: { login: 'me' },
          assignees: [], created_at: recentIso,
        });
      }
      return new Response('', { status: 404 });
    });

    // 1. 304 Not Modified -> 0 quota check passes and merge completes normally.
    refMode = 'not_modified';
    const okMerge = await server.inject({
      method: 'POST', url: `/api/runs/${runNotModifiedMerge}/merge`, headers,
      payload: { requestId: 'req-304-merge', method: 'squash', expectedHeadSha: headSha },
    });
    expect(okMerge.statusCode).toBe(200);
    expect(refIfNoneMatch).toContain('"etag-1"');
    expect(mergeCalls).toEqual(['PUT /repos/me/disposable/pulls/204/merge']);

    // 2. 200 OK (moved) on merge -> hydrates epoch 2, steps down run, cancels outbox, returns 409 RUN_MIRRORED with ZERO pull/merge calls.
    pullCalls.length = 0;
    mergeCalls.length = 0;
    refMode = 'moved_merge';
    const steppedMerge = await server.inject({
      method: 'POST', url: `/api/runs/${runStepDownMerge}/merge`, headers,
      payload: { requestId: 'req-moved-merge', method: 'squash', expectedHeadSha: headSha },
    });
    expect(steppedMerge.statusCode).toBe(409);
    expect(steppedMerge.json().code).toBe('RUN_MIRRORED');
    expect(pullCalls).toEqual([]);
    expect(mergeCalls).toEqual([]);
    expect(runStore.run(runStepDownMerge)).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 2 });
    expect(data.prepare(
      "SELECT entity_key FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_kind = 'run' AND entity_key = ?",
    ).all(connection.id, runStepDownMerge)).toEqual([]);

    // 3. 200 OK (moved) on refresh of an owned planning run -> steps down, cancels outbox, aborts tick with ZERO GitHub mutations.
    issueWriteCalls.length = 0;
    refMode = 'moved_refresh';
    const steppedRefresh = await server.inject({
      method: 'POST', url: `/api/runs/${runStepDownRefresh}/refresh`, headers,
    });
    expect(steppedRefresh.statusCode).toBe(200);
    expect(steppedRefresh.json()).toMatchObject({
      run: { runId: runStepDownRefresh, state: 'working' },
      ownership: { syncMode: 'mirrored', deviceId: 'device-remote-mac', deviceName: 'MacBook-Pro', epoch: 2 },
    });
    expect(issueWriteCalls).toEqual([]);
    expect(runStore.run(runStepDownRefresh)).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 2 });
    expect(data.prepare(
      "SELECT entity_key FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_kind = 'run' AND entity_key = ?",
    ).all(connection.id, runStepDownRefresh)).toEqual([]);

    // 4. 200 OK (moved) for an unrelated entity -> refreshes branch, run remains owned, merge completes normally.
    mergeCalls.length = 0;
    refMode = 'moved_unrelated';
    const unrelatedMovedMerge = await server.inject({
      method: 'POST', url: `/api/runs/${runMovedOtherMerge}/merge`, headers,
      payload: { requestId: 'req-unrelated-moved', method: 'squash', expectedHeadSha: headSha },
    });
    expect(unrelatedMovedMerge.statusCode).toBe(200);
    expect(mergeCalls).toEqual(['PUT /repos/me/disposable/pulls/205/merge']);

    // 5. 503 outage on artifact branch ref check -> logs bounded warning (zero tokens) and fails open so merge still completes.
    mergeCalls.length = 0;
    const outageLogs = new InMemoryLogRecordExporter();
    logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: outageLogs })] }));
    refMode = 'outage_503';
    const failOpenMerge = await server.inject({
      method: 'POST', url: `/api/runs/${runFailOpenMerge}/merge`, headers,
      payload: { requestId: 'req-503-merge', method: 'squash', expectedHeadSha: headSha },
    });
    expect(failOpenMerge.statusCode).toBe(200);
    expect(mergeCalls).toEqual(['PUT /repos/me/disposable/pulls/203/merge']);
    expect(outageLogs.getFinishedLogRecords().some((r) => r.severityText === 'WARN')).toBe(true);
    expect(JSON.stringify(outageLogs.getFinishedLogRecords())).not.toContain('ghu_');
    logs.disable();

    // 6. A drifted branch cannot verify ownership, so no merge is attempted.
    data.prepare("UPDATE artifact_branches SET state = 'drifted', reason_code = 'EXTERNAL_COMMITS_DETECTED' WHERE connection_id = ?")
      .run(connection.id);
    mergeCalls.length = 0;
    const refCountBeforeDrifted = refIfNoneMatch.length;
    const driftedMerge = await server.inject({
      method: 'POST', url: `/api/runs/${runDriftedBranchMerge}/merge`, headers,
      payload: { requestId: 'req-drifted-merge', method: 'squash', expectedHeadSha: headSha },
    });
    expect(driftedMerge.statusCode).toBe(503);
    expect(refIfNoneMatch.length).toBe(refCountBeforeDrifted);
    expect(mergeCalls).toEqual([]);
  } finally {
    warnSpy.mockRestore();
    await world.close();
  }
});

it('serves lazy provenance takeover-preview (Review Focus #1), explicit takeover with CAS commit, and non-deadlocking duplicate collision stop (Review Focus #5)', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const { auth, data, server, connection, headers, transport, principal: requester } = world;
  try {
    const copilotAccountId = auth.identity.copilotAccounts(requester).items[0]!.id;
    const runStore = createRunStore(data);
    const ownedRow = data.prepare<[string], { repo_id: string; identity_id: string }>(
      'SELECT repo_id, identity_id FROM repo_connections WHERE id = ?',
    ).get(connection.id)!;

    const nowIso = new Date().toISOString();
    const recentIso = new Date(Date.now() - 60_000).toISOString();
    const gitBlobSha = (bytes: Buffer) =>
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

    const manifestBytes = Buffer.from(
      `${JSON.stringify(buildArtifactManifest({ ownerAlias: 'me', provider: 'github', repositoryId: '91', createdAt: recentIso }), null, 2)}\n`,
      'utf8',
    );
    const manifestBlobSha = gitBlobSha(manifestBytes);

    const r1Id = 'run-remote-collision-1';
    const r3Id = 'run-remote-resume-3';

    const makeSnapBytes = (runId: string, issueNumber: number, epoch: number, workMode: 'github_managed' | 'factory_managed') =>
      Buffer.from(JSON.stringify({
        schemaVersion: 1,
        kind: 'software-factory-run',
        runId,
        provider: 'github',
        repository: { repositoryId: '91', owner: 'me', name: 'disposable', defaultBranch: 'main' },
        ownership: {
          deviceId: 'device-remote-b',
          deviceName: 'Work-Laptop',
          epoch,
          claimedAt: recentIso,
          lastHeartbeatAt: nowIso,
        },
        snapshotVersion: 2,
        updatedAt: nowIso,
        createdAt: recentIso,
        requester: { login: 'me', githubId: '42' },
        workItem: {
          key: String(issueNumber),
          parentIssueNumber: issueNumber,
          title: `Remote run #${issueNumber}`,
          issueUrl: `https://github.com/me/disposable/issues/${issueNumber}`,
        },
        config: {
          workMode,
          customInstructions: 'Run strict checks',
          planner: { model: 'claude-sonnet-5', reasoningEffort: null },
          implementer: { model: 'gpt-5', reasoningEffort: null },
          reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
          merger: { model: 'gpt-5', reasoningEffort: null },
          conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        },
        status: {
          state: 'working',
          resumeState: null,
          attentionCode: null,
          attentionNote: null,
          pendingFeedback: 'Tighten validation',
          planCorrectionUsed: false,
          pull: null,
        },
        revisions: [],
        pieces: [{
          pieceId: 'p1', ordinal: 1, title: 'Piece 1', scope: 'scope', acceptanceChecks: [], dependsOn: [],
          state: 'implementing', blocker: null, issueNumber: null, issueId: null, issueUrl: null,
          prNumber: null, prUrl: null, headSha: null, headRef: null, roundsUsed: 0, openFindings: null,
          checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null, assignedAt: null,
          attempts: 1, retryGuidance: 'Keep logs clean', closedPrs: [], updatedAt: nowIso,
        }],
        sessions: [{
          id: `${runId}-sess`, pieceId: 'p1', role: 'implementer', workMode, model: 'gpt-5', reasoningEffort: null,
          sessionId: 'sdk-remote-1', sessionUrl: null, headSha: null, pendingTurnId: null, providerState: 'in_progress',
          observedAt: nowIso, active: true, usageSource: null, usage: null, createdAt: recentIso, updatedAt: nowIso,
        }],
        reviewRounds: [],
        costCheckpoints: [],
        conflictStage: null,
        conflictAttempts: [],
        effects: [],
        activity: [],
      }), 'utf8');

    // Local active owned run R2 on issue #42
    const r2Id = runStore.createRun({
      requesterId: requester.id,
      connectionId: connection.id,
      repoId: ownedRow.repo_id,
      identityId: ownedRow.identity_id,
      connectionGeneration: 1,
      copilotAccountId,
      repoOwner: 'me',
      repoName: 'disposable',
      providerRepoId: '91',
      defaultBranch: 'main',
      requesterLogin: 'me',
      requesterGithubId: '42',
      workItemKey: '42',
      parentIssueNumber: 42,
      title: 'Local owned run R2 on #42',
      issueUrl: 'https://github.com/me/disposable/issues/42',
      workMode: 'github_managed',
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      ownerDeviceId: 'local-device',
      ownerDeviceName: 'Local-PC',
    });

    // Hydrate colliding mirrored R1 (issue #42) and non-colliding mirrored R3 (issue #55, factory_managed)
    const r1Bytes = makeSnapBytes(r1Id, 42, 1, 'github_managed');
    const r3Bytes = makeSnapBytes(r3Id, 55, 1, 'factory_managed');
    const r1Sha = gitBlobSha(r1Bytes);
    const r3Sha = gitBlobSha(r3Bytes);

    const hydrateLocal = (runId: string, issueNumber: number, workMode: 'github_managed' | 'factory_managed', blobSha: string) => {
      runStore.hydrateMirroredRun({
        run: {
          id: runId, requesterId: requester.id, connectionId: connection.id, repoId: ownedRow.repo_id,
          identityId: ownedRow.identity_id, connectionGeneration: 1, copilotAccountId: '',
          repoOwner: 'me', repoName: 'disposable', providerRepoId: '91', defaultBranch: 'main',
          requesterLogin: 'me', requesterGithubId: '42', workItemKey: String(issueNumber), parentIssueNumber: issueNumber,
          title: `Remote run #${issueNumber}`, issueUrl: `https://github.com/me/disposable/issues/${issueNumber}`,
          workMode, customInstructions: 'Run strict checks',
          planner: { model: 'claude-sonnet-5', reasoningEffort: null },
          implementer: { model: 'gpt-5', reasoningEffort: null },
          reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
          merger: { model: 'gpt-5', reasoningEffort: null },
          conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
          state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
          pendingFeedback: 'Tighten validation', planCorrectionUsed: false, pull: null,
          nextPollAt: Date.now(), createdAt: Date.now() - 60_000, updatedAt: Date.now(),
          ownerDeviceId: 'device-remote-b', ownerDeviceName: 'Work-Laptop', ownershipEpoch: 1,
          snapshotVersion: 2, remoteBlobSha: blobSha,
        },
        revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
        conflictStage: null, conflictAttempts: [], effects: [], activity: [],
      });
    };
    hydrateLocal(r1Id, 42, 'github_managed', r1Sha);
    hydrateLocal(r3Id, 55, 'factory_managed', r3Sha);

    let headSha = '1'.repeat(40);
    let nextCommitNum = 2;
    const filesByPath = new Map<string, { sha: string; bytes: Buffer }>([
      ['manifest.json', { sha: manifestBlobSha, bytes: manifestBytes }],
      [`runs/${r1Id}.json`, { sha: r1Sha, bytes: r1Bytes }],
      [`runs/${r3Id}.json`, { sha: r3Sha, bytes: r3Bytes }],
    ]);
    const blobs = new Map<string, Buffer>([
      [manifestBlobSha, manifestBytes],
      [r1Sha, r1Bytes],
      [r3Sha, r3Bytes],
    ]);
    let commitVerified = false;
    const provenanceShas: Array<string | null> = [];
    const graphqlCommits: Array<Array<{ path: string; payload: Record<string, unknown> }>> = [];

    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, '"etag-1"', ?, ?)
    `).run(connection.id, requester.id, headSha, headSha, headSha, Date.now(), Date.now());

    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
        return Response.json({ object: { sha: headSha } }, { headers: { etag: `"etag-${headSha.slice(0, 4)}"` } });
      }
      if (url.pathname === '/repos/me/disposable/commits' && method === 'GET') {
        provenanceShas.push(url.searchParams.get('sha'));
        return Response.json([{
          sha: headSha,
          author: { id: 42, login: 'me' },
          committer: { id: 19864447, login: 'web-flow' },
          commit: { verification: { verified: commitVerified, reason: commitVerified ? 'valid' : 'unsigned' } },
        }]);
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${headSha}` && url.searchParams.get('recursive') === '1') {
        return Response.json({
          sha: '9'.repeat(40),
          truncated: false,
          tree: [...filesByPath.entries()].map(([path, entry]) => ({
            path, type: 'blob', sha: entry.sha, size: entry.bytes.length,
          })),
        });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/blobs/')) {
        const sha = url.pathname.split('/').at(-1)!;
        const buf = blobs.get(sha);
        if (!buf) return new Response('', { status: 404 });
        return Response.json({ sha, size: buf.length, encoding: 'base64', content: buf.toString('base64') });
      }
      if (url.pathname.startsWith('/repos/me/disposable/contents/')) {
        const path = decodeURIComponent(url.pathname.slice('/repos/me/disposable/contents/'.length));
        const entry = filesByPath.get(path);
        return entry ? Response.json({ type: 'file', sha: entry.sha }) : new Response('', { status: 404 });
      }
      if (url.pathname === '/graphql' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          variables: { input: { expectedHeadOid: string; fileChanges: { additions: Array<{ path: string; contents: string }> } } };
        };
        const additions = body.variables.input.fileChanges.additions;
        const newCommitSha = String(nextCommitNum++).repeat(40).slice(0, 40);
        headSha = newCommitSha;
        const committed: Array<{ path: string; payload: Record<string, unknown> }> = [];
        for (const addition of additions) {
          const bytes = Buffer.from(addition.contents, 'base64');
          const blobSha = gitBlobSha(bytes);
          filesByPath.set(addition.path, { sha: blobSha, bytes });
          blobs.set(blobSha, bytes);
          committed.push({ path: addition.path, payload: JSON.parse(bytes.toString('utf8')) as Record<string, unknown> });
        }
        graphqlCommits.push(committed);
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: newCommitSha } } } });
      }
      return new Response('', { status: 404 });
    });

    // Review Focus #1: spoofed unsigned commit (verified: false, even with author.id === 42)
    commitVerified = false;
    const unsignedPreview = await server.inject({ url: `/api/runs/${r3Id}/takeover-preview`, headers });
    expect(unsignedPreview.statusCode).toBe(200);
    expect(provenanceShas).toEqual([headSha]);
    expect(unsignedPreview.json()).toMatchObject({
      runId: r3Id,
      ownerDeviceName: 'Work-Laptop',
      epoch: 1,
      snapshotBlobSha: r3Sha,
      lastSnapshotAt: nowIso,
      liveDeviceWarning: true,
      provenanceVerified: false,
      provenanceReason: 'UNSIGNED_COMMIT',
      customInstructions: 'Run strict checks',
      pendingFeedback: 'Tighten validation',
      pieceRetryGuidance: [{ pieceId: 'p1', title: 'Piece 1', guidance: 'Keep logs clean' }],
    });

    // Verified owner commit -> provenanceVerified: true
    commitVerified = true;
    const verifiedPreview = await server.inject({ url: `/api/runs/${r3Id}/takeover-preview`, headers });
    expect(verifiedPreview.statusCode).toBe(200);
    expect(verifiedPreview.json()).toMatchObject({
      snapshotBlobSha: r3Sha,
      provenanceVerified: true,
      provenanceReason: null,
    });

    // Tampering with runs/<id>.json at the SAME epoch between preview and POST -> 409 RUN_STATE_CHANGED
    const tamperedBytes = Buffer.from(
      r3Bytes.toString('utf8').replace('Run strict checks', 'Injected unreviewed instructions'),
      'utf8',
    );
    const tamperedSha = gitBlobSha(tamperedBytes);
    filesByPath.set(`runs/${r3Id}.json`, { sha: tamperedSha, bytes: tamperedBytes });
    blobs.set(tamperedSha, tamperedBytes);
    const tamperedTakeover = await server.inject({
      method: 'POST', url: `/api/runs/${r3Id}/takeover`, headers,
      payload: { requestId: 'takeover-tampered', expectedEpoch: 1, expectedBlobSha: r3Sha, copilotAccountId, intent: 'resume' },
    });
    expect(tamperedTakeover.statusCode).toBe(409);
    expect(tamperedTakeover.json()).toMatchObject({ code: 'RUN_STATE_CHANGED' });
    expect(graphqlCommits).toHaveLength(0);
    // Restore original reviewed blob for the rest of the test
    filesByPath.set(`runs/${r3Id}.json`, { sha: r3Sha, bytes: r3Bytes });

    // Stale expectedEpoch -> 409 RUN_STATE_CHANGED
    const staleTakeover = await server.inject({
      method: 'POST', url: `/api/runs/${r3Id}/takeover`, headers,
      payload: { requestId: 'takeover-stale', expectedEpoch: 9, expectedBlobSha: r3Sha, copilotAccountId, intent: 'resume' },
    });
    expect(staleTakeover.statusCode).toBe(409);
    expect(staleTakeover.json()).toMatchObject({ code: 'RUN_STATE_CHANGED' });
    expect(graphqlCommits).toHaveLength(0);

    // Takeover R3 (factory_managed + clearGuidance: true) -> GraphQL CAS commit, transitions to needs_attention (LOCAL_SESSION_TRANSFERRED), flips to owned
    const takeoverBody = {
      requestId: 'takeover-r3', expectedEpoch: 1, expectedBlobSha: r3Sha, copilotAccountId, intent: 'resume', clearGuidance: true,
    };
    const r3Taken = await server.inject({
      method: 'POST', url: `/api/runs/${r3Id}/takeover`, headers, payload: takeoverBody,
    });
    expect(r3Taken.statusCode).toBe(200);
    expect(r3Taken.json()).toMatchObject({
      run: { runId: r3Id, state: 'needs_attention' },
      ownership: { syncMode: 'owned', epoch: 2 },
      attention: { code: 'LOCAL_SESSION_TRANSFERRED' },
    });
    expect(graphqlCommits).toHaveLength(1);
    expect(graphqlCommits[0]!.map((file) => file.path)).toEqual([
      `runs/${r3Id}.json`, ...getBranchMetadataSchemaArtifacts().map((schema) => schema.repositoryPath),
    ]);
    for (const schema of getBranchMetadataSchemaArtifacts()) {
      expect(graphqlCommits[0]!.find((file) => file.path === schema.repositoryPath)?.payload)
        .toEqual(JSON.parse(Buffer.from(schema.bytes).toString('utf8')));
    }
    expect(graphqlCommits[0]![0]!.payload).toMatchObject({
      ownership: { epoch: 2 },
      config: { customInstructions: null },
      status: { state: 'needs_attention', attentionCode: 'LOCAL_SESSION_TRANSFERRED', pendingFeedback: null },
    });

    // Idempotent replay on repeated requestId does NOT issue a second GraphQL commit
    const r3Replay = await server.inject({
      method: 'POST', url: `/api/runs/${r3Id}/takeover`, headers, payload: takeoverBody,
    });
    expect(r3Replay.statusCode).toBe(200);
    expect(graphqlCommits).toHaveLength(1);

    // Review Focus #5: R2 (owned, active) and R1 (mirrored, active) collide on issue #42.
    // Stopping remote R1 via takeover(intent: 'stop') succeeds without violating one_active_run_per_issue!
    const r2DetailBefore = await server.inject({ url: `/api/runs/${r2Id}`, headers });
    expect(r2DetailBefore.statusCode).toBe(200);
    expect(r2DetailBefore.json().duplicateCollisionRunId).toBe(r1Id);

    const stopRemote = await server.inject({
      method: 'POST', url: `/api/runs/${r1Id}/takeover`, headers,
      payload: { requestId: 'stop-r1', expectedEpoch: 1, copilotAccountId, intent: 'stop' },
    });
    expect(stopRemote.statusCode).toBe(200);
    expect(stopRemote.json()).toMatchObject({
      run: { runId: r1Id, state: 'stopping' },
      ownership: { syncMode: 'owned', epoch: 2 },
    });
    expect(graphqlCommits).toHaveLength(2);
    expect(graphqlCommits[1]!.map((file) => file.path)).toEqual([`runs/${r1Id}.json`]);
    expect(graphqlCommits[1]![0]!.payload).toMatchObject({
      ownership: { epoch: 2 },
      status: { state: 'stopping' },
    });
    expect(runStore.run(r2Id)).toMatchObject({ syncMode: 'owned', state: 'planning' });
    expect(runStore.run(r1Id)).toMatchObject({ syncMode: 'owned', state: 'stopping', ownershipEpoch: 2 });
  } finally {
    await world.close();
  }
});

it('handles GraphQL 422 onFastForward conflict without deadlocking and rejects TOCTOU expectedHeadSha mismatch with 409 RUN_STATE_CHANGED', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const { auth, data, server, connection, headers, transport, principal: requester } = world;
  try {
    const copilotAccountId = auth.identity.copilotAccounts(requester).items[0]!.id;
    const runStore = createRunStore(data);
    const ownedRow = data.prepare<[string], { repo_id: string; identity_id: string }>(
      'SELECT repo_id, identity_id FROM repo_connections WHERE id = ?',
    ).get(connection.id)!;

    const nowIso = new Date().toISOString();
    const recentIso = new Date(Date.now() - 60_000).toISOString();
    const gitBlobSha = (bytes: Buffer) =>
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

    const manifestBytes = Buffer.from(
      `${JSON.stringify(buildArtifactManifest({ ownerAlias: 'me', provider: 'github', repositoryId: '91', createdAt: recentIso }), null, 2)}\n`,
      'utf8',
    );
    const manifestBlobSha = gitBlobSha(manifestBytes);

    const rConflictId = 'run-remote-ff-conflict';
    const rToctouId = 'run-remote-toctou-cas';

    const makeSnapBytes = (runId: string, issueNumber: number, epoch: number, deviceId: string, deviceName: string, version: number) =>
      Buffer.from(JSON.stringify({
        schemaVersion: 1,
        kind: 'software-factory-run',
        runId,
        provider: 'github',
        repository: { repositoryId: '91', owner: 'me', name: 'disposable', defaultBranch: 'main' },
        ownership: {
          deviceId,
          deviceName,
          epoch,
          claimedAt: recentIso,
          lastHeartbeatAt: nowIso,
        },
        snapshotVersion: version,
        updatedAt: nowIso,
        createdAt: recentIso,
        requester: { login: 'me', githubId: '42' },
        workItem: {
          key: String(issueNumber),
          parentIssueNumber: issueNumber,
          title: `Remote run #${issueNumber}`,
          issueUrl: `https://github.com/me/disposable/issues/${issueNumber}`,
        },
        config: {
          workMode: 'github_managed',
          customInstructions: null,
          planner: { model: 'claude-sonnet-5', reasoningEffort: null },
          implementer: { model: 'gpt-5', reasoningEffort: null },
          reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
          merger: { model: 'gpt-5', reasoningEffort: null },
          conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        },
        status: {
          state: 'working',
          resumeState: null,
          attentionCode: null,
          attentionNote: null,
          pendingFeedback: null,
          planCorrectionUsed: false,
          pull: null,
        },
        revisions: [],
        pieces: [],
        sessions: [],
        reviewRounds: [],
        costCheckpoints: [],
        conflictStage: null,
        conflictAttempts: [],
        effects: [],
        activity: [],
      }), 'utf8');

    const conflictV1Bytes = makeSnapBytes(rConflictId, 61, 1, 'device-remote-b', 'Work-Laptop', 1);
    const conflictV2Bytes = makeSnapBytes(rConflictId, 61, 2, 'device-remote-c', 'Other-Device', 2);
    const toctouV1Bytes = makeSnapBytes(rToctouId, 62, 1, 'device-remote-b', 'Work-Laptop', 1);
    const toctouV2Bytes = makeSnapBytes(rToctouId, 62, 2, 'device-remote-d', 'Concurrent-Device', 2);
    const conflictV1Sha = gitBlobSha(conflictV1Bytes);
    const conflictV2Sha = gitBlobSha(conflictV2Bytes);
    const toctouV1Sha = gitBlobSha(toctouV1Bytes);
    const toctouV2Sha = gitBlobSha(toctouV2Bytes);

    const hydrateLocal = (runId: string, issueNumber: number, blobSha: string) => {
      runStore.hydrateMirroredRun({
        run: {
          id: runId, requesterId: requester.id, connectionId: connection.id, repoId: ownedRow.repo_id,
          identityId: ownedRow.identity_id, connectionGeneration: 1, copilotAccountId: '',
          repoOwner: 'me', repoName: 'disposable', providerRepoId: '91', defaultBranch: 'main',
          requesterLogin: 'me', requesterGithubId: '42', workItemKey: String(issueNumber), parentIssueNumber: issueNumber,
          title: `Remote run #${issueNumber}`, issueUrl: `https://github.com/me/disposable/issues/${issueNumber}`,
          workMode: 'github_managed', customInstructions: null,
          planner: { model: 'claude-sonnet-5', reasoningEffort: null },
          implementer: { model: 'gpt-5', reasoningEffort: null },
          reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
          merger: { model: 'gpt-5', reasoningEffort: null },
          conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
          state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
          pendingFeedback: null, planCorrectionUsed: false, pull: null,
          nextPollAt: Date.now(), createdAt: Date.now() - 60_000, updatedAt: Date.now(),
          ownerDeviceId: 'device-remote-b', ownerDeviceName: 'Work-Laptop', ownershipEpoch: 1,
          snapshotVersion: 1, remoteBlobSha: blobSha,
        },
        revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
        conflictStage: null, conflictAttempts: [], effects: [], activity: [],
      });
    };
    hydrateLocal(rConflictId, 61, conflictV1Sha);
    hydrateLocal(rToctouId, 62, toctouV1Sha);

    const head1 = '1'.repeat(40);
    const head2 = '2'.repeat(40);
    const head3 = '3'.repeat(40);
    const treeSha = '9'.repeat(40);

    let remoteHead = head1;
    let graphqlCalls = 0;
    let simulateToctouAdvance = false;

    const treeByHead = new Map<string, Array<{ path: string; sha: string; size: number }>>([
      [head1, [
        { path: 'manifest.json', sha: manifestBlobSha, size: manifestBytes.length },
        { path: `runs/${rConflictId}.json`, sha: conflictV1Sha, size: conflictV1Bytes.length },
        { path: `runs/${rToctouId}.json`, sha: toctouV1Sha, size: toctouV1Bytes.length },
      ]],
      [head2, [
        { path: 'manifest.json', sha: manifestBlobSha, size: manifestBytes.length },
        { path: `runs/${rConflictId}.json`, sha: conflictV2Sha, size: conflictV2Bytes.length },
        { path: `runs/${rToctouId}.json`, sha: toctouV1Sha, size: toctouV1Bytes.length },
      ]],
      [head3, [
        { path: 'manifest.json', sha: manifestBlobSha, size: manifestBytes.length },
        { path: `runs/${rConflictId}.json`, sha: conflictV2Sha, size: conflictV2Bytes.length },
        { path: `runs/${rToctouId}.json`, sha: toctouV2Sha, size: toctouV2Bytes.length },
      ]],
    ]);
    const blobs = new Map<string, Buffer>([
      [manifestBlobSha, manifestBytes],
      [conflictV1Sha, conflictV1Bytes],
      [conflictV2Sha, conflictV2Bytes],
      [toctouV1Sha, toctouV1Bytes],
      [toctouV2Sha, toctouV2Bytes],
    ]);

    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, '"etag-1"', ?, ?)
    `).run(connection.id, requester.id, head1, head1, head1, Date.now(), Date.now());

    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
        return Response.json({ object: { sha: remoteHead } }, { headers: { etag: `"etag-${remoteHead.slice(0, 4)}"` } });
      }
      if (url.pathname.endsWith('/contents/manifest.json') && method === 'GET') {
        return Response.json({ type: 'file', sha: manifestBlobSha });
      }
      if (url.pathname === `/repos/me/disposable/git/commits/${head2}` && method === 'GET') {
        return Response.json({ sha: head2, tree: { sha: treeSha }, parents: [{ sha: head1 }] });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${treeSha}` && method === 'GET') {
        return Response.json({ sha: treeSha, truncated: false, tree: [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha }] });
      }
      if (url.pathname === `/repos/me/disposable/compare/${head1}...${head2}` && method === 'GET') {
        return Response.json({
          status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1,
          base_commit: { sha: head1 },
          commits: [{ sha: head2, parents: [{ sha: head1 }] }],
          files: [{ filename: `runs/${rConflictId}.json`, status: 'modified', sha: conflictV2Sha }],
        });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/trees/') && url.searchParams.get('recursive') === '1') {
        const sha = url.pathname.split('/').at(-1)!;
        const entries = treeByHead.get(sha);
        if (!entries) return new Response('', { status: 404 });
        return Response.json({
          sha: treeSha,
          truncated: false,
          tree: entries.map((entry) => ({ ...entry, type: 'blob' })),
        });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/blobs/')) {
        const sha = url.pathname.split('/').at(-1)!;
        const buf = blobs.get(sha);
        if (!buf) return new Response('', { status: 404 });
        if (simulateToctouAdvance && sha === toctouV1Sha) {
          // Simulate background sync / concurrent takeover advancing local artifact_branches head between readRemoteSnapshot and putMetadataBatch!
          simulateToctouAdvance = false;
          remoteHead = head3;
          data.prepare(
            'UPDATE artifact_branches SET last_factory_commit_sha = ?, observed_head_sha = ? WHERE connection_id = ?',
          ).run(head3, head3, connection.id);
        }
        return Response.json({ sha, size: buf.length, encoding: 'base64', content: buf.toString('base64') });
      }
      if (url.pathname === '/graphql' && method === 'POST') {
        graphqlCalls += 1;
        // Another device pushed commit head2 touching runs/<rConflictId>.json just before our commit!
        remoteHead = head2;
        return Response.json({ errors: [{ message: `Expected branch to point to ${head1}, got ${head2}` }] });
      }
      return new Response('', { status: 404 });
    });

    // 1. GraphQL 422 onFastForward conflict touching runs/<rConflictId>.json -> 409 RUN_STATE_CHANGED WITHOUT DEADLOCK, hydrating remote epoch 2
    const ffConflictRes = await server.inject({
      method: 'POST', url: `/api/runs/${rConflictId}/takeover`, headers,
      payload: { requestId: 'takeover-ff-conflict', expectedEpoch: 1, expectedBlobSha: conflictV1Sha, copilotAccountId, intent: 'resume' },
    });
    expect(ffConflictRes.statusCode).toBe(409);
    expect(ffConflictRes.json()).toMatchObject({ code: 'RUN_STATE_CHANGED' });
    expect(graphqlCalls).toBe(1);
    expect(runStore.run(rConflictId)).toMatchObject({
      syncMode: 'mirrored',
      ownershipEpoch: 2,
      ownerDeviceId: 'device-remote-c',
      ownerDeviceName: 'Other-Device',
    });

    // 2. TOCTOU expectedHeadSha mismatch between readRemoteSnapshot (head2) and putMetadataBatch (head3) -> 409 RUN_STATE_CHANGED with ZERO new GraphQL calls, hydrating remote epoch 2
    simulateToctouAdvance = true;
    const toctouRes = await server.inject({
      method: 'POST', url: `/api/runs/${rToctouId}/takeover`, headers,
      payload: { requestId: 'takeover-toctou', expectedEpoch: 1, expectedBlobSha: toctouV1Sha, copilotAccountId, intent: 'resume' },
    });
    expect(toctouRes.statusCode).toBe(409);
    expect(toctouRes.json()).toMatchObject({ code: 'RUN_STATE_CHANGED' });
    expect(graphqlCalls).toBe(1);
    expect(runStore.run(rToctouId)).toMatchObject({
      syncMode: 'mirrored',
      ownershipEpoch: 2,
      ownerDeviceId: 'device-remote-d',
      ownerDeviceName: 'Concurrent-Device',
    });
  } finally {
    await world.close();
  }
});

it('hydrates intervening remote run takeovers after putArtifact fast-forwards so ETag checks never miss step-downs', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  try {
    const { server, headers, connection, transport, data, principal: requester } = world;
    const runStore = createRunStore(data);
    const ownedRunId = world.seed(71, 'github_managed');
    expect(runStore.run(ownedRunId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 1 });

    const image = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const gitBlobSha = (bytes: Buffer) =>
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

    const nowIso = new Date().toISOString();
    const manifestBytes = Buffer.from(
      `${JSON.stringify(buildArtifactManifest({ ownerAlias: 'me', provider: 'github', repositoryId: '91', createdAt: nowIso }), null, 2)}\n`,
      'utf8',
    );
    const manifestBlobSha = gitBlobSha(manifestBytes);
    const remoteTakeoverBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      kind: 'software-factory-run',
      runId: ownedRunId,
      provider: 'github',
      repository: { repositoryId: '91', owner: 'me', name: 'disposable', defaultBranch: 'main' },
      ownership: {
        deviceId: 'device-remote-laptop',
        deviceName: 'Remote-Laptop',
        epoch: 2,
        claimedAt: nowIso,
        lastHeartbeatAt: nowIso,
      },
      snapshotVersion: 3,
      updatedAt: nowIso,
      createdAt: nowIso,
      requester: { login: 'me', githubId: '42' },
      workItem: {
        key: '71',
        parentIssueNumber: 71,
        title: 'Taken over while uploading screenshot',
        issueUrl: 'https://github.com/me/disposable/issues/71',
      },
      config: {
        workMode: 'github_managed',
        customInstructions: null,
        planner: { model: 'claude-sonnet-5', reasoningEffort: null },
        implementer: { model: 'auto', reasoningEffort: null },
        reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
        merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      },
      status: {
        state: 'working',
        resumeState: null,
        attentionCode: null,
        attentionNote: null,
        pendingFeedback: null,
        planCorrectionUsed: false,
        pull: null,
      },
      revisions: [],
      pieces: [],
      sessions: [],
      reviewRounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [],
    }), 'utf8');
    const remoteTakeoverBlobSha = gitBlobSha(remoteTakeoverBytes);

    const head1 = '1'.repeat(40);
    const head2 = '2'.repeat(40);
    const head3 = '3'.repeat(40);
    const tree1 = 'a'.repeat(40);
    const tree2 = 'b'.repeat(40);
    const tree3 = 'c'.repeat(40);
    let remoteHead = head1;
    let remoteEtag = '"etag-1"';
    let updateRefsCalls = 0;
    let uploadedPath = '';
    let uploadedBlobSha = '';

    const blobs = new Map<string, Buffer>([
      [manifestBlobSha, manifestBytes],
      [remoteTakeoverBlobSha, remoteTakeoverBytes],
    ]);

    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, '"etag-1"', ?, ?)
    `).run(connection.id, requester.id, head1, head1, head1, Date.now(), Date.now());

    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, node_id: 'R_kgDO91', private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
        return Response.json({ object: { sha: remoteHead } }, { headers: { etag: remoteEtag } });
      }
      if (url.pathname.startsWith('/repos/me/disposable/contents/') && method === 'GET') {
        const relPath = decodeURIComponent(url.pathname.slice('/repos/me/disposable/contents/'.length));
        const ref = url.searchParams.get('ref');
        if (relPath === 'manifest.json') return Response.json({ type: 'file', sha: manifestBlobSha });
        if (relPath === uploadedPath && ref === head3) return Response.json({ type: 'file', sha: uploadedBlobSha });
        return new Response('', { status: 404 });
      }
      if (url.pathname === '/repos/me/disposable/git/blobs' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { content: string };
        const buf = Buffer.from(body.content, 'base64');
        const sha = gitBlobSha(buf);
        blobs.set(sha, buf);
        uploadedBlobSha = sha;
        return Response.json({ sha }, { status: 201 });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/blobs/') && method === 'GET') {
        const sha = url.pathname.split('/').at(-1)!;
        const buf = blobs.get(sha);
        if (!buf) return new Response('', { status: 404 });
        return Response.json({ sha, size: buf.length, encoding: 'base64', content: buf.toString('base64') });
      }
      if (url.pathname === '/repos/me/disposable/git/trees' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { tree: Array<{ path: string }> };
        uploadedPath = body.tree[0]!.path;
        return Response.json({ sha: tree3 }, { status: 201 });
      }
      if (url.pathname === '/repos/me/disposable/git/commits' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { parents: string[] };
        const commitSha = body.parents[0] === head2 ? head3 : '4'.repeat(40);
        return Response.json({ sha: commitSha }, { status: 201 });
      }
      if (url.pathname === '/graphql' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          variables?: {
            input?: {
              expectedHeadOid?: string;
              fileChanges?: { additions?: Array<{ path: string; contents: string }> };
            };
          };
        };
        updateRefsCalls += 1;
        if (updateRefsCalls === 1) {
          // Intervening remote device took over ownedRunId at head2!
          remoteHead = head2;
          remoteEtag = '"etag-2"';
          return Response.json({ errors: [{ type: 'UNPROCESSABLE', message: 'expectedHeadOid mismatch' }] });
        }
        const addition = body.variables?.input?.fileChanges?.additions?.[0];
        if (addition) {
          uploadedPath = addition.path;
          const buf = Buffer.from(addition.contents, 'base64');
          uploadedBlobSha = gitBlobSha(buf);
          blobs.set(uploadedBlobSha, buf);
        }
        remoteHead = head3;
        remoteEtag = '"etag-3"';
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: head3 } } } });
      }
      if (url.pathname === `/repos/me/disposable/git/commits/${head2}` && method === 'GET') {
        return Response.json({ sha: head2, tree: { sha: tree2 }, parents: [{ sha: head1 }] });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${tree2}` && method === 'GET') {
        return Response.json({
          sha: tree2,
          truncated: false,
          tree: [
            { path: 'manifest.json', type: 'blob', sha: manifestBlobSha },
            { path: 'runs', type: 'tree', sha: 'd'.repeat(40) },
          ],
        });
      }
      if (url.pathname === `/repos/me/disposable/compare/${head1}...${head2}` && method === 'GET') {
        return Response.json({
          status: 'ahead',
          base_commit: { sha: head1 },
          total_commits: 1,
          commits: [{
            sha: head2,
            parents: [{ sha: head1 }],
            author: { id: 42, login: 'me' },
            committer: { id: 19864447, login: 'web-flow' },
            commit: { verification: { verified: true, reason: 'valid' } },
          }],
          files: [{ filename: `runs/${ownedRunId}.json`, status: 'added', sha: remoteTakeoverBlobSha }],
        });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${head3}` && url.searchParams.get('recursive') === '1') {
        return Response.json({
          sha: tree3,
          truncated: false,
          tree: [
            { path: 'manifest.json', type: 'blob', sha: manifestBlobSha, size: manifestBytes.length },
            { path: `runs/${ownedRunId}.json`, type: 'blob', sha: remoteTakeoverBlobSha, size: remoteTakeoverBytes.length },
            { path: uploadedPath, type: 'blob', sha: uploadedBlobSha, size: image.length },
          ],
        });
      }
      if (url.pathname === '/repos/me/disposable/commits' && method === 'GET') {
        const requestedSha = url.searchParams.get('sha') ?? head3;
        return Response.json([{
          sha: requestedSha,
          author: { id: 42, login: 'me' },
          committer: { id: 19864447, login: 'web-flow' },
          commit: { verification: { verified: true, reason: 'valid' } },
        }]);
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${tree1}` && method === 'GET') {
        return Response.json({ sha: tree1, truncated: false, tree: [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha }] });
      }
      return new Response('', { status: 404 });
    });

    const upload = await server.inject({
      method: 'POST',
      url: `/api/connections/${connection.id}/attachments`,
      headers,
      payload: {
        requestId: 'req-ff-stepdown',
        batchId: 'batch-ff-stepdown',
        displayName: 'shot.png',
        mimeType: 'image/png',
        contentBase64: image.toString('base64'),
      },
    });
    expect(upload.statusCode).toBe(201);
    expect(updateRefsCalls).toBe(2);

    // Background hydration triggered after putArtifact released its lock MUST step ownedRunId down to mirrored!
    await vi.waitFor(() => {
      expect(runStore.run(ownedRunId)).toMatchObject({
        syncMode: 'mirrored',
        ownershipEpoch: 2,
        ownerDeviceId: 'device-remote-laptop',
        ownerDeviceName: 'Remote-Laptop',
      });
    }, { timeout: 3000 });
  } finally {
    await world.close();
  }
});

it('succeeds on takeover after an unrelated 422 CAS race, claiming r1 as owned epoch 2 while stepping down remotely taken-over r2', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const { auth, data, server, connection, headers, transport, principal: requester } = world;
  try {
    const copilotAccountId = auth.identity.copilotAccounts(requester).items[0]!.id;
    const runStore = createRunStore(data);
    const ownedRow = data.prepare<[string], { repo_id: string; identity_id: string }>(
      'SELECT repo_id, identity_id FROM repo_connections WHERE id = ?',
    ).get(connection.id)!;

    const nowIso = new Date().toISOString();
    const recentIso = new Date(Date.now() - 60_000).toISOString();
    const gitBlobSha = (bytes: Buffer) =>
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

    const manifestBytes = Buffer.from(
      `${JSON.stringify(buildArtifactManifest({ ownerAlias: 'me', provider: 'github', repositoryId: '91', createdAt: recentIso }), null, 2)}\n`,
      'utf8',
    );
    const manifestBlobSha = gitBlobSha(manifestBytes);

    // Local active owned run r2 on issue #82 (epoch 1)
    const r2Id = world.seed(82, 'github_managed');
    expect(runStore.run(r2Id)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 1 });

    const r1Id = 'run-mirrored-cas-race-r1';
    const makeSnapBytes = (
      runId: string,
      issueNumber: number,
      epoch: number,
      deviceId: string,
      deviceName: string,
      version: number,
    ) => Buffer.from(JSON.stringify({
      schemaVersion: 1,
      kind: 'software-factory-run',
      runId,
      provider: 'github',
      repository: { repositoryId: '91', owner: 'me', name: 'disposable', defaultBranch: 'main' },
      ownership: {
        deviceId,
        deviceName,
        epoch,
        claimedAt: recentIso,
        lastHeartbeatAt: nowIso,
      },
      snapshotVersion: version,
      updatedAt: nowIso,
      createdAt: recentIso,
      requester: { login: 'me', githubId: '42' },
      workItem: {
        key: String(issueNumber),
        parentIssueNumber: issueNumber,
        title: `Run #${issueNumber}`,
        issueUrl: `https://github.com/me/disposable/issues/${issueNumber}`,
      },
      config: {
        workMode: 'github_managed',
        customInstructions: null,
        planner: { model: 'claude-sonnet-5', reasoningEffort: null },
        implementer: { model: 'auto', reasoningEffort: null },
        reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
        merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      },
      status: {
        state: 'working',
        resumeState: null,
        attentionCode: null,
        attentionNote: null,
        pendingFeedback: null,
        planCorrectionUsed: false,
        pull: null,
      },
      revisions: [],
      pieces: [],
      sessions: [],
      reviewRounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [],
    }), 'utf8');

    const r1V1Bytes = makeSnapBytes(r1Id, 81, 1, 'device-remote-b', 'Work-Laptop', 1);
    const r2RemoteTakeoverBytes = makeSnapBytes(r2Id, 82, 2, 'device-remote-c', 'Remote-Desktop', 3);
    const r1V1Sha = gitBlobSha(r1V1Bytes);
    const r2RemoteTakeoverSha = gitBlobSha(r2RemoteTakeoverBytes);

    runStore.hydrateMirroredRun({
      run: {
        id: r1Id, requesterId: requester.id, connectionId: connection.id, repoId: ownedRow.repo_id,
        identityId: ownedRow.identity_id, connectionGeneration: 1, copilotAccountId: '',
        repoOwner: 'me', repoName: 'disposable', providerRepoId: '91', defaultBranch: 'main',
        requesterLogin: 'me', requesterGithubId: '42', workItemKey: '81', parentIssueNumber: 81,
        title: 'Run #81', issueUrl: 'https://github.com/me/disposable/issues/81',
        workMode: 'github_managed', customInstructions: null,
        planner: { model: 'claude-sonnet-5', reasoningEffort: null },
        implementer: { model: 'auto', reasoningEffort: null },
        reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
        merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
        pendingFeedback: null, planCorrectionUsed: false, pull: null,
        nextPollAt: Date.now(), createdAt: Date.now() - 60_000, updatedAt: Date.now(),
        ownerDeviceId: 'device-remote-b', ownerDeviceName: 'Work-Laptop', ownershipEpoch: 1,
        snapshotVersion: 1, remoteBlobSha: r1V1Sha,
      },
      revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
      conflictStage: null, conflictAttempts: [], effects: [], activity: [],
    });

    const head1 = '1'.repeat(40);
    const head2 = '2'.repeat(40);
    const head3 = '3'.repeat(40);
    const treeSha = '9'.repeat(40);

    let remoteHead = head1;
    let graphqlCalls = 0;
    const treeByHead = new Map<string, Array<{ path: string; sha: string; size: number }>>([
      [head1, [
        { path: 'manifest.json', sha: manifestBlobSha, size: manifestBytes.length },
        { path: `runs/${r1Id}.json`, sha: r1V1Sha, size: r1V1Bytes.length },
      ]],
      [head2, [
        { path: 'manifest.json', sha: manifestBlobSha, size: manifestBytes.length },
        { path: `runs/${r1Id}.json`, sha: r1V1Sha, size: r1V1Bytes.length },
        { path: `runs/${r2Id}.json`, sha: r2RemoteTakeoverSha, size: r2RemoteTakeoverBytes.length },
      ]],
    ]);
    const blobs = new Map<string, Buffer>([
      [manifestBlobSha, manifestBytes],
      [r1V1Sha, r1V1Bytes],
      [r2RemoteTakeoverSha, r2RemoteTakeoverBytes],
    ]);

    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, '"etag-1"', ?, ?)
    `).run(connection.id, requester.id, head1, head1, head1, Date.now(), Date.now());

    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
        return Response.json({ object: { sha: remoteHead } }, { headers: { etag: `"etag-${remoteHead.slice(0, 4)}"` } });
      }
      if (url.pathname.endsWith('/contents/manifest.json') && method === 'GET') {
        return Response.json({ type: 'file', sha: manifestBlobSha });
      }
      if (url.pathname === `/repos/me/disposable/git/commits/${head2}` && method === 'GET') {
        return Response.json({ sha: head2, tree: { sha: treeSha }, parents: [{ sha: head1 }] });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${treeSha}` && method === 'GET') {
        return Response.json({ sha: treeSha, truncated: false, tree: [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha }] });
      }
      if (url.pathname === `/repos/me/disposable/compare/${head1}...${head2}` && method === 'GET') {
        return Response.json({
          status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1,
          base_commit: { sha: head1 },
          commits: [{ sha: head2, parents: [{ sha: head1 }] }],
          files: [{ filename: `runs/${r2Id}.json`, status: 'added', sha: r2RemoteTakeoverSha }],
        });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/trees/') && url.searchParams.get('recursive') === '1') {
        const sha = url.pathname.split('/').at(-1)!;
        const entries = treeByHead.get(sha);
        if (!entries) return new Response('', { status: 404 });
        return Response.json({
          sha: treeSha,
          truncated: false,
          tree: entries.map((entry) => ({ ...entry, type: 'blob' })),
        });
      }
      if (url.pathname === '/repos/me/disposable/commits' && method === 'GET') {
        const requestedSha = url.searchParams.get('sha') ?? head2;
        return Response.json([{
          sha: requestedSha,
          author: { id: 42, login: 'me' },
          committer: { id: 19864447, login: 'web-flow' },
          commit: { verification: { verified: true, reason: 'valid' } },
        }]);
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/blobs/')) {
        const sha = url.pathname.split('/').at(-1)!;
        const buf = blobs.get(sha);
        if (!buf) return new Response('', { status: 404 });
        return Response.json({ sha, size: buf.length, encoding: 'base64', content: buf.toString('base64') });
      }
      if (url.pathname === '/graphql' && method === 'POST') {
        graphqlCalls += 1;
        const body = JSON.parse(String(init?.body)) as {
          variables: { input: { expectedHeadOid: string; fileChanges: { additions: Array<{ path: string; contents: string }> } } };
        };
        if (graphqlCalls === 1) {
          expect(body.variables.input.expectedHeadOid).toBe(head1);
          // Another device took over unrelated r2 at head2!
          remoteHead = head2;
          return Response.json({ errors: [{ message: `Expected branch to point to ${head1}, got ${head2}` }] });
        }
        expect(body.variables.input.expectedHeadOid).toBe(head2);
        const addition = body.variables.input.fileChanges.additions[0]!;
        const r1V2Bytes = Buffer.from(addition.contents, 'base64');
        const r1V2Sha = gitBlobSha(r1V2Bytes);
        blobs.set(r1V2Sha, r1V2Bytes);
        treeByHead.set(head3, [
          { path: 'manifest.json', sha: manifestBlobSha, size: manifestBytes.length },
          { path: `runs/${r1Id}.json`, sha: r1V2Sha, size: r1V2Bytes.length },
          { path: `runs/${r2Id}.json`, sha: r2RemoteTakeoverSha, size: r2RemoteTakeoverBytes.length },
        ]);
        remoteHead = head3;
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: head3 } } } });
      }
      return new Response('', { status: 404 });
    });

    const res = await server.inject({
      method: 'POST',
      url: `/api/runs/${r1Id}/takeover`,
      headers,
      payload: { requestId: 'takeover-r1-cas-race', expectedEpoch: 1, expectedBlobSha: r1V1Sha, copilotAccountId, intent: 'resume' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      run: { runId: r1Id, state: 'working' },
      ownership: { syncMode: 'owned', epoch: 2 },
    });
    expect(graphqlCalls).toBe(2);

    expect(runStore.run(r1Id)).toMatchObject({
      syncMode: 'owned',
      ownershipEpoch: 2,
    });
    expect(runStore.run(r2Id)).toMatchObject({
      syncMode: 'mirrored',
      ownershipEpoch: 2,
      ownerDeviceId: 'device-remote-c',
      ownerDeviceName: 'Remote-Desktop',
    });
    expect(createArtifactBranchStore(data).get(connection.id)).toMatchObject({
      lastFactoryCommitSha: head3, lastHydratedCommitSha: head3,
    });
  } finally {
    await world.close();
  }
});

it('verifies signed owner commit provenance before stepping down a locally owned run and avoids /commits calls on normal mirror hydration', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const { auth, data, connection, transport, principal: requester } = world;
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const copilotAccountId = auth.identity.copilotAccounts(requester).items[0]!.id;
    const runStore = createRunStore(data);
    const ownedRow = data.prepare<[string], { repo_id: string; identity_id: string }>(
      'SELECT repo_id, identity_id FROM repo_connections WHERE id = ?',
    ).get(connection.id)!;

    const gitBlobSha = (bytes: Buffer) =>
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

    const ownedRunId = runStore.createRun({
      requesterId: requester.id,
      connectionId: connection.id,
      repoId: ownedRow.repo_id,
      identityId: ownedRow.identity_id,
      connectionGeneration: 1,
      copilotAccountId,
      repoOwner: 'me',
      repoName: 'disposable',
      providerRepoId: '91',
      defaultBranch: 'main',
      requesterLogin: 'me',
      requesterGithubId: '42',
      workItemKey: '301',
      parentIssueNumber: 301,
      title: 'Protected local run',
      issueUrl: 'https://github.com/me/disposable/issues/301',
      workMode: 'github_managed',
      planner: { model: 'gpt-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      ownerDeviceId: 'device-local-a',
      ownerDeviceName: 'Local-Desktop',
    });
    auth.metadataSync.enqueueRunSnapshot(connection.id, requester.id, ownedRunId, 1, { urgent: true });

    const nowIso = new Date().toISOString();
    const makeRunBlob = (runId: string, issueNum: number, epoch: number) => Buffer.from(JSON.stringify({
      schemaVersion: 1,
      kind: 'software-factory-run',
      runId,
      provider: 'github',
      repository: { repositoryId: '91', owner: 'me', name: 'disposable', defaultBranch: 'main' },
      ownership: {
        deviceId: 'device-remote-x',
        deviceName: 'Remote-Box',
        epoch,
        claimedAt: nowIso,
        lastHeartbeatAt: nowIso,
      },
      snapshotVersion: 2,
      updatedAt: nowIso,
      createdAt: nowIso,
      requester: { login: 'me', githubId: '42' },
      workItem: {
        key: String(issueNum),
        parentIssueNumber: issueNum,
        title: `Run ${issueNum}`,
        issueUrl: `https://github.com/me/disposable/issues/${issueNum}`,
      },
      config: {
        workMode: 'github_managed',
        customInstructions: null,
        planner: { model: 'gpt-5', reasoningEffort: null },
        implementer: { model: 'auto', reasoningEffort: null },
        reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
        merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      },
      status: {
        state: 'working',
        resumeState: null,
        attentionCode: null,
        attentionNote: null,
        pendingFeedback: null,
        planCorrectionUsed: false,
        pull: null,
      },
      revisions: [],
      pieces: [],
      sessions: [],
      reviewRounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [],
    }), 'utf8');

    const mirrorOnlyBytes = makeRunBlob('run-mirror-only', 302, 1);
    const mirrorOnlySha = gitBlobSha(mirrorOnlyBytes);
    const stepDownBytes = makeRunBlob(ownedRunId, 301, 2);
    const stepDownSha = gitBlobSha(stepDownBytes);
    const head1 = '1'.repeat(40);
    const head2 = '2'.repeat(40);
    const head3 = '3'.repeat(40);

    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, '"etag-1"', ?, ?)
    `).run(connection.id, requester.id, head1, head1, head1, Date.now(), Date.now());

    const commitQueries: Array<{ sha: string | null; path: string | null }> = [];
    let commitProvenance: 'unsigned' | 'collaborator' | 'provider_error' | 'verified_owner' = 'unsigned';

    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${head1}` && url.searchParams.get('recursive') === '1') {
        return Response.json({
          sha: '9'.repeat(40),
          truncated: false,
          tree: [{ path: 'runs/run-mirror-only.json', type: 'blob', sha: mirrorOnlySha, size: mirrorOnlyBytes.length }],
        });
      }
      if (
        (url.pathname === `/repos/me/disposable/git/trees/${head2}` || url.pathname === `/repos/me/disposable/git/trees/${head3}`)
        && url.searchParams.get('recursive') === '1'
      ) {
        return Response.json({
          sha: '9'.repeat(40),
          truncated: false,
          tree: [
            { path: 'runs/run-mirror-only.json', type: 'blob', sha: mirrorOnlySha, size: mirrorOnlyBytes.length },
            { path: `runs/${ownedRunId}.json`, type: 'blob', sha: stepDownSha, size: stepDownBytes.length },
          ],
        });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/blobs/')) {
        const sha = url.pathname.split('/').at(-1)!;
        const buf = sha === mirrorOnlySha ? mirrorOnlyBytes : sha === stepDownSha ? stepDownBytes : undefined;
        if (!buf) return new Response('', { status: 404 });
        return Response.json({ sha, size: buf.length, encoding: 'base64', content: buf.toString('base64') });
      }
      if (url.pathname === '/repos/me/disposable/commits' && method === 'GET') {
        commitQueries.push({ sha: url.searchParams.get('sha'), path: url.searchParams.get('path') });
        if (commitProvenance === 'provider_error') {
          return new Response('upstream unavailable', { status: 503 });
        }
        if (commitProvenance === 'unsigned') {
          return Response.json([{
            sha: url.searchParams.get('sha') ?? head2,
            author: { id: 42, login: 'me' },
            committer: { id: 42, login: 'me' },
            commit: { verification: { verified: false, reason: 'unsigned' } },
          }]);
        }
        if (commitProvenance === 'collaborator') {
          return Response.json([{
            sha: url.searchParams.get('sha') ?? head2,
            author: { id: 99999, login: 'collab' },
            committer: { id: 19864447, login: 'web-flow' },
            commit: { verification: { verified: true, reason: 'valid' } },
          }]);
        }
        return Response.json([{
          sha: url.searchParams.get('sha') ?? head3,
          author: { id: 42, login: 'me' },
          committer: { id: 19864447, login: 'web-flow' },
          commit: { verification: { verified: true, reason: 'valid' } },
        }]);
      }
      return new Response('', { status: 404 });
    });

    // 1. Normal mirror hydration makes ZERO /commits calls.
    expect(await auth.metadataSync.hydrateConnection(requester, connection.id, head1)).toEqual({
      workItemsHydrated: 0, runsHydrated: 1, skippedInvalid: 0,
    });
    expect(commitQueries).toEqual([]);
    expect(runStore.run('run-mirror-only')?.syncMode).toBe('mirrored');

    // 2. Unsigned higher-epoch commit does NOT step down owned run, preserves local state/outbox, does not sync blob, flags branch drifted.
    commitProvenance = 'unsigned';
    createArtifactBranchStore(data).advanceHead(connection.id, { commitSha: head2 });
    expect(await auth.metadataSync.hydrateConnection(requester, connection.id, head2)).toEqual({
      workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 1,
    });
    expect(commitQueries).toEqual([{ sha: head2, path: `runs/${ownedRunId}.json` }]);
    expect(runStore.run(ownedRunId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 1, title: 'Protected local run' });
    expect(data.prepare(
      "SELECT state, reason_code, observed_head_sha, last_hydrated_commit_sha FROM artifact_branches WHERE connection_id = ?",
    ).get(connection.id)).toEqual({
      state: 'drifted',
      reason_code: 'EXTERNAL_COMMITS_DETECTED',
      observed_head_sha: head2,
      last_hydrated_commit_sha: head1,
    });
    expect(data.prepare(
      'SELECT blob_sha FROM synced_artifact_blobs WHERE connection_id = ? AND repository_path = ?',
    ).get(connection.id, `runs/${ownedRunId}.json`)).toBeUndefined();
    expect(data.prepare(
      "SELECT entity_key FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_kind = 'run' AND entity_key = ?",
    ).all(connection.id, ownedRunId)).toHaveLength(1);

    // 3. Collaborator-signed commit is also rejected without stepping down.
    commitProvenance = 'collaborator';
    expect(await auth.metadataSync.hydrateConnection(requester, connection.id, head2)).toEqual({
      workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 1,
    });
    expect(runStore.run(ownedRunId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 1 });

    // A later verified Git head cannot release the hold while its ownership check is unavailable.
    createArtifactBranchStore(data).markReady(connection.id, { lastFactoryCommitSha: head3, observedHeadSha: head3 });
    commitProvenance = 'provider_error';
    await expect(auth.metadataSync.hydrateConnection(requester, connection.id, head3)).rejects.toMatchObject({
      code: 'TEMPORARILY_UNAVAILABLE',
    });
    expect(runStore.run(ownedRunId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 1 });
    expect(data.prepare(
      'SELECT state, reason_code, last_hydrated_commit_sha FROM artifact_branches WHERE connection_id = ?',
    ).get(connection.id)).toEqual({
      state: 'drifted',
      reason_code: 'EXTERNAL_COMMITS_DETECTED',
      last_hydrated_commit_sha: head1,
    });
    expect(data.prepare(
      "SELECT entity_key FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_kind = 'run' AND entity_key = ?",
    ).all(connection.id, ownedRunId)).toHaveLength(1);

    // 4. GitHub-signed owner commit DOES step down the locally owned run cleanly, cancels outbox, and advances hydration watermark.
    commitProvenance = 'verified_owner';
    expect(await auth.metadataSync.hydrateConnection(requester, connection.id, head3)).toEqual({
      workItemsHydrated: 0, runsHydrated: 1, skippedInvalid: 0,
    });
    expect(commitQueries.at(-1)).toEqual({ sha: head3, path: `runs/${ownedRunId}.json` });
    expect(runStore.run(ownedRunId)).toMatchObject({
      syncMode: 'mirrored',
      ownershipEpoch: 2,
      ownerDeviceId: 'device-remote-x',
    });
    expect(data.prepare(
      "SELECT entity_key FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_kind = 'run' AND entity_key = ?",
    ).all(connection.id, ownedRunId)).toEqual([]);
    expect(data.prepare(
      'SELECT state, last_hydrated_commit_sha FROM artifact_branches WHERE connection_id = ?',
    ).get(connection.id)).toEqual({ state: 'ready', last_hydrated_commit_sha: head3 });
  } finally {
    warnSpy.mockRestore();
    await world.close();
  }
});

/** What another device publishes after taking the run over: the next ownership epoch, waiting for the same merge. */
function takeoverSnapshot({ runId, issue, headSha, workMode, mixed = false }: {
  runId: string; issue: number; headSha: string; workMode: WorkMode; mixed?: boolean;
}): Buffer {
  const nowIso = new Date().toISOString();
  return Buffer.from(JSON.stringify({
    schemaVersion: 1,
    kind: 'software-factory-run',
    runId,
    provider: 'github',
    repository: { repositoryId: '91', owner: 'me', name: 'disposable', defaultBranch: 'main' },
    ownership: {
      deviceId: 'device-remote-b',
      deviceName: 'Remote-Mac',
      epoch: 2,
      claimedAt: nowIso,
      lastHeartbeatAt: nowIso,
    },
    snapshotVersion: 2,
    updatedAt: nowIso,
    createdAt: nowIso,
    requester: { login: 'me', githubId: '42' },
    workItem: {
      key: String(issue),
      parentIssueNumber: issue,
      title: 'Lagging hydration merge run',
      issueUrl: `https://github.com/me/disposable/issues/${issue}`,
    },
    config: {
      workMode,
      customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state: 'ready_for_review',
      resumeState: null,
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: null,
      planCorrectionUsed: false,
      pull: { number: issue, url: `https://github.com/me/disposable/pull/${issue}`, headSha, draft: false },
    },
    revisions: [], pieces: [], sessions: mixed ? [{
      id: 'planner-session', pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, sessionUrl: null, headSha: null, pendingTurnId: null,
      providerState: null, observedAt: null, active: false, usageSource: null, usage: null,
      createdAt: nowIso, updatedAt: nowIso,
    }] : [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  }), 'utf8');
}

it.each(['schema', 'runtime', 'mixed sessions', 'prior drift', 'provider', 'missing blob'] as const)('blocks rejected %s hydration until a repaired branch is verified and ownership steps down', async (conflict) => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const { auth, data, server, connection, headers, transport, principal: requester } = world;
  try {
    const copilotAccountId = auth.identity.copilotAccounts(requester).items[0]!.id;
    const runStore = createRunStore(data);
    const ownedRow = data.prepare<[string], { repo_id: string; identity_id: string }>(
      'SELECT repo_id, identity_id FROM repo_connections WHERE id = ?',
    ).get(connection.id)!;

    const headSha = 'a'.repeat(40);
    const runId = runStore.createRun({
      requesterId: requester.id,
      connectionId: connection.id,
      repoId: ownedRow.repo_id,
      identityId: ownedRow.identity_id,
      connectionGeneration: 1,
      copilotAccountId,
      repoOwner: 'me',
      repoName: 'disposable',
      providerRepoId: '91',
      defaultBranch: 'main',
      requesterLogin: 'me',
      requesterGithubId: '42',
      workItemKey: '401',
      parentIssueNumber: 401,
      title: 'Lagging hydration merge run',
      issueUrl: 'https://github.com/me/disposable/issues/401',
      workMode: 'github_managed',
      planner: { model: 'gpt-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      ownerDeviceId: 'device-local-a',
      ownerDeviceName: 'Local-Desktop',
    });
    runStore.transition(runId, ['planning'], 'ready_for_review');
    runStore.setPull(runId, { number: 401, url: 'https://github.com/me/disposable/pull/401', headSha, draft: false });

    const nowIso = new Date().toISOString();
    const disputed = conflict === 'runtime' || conflict === 'mixed sessions' || conflict === 'prior drift';
    const makeTakeover = (workMode: WorkMode, mixed = false) => takeoverSnapshot({ runId, issue: 401, headSha, workMode, mixed });
    const gitBlobSha = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    let takeoverBytes = makeTakeover(disputed && conflict !== 'mixed sessions' ? 'factory_managed' : 'github_managed', conflict === 'mixed sessions');
    let takeoverSha = gitBlobSha(takeoverBytes);

    const commit1 = '1'.repeat(40);
    const commit2 = '2'.repeat(40);
    const commit3 = '3'.repeat(40);
    const repair = '5'.repeat(40);
    let currentHead = commit2;
    let moved = false;
    // Simulate a previous poll that advanced last_factory_commit_sha to commit2, while hydration failed (watermark still at commit1).
    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, last_hydrated_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, ?, '"etag-2"', ?, ?)
    `).run(connection.id, requester.id, commit1, commit2, commit1, commit2, Date.now(), Date.now());
    if (conflict === 'prior drift') {
      // An earlier installation only recorded branch drift. By the next Sync an attachment has landed.
      createArtifactBranchStore(data).markDrifted(connection.id, {
        reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: commit2,
      });
      currentHead = commit3;
    }

    const invalidSchema = Buffer.from('{"type":"string"}');
    const invalidSchemaSha = createHash('sha1').update(`blob ${invalidSchema.length}\0`).update(invalidSchema).digest('hex');
    const manifest = Buffer.from(JSON.stringify(buildArtifactManifest({
      ownerAlias: 'me', provider: 'github', repositoryId: '91', createdAt: nowIso,
    })));
    const manifestSha = gitBlobSha(manifest);
    const mergeCalls: string[] = [];
    let metadataWrites = 0;
    let missingBlob = conflict === 'missing blob';
    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
        const sha = moved ? commit3 : currentHead;
        const etag = `"etag-${sha[0]}"`;
        return new Headers(init?.headers).get('if-none-match') === etag
          ? new Response(null, { status: 304, headers: { etag } })
          : Response.json({ object: { sha } }, { headers: { etag } });
      }
      if (url.pathname.endsWith('/contents/manifest.json')) return Response.json({ type: 'file', sha: manifestSha });
      if (url.pathname.endsWith(`/git/blobs/${manifestSha}`)) {
        return Response.json({ sha: manifestSha, size: manifest.length, encoding: 'base64', content: manifest.toString('base64') });
      }
      if (url.pathname.endsWith(`/contents/runs/${runId}.json`)) return Response.json({ type: 'file', sha: takeoverSha });
      const parent = currentHead === repair ? commit3 : currentHead === commit3 ? commit2 : commit1;
      if (url.pathname.endsWith(`/git/commits/${currentHead}`)) {
        return Response.json({ tree: { sha: '9'.repeat(40) }, parents: [{ sha: parent }] });
      }
      if (url.pathname.endsWith(`/compare/${parent}...${currentHead}`)) {
        return Response.json({
          status: 'ahead', ahead_by: 1, total_commits: 1, base_commit: { sha: parent },
          commits: [{
            sha: currentHead, parents: [{ sha: parent }], author: { id: 42 }, committer: { id: 42 },
            commit: { verification: { verified: true } },
          }],
          files: currentHead === repair
            ? [{ filename: `runs/${runId}.json`, status: 'modified', sha: takeoverSha }]
            : [{ filename: 'attachments/550e8400-e29b-41d4-a716-446655440000.png', status: 'added', sha: 'd'.repeat(40) }],
        });
      }
      if (url.pathname.endsWith(`/git/trees/${'9'.repeat(40)}`)) {
        return Response.json({ truncated: false, tree: [
          { path: 'manifest.json', type: 'blob', sha: manifestSha, size: manifest.length },
          { path: 'runs', type: 'tree', sha: '8'.repeat(40) },
          ...(currentHead !== commit2 ? [{ path: 'attachments', type: 'tree', sha: '7'.repeat(40) }] : []),
        ] });
      }
      if (url.pathname === '/graphql' && method === 'POST') {
        metadataWrites++;
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: '4'.repeat(40) } } } });
      }
      if ((url.pathname === `/repos/me/disposable/git/trees/${currentHead}` ||
        (conflict === 'prior drift' && url.pathname === `/repos/me/disposable/git/trees/${commit2}`)) &&
        url.searchParams.get('recursive') === '1') {
        return Response.json({
          sha: '9'.repeat(40),
          truncated: false,
          tree: [
            ...(currentHead === commit2 && conflict === 'schema' ? [{ path: RUN_METADATA_SCHEMA_PATH, type: 'blob', sha: invalidSchemaSha, size: invalidSchema.length }] : []),
            { path: `runs/${runId}.json`, type: 'blob', sha: takeoverSha, size: takeoverBytes.length },
          ],
        });
      }
      if (url.pathname === `/repos/me/disposable/git/blobs/${invalidSchemaSha}` && method === 'GET') {
        return Response.json({
          sha: invalidSchemaSha, size: invalidSchema.length, encoding: 'base64', content: invalidSchema.toString('base64'),
        });
      }
      if (url.pathname === `/repos/me/disposable/git/blobs/${takeoverSha}` && method === 'GET') {
        if (conflict === 'provider' && currentHead === commit2) return new Response(null, { status: 503 });
        if (missingBlob) return new Response(null, { status: 404 });
        return Response.json({
          sha: takeoverSha,
          size: takeoverBytes.length,
          encoding: 'base64',
          content: takeoverBytes.toString('base64'),
        });
      }
      if (url.pathname === '/repos/me/disposable/commits' && method === 'GET') {
        return Response.json([{
          sha: disputed && currentHead === commit3 ? commit2 : currentHead,
          author: { id: 42, login: 'me' },
          committer: { id: 19864447, login: 'web-flow' },
          commit: { verification: { verified: true, reason: 'valid' } },
        }]);
      }
      if (url.pathname.endsWith('/merge') && method === 'PUT') {
        mergeCalls.push(`${method} ${url.pathname}`);
        return Response.json({ merged: true, sha: '9'.repeat(40) });
      }
      return new Response('', { status: 404 });
    });

    auth.metadataSync.enqueueRunSnapshot(connection.id, requester.id, runId, 1, { urgent: true });
    if (missingBlob) {
      // Jobs can observe the head before any run operation has tried to hydrate its claim.
      await auth.portal.slices.jobs!.sync(requester, { connectionId: connection.id });
      await auth.metadataSync.flushDueOutbox();
      expect(metadataWrites).toBe(0);
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const requestId of ['req-rejected-snapshot-1', 'req-rejected-snapshot-2']) {
        const rejectedMerge = await server.inject({
          method: 'POST',
          url: `/api/runs/${runId}/merge`,
          headers,
          payload: { requestId, method: 'squash', expectedHeadSha: headSha },
        });
        if (disputed) {
          expect(data.prepare(
            'SELECT state, last_hydrated_commit_sha FROM artifact_branches WHERE connection_id = ?',
          ).get(connection.id)).toEqual({ state: 'drifted', last_hydrated_commit_sha: commit1 });
        }
        expect(rejectedMerge.statusCode).toBe(503);
        expect(rejectedMerge.json().code).toBe('TEMPORARILY_UNAVAILABLE');
      }
    } finally {
      warn.mockRestore();
    }
    expect(mergeCalls).toEqual([]);
    expect(runStore.run(runId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 1, state: 'ready_for_review', workMode: 'github_managed' });
    expect(data.prepare(
      'SELECT last_hydrated_commit_sha FROM artifact_branches WHERE connection_id = ?',
    ).get(connection.id)).toEqual({ last_hydrated_commit_sha: commit1 });
    const jobs = await auth.portal.slices.jobs!.sync(requester, { connectionId: connection.id });
    await auth.metadataSync.flushDueOutbox();
    expect(metadataWrites).toBe(0);
    if (disputed) expect(jobs.repositories[0]?.syncErrorCode).toBe('EXTERNAL_COMMITS_DETECTED');
    const deferred = {
      runtime: 'ARTIFACT_BRANCH_DRIFTED', 'mixed sessions': 'ARTIFACT_BRANCH_DRIFTED', 'prior drift': 'ARTIFACT_BRANCH_DRIFTED',
      schema: 'METADATA_SCHEMA_INVALID',
      provider: 'PROVIDER_ERROR', 'missing blob': 'TEMPORARILY_UNAVAILABLE',
    };
    expect(data.prepare(
      "SELECT last_error_code FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_kind = 'run' AND entity_key = ?",
    ).get(connection.id, runId)).toEqual({ last_error_code: deferred[conflict] });
    expect(data.prepare(
      'SELECT last_hydrated_commit_sha FROM artifact_branches WHERE connection_id = ?',
    ).get(connection.id)).toEqual({ last_hydrated_commit_sha: commit1 });

    if (missingBlob) {
      missingBlob = false;
      await auth.metadataSync.pollBranches();
      expect(runStore.run(runId)).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 2 });
      expect(data.prepare('SELECT entity_key FROM artifact_metadata_outbox WHERE entity_key = ?').get(runId)).toBeUndefined();
      expect(data.prepare('SELECT last_hydrated_commit_sha FROM artifact_branches WHERE connection_id = ?')
        .get(connection.id)).toEqual({ last_hydrated_commit_sha: commit2 });
      return;
    }

    moved = true;
    const refresh = vi.spyOn(auth.metadataSync, 'refreshConnection').mockImplementationOnce(async () => {
      data.prepare("UPDATE artifact_branches SET state = 'drifted', reason_code = 'EXTERNAL_COMMITS_DETECTED', observed_head_sha = ? WHERE connection_id = ?")
        .run(commit3, connection.id);
      return undefined;
    });
    for (const requestId of ['req-drifted-1', 'req-drifted-2']) {
      const response = await server.inject({
        method: 'POST', url: `/api/runs/${runId}/merge`, headers,
        payload: { requestId, method: 'squash', expectedHeadSha: headSha },
      });
      expect(response.statusCode).toBe(503);
    }
    expect(refresh).toHaveBeenCalledTimes(disputed ? 0 : 1);
    refresh.mockRestore();
    expect(mergeCalls).toEqual([]);

    moved = false;
    currentHead = commit3;
    if (disputed) {
      // The attachment is signed but the run blob still contains the original conflicting claim.
      const unrelated = await auth.portal.slices.jobs!.sync(requester, { connectionId: connection.id });
      await expect(auth.portal.slices.jobs!.create(requester, connection.id, {
        requestId: 'blocked-job', name: 'Weekly inventory', description: 'Report', instructions: 'Review inventory.',
        contract: {
          cron: '30 7 * * 1', timezone: 'UTC', targetBranch: 'main', model: 'gpt-5', reasoningEffort: 'medium',
          runtime: 'factory_managed', skills: [], mcpServers: [], outputPolicy: 'report_only',
        },
      })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
      expect(unrelated.repositories[0]?.syncErrorCode).toBe('EXTERNAL_COMMITS_DETECTED');
      expect(metadataWrites).toBe(0);
      expect(data.prepare('SELECT state, last_hydrated_commit_sha FROM artifact_branches WHERE connection_id = ?')
        .get(connection.id)).toEqual({ state: 'drifted', last_hydrated_commit_sha: commit1 });
    }

    takeoverBytes = makeTakeover('github_managed');
    takeoverSha = gitBlobSha(takeoverBytes);
    if (disputed) {
      currentHead = repair;
      const repaired = await auth.portal.slices.jobs!.sync(requester, { connectionId: connection.id });
      expect(repaired.repositories[0]).toMatchObject({ artifactBranch: { state: 'ready' }, syncErrorCode: null });
      expect(runStore.run(runId)).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 2 });
    } else {
      data.prepare("UPDATE artifact_branches SET state = 'ready', reason_code = NULL, last_factory_commit_sha = ?, observed_head_sha = ?, etag = ? WHERE connection_id = ?")
        .run(commit3, commit3, '"etag-3"', connection.id);
    }
    const mergeRes = await server.inject({
      method: 'POST',
      url: `/api/runs/${runId}/merge`,
      headers,
      payload: { requestId: 'req-lagging-304', method: 'squash', expectedHeadSha: headSha },
    });
    expect(mergeRes.statusCode).toBe(409);
    expect(mergeRes.json().code).toBe('RUN_MIRRORED');
    expect(mergeCalls).toEqual([]);
    expect(runStore.run(runId)).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 2 });
    expect(data.prepare('SELECT entity_key FROM artifact_metadata_outbox WHERE entity_key = ?').get(runId)).toBeUndefined();
    expect(data.prepare(
      'SELECT last_hydrated_commit_sha FROM artifact_branches WHERE connection_id = ?',
    ).get(connection.id)).toEqual({ last_hydrated_commit_sha: currentHead });
  } finally {
    await world.close();
  }
});

it.each([
  { unreadable: 'work item', head: 'known' }, { unreadable: 'work item', head: 'moved' },
  { unreadable: 'run', head: 'known' }, { unreadable: 'run', head: 'moved' },
  { unreadable: 'work item', head: 'overtaken' },
] as const)('advances, stops and merges runs only if no run on the branch is unreadable (unreadable $unreadable, $head head)', async ({ unreadable, head }) => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const { data, server, connection, headers, transport, store, principal: requester, auth } = world;
  try {
    const headSha = 'a'.repeat(40);
    const seedReady = (issue: number) => {
      const runId = world.seed(issue, 'github_managed');
      store.setPull(runId, { number: issue, url: `https://github.com/me/disposable/pull/${issue}`, headSha, draft: false });
      store.transition(runId, ['planning'], 'ready_for_review');
      store.startConflictStage(runId, headSha);
      store.updateConflictStage(runId, { outcome: 'skipped', expectedHeadSha: headSha });
      return runId;
    };
    const merging = seedReady(501);
    const watching = seedReady(502);
    const stopping = world.seed(503, 'github_managed');

    const [commit1, commit2, commit3] = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)] as const;
    const known = head === 'known' ? commit2 : commit1;
    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, last_hydrated_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, ?, ?, ?, ?)
    `).run(connection.id, requester.id, commit1, known, commit1, known, `"${known}"`, Date.now(), Date.now());

    const manifest = Buffer.from(JSON.stringify(buildArtifactManifest({
      ownerAlias: 'me', provider: 'github', repositoryId: '91', createdAt: new Date().toISOString(),
    })));
    const manifestSha = createHash('sha1').update(`blob ${manifest.length}\0`).update(manifest).digest('hex');
    const path = unreadable === 'run' ? 'runs/run-elsewhere.json' : 'work-items/900.json';
    const mergeCalls: string[] = [];
    let overtake = head === 'overtaken';
    transport.mockImplementation(async (href, init) => {
      const { pathname } = new URL(String(href));
      const route = pathname.replace('/repos/me/disposable', '');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (route === '') return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      if (route.startsWith('/git/ref/heads/')) {
        const etag = `"${commit2}"`;
        return new Headers(init?.headers).get('if-none-match') === etag
          ? new Response(null, { status: 304, headers: { etag } })
          : Response.json({ object: { sha: commit2 } }, { headers: { etag } });
      }
      if (route === '/contents/manifest.json') return Response.json({ type: 'file', sha: manifestSha });
      if (route === `/git/blobs/${manifestSha}`) {
        return Response.json({ sha: manifestSha, size: manifest.length, encoding: 'base64', content: manifest.toString('base64') });
      }
      if (route === `/git/blobs/${'e'.repeat(40)}` && overtake) {
        // Jobs Sync records a newer head, whose runs nobody has read, while this one is hydrated.
        overtake = false;
        createArtifactBranchStore(data).advanceHead(connection.id, { commitSha: commit3 });
      }
      if (route.startsWith('/git/commits/')) return Response.json({ tree: { sha: '9'.repeat(40) }, parents: [{ sha: commit1 }] });
      if (route === `/compare/${commit1}...${commit2}`) {
        return Response.json({
          status: 'ahead', ahead_by: 1, total_commits: 1, base_commit: { sha: commit1 },
          commits: [{
            sha: commit2, parents: [{ sha: commit1 }], author: { id: 42 }, committer: { id: 42 },
            commit: { verification: { verified: true } },
          }],
          files: [{ filename: 'attachments/550e8400-e29b-41d4-a716-446655440000.png', status: 'added', sha: 'd'.repeat(40) }],
        });
      }
      if (route === `/git/trees/${'9'.repeat(40)}`) {
        return Response.json({ truncated: false, tree: [{ path: 'manifest.json', type: 'blob', sha: manifestSha }] });
      }
      if (route.startsWith('/git/trees/')) {
        return Response.json({ truncated: false, tree: [{ path, type: 'blob', sha: 'e'.repeat(40), size: 100 }] });
      }
      const pull = /^\/pulls\/(\d+)$/.exec(route)?.[1];
      if (pull) {
        return Response.json({
          number: Number(pull), html_url: `https://github.com/me/disposable/pull/${pull}`, title: `PR #${pull}`, body: 'Done',
          state: pull === '502' ? 'closed' : 'open', draft: false, merged: pull === '502', mergeable: true, mergeable_state: 'clean',
          base: { ref: 'main', sha: 'b'.repeat(40) }, head: { ref: `branch-${pull}`, sha: headSha, repo: { id: 91 } },
        });
      }
      const issue = /^\/issues\/(\d+)$/.exec(route)?.[1];
      if (issue && method === 'GET') {
        return Response.json({
          number: Number(issue), id: 500, html_url: `https://github.com/me/disposable/issues/${issue}`, state: 'open',
          title: 'Update docs', body: '', labels: [], user: { login: 'me' }, assignees: [], created_at: new Date().toISOString(),
        });
      }
      if (/^\/pulls\/\d+\/files$/.test(route)) return Response.json([{ filename: 'src/server/a.ts' }]);
      if (route.endsWith('/merge') && method === 'PUT') {
        mergeCalls.push(route);
        return Response.json({ merged: true, sha: '9'.repeat(40) });
      }
      return new Response('', { status: 404 });
    });
    const post = (runId: string, action: string, payload?: object) => server.inject({
      method: 'POST', url: `/api/runs/${runId}/${action}`, headers, ...(payload && { payload }),
    });

    const merged = await post(merging, 'merge', { requestId: 'req-unreadable', method: 'squash', expectedHeadSha: headSha });
    if (unreadable === 'run' || head === 'overtaken') {
      expect(merged.json().code).toBe('TEMPORARILY_UNAVAILABLE');
      expect(mergeCalls).toEqual([]);
      expect(store.run(merging)?.state).toBe('ready_for_review');
      if (head === 'overtaken') return;
      expect((await post(stopping, 'stop', { confirmed: true })).statusCode).toBe(202);
      expect((await post(stopping, 'refresh')).statusCode).toBe(503);
      expect((await post(watching, 'refresh')).statusCode).toBe(503);
      expect(store.run(stopping)?.state).toBe('stopping');
      expect(store.run(watching)?.state).toBe('ready_for_review');
      return;
    }
    expect(merged.statusCode).toBe(200);
    expect(mergeCalls).toEqual(['/pulls/501/merge']);
    expect((await post(stopping, 'stop', { confirmed: true })).statusCode).toBe(202);
    expect((await post(stopping, 'refresh')).json().run.state).toBe('stopped');
    expect((await post(watching, 'refresh')).json().run.state).toBe('completed');
    // The head stays unhydrated, so polls keep looking for the work item.
    expect(createArtifactBranchStore(data).get(connection.id)).toMatchObject({
      state: 'ready', lastFactoryCommitSha: commit2, lastHydratedCommitSha: commit1,
    });
    expect(await auth.metadataSync.refreshConnection(requester, connection.id)).toMatchObject({
      unreadableWorkItems: { headSha: commit2, repositoryPaths: [path] },
    });
  } finally {
    await world.close();
  }
});

it.each(['a newer head with a takeover', 'a dispute'])('does not merge when %s lands while ownership is checked', async (change) => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const { data, server, connection, headers, transport, store, principal: requester, auth } = world;
  try {
    const headSha = 'a'.repeat(40);
    const runId = world.seed(601, 'github_managed');
    store.setPull(runId, { number: 601, url: 'https://github.com/me/disposable/pull/601', headSha, draft: false });
    store.transition(runId, ['planning'], 'ready_for_review');
    store.startConflictStage(runId, headSha);
    store.updateConflictStage(runId, { outcome: 'skipped', expectedHeadSha: headSha });
    const disputed = change === 'a dispute';
    const [root, older, newer] = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)] as const;
    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, last_hydrated_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, ?, ?, ?, ?)
    `).run(connection.id, requester.id, root, older, disputed ? older : root, older, `"${older}"`, Date.now(), Date.now());

    const takeover = takeoverSnapshot({ runId, issue: 601, headSha, workMode: 'github_managed' });
    const takeoverSha = createHash('sha1').update(`blob ${takeover.length}\0`).update(takeover).digest('hex');
    const branches = createArtifactBranchStore(data);
    const mergeCalls: string[] = [];
    let remote: string = older;
    transport.mockImplementation(async (href, init) => {
      const { pathname } = new URL(String(href));
      const route = pathname.replace('/repos/me/disposable', '');
      if (route === '') return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      if (route.startsWith('/git/ref/heads/')) {
        const etag = `"${remote}"`;
        if (disputed) branches.markDrifted(connection.id, { reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: newer });
        return new Headers(init?.headers).get('if-none-match') === etag
          ? new Response(null, { status: 304, headers: { etag } })
          : Response.json({ object: { sha: remote } }, { headers: { etag } });
      }
      if (route === `/git/trees/${older}`) {
        // A concurrent refresh records the takeover's commit while the older head is still being read.
        remote = newer;
        branches.advanceHead(connection.id, { commitSha: newer, etag: `"${newer}"` });
        return Response.json({ truncated: false, tree: [] });
      }
      if (route === `/git/trees/${newer}`) {
        return Response.json({
          truncated: false, tree: [{ path: `runs/${runId}.json`, type: 'blob', sha: takeoverSha, size: takeover.length }],
        });
      }
      if (route === `/git/blobs/${takeoverSha}`) {
        return Response.json({ sha: takeoverSha, size: takeover.length, encoding: 'base64', content: takeover.toString('base64') });
      }
      if (route === `/contents/runs/${runId}.json`) return Response.json({ type: 'file', sha: takeoverSha });
      if (route === '/commits') {
        return Response.json([{
          sha: newer, author: { id: 42, login: 'me' }, committer: { id: 19864447, login: 'web-flow' },
          commit: { verification: { verified: true, reason: 'valid' } },
        }]);
      }
      if (route === '/pulls/601') {
        return Response.json({
          number: 601, html_url: 'https://github.com/me/disposable/pull/601', title: 'PR #601', body: 'Done',
          state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'clean',
          base: { ref: 'main', sha: 'b'.repeat(40) }, head: { ref: 'branch-601', sha: headSha, repo: { id: 91 } },
        });
      }
      if (route === '/pulls/601/files') return Response.json([{ filename: 'src/server/a.ts' }]);
      if (route.endsWith('/merge')) {
        mergeCalls.push(route);
        return Response.json({ merged: true, sha: '9'.repeat(40) });
      }
      return new Response('', { status: 404 });
    });
    const merge = (requestId: string) => server.inject({
      method: 'POST', url: `/api/runs/${runId}/merge`, headers, payload: { requestId, method: 'squash', expectedHeadSha: headSha },
    });

    const unverified = await merge('req-older-head');
    expect(mergeCalls).toEqual([]);
    expect([unverified.statusCode, unverified.json().code]).toEqual([503, 'TEMPORARILY_UNAVAILABLE']);
    expect(store.run(runId)).toMatchObject({ syncMode: 'owned', state: 'ready_for_review' });
    if (disputed) return;
    expect(branches.get(connection.id)?.lastFactoryCommitSha).toBe(newer);
    expect(branches.get(connection.id)?.lastHydratedCommitSha).not.toBe(newer);

    await auth.metadataSync.pollBranches();
    expect(branches.get(connection.id)?.lastHydratedCommitSha).toBe(newer);
    expect(store.run(runId)).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 2 });
    expect((await merge('req-newer-head')).json().code).toBe('RUN_MIRRORED');
    expect(mergeCalls).toEqual([]);
  } finally {
    await world.close();
  }
});

it.each([
  { older: 'a verified takeover', owned: true, verified: true },
  { older: 'an unverified takeover', owned: true, verified: false },
  { older: 'an older version of a mirrored run', owned: false, verified: true },
])('applies nothing from $older when a newer head is recorded while it is read', async ({ owned, verified }) => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const { data, connection, transport, store, principal: requester, auth } = world;
  try {
    const headSha = 'a'.repeat(40);
    const runId = owned ? world.seed(602, 'github_managed') : 'run-mirrored-602';
    const [root, older, newer] = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)] as const;
    const at = Date.now();
    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, last_hydrated_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, ?, ?, ?, ?)
    `).run(connection.id, requester.id, root, older, root, older, `"${older}"`, at, at);
    const takeover = takeoverSnapshot({ runId, issue: 602, headSha, workMode: 'github_managed' });
    const { ownership, ...snapshot } = JSON.parse(takeover.toString('utf8'));
    // The newer head holds either the owner's own run again, or a later version from the other device.
    const restored = Buffer.from(JSON.stringify({
      ...snapshot, snapshotVersion: 3, status: { ...snapshot.status, state: 'working' },
      ownership: owned ? { ...ownership, deviceId: createFactoryInstanceStore(data).get().instanceId, epoch: 1 } : ownership,
    }), 'utf8');
    const shaOf = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const blobs = new Map([takeover, restored].map((bytes) => [shaOf(bytes), bytes]));
    const branches = createArtifactBranchStore(data);
    let hydratingNewer: Promise<unknown> | undefined;
    const replaceHead = () => {
      // As in the product, reads of the newer head wait until this request has released the repository.
      branches.advanceHead(connection.id, { commitSha: newer, etag: `"${newer}"` });
      hydratingNewer ??= auth.metadataSync.hydrateConnection(requester, connection.id, newer);
    };
    transport.mockImplementation(async (href) => {
      const route = new URL(String(href)).pathname.replace('/repos/me/disposable', '');
      if (route === '') return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      const tree = { [`/git/trees/${older}`]: takeover, [`/git/trees/${newer}`]: restored }[route];
      if (tree) return Response.json({
        truncated: false, tree: [{ path: `runs/${runId}.json`, type: 'blob', sha: shaOf(tree), size: tree.length }],
      });
      const bytes = route.startsWith('/git/blobs/') && blobs.get(route.slice('/git/blobs/'.length));
      if (bytes) {
        if (!owned && bytes === takeover) replaceHead();
        return Response.json({ sha: shaOf(bytes), size: bytes.length, encoding: 'base64', content: bytes.toString('base64') });
      }
      if (route === `/contents/runs/${runId}.json`) return Response.json({ type: 'file', sha: shaOf(takeover) });
      if (route === '/commits') {
        replaceHead();
        return Response.json([{
          sha: older, author: { id: 42, login: 'me' }, committer: { id: 19864447, login: 'web-flow' },
          commit: { verification: { verified, reason: verified ? 'valid' : 'unsigned' } },
        }]);
      }
      return new Response('', { status: 404 });
    });

    const before = store.run(runId);
    const late = auth.metadataSync.hydrateConnection(requester, connection.id, older).then((result) => ({ result, run: store.run(runId) }));
    expect(await late).toEqual({
      result: { workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 0, superseded: true }, run: before,
    });
    await hydratingNewer;
    expect(store.run(runId)).toMatchObject(owned
      ? { syncMode: 'owned', ownershipEpoch: 1, state: before!.state, snapshotVersion: before!.snapshotVersion }
      : { syncMode: 'mirrored', ownershipEpoch: 2, state: 'working', snapshotVersion: 3 });
    expect(branches.get(connection.id)).toMatchObject({ state: 'ready', lastHydratedCommitSha: newer });
    expect(branches.ownershipHolds(connection.id).size).toBe(0);
    expect(createMetadataStore(data).listSyncedBlobs(connection.id).get(`runs/${runId}.json`)).toMatchObject({
      blobSha: shaOf(restored), commitSha: newer,
    });
  } finally {
    await world.close();
  }
});

it.each(['stable', 'changed'])('recovers an unpublished snapshot on startup backfill with a %s head while waiting to write', async (head) => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const { auth, data, connection, transport, principal: requester } = world;
  try {
    const runStore = createRunStore(data);
    const runId = world.seed(405);
    const initialSha = 'a'.repeat(40);
    const head1 = '1'.repeat(40);
    const head2 = '2'.repeat(40);

    // Mark the run as already synced at v1, then simulate a local state transition committed to SQLite
    // right before process crash (before enqueueRunSnapshot ran -> zero outbox rows!).
    runStore.markSnapshotSynced(runId, initialSha, 1);
    runStore.transition(runId, ['planning'], 'awaiting_approval');
    expect(runStore.run(runId)).toMatchObject({
      state: 'awaiting_approval',
      syncedSnapshotVersion: 1,
      remoteBlobSha: initialSha,
    });
    const { snapshotVersion } = runStore.run(runId)!;
    expect(snapshotVersion).toBeGreaterThan(1);
    expect(data.prepare('SELECT COUNT(*) AS n FROM artifact_metadata_outbox').get()).toEqual({ n: 0 });

    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, last_hydrated_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, ?, '"etag-1"', ?, ?)
    `).run(connection.id, requester.id, head1, head1, head1, head1, Date.now(), Date.now());

    let remoteHead = head1;
    let committedSnapshot: Record<string, unknown> | null = null;
    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
        return Response.json({ object: { sha: remoteHead } }, { headers: { etag: `"${remoteHead}"` } });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${remoteHead}` && url.searchParams.get('recursive') === '1') {
        return Response.json({
          sha: remoteHead, truncated: false,
          tree: [{ path: `runs/${runId}.json`, type: 'blob', sha: initialSha, size: 1 }],
        });
      }
      if (url.pathname === '/graphql' && method === 'POST') {
        const parsed = JSON.parse(String(init?.body)) as {
          variables?: { input?: { fileChanges?: { additions?: Array<{ path: string; contents: string }> } } };
        };
        const addition = parsed.variables?.input?.fileChanges?.additions?.find((f) => f.path === `runs/${runId}.json`);
        if (addition) {
          committedSnapshot = JSON.parse(Buffer.from(addition.contents, 'base64').toString('utf8')) as Record<string, unknown>;
        }
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: head2 } } } });
      }
      return new Response('', { status: 404 });
    });

    // The startup backfill finds a version above the published one and queues the run.
    auth.start();
    const outboxRow = data.prepare(
      "SELECT target_version FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_kind = 'run' AND entity_key = ?",
    ).get(connection.id, runId) as { target_version: number } | undefined;
    expect(outboxRow).toEqual({ target_version: snapshotVersion });

    data.prepare('UPDATE artifact_metadata_outbox SET next_attempt_at = 0').run();
    const flushing = auth.metadataSync.flushDueOutbox();
    if (head === 'changed') {
      // A concurrent branch inspection wins the write lock after the old owner serialized its run.
      remoteHead = '3'.repeat(40);
      data.prepare('UPDATE artifact_branches SET last_factory_commit_sha=?, observed_head_sha=?, etag=NULL WHERE connection_id=?')
        .run(remoteHead, remoteHead, connection.id);
    }
    await flushing;
    if (head === 'changed') {
      expect(transport.mock.calls.some(([href]) => new URL(String(href)).pathname === '/graphql')).toBe(false);
      expect(runStore.run(runId)?.syncedSnapshotVersion).toBe(1);
      expect(data.prepare('SELECT last_error_code FROM artifact_metadata_outbox WHERE entity_key = ?').get(runId))
        .toEqual({ last_error_code: 'RUN_STATE_CHANGED' });
      return;
    }

    expect(committedSnapshot).toMatchObject({
      runId,
      snapshotVersion,
      status: { state: 'awaiting_approval' },
    });
    expect(runStore.run(runId)).toMatchObject({
      snapshotVersion,
      syncedSnapshotVersion: snapshotVersion,
    });
    expect(runStore.listRunsPendingBackfill()).toEqual([]);
  } finally {
    await world.close();
  }
});

it('reconciles a lost createCommitOnBranch takeover response on both HTTP retry and background hydrateConnection with zero extra epoch bumps', async () => {
  const world = await teamRunPortal(() => ({ mode: 'all' }));
  const { auth, data, server, connection, headers, transport, principal: requester } = world;
  try {
    const copilotAccountId = auth.identity.copilotAccounts(requester).items[0]!.id;
    const runStore = createRunStore(data);
    const ownedRow = data.prepare<[string], { repo_id: string; identity_id: string }>(
      'SELECT repo_id, identity_id FROM repo_connections WHERE id = ?',
    ).get(connection.id)!;

    const nowIso = new Date().toISOString();
    const recentIso = new Date(Date.now() - 60_000).toISOString();
    const gitBlobSha = (bytes: Buffer) =>
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

    const manifestBytes = Buffer.from(
      `${JSON.stringify(buildArtifactManifest({ ownerAlias: 'me', provider: 'github', repositoryId: '91', createdAt: recentIso }), null, 2)}\n`,
      'utf8',
    );
    const manifestBlobSha = gitBlobSha(manifestBytes);

    const makeSnap = (runId: string, issueNum: number) => Buffer.from(JSON.stringify({
      schemaVersion: 1,
      kind: 'software-factory-run',
      runId,
      provider: 'github',
      repository: { repositoryId: '91', owner: 'me', name: 'disposable', defaultBranch: 'main' },
      ownership: {
        deviceId: 'device-remote-b', deviceName: 'Work-Laptop', epoch: 1,
        claimedAt: recentIso, lastHeartbeatAt: nowIso,
      },
      snapshotVersion: 2,
      updatedAt: nowIso,
      createdAt: recentIso,
      requester: { login: 'me', githubId: '42' },
      workItem: {
        key: String(issueNum), parentIssueNumber: issueNum, title: `Run #${issueNum}`,
        issueUrl: `https://github.com/me/disposable/issues/${issueNum}`,
      },
      config: {
        workMode: 'github_managed', customInstructions: null,
        planner: { model: 'claude-sonnet-5', reasoningEffort: null },
        implementer: { model: 'auto', reasoningEffort: null },
        reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
        merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      },
      status: {
        state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
        pendingFeedback: null, planCorrectionUsed: false, pull: null,
      },
      revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
      conflictStage: null, conflictAttempts: [], effects: [], activity: [],
    }), 'utf8');

    const rRetryId = 'run-lost-retry';
    const rHydrateId = 'run-lost-hydrate';
    const rRetryBytes = makeSnap(rRetryId, 501);
    const rHydrateBytes = makeSnap(rHydrateId, 502);
    const rRetrySha = gitBlobSha(rRetryBytes);
    const rHydrateSha = gitBlobSha(rHydrateBytes);

    const seedMirrored = (runId: string, issueNum: number, blobSha: string) => {
      runStore.hydrateMirroredRun({
        run: {
          id: runId, requesterId: requester.id, connectionId: connection.id, repoId: ownedRow.repo_id,
          identityId: ownedRow.identity_id, connectionGeneration: 1, copilotAccountId: '',
          repoOwner: 'me', repoName: 'disposable', providerRepoId: '91', defaultBranch: 'main',
          requesterLogin: 'me', requesterGithubId: '42', workItemKey: String(issueNum), parentIssueNumber: issueNum,
          title: `Run #${issueNum}`, issueUrl: `https://github.com/me/disposable/issues/${issueNum}`,
          workMode: 'github_managed', customInstructions: null,
          planner: { model: 'claude-sonnet-5', reasoningEffort: null },
          implementer: { model: 'auto', reasoningEffort: null },
          reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
          merger: { model: 'gpt-5', reasoningEffort: null },
          conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
          state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
          pendingFeedback: null, planCorrectionUsed: false, pull: null,
          nextPollAt: Date.now(), createdAt: Date.now() - 60_000, updatedAt: Date.now(),
          ownerDeviceId: 'device-remote-b', ownerDeviceName: 'Work-Laptop', ownershipEpoch: 1,
          snapshotVersion: 2, remoteBlobSha: blobSha,
        },
        revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
        conflictStage: null, conflictAttempts: [], effects: [], activity: [],
      });
    };
    seedMirrored(rRetryId, 501, rRetrySha);
    seedMirrored(rHydrateId, 502, rHydrateSha);

    let headSha = '1'.repeat(40);
    let nextCommitNum = 2;
    const filesByPath = new Map<string, { sha: string; bytes: Buffer }>([
      ['manifest.json', { sha: manifestBlobSha, bytes: manifestBytes }],
      [`runs/${rRetryId}.json`, { sha: rRetrySha, bytes: rRetryBytes }],
      [`runs/${rHydrateId}.json`, { sha: rHydrateSha, bytes: rHydrateBytes }],
    ]);
    const blobs = new Map<string, Buffer>([
      [manifestBlobSha, manifestBytes],
      [rRetrySha, rRetryBytes],
      [rHydrateSha, rHydrateBytes],
    ]);
    const treeSha = '9'.repeat(40);
    const parentByCommit = new Map<string, string>();
    const changedPathByCommit = new Map<string, { path: string; sha: string }>();
    let graphqlCalls = 0;

    data.prepare(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, branch_name, owner_alias, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, last_hydrated_commit_sha, observed_head_sha, etag, created_at, updated_at
      ) VALUES (?, ?, 'github.com', 'software-factory-artifacts-me', 'me', 2, 'ready', ?, ?, ?, ?, '"etag-1"', ?, ?)
    `).run(connection.id, requester.id, headSha, headSha, headSha, headSha, Date.now(), Date.now());

    transport.mockImplementation(async (href, init) => {
      const url = new URL(String(href));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/repos/me/disposable' && method === 'GET') {
        return Response.json({ id: 91, private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
        return Response.json({ object: { sha: headSha } }, { headers: { etag: `"etag-${headSha.slice(0, 4)}"` } });
      }
      if (url.pathname.endsWith('/contents/manifest.json') && method === 'GET') {
        return Response.json({ type: 'file', sha: manifestBlobSha });
      }
      const commitMatch = /^\/repos\/me\/disposable\/git\/commits\/([0-9a-f]{40})$/.exec(url.pathname);
      if (commitMatch && method === 'GET') {
        const sha = commitMatch[1]!;
        const parent = parentByCommit.get(sha);
        return Response.json({ sha, tree: { sha: treeSha }, parents: parent ? [{ sha: parent }] : [] });
      }
      if (url.pathname === `/repos/me/disposable/git/trees/${treeSha}` && method === 'GET') {
        return Response.json({ sha: treeSha, truncated: false, tree: [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha }] });
      }
      const compareMatch = /^\/repos\/me\/disposable\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(url.pathname);
      if (compareMatch && method === 'GET') {
        const [, base, head] = compareMatch;
        const changed = changedPathByCommit.get(head!);
        return Response.json({
          status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1,
          base_commit: { sha: base },
          commits: [{ sha: head, parents: [{ sha: base }] }],
          files: changed ? [{ filename: changed.path, status: 'modified', sha: changed.sha }] : [],
        });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/trees/') && url.searchParams.get('recursive') === '1') {
        return Response.json({
          sha: treeSha,
          truncated: false,
          tree: [...filesByPath.entries()].map(([path, entry]) => ({
            path, type: 'blob', sha: entry.sha, size: entry.bytes.length,
          })),
        });
      }
      if (url.pathname.startsWith('/repos/me/disposable/git/blobs/') && method === 'GET') {
        const sha = url.pathname.split('/').at(-1)!;
        const buf = blobs.get(sha);
        if (!buf) return new Response('', { status: 404 });
        return Response.json({ sha, size: buf.length, encoding: 'base64', content: buf.toString('base64') });
      }
      if (url.pathname === '/graphql' && method === 'POST') {
        graphqlCalls += 1;
        const body = JSON.parse(String(init?.body)) as {
          variables: { input: { expectedHeadOid: string; fileChanges: { additions: Array<{ path: string; contents: string }> } } };
        };
        const prevHead = headSha;
        const newCommitSha = String(nextCommitNum++).repeat(40).slice(0, 40);
        headSha = newCommitSha;
        parentByCommit.set(newCommitSha, prevHead);
        for (const addition of body.variables.input.fileChanges.additions) {
          const bytes = Buffer.from(addition.contents, 'base64');
          const blobSha = gitBlobSha(bytes);
          filesByPath.set(addition.path, { sha: blobSha, bytes });
          blobs.set(blobSha, bytes);
          changedPathByCommit.set(newCommitSha, { path: addition.path, sha: blobSha });
        }
        // Simulate lost response after GitHub already committed the new epoch!
        return new Response('upstream gateway timeout', { status: 502 });
      }
      return new Response('', { status: 404 });
    });

    // 1. First POST lands on GitHub, but response is lost (502); run_takeover_intents persists!
    const retryPayload = {
      requestId: 'req-lost-http-retry', expectedEpoch: 1, expectedBlobSha: rRetrySha, copilotAccountId, intent: 'resume',
    };
    const firstRes = await server.inject({
      method: 'POST', url: `/api/runs/${rRetryId}/takeover`, headers, payload: retryPayload,
    });
    expect(firstRes.statusCode).toBeGreaterThanOrEqual(500);
    expect(graphqlCalls).toBe(1);
    expect(runStore.run(rRetryId)?.syncMode).toBe('mirrored');
    expect(runStore.getTakeoverIntent(rRetryId)).toBeDefined();

    // Retrying reconciles cleanly with ZERO second GraphQL commit and ZERO second epoch bump!
    const retriedRes = await server.inject({
      method: 'POST', url: `/api/runs/${rRetryId}/takeover`, headers, payload: retryPayload,
    });
    expect(retriedRes.statusCode).toBe(200);
    expect(retriedRes.json()).toMatchObject({
      run: { runId: rRetryId, state: 'working' },
      ownership: { syncMode: 'owned', epoch: 2 },
    });
    expect(graphqlCalls).toBe(1);
    expect(runStore.getTakeoverIntent(rRetryId)).toBeUndefined();

    // 2. Second lost-response takeover is reconciled purely by a background refresh!
    const hydratePayload = {
      requestId: 'req-lost-bg-hydrate', expectedEpoch: 1, expectedBlobSha: rHydrateSha, copilotAccountId, intent: 'resume',
    };
    const lostRes = await server.inject({
      method: 'POST', url: `/api/runs/${rHydrateId}/takeover`, headers, payload: hydratePayload,
    });
    expect(lostRes.statusCode).toBeGreaterThanOrEqual(500);
    expect(graphqlCalls).toBe(2);
    expect(runStore.run(rHydrateId)?.syncMode).toBe('mirrored');
    expect(runStore.getTakeoverIntent(rHydrateId)).toBeDefined();

    await auth.metadataSync.refreshConnection(requester, connection.id);
    expect(graphqlCalls).toBe(2);
    expect(runStore.run(rHydrateId)).toMatchObject({
      syncMode: 'owned', ownershipEpoch: 2, copilotAccountId,
    });
    expect(runStore.getTakeoverIntent(rHydrateId)).toBeUndefined();

    // 3. Third lost-response takeover is reconciled immediately on portal.start() via eager background refreshConnection!
    const rStartupId = 'run-lost-startup';
    const rStartupBytes = makeSnap(rStartupId, 503);
    const rStartupSha = gitBlobSha(rStartupBytes);
    seedMirrored(rStartupId, 503, rStartupSha);
    filesByPath.set(`runs/${rStartupId}.json`, { sha: rStartupSha, bytes: rStartupBytes });
    blobs.set(rStartupSha, rStartupBytes);

    const startupPayload = {
      requestId: 'req-lost-startup', expectedEpoch: 1, expectedBlobSha: rStartupSha, copilotAccountId, intent: 'resume',
    };
    const startupLostRes = await server.inject({
      method: 'POST', url: `/api/runs/${rStartupId}/takeover`, headers, payload: startupPayload,
    });
    expect(startupLostRes.statusCode).toBeGreaterThanOrEqual(500);
    expect(graphqlCalls).toBe(3);
    expect(runStore.run(rStartupId)?.syncMode).toBe('mirrored');
    expect(runStore.getTakeoverIntent(rStartupId)).toBeDefined();

    auth.start();
    await vi.waitFor(() => {
      expect(runStore.run(rStartupId)).toMatchObject({
        syncMode: 'owned', ownershipEpoch: 2, copilotAccountId,
      });
    }, { timeout: 3_000 });
    expect(graphqlCalls).toBe(3);
    expect(runStore.getTakeoverIntent(rStartupId)).toBeUndefined();
  } finally {
    await world.close();
  }
});

