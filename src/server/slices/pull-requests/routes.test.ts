import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PullRequestsResponseDto } from '../../../shared/slices/pull-requests/schemas.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { problemHandler } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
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

describe('pull-requests slice HTTP routes and module composition', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function buildRoutesApp(pullRequests?: PullRequestRoutesPort): Promise<FastifyInstance> {
    app = Fastify({
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
      frameworkErrors: problemHandler,
    });
    const guards = createSessionGuards({
      origin,
      resolveRequester: (sid) => (sid === 'session-one' ? requester : null),
      verifyCsrf: (sid, token) => sid === 'session-one' && token === 'token',
    });
    registerPullRequestRoutes(app, { pullRequests, guards });
    await app.ready();
    return app;
  }

  function connectedDb() {
    const db = openMigratedTestDb();
    db.exec(`INSERT INTO users VALUES ('user-one');
        INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i','user-one','github','github.com','7');
        INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
          VALUES ('r','github','github.com','org','9','https://github.com/org/api');
        INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c','r','user-one','i',0);`);
    return db;
  }

  it('verifies the create destination and confirms a lost edit only from matching provider content', async () => {
    const db = connectedDb();
    try {
      const head = 'a'.repeat(40), base = 'b'.repeat(40);
      const pr = { number: 8, state: 'open', merged: false, draft: false, title: 'Topic', body: null as string | null,
        head: { ref: 'topic', sha: head, repo: { id: 9 } }, base: { ref: 'main', sha: base, repo: { id: 9 } },
        changed_files: 0, updated_at: '2026-12-25T00:00:00Z' };
      const writes: string[] = [];
      let branch = 'topic', target = 'main', repo = 9;
      let more = true;
      const fetcher: typeof fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === '/repos/org/api') return Response.json({ id: repo, default_branch: target });
        if (path.endsWith('/branches/topic')) return Response.json({ name: branch });
        if (path.endsWith('/files')) return Response.json([]);
        if (init?.method === 'GET') {
          if (path.endsWith('/pulls/8')) return Response.json(pr);
          return Response.json([], more ? { headers: { link: '<https://api.github.com/repos/org/api/pulls?page=2>; rel="next"' } } : {});
        }
        writes.push(init!.method!);
        if (init?.method === 'POST') pr.body = JSON.parse(String(init.body)).body;
        return Response.json(pr);
      };
      const module = createPullRequestsModule({ db, readPullRequests: () => sampleSnapshot,
        resolve: async () => ({ owner: 'org', name: 'api', repositoryId: '9', generation: 2, subject: '7',
          token: 'synthetic', fetcher, controlled: () => false, verify: () => undefined }) });
      const manage = () => module.routesPort.manage!(requester, 'c');
      const pulls = await manage();
      const create = { action: 'create', generation: 2, requestId: 'new', title: 'Topic', body: '',
        draft: false, source: 'topic', target: 'main' } as const;
      await expect(pulls.write(create)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
      more = false;
      branch = 'renamed';
      await expect(pulls.write(create)).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
      branch = 'topic';
      target = 'release';
      await expect(pulls.write(create)).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
      target = 'main';
      expect(writes).toEqual([]);
      await expect(pulls.write(create)).resolves.toEqual({ key: '8' });
      const { revision } = await pulls.detail('8');
      const pins = { generation: 2, requestId: 'change', key: '8', revision, head, base };
      await expect(pulls.write({ ...pins, action: 'ready', confirmed: true })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
      pr.body = null;
      const edit = { ...pins, revision: (await pulls.detail('8')).revision, action: 'edit', title: 'New', body: '' } as const;
      await expect(pulls.write(edit)).rejects.toMatchObject({ code: 'PULL_WRITE_UNCERTAIN' });
      const check = async () => (await manage()).recheck!({ generation: 2, requestId: 'change' });
      await expect(check()).rejects.toMatchObject({ code: 'PULL_WRITE_UNCERTAIN' });
      pr.title = 'New';
      await expect(check()).resolves.toEqual({ key: '8' });
      expect(writes).toEqual(['POST', 'PATCH']);
      repo = 10;
      await expect(manage()).rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
    } finally { db.close(); }
  });

  it('binds GitHub writes to the reviewed same-repo commits and reconciles a lost create', async () => {
    const db = connectedDb();
    try {
      const head = 'a'.repeat(40), base = 'b'.repeat(40);
      const pr = { number: 3, node_id: 'node', state: 'open', merged: false, draft: true, title: 'Change', body: '',
        user: { id: 7 }, changed_files: 1, updated_at: '2026-12-25T00:00:00Z',
        head: { ref: 'topic', sha: head, repo: { id: 9 } }, base: { ref: 'trunk', sha: base, repo: { id: 9 } } };
      const writes: string[] = [];
      let controlled = false;
      let refusal = false;
      let deletesSource = false;
      let move = 0;
      let loseMerge = false;
      let target = 'trunk';
      let parent = base;
      let rateLimited = false;
      let forbidden = false;
      let rename: string | null = null;
      let duringLookup: (() => Promise<void>) | undefined;
      let missingPatch = false;
      let missingMarker = false;
      let changedHead = false;
      const timers = vi.spyOn(AbortSignal, 'timeout');
      let freshTimeout = false;
      const fetcher: typeof fetch = async (url, init) => {
        const path = new URL(String(url)).pathname.replace('/repos/org/api', '');
        if (init?.method !== 'GET') {
          writes.push(path);
          const body = JSON.parse(String(init?.body));
          if (path === '/pulls') {
            freshTimeout = timers.mock.results.at(-1)?.value === init?.signal;
            pr.body = body.body;
            throw new TypeError('lost reply');
          }
          if (path === '/graphql') {
            if (forbidden) return Response.json({ data: { markPullRequestReadyForReview: null }, errors: [{ type: 'FORBIDDEN' }] });
            if (rateLimited) return Response.json({ errors: [{ type: 'RATE_LIMITED' }] });
            pr.draft = false;
            return Response.json({ data: {} });
          }
          if (path === '/pulls/3/merge') {
            if (refusal) return new Response(null, { status: 405 });
            if (loseMerge) throw new TypeError('lost');
            expect(body.sha).toBe(head);
            pr.state = 'closed'; pr.merged = true;
            return Response.json({ merged: true, sha: 'c'.repeat(40), message: 'merged' });
          }
          if (path === '/pulls/3') {
            Object.assign(pr, body);
            if (body.title) pr.head.sha = 'd'.repeat(40);
          }
        }
        if (path === '') {
          await duringLookup?.();
          return Response.json({ id: 9, default_branch: target, delete_branch_on_merge: deletesSource });
        }
        if (path === '/branches') return Response.json([{ name: 'topic' }, { name: 'factory/issue-1-test' }, { name: 'trunk' }]);
        if (path === '/branches/topic') return Response.json({ name: 'topic', commit: { sha: head } });
        if (path === '/pulls') return Response.json(pr.body && !missingMarker ? [pr] : []);
        if (path === `/commits/${'c'.repeat(40)}`) return Response.json({ parents: [{ sha: parent }, { sha: head }] });
        if (path === '/pulls/3/files') {
          if (changedHead) pr.head.sha = 'd'.repeat(40);
          return Response.json([{ filename: 'readme', patch: missingPatch ? undefined : '+change', additions: 1, deletions: 0,
            ...(rename !== null && { status: 'renamed', previous_filename: rename || undefined }) }]);
        }
        if (path === '/pulls/3') {
          if (move && --move === 0) pr.head.sha = 'd'.repeat(40);
          return Response.json({ ...pr, merge_commit_sha: pr.merged ? 'c'.repeat(40) : null });
        }
        return new Response(null, { status: 404 });
      };
      const module = createPullRequestsModule({
        readPullRequests: () => sampleSnapshot, db,
        resolve: async () => ({ owner: 'org', name: 'api', repositoryId: '9', generation: 2, subject: '7',
          token: 'synthetic', fetcher, controlled: () => controlled, verify: () => undefined }),
      });
      const server = await buildRoutesApp(module.routesPort);
      const url = '/api/connections/c/pull-requests';
      const headers = { cookie, origin, 'x-csrf-token': 'token' };
      const read = async (part: string) => (await server.inject({ url: `${url}/${part}`, headers })).json();
      const send = (payload: object) => server.inject({ method: 'POST', url, headers, payload });
      const recheck = (requestId: string) => server.inject({ method: 'POST', url: `${url}/recheck`, headers,
        payload: { requestId, generation: 2 } });
      const input = { action: 'create', generation: 2, requestId: 'a', title: 'Change', body: 'Details',
        draft: true, source: 'topic', target: 'trunk' };
      expect(await read('branches')).toMatchObject({ sources: ['topic'], target: 'trunk' });
      expect((await server.inject({ method: 'POST', url, headers: authHeaders, payload: input })).statusCode).toBe(403);
      expect((await send({ ...input, generation: 1 })).statusCode).toBe(409);
      expect((await send({ ...input, source: 'factory/run' })).statusCode).toBe(409);
      expect((await send({ ...input, body: 'x'.repeat(65536) })).statusCode).toBe(400);
      expect(await read('invalid')).toMatchObject({ code: 'INVALID_REQUEST' });
      let inflight: unknown;
      duringLookup = async () => {
        duringLookup = undefined;
        expect((await send(input)).json()).toMatchObject({ code: 'PULL_WRITE_UNCERTAIN' });
        inflight = (await recheck('a')).json();
      };
      expect((await send(input)).statusCode).toBe(409);
      expect(inflight).toMatchObject({ code: 'PULL_WRITE_UNCERTAIN' });
      timers.mockRestore();
      expect(freshTimeout).toBe(true);
      missingMarker = true;
      expect((await recheck('a')).json()).toMatchObject({ code: 'PULL_WRITE_UNCERTAIN' });
      missingMarker = false;
      pr.head.ref = 'other';
      expect((await recheck('a')).json()).toMatchObject({ code: 'PULL_WRITE_UNCERTAIN' });
      pr.head.ref = 'topic';
      expect((await recheck('a')).json()).toEqual({ key: '3' });
      expect((await send({ ...input, title: 'Different' })).json()).toMatchObject({ code: 'REQUEST_ID_REUSED' });
      expect((await send({ ...input, requestId: 'duplicate' })).json()).toMatchObject({ code: 'ACTION_UNAVAILABLE' });
      expect((await send(input)).json()).toEqual({ key: '3' });
      expect((await send(input)).json()).toEqual({ key: '3' });
      expect(writes).toEqual(['/pulls']);
      expect(await read('3')).toMatchObject({ head, base, body: 'Details', diff: expect.stringContaining('+change') });
      rename = 'former-name';
      expect(await read('3')).toMatchObject({ complete: true, diff: expect.stringContaining('renamed: former-name -> readme') });
      rename = '';
      expect(await read('3')).toMatchObject({ complete: false });
      rename = null;
      changedHead = true;
      expect(await read('3')).toMatchObject({ code: 'PULL_HEAD_CHANGED' });
      changedHead = false;
      pr.head.sha = head;
      missingPatch = true;
      expect(await read('3')).toMatchObject({ complete: false });
      missingPatch = false;
      for (const action of ['edit', 'ready', 'close', 'reopen', 'merge']) {
        const { revision } = await read('3');
        const command = { revision, generation: 2, head, base, key: '3', requestId: action, action,
          ...(action === 'edit' ? { title: 'Edited', body: 'Revised' } : { confirmed: true }) };
        if (action === 'ready') {
          move = 2;
          expect((await send(command)).json()).toMatchObject({ code: 'PULL_HEAD_CHANGED' });
          expect(pr.draft).toBe(true);
          pr.head.sha = head;
          rateLimited = true;
          expect((await send(command)).json()).toMatchObject({ code: 'RATE_LIMITED' });
          expect((await recheck('ready')).json()).toMatchObject({ code: 'PULL_NOT_SENT' });
          rateLimited = false;
          forbidden = true;
          expect((await send(command)).json()).toMatchObject({ code: 'PROVIDER_ERROR' });
          expect((await recheck('ready')).json()).toMatchObject({ code: 'PULL_NOT_SENT' });
          forbidden = false;
        }
        if (action === 'merge') {
          expect((await send({ ...command, confirmed: false })).statusCode).toBe(400);
          expect((await send({ ...command, base: head })).statusCode).toBe(409);
          controlled = true;
          expect((await send(command)).statusCode).toBe(409);
          controlled = false;
          pr.head.repo.id = 10;
          expect((await send(command)).statusCode).toBe(409);
          pr.head.repo.id = 9;
          missingPatch = true;
          expect((await send(command)).json()).toMatchObject({ code: 'PULL_HEAD_CHANGED' });
          missingPatch = false;
          deletesSource = true;
          expect((await send(command)).json()).toMatchObject({ code: 'PULL_SOURCE_RETENTION_REQUIRED' });
          deletesSource = false;
          refusal = true;
          expect((await send(command)).json()).toMatchObject({ code: 'INVALID_REQUEST' });
          refusal = false;
        }
        if (action === 'edit') {
          const results = await Promise.all([send(command), send({ ...command, requestId: 'other', title: 'Competing' })]);
          expect(results.map(r => r.statusCode).sort((a, b) => a - b)).toEqual([200, 409]);
          expect((await recheck('edit')).json()).toEqual({ key: '3' });
          pr.head.sha = head;
          continue;
        }
        expect((await send(command)).json(), action).toEqual({ key: '3' });
      }
      expect(pr).toMatchObject({ title: 'Edited', draft: false, merged: true });
      expect(writes).toEqual(['/pulls', '/pulls/3', '/graphql', '/graphql', '/graphql', '/pulls/3', '/pulls/3', '/pulls/3/merge', '/pulls/3/merge']);
      pr.merged = false;
      pr.state = 'open';
      const lost = { action: 'merge', requestId: 'lost', confirmed: true, generation: 2, key: '3',
        head, base, revision: (await read('3')).revision };
      loseMerge = true;
      expect((await send(lost)).json()).toMatchObject({ code: 'PULL_WRITE_UNCERTAIN' });
      expect((await recheck('lost')).json()).toMatchObject({ code: 'PULL_WRITE_UNCERTAIN' });
      expect((await send({ ...lost, requestId: 'different' })).json()).toMatchObject({ code: 'PULL_WRITE_UNCERTAIN' });
      expect(writes).toHaveLength(10);
      pr.merged = true;
      pr.state = 'closed';
      pr.base.ref = target = 'release';
      expect((await send(lost)).statusCode).toBe(409);
      expect((await recheck('lost')).statusCode).toBe(409);
      pr.base.ref = target = 'trunk';
      parent = 'd'.repeat(40);
      expect((await recheck('lost')).json()).toMatchObject({ code: 'PULL_WRITE_UNCERTAIN' });
      parent = base;
      expect((await recheck('lost')).json()).toEqual({ key: '3' });
      expect((await recheck('lost')).json()).toEqual({ key: '3' });
      expect(writes).toHaveLength(10);
    } finally { db.close(); }
  });

  it('registers GET /api/connections/:id/pull-requests with auth, strict query validation, and no-store headers', async () => {
    const readPullRequests = vi.fn<PullRequestRoutesPort['pullRequests']>(() => sampleSnapshot);
    const module = createPullRequestsModule({ readPullRequests });
    const server = await buildRoutesApp(module.routesPort);
    const branches = await server.inject({ url: '/api/connections/conn-1/pull-requests/branches', headers: authHeaders });
    expect(branches.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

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
});
