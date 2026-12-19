import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { ATTACHMENT_MAX_BYTES } from '../../../shared/slices/artifacts/attachments.js';
import type { ArtifactBranchStatus } from '../../../shared/slices/artifacts/schemas.js';
import type { CopilotAccountsDto, CopilotCatalogDto } from '../../../shared/slices/identity/schemas.js';
import { costBuckets } from '../../../shared/slices/insights/analytics.js';
import type { InsightsRunsDto } from '../../../shared/slices/insights/schemas.js';
import type { DraftIssueDto, DraftIssueFieldDto } from '../../../shared/slices/issues/schemas.js';
import type { OperationDto } from '../../../shared/slices/repositories/schemas.js';
import type {
  RunAcceptedDto,
  RunDefaultsDto,
  RunDetailDto,
  TakeoverPreviewDto,
} from '../../../shared/slices/runs/schemas.js';
import { buildApp } from '../app.js';
import { ApiFailure } from '../http/problems.js';
import { openMigratedTestDb } from '../persistence/test-db.test-helper.js';
import { instrumentDatabase } from '../telemetry/sqlite.js';
import { startBackendTelemetry } from '../telemetry/sdk.js';
import { createInsightsModule } from '../../slices/insights/module.js';
import type { InsightsRoutesPort } from '../../slices/insights/routes.js';
import { DraftExecutionError, DraftResponseError } from '../../slices/issues/module.js';
import type { ActivityStreamMessage } from '../../slices/runs/activity/bus.js';
import { seedRun } from '../../slices/runs/fake-ports.js';
import { createRuns } from '../../slices/runs/module.js';
import type { RunActivityStreamHandle, RunRoutesPort } from '../../slices/runs/routes.js';
import { createRunStore } from '../../slices/runs/store/store.js';
import { logDraftFailure, registerPortalRoutes } from './portal-routes.js';
import type { PortalSlicePorts } from './types.js';

const origin = 'https://factory.example';
const cookie = 'factory_session=session-one';
const headers = { cookie, origin, 'x-csrf-token': 'test-token' };
const requester = { id: 'user-one' };
const empty = { repositories: [], unchecked: [], sessions: [] };

