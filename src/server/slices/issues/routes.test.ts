import { logs } from '@opentelemetry/api';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ATTACHMENT_MAX_BYTES } from '../../../shared/slices/artifacts/constants.js';
import type {
  IssueCreatedDto,
  IssueDetailDto,
  IssuesSnapshotDto,
} from '../../../shared/slices/issues/schemas.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { ApiFailure, problemHandler } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createIssueDraftCoordinator } from './drafting/coordinator.js';
import { DraftExecutionError, DraftResponseError } from './drafting/drafter.js';
import { createIssuesModule } from './module.js';
import { logDraftFailure, registerIssueRoutes, type IssueRoutesPort } from './routes.js';
import type { RepositoryDocumentationPort } from './types.js';
import { createIssueUpdates, issueUpdateFingerprint } from './updates-store.js';

const origin = 'https://factory.example';
const cookie = 'factory_session=session-one';
const authHeaders = { cookie };
const writeHeaders = { cookie, origin, 'x-csrf-token': 'csrf-token' };
const requester = { id: 'user-one' };

const sampleIssue = {
  key: '42',
  title: 'Extract issues slice',
  url: 'https://github.com/contoso/api/issues/42',
  state: 'open' as const,
  author: { id: '7', displayName: 'alice' },
  createdAt: '2026-12-16T00:00:00.000Z',
  assignees: [],
  revision: 'rev-1',
  linkedPr: null,
  launch: { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' },
  createdInFactory: true,
};

const sampleSnapshot: IssuesSnapshotDto = {
  freshness: 'current',
  fetchedAt: '2026-12-16T00:00:00.000Z',
  nextCursor: null,
  items: [sampleIssue],
};

const sampleDetail: IssueDetailDto = {
  issue: sampleIssue,
  description: { format: 'markdown', content: '## Summary\nDetails' },
  edit: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
  fields: [],
  related: [],
  comments: { items: [], nextCursor: null },
};

describe('issues slice HTTP routes, drafting cancellation/classification, attachments, and ledger', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  function basePort(overrides: Partial<IssueRoutesPort> = {}): IssueRoutesPort {
    return {
      issues: vi.fn(() => sampleSnapshot),
      issue: vi.fn(() => sampleDetail),
      closeIssue: vi.fn(() => ({ issue: { ...sampleIssue, state: 'closed' as const } })),
      ...overrides,
    };
  }

  async function buildRoutesApp(
    issues?: IssueRoutesPort,
    hook?: (instance: FastifyInstance) => void,
  ): Promise<FastifyInstance> {
    app = Fastify({
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
      frameworkErrors: problemHandler,
    });
    hook?.(app);
    const guards = createSessionGuards({
      origin,
      resolveRequester: (sid) => (sid === 'session-one' ? requester : null),
      verifyCsrf: (sid, token) => sid === 'session-one' && token === 'csrf-token',
    });
    registerIssueRoutes(app, { issues, guards, publicOrigin: issues ? origin : undefined });
    await app.ready();
    return app;
  }

  it('requires owner and CSRF for brainstorms and rejects forged publication fields before dispatch', async () => {
    const server = await buildRoutesApp(basePort());
    const url = '/api/connections/c1/issues/brainstorms';
    expect((await server.inject({ url })).statusCode).toBe(401);
    const options = { method: 'POST' as const, url: `${url}/options`, payload: {} };
    expect((await server.inject({ ...options, headers: authHeaders })).statusCode).toBe(403);
    expect((await server.inject({ ...options, headers: writeHeaders })).json().code).toBe('CAPABILITY_UNAVAILABLE');
    const forged = await server.inject({
      method: 'POST', url: `${url}/board/commands`, headers: writeHeaders,
      payload: { action: 'approve', requestId: 'publish', expectedSequence: 2, version: 1, body: 'replacement' },
    });
    expect(forged.statusCode).toBe(400);
  });

  it('serves issue reads, create-options, create, update, and gated close with strict validation', async () => {
    const created: IssueCreatedDto = {
      issue: sampleIssue,
      description: { format: 'markdown', content: 'Created body' },
    };
    const issueCreateOptions = vi.fn(() => ({ labels: ['bug'], hasMore: false }));
    const createIssue = vi.fn(() => created);
    const updateIssue = vi.fn(() => ({ issue: { ...sampleIssue, title: 'Renamed', revision: 'rev-2' } }));
    const authorizeClose = vi.fn();
    const closeIssue = vi.fn(() => ({ issue: { ...sampleIssue, state: 'closed' as const } }));

    const server = await buildRoutesApp(
      basePort({ issueCreateOptions, createIssue, updateIssue, authorizeClose, closeIssue, reopenIssue: async () => ({ issue: sampleIssue }) }),
    );

    expect((await server.inject({ url: '/api/connections/c1/issues?state=open' })).statusCode).toBe(401);
    expect(
      (await server.inject({ method: 'HEAD', url: '/api/connections/c1/issues?state=open', headers: authHeaders }))
        .statusCode,
    ).toBe(404);

    const listRes = await server.inject({
      url: '/api/connections/c1/issues?state=open',
      headers: authHeaders,
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.headers['cache-control']).toBe('no-store');
    expect(listRes.json()).toEqual(sampleSnapshot);

    const detailRes = await server.inject({
      url: '/api/connections/c1/issues/42?limit=10',
      headers: authHeaders,
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json()).toEqual(sampleDetail);

    const optsRes = await server.inject({
      url: '/api/connections/c1/issue-create-options?page=2',
      headers: authHeaders,
    });
    expect(optsRes.statusCode).toBe(200);
    expect(issueCreateOptions).toHaveBeenCalledWith(requester, 'c1', { page: '2' });

    const createRes = await server.inject({
      method: 'POST',
      url: '/api/connections/c1/issues',
      headers: writeHeaders,
      payload: { title: 'Extract issues slice', body: 'Created body', labels: ['bug'] },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.json()).toEqual(created);

    const patchRes = await server.inject({
      method: 'PATCH',
      url: '/api/connections/c1/issues/42',
      headers: writeHeaders,
      payload: { requestId: 'req-1', expectedRevision: 'rev-1', changes: { title: 'Renamed' } },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(updateIssue).toHaveBeenCalledOnce();

    const closeRes = await server.inject({
      method: 'POST',
      url: '/api/connections/c1/issues/42/close',
      headers: writeHeaders,
      payload: { confirmed: true },
    });
    expect(closeRes.statusCode).toBe(200);
    expect(authorizeClose).toHaveBeenCalledWith(requester, 'c1', '42');
    expect(closeIssue).toHaveBeenCalledWith(requester, 'c1', '42', { confirmed: true });
    const reopened = await server.inject({ method: 'POST', url: '/api/connections/c1/issues/42/reopen',
      headers: writeHeaders, payload: { requestId: 'open', confirmed: true, expectedRevision: 'rev-2' } });
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json().issue.state).toBe('open');

    await server.close();
    const unconfigured = await buildRoutesApp(undefined);
    expect(
      (await unconfigured.inject({ url: '/api/connections/c1/issues?state=open', headers: authHeaders }))
        .statusCode,
    ).toBe(503);

    await unconfigured.close();
    const minimal = await buildRoutesApp(basePort({ closeIssue: undefined }));
    for (const req of [
      { method: 'GET' as const, url: '/api/connections/c1/issue-create-options', headers: authHeaders },
      { method: 'POST' as const, url: '/api/connections/c1/issues', headers: writeHeaders, payload: { title: 'T' } },
      {
        method: 'PATCH' as const,
        url: '/api/connections/c1/issues/42',
        headers: writeHeaders,
        payload: { requestId: 'r1', expectedRevision: 'v1', changes: { title: 'T' } },
      },
      {
        method: 'POST' as const,
        url: '/api/connections/c1/issues/42/close',
        headers: writeHeaders,
        payload: { confirmed: true },
      },
      {
        method: 'POST' as const,
        url: '/api/connections/c1/issues/42/comments',
        headers: writeHeaders,
        payload: { requestId: 'note', expectedRevision: '1', body: 'Local only' },
      },
      { method: 'POST' as const, url: '/api/connections/c1/issues/draft', headers: writeHeaders, payload: { prompt: 'x' } },
      {
        method: 'POST' as const,
        url: '/api/connections/c1/issues/draft-field',
        headers: writeHeaders,
        payload: { field: 'title', title: 'Old' },
      },
    ]) {
      expect((await minimal.inject(req)).statusCode, req.url).toBe(409);
    }
  });

  it('classifies DRAFT_* failures, logs bounded metadata via logDraftFailure, and aborts on client disconnect', async () => {
    let mode: 'normal' | 'abort-draft' | 'abort-field' | 'pre-destroyed' = 'normal';
    let observedReq: import('node:http').IncomingMessage | undefined;
    let draftSignal: AbortSignal | undefined;
    let fieldSignal: AbortSignal | undefined;

    const draftIssue = vi.fn(async (_req, _id, _input, signal?: AbortSignal) => {
      draftSignal = signal;
      if (mode === 'abort-draft') {
        observedReq!.emit('aborted');
        throw signal!.reason;
      }
      return { title: 'Drafted', body: '## Summary\nReady', labels: ['bug'] };
    });
    const draftIssueField = vi.fn(async (_req, _id, _input, signal?: AbortSignal) => {
      fieldSignal = signal;
      if (mode === 'abort-field') {
        observedReq!.emit('aborted');
        throw signal!.reason;
      }
      return { field: 'title' as const, value: 'Refined title' };
    });

    const server = await buildRoutesApp(basePort({ draftIssue, draftIssueField }), (instance) => {
      instance.addHook('preHandler', async (request, reply) => {
        observedReq = request.raw;
        if (mode === 'pre-destroyed') {
          Object.defineProperty(reply.raw, 'destroyed', { value: true, configurable: true });
        }
      });
    });

    const draftUrl = '/api/connections/c1/issues/draft';
    const fieldUrl = '/api/connections/c1/issues/draft-field';

    expect(
      (await server.inject({ method: 'POST', url: draftUrl, headers: writeHeaders, payload: { prompt: 'Idea' } }))
        .json(),
    ).toEqual({ title: 'Drafted', body: '## Summary\nReady', labels: ['bug'] });
    expect(draftSignal?.aborted).toBe(false);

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
      draftIssue.mockRejectedValueOnce(Object.assign(new Error('classified'), { category }));
      const failed = await server.inject({
        method: 'POST',
        url: draftUrl,
        headers: writeHeaders,
        payload: { prompt: 'Idea' },
      });
      expect(failed.json(), category).toMatchObject({ code });
    }

    draftIssue.mockRejectedValueOnce(new ApiFailure('NOT_FOUND'));
    expect(
      (await server.inject({ method: 'POST', url: draftUrl, headers: writeHeaders, payload: { prompt: 'Idea' } }))
        .statusCode,
    ).toBe(404);

    mode = 'abort-draft';
    const abortedDraft = await server.inject({
      method: 'POST',
      url: draftUrl,
      headers: writeHeaders,
      payload: { prompt: 'Idea' },
    });
    expect(abortedDraft.json()).toMatchObject({ code: 'DRAFT_CANCELLED' });
    expect(draftSignal?.aborted).toBe(true);

    mode = 'abort-field';
    const abortedField = await server.inject({
      method: 'POST',
      url: fieldUrl,
      headers: writeHeaders,
      payload: { field: 'title', title: 'Old' },
    });
    expect(abortedField.json()).toMatchObject({ code: 'DRAFT_CANCELLED' });
    expect(fieldSignal?.aborted).toBe(true);

    mode = 'pre-destroyed';
    draftIssue.mockClear();
    const preDestroyed = await server.inject({
      method: 'POST',
      url: draftUrl,
      headers: writeHeaders,
      payload: { prompt: 'Idea' },
    });
    expect(preDestroyed.statusCode).not.toBe(200);
    expect(draftIssue).not.toHaveBeenCalled();

    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] });
    logs.setGlobalLoggerProvider(provider);
    try {
      expect(
        logDraftFailure(
          new DraftResponseError('INVALID_JSON', {
            phase: 'validate',
            attempts: 2,
            response: 'SECRET_RESPONSE_CONTENT',
          }),
        ),
      ).toBe('invalid_response');
      expect(
        logDraftFailure(
          new DraftExecutionError('network', {
            phase: 'invalid-phase',
            attempts: 99,
            source: new Error('Bearer ghp_secret'),
          }),
        ),
      ).toBe('network');
      const dumped = JSON.stringify(exporter.getFinishedLogRecords());
      expect(dumped).not.toContain('SECRET_RESPONSE_CONTENT');
      expect(dumped).not.toContain('ghp_secret');
    } finally {
      logs.disable();
      await provider.shutdown();
    }
  });

  it('enforces attachment upload base64 body limit, pre-parse auth/CSRF guards, and same-origin previews', async () => {
    const receipt = {
      id: 'att-1',
      url: `https://github.com/contoso/api/raw/${'a'.repeat(40)}/attachments/att-1.png`,
      previewUrl: '/api/connections/c1/attachments/att-1/preview',
      mimeType: 'image/png' as const,
      sizeBytes: 5,
      displayName: 'screen.png',
    };
    const uploadAttachment = vi.fn(() => receipt);
    const recheckAttachment = vi.fn(() => receipt);
    const cancelAttachment = vi.fn(() => undefined);
    const abandonAttachmentBatch = vi.fn(() => undefined);
    const previewAttachment = vi.fn((_req, _conn, key: string) => {
      if (key === 'empty') return { bytes: Buffer.alloc(0), mimeType: 'image/png' as const };
      if (key === 'bad-mime') return { bytes: Buffer.from([1, 2]), mimeType: 'text/html' as 'image/png' };
      return { bytes: Buffer.from([1, 2, 3]), mimeType: 'image/png' as const };
    });

    const server = await buildRoutesApp(
      basePort({
        uploadAttachment,
        recheckAttachment,
        cancelAttachment,
        abandonAttachmentBatch,
        previewAttachment,
      }),
    );

    const uploadUrl = '/api/connections/c1/attachments';
    const unauthMalformed = await server.inject({
      method: 'POST',
      url: uploadUrl,
      headers: { 'content-type': 'application/json' },
      payload: '{broken-json',
    });
    expect(unauthMalformed.statusCode).toBe(401);
    expect(unauthMalformed.headers['cache-control']).toBe('no-store');

    const badCsrfOversized = await server.inject({
      method: 'POST',
      url: uploadUrl,
      headers: { cookie, 'content-type': 'application/json' },
      payload: 'x'.repeat(Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4 + 16_384),
    });
    expect(badCsrfOversized.statusCode).toBe(403);

    const validInput = {
      requestId: 'req-1',
      batchId: 'batch-1',
      displayName: 'screen.png',
      mimeType: 'image/png',
      contentBase64: Buffer.alloc(ATTACHMENT_MAX_BYTES).toString('base64'),
    };
    expect(
      (await server.inject({ method: 'POST', url: uploadUrl, headers: writeHeaders, payload: validInput }))
        .statusCode,
    ).toBe(201);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: uploadUrl,
          headers: writeHeaders,
          payload: { ...validInput, contentBase64: `${validInput.contentBase64}AAAA` },
        })
      ).statusCode,
    ).toBe(400);

    expect(
      (await server.inject({ method: 'POST', url: `${uploadUrl}/att-1/recheck`, headers: writeHeaders }))
        .statusCode,
    ).toBe(200);
    expect(
      (await server.inject({ method: 'POST', url: `${uploadUrl}/att-1/cancel`, headers: writeHeaders }))
        .statusCode,
    ).toBe(204);
    expect(
      (await server.inject({ method: 'POST', url: `${uploadUrl}/batches/b-1/abandon`, headers: writeHeaders }))
        .statusCode,
    ).toBe(204);

    const previewUrl = '/api/connections/c1/attachments/att-1/preview';
    const anonPreview = await server.inject({ url: previewUrl });
    expect(anonPreview.statusCode).toBe(401);
    expect(anonPreview.headers['cache-control']).toBe('no-store');

    for (const crossHeaders of [
      { origin: 'https://evil.example' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
    ]) {
      const denied = await server.inject({ url: previewUrl, headers: { cookie, ...crossHeaders } });
      expect(denied.statusCode).toBe(403);
    }

    const okPreview = await server.inject({
      url: previewUrl,
      headers: { cookie, origin, 'sec-fetch-site': 'same-origin' },
    });
    expect(okPreview.statusCode).toBe(200);
    expect(okPreview.headers['content-type']).toBe('image/png');
    expect(okPreview.rawPayload).toEqual(Buffer.from([1, 2, 3]));

    for (const badKey of ['empty', 'bad-mime']) {
      const bad = await server.inject({
        url: `/api/connections/c1/attachments/${badKey}/preview`,
        headers: authHeaders,
      });
      expect(bad.statusCode).toBe(500);
    }
  });

  it('tracks idempotent issue updates and composes createIssuesModule end-to-end', async () => {
    const db = openMigratedTestDb();
    try {
      db.exec(`INSERT INTO users VALUES ('user-one');
        INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('id-1','user-one','github','github.com','7');
        INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url) VALUES ('r1','github','github.com','contoso','999','https://github.com/contoso/api');
        INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','user-one','id-1',0);`);
      const store = createIssueUpdates(db, () => 100);
      const fp = issueUpdateFingerprint({ b: 1, a: [2, 3] });
      expect(fp).toBe(issueUpdateFingerprint({ a: [2, 3], b: 1 }));
      expect(store.existing(requester, 'missing', fp)).toBeUndefined();

      const reserved = store.begin(requester, {
        connectionId: 'c1',
        connectionGeneration: 1,
        workItemKey: '42',
        requestId: 'u-1',
        fingerprint: fp,
      });
      expect(reserved.state).toBe('perform');
      if (reserved.state !== 'perform') throw new Error('Expected perform');

      expect(
        store.begin(requester, {
          connectionId: 'c1',
          connectionGeneration: 1,
          workItemKey: '42',
          requestId: 'u-1',
          fingerprint: fp,
        }),
      ).toEqual({ state: 'pending' });
      expect(store.existing(requester, 'u-1', fp)?.state).toBe('pending');
      expect(() => store.existing(requester, 'u-1', 'other-hash')).toThrow(ApiFailure);
      expect(store.recoverInterrupted()).toBe(1);
      expect(store.existing(requester, 'u-1', fp)?.state).toBe('uncertain');

      store.confirm(reserved.id, 'rev-2', { issue: sampleIssue });
      expect(store.existing(requester, 'u-1', fp)?.result).toEqual({
        state: 'confirmed',
        result: { issue: sampleIssue },
      });

      const failedRun = store.begin(requester, {
        connectionId: 'c1',
        connectionGeneration: 1,
        workItemKey: '42',
        requestId: 'u-2',
        fingerprint: fp,
      });
      if (failedRun.state === 'perform') {
        store.fail(failedRun.id, 'ISSUE_CHANGED');
      }
      expect(store.existing(requester, 'u-2', fp)?.result).toEqual({
        state: 'failed',
        code: 'ISSUE_CHANGED',
      });

      const uncertainRun = store.begin(requester, {
        connectionId: 'c1',
        connectionGeneration: 1,
        workItemKey: '42',
        requestId: 'u-3',
        fingerprint: fp,
      });
      if (uncertainRun.state === 'perform') {
        store.uncertain(uncertainRun.id, 'PROVIDER_ERROR');
      }
      expect(store.existing(requester, 'u-3', fp)?.state).toBe('uncertain');

      const begin = (requestId: string) => store.begin(requester, {
        connectionId: 'c1', connectionGeneration: 1, workItemKey: 'create:', requestId, fingerprint: 'same',
      });
      const first = begin('a');
      expect(begin('x').state).toBe('pending');
      if (first.state !== 'perform') throw new Error('Expected reservation');
      store.fail(first.id, 'ACCESS_UNVERIFIED');
      const second = begin('b');
      if (second.state !== 'perform') throw new Error('Expected fresh reservation');
      store.uncertain(second.id, 'PROVIDER_ERROR');
      expect(begin('a').state).toBe('uncertain');
      store.confirm(second.id, '42', { issue: sampleIssue });
      expect(begin('x').state).toBe('confirmed');
      const fresh = (requestId: string) => store.begin(requester, {
        connectionId: 'c1', connectionGeneration: 1, workItemKey: 'create:', requestId, fingerprint: 'replacement',
      });
      const old = fresh('old');
      if (old.state !== 'perform') throw new Error('Expected reservation');
      expect(fresh('alias').state).toBe('pending');
      store.fail(old.id, 'ACCESS_UNVERIFIED');
      const replacement = fresh('new');
      if (replacement.state !== 'perform') throw new Error('Expected retry');
      store.confirm(replacement.id, '42', { issue: sampleIssue });
      expect(fresh('alias').state).toBe('confirmed');
      expect(fresh('next').state).toBe('perform');
      store.recoverInterrupted();
      const resumed = fresh('next');
      if (resumed.state !== 'perform') throw new Error('Expected preflight retry');
      store.dispatchCreation(resumed.id);
      store.recoverInterrupted();
      expect(fresh('next').state).toBe('uncertain');

      let lost: { title: string; body: string } | undefined;
      let posts = 0;
      let offline = false;
      const connection = {
        id: 'c1',
        subject: '7',
        repoId: 'r1',
        generation: 1,
        grantId: 'g1',
        provider: 'github' as const,
        repositoryId: '999',
        scope: 'contoso',
        target: { host: 'github.com', scope: 'contoso', name: 'api', project: null },
      };
      const module = createIssuesModule({
        db, cursorKey: crypto.getRandomValues(new Uint8Array(32)),
        connections: () => ({ items: [] }),
        fetcher: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const href = String(input);
          if (href.endsWith('/repos/contoso/api')) return offline ? new Response(null, { status: 503 }) : Response.json({ id: 999 });
          if (href.includes('/labels')) return Response.json([{ name: 'frontend' }]);
          if (href.includes('/issues?')) return Response.json([
            { ...lost, number: 78, created_at: sampleIssue.createdAt, user: { id: 7 } },
            { ...lost, number: 79, created_at: sampleIssue.createdAt, user: { id: 8 } },
          ]);
          if (href.endsWith('/repos/contoso/api/issues') && init?.method === 'POST') {
            const parsed = JSON.parse(String(init.body)) as { title: string; body?: string };
            if (parsed.title === 'Lost') {
              posts++;
              lost = { title: parsed.title, body: parsed.body ?? '' };
              throw new Error('lost response');
            }
            return Response.json({
              number: 77,
              title: parsed.title,
              body: parsed.body ?? '',
              created_at: '2026-12-16T00:00:00.000Z',
              updated_at: '2026-12-16T00:00:00.000Z',
              user: { id: 7, login: 'alice' },
              assignees: [{ id: 7, login: 'alice' }],
            });
          }
          return new Response(null, { status: 404 });
        }),
        identity: {
          repositoryContext: () => connection,
          readGrant: () => 'valid',
          readTokens: async () => ({ accessToken: 'tok-1' }),
          copilotAccounts: () => ({
            defaultAccountId: 'cop-1',
            items: [
              { id: 'cop-1', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' },
            ],
          }),
          readCopilotToken: async () => 'cop-tok',
        },
        repositories: {
          issues: () => sampleSnapshot,
          issue: async (_owner, _id, key) => key === '78'
            ? { ...sampleDetail, issue: { ...sampleIssue, key }, description: { format: 'markdown', content: 'Authoritative' } }
            : sampleDetail,
          updateIssue: async () => ({ issue: sampleIssue }),
          sync: () => ({ operationId: 'op-1' }),
        },
        documentation: {
          index: async () => ({ entries: [], cache: 'hit', durationMs: 1 }),
        },
        artifactEffects: {
          get: () => undefined,
          getAttachmentBatch: () => undefined,
          isAttachmentBatchPublishable: () => false,
          beginAttachmentBatchPublish: () => false,
          revertAttachmentBatchPublish: () => undefined,
          completeAttachmentBatchPublish: () => undefined,
        },
        metadataSync: {
          recordCreatedWorkItem: vi.fn(),
        },
        isVisualEvidenceEnabled: () => true,
        decorateIssueRow: (_req, _cid, row) => ({ ...row, run: null }),
        draftWorkItem: async (_tok, ctx) => ({
          title: `Drafted: ${ctx.input.prompt}`,
          body: '## Summary\nReady',
          labels: [...(ctx.availableLabels ?? [])],
        }),
        draftWorkItemField: async () => ({ field: 'title', value: 'Single field' }),
      });

      expect(module.issues(requester, 'c1', { state: 'open' }).items?.[0]?.run).toBeNull();
      expect((await module.issue(requester, 'c1', '42', {})).issue.run).toBeNull();
      expect(
        await module.updateIssue(requester, 'c1', '42', {
          requestId: 'r1',
          expectedRevision: 'rev-1',
          changes: { title: 'Updated' },
        }),
      ).toEqual({ issue: sampleIssue });
      expect(() => module.closeIssue(requester, 'c1', '42', { confirmed: true })).toThrow(
        ApiFailure,
      );
      await expect(module.routesPort.comment!(requester, 'c1', '42', {
        requestId: 'note', expectedRevision: '1', body: 'Local only',
      })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

      const createdOut = await module.createIssue(requester, 'c1', {
        title: 'Add dark mode button',
        body: '## Summary\nAdd button.',
        labels: ['frontend'],
      });
      expect(createdOut.issue.key).toBe('77');
      expect(createdOut.description.content).toContain('## Before and after');
      await expect(module.createIssue(requester, 'c1', { title: 'Long', requestId: 'long', body: 'a'.repeat(65_536) }))
        .rejects.toMatchObject({ code: 'INVALID_REQUEST', fields: [{ field: 'body', code: 'TOO_LONG' }] });
      offline = true;
      const retry = { title: 'Retry', requestId: 'preflight' };
      await expect(module.createIssue(requester, 'c1', retry)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
      offline = false;
      expect((await module.createIssue(requester, 'c1', retry)).issue.key).toBe('77');
      const attempt = { title: 'Lost', requestId: 'intent' };
      const refused = { ...attempt, requestId: 'refused' };
      offline = true;
      await expect(module.createIssue(requester, 'c1', refused)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
      offline = false;
      await expect(module.createIssue(requester, 'c1', attempt)).rejects.toMatchObject({ code: 'ISSUE_UPDATE_UNCERTAIN' });
      expect(lost?.body).toContain('<!-- software-factory:issue:');
      await expect(module.createIssue(requester, 'c1', { ...attempt, title: 'Other' }))
        .rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
      offline = true;
      await expect(module.createIssue(requester, 'c1', { ...attempt, requestId: 'after-reload' })).rejects.toThrow();
      offline = false;
      const recovered = await module.createIssue(requester, 'c1', refused);
      expect(await module.createIssue(requester, 'c1', refused)).toMatchObject({ issue: { key: '78' }, recovered: true });
      expect(recovered).toMatchObject({ issue: { key: '78' }, recovered: true });
      expect(await module.createIssue(requester, 'c1', { ...attempt, requestId: 'after-reload' }))
        .toMatchObject({ issue: { key: '78' }, recovered: true });
      expect((await module.createIssue(requester, 'c1', attempt)).description.content).toBe('Authoritative');
      connection.generation++;
      await expect(module.createIssue(requester, 'c1', attempt)).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
      connection.generation--;
      expect(posts).toBe(1);

      const optionsOut = await module.issueCreateOptions(requester, 'c1');
      expect(optionsOut).toEqual({ labels: ['frontend'], hasMore: false });

      const draftedOut = await module.draftIssue(requester, 'c1', { prompt: 'Idea' });
      expect(draftedOut).toEqual({
        title: 'Drafted: Idea',
        body: '## Summary\nReady',
        labels: ['frontend'],
      });

      const fieldOut = await module.draftIssueField(requester, 'c1', {
        field: 'title',
        title: 'Old',
      });
      expect(fieldOut).toEqual({ field: 'title', value: 'Single field' });
    } finally {
      db.close();
    }
  });

  it('distinguishes unavailable GitHub context from successful empty issue, documentation and label reads', async () => {
    const noDraft = async (): Promise<never> => { throw new Error('No draft expected'); };
    let labelsAvailable = true;
    const issues = vi.fn<() => IssuesSnapshotDto>(() => ({ ...sampleSnapshot, items: [] }));
    const index = vi.fn<RepositoryDocumentationPort['index']>(async () => ({ entries: [], cache: 'hit', durationMs: 1 }));
    const readTokens = vi.fn(async () => ({ accessToken: 'fixture' }));
    const coordinator = createIssueDraftCoordinator({
      identity: {
        repositoryContext: () => ({ id: 'c1', repoId: 'repo', provider: 'github', grantId: 'g',
          repositoryId: '9', generation: 1, scope: 'sample',
          target: { host: 'github.com', scope: 'sample', name: 'app', project: null } }),
        readGrant: () => 'valid', readTokens,
      },
      repositories: { issues, issue: async () => sampleDetail },
      documentation: { index },
      fetcher: async () => labelsAvailable ? Response.json([]) : new Response(null, { status: 403 }),
      issueCreateOptions: noDraft, workItemDrafter: noDraft, workItemFieldDrafter: noDraft,
    });
    const read = () => coordinator.loadDraftContext(requester, 'c1', { prompt: 'Export' });
    expect((await read()).missingContext ?? []).toEqual([]);
    issues.mockReturnValueOnce({ freshness: 'unavailable', items: null, nextCursor: null, fetchedAt: null });
    expect((await read()).missingContext).toEqual(['recent_issues']);
    issues.mockImplementationOnce(() => { throw new Error('Snapshot read failed'); });
    expect((await read()).missingContext).toEqual(['recent_issues']);
    issues.mockReturnValueOnce({ ...sampleSnapshot, freshness: 'stale' });
    expect((await read()).missingContext).toEqual(['recent_issues']);
    index.mockResolvedValueOnce({ entries: [], cache: 'unavailable', durationMs: 1 });
    expect((await read()).missingContext).toEqual(['documentation']);
    index.mockRejectedValueOnce(new Error('Offline'));
    expect((await read()).missingContext).toEqual(['documentation']);
    labelsAvailable = false;
    expect((await read()).missingContext).toEqual(['labels']);
    readTokens.mockRejectedValueOnce(new Error('Offline'));
    expect((await read()).missingContext).toEqual(['documentation', 'labels']);
  });

  it('drafts Classic Git issues and individual labels from the same committed context without a hosted grant', async () => {
    const noHostedAccess = async (): Promise<never> => { throw new Error('Hosted access not expected'); };
    const coordinator = createIssueDraftCoordinator({
      identity: {
        repositoryContext: () => ({ id: 'c1', repoId: 'repo', provider: 'local_git', grantId: null,
          repositoryId: 'project', identityId: 'owner', generation: 1, targetBranch: 'main', scope: 'project',
          target: { host: 'local', scope: 'fixture', name: 'project', project: null }, runModes: ['factory_managed'] }),
        readGrant: () => 'valid', readTokens: noHostedAccess,
      },
      repositories: { issues: () => sampleSnapshot, issue: async () => sampleDetail },
      documentation: { index: noHostedAccess }, fetcher: noHostedAccess,
      localDocumentation: async () => [{ kind: 'docs', path: 'docs/guide.md', title: 'Guide', depth: 1,
        excerpt: 'Document the CLI flags.', fingerprint: 'f'.repeat(64) }],
      issueCreateOptions: async (_owner, _id, query) => ({ labels: query?.page === '2' ? ['cli'] : ['docs'], hasMore: false }),
      workItemDrafter: async (_owner, context) => ({ title: context.repoName, labels: [...context.availableLabels ?? []],
        body: context.repositoryDocuments?.[0]?.excerpt ?? '' }),
      workItemFieldDrafter: async (_owner, context) => ({ field: 'labels', value: [...context.choices?.labels ?? []] }),
    });
    expect(await coordinator.draftIssue(requester, 'c1', { prompt: 'Write the CLI guide' }))
      .toEqual({ title: 'fixture/project', body: 'Document the CLI flags.', labels: ['docs'] });
    expect(await coordinator.draftIssueField(requester, 'c1', { field: 'labels', labelPage: 2, title: 'Command flags' }))
      .toEqual({ field: 'labels', value: ['cli'] });
  });
});
