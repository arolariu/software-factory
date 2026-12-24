import { resolve } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PullRequestsResponseDto } from '../../../shared/slices/pull-requests/schemas.js';
import { scanArchitectureViolations } from '../../core/architecture-rules.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { sendProblem } from '../../core/http/problems.js';
import { createPullRequestsModule } from './module.js';
import { registerPullRequestRoutes, type PullRequestRoutesPort } from './routes.js';

const origin = 'https://factory.example';
const cookie = 'factory_session=session-one';
const authHeaders = { cookie };
const requester = { id: 'user-one' };

const sampleSnapshot: PullRequestsResponseDto = {
  freshness: 'current',
  fetchedAt: '2026-12-16T00:00:00.000Z',
  nextCursor: null,
  items: [
    {
      key: '18',
      title: 'Extract pull-requests slice',
      url: 'https://github.com/contoso/api/pull/18',
      sourceBranch: 'slice/prs',
      targetBranch: 'main',
      state: 'active',
      draft: true,
      author: { id: '42', displayName: 'alice' },
      origin: 'factory',
      session: null,
    },
  ],
};

describe('pull-requests slice HTTP routes, module composition, and architecture invariants', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function buildRoutesApp(pullRequests?: PullRequestRoutesPort): Promise<FastifyInstance> {
    app = Fastify({
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
      frameworkErrors: sendProblem,
    });
    const guards = createSessionGuards({
      origin,
      resolveRequester: (sid) => (sid === 'session-one' ? requester : null),
      verifyCsrf: () => false,
    });
    registerPullRequestRoutes(app, { pullRequests, guards });
    await app.ready();
    return app;
  }

  it('registers GET /api/connections/:id/pull-requests with auth, strict query validation, and no-store headers', async () => {
    const readPullRequests = vi.fn<PullRequestRoutesPort['pullRequests']>(() => sampleSnapshot);
    const module = createPullRequestsModule({ readPullRequests });
    const server = await buildRoutesApp(module.routesPort);

    expect(
      (await server.inject({ url: '/api/connections/conn-1/pull-requests?state=active' }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await server.inject({
          method: 'HEAD',
          url: '/api/connections/conn-1/pull-requests?state=active',
          headers: authHeaders,
        })
      ).statusCode,
    ).toBe(404);

    const active = await server.inject({
      url: '/api/connections/conn%3A1/pull-requests?state=active&limit=25&cursor=cur.sig',
      headers: authHeaders,
    });
    expect(active.statusCode).toBe(200);
    expect(active.headers['cache-control']).toBe('no-store');
    expect(active.json()).toEqual(sampleSnapshot);
    expect(readPullRequests).toHaveBeenCalledExactlyOnceWith(requester, 'conn:1', {
      state: 'active',
      limit: '25',
      cursor: 'cur.sig',
    });

    for (const badQuery of [
      '',
      'state=open',
      'state=active&limit=101',
      'state=active&cursor=',
      'state=active&extra=1',
    ]) {
      const bad = await server.inject({
        url: `/api/connections/conn-1/pull-requests${badQuery ? `?${badQuery}` : ''}`,
        headers: authHeaders,
      });
      expect(bad.statusCode, badQuery).toBe(400);
      expect(bad.json()).toMatchObject({ code: 'INVALID_REQUEST' });
    }

    // Rejects invalid output schema (e.g., leaked checks property) with 500
    readPullRequests.mockReturnValueOnce({
      ...sampleSnapshot,
      items: [{ ...sampleSnapshot.items![0]!, checks: 'leaked' } as never],
    });
    const invalidOut = await server.inject({
      url: '/api/connections/conn-1/pull-requests?state=closed',
      headers: authHeaders,
    });
    expect(invalidOut.statusCode).toBe(500);

    await server.close();
    const unconfigured = await buildRoutesApp(undefined);
    const unavailable = await unconfigured.inject({
      url: '/api/connections/conn-1/pull-requests?state=active',
      headers: authHeaders,
    });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  });

  it('passes zero-violation architecture scan across pull-requests shared, server, and web slices', () => {
    const repoRoot = resolve(import.meta.dirname, '../../../..');
    expect(
      scanArchitectureViolations({
        rootDir: repoRoot,
        scopedDirs: [
          'src/shared/slices/pull-requests',
          'src/server/slices/pull-requests',
          'src/web/slices/pull-requests',
        ],
      }),
    ).toEqual([]);
  });
});