it('validates and authorizes Insights reads', async () => {
  const insights = vi.fn(() => ({
    range: '1h', repositories: [], unchecked: [],
    totals: { runs: 0, measuredRuns: 0, sessions: 0, credits: null, averageCreditsPerRun: null,
      premiumRequests: null, unmeasuredRuns: 0, unmeasuredSessions: 0 },
    models: [], stages: [], modelStages: [],
    costBuckets: costBuckets.map((bucket) => ({ ...bucket, runs: 0, credits: 0 })),
  })) as unknown as InsightsRoutesPort['insights'];
  const insightsRuns = vi.fn((): InsightsRunsDto => ({ items: [], nextCursor: null }));
  const serverApp = await server({ ...fixtures(), runs: runFixtures(), insights: { insights, insightsRuns } });
  for (const path of ['/api/insights?range=1h', '/api/insights/runs?range=1h']) {
    expect((await serverApp.inject(path)).statusCode).toBe(401);
    const response = await serverApp.inject({ url: path, headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
  }
  for (const query of ['range=bad', 'range=1h&repoId=', 'range=1h&model=', 'range=1h&stage=bad',
    'range=1h&bucket=bad', 'range=1h&limit=101', 'range=1h&cursor=', 'range=1h&extra=x']) {
    const response = await serverApp.inject({ url: `/api/insights/runs?${query}`, headers: { cookie } });
    expect(response.statusCode, query).toBe(400);
    expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' });
  }
  insightsRuns.mockReturnValueOnce({ items: [], nextCursor: 'page-two' });
  expect((await serverApp.inject({ url: '/api/insights/runs?range=1h&limit=1', headers: { cookie } })).json())
    .toEqual({ items: [], nextCursor: 'page-two' });
  expect((await serverApp.inject({ url: '/api/insights/runs?range=1h&limit=1&cursor=page-two', headers: { cookie } })).json())
    .toEqual({ items: [], nextCursor: null });
  insightsRuns.mockImplementationOnce(() => { throw new ApiFailure('INVALID_REQUEST'); });
  const invalidCursor = await serverApp.inject({ url: '/api/insights/runs?range=1h&cursor=tampered', headers: { cookie } });
  expect(invalidCursor.statusCode).toBe(400);
  expect(invalidCursor.json()).toMatchObject({ code: 'INVALID_REQUEST' });
  expect(insights).toHaveBeenCalledWith(requester, { range: '1h' });
  expect(insightsRuns).toHaveBeenCalledWith(requester, { range: '1h' });
  expect((await serverApp.inject({ url: '/api/insights/runs?range=1h&provider=anthropic', headers: { cookie } })).statusCode).toBe(200);
  expect(insightsRuns).toHaveBeenCalledWith(requester, { range: '1h', provider: 'anthropic' });
});

it('serves real Insights pages without exposing another requester', async () => {
  db.close();
  db = openMigratedTestDb({ instrument: 'factory' });
  const now = 1_000_000_000;
  const store = createRunStore(db, () => now);
  const add = (issueNumber: number, patch: Parameters<typeof seedRun>[2] = {}) => {
    const run = seedRun(db, store, { requesterId: requester.id, identityId: 'owner-identity', requesterGithubId: '1',
      parentIssueNumber: issueNumber, ...patch });
    store.addSession({ runId: run.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'model-a',
      reasoningEffort: null, sessionId: `session-${issueNumber}`, headSha: null, pendingTurnId: null });
    return run;
  };
  const owned = [add(1), add(2), add(3)];
  const privateRun = add(4, { requesterId: 'other', identityId: 'other-identity', requesterGithubId: '2', connectionId: 'other-conn' });
  const connection = { id: 'conn', repoId: 'repo', name: 'org/repo', provider: 'github' as const,
    host: 'github.com', repositoryUrl: 'https://github.com/org/repo', accountLabel: 'owner',
    state: 'connected' as const, access: 'checked' as const };
  const identity = {
    repositoryContext: () => undefined,
    readGrant: (id: string, principal: { id: string }) =>
      id === 'conn' && principal.id === requester.id ? 'valid' as const : 'denied' as const,
    readTokens: () => Promise.reject(new Error('unused')),
    readCopilotToken: () => Promise.reject(new Error('unused')),
    copilotLaunchAccount: () => undefined,
    copilotAccounts: (): CopilotAccountsDto => ({ items: [], defaultAccountId: null }),
    connections: () => ({ items: [connection] }),
  };
  const cursorKey = new Uint8Array(32).fill(7);
  const runs = createRuns({ db, options: { settings: () => ({ mode: 'all' }) }, fetcher: vi.fn<typeof fetch>(),
    cursorKey, identity, now: () => now });
  const insights = createInsightsModule({
    source: runs.insightsSource,
    cursorKey,
    access: identity.readGrant,
    connections: identity.connections,
    now: () => now,
  });
  const serverApp = await server({ ...fixtures(), runs: runs.port, insights: insights.port });
  const get = (url: string) => serverApp.inject({ url, headers: { cookie } });
  const summary = await get('/api/insights?range=1h');
  expect(summary.statusCode).toBe(200);
  expect(summary.json().totals.runs).toBe(3);
  const empty = await get('/api/insights?range=1h&repoId=missing');
  expect(empty.json().totals.runs).toBe(0);
  const seen: string[] = [];
  let cursor: string | null = null;
  let firstCursor: string | null = null;
  do {
    const response = await get(`/api/insights/runs?range=1h&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    expect(response.statusCode).toBe(200);
    const page: InsightsRunsDto = response.json();
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      selection: { credits: null, sessions: 1, unmeasuredSessions: 1 },
      wholeRun: { credits: null, sessions: 1, unmeasuredSessions: 1 },
    });
    seen.push(page.items[0]!.runId);
    cursor = page.nextCursor;
    firstCursor ??= cursor;
  } while (cursor !== null);
  expect(seen.toSorted()).toEqual(owned.map(({ id }) => id).toSorted());
  expect(seen).not.toContain(privateRun.id);
  const tampered = await get(`/api/insights/runs?range=1h&limit=1&cursor=${encodeURIComponent(`${firstCursor}x`)}`);
  expect(tampered.statusCode).toBe(400);
  expect(tampered.json().code).toBe('INVALID_REQUEST');
  const changedFilter = await get(`/api/insights/runs?range=7d&limit=1&cursor=${encodeURIComponent(firstCursor!)}`);
  expect(changedFilter.statusCode).toBe(400);
  expect(changedFilter.json().code).toBe('INVALID_REQUEST');
  db.prepare('UPDATE run_sessions SET observed_at=? WHERE run_id=?').run(now + 1, seen[1]);
  const stale = await get(`/api/insights/runs?range=1h&limit=1&cursor=${encodeURIComponent(firstCursor!)}`);
  expect(stale.statusCode).toBe(409);
  expect(stale.json().code).toBe('SNAPSHOT_CHANGED');
  expect((await serverApp.inject('/api/insights/runs?range=1h')).statusCode).toBe(401);
});
const issue = {
  key: '42', title: 'Sample', url: 'https://github.com/org/repo/issues/42', state: 'open' as 'open' | 'closed',
  author: null, createdAt: '2026-11-26T21:32:00Z', assignees: [], revision: 'head-1', taskId: null,
  linkedPr: null, launch: { available: false as const, reasonCode: 'UNVERIFIED' },
};
let directory: string;
let db: SQLite.Database;
let app: FastifyInstance | undefined;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'factory-api-'));
  mkdirSync(join(directory, 'assets'));
  writeFileSync(join(directory, 'index.html'), '<main>Portal</main>');
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

beforeEach(() => {
  db = instrumentDatabase(new SQLite(':memory:'), 'factory');
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  db.close();
});

function fixtures() {
  const hosts = [{ id: 'enterprise-one', label: 'Enterprise', hostname: 'tenant.ghe.com' }];
  const identity = {
    resolveRequester: vi.fn((sessionId: string) => sessionId === 'session-one' ? requester : null),
    csrf: vi.fn((sessionId: string | undefined) => ({
      csrfToken: 'test-token', ...(sessionId === undefined && { sessionId: 'anonymous-one' }),
    })),
    verifyCsrf: vi.fn((sessionId: string, token: string) => ['session-one', 'anonymous-one'].includes(sessionId) && token === 'test-token'),
    githubHosts: vi.fn(() => hosts),
    me: vi.fn(() => ({ user: { id: requester.id, displayName: 'User', avatarUrl: null }, accounts: [] })),
    beginAuthorization: vi.fn(() => ({ authorizationUrl: 'https://github.com/login/oauth/authorize?state=state-one' })),
    completeAuthorization: vi.fn((): { redirectTo: string; sessionId?: string } => ({ redirectTo: '/settings/copilot' })),
    logout: vi.fn(() => undefined),
    copilotAccounts: vi.fn(() => ({ items: [], defaultAccountId: null })),
    setDefaultCopilotAccount: vi.fn(() => undefined),
  };
  const authorizeEffect = vi.fn((_principal: unknown, _effect: unknown): void => undefined);
  const repositories = {
    connections: vi.fn(() => ({ items: [] })),
    checkAccess: vi.fn(() => ({ items: [] })),
    sync: vi.fn(() => ({ operationId: 'sync-one' })),
    read: vi.fn((): OperationDto => ({
      id: 'remove-one', kind: 'remove_connection', state: 'completed', problemCode: null,
    })),
    authorizeRemove: vi.fn((principal, connectionId) => authorizeEffect(principal, { kind: 'remove', connectionId })),
    remove: vi.fn(() => ({ operationId: 'remove-one' })),
  };
  const pullRequests = {
    pullRequests: vi.fn(() => ({ freshness: 'unavailable' as const, items: null, nextCursor: null, fetchedAt: null })),
  };
  const issues = {
    issues: vi.fn(() => ({ freshness: 'not_synced' as const, items: null, nextCursor: null, fetchedAt: null })),
    issue: vi.fn(() => ({
      issue, description: { format: 'text' as const, content: 'Details' },
      edit: { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' }, fields: [], related: [],
      comments: { items: [], nextCursor: null },
    })),
    authorizeClose: vi.fn((principal, connectionId, workItemKey) =>
      authorizeEffect(principal, { kind: 'close', connectionId, workItemKey })),
    closeIssue: vi.fn(() => ({ issue: { ...issue, state: 'closed' as const } })),
  };
  const tasks = {
    start: vi.fn(() => ({ taskId: 'task_fixture', state: 'queued' as const })),
    activeSessions: vi.fn(() => empty),
    tasks: vi.fn(() => ({ items: [], nextCursor: null })),
    unlinkedSessions: vi.fn(() => ({ availability: { available: true as const }, items: [], nextCursor: null })),
    task: vi.fn(() => { throw new ApiFailure('NOT_FOUND'); }),
    activity: vi.fn(() => ({ availability: { available: true as const }, items: [], nextCursor: null })),
    options: vi.fn(() => ({
      copilotAccountId: 'explicit-one',
      launch: issue.launch, featureBranch: issue.launch, models: { availability: issue.launch, items: [] },
    })),
    statistics: vi.fn(() => ({
      activeTasks: 0, completed: 0, stopped: 0, failed: 0, draftPrs: 0,
      credits: { measured: null, unmeasuredTasks: 0 }, repositories: [], unchecked: [], weekly: [],
    })),
    authorizeStart: vi.fn((principal, connectionId, input) =>
      authorizeEffect(principal, { kind: 'start', connectionId, input })),
    authorizeInput: vi.fn((principal, taskId) => authorizeEffect(principal, { kind: 'input', taskId })),
    input: vi.fn(() => ({ operationId: 'input-one' })),
    authorizeArchive: vi.fn((principal, taskId) => authorizeEffect(principal, { kind: 'archive', taskId })),
    archive: vi.fn(() => ({ operationId: 'archive-one' })),
  };
  return { identity, repositories, pullRequests, issues, tasks, authorizeEffect };
}

async function server(slices?: PortalSlicePorts) {
  app = await buildApp({
    db, staticRoot: directory, build: { revision: null, builtAt: null, runUrl: null },
    ...(slices && { portal: { slices, publicOrigin: origin } }),
  });
  return app;
}

it('does not make the SDK available through an unconfigured portal', async () => {
  const unconfigured = await server();
  expect((await unconfigured.inject({ url: '/api/me', headers: { cookie } })).statusCode).toBe(401);
  expect(
    (
      await unconfigured.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie, origin: 'https://unconfigured.invalid', 'x-csrf-token': 'test-token' },
      })
    ).statusCode,
  ).toBe(403);
  await unconfigured.close();

  const app = await server(fixtures());
  const result = await app.inject({ method: 'POST', url: '/api/copilot/accounts/any/catalog', headers });
  expect(result.statusCode).toBe(409);
  expect(result.json().code).toBe('CAPABILITY_UNAVAILABLE');
  const jobsUnavailable = await app.inject({ url: '/api/jobs', headers: { cookie } });
  expect(jobsUnavailable.statusCode).toBe(409);
  expect(jobsUnavailable.json().code).toBe('CAPABILITY_UNAVAILABLE');
});

it('rejects anonymous and inaccessible reads without returning provider data', async () => {
  const f = fixtures();
  const app = await server(f);
  for (const [url, requestHeaders, status, code] of [
    ['/api/me', {}, 401, 'AUTH_REQUIRED'],
    ['/api/tasks/out-of-scope', { cookie }, 404, 'NOT_FOUND'],
  ] as const) {
    const response = await app.inject({ url, headers: requestHeaders });
    expect(response.statusCode).toBe(status);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({ status, code });
  }
  expect(f.identity.me).not.toHaveBeenCalled();
});

it('reads only the summary port and does not represent expired access as empty results', async () => {
  const f = fixtures();
  const app = await server(f);
  expect((await app.inject({ url: '/api/active-sessions', headers: { cookie } })).json()).toEqual(empty);
  f.tasks.activeSessions.mockImplementationOnce(() => { throw new ApiFailure('ACCESS_UNVERIFIED'); });
  const error = await app.inject({ url: '/api/active-sessions', headers: { cookie } });
  expect(error.statusCode).toBe(503);
  expect(error.json()).toMatchObject({ code: 'ACCESS_UNVERIFIED' });
  expect(error.json()).not.toHaveProperty('sessions');
  expect(error.json()).not.toHaveProperty('repositories');
  expect(f.tasks.activeSessions).toHaveBeenCalledWith(requester);
  expect(f.repositories.connections).not.toHaveBeenCalled();
});

it('registers authenticated browser reads and strictly validates paging', async () => {
  const f = fixtures();
  const app = await server(f);
  for (const url of [
    '/api/me', '/api/copilot/accounts', '/api/connections', '/api/connections/c/issues?state=open',
    '/api/connections/c/issues?state=closed', '/api/connections/c/issues?state=archived',
    '/api/connections/c/pull-requests?state=active',
    '/api/connections/c/tasks?state=active', '/api/unlinked-sessions', '/api/tasks/t/activity', '/api/statistics',
    '/api/connections/c/issues/42', '/api/connections/c/task-options?copilotAccountId=explicit-one', '/api/operations/remove-one',
  ]) {
    const result = await app.inject({ url, headers: { cookie } });
    expect(result.statusCode, `${url}: ${result.body}`).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
  }
  for (const query of ['state=open&limit=101', 'state=open&limit=1&limit=2', 'state=open&requesterId=user-two']) {
    const bad = await app.inject({ url: `/api/connections/c/issues?${query}`, headers: { cookie } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('INVALID_REQUEST');
  }
  expect(f.issues.issues).toHaveBeenCalledTimes(3);
  expect(f.issues.issues).toHaveBeenNthCalledWith(2, requester, 'c', { state: 'closed' });
  expect(f.issues.issues).toHaveBeenNthCalledWith(3, requester, 'c', { state: 'archived' });
});

it('does not expose the retired repository pull-request checks endpoint', async () => {
  const app = await server(fixtures());
  const response = await app.inject({
    url: '/api/connections/c/pull-requests/p/checks?headRevision=head-1', headers: { cookie },
  });
  expect(response.statusCode).toBe(404);
});

it('keeps authorization purpose-specific and cookies opaque', async () => {
  const f = fixtures();
  const app = await server(f);
  expect((await app.inject('/api/auth/github/hosts')).json()).toEqual({ items: f.identity.githubHosts() });
  const csrf = await app.inject('/api/auth/csrf');
  expect(csrf.json()).toEqual({ csrfToken: 'test-token' });
  expect(csrf.headers['set-cookie']).toMatch(/factory_session=anonymous-one.*HttpOnly.*Secure.*SameSite=Lax/i);
  const signedCsrf = await app.inject({ url: '/api/auth/csrf', headers: { cookie } });
  expect(signedCsrf.headers['set-cookie']).toBeUndefined();
  expect(f.identity.csrf).toHaveBeenLastCalledWith('session-one');
  for (const [provider, payload, expected] of [
    ['github', { intent: 'sign_in', hostId: 'unknown' }, 400],
    ['azure-devops', { intent: 'link_copilot', hostId: 'enterprise-one' }, 400],
    ['github', { intent: 'link_copilot', hostId: 'enterprise-one', requesterId: 'user-two' }, 400],
  ] as const) {
    expect((await app.inject({ method: 'POST', url: `/api/auth/${provider}/start`, headers, payload })).statusCode).toBe(expected);
  }
  expect(f.identity.beginAuthorization).not.toHaveBeenCalled();
  const start = await app.inject({
    method: 'POST', url: '/api/auth/github/start', headers, payload: { intent: 'link_copilot', hostId: 'enterprise-one' },
  });
  expect(start.statusCode, start.body).toBe(200);
  const callback = await app.inject({ url: '/auth/github/callback?state=state-one&code=temporary', headers: { cookie } });
  expect(callback.statusCode).toBe(303);
  expect(callback.headers.location).toBe('/settings/copilot');
  expect(callback.headers['set-cookie']).toBeUndefined();
});

it('never redeems OAuth state on HEAD and ignores unused provider callback parameters', async () => {
  const f = fixtures();
  const app = await server(f);
  const url = '/auth/azure-devops/callback?state=state-one&code=temporary&session_state=provider-extra';
  expect((await app.inject({ method: 'HEAD', url, headers: { cookie } })).statusCode).toBe(404);
  expect(f.identity.completeAuthorization).not.toHaveBeenCalled();
  expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(303);
  expect(f.identity.completeAuthorization).toHaveBeenCalledWith('azure-devops', 'session-one', {
    state: 'state-one', code: 'temporary',
  });
  const ambiguous = await app.inject({ url: `${url}&error=access_denied`, headers: { cookie } });
  expect(ambiguous.statusCode).toBe(400);
  expect(f.identity.completeAuthorization).toHaveBeenCalledTimes(1);
});

it('leaves production unconfigured and never serves SPA content for missing API or auth routes', async () => {
  const app = await server();
  expect((await app.inject('/api/auth/github/hosts')).statusCode).toBe(503);
  expect((await app.inject('/api/active-sessions')).statusCode).toBe(401);
  for (const url of ['/api/missing', '/auth/github/missing']) {
    const response = await app.inject({ url, headers: { accept: 'text/html' } });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/problem+json');
  }
  const malformed = await app.inject('/api/tasks/%zz');
  expect(malformed.statusCode).toBe(400);
  expect(malformed.headers['content-type']).toContain('application/problem+json');
  expect(malformed.headers['cache-control']).toBe('no-store');
  expect(malformed.json()).toMatchObject({ code: 'INVALID_REQUEST' });
});

const startBody = { workItemKey: '42', startRequestId: 'request-one', copilotAccountId: 'explicit-one' };

it('requires origin and CSRF before any command and before capability or replay checks', async () => {
  const f = fixtures();
  const app = await server(f);
  const url = '/api/connections/repo-one/tasks';
  for (const invalidHeaders of [
    { ...headers, origin: 'https://other.example' },
    { ...headers, 'x-csrf-token': 'wrong' },
    { cookie, origin },
  ]) {
    expect((await app.inject({ method: 'POST', url, headers: invalidHeaders, payload: startBody })).statusCode).toBe(403);
  }
  const defaultAccount = await app.inject({
    method: 'PUT', url: '/api/copilot/accounts/default', headers: { cookie, origin }, payload: { accountId: null },
  });
  expect(defaultAccount.statusCode).toBe(403);
  expect(f.authorizeEffect).not.toHaveBeenCalled();
  expect(f.identity.setDefaultCopilotAccount).not.toHaveBeenCalled();
  expect(f.tasks.start).not.toHaveBeenCalled();
});

it.each(['CAPABILITY_UNAVAILABLE', 'COPILOT_REAUTH_REQUIRED', 'COPILOT_REPO_IDENTITY_MISMATCH', 'ACCESS_DENIED'] as const)(
  'rejects %s from the authority before reserving work',
  async (code) => {
    const f = fixtures();
    f.authorizeEffect.mockImplementation(() => { throw new ApiFailure(code); });
    const app = await server(f);
    const result = await app.inject({ method: 'POST', url: '/api/connections/c/tasks', headers, payload: startBody });
    expect(result.statusCode).toBe(code === 'ACCESS_DENIED' ? 403 : 409);
    expect(result.json()).toMatchObject({ code });
    expect(result.headers.location).toBeUndefined();
    expect(f.tasks.start).not.toHaveBeenCalled();
  },
);

it('returns stable task and Sync receipts delegated to the durable ports, then denies replay on access loss', async () => {
  const f = fixtures();
  const app = await server(f);
  const post = () => app.inject({ method: 'POST', url: '/api/connections/c/tasks', headers, payload: startBody });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await post();
    expect(response.statusCode).toBe(202);
    expect(response.headers.location).toBe('/api/tasks/task_fixture');
    expect(response.json()).toEqual({ taskId: 'task_fixture', state: 'queued' });
    const sync = await app.inject({ method: 'POST', url: '/api/connections/c/sync', headers });
    expect(sync.statusCode).toBe(202);
    expect(sync.headers.location).toBe('/api/operations/sync-one');
  }
  expect(f.tasks.start).toHaveBeenCalledWith(requester, 'c', startBody);
  expect(f.repositories.sync).toHaveBeenCalledWith(requester, 'c');
  f.authorizeEffect.mockImplementationOnce(() => { throw new ApiFailure('ACCESS_DENIED'); });
  expect((await post()).statusCode).toBe(403);
  expect(f.tasks.start).toHaveBeenCalledTimes(2);
});

it('checks access only as a verified command', async () => {
  const f = fixtures();
  const app = await server(f);
  const post = (payload: object, requestHeaders: Record<string, string> = headers) =>
    app.inject({ method: 'POST', url: '/api/access-checks', headers: requestHeaders, payload });
  expect((await post({}, { cookie })).statusCode).toBe(403);
  const all = await post({});
  expect(all.statusCode).toBe(200);
  expect(all.json()).toEqual({ items: [] });
  expect(f.repositories.checkAccess).toHaveBeenLastCalledWith(requester, null);
  await post({ connectionId: 'c' });
  expect(f.repositories.checkAccess).toHaveBeenLastCalledWith(requester, 'c');
  expect((await post({ connectionId: 'c', extra: true })).statusCode).toBe(400);
});

it('requires confirmation and delegates stale question and normalized-request conflicts', async () => {
  const f = fixtures();
  const app = await server(f);
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload });
  expect((await post('/api/tasks/t/archive', { confirmed: false })).statusCode).toBe(400);
  expect(f.tasks.archive).not.toHaveBeenCalled();
  const payload = { requestId: 'r', kind: 'answer', questionId: 'question-one', text: 'yes' };
  const reply = await post('/api/tasks/t/inputs', payload);
  expect(reply.statusCode).toBe(202);
  expect(reply.headers.location).toBe('/api/operations/input-one');
  f.tasks.input.mockImplementationOnce(() => { throw new ApiFailure('REQUEST_ID_REUSED'); });
  expect((await post('/api/tasks/t/inputs', { ...payload, text: 'no' })).json().code).toBe('REQUEST_ID_REUSED');
  f.tasks.input.mockImplementationOnce(() => { throw new ApiFailure('STALE_QUESTION'); });
  expect((await post('/api/tasks/t/inputs', { ...payload, questionId: 'old' })).json().code).toBe('STALE_QUESTION');
  expect((await post('/api/tasks/t/archive', { confirmed: true })).headers.location).toBe('/api/operations/archive-one');
  expect((await post('/api/connections/c/remove', { confirmed: true })).headers.location).toBe('/api/operations/remove-one');
});

it('limits OAuth callbacks to the portal and establishes a session only when the identity port rotates it', async () => {
  const f = fixtures();
  const app = await server(f);
  const callback = (query: string, signed = true) => app.inject({
    url: `/auth/github/callback?${query}`, ...(signed && { headers: { cookie } }),
  });
  const anonymous = { ...headers, cookie: 'factory_session=anonymous-one' };
  const start = (intent: 'sign_in' | 'link_copilot') => app.inject({
    method: 'POST', url: '/api/auth/github/start', headers: anonymous,
    payload: { intent, hostId: 'enterprise-one' },
  });
  expect((await start('sign_in')).statusCode).toBe(200);
  expect(f.identity.beginAuthorization).toHaveBeenCalledWith('github', { intent: 'sign_in', hostId: 'enterprise-one' }, 'anonymous-one', null);
  expect((await start('link_copilot')).statusCode).toBe(401);
  expect((await callback('state=s&code=c', false)).statusCode).toBe(401);
  const cancel = await callback('state=s&error=access_denied&error_description=private');
  expect(cancel.statusCode).toBe(303);
  expect(f.identity.completeAuthorization).toHaveBeenLastCalledWith('github', 'session-one', { state: 's', code: null });
  expect(cancel.body).not.toContain('private');
  expect(cancel.headers['set-cookie']).toBeUndefined();
  f.identity.completeAuthorization.mockReturnValueOnce({ redirectTo: '//other.example', sessionId: 'rotated' });
  const invalid = await callback('state=s&code=c');
  expect(invalid.statusCode).toBe(500);
  expect(invalid.headers.location).toBeUndefined();
  expect(invalid.headers['set-cookie']).toBeUndefined();
  f.identity.completeAuthorization.mockReturnValueOnce({ redirectTo: '/', sessionId: 'rotated' });
  expect((await callback('state=s&code=c')).headers['set-cookie']).toContain('factory_session=rotated');
  f.identity.completeAuthorization.mockReturnValueOnce({ redirectTo: '/', sessionId: 'not an opaque session' });
  const badSession = await callback('state=s&code=c');
  expect(badSession.statusCode).toBe(500);
  expect(badSession.headers['set-cookie']).toBeUndefined();
});

it('follows a callback to a dotted connection ID but rejects dot-segment destinations', async () => {
  const f = fixtures();
  const app = await server(f);
  const path = '/connections/repo.one/issues';
  const callback = () => app.inject({ url: '/auth/github/callback?state=s&code=c', headers: { cookie } });
  f.identity.completeAuthorization.mockReturnValueOnce({ redirectTo: path });
  const done = await callback();
  expect(done.headers.location).toBe(path);
  expect((await app.inject({ url: path, headers: { accept: 'text/html' } })).body).toContain('<main>Portal</main>');
  const runs = await app.inject({ url: '/connections/repo.one/runs?run=run-7', headers: { accept: 'text/html' } });
  expect(runs.statusCode).toBe(200);
  expect(runs.body).toContain('<main>Portal</main>');
  expect((await app.inject({ url: '/connections/repo.one/missing.js', headers: { accept: 'text/html' } })).statusCode).toBe(404);
  for (const invalid of ['/connections/../issues', '/connections/./tasks']) {
    f.identity.completeAuthorization.mockReturnValueOnce({ redirectTo: invalid });
    expect((await callback()).headers.location).toBeUndefined();
  }
});

it('updates only the selected Copilot default, returns a confirmed close, and scopes removal receipts', async () => {
  const f = fixtures();
  const app = await server(f);
  const updated = await app.inject({
    method: 'PUT', url: '/api/copilot/accounts/default', headers, payload: { accountId: null },
  });
  expect(updated.statusCode).toBe(204);
  expect(f.identity.setDefaultCopilotAccount).toHaveBeenCalledWith(requester, null);
  const close = await app.inject({
    method: 'POST', url: '/api/connections/c/issues/42/close', headers, payload: { confirmed: true, expectedRevision: 'head-1' },
  });
  expect(close.statusCode).toBe(200);
  expect(close.json().issue.state).toBe('closed');
  expect(f.issues.closeIssue).toHaveBeenCalledWith(requester, 'c', '42', { confirmed: true, expectedRevision: 'head-1' });
  f.issues.closeIssue.mockReturnValueOnce({ issue: { ...issue, state: 'open' as 'closed' } });
  const unconfirmed = await app.inject({
    method: 'POST', url: '/api/connections/c/issues/42/close', headers, payload: { confirmed: true },
  });
  expect(unconfirmed.statusCode).toBe(500);
  const receipt = '/api/operations/remove-one';
  expect((await app.inject({ url: receipt, headers: { cookie } })).json().state).toBe('completed');
  f.identity.resolveRequester.mockReturnValueOnce({ id: 'other-user' });
  f.repositories.read.mockImplementationOnce(() => { throw new ApiFailure('NOT_FOUND'); });
  expect((await app.inject({ url: receipt, headers: { cookie } })).statusCode).toBe(404);
  const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers });
  expect(logout.statusCode).toBe(204);
  expect(logout.headers['set-cookie']).toContain('factory_session=');
  expect(f.identity.logout).toHaveBeenCalledWith(requester, 'session-one');
  expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers, payload: {} })).statusCode).toBe(204);
});

it('never leaks invalid output, invalid receipts, or upstream error strings', async () => {
  const f = fixtures();
  const app = await server(f);
  f.tasks.activeSessions.mockReturnValueOnce({ ...empty, providerToken: 'secret-value' } as typeof empty);
  const response = await app.inject({ url: '/api/active-sessions', headers: { cookie, 'request-id': 'secret-id' } });
  expect(response.statusCode).toBe(500);
  expect(response.body).not.toMatch(/secret/);
  f.tasks.start.mockReturnValueOnce({ taskId: '../escape', state: 'queued' });
  expect((await app.inject({ method: 'POST', url: '/api/connections/c/tasks', headers, payload: startBody })).headers.location).toBeUndefined();
  f.tasks.start.mockReturnValueOnce(JSON.parse('{"operationId":"wrong-kind"}'));
  const wrongKind = await app.inject({ method: 'POST', url: '/api/connections/c/tasks', headers, payload: startBody });
  expect(wrongKind.statusCode).toBe(500);
  expect(wrongKind.headers.location).toBeUndefined();
  f.tasks.activeSessions.mockImplementationOnce(() => { throw new ApiFailure('RATE_LIMITED', 17); });
  const rate = await app.inject({ url: '/api/active-sessions', headers: { cookie } });
  expect(rate.statusCode).toBe(429);
  expect(rate.headers['retry-after']).toBe('17');
  f.tasks.activeSessions.mockImplementationOnce(() => { throw new Error('upstream secret'); });
  expect((await app.inject({ url: '/api/active-sessions', headers: { cookie } })).body).not.toContain('upstream');
  const prototype = await app.inject({
    method: 'POST', url: '/api/connections/c/tasks', headers: { ...headers, 'content-type': 'application/json' },
    payload: '{"startRequestId":"r","workItemKey":"42","copilotAccountId":"c","__proto__":{"requesterId":"someone"}}',
  });
  expect(prototype.statusCode).toBe(400);
  expect(prototype.json().code).toBe('INVALID_REQUEST');
});

const noRunDefaults = { workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null, mergerModel: null };
const runRow = {
  runId: 'run:1', workItemKey: '42', title: 'Sample', issueUrl: issue.url, state: 'planning' as const, workMode: 'factory_managed' as const,
  pieceCounts: {}, liveSessions: 0, usage: { measured: null, unmeasuredSessions: 0 }, updatedAt: '2026-11-26T21:32:00Z',
};
const startRunBody = {
  startRequestId: 'start-1', workItemKey: '42', copilotAccountId: 'copilot-1', workMode: 'github_managed',
  merger: { model: 'gpt-5-mini' },
};
const approval = { requestId: 'decision-1', revision: 1, decision: 'approve' };
const retry = { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' };
const runCommands = [
  { method: 'POST', url: '/api/connections/c/runs', payload: startRunBody },
  { method: 'POST', url: '/api/runs/run%3A1/plan-decisions', payload: approval },
  { method: 'POST', url: '/api/runs/run%3A1/actions', payload: retry },
  { method: 'POST', url: '/api/runs/run%3A1/stop', payload: { confirmed: true } },
  { method: 'PUT', url: '/api/copilot/run-defaults', payload: noRunDefaults },
] as const satisfies readonly InjectOptions[];

function runFixtures() {
  const closed = { available: false as const, reasonCode: 'RUNS_DISABLED' };
  const ready = { available: true as const };
  return {
    options: vi.fn(() => ({
      copilotAccountId: null, start: closed, workModes: { github_managed: closed, factory_managed: closed },
      models: { availability: closed, items: [] }, defaults: null,
      limits: {
        maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2,
        maxConflictAttempts: 3, conflictStageMs: 1_800_000,
      },
    })),
    start: vi.fn((): RunAcceptedDto => ({ runId: 'run:1', state: 'planning' })),
    list: vi.fn(() => ({ items: [runRow], nextCursor: null })),
    detail: vi.fn(() => ({
      run: runRow, pull: null, planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
      reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null }, conflictStage: null,
      attention: null, plan: null,
      previousPlan: null, revisionsLeft: 3, pieces: [], sessions: [], activity: [], observedAt: null,
      actions: { approve: closed, requestChanges: closed, reject: closed, retryPlanning: closed, recheck: closed, stop: ready },
    })),
    decide: vi.fn(() => ({ operationId: 'decision-1' })),
    act: vi.fn(() => ({ operationId: 'action-1' })),
    stop: vi.fn(() => ({ operationId: 'stop-1' })),
    defaults: vi.fn((): RunDefaultsDto => noRunDefaults),
    saveDefaults: vi.fn((_requester: { id: string }, saved: RunDefaultsDto) => saved),
  } satisfies RunRoutesPort;
}

it('answers run routes with CAPABILITY_UNAVAILABLE without a runs module', async () => {
  const app = await server(fixtures());
  for (const request of [
    { method: 'GET', url: '/api/connections/c/run-options' },
    { method: 'GET', url: '/api/connections/c/runs?state=active' },
    { method: 'GET', url: '/api/runs/run%3A1' },
    { method: 'GET', url: '/api/copilot/run-defaults' },
    ...runCommands,
  ] satisfies InjectOptions[]) {
    const response = await app.inject({ ...request, headers });
    expect(response.statusCode, request.url).toBe(409);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(response.headers.location).toBeUndefined();
  }
});

it('requires CSRF for run commands', async () => {
  const runs = runFixtures();
  const app = await server({ ...fixtures(), runs });
  for (const command of runCommands) {
    for (const invalid of [{ ...headers, origin: 'https://other.example' }, { ...headers, 'x-csrf-token': 'wrong' }, { cookie, origin }]) {
      const response = await app.inject({ ...command, headers: invalid });
      expect(response.statusCode, command.url).toBe(403);
      expect(response.json()).toMatchObject({ code: 'CSRF_INVALID' });
    }
    expect((await app.inject({ ...command, headers: { origin, 'x-csrf-token': 'test-token' } })).statusCode).toBe(401);
  }
  for (const port of [runs.start, runs.decide, runs.act, runs.stop, runs.saveDefaults]) expect(port).not.toHaveBeenCalled();
});

it('returns 202 with Location for starts, decisions, actions and stop', async () => {
  const runs = runFixtures();
  const app = await server({ ...fixtures(), runs });
  const send = (command: InjectOptions) => app.inject({ ...command, headers });
  const [start, decision, action, stop] = runCommands;
  expect((await send({ ...start, payload: { ...startRunBody, merger: { model: '' } } })).statusCode).toBe(400);
  expect((await send({ ...start, payload: { ...startRunBody, merger: { model: 'x'.repeat(129) } } })).statusCode).toBe(400);
  const started = await send(start);
  expect(started.statusCode).toBe(202);
  expect(started.headers.location).toBe('/api/runs/run%3A1');
  expect(started.json()).toEqual({ runId: 'run:1', state: 'planning' });
  for (const [command, operationId] of [[decision, 'decision-1'], [action, 'action-1'], [stop, 'stop-1']] as const) {
    const response = await send(command);
    expect(response.statusCode, command.url).toBe(202);
    expect(response.headers.location).toBe('/api/runs/run%3A1');
    expect(response.json()).toEqual({ operationId });
  }
  expect(runs.start).toHaveBeenCalledExactlyOnceWith(requester, 'c', startRunBody);
  expect(runs.decide).toHaveBeenCalledExactlyOnceWith(requester, 'run:1', approval, expect.any(Function));
  expect(runs.act).toHaveBeenCalledExactlyOnceWith(requester, 'run:1', retry);
  expect(runs.stop).toHaveBeenCalledExactlyOnceWith(requester, 'run:1');
  const unconfirmed = await send({ ...stop, payload: { confirmed: false } });
  expect(unconfirmed.statusCode).toBe(400);
  runs.start.mockReturnValueOnce(JSON.parse('{"runId":"run:1","state":"queued"}'));
  const unaccepted = await send(start);
  expect(unaccepted.statusCode).toBe(500);
  expect(unaccepted.headers.location).toBeUndefined();
  runs.act.mockImplementationOnce(() => { throw new ApiFailure('PIECE_BUSY'); });
  const busy = await send(action);
  expect(busy.statusCode).toBe(409);
  expect(busy.json()).toMatchObject({ code: 'PIECE_BUSY' });
  expect(busy.headers.location).toBeUndefined();
  runs.start.mockImplementationOnce(() => { throw new ApiFailure('PIECE_OF_ACTIVE_RUN'); });
  const piece = await send(start);
  expect(piece.statusCode).toBe(409);
  expect(piece.json()).toMatchObject({ status: 409, code: 'PIECE_OF_ACTIVE_RUN', title: 'This issue is a piece of an active run' });
  expect(piece.headers.location).toBeUndefined();
});

it('reads a run command as an operation of its own kind', async () => {
  const f = fixtures();
  const readRunOperation = vi.fn<NonNullable<PortalSlicePorts['readRunOperation']>>(() => undefined);
  const app = await server({ ...f, runs: runFixtures(), readRunOperation });
  for (const kind of ['plan_decision', 'run_action', 'stop_run'] as const) {
    readRunOperation.mockReturnValueOnce({ id: 'op:1', kind, state: 'completed', problemCode: null });
    const response = await app.inject({ url: '/api/operations/op%3A1', headers: { cookie } });
    expect(response.statusCode, kind).toBe(200);
    expect(response.json()).toEqual({ id: 'op:1', kind, state: 'completed', problemCode: null });
  }
  expect(readRunOperation).toHaveBeenCalledWith(requester, 'op:1');
});

it('rejects request_changes without feedback with 400', async () => {
  const runs = runFixtures();
  const app = await server({ ...fixtures(), runs });
  const decide = (payload: object) => app.inject({ method: 'POST', url: '/api/runs/run%3A1/plan-decisions', headers, payload });
  const changes = { requestId: 'decision-2', revision: 1, decision: 'request_changes' };
  for (const payload of [changes, { ...changes, feedback: '' }, { ...changes, feedback: '   \n\t  ' }, { ...changes, feedback: 'x'.repeat(4_001) }]) {
    const response = await decide(payload);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' });
  }
  expect(runs.decide).not.toHaveBeenCalled();
  expect((await decide({ ...changes, feedback: 'Split the docs into their own piece.' })).statusCode).toBe(202);
  expect(runs.decide).toHaveBeenCalledExactlyOnceWith(requester, 'run:1', { ...changes, feedback: 'Split the docs into their own piece.' });
});

it('reads run options, active runs and their detail for the requester', async () => {
  const runs = runFixtures();
  const app = await server({ ...fixtures(), runs });
  const read = (url: string) => app.inject({ url, headers: { cookie } });
  const options = await read('/api/connections/c/run-options?copilotAccountId=copilot-1');
  expect(options.statusCode).toBe(200);
  expect(options.json()).toMatchObject({ start: { available: false, reasonCode: 'RUNS_DISABLED' } });
  expect(runs.options).toHaveBeenCalledExactlyOnceWith(requester, 'c', { copilotAccountId: 'copilot-1' });
  expect((await read('/api/connections/c/runs?state=active&limit=10')).json()).toEqual({ items: [runRow], nextCursor: null });
  expect(runs.list).toHaveBeenCalledExactlyOnceWith(requester, 'c', { state: 'active', limit: '10' });
  expect((await read('/api/runs/run%3A1')).json()).toMatchObject({ run: runRow, attention: null });
  expect(runs.detail).toHaveBeenCalledExactlyOnceWith(requester, 'run:1');
  expect((await read('/api/connections/c/runs?state=all')).statusCode).toBe(400);
  expect((await app.inject('/api/runs/run%3A1')).statusCode).toBe(401);
  // Runs not offered on a connection are a capability the Workbench hides, never lost repository access.
  runs.list.mockImplementationOnce(() => { throw new ApiFailure('CAPABILITY_UNAVAILABLE'); });
  const notOffered = await read('/api/connections/c/runs?state=active');
  expect(notOffered.statusCode).toBe(409);
  expect(notOffered.json()).toMatchObject({ status: 409, code: 'CAPABILITY_UNAVAILABLE' });
});

it('reads and saves run defaults', async () => {
  const runs = runFixtures();
  const app = await server({ ...fixtures(), runs });
  const read = await app.inject({ url: '/api/copilot/run-defaults', headers: { cookie } });
  expect(read.statusCode).toBe(200);
  expect(read.json()).toEqual(noRunDefaults);
  expect(runs.defaults).toHaveBeenCalledExactlyOnceWith(requester);
  const saved = {
    workMode: 'github_managed', plannerModel: 'claude-opus-4', implementerModel: 'gpt-5',
    reviewerModel: 'claude-sonnet-4', mergerModel: 'gpt-5-mini',
  };
  const save = (payload: object) => app.inject({ method: 'PUT', url: '/api/copilot/run-defaults', headers, payload });
  const updated = await save(saved);
  expect(updated.statusCode).toBe(200);
  expect(updated.headers['cache-control']).toBe('no-store');
  expect(updated.json()).toEqual(saved);
  expect(runs.saveDefaults).toHaveBeenCalledExactlyOnceWith(requester, saved);
  const legacy = {
    workMode: saved.workMode, plannerModel: saved.plannerModel, implementerModel: saved.implementerModel,
    reviewerModel: saved.reviewerModel,
  };
  const legacyUpdate = await save(legacy);
  expect(legacyUpdate.statusCode).toBe(200);
  expect(legacyUpdate.json()).toEqual(legacy);
  for (const invalid of [
    { ...saved, implementerModel: '' }, { ...saved, reviewerModel: 'x'.repeat(129) }, { ...saved, plannerModel: '' },
    { ...saved, mergerModel: '' }, { ...saved, mergerModel: 'x'.repeat(129) },
    { ...saved, workMode: 'pairing' }, { workMode: null }, { ...saved, requesterId: 'user-two' },
  ]) {
    expect((await save(invalid)).statusCode).toBe(400);
  }
  expect(runs.saveDefaults).toHaveBeenCalledTimes(2);
  expect((await app.inject('/api/copilot/run-defaults')).statusCode).toBe(401);
});

it('serves listed file previews without caching or accepting paths', async () => {
  const row = { headSha: 'a'.repeat(40), fileId: 'b'.repeat(64) };
  const query = { ...row, baseSnapshot: 'c'.repeat(64), fileProof: 'd'.repeat(64) };
  const preview = { ...row, source: { state: 'text', text: '' }, diff: { state: 'binary' } } as const;
  const pullFile = vi.fn(() => preview);
  const app = await server({ ...fixtures(), runs: { ...runFixtures(), pullFile } });
  const url = `/api/runs/run%3A1/pull/file?${new URLSearchParams(query)}`;
  expect((await app.inject(url)).statusCode).toBe(401);
  expect((await app.inject({ url: `/api/runs/run%3A1/pull/file?${new URLSearchParams(row)}`, headers: { cookie } })).statusCode).toBe(400);
  expect((await app.inject({ url: `${url}&path=x`, headers: { cookie } })).statusCode).toBe(400);
  const result = await app.inject({ url, headers: { cookie } });
  expect(result.json()).toEqual(preview);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(pullFile).toHaveBeenCalledExactlyOnceWith(requester, 'run:1', query);
});

it('serves run refresh, live PR details, and merge routes with auth and CSRF', async () => {
  const base = runFixtures();
  const detail = base.detail();
  const refresh = vi.fn(() => detail);
  const pull = vi.fn(() => ({ pull: null }));
  const merge = vi.fn(() => ({ statusCode: 200 as const, detail }));
  const app = await server({ ...fixtures(), runs: { ...base, refresh, pull, merge } });

  expect((await app.inject({ method: 'POST', url: '/api/runs/run%3A1/refresh', headers })).statusCode).toBe(200);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(requester, 'run:1');

  expect((await app.inject({ url: '/api/runs/run%3A1/pull', headers: { cookie } })).json()).toEqual({ pull: null });
  expect(pull).toHaveBeenCalledExactlyOnceWith(requester, 'run:1');

  const mergePayload = { requestId: 'merge-1', method: 'squash', expectedHeadSha: 'abc123' };
  const merged = await app.inject({ method: 'POST', url: '/api/runs/run%3A1/merge', headers, payload: mergePayload });
  expect(merged.statusCode).toBe(200);
  expect(merge).toHaveBeenCalledExactlyOnceWith(requester, 'run:1', mergePayload);

  // Stale head SHA surfaces 409 PULL_HEAD_CHANGED
  merge.mockImplementationOnce(() => { throw new ApiFailure('PULL_HEAD_CHANGED'); });
  const stale = await app.inject({ method: 'POST', url: '/api/runs/run%3A1/merge', headers, payload: mergePayload });
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toMatchObject({ code: 'PULL_HEAD_CHANGED' });
});

it('serves POST /api/connections/:id/issues with auth, CSRF, validation, and 201 response', async () => {
  const f = fixtures();
  const created = {
    issue: {
      key: '32', title: 'Test issue', url: 'https://github.com/org/repo/issues/32', state: 'open' as const,
      author: { id: '42', displayName: 'me' }, createdAt: '2026-12-03T10:00:00.000Z', assignees: [],
      revision: '2026-12-03T10:00:00.000Z', taskId: null, linkedPr: null,
      launch: { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' },
    },
    description: { format: 'markdown' as const, content: 'Details' },
  };
  const createIssue = vi.fn(() => created);
  const app = await server({ ...f, issues: { ...f.issues, createIssue } });

  expect((await app.inject({ method: 'POST', url: '/api/connections/c/issues', payload: { title: 'No auth' } })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: '/api/connections/c/issues', headers: { cookie }, payload: { title: 'No csrf' } })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: '/api/connections/c/issues', headers, payload: { title: '' } })).statusCode).toBe(400);
  const ok = await app.inject({ method: 'POST', url: '/api/connections/c/issues', headers, payload: { title: 'Test issue', body: 'Details', labels: ['bug'] } });
  expect(ok.statusCode).toBe(201);
  expect(ok.json()).toEqual(created);
  expect(createIssue).toHaveBeenCalledExactlyOnceWith(requester, 'c', { title: 'Test issue', body: 'Details', labels: ['bug'] });
});

it('serves create label choices only to the authenticated owner', async () => {
  const f = fixtures();
  const issueCreateOptions = vi.fn(() => ({ labels: ['bug, urgent'], hasMore: true }));
  const app = await server({ ...f, issues: { ...f.issues, issueCreateOptions } });
  const url = '/api/connections/c/issue-create-options';
  expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
  expect(issueCreateOptions).not.toHaveBeenCalled();
  const result = await app.inject({ method: 'GET', url, headers: { cookie } });
  expect(result.statusCode).toBe(200);
  expect(result.json()).toEqual({ labels: ['bug, urgent'], hasMore: true });
  expect(issueCreateOptions).toHaveBeenCalledExactlyOnceWith(requester, 'c', {});
  expect((await app.inject({ method: 'GET', url: `${url}?page=2`, headers: { cookie } })).statusCode).toBe(200);
  expect(issueCreateOptions).toHaveBeenLastCalledWith(requester, 'c', { page: '2' });
  expect((await app.inject({ method: 'GET', url: `${url}?page=0`, headers: { cookie } })).statusCode).toBe(400);
});

it('serves sparse revision-checked issue updates with auth, CSRF, and exact wire validation', async () => {
  const f = fixtures();
  const updated = {
    issue: {
      ...issue, title: 'Updated issue', revision: 'head-2',
    },
  };
  const updateIssue = vi.fn(() => updated);
  const app = await server({ ...f, issues: { ...f.issues, updateIssue } });
  const payload = { requestId: 'update-1', expectedRevision: 'head-1', changes: { title: 'Updated issue' } };
  const url = '/api/connections/c/issues/42';

  expect((await app.inject({ method: 'PATCH', url, payload })).statusCode).toBe(401);
  expect((await app.inject({ method: 'PATCH', url, headers: { cookie }, payload })).statusCode).toBe(403);
  expect((await app.inject({
    method: 'PATCH', url, headers, payload: { ...payload, changes: {} },
  })).statusCode).toBe(400);
  expect((await app.inject({
    method: 'PATCH', url, headers, payload: { ...payload, changes: { state: 'closed' } },
  })).statusCode).toBe(400);
  expect(updateIssue).not.toHaveBeenCalled();

  const ok = await app.inject({ method: 'PATCH', url, headers, payload });
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toEqual(updated);
  expect(updateIssue).toHaveBeenCalledExactlyOnceWith(requester, 'c', '42', payload);
  updateIssue.mockImplementationOnce(() => { throw new ApiFailure('ISSUE_CHANGED'); });
  expect((await app.inject({ method: 'PATCH', url, headers, payload })).json()).toMatchObject({
    status: 409, code: 'ISSUE_CHANGED',
  });
});

it('guards attachment owner commands and validates their wire contracts', async () => {
  const f = fixtures();
  const input = { requestId: 'request', batchId: 'batch', displayName: 'screen.png',
    mimeType: 'image/png', contentBase64: 'aGVsbG8=' };
  const result = { id: 'attachment', url: `https://github.com/org/repo/raw/${'a'.repeat(40)}/attachments/image.png`,
    previewUrl: '/api/connections/c/attachments/attachment/preview',
    mimeType: 'image/png' as const, sizeBytes: 5, displayName: 'screen.png' };
  const uploadAttachment = vi.fn(() => result);
  const recheckAttachment = vi.fn(() => result);
  const cancelAttachment = vi.fn(() => undefined);
  const abandonAttachmentBatch = vi.fn(() => undefined);
  const app = await server({
    ...f,
    issues: { ...f.issues, uploadAttachment, recheckAttachment, cancelAttachment, abandonAttachmentBatch },
  });
  const url = '/api/connections/c/attachments';
  expect((await app.inject({ method: 'POST', url, payload: input })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url, headers: { cookie }, payload: input })).statusCode).toBe(403);
  // Pre-parse onRequest rejects unauthenticated / cross-origin callers before buffering or parsing invalid/oversized JSON.
  const unauthInvalidJson = await app.inject({
    method: 'POST', url, headers: { 'content-type': 'application/json' }, payload: '{not-valid-json',
  });
  expect(unauthInvalidJson.statusCode).toBe(401);
  expect(unauthInvalidJson.headers['cache-control']).toBe('no-store');
  const badCsrfOversized = await app.inject({
    method: 'POST', url,
    headers: { cookie, 'content-type': 'application/json' },
    payload: 'x'.repeat(Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4 + 16384),
  });
  expect(badCsrfOversized.statusCode).toBe(403);
  expect(badCsrfOversized.headers['cache-control']).toBe('no-store');
  expect((await app.inject({ method: 'POST', url, headers, payload: { ...input, contentBase64: '%' } })).statusCode).toBe(400);
  expect(uploadAttachment).not.toHaveBeenCalled();
  const uploaded = await app.inject({ method: 'POST', url, headers, payload: input });
  expect(uploaded.statusCode).toBe(201);
  expect(uploaded.json()).toEqual(result);
  expect(uploaded.headers['cache-control']).toBe('no-store');
  expect(uploadAttachment).toHaveBeenCalledExactlyOnceWith(requester, 'c', input);
  const maxInput = { ...input, contentBase64: Buffer.alloc(ATTACHMENT_MAX_BYTES).toString('base64') };
  expect((await app.inject({ method: 'POST', url, headers, payload: maxInput })).statusCode).toBe(201);
  expect((await app.inject({ method: 'POST', url, headers,
    payload: { ...input, contentBase64: `${maxInput.contentBase64}AAAA` } })).statusCode).toBe(400);
  expect((await app.inject({ method: 'POST', url: `${url}/attachment/recheck`, headers })).json()).toEqual(result);
  expect(recheckAttachment).toHaveBeenCalledExactlyOnceWith(requester, 'c', 'attachment');
  expect((await app.inject({ method: 'POST', url: `${url}/attachment/cancel`, headers: { cookie } })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: `${url}/attachment/cancel`, headers })).statusCode).toBe(204);
  expect(cancelAttachment).toHaveBeenCalledExactlyOnceWith(requester, 'c', 'attachment');
  expect((await app.inject({ method: 'POST', url: `${url}/batches/batch-1/abandon`, headers: { cookie } })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: `${url}/batches/batch-1/abandon`, headers })).statusCode).toBe(204);
  expect(abandonAttachmentBatch).toHaveBeenCalledExactlyOnceWith(requester, 'c', 'batch-1');
});

