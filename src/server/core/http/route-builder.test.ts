import { once } from 'node:events';
import { connect } from 'node:net';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import Fastify from 'fastify';
import Type from 'typebox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ByIdParams, EmptySchema, nullable, strictObject } from '../../../shared/core/schemas.js';
import { createSessionGuards } from './guards.js';
import { ApiFailure } from './problems.js';
import { createRouteRegistrar } from './route-builder.js';

const ItemSchema = strictObject({
  id: Type.String({ minLength: 1 }),
  count: Type.Integer({ minimum: 0 }),
});

const FilterQuery = strictObject({
  tag: Type.Optional(Type.String({ minLength: 1 })),
});

const SyncBody = strictObject({
  trigger: Type.Optional(Type.Enum(['manual', 'automatic'])),
});

const CreateBody = strictObject({
  title: Type.String({ minLength: 1 }),
});

const AcceptedReceiptSchema = strictObject({
  operationId: Type.String({ minLength: 1 }),
});

function buildTestApp() {
  return Fastify({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  });
}

describe('createRouteRegistrar', () => {
  it('sets Cache-Control: no-store on GET routes and does not expose duplicate HEAD handlers', async () => {
    const app = buildTestApp();
    const registrar = createRouteRegistrar(app);
    registrar.route('GET', '/api/items/:id', { access: 'public', params: ByIdParams, querystring: FilterQuery }, async (req, reply) =>
      registrar.sendJson(reply, 200, ItemSchema, { id: req.params.id, count: req.query.tag ? 1 : 0 }),
    );
    await app.ready();
    try {
      const getRes = await app.inject({ method: 'GET', url: '/api/items/item-1?tag=alpha' });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.headers['cache-control']).toBe('no-store');
      expect(getRes.json()).toEqual({ id: 'item-1', count: 1 });

      const headRes = await app.inject({ method: 'HEAD', url: '/api/items/item-1' });
      expect(headRes.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('rejects unexpected query parameters via default EmptySchema and maps validation/domain errors through sendProblem', async () => {
    const app = buildTestApp();
    const registrar = createRouteRegistrar(app);
    registrar.route('GET', '/api/strict', { access: 'public' }, async (_req, reply) =>
      registrar.sendJson(reply, 200, ItemSchema, { id: 'ok', count: 0 }),
    );
    registrar.route('DELETE', '/api/items/:id', { access: 'public', params: ByIdParams }, async () => {
      throw new ApiFailure('NOT_FOUND');
    });
    await app.ready();
    try {
      const extraQuery = await app.inject({ method: 'GET', url: '/api/strict?unexpected=1' });
      expect(extraQuery.statusCode).toBe(400);
      expect(extraQuery.headers['cache-control']).toBe('no-store');
      expect(extraQuery.headers['content-type']).toContain('application/problem+json');
      expect(extraQuery.json()).toMatchObject({ status: 400, code: 'INVALID_REQUEST' });

      const badParam = await app.inject({ method: 'DELETE', url: '/api/items/not%20valid!' });
      expect(badParam.statusCode).toBe(400);
      expect(badParam.json()).toMatchObject({ status: 400, code: 'INVALID_REQUEST' });

      const domainErr = await app.inject({ method: 'DELETE', url: '/api/items/item-404' });
      expect(domainErr.statusCode).toBe(404);
      expect(domainErr.headers['cache-control']).toBe('no-store');
      expect(domainErr.json()).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    } finally {
      await app.close();
    }
  });

  it('defaults omitted bodies to {} for EmptySchema and optionalBody routes while enforcing non-optional bodies and bodyLimit', async () => {
    const app = buildTestApp();
    const registrar = createRouteRegistrar(app);
    registrar.route('POST', '/api/ping', { access: 'public', body: EmptySchema }, async (_req, reply) =>
      reply.code(204).send(),
    );
    registrar.route('POST', '/api/sync', { access: 'public', body: SyncBody, optionalBody: true }, async (req, reply) =>
      registrar.sendJson(reply, 200, strictObject({ trigger: Type.String() }), {
        trigger: req.body.trigger ?? 'default',
      }),
    );
    registrar.route('POST', '/api/create', { access: 'public', body: CreateBody, bodyLimit: 64 }, async (req, reply) =>
      registrar.sendAccepted(reply, '/api/operations/op-1', AcceptedReceiptSchema, {
        operationId: req.body.title,
      }),
    );
    await app.ready();
    try {
      const emptyOmitted = await app.inject({ method: 'POST', url: '/api/ping' });
      expect(emptyOmitted.statusCode).toBe(204);
      expect(emptyOmitted.headers['cache-control']).toBe('no-store');

      const emptyExplicit = await app.inject({ method: 'POST', url: '/api/ping', payload: {} });
      expect(emptyExplicit.statusCode).toBe(204);

      const syncOmitted = await app.inject({ method: 'POST', url: '/api/sync' });
      expect(syncOmitted.statusCode).toBe(200);
      expect(syncOmitted.json()).toEqual({ trigger: 'default' });

      const syncProvided = await app.inject({ method: 'POST', url: '/api/sync', payload: { trigger: 'automatic' } });
      expect(syncProvided.statusCode).toBe(200);
      expect(syncProvided.json()).toEqual({ trigger: 'automatic' });

      const missingRequired = await app.inject({ method: 'POST', url: '/api/create' });
      expect(missingRequired.statusCode).toBe(400);
      expect(missingRequired.json().code).toBe('INVALID_REQUEST');

      const oversized = await app.inject({
        method: 'POST',
        url: '/api/create',
        payload: { title: 'x'.repeat(200) },
      });
      expect(oversized.statusCode).toBe(400);
      expect(oversized.json().code).toBe('INVALID_REQUEST');

      const accepted = await app.inject({
        method: 'POST',
        url: '/api/create',
        payload: { title: 'op-1' },
      });
      expect(accepted.statusCode).toBe(202);
      expect(accepted.headers['cache-control']).toBe('no-store');
      expect(accepted.headers.location).toBe('/api/operations/op-1');
      expect(accepted.json()).toEqual({ operationId: 'op-1' });
    } finally {
      await app.close();
    }
  });

  it('rejects schema-mismatched server output in sendJson and sendAccepted with 500 INTERNAL_ERROR, and serializes nullable null cleanly', async () => {
    const app = buildTestApp();
    const registrar = createRouteRegistrar(app);
    const NullableItem = nullable(ItemSchema);

    registrar.route('GET', '/api/broken-json', { access: 'public' }, async (_req, reply) =>
      registrar.sendJson(reply, 200, ItemSchema, { id: '', count: -5 } as unknown as { id: string; count: number }),
    );
    registrar.route('POST', '/api/broken-accepted', { access: 'public', body: EmptySchema }, async (_req, reply) =>
      registrar.sendAccepted(reply, '/api/operations/op-bad', AcceptedReceiptSchema, { operationId: '' }),
    );
    registrar.route('GET', '/api/nullable', { access: 'public' }, async (_req, reply) =>
      registrar.sendJson(reply, 200, NullableItem, null),
    );
    await app.ready();
    try {
      const brokenJson = await app.inject({ method: 'GET', url: '/api/broken-json' });
      expect(brokenJson.statusCode).toBe(500);
      expect(brokenJson.headers['cache-control']).toBe('no-store');
      expect(brokenJson.json()).toMatchObject({ status: 500, code: 'INTERNAL_ERROR' });

      const brokenAccepted = await app.inject({ method: 'POST', url: '/api/broken-accepted' });
      expect(brokenAccepted.statusCode).toBe(500);
      expect(brokenAccepted.headers.location).toBeUndefined();
      expect(brokenAccepted.json()).toMatchObject({ status: 500, code: 'INTERNAL_ERROR' });

      const nullRes = await app.inject({ method: 'GET', url: '/api/nullable' });
      expect(nullRes.statusCode).toBe(200);
      expect(nullRes.headers['cache-control']).toBe('no-store');
      expect(nullRes.headers['content-type']).toContain('application/json');
      expect(nullRes.body).toBe('null');
      expect(nullRes.json()).toBeNull();
    } finally {
      await app.close();
    }
  });
});

describe('access', () => {
  const origin = 'https://factory.example';
  const visitor = { origin, cookie: 'factory_session=visitor' };
  const owner = { origin, cookie: 'factory_session=owner' };
  const token = { 'x-csrf-token': 'token' };
  const guards = createSessionGuards({
    origin,
    resolveRequester: (sid) => (sid === 'owner' ? { id: 'alice' } : null),
    verifyCsrf: (_sid, sent) => sent === 'token',
  });
  const handler = vi.fn(() => ({ ok: true }));
  let app: ReturnType<typeof buildTestApp>;

  beforeEach(() => {
    handler.mockClear();
    app = buildTestApp();
  });
  afterEach(() => app.close());

  it('refuses a stranger before reading the body', async () => {
    createRouteRegistrar(app, guards).route('POST', '/notes', { access: 'owner', body: CreateBody }, handler);
    const reply = await app.inject({
      method: 'POST', url: '/notes', headers: { origin, 'content-type': 'application/json' }, payload: 'not json '.repeat(400_000),
    });
    expect(reply.statusCode).toBe(401);
    expect(reply.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(reply.headers).toMatchObject({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses a change whose session ends before its body has arrived', async () => {
    let signedIn = true;
    const resolveRequester = vi.fn(() => (signedIn ? { id: 'alice' } : null));
    createRouteRegistrar(app, createSessionGuards({ origin, resolveRequester, verifyCsrf: () => true }))
      .route('POST', '/notes', { access: 'owner', body: CreateBody }, handler);
    const body = new PassThrough();
    const pending = app.inject({
      method: 'POST', url: '/notes', headers: { ...owner, ...token, 'content-type': 'application/json' }, payload: body,
    });
    body.write('{"title":');
    await vi.waitFor(() => expect(resolveRequester).toHaveBeenCalled());
    signedIn = false;
    body.end('"One"}');
    expect((await pending).statusCode).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it('ends a refused upload at the limit of the route', async () => {
    createRouteRegistrar(app, guards).route('POST', '/notes', { access: 'owner', body: CreateBody, bodyLimit: 1_000_000 }, handler);
    const socket = connect(Number(new URL(await app.listen({ port: 0, host: '127.0.0.1' })).port), '127.0.0.1');
    const reply = once(socket, 'data');
    socket.write('POST /notes HTTP/1.1\r\nHost: factory.example\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n');
    const chunk = `10000\r\n${' '.repeat(65_536)}\r\n`;
    await expect(pipeline(function* () { for (;;) yield chunk; }, socket)).rejects.toThrow();
    expect(String(await reply)).toContain('HTTP/1.1 401');
  });

  it('asks the owner for a token before a change, and tells the handler who called', async () => {
    const { route } = createRouteRegistrar(app, guards);
    route('GET', '/notes', { access: 'owner' }, handler);
    route('POST', '/notes', { access: 'owner', body: CreateBody }, handler);
    const send = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/notes', headers, payload: { title: 'One' } });

    expect((await send(owner)).json()).toMatchObject({ status: 403, code: 'CSRF_INVALID' });
    expect((await send({ ...visitor, ...token })).json()).toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    expect(handler).not.toHaveBeenCalled();

    expect((await send({ ...owner, ...token })).statusCode).toBe(200);
    expect((await app.inject({ url: '/notes', headers: owner })).statusCode).toBe(200);
    const caller = { requester: { id: 'alice' }, sessionId: 'owner' };
    expect(handler.mock.calls).toEqual([[expect.anything(), expect.anything(), caller], [expect.anything(), expect.anything(), caller]]);
  });

  it('lets a browser with a session use a session route, but asks for a token before a change', async () => {
    const { route } = createRouteRegistrar(app, guards);
    route('GET', '/flow', { access: 'session' }, handler);
    route('DELETE', '/flow', { access: 'session' }, handler);

    expect((await app.inject({ url: '/flow' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'DELETE', url: '/flow', headers: visitor })).statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();

    expect((await app.inject({ url: '/flow', headers: visitor })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: '/flow', headers: { ...visitor, ...token } })).statusCode).toBe(200);
    expect(handler).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { sessionId: 'visitor' });
  });

  it('needs guards for every level but public', async () => {
    const { route } = createRouteRegistrar(app);
    expect(() => route('GET', '/notes', { access: 'owner' }, handler)).toThrow('GET /notes needs session guards.');

    route('GET', '/build', { access: 'public' }, handler);
    expect((await app.inject({ url: '/build' })).statusCode).toBe(200);
    expect(handler).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined);
  });
});
