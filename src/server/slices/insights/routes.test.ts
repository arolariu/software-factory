import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COST_BUCKETS } from '../../../shared/slices/insights/constants.js';
import type { InsightsRunsDto } from '../../../shared/slices/insights/schemas.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { sendProblem } from '../../core/http/problems.js';
import { openMigratedFileTestDb } from '../../core/persistence/test-db.test-helper.js';
import { openDatabase } from '../../core/persistence/open.js';
import { seedRun } from '../runs/fake-ports.test-helper.js';
import { createRunStore } from '../runs/store/store.js';
import { createInsightsModule } from './module.js';
import { registerInsightsRoutes, type InsightsRoutesPort } from './routes.js';

const origin = 'https://factory.example';
const cookie = 'factory_session=session-one';
const authHeaders = { cookie };
const requester = { id: 'user-one' };

describe('registerInsightsRoutes', () => {
  let directory: string;
  let db: ReturnType<typeof openDatabase>;
  const apps: FastifyInstance[] = [];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'factory-insights-routes-'));
    db = openMigratedFileTestDb(join(directory, 'factory.sqlite'));
  });

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.close();
    }
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  async function buildTestApp(
    insights?: InsightsRoutesPort | (() => InsightsRoutesPort | undefined),
  ): Promise<FastifyInstance> {
    const app = Fastify({
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    });
    apps.push(app);
    app.setErrorHandler(sendProblem);
    const guards = createSessionGuards({
      origin,
      resolveRequester: (sid) => (sid === 'session-one' ? requester : null),
      verifyCsrf: (sid, token) => sid === 'session-one' && token === 'test-token',
    });
    registerInsightsRoutes(app, { insights, guards });
    await app.ready();
    return app;
  }

  it('returns 409 CAPABILITY_UNAVAILABLE when insights port is omitted and 401 when unauthenticated', async () => {
    const app = await buildTestApp(undefined);
    for (const path of ['/api/insights?range=7d', '/api/insights/runs?range=7d']) {
      expect((await app.inject(path)).statusCode).toBe(401);
      const res = await app.inject({ url: path, headers: authHeaders });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    }
  });

  it('validates query strings strictly and serves real paginated insights over an injected source port', async () => {
    const now = 1_700_000_000_000;
    const store = createRunStore(db, () => now);
    const addOwnedRun = (issueNumber: number, requesterId = requester.id, connectionId = 'conn-1') => {
      const run = seedRun(db, store, {
        requesterId,
        identityId: `${requesterId}-ident`,
        requesterGithubId: requesterId === requester.id ? '1' : '2',
        parentIssueNumber: issueNumber,
        connectionId,
      });
      store.addSession({
        runId: run.id,
        pieceId: null,
        role: 'planner',
        workMode: 'factory_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: null,
        sessionId: `sess-${issueNumber}`,
        headSha: null,
        pendingTurnId: null,
      });
      return run;
    };

    const ownedRuns = [addOwnedRun(1), addOwnedRun(2), addOwnedRun(3)];
    const foreignRun = addOwnedRun(4, 'other-user', 'other-conn');

    const insightsModule = createInsightsModule({
      source: {
        insightsMaterials: (query) => store.insightsMaterials(query),
        insightsRevision: () => store.insightsRevision(),
      },
      cursorKey: new Uint8Array(32).fill(9),
      access: (id, principal) => (id === 'conn-1' && principal.id === requester.id ? 'valid' : 'denied'),
      connections: () => ({
        items: [
          {
            id: 'conn-1',
            repoId: 'repo',
            name: 'org/repo',
            provider: 'github',
            host: 'github.com',
            repositoryUrl: 'https://github.com/org/repo',
            accountLabel: 'owner',
            state: 'connected',
            access: 'checked',
          },
        ],
      }),
      now: () => now,
    });

    const app = await buildTestApp(insightsModule.port);

    // Invalid query rejections
    for (const badQuery of [
      'range=invalid',
      'range=1h&repoId=',
      'range=1h&model=',
      'range=1h&stage=bogus',
      'range=1h&bucket=bogus',
      'range=1h&limit=101',
      'range=1h&cursor=',
      'range=1h&extra=1',
      'range=1h&from=2026-12-16T12:00:00Z&to=2026-12-16T10:00:00Z',
    ]) {
      const bad = await app.inject({ url: `/api/insights/runs?${badQuery}`, headers: authHeaders });
      expect(bad.statusCode, badQuery).toBe(400);
      expect(bad.json()).toMatchObject({ code: 'INVALID_REQUEST' });
    }

    const summaryRes = await app.inject({ url: '/api/insights?range=1h', headers: authHeaders });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.headers['cache-control']).toBe('no-store');
    expect(summaryRes.json()).toMatchObject({
      range: '1h',
      totals: { runs: 3 },
      costBuckets: COST_BUCKETS.map((b) => expect.objectContaining({ id: b.id })),
    });

    const seen: string[] = [];
    let cursor: string | null = null;
    let firstCursor: string | null = null;
    do {
      const pageRes = await app.inject({
        url: `/api/insights/runs?range=1h&provider=anthropic&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        headers: authHeaders,
      });
      expect(pageRes.statusCode).toBe(200);
      const page: InsightsRunsDto = pageRes.json();
      expect(page.items).toHaveLength(1);
      seen.push(page.items[0]!.runId);
      cursor = page.nextCursor;
      firstCursor ??= cursor;
    } while (cursor !== null);

    expect(seen.toSorted()).toEqual(ownedRuns.map((r) => r.id).toSorted());
    expect(seen).not.toContain(foreignRun.id);

    // Tampered cursor -> 400 INVALID_REQUEST
    const tampered = await app.inject({
      url: `/api/insights/runs?range=1h&provider=anthropic&limit=1&cursor=${encodeURIComponent(`${firstCursor}x`)}`,
      headers: authHeaders,
    });
    expect(tampered.statusCode).toBe(400);

    // Mutated run_sessions -> 409 SNAPSHOT_CHANGED
    db.prepare('UPDATE run_sessions SET observed_at = ? WHERE run_id = ?').run(now + 1, seen[0]);
    const stale = await app.inject({
      url: `/api/insights/runs?range=1h&provider=anthropic&limit=1&cursor=${encodeURIComponent(firstCursor!)}`,
      headers: authHeaders,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'SNAPSHOT_CHANGED' });
  });
});