it('serves authenticated receipt previews with fixed image type and restrictive headers', async () => {
  const f = fixtures();
  const bytes = Buffer.from([1, 2, 3]);
  const previewAttachment = vi.fn(() => ({ bytes, mimeType: 'image/png' as const }));
  const app = await server({ ...f, issues: { ...f.issues, previewAttachment } });
  const url = '/api/connections/c/attachments/receipt/preview';
  const anonymous = await app.inject({ method: 'GET', url });
  expect(anonymous.statusCode).toBe(401);
  expect(anonymous.headers['cache-control']).toBe('no-store');
  expect(anonymous.headers['x-content-type-options']).toBe('nosniff');
  expect(previewAttachment).not.toHaveBeenCalled();
  expect((await app.inject({ method: 'GET', url: `${url}?url=https://evil.example`, headers: { cookie } })).statusCode).toBe(400);
  for (const extra of [
    { origin: 'https://evil.example' },
    { origin: 'null' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
    { origin, 'sec-fetch-site': 'cross-site' },
  ]) {
    const denied = await app.inject({ method: 'GET', url, headers: { cookie, ...extra } });
    expect(denied.statusCode).toBe(403);
    expect(denied.headers['cache-control']).toBe('no-store');
    expect(denied.headers['x-content-type-options']).toBe('nosniff');
  }
  expect(previewAttachment).not.toHaveBeenCalled();
  const response = await app.inject({ method: 'GET', url, headers: { cookie } });
  expect(response.statusCode).toBe(200);
  expect(response.rawPayload).toEqual(bytes);
  expect(response.headers).toMatchObject({
    'content-type': 'image/png', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  });
  expect(previewAttachment).toHaveBeenCalledExactlyOnceWith(requester, 'c', 'receipt');
  expect((await app.inject({ method: 'GET', url, headers: { cookie, origin, 'sec-fetch-site': 'same-origin' } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'GET', url, headers: { cookie, 'sec-fetch-site': 'none' } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'HEAD', url, headers: { cookie } })).statusCode).toBe(404);
});

it('does not expose malformed previews or inaccessible receipts', async () => {
  const f = fixtures();
  const previewAttachment = vi.fn((_: unknown, _connection: string, id: string) => {
    if (id === 'bad-type') return { bytes: Buffer.from('text'), mimeType: 'text/html' as 'image/png' };
    if (id === 'empty') return { bytes: Buffer.alloc(0), mimeType: 'image/png' as const };
    throw new ApiFailure('NOT_FOUND');
  });
  const app = await server({ ...f, issues: { ...f.issues, previewAttachment } });
  const url = '/api/connections/c/attachments/other/preview';
  const missing = await app.inject({ method: 'GET', url, headers: { cookie } });
  expect(missing.statusCode).toBe(404);
  expect(missing.headers['cache-control']).toBe('no-store');
  expect(missing.headers['x-content-type-options']).toBe('nosniff');
  for (const id of ['bad-type', 'empty']) {
    const invalid = await app.inject({ method: 'GET', url: `/api/connections/c/attachments/${id}/preview`, headers: { cookie } });
    expect(invalid.statusCode).toBe(500);
    expect(invalid.headers['x-content-type-options']).toBe('nosniff');
  }
});

it('serves draft enhancements with stable classified failures, without creating issues', async () => {
  const f = fixtures();
  const result = { title: 'Complete title', body: '## Summary\nDetails', labels: ['bug'] };
  const draftIssue = vi.fn(async () => result);
  const createIssue = vi.fn(() => { throw new Error('Enhancement must not publish'); });
  const app = await server({
    ...f,
    issues: { ...f.issues, draftIssue, createIssue },
  });
  const url = '/api/connections/c/issues/draft';
  const input = { prompt: 'A new issue', title: 'Existing title', body: 'Existing body', labels: ['bug'], mode: 'enhance' };

  expect((await app.inject({ method: 'POST', url, payload: input })).json()).toMatchObject({ code: 'AUTH_REQUIRED' });
  expect((await app.inject({ method: 'POST', url, headers: { cookie }, payload: input })).json()).toMatchObject({ code: 'CSRF_INVALID' });
  expect((await app.inject({ method: 'POST', url, headers, payload: { ...input, mode: 'other' } })).statusCode).toBe(400);
  expect(draftIssue).not.toHaveBeenCalled();

  const success = await app.inject({ method: 'POST', url, headers, payload: input });
  expect(success.statusCode).toBe(200);
  expect(success.json()).toEqual(result);
  expect(draftIssue).toHaveBeenCalledExactlyOnceWith(requester, 'c', input, expect.any(AbortSignal));
  expect(createIssue).not.toHaveBeenCalled();

  const categories = [
    ['invalid_response', 'DRAFT_INVALID_RESPONSE'],
    ['timeout', 'DRAFT_TIMEOUT'],
    ['network', 'DRAFT_NETWORK'],
    ['auth', 'DRAFT_AUTH'],
    ['rate_limit', 'DRAFT_RATE_LIMIT'],
    ['quota', 'DRAFT_QUOTA'],
    ['cancelled', 'DRAFT_CANCELLED'],
    ['invalid_input', 'DRAFT_INVALID_INPUT'],
    ['unknown', 'DRAFT_UNKNOWN'],
  ] as const;
  for (const [category, code] of categories) {
    draftIssue.mockImplementationOnce(async () => {
      throw Object.assign(new Error('classified draft failure'), { category });
    });
    const failed = await app.inject({ method: 'POST', url, headers, payload: input });
    expect(failed.statusCode, category).not.toBe(200);
    expect(failed.json(), category).toMatchObject({ code });
    expect(failed.json(), category).not.toHaveProperty('diagnostics');
    expect(failed.json(), category).not.toHaveProperty('responseExcerpt');
  }
  expect(createIssue).not.toHaveBeenCalled();

  draftIssue.mockRejectedValueOnce(new ApiFailure('NOT_FOUND'));
  const missingConnection = await app.inject({ method: 'POST', url, headers, payload: input });
  expect(missingConnection.statusCode).toBe(404);
  expect(missingConnection.json()).toMatchObject({ code: 'NOT_FOUND' });
});

it('keeps draft unavailable when the repository port does not provide enhancement', async () => {
  const f = fixtures();
  const app = await server(f);
  const result = await app.inject({
    method: 'POST', url: '/api/connections/c/issues/draft', headers,
    payload: { prompt: 'A new issue' },
  });
  expect(result.statusCode).toBe(409);
  expect(result.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
});

it('serves distinct cancellation-aware per-field drafting with classified failures', async () => {
  const f = fixtures();
  const result = { field: 'title' as const, value: 'Focused title' };
  const draftIssueField = vi.fn(async () => result);
  const app = await server({ ...f, issues: { ...f.issues, draftIssueField } });
  const url = '/api/connections/c/issues/draft-field';
  const input = { field: 'title', prompt: 'Make it concise', title: 'Old title', body: 'Unchanged body' };

  expect((await app.inject({ method: 'POST', url, payload: input })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url, headers: { cookie }, payload: input })).statusCode).toBe(403);
  expect((await app.inject({
    method: 'POST', url, headers, payload: { ...input, field: 'unknown' },
  })).statusCode).toBe(400);
  expect(draftIssueField).not.toHaveBeenCalled();

  const ok = await app.inject({ method: 'POST', url, headers, payload: input });
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toEqual(result);
  expect(draftIssueField).toHaveBeenCalledExactlyOnceWith(requester, 'c', input, expect.any(AbortSignal));

  draftIssueField.mockRejectedValueOnce(Object.assign(new Error('invalid output'), { category: 'invalid_response' }));
  expect((await app.inject({ method: 'POST', url, headers, payload: input })).json()).toMatchObject({
    code: 'DRAFT_INVALID_RESPONSE',
  });
  draftIssueField.mockRejectedValueOnce(new ApiFailure('NOT_FOUND'));
  expect((await app.inject({ method: 'POST', url, headers, payload: input })).json()).toMatchObject({
    code: 'NOT_FOUND',
  });
});

