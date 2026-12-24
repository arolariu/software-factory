import { resolve } from 'node:path';
import type SQLite from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ConnectionsDto,
  OperationDto,
} from '../../../shared/slices/repositories/schemas.js';
import { scanArchitectureViolations } from '../../core/architecture-rules.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { ApiFailure, sendProblem } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createRepositoriesModule } from './module.js';
import {
  registerRepositoryRoutes,
  type RepositoryRoutesOptions,
  type RepositoryRoutesPort,
} from './routes.js';
import type { RepositoryAccess } from './types.js';

const origin = 'https://factory.example';
const cookie = 'factory_session=session-one';
const authHeaders = { cookie };
const writeHeaders = { cookie, origin, 'x-csrf-token': 'csrf-one' };
const requester = { id: 'user-one' };

const sampleConnection: ConnectionsDto['items'][number] = {
  id: 'conn:1',
  repoId: 'repo-1',
  name: 'contoso/api',
  provider: 'github',
  host: 'github.com',
  repositoryUrl: 'https://github.com/contoso/api',
  accountLabel: 'alice',
  state: 'connected',
  access: 'checked',
  artifactBranch: null,
};

describe('repositories slice HTTP routes, module composition, and architecture invariants', () => {
  let app: FastifyInstance | undefined;
  const databases: SQLite.Database[] = [];

  afterEach(async () => {
    await app?.close();
    app = undefined;
    for (const db of databases.splice(0)) db.close();
  });

  async function buildRoutesApp(
    repositories?: RepositoryRoutesPort,
    readRunOperation?: RepositoryRoutesOptions['readRunOperation'],
  ): Promise<FastifyInstance> {
    app = Fastify({
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
      frameworkErrors: sendProblem,
    });
    const guards = createSessionGuards({
      origin,
      resolveRequester: (sid) => (sid === 'session-one' ? requester : null),
      verifyCsrf: (sid, token) => sid === 'session-one' && token === 'csrf-one',
    });
    registerRepositoryRoutes(app, { repositories, readRunOperation, guards });
    await app.ready();
    return app;
  }

  function makePort(overrides: Partial<RepositoryRoutesPort> = {}): RepositoryRoutesPort {
    return {
      connections: vi.fn(() => ({ items: [sampleConnection] })),
      checkAccess: vi.fn(() => ({ items: [sampleConnection] })),
      sync: vi.fn(() => ({ operationId: 'op:sync-1' })),
      read: vi.fn(
        (principal, id): OperationDto => ({
          id,
          kind: 'sync_connection',
          state: principal.id === requester.id ? 'completed' : 'failed',
          problemCode: null,
        }),
      ),
      ...overrides,
    };
  }

  it('serves GET /api/connections with auth, no-store headers, HEAD suppression, and 503 when unconfigured', async () => {
    const port = makePort();
    const server = await buildRoutesApp(port);

    expect((await server.inject({ method: 'GET', url: '/api/connections' })).statusCode).toBe(401);
    expect(
      (await server.inject({ method: 'HEAD', url: '/api/connections', headers: authHeaders }))
        .statusCode,
    ).toBe(404);

    const ok = await server.inject({ method: 'GET', url: '/api/connections', headers: authHeaders });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.json()).toEqual({ items: [sampleConnection] });
    expect(port.connections).toHaveBeenCalledExactlyOnceWith(requester);

    await server.close();
    const unconfigured = await buildRoutesApp(undefined);
    const unavailable = await unconfigured.inject({
      method: 'GET',
      url: '/api/connections',
      headers: authHeaders,
    });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  });

  it('distinguishes manual vs automatic POST /api/connections/:id/sync, returns 202 + Location, and enforces CSRF', async () => {
    const sync = vi.fn<RepositoryRoutesPort['sync']>(() => ({ operationId: 'sync:42' }));
    const server = await buildRoutesApp(makePort({ sync }));

    expect(
      (await server.inject({ method: 'POST', url: '/api/connections/conn%3A1/sync' })).statusCode,
    ).toBe(401);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/connections/conn%3A1/sync',
          headers: authHeaders,
        })
      ).statusCode,
    ).toBe(403);

    // Omitted body defaults to manual sync
    const emptyBody = await server.inject({
      method: 'POST',
      url: '/api/connections/conn%3A1/sync',
      headers: writeHeaders,
    });
    expect(emptyBody.statusCode).toBe(202);
    expect(emptyBody.headers.location).toBe('/api/operations/sync%3A42');
    expect(emptyBody.headers['cache-control']).toBe('no-store');
    expect(emptyBody.json()).toEqual({ operationId: 'sync:42' });
    expect(sync).toHaveBeenLastCalledWith(requester, 'conn:1');

    // Explicit manual trigger
    const manual = await server.inject({
      method: 'POST',
      url: '/api/connections/conn%3A1/sync',
      headers: writeHeaders,
      payload: { trigger: 'manual' },
    });
    expect(manual.statusCode).toBe(202);
    expect(sync).toHaveBeenLastCalledWith(requester, 'conn:1');

    // Automatic trigger disables artifact-branch provisioning
    const automatic = await server.inject({
      method: 'POST',
      url: '/api/connections/conn%3A1/sync',
      headers: writeHeaders,
      payload: { trigger: 'automatic' },
    });
    expect(automatic.statusCode).toBe(202);
    expect(sync).toHaveBeenLastCalledWith(requester, 'conn:1', {
      provisionArtifactBranch: false,
    });

    // Invalid trigger rejected with 400
    const bogus = await server.inject({
      method: 'POST',
      url: '/api/connections/conn%3A1/sync',
      headers: writeHeaders,
      payload: { trigger: 'bogus' },
    });
    expect(bogus.statusCode).toBe(400);

    // Invalid receipt rejected with 500 and no Location header
    sync.mockReturnValueOnce({ operationId: '../escape' });
    const badReceipt = await server.inject({
      method: 'POST',
      url: '/api/connections/conn%3A1/sync',
      headers: writeHeaders,
      payload: {},
    });
    expect(badReceipt.statusCode).toBe(500);
    expect(badReceipt.headers.location).toBeUndefined();
  });

  it('authorizes gated connection removal on POST /api/connections/:id/remove and returns 202 + Location', async () => {
    const authorizeRemove = vi.fn(async () => undefined);
    const remove = vi.fn(async () => ({ operationId: 'remove:1' }));
    const server = await buildRoutesApp(makePort({ authorizeRemove, remove }));

    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/connections/conn-1/remove',
          headers: writeHeaders,
          payload: { confirmed: false },
        })
      ).statusCode,
    ).toBe(400);
    expect(authorizeRemove).not.toHaveBeenCalled();

    const accepted = await server.inject({
      method: 'POST',
      url: '/api/connections/conn-1/remove',
      headers: writeHeaders,
      payload: { confirmed: true },
    });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.headers.location).toBe('/api/operations/remove%3A1');
    expect(authorizeRemove).toHaveBeenCalledExactlyOnceWith(requester, 'conn-1');
    expect(remove).toHaveBeenCalledExactlyOnceWith(requester, 'conn-1');

    authorizeRemove.mockRejectedValueOnce(new ApiFailure('CAPABILITY_UNAVAILABLE'));
    const gated = await server.inject({
      method: 'POST',
      url: '/api/connections/conn-1/remove',
      headers: writeHeaders,
      payload: { confirmed: true },
    });
    expect(gated.statusCode).toBe(409);
    expect(gated.headers.location).toBeUndefined();
    expect(remove).toHaveBeenCalledTimes(1);

    await server.close();
    const withoutRemove = await buildRoutesApp(makePort());
    const disabled = await withoutRemove.inject({
      method: 'POST',
      url: '/api/connections/conn-1/remove',
      headers: writeHeaders,
      payload: { confirmed: true },
    });
    expect(disabled.statusCode).toBe(409);
    expect(disabled.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });

  it('verifies CSRF and forwards optional connectionId on POST /api/access-checks', async () => {
    const checkAccess = vi.fn<RepositoryRoutesPort['checkAccess']>(() => ({
      items: [sampleConnection],
    }));
    const server = await buildRoutesApp(makePort({ checkAccess }));

    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/access-checks',
          headers: authHeaders,
          payload: {},
        })
      ).statusCode,
    ).toBe(403);

    const all = await server.inject({
      method: 'POST',
      url: '/api/access-checks',
      headers: writeHeaders,
      payload: {},
    });
    expect(all.statusCode).toBe(200);
    expect(all.json()).toEqual({ items: [sampleConnection] });
    expect(checkAccess).toHaveBeenLastCalledWith(requester, null);

    const single = await server.inject({
      method: 'POST',
      url: '/api/access-checks',
      headers: writeHeaders,
      payload: { connectionId: 'conn:1' },
    });
    expect(single.statusCode).toBe(200);
    expect(checkAccess).toHaveBeenLastCalledWith(requester, 'conn:1');

    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/access-checks',
          headers: writeHeaders,
          payload: { connectionId: 'conn:1', extra: true },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('checks injected readRunOperation first on GET /api/operations/:id before falling back to repositories.read', async () => {
    const read = vi.fn<RepositoryRoutesPort['read']>((_principal, id) => ({
      id,
      kind: 'sync_connection',
      state: 'completed',
      problemCode: null,
    }));
    const readRunOperation = vi.fn<NonNullable<RepositoryRoutesOptions['readRunOperation']>>(
      (_principal, id) =>
        id === 'run-op:1'
          ? { id, kind: 'plan_decision', state: 'completed', problemCode: null }
          : undefined,
    );
    const server = await buildRoutesApp(makePort({ read }), readRunOperation);

    const runOp = await server.inject({
      method: 'GET',
      url: '/api/operations/run-op%3A1',
      headers: authHeaders,
    });
    expect(runOp.statusCode).toBe(200);
    expect(runOp.json()).toEqual({
      id: 'run-op:1',
      kind: 'plan_decision',
      state: 'completed',
      problemCode: null,
    });
    expect(readRunOperation).toHaveBeenCalledWith(requester, 'run-op:1');
    expect(read).not.toHaveBeenCalled();

    const syncOp = await server.inject({
      method: 'GET',
      url: '/api/operations/sync-op%3A2',
      headers: authHeaders,
    });
    expect(syncOp.statusCode).toBe(200);
    expect(syncOp.json()).toEqual({
      id: 'sync-op:2',
      kind: 'sync_connection',
      state: 'completed',
      problemCode: null,
    });
    expect(read).toHaveBeenCalledExactlyOnceWith(requester, 'sync-op:2');
  });

  it('composes createRepositoriesModule against SQLite and invalidates documentation cache on sync', async () => {
    const db = openMigratedTestDb();
    databases.push(db);
    db.exec(`
      INSERT INTO users VALUES ('user-one');
      INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
        VALUES ('ident-1', 'user-one', 'github', 'github.com', '42', 'alice');
      INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url, name)
        VALUES ('repo-1', 'github', 'github.com', 'org', '99', 'https://github.com/contoso/api', 'contoso/api');
      INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
        VALUES ('conn-1', 'repo-1', 'user-one', 'ident-1', 1000);
    `);

    const repoAccess: RepositoryAccess = {
      id: 'conn-1',
      repoId: 'repo-1',
      generation: 1,
      grantId: 'grant-1',
      provider: 'github',
      repositoryId: '99',
      scope: 'org',
      subject: '42',
      target: { host: 'github.com', scope: 'contoso', project: null, name: 'api' },
    };

    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/issues?')) return Response.json([]);
      if (url.includes('/pulls?')) {
        return Response.json([
          {
            number: 7,
            title: 'Ship vertical slices',
            state: 'open',
            draft: false,
            user: { id: 42, login: 'alice' },
            head: { ref: 'feat/slices' },
            base: { ref: 'main' },
          },
        ]);
      }
      return new Response(null, { status: 404 });
    });

    const module = createRepositoriesModule({
      db,
      cursorKey: Buffer.alloc(32, 7),
      fetcher,
      listIdentityConnections: () => ({
        items: [
          {
            id: 'conn-1',
            repoId: 'repo-1',
            name: 'contoso/api',
            provider: 'github',
            host: 'github.com',
            repositoryUrl: 'https://github.com/contoso/api',
            accountLabel: 'alice',
            state: 'connected',
            access: 'checked',
          },
        ],
      }),
      readArtifactBranches: () => new Map(),
      access: {
        resolve: (id, owner) =>
          id === 'conn-1' && owner.id === requester.id ? repoAccess : undefined,
        readGrant: () => 'valid',
        checkedAt: () => null,
        verify: async () => undefined,
        deny: () => false,
        recordVerification: () => undefined,
      },
      readAccessToken: async () => 'ghu_test_token',
    });

    const invalidateSpy = vi.spyOn(module.documentation, 'invalidate');
    const server = await buildRoutesApp(module.routesPort);

    const listed = await server.inject({
      method: 'GET',
      url: '/api/connections',
      headers: authHeaders,
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items[0]).toMatchObject({ id: 'conn-1', artifactBranch: null });

    const synced = await server.inject({
      method: 'POST',
      url: '/api/connections/conn-1/sync',
      headers: writeHeaders,
      payload: {},
    });
    expect(synced.statusCode).toBe(202);
    const { operationId } = synced.json() as { operationId: string };
    expect(invalidateSpy).toHaveBeenCalledWith('conn-1');

    expect(await module.service.runNextOperation()).toBe(true);
    const op = await server.inject({
      method: 'GET',
      url: `/api/operations/${encodeURIComponent(operationId)}`,
      headers: authHeaders,
    });
    expect(op.statusCode).toBe(200);
    expect(op.json()).toMatchObject({ id: operationId, kind: 'sync_connection', state: 'completed' });

    const pulls = module.service.pullRequests(requester, 'conn-1', { state: 'active' });
    expect(pulls.items).toHaveLength(1);
    expect(pulls.items?.[0]).toMatchObject({ key: '7', origin: 'mine' });
  });

  it('passes zero-violation architecture scan across repositories shared and server slices', () => {
    const repoRoot = resolve(import.meta.dirname, '../../../..');
    expect(
      scanArchitectureViolations({
        rootDir: repoRoot,
        scopedDirs: ['src/shared/slices/repositories', 'src/server/slices/repositories'],
      }),
    ).toEqual([]);
  });
});