it('logs only bounded draft failure metadata without provider or response text', async () => {
  const prompt = 'PRIVATE_PROMPT_DETAILS';
  const title = 'PRIVATE_TITLE_DETAILS';
  const body = 'PRIVATE_BODY_DETAILS';
  const response = `${JSON.stringify({ title, body, labels: ['bug'] })}${' provider output'.repeat(30)}`;
  const error = new DraftExecutionError('invalid_response', {
    phase: 'validate',
    attempts: 2,
    source: new Error(['Bearer', 'sample-secret'].join(' ')),
    response,
  });

  const exporter = new InMemoryLogRecordExporter();
  const provider = new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] });
  logs.setGlobalLoggerProvider(provider);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  try {
    expect(logDraftFailure(error)).toBe('invalid_response');
    expect(warn).not.toHaveBeenCalled();

    const first = exporter.getFinishedLogRecords().at(-1);
    const serialized = JSON.stringify(first);
    expect(first?.body).toBe('WORK_ITEM_DRAFT_FAILED');
    expect(first?.severityText).toBe('WARN');
    expect(first?.attributes).toMatchObject({ category: 'invalid_response', phase: 'validate', attempts: 2 });
    for (const privateText of [prompt, title, body, 'sample-secret', response, 'provider output']) {
      expect(serialized).not.toContain(privateText);
    }
    expect(serialized).not.toMatch(/prompt|currentTitle|currentDescription|authorization:\s*Bearer/i);

    exporter.reset();
    logDraftFailure(new DraftResponseError('INVALID_JSON', {
      phase: 'validate', attempts: 2, response,
    }));
    expect(exporter.getFinishedLogRecords().at(-1)?.attributes).toMatchObject({
      category: 'invalid_response', phase: 'validate', attempts: 2,
    });

    exporter.reset();
    logDraftFailure(new DraftExecutionError('network', {
      phase: '!!!', attempts: -1, source: { message: 'token=sample-secret\nprovider error' }, response: 'short',
    }));
    const networkLog = exporter.getFinishedLogRecords().at(-1);
    expect(networkLog?.attributes).toMatchObject({ category: 'network', phase: 'service', attempts: 0 });
    expect(JSON.stringify(networkLog)).not.toContain('short');
    expect(JSON.stringify(networkLog)).not.toContain('sample-secret');

    exporter.reset();
    logDraftFailure('opaque failure');
    expect(exporter.getFinishedLogRecords().at(-1)?.attributes).toMatchObject({
      category: 'unknown', phase: 'service', attempts: 0,
    });

    exporter.reset();
    logDraftFailure({ code: 'ETIMEDOUT' });
    expect(exporter.getFinishedLogRecords().at(-1)?.attributes).toMatchObject({
      category: 'timeout', phase: 'service', attempts: 0,
    });
  } finally {
    warn.mockRestore();
    logs.disable();
    await provider.shutdown();
  }
});

it('serves optional task cloud-status, record-cloud-outcome, runs overview, and guards unavailable optional ports', async () => {
  const f = fixtures();
  const baseRuns = runFixtures();
  const appWithoutOptionals = await server({ ...f, runs: baseRuns });

  // Unavailable optional ports return 409 CAPABILITY_UNAVAILABLE
  for (const request of [
    { method: 'GET', url: '/api/tasks/t1/cloud-status', headers: { cookie } },
    { method: 'GET', url: '/api/runs', headers: { cookie } },
    { method: 'GET', url: '/api/runs/run%3A1/pull', headers: { cookie } },
    { method: 'GET', url: '/api/runs/run%3A1/activity', headers: { cookie } },
    { method: 'GET', url: '/api/runs/run%3A1/activity/stream', headers: { cookie } },
    { method: 'GET', url: '/api/runs/run%3A1/takeover-preview', headers: { cookie } },
    { method: 'GET', url: '/api/connections/c/artifacts/branch/drift', headers: { cookie } },
    { method: 'POST', url: '/api/connections/c/attachments', headers, payload: { requestId: 'req-1', batchId: 'b1', displayName: 'a.png', mimeType: 'image/png', contentBase64: 'aGVsbG8=' } },
    { method: 'POST', url: '/api/connections/c/attachments/a1/recheck', headers },
    { method: 'POST', url: '/api/connections/c/attachments/a1/cancel', headers },
    { method: 'POST', url: '/api/connections/c/attachments/batches/b1/abandon', headers },
    { method: 'POST', url: '/api/tasks/t1/record-cloud-outcome', headers, payload: { expectedState: 'completed' } },
    { method: 'POST', url: '/api/connections/c/issues', headers, payload: { title: 'Test' } },
    { method: 'POST', url: '/api/runs/run%3A1/refresh', headers },
    { method: 'POST', url: '/api/runs/run%3A1/merge', headers, payload: { requestId: 'm1', method: 'squash', expectedHeadSha: 'abc' } },
  ] satisfies InjectOptions[]) {
    const response = await appWithoutOptionals.inject(request);
    expect(response.statusCode, request.url).toBe(409);
    expect(response.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  }

  // Artifact branch drift route forwards optional offset & limit query parameters
  const getArtifactBranchDrift = vi.fn(async () => ({
    baseSha: null,
    headSha: null,
    files: [],
    valid: true,
    totalFiles: 0,
    offset: 0,
    limit: 50,
    hasMore: false,
    truncated: false,
    omittedCount: 0,
  }));
  const driftApp = await server({
    ...f,
    artifacts: { getDrift: getArtifactBranchDrift },
  });
  expect((await driftApp.inject({ url: '/api/connections/c/artifacts/branch/drift', headers: { cookie } })).statusCode).toBe(200);
  expect(getArtifactBranchDrift).toHaveBeenLastCalledWith(requester, 'c');
  expect((await driftApp.inject({ url: '/api/connections/c/artifacts/branch/drift?offset=2&limit=5', headers: { cookie } })).statusCode).toBe(200);
  expect(getArtifactBranchDrift).toHaveBeenLastCalledWith(requester, 'c', { offset: 2, limit: 5 });
  await driftApp.close();

  // Azure DevOps rejects reconnect_copilot and accepts connect (without hostId)
  expect((await appWithoutOptionals.inject({
    method: 'POST', url: '/api/auth/azure-devops/start', headers,
    payload: { intent: 'reconnect_copilot', accountId: 'acc-1' },
  })).statusCode).toBe(400);
  expect((await appWithoutOptionals.inject({
    method: 'POST', url: '/api/auth/azure-devops/start', headers,
    payload: { intent: 'connect', repositoryUrl: 'https://dev.azure.com/org/proj/_git/repo' },
  })).statusCode).toBe(200);
  await appWithoutOptionals.close();
  app = undefined;

  // Enabled optional ports return validated payloads
  const cloudStatus = vi.fn(() => ({ state: 'completed' as const, recordableOutcome: 'completed' as const }));
  const recordCloudOutcome = vi.fn(() => ({ state: 'completed' as const }));
  const overview = vi.fn(() => ({
    days: 7,
    repositories: [],
    unchecked: [],
    runs: [],
    summary: {
      runsInFlight: 0, activeSessions: 0, needsYouRuns: 0, needsYouHasDecision: false,
      oldestWaitAt: null, prsOpened: 0, prsMerged: 0, prsClosedUnmerged: 0,
      credits: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
      medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
      dailyCredits: [], dailyRunsInFlight: [], models: [],
      friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
    },
  }));
  const appWithOptionals = await server({
    ...f,
    tasks: { ...f.tasks, cloudStatus, recordCloudOutcome },
    runs: { ...baseRuns, overview },
  });

  const statusRes = await appWithOptionals.inject({ url: '/api/tasks/t1/cloud-status', headers: { cookie } });
  expect(statusRes.statusCode).toBe(200);
  expect(statusRes.json()).toEqual({ state: 'completed', recordableOutcome: 'completed' });
  expect(cloudStatus).toHaveBeenCalledExactlyOnceWith(requester, 't1');

  const outcomeRes = await appWithOptionals.inject({
    method: 'POST', url: '/api/tasks/t1/record-cloud-outcome', headers, payload: { expectedState: 'completed' },
  });
  expect(outcomeRes.statusCode).toBe(200);
  expect(outcomeRes.json()).toEqual({ state: 'completed' });
  expect(recordCloudOutcome).toHaveBeenCalledExactlyOnceWith(requester, 't1', { expectedState: 'completed' });

  const overviewRes = await appWithOptionals.inject({ url: '/api/runs?days=7', headers: { cookie } });
  expect(overviewRes.statusCode).toBe(200);
  expect(overviewRes.json().days).toBe(7);
  expect(overview).toHaveBeenCalledExactlyOnceWith(requester, { days: '7' });
});

it('serves POST /api/copilot/accounts/:id/catalog when copilotCatalog is configured', async () => {
  const f = fixtures();
  const catalogPayload: CopilotCatalogDto = {
    models: [{ id: 'gpt-5', name: 'GPT-5', policy: 'enabled', reasoning: ['low', 'high'], defaultReasoning: 'high' }],
    quota: [{ kind: 'premium_interactions', unit: 'requests', used: 10, limit: 100, unlimited: false, resetsAt: null }],
    credits: null,
  };
  const copilotCatalog = vi.fn(() => catalogPayload);
  const app = await server({ ...f, identity: { ...f.identity, copilotCatalog } });

  const response = await app.inject({ method: 'POST', url: '/api/copilot/accounts/acc-1/catalog', headers });
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.json()).toEqual(catalogPayload);
  expect(copilotCatalog).toHaveBeenCalledExactlyOnceWith(requester, 'acc-1');
});

it('propagates request abort and ignores post-response close on draft requests', async () => {
  const f = fixtures();
  let mode: 'pre-destroyed' | 'aborted-midflight' | 'closed-after-end' = 'pre-destroyed';
  let observedRaw: { req: import('node:http').IncomingMessage; res: import('node:http').ServerResponse } | undefined;
  let capturedSignal: AbortSignal | undefined;
  const draftIssue = vi.fn(async (_req: { id: string }, _id: string, _input: DraftIssueDto, signal?: AbortSignal) => {
    capturedSignal = signal;
    if (mode === 'aborted-midflight') {
      observedRaw!.req.emit('aborted');
      expect(signal?.aborted).toBe(true);
      throw signal!.reason;
    }
    if (mode === 'closed-after-end') {
      Object.defineProperty(observedRaw!.res, 'writableEnded', { value: true, configurable: true });
      try {
        observedRaw!.res.emit('close');
      } finally {
        Reflect.deleteProperty(observedRaw!.res, 'writableEnded');
      }
      expect(signal?.aborted).toBe(false);
    }
    return { title: 'Drafted', body: '## Summary\nReady.', labels: [] };
  });

  const localApp = Fastify({ logger: false });
  localApp.addHook('preHandler', async (request, reply) => {
    observedRaw = { req: request.raw, res: reply.raw };
    if (mode === 'pre-destroyed') {
      Object.defineProperty(reply.raw, 'destroyed', { value: true, configurable: true });
    }
  });

  registerPortalRoutes(localApp, {
    slices: { ...f, issues: { ...f.issues, draftIssue } },
    publicOrigin: origin,
  });
  const address = await localApp.listen({ host: '127.0.0.1', port: 0 });
  const postDraft = () => fetch(`${address}/api/connections/c/issues/draft`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Idea' }),
  });
  try {
    const preDestroyed = await localApp.inject({
      method: 'POST', url: '/api/connections/c/issues/draft', headers, payload: { prompt: 'Idea' },
    });
    expect(preDestroyed.statusCode).not.toBe(200);
    expect(draftIssue).not.toHaveBeenCalled();

    mode = 'aborted-midflight';
    const midflight = await localApp.inject({
      method: 'POST', url: '/api/connections/c/issues/draft', headers, payload: { prompt: 'Idea' },
    });
    expect(midflight.json()).toMatchObject({ code: 'DRAFT_CANCELLED' });
    expect(capturedSignal?.aborted).toBe(true);

    mode = 'closed-after-end';
    const closedAfterEnd = await postDraft();
    expect(closedAfterEnd.status).toBe(200);
    expect(await closedAfterEnd.json()).toEqual({ title: 'Drafted', body: '## Summary\nReady.', labels: [] });
    expect(capturedSignal?.aborted).toBe(false);
  } finally {
    await localApp.close();
  }
});

it('propagates aborted field-draft requests into the repository port', async () => {
  const f = fixtures();
  let raw: import('node:http').IncomingMessage | undefined;
  let mode: 'pre-aborted' | 'abort' | 'close-ended' = 'pre-aborted';
  let capturedSignal: AbortSignal | undefined;
  const draftIssueField = vi.fn(async (
    _req: { id: string }, _id: string, _input: DraftIssueFieldDto, signal?: AbortSignal,
  ) => {
    capturedSignal = signal;
    if (mode === 'abort') {
      raw!.emit('aborted');
      expect(signal?.aborted).toBe(true);
      throw signal!.reason;
    }
    return { field: 'title' as const, value: 'Still ok' };
  });
  const localApp = Fastify({ logger: false });
  localApp.addHook('preHandler', async (request) => {
    raw = request.raw;
    if (mode === 'pre-aborted') Object.defineProperty(request.raw, 'aborted', { value: true, configurable: true });
  });
  registerPortalRoutes(localApp, {
    slices: { ...f, issues: { ...f.issues, draftIssueField } },
    publicOrigin: origin,
  });
  try {
    const preAborted = await localApp.inject({
      method: 'POST', url: '/api/connections/c/issues/draft-field', headers,
      payload: { field: 'title', title: 'Existing', body: 'Current body' },
    });
    expect(preAborted.statusCode).not.toBe(200);
    expect(draftIssueField).not.toHaveBeenCalled();

    mode = 'abort';
    const response = await localApp.inject({
      method: 'POST', url: '/api/connections/c/issues/draft-field', headers,
      payload: { field: 'title', title: 'Existing', body: 'Current body' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'DRAFT_CANCELLED' });

    mode = 'close-ended';
    const address = await localApp.listen({ host: '127.0.0.1', port: 0 });
    const res = await fetch(`${address}/api/connections/c/issues/draft-field`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ field: 'title', title: 'Existing', body: 'Current body' }),
    });
    expect(res.status).toBe(200);
    expect(capturedSignal?.aborted).toBe(false);
  } finally {
    await localApp.close();
  }
});

it('returns CAPABILITY_UNAVAILABLE when optional repository or insights ports are omitted', async () => {
  const f = fixtures();
  const localApp = Fastify({ logger: false });
  registerPortalRoutes(localApp, {
    slices: { ...f, insights: undefined },
    publicOrigin: origin,
  });
  try {
    expect((await localApp.inject({ method: 'GET', url: '/api/connections/c/issue-create-options', headers })).json())
      .toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect((await localApp.inject({ method: 'GET', url: '/api/insights?range=7d', headers })).json())
      .toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect((await localApp.inject({ method: 'GET', url: '/api/insights/runs?range=7d', headers })).json())
      .toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect((await localApp.inject({
      method: 'PATCH', url: '/api/connections/c/issues/1', headers,
      payload: { requestId: 'r1', expectedRevision: 'v1', changes: { title: 'New' } },
    })).json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect((await localApp.inject({
      method: 'POST', url: '/api/connections/c/issues/draft-field', headers,
      payload: { field: 'title', title: 'Old' },
    })).json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  } finally {
    await localApp.close();
  }
});

it('serves artifact branch read/initialize/recheck/acknowledge-drift routes and triggers eager post-connect initialization', async () => {
  const f = fixtures();
  const branchStatus: ArtifactBranchStatus = {
    connectionId: 'c',
    branchName: 'software-factory-artifacts-alice',
    ownerAlias: 'alice',
    state: 'ready',
    reasonCode: null,
    rootCommitSha: 'a'.repeat(40),
    lastFactoryCommitSha: 'b'.repeat(40),
    observedHeadSha: 'b'.repeat(40),
    lastVerifiedAt: '2026-12-09T00:00:00.000Z',
  };
  const getArtifactBranch = vi.fn<() => ArtifactBranchStatus | null>(() => branchStatus);
  const ensureArtifactBranch = vi.fn(() => branchStatus);
  const recheckArtifactBranch = vi.fn(() => branchStatus);
  const acknowledgeArtifactBranchDrift = vi.fn(() => branchStatus);
  const initializeArtifactBranch = vi.fn();
  const app = await server({
    ...f,
    artifacts: {
      getBranch: getArtifactBranch,
      initialize: ensureArtifactBranch,
      recheck: recheckArtifactBranch,
      acknowledgeDrift: acknowledgeArtifactBranchDrift,
    },
    onRepositoryConnected: initializeArtifactBranch,
  });

  // GET /api/connections/:id/artifacts/branch requires session, returns no-store, supports status and null.
  expect((await app.inject({ method: 'GET', url: '/api/connections/c/artifacts/branch' })).statusCode).toBe(401);
  expect((await app.inject({ method: 'HEAD', url: '/api/connections/c/artifacts/branch', headers: { cookie } })).statusCode).toBe(404);
  const readStatus = await app.inject({ method: 'GET', url: '/api/connections/c/artifacts/branch', headers: { cookie } });
  expect(readStatus.statusCode).toBe(200);
  expect(readStatus.headers['cache-control']).toBe('no-store');
  expect(readStatus.json()).toEqual(branchStatus);
  expect(getArtifactBranch).toHaveBeenCalledExactlyOnceWith(requester, 'c');

  getArtifactBranch.mockReturnValueOnce(null);
  const readNull = await app.inject({ method: 'GET', url: '/api/connections/c/artifacts/branch', headers: { cookie } });
  expect(readNull.statusCode).toBe(200);
  expect(readNull.headers['cache-control']).toBe('no-store');
  expect(readNull.json()).toBeNull();

  // POST endpoints enforce session + CSRF + Origin and return ArtifactBranchStatus.
  for (const [suffix, fn] of [
    ['initialize', ensureArtifactBranch],
    ['recheck', recheckArtifactBranch],
    ['acknowledge-drift', acknowledgeArtifactBranchDrift],
  ] as const) {
    const url = `/api/connections/c/artifacts/branch/${suffix}`;
    expect((await app.inject({ method: 'POST', url })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url, headers: { cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: { ...headers, origin: 'https://evil.example' } })).statusCode).toBe(403);
    expect(fn).not.toHaveBeenCalled();

    const ok = await app.inject({ method: 'POST', url, headers });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.json()).toEqual(branchStatus);
    expect(fn).toHaveBeenCalledExactlyOnceWith(requester, 'c');
  }

  // OAuth callback triggers async initializeArtifactBranch when connectionId is returned.
  f.identity.completeAuthorization.mockReturnValueOnce({ redirectTo: '/issues', connectionId: 'conn-42' } as { redirectTo: string; sessionId?: string });
  const cb = await app.inject({ url: '/auth/github/callback?state=s&code=c', headers: { cookie } });
  expect(cb.statusCode).toBe(303);
  expect(cb.headers.location).toBe('/issues');
  expect(initializeArtifactBranch).toHaveBeenCalledExactlyOnceWith(requester, 'conn-42');

  // OAuth callback without connectionId does not trigger initializeArtifactBranch.
  f.identity.completeAuthorization.mockReturnValueOnce({ redirectTo: '/settings/copilot' });
  expect((await app.inject({ url: '/auth/github/callback?state=s&code=c', headers: { cookie } })).statusCode).toBe(303);
  expect(initializeArtifactBranch).toHaveBeenCalledTimes(1);

  // Without optional artifact ports, all 4 endpoints return 409 CAPABILITY_UNAVAILABLE.
  await app.close();
  const bare = await server(fixtures());
  expect((await bare.inject({ method: 'GET', url: '/api/connections/c/artifacts/branch', headers: { cookie } })).json())
    .toMatchObject({ status: 409, code: 'CAPABILITY_UNAVAILABLE' });
  for (const suffix of ['initialize', 'recheck', 'acknowledge-drift']) {
    expect((await bare.inject({ method: 'POST', url: `/api/connections/c/artifacts/branch/${suffix}`, headers })).json())
      .toMatchObject({ status: 409, code: 'CAPABILITY_UNAVAILABLE' });
  }
});

it('keeps automatic sync recovery read-only without provisioning artifact branches', async () => {
  const f = fixtures();
  const app = await server(f);
  const autoRes = await app.inject({
    method: 'POST', url: '/api/connections/c/sync', headers, payload: { trigger: 'automatic' },
  });
  expect(autoRes.statusCode).toBe(202);
  expect(f.repositories.sync).toHaveBeenLastCalledWith(requester, 'c', { provisionArtifactBranch: false });

  const manualRes = await app.inject({
    method: 'POST', url: '/api/connections/c/sync', headers, payload: {},
  });
  expect(manualRes.statusCode).toBe(202);
  expect(f.repositories.sync).toHaveBeenLastCalledWith(requester, 'c');

  expect((await app.inject({
    method: 'POST', url: '/api/connections/c/sync', headers, payload: { trigger: 'bogus' },
  })).statusCode).toBe(400);
});

it('serves GET /api/runs/:id/takeover-preview and POST /api/runs/:id/takeover with auth, CSRF, and validation', async () => {
  const f = fixtures();
  const baseRuns = runFixtures();
  const previewPayload: TakeoverPreviewDto = {
    runId: 'run-1',
    state: 'working',
    workMode: 'github_managed',
    ownerDeviceName: 'Work-Laptop',
    epoch: 2,
    snapshotBlobSha: 'a'.repeat(40),
    lastSnapshotAt: '2026-12-10T11:58:00.000Z',
    liveDeviceWarning: true,
    provenanceVerified: false,
    provenanceReason: 'UNSIGNED_COMMIT',
    models: { planner: 'claude-sonnet-5', implementer: 'gpt-5', reviewer: 'claude-sonnet-4', merger: 'gpt-5' },
    customInstructions: 'Follow coding style',
    pendingFeedback: null,
    pieceRetryGuidance: [],
    conflictGuidance: null,
  };
  const detailPayload = baseRuns.detail() as RunDetailDto;
  const takeoverPreview = vi.fn(async () => previewPayload);
  const takeover = vi.fn(async () => detailPayload);

  // Without optional takeover hooks -> 409 CAPABILITY_UNAVAILABLE
  const bare = await server({ ...f, runs: baseRuns });
  expect((await bare.inject({ url: '/api/runs/run-1/takeover-preview', headers: { cookie } })).json())
    .toMatchObject({ status: 409, code: 'CAPABILITY_UNAVAILABLE' });
  expect((await bare.inject({
    method: 'POST', url: '/api/runs/run-1/takeover', headers,
    payload: { requestId: 'req-1', expectedEpoch: 2, copilotAccountId: 'acc-1' },
  })).json()).toMatchObject({ status: 409, code: 'CAPABILITY_UNAVAILABLE' });
  await bare.close();

  const app = await server({ ...f, runs: { ...baseRuns, takeoverPreview, takeover } });
  // Auth & CSRF guards
  expect((await app.inject({ url: '/api/runs/run-1/takeover-preview' })).statusCode).toBe(401);
  expect((await app.inject({ method: 'HEAD', url: '/api/runs/run-1/takeover-preview', headers: { cookie } })).statusCode).toBe(404);
  expect((await app.inject({
    method: 'POST', url: '/api/runs/run-1/takeover',
    payload: { requestId: 'req-1', expectedEpoch: 2, copilotAccountId: 'acc-1' },
  })).statusCode).toBe(401);
  expect((await app.inject({
    method: 'POST', url: '/api/runs/run-1/takeover', headers: { cookie },
    payload: { requestId: 'req-1', expectedEpoch: 2, copilotAccountId: 'acc-1' },
  })).statusCode).toBe(403);
  expect((await app.inject({
    method: 'POST', url: '/api/runs/run-1/takeover', headers,
    payload: { requestId: 'req-1', expectedEpoch: 0, copilotAccountId: 'acc-1' },
  })).statusCode).toBe(400);

  const previewRes = await app.inject({ url: '/api/runs/run-1/takeover-preview', headers: { cookie } });
  expect(previewRes.statusCode).toBe(200);
  expect(previewRes.headers['cache-control']).toBe('no-store');
  expect(previewRes.json()).toEqual(previewPayload);
  expect(takeoverPreview).toHaveBeenCalledExactlyOnceWith(requester, 'run-1');

  const body = { requestId: 'req-1', expectedEpoch: 2, copilotAccountId: 'acc-1', intent: 'stop', clearGuidance: true };
  const takeoverRes = await app.inject({
    method: 'POST', url: '/api/runs/run-1/takeover', headers, payload: body,
  });
  expect(takeoverRes.statusCode).toBe(200);
  expect(takeoverRes.headers['cache-control']).toBe('no-store');
  expect(takeoverRes.json()).toEqual(detailPayload);
  expect(takeover).toHaveBeenCalledExactlyOnceWith(requester, 'run-1', body);

  takeover.mockRejectedValueOnce(new ApiFailure('RUN_STATE_CHANGED'));
  const staleRes = await app.inject({
    method: 'POST', url: '/api/runs/run-1/takeover', headers, payload: body,
  });
  expect(staleRes.statusCode).toBe(409);
  expect(staleRes.json()).toMatchObject({ code: 'RUN_STATE_CHANGED' });
});

it('serves GET /api/runs/:id/activity, streams SSE /api/runs/:id/activity/stream with filters, Last-Event-ID resume, dedup, finalization & shutdown, and retires /console with 404', async () => {
  const { createActivityEventBus } = await import('../../slices/runs/activity/bus.js');
  const bus = createActivityEventBus();
  const base = runFixtures();
  const sampleEvent = {
    seq: 1,
    eventId: 'tool:tc-1',
    parentEventId: null,
    pieceId: 'piece-1',
    sessionRowId: 'sess-1',
    runtimeSource: 'factory_managed' as const,
    sdkType: 'tool.execution_complete',
    category: 'tool' as const,
    level: 'info' as const,
    status: 'succeeded' as const,
    title: 'Started',
    occurredAt: '2026-12-13T10:00:00.000Z',
    payload: { summary: 'Started' },
  };
  const activityPayload = {
    runId: 'run-1',
    workMode: 'factory_managed' as const,
    live: true,
    finalized: false,
    mirrored: false,
    sessions: [],
    levelCounts: { error: 0, warn: 0, info: 1, debug: 0, trace: 0 },
    events: [sampleEvent],
    firstSeq: 1,
    nextSeq: 1,
    hasEarlier: false,
    hasMore: false,
  };
  const activityRead = vi.fn(() => activityPayload);
  const activityStream = vi.fn(
    (
      _req,
      runId: string,
      query: { afterSeq?: string; sessionId?: string; pieceId?: string; minLevel?: string; categories?: string },
    ): RunActivityStreamHandle => {
      if (runId === 'missing') throw new ApiFailure('NOT_FOUND');
      const afterSeq = Number(query.afterSeq ?? 0);
      const initial = activityPayload.events.filter((e) => e.seq > afterSeq);
      return {
        initial,
        countsSnapshot: () => ({ seq: 1, levelCounts: { error: 0, warn: 0, info: 1, debug: 2, trace: 0 } }),
        live: true,
        finalized: false,
        terminalState: null,
        subscribe: (listener) => bus.subscribe(runId, listener),
        trackStream: (close) => bus.trackStream(close),
      };
    },
  );

  const app = await server({
    ...fixtures(),
    runs: { ...base, activity: activityRead, activityStream },
  });

  // 1. Legacy /console routes are cleanly retired (404)
  expect((await app.inject({ url: '/api/runs/run-1/console', headers: { cookie } })).statusCode).toBe(404);
  expect((await app.inject({ url: '/api/runs/run-1/console/stream', headers: { cookie } })).statusCode).toBe(404);

  // 2. Auth, query validation (400 on invalid minLevel / unknown categories), and snapshot endpoint
  expect((await app.inject({ url: '/api/runs/run-1/activity' })).statusCode).toBe(401);
  expect((await app.inject({ url: '/api/runs/run-1/activity?minLevel=verbose', headers: { cookie } })).statusCode).toBe(400);
  expect((await app.inject({ url: '/api/runs/run-1/activity?categories=tool,bogus', headers: { cookie } })).statusCode).toBe(400);
  expect((await app.inject({ url: '/api/runs/run-1/activity/stream?minLevel=verbose', headers: { cookie } })).statusCode).toBe(400);
  expect((await app.inject({ url: '/api/runs/run-1/activity/stream?categories=unknown', headers: { cookie } })).statusCode).toBe(400);

  const snap = await app.inject({
    url: '/api/runs/run-1/activity?minLevel=debug&categories=tool,subagent&sessionId=sess-1&pieceId=piece-1&afterSeq=0&limit=50',
    headers: { cookie },
  });
  expect(snap.statusCode).toBe(200);
  expect(snap.headers['cache-control']).toBe('no-store');
  expect(snap.json()).toEqual(activityPayload);
  expect(activityRead).toHaveBeenCalledWith(
    requester,
    'run-1',
    expect.objectContaining({
      minLevel: 'debug',
      categories: 'tool,subagent',
      sessionId: 'sess-1',
      pieceId: 'piece-1',
      afterSeq: '0',
      limit: '50',
    }),
  );

  // 3. SSE auth / 404 errors return normal JSON Problem BEFORE hijack
  expect((await app.inject({ url: '/api/runs/run-1/activity/stream' })).statusCode).toBe(401);
  expect((await app.inject({ url: '/api/runs/missing/activity/stream', headers: { cookie } })).statusCode).toBe(404);

  // 4. Real loopback HTTP SSE streaming: initial replay + live dedup + live minLevel/categories/sessionId/pieceId filtering + Last-Event-ID + done
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const res = await fetch(`${address}/api/runs/run-1/activity/stream?minLevel=info&categories=tool,subagent`, {
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    const readUntil = async (needle: string): Promise<void> => {
      while (!received.includes(needle)) {
        const chunk = await reader.read();
        if (chunk.done) break;
        received += decoder.decode(chunk.value, { stream: true });
      }
    };

    await readUntil('id: 1');
    // Duplicate seq 1 pushed live MUST be deduplicated
    bus.publish({
      seq: 1, runId: 'run-1', pieceId: 'piece-1', sessionRowId: 'sess-1', runtimeSource: 'factory_managed',
      eventId: 'tool:tc-1', sourceVersion: null, parentEventId: null, sdkType: 'tool.execution_complete',
      category: 'tool', level: 3, status: 'succeeded', title: 'Dup', payload: {}, occurredAt: 1_000,
    });
    // Debug event filtered out by minLevel=info
    bus.publish({
      seq: 2, runId: 'run-1', pieceId: 'piece-1', sessionRowId: 'sess-1', runtimeSource: 'factory_managed',
      eventId: 'tool:tc-2', sourceVersion: null, parentEventId: null, sdkType: 'tool.execution_start',
      category: 'tool', level: 4, status: 'running', title: 'Filtered debug', payload: {}, occurredAt: 1_500,
    });
    // Info event with wrong category filtered out by categories=tool,subagent
    bus.publish({
      seq: 3, runId: 'run-1', pieceId: 'piece-1', sessionRowId: 'sess-1', runtimeSource: 'factory_managed',
      eventId: 'msg:1', sourceVersion: null, parentEventId: null, sdkType: 'assistant.message',
      category: 'message', level: 3, status: 'info', title: 'Filtered category', payload: {}, occurredAt: 1_600,
    });
    // Matching live event MUST arrive
    bus.publish({
      seq: 4, runId: 'run-1', pieceId: 'piece-1', sessionRowId: 'sess-1', runtimeSource: 'factory_managed',
      eventId: 'subagent:sa-1', sourceVersion: null, parentEventId: null, sdkType: 'subagent.started',
      category: 'subagent', level: 3, status: 'running', title: 'Subagent Explore', payload: {}, occurredAt: 2_000,
    });
    bus.notifyFinalized('run-1', 'completed');
    await readUntil('event: done');

    expect(received.match(/^id: 1$/gm)?.length).toBe(1);
    expect(received).toContain('event: activity');
    expect(received).toContain('event: counts\ndata: {"seq":1,"levelCounts":{"error":0,"warn":0,"info":1,"debug":2,"trace":0}}');
    expect(received).toContain('event: count\ndata: {"seq":2,"level":"debug"}');
    expect(received).toContain('event: count\ndata: {"seq":3,"level":"info"}');
    expect(received).not.toContain('Filtered debug');
    expect(received).not.toContain('Filtered category');
    expect(received).toContain('id: 4');
    expect(received).toContain('Subagent Explore');
    expect(received).toContain('event: done\ndata: {"runId":"run-1","state":"completed","finalized":true}');

    // Resume with Last-Event-ID: 1 + sessionId + pieceId filters live events and closes on bus.closeAllStreams()
    const res2 = await fetch(`${address}/api/runs/run-1/activity/stream?sessionId=sess-1&pieceId=piece-1`, {
      headers: { cookie, 'Last-Event-ID': '1' },
    });
    expect(res2.status).toBe(200);
    expect(activityStream).toHaveBeenLastCalledWith(
      requester,
      'run-1',
      expect.objectContaining({ afterSeq: '1', sessionId: 'sess-1', pieceId: 'piece-1' }),
    );
    bus.publish({
      seq: 5, runId: 'run-1', pieceId: 'piece-1', sessionRowId: 'other-sess', runtimeSource: 'github_managed',
      eventId: 'gh:other-sess', sourceVersion: null, parentEventId: null, sdkType: 'github.task_state',
      category: 'lifecycle', level: 3, status: 'info', title: 'OtherSession', payload: {}, occurredAt: 3_000,
    });
    bus.publish({
      seq: 6, runId: 'run-1', pieceId: 'other-piece', sessionRowId: 'sess-1', runtimeSource: 'github_managed',
      eventId: 'gh:other-piece', sourceVersion: null, parentEventId: null, sdkType: 'github.task_state',
      category: 'lifecycle', level: 3, status: 'info', title: 'OtherPiece', payload: {}, occurredAt: 3_100,
    });
    bus.closeAllStreams();
    const text2 = await res2.text();
    expect(text2).not.toContain('id: 1');
    expect(text2).not.toContain('OtherSession');
    expect(text2).not.toContain('OtherPiece');

    // Terminal & finalized run emits initial events + event: done with finalized:true immediately and closes
    activityStream.mockReturnValueOnce({
      initial: activityPayload.events,
      live: false,
      finalized: true,
      terminalState: 'completed',
      subscribe: () => () => {},
      trackStream: () => () => {},
    });
    const res3 = await fetch(`${address}/api/runs/run-1/activity/stream`, { headers: { cookie } });
    expect(res3.status).toBe(200);
    const text3 = await res3.text();
    expect(text3).toContain('id: 1');
    expect(text3).toContain('event: done\ndata: {"runId":"run-1","state":"completed","finalized":true}');

    // Non-live, unfinalized stream replays events and closes WITHOUT emitting event: done
    activityStream.mockReturnValueOnce({
      initial: activityPayload.events,
      live: false,
      finalized: false,
      terminalState: null,
      subscribe: () => () => {},
      trackStream: () => () => {},
    });
    const resNonLive = await fetch(`${address}/api/runs/run-1/activity/stream`, { headers: { cookie } });
    expect(resNonLive.status).toBe(200);
    const textNonLive = await resNonLive.text();
    expect(textNonLive).toContain('id: 1');
    expect(textNonLive).not.toContain('event: done');

    // Mirrored non-terminal run stays open as a live stream, pushes hydrated snapshot updates, and ends on done
    let mirroredListener: ((msg: ActivityStreamMessage) => void) | null = null;
    activityStream.mockReturnValueOnce({
      initial: activityPayload.events,
      live: true,
      finalized: false,
      terminalState: null,
      subscribe: (listener) => {
        mirroredListener = listener;
        return () => { mirroredListener = null; };
      },
      trackStream: () => () => {},
    });
    const mirroredPromise = fetch(`${address}/api/runs/run-1/activity/stream`, { headers: { cookie } });
    await vi.waitFor(() => expect(mirroredListener).not.toBeNull());
    mirroredListener!({
      type: 'event',
      event: {
        seq: 2, runId: 'run-1', pieceId: null, sessionRowId: null, runtimeSource: 'engine',
        eventId: 'mirror:hydrated-2', sourceVersion: null, parentEventId: null,
        sdkType: 'engine.snapshot_hydrated', category: 'lifecycle', level: 3, status: 'info',
        title: 'Mirrored snapshot updated', payload: {}, occurredAt: 1_700_000_002_000,
      },
    });
    mirroredListener!({ type: 'done', runId: 'run-1', state: 'completed', finalized: true });
    const resMirroredLive = await mirroredPromise;
    expect(resMirroredLive.status).toBe(200);
    const textMirroredLive = await resMirroredLive.text();
    expect(textMirroredLive).toContain('id: 1');
    expect(textMirroredLive).toContain('id: 2');
    expect(textMirroredLive).toContain('Mirrored snapshot updated');
    expect(textMirroredLive).toContain('event: done\ndata: {"runId":"run-1","state":"completed","finalized":true}');

    // app.close() resolves promptly while an SSE client is actively connected
    const openStreamRes = await fetch(`${address}/api/runs/run-1/activity/stream`, { headers: { cookie } });
    expect(openStreamRes.status).toBe(200);

    // Synchronous done inside stream.subscribe() invokes the returned unsubscribe callback
    const syncDoneUnsub = vi.fn();
    activityStream.mockReturnValueOnce({
      initial: [],
      live: true,
      finalized: false,
      terminalState: null,
      subscribe: (listener) => {
        listener({ type: 'done', runId: 'run-1', state: 'completed', finalized: true });
        return syncDoneUnsub;
      },
      trackStream: () => () => {},
    });
    const syncDoneRes = await fetch(`${address}/api/runs/run-1/activity/stream`, { headers: { cookie } });
    expect(syncDoneRes.status).toBe(200);
    expect(await syncDoneRes.text()).toContain('event: done\ndata: {"runId":"run-1","state":"completed","finalized":true}');
    expect(syncDoneUnsub).toHaveBeenCalledOnce();

    // Revoking authorization stops further event delivery and closes the open stream
    let authorized = true;
    activityStream.mockReturnValueOnce({
      initial: [],
      live: true,
      finalized: false,
      terminalState: null,
      isAuthorized: () => authorized,
      subscribe: (listener) => bus.subscribe('run-auth-check', listener),
      trackStream: (close) => bus.trackStream(close),
    });
    const authRes = await fetch(`${address}/api/runs/run-auth-check/activity/stream`, { headers: { cookie } });
    expect(authRes.status).toBe(200);
    authorized = false;
    bus.publish({
      seq: 10, runId: 'run-auth-check', pieceId: null, sessionRowId: 'sess-1', runtimeSource: 'factory_managed',
      eventId: 'sec:1', sourceVersion: null, parentEventId: null, sdkType: 'supervisor.status',
      category: 'lifecycle', level: 3, status: 'info', title: 'MUST_NOT_LEAK_AFTER_REVOKE', payload: {}, occurredAt: 4_000,
    });
    const authText = await authRes.text();
    expect(authText).not.toContain('MUST_NOT_LEAK_AFTER_REVOKE');

    // Multi-page replay streams large payloads cleanly under backpressure
    const largeChunk = 'x'.repeat(2_000);
    activityStream.mockReturnValueOnce({
      initial: [{ ...sampleEvent, seq: 1, payload: { summary: largeChunk } }],
      *replayMore() {
        yield Array.from({ length: 40 }, (_, i) => ({
          ...sampleEvent,
          seq: i + 2,
          eventId: `tool:tc-${i + 2}`,
          payload: { summary: largeChunk },
        }));
      },
      live: false,
      finalized: true,
      terminalState: 'completed',
      subscribe: () => () => {},
      trackStream: () => () => {},
    });
    const bpRes = await fetch(`${address}/api/runs/run-bp/activity/stream`, { headers: { cookie } });
    expect(bpRes.status).toBe(200);
    const bpText = await bpRes.text();
    expect(bpText).toContain('id: 41');
    expect(bpText).toContain('event: done\ndata: {"runId":"run-bp","state":"completed","finalized":true}');

    const closePromise = app.close();
    await Promise.race([
      closePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('app.close() deadlocked with open SSE client')), 2_000)),
    ]);
    await openStreamRes.text();
  } finally {
    await app.close();
  }
});

it('serves POST /api/runs/:id/questions/:questionId/answer with owner auth, Origin, CSRF, and validation', async () => {
  const f = fixtures();
  const baseRuns = runFixtures();
  const answered = {
    id: 'q-1',
    leaseId: 'lease-1',
    sessionRowId: 'sess-1',
    question: 'Which approach?',
    choices: ['A', 'B'],
    state: 'answered' as const,
    answer: 'Option A',
    createdAt: '2026-12-14T10:00:00.000Z',
    answeredAt: '2026-12-14T10:05:00.000Z',
  };
  const answerQuestion = vi.fn(() => answered);
  const app = await server({ ...f, runs: { ...baseRuns, answerQuestion } });
  const bare = await server({ ...f, runs: baseRuns });
  try {
    // Missing auth -> 401
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/runs/run-1/questions/q-1/answer',
      payload: { answer: 'Option A' },
    });
    expect(unauth.statusCode).toBe(401);

    // Missing Origin/CSRF -> 403
    const noCsrf = await app.inject({
      method: 'POST',
      url: '/api/runs/run-1/questions/q-1/answer',
      headers: { cookie },
      payload: { answer: 'Option A' },
    });
    expect(noCsrf.statusCode).toBe(403);

    // Blank answer -> 400
    const badBody = await app.inject({
      method: 'POST',
      url: '/api/runs/run-1/questions/q-1/answer',
      headers,
      payload: { answer: '   ' },
    });
    expect(badBody.statusCode).toBe(400);

    // Valid answer -> 200
    const ok = await app.inject({
      method: 'POST',
      url: '/api/runs/run-1/questions/q-1/answer',
      headers,
      payload: { answer: 'Option A' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual(answered);
    expect(answerQuestion).toHaveBeenCalledWith({ id: 'user-one' }, 'run-1', 'q-1', { answer: 'Option A' });

    // Unwired handler -> CAPABILITY_UNAVAILABLE
    const unwired = await bare.inject({
      method: 'POST',
      url: '/api/runs/run-1/questions/q-1/answer',
      headers,
      payload: { answer: 'Option A' },
    });
    expect(unwired.statusCode).toBe(409);
    expect(unwired.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  } finally {
    await app.close();
    await bare.close();
  }
});

it('disposes live SSE activityStream and releases activityBus when client disconnects or logs out mid-replay before subscribe() runs', async () => {
  const { createActivityEventBus } = await import('../../slices/runs/activity/bus.js');
  const bus = createActivityEventBus();
  const base = runFixtures();
  const largePayload = 'z'.repeat(64 * 1024);
  const sampleEvent = {
    seq: 1,
    eventId: 'tool:tc-1',
    parentEventId: null,
    pieceId: 'piece-1',
    sessionRowId: 'sess-1',
    runtimeSource: 'factory_managed' as const,
    sdkType: 'tool.execution_complete',
    category: 'tool' as const,
    level: 'info' as const,
    status: 'succeeded' as const,
    title: 'Started',
    occurredAt: '2026-12-13T10:00:00.000Z',
    payload: { summary: 'Started' },
  };

  interface TrackedHandle {
    handle: RunActivityStreamHandle;
    replayStarted: Promise<void>;
    buffered: ActivityStreamMessage[];
    busListenerSpy: ReturnType<typeof vi.fn>;
    unsubBusSpy: ReturnType<typeof vi.fn>;
    subscribeSpy: ReturnType<typeof vi.fn>;
    disposeSpy: ReturnType<typeof vi.fn>;
  }

  const makeBackpressuredLiveHandle = (runId: string): TrackedHandle => {
    const buffered: ActivityStreamMessage[] = [];
    let released = false;
    let markReplayStarted!: () => void;
    const replayStarted = new Promise<void>((resolve) => { markReplayStarted = resolve; });

    const busListenerSpy = vi.fn((msg: ActivityStreamMessage) => {
      if (released) return;
      buffered.push(msg);
    });
    const realUnsub = bus.subscribe(runId, busListenerSpy);
    const unsubBusSpy = vi.fn(realUnsub);
    const release = (): void => {
      if (released) return;
      released = true;
      buffered.length = 0;
      unsubBusSpy();
    };
    const disposeSpy = vi.fn(release);
    const subscribeSpy = vi.fn(() => release);

    const handle: RunActivityStreamHandle = {
      initial: [sampleEvent],
      *replayMore() {
        markReplayStarted();
        for (let page = 0; page < 200; page += 1) {
          yield [
            {
              ...sampleEvent,
              seq: page + 2,
              eventId: `tool:bp-${page + 2}`,
              payload: { summary: largePayload },
            },
          ];
        }
      },
      live: true,
      finalized: false,
      terminalState: null,
      subscribe: subscribeSpy,
      trackStream: (close) => bus.trackStream(() => {
        release();
        close();
      }),
      dispose: disposeSpy,
    };
    return { handle, replayStarted, buffered, busListenerSpy, unsubBusSpy, subscribeSpy, disposeSpy };
  };

  const trackedByRun = new Map<string, TrackedHandle>();
  const activityStream = vi.fn((_req, runId: string) => {
    const tracked = makeBackpressuredLiveHandle(runId);
    trackedByRun.set(runId, tracked);
    return tracked.handle;
  });

  const app = await server({
    ...fixtures(),
    runs: { ...base, activityStream },
  });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const publishLive = (runId: string, seq: number): void => {
    bus.publish({
      seq,
      runId,
      pieceId: 'piece-1',
      sessionRowId: 'sess-1',
      runtimeSource: 'factory_managed',
      eventId: `live:${seq}`,
      sourceVersion: null,
      parentEventId: null,
      sdkType: 'supervisor.status',
      category: 'lifecycle',
      level: 3,
      status: 'info',
      title: `Live ${seq}`,
      payload: {},
      occurredAt: 2_000 + seq,
    });
  };

  try {
    // 1. Client disconnects mid-replay while server is paused on backpressured writeEvent
    const disconnectRes = await fetch(`${address}/api/runs/run-mid-disconnect/activity/stream`, { headers: { cookie } });
    expect(disconnectRes.status).toBe(200);
    const t1 = trackedByRun.get('run-mid-disconnect')!;
    await t1.replayStarted;
    publishLive('run-mid-disconnect', 1000);
    expect(t1.buffered).toHaveLength(1);
    await disconnectRes.body!.cancel();

    await vi.waitFor(() => {
      expect(t1.disposeSpy).toHaveBeenCalledOnce();
    });
    expect(t1.subscribeSpy).not.toHaveBeenCalled();
    expect(t1.unsubBusSpy).toHaveBeenCalledOnce();
    expect(t1.buffered).toHaveLength(0);
    expect(bus.activeStreamCount()).toBe(0);
    publishLive('run-mid-disconnect', 1001);
    expect(t1.busListenerSpy).toHaveBeenCalledTimes(1);
    expect(t1.buffered).toHaveLength(0);

    // 2. Owner logs out mid-replay while server is paused on backpressured writeEvent
    const logoutStreamRes = await fetch(`${address}/api/runs/run-mid-logout/activity/stream`, { headers: { cookie } });
    expect(logoutStreamRes.status).toBe(200);
    const t2 = trackedByRun.get('run-mid-logout')!;
    await t2.replayStarted;
    publishLive('run-mid-logout', 2000);
    expect(t2.buffered).toHaveLength(1);

    const logoutRes = await app.inject({ method: 'POST', url: '/api/auth/logout', headers });
    expect(logoutRes.statusCode).toBe(204);

    await vi.waitFor(() => {
      expect(t2.disposeSpy).toHaveBeenCalledOnce();
    });
    expect(t2.subscribeSpy).not.toHaveBeenCalled();
    expect(t2.unsubBusSpy).toHaveBeenCalledOnce();
    expect(t2.buffered).toHaveLength(0);
    expect(bus.activeStreamCount()).toBe(0);
    publishLive('run-mid-logout', 2001);
    expect(t2.busListenerSpy).toHaveBeenCalledTimes(1);
    expect(t2.buffered).toHaveLength(0);
    await logoutStreamRes.body!.cancel();
  } finally {
    await app.close();
  }
});

it('emits sse.activity.stream span events and tracks factory.sse.streams.active observable gauge', async () => {
  const spans = new InMemorySpanExporter();
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 60_000 });
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    metricReaders: [reader],
    instrumentations: [],
  });

  const { createActivityEventBus } = await import('../../slices/runs/activity/bus.js');
  const bus = createActivityEventBus();
  const base = runFixtures();
  const activityStream = vi.fn(
    (_req, runId: string): RunActivityStreamHandle => ({
      initial: [{
        seq: 1,
        eventId: 'supervisor:status:1',
        parentEventId: null,
        pieceId: null,
        sessionRowId: 'sess-1',
        runtimeSource: 'factory_managed' as const,
        sdkType: 'supervisor.status',
        category: 'lifecycle' as const,
        level: 'info' as const,
        status: 'info' as const,
        title: 'Started',
        occurredAt: '2026-12-12T10:00:00.000Z',
        payload: { summary: 'Started' },
      }],
      live: true,
      finalized: false,
      terminalState: null,
      subscribe: (listener) => bus.subscribe(runId, listener),
      trackStream: (close) => bus.trackStream(close),
    }),
  );

  const app = await server({
    ...fixtures(),
    runs: { ...base, activityStream },
  });

  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const res = await fetch(`${address}/api/runs/run-sse-1/activity/stream`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const bodyReader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('id: 1')) {
      const chunk = await bodyReader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }

    const activeMetrics = await reader.collect();
    const activeGauge = activeMetrics.resourceMetrics.scopeMetrics
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'factory.sse.streams.active');
    expect(activeGauge?.dataPoints[0]?.value).toBe(1);

    bus.notifyFinalized('run-sse-1', 'completed');
    while (!text.includes('event: done')) {
      const chunk = await bodyReader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    await bodyReader.cancel();

    const closedMetrics = await reader.collect();
    const closedGauge = closedMetrics.resourceMetrics.scopeMetrics
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'factory.sse.streams.active');
    expect(closedGauge?.dataPoints[0]?.value).toBe(0);

    const sseSpan = spans.getFinishedSpans().find((s) => s.name === 'sse.activity.stream');
    expect(sseSpan).toBeDefined();
    expect(sseSpan?.attributes).toMatchObject({
      'run.id': 'run-sse-1',
      'sse.state': 'closed',
      'sse.replayed_count': 1,
    });
    const eventNames = sseSpan?.events.map((e) => e.name) ?? [];
    expect(eventNames).toContain('sse.connected');
    expect(eventNames).toContain('sse.replayed');
    expect(eventNames).toContain('sse.closed');
    const replayedEvent = sseSpan?.events.find((e) => e.name === 'sse.replayed');
    expect(replayedEvent?.attributes?.['sse.replayed_count']).toBe(1);
  } finally {
    bus.closeAllStreams();
    await app.close();
    await telemetry.shutdown();
    trace.disable();
    logs.disable();
    metrics.disable();
    propagation.disable();
    context.disable();
  }
});
