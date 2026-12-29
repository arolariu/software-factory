import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { problemHandler } from '../../core/http/problems.js';
import { registerInformationRoutes } from './routes.js';
import { evaluationFixture } from './evaluation.test-helper.js';

vi.setConfig({ testTimeout: 300_000 });

async function authenticatedRoutes(texts?: Map<string, string>) {
  const { service, owner, connectionId, state, deps } = await evaluationFixture(texts);
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  app.setErrorHandler(problemHandler);
  const origin = 'https://factory.example';
  const guards = createSessionGuards({ origin, resolveRequester: () => owner, verifyCsrf: () => true });
  registerInformationRoutes(app, guards, service);
  const headers = { cookie: 'factory_session=one', origin, 'x-csrf-token': 'fixture' };
  const url = `/api/connections/${connectionId}/repository-information`;
  const discover = (payload: object = {}) => app.inject({ url: `${url}/discover`, method: 'POST', headers, payload });
  return { app, headers, url, state, discover, reader: (await deps.access(owner, connectionId)).reader };
}

it('binds the authenticated command to the observed source and does not publish on reads or rechecks', async () => {
  const { app, headers, url, state } = await authenticatedRoutes();
  try {
    const before = await app.inject({ url, headers });
    expect(before.statusCode).toBe(200);
    expect((await app.inject({ url: `${url}/recheck`, method: 'POST', headers, payload: {} })).statusCode).toBe(200);
    expect(state.writes).toBe(0);
    const discover = await app.inject({ url: `${url}/discover`, method: 'POST', headers, payload: {} });
    expect(discover.statusCode).toBe(200);
    expect(discover.json()).toMatchObject({ generation: state.generation, head: null, source: before.json().source,
      nextOffset: null, groups: [{ position: 0, approved: false }, { position: 1, approved: false }, { position: 2, approved: false }] });
    const command = { requestId: 'first', action: 'index', generation: state.generation, discovery: discover.json().fingerprint,
      selected: [0, 2], expectedHead: null, expectedSource: before.json().source };
    const send = (payload: object) => app.inject({ url: `${url}/operations`, method: 'POST', headers, payload });
    expect((await send({ ...command, directory: 'C:\\folder' })).statusCode).toBe(400);
    expect((await send({ ...command, discovery: undefined })).statusCode).toBe(400);
    const positions = Array.from({ length: 5000 }, (_, i) => 95_000 + i);
    expect(Buffer.byteLength(JSON.stringify({ ...command, selected: positions }))).toBeLessThan(SMALL_JSON_BODY_LIMIT);
    for (const selected of [[], [1, 1], [2, 0], [-1], [3], [0.5], ['C:\\data'], [0, ...positions]]) {
      expect((await send({ ...command, selected })).statusCode).toBeGreaterThanOrEqual(400);
    }
    expect((await send({ ...command, discovery: '0'.repeat(64) })).statusCode).toBe(409);
    expect(state.writes).toBe(0);
    const start = await app.inject({ url: `${url}/operations`, method: 'POST', headers, payload: command });
    expect(start.json()).toMatchObject({ state: 'current', head: state.head, phase: 'idle', counts: { files: 3, symbols: 0 } });
    const cancel = await app.inject({ url: `${url}/operations/first/cancel`, method: 'POST', headers, payload: {} });
    expect(cancel.statusCode).toBeGreaterThanOrEqual(400);
    expect(state.writes).toBe(1);
  } finally { await app.close(); }
});

it('serves cached pages only while the owner still has access and the review is live', async () => {
  const texts = new Map(Array.from({ length: 101 }, (_, i) => [`folder-${i}/a.md`, 'a']));
  const { app, discover, state } = await authenticatedRoutes(texts);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    const first = (await discover()).json();
    expect(first.nextOffset).toBe(100);
    const page = { fingerprint: first.fingerprint, offset: first.nextOffset };
    expect((await discover(page)).json()).toMatchObject({
      fingerprint: first.fingerprint, nextOffset: null, groups: [{ position: 100, directory: 'folder-99' }],
    });
    state.allowed = false;
    expect((await discover(page)).statusCode).toBe(403);
    state.allowed = true;
    clock.mockReturnValue(Date.now() + 300_000);
    expect((await discover(page)).statusCode).toBe(409);
    expect(state.lists).toBe(1);
    expect(state.writes).toBe(0);
  } finally { clock.mockRestore(); await app.close(); }
});

it('distinguishes cache and timeout failures without exposing reader diagnostics', async () => {
  const { app, discover, reader, state } = await authenticatedRoutes();
  const list = vi.spyOn(reader, 'list');
  try {
    for (const [failure, reason] of [
      [new Error('CACHE_FULL'), 'CACHE_UNAVAILABLE'],
      [new DOMException('private-folder/a.md', 'TimeoutError'), 'TIMEOUT'],
      [new Error('private-folder/a.md'), 'FAILED'],
      ['private-folder/a.md', 'FAILED'],
    ] as const) {
      list.mockRejectedValueOnce(failure);
      const response = await discover();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ reason });
    }
    expect((await discover()).json()).toMatchObject({ generation: state.generation, head: null });
    expect(state.writes).toBe(0);
  } finally { list.mockRestore(); await app.close(); }
});

it('serves progress and cancellation over HTTP during in-memory Markdown extraction', async () => {
  const texts = new Map(Array.from({ length: 2000 }, (_, i) => [`guide-${i}.md`, `# Guide ${i}\n${'word '.repeat(100)}`]));
  const { service, owner, connectionId, state, deps } = await evaluationFixture(texts);
  const app = Fastify();
  const origin = 'https://factory.example';
  registerInformationRoutes(app, createSessionGuards({ origin, resolveRequester: () => owner, verifyCsrf: () => true }), service);
  const headers = { cookie: 'factory_session=one', origin, 'x-csrf-token': 'fixture' };
  const { reader } = await deps.access(owner, connectionId);
  const started = Promise.withResolvers<void>();
  const read = reader.read;
  const reads = vi.spyOn(reader, 'read').mockImplementationOnce((...args) => {
    started.resolve();
    return read(...args);
  });
  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    const url = `${base}/api/connections/${connectionId}/repository-information`;
    const post = (path: string, body: object) => fetch(url + path, { method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const page = await service.discover(owner, connectionId, new AbortController().signal);
    const result = post('/operations', { requestId: 'stop', action: 'index', generation: page.generation,
      expectedHead: null, expectedSource: page.source, selected: [0], discovery: page.fingerprint });
    await Promise.race([started.promise, result]);
    const progress = await (await fetch(url, { headers })).json();
    const cancel = await post('/operations/stop/cancel', {});
    expect(progress).toMatchObject({ phase: 'extracting', total: texts.size, operationId: 'stop' });
    expect(progress.done).toBeGreaterThan(0);
    expect(cancel.status).toBe(200);
    expect(await (await result).json()).toMatchObject({ reason: 'CANCELLED' });
    expect(reads.mock.calls.length).toBeLessThan(texts.size);
    expect(state.writes).toBe(0);
  } finally { await app.close(); }
});

it('reports measured discovery failures without disclosing denied paths', async () => {
  const texts = new Map(Array.from({ length: 257 }, (_, i) => [`private-${i}/.gitignore`, '']));
  const { app, discover, state } = await authenticatedRoutes(texts);
  try {
    const response = await discover();
    expect(response.json()).toEqual({ reason: 'LIMIT_EXCEEDED',
      limit: { resource: 'Ignore files', unit: 'items', actual: 257, maximum: 256 } });
    expect(state.writes).toBe(0);
  } finally { await app.close(); }
});

it('keeps paging progress independent across reviews of identical content', async () => {
  const texts = new Map(Array.from({ length: 101 }, (_, i) => [`folder-${i}/a.md`, 'a']));
  const { service, state, owner, connectionId: id } = await evaluationFixture(texts);
  const signal = new AbortController().signal;
  const first = await service.discover(owner, id, signal);
  await service.discover(owner, id, signal, { fingerprint: first.fingerprint, offset: 100 });
  const second = await service.discover(owner, id, signal);
  const command = { requestId: 'review', action: 'index' as const, generation: state.generation, expectedHead: null,
    expectedSource: first.source, discovery: second.fingerprint, selected: [100] };
  await expect(service.start(owner, id, command)).rejects.toThrow('INVALID_REQUEST');
  const result = await service.start(owner, id, { ...command, discovery: first.fingerprint });
  expect(result.counts).toMatchObject({ files: 1, skipped: 100 });
  expect(state.writes).toBe(1);
});

it('paginates an immutable inventory, checks pins and rejects stale or unseen positions before source work', async () => {
  const texts = new Map(Array.from({ length: 101 }, (_, i) => [`folder-${i}/a.md`, 'a']));
  const { service, state, owner, connectionId: id, deps } = await evaluationFixture(texts);
  const signal = new AbortController().signal;
  const { reader } = await deps.access(owner, id);
  const read = vi.spyOn(reader, 'read');
  const first = await service.discover(owner, id, signal);
  expect(first.groups).toHaveLength(100);
  expect(first.nextOffset).toBe(100);
  const page = { fingerprint: first.fingerprint, offset: 100 };
  const command = { requestId: 'invalid', action: 'index' as const, generation: state.generation, expectedHead: null,
    expectedSource: first.source, discovery: first.fingerprint, selected: [100] };
  await expect(service.start(owner, id, command)).rejects.toThrow();
  const last = await service.discover(owner, id, signal, page);
  expect(last).toMatchObject({ fingerprint: page.fingerprint, nextOffset: null, groups: [{ position: 100 }] });
  expect(state.lists).toBe(1);
  await expect(service.discover(owner, id, signal, { ...page, offset: 101 })).rejects.toThrow();
  await expect(service.discover({ id: 'another' }, id, signal, page)).rejects.toThrow();
  await expect(service.discover(owner, 'other', signal, page)).rejects.toThrow();
  await expect(service.discover(owner, id, AbortSignal.abort(), page)).rejects.toThrow();
  state.allowed = false;
  await expect(service.discover(owner, id, signal, page)).rejects.toThrow('ACCESS_DENIED');
  state.allowed = true;
  state.head = 'f'.repeat(40);
  await expect(service.discover(owner, id, signal, page)).rejects.toThrow();
  state.head = null;
  state.generation++;
  await expect(service.start(owner, id, { ...command, generation: state.generation })).rejects.toThrow();
  state.generation--;
  state.source = 'c'.repeat(40);
  await expect(service.discover(owner, id, signal, page)).rejects.toThrow();
  await expect(service.start(owner, id, { ...command, expectedSource: { ...first.source, commit: state.source } })).rejects.toThrow();
  state.source = first.source.commit;
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
  try {
    await expect(service.discover(owner, id, signal, page)).rejects.toThrow();
    await expect(service.start(owner, id, command)).rejects.toThrow();
    await service.discover(owner, id, signal);
    await expect(service.start(owner, id, { ...command, selected: [0] })).rejects.toThrow('ACTION_UNAVAILABLE');
    await expect(service.discover(owner, id, signal, page)).rejects.toThrow('ACTION_UNAVAILABLE');
  } finally { now.mockRestore(); }
  expect(read).not.toHaveBeenCalled();
  expect(state.writes).toBe(0);
});

it('guards the information branch against anonymous reads and cross-origin commands', async () => {
  const app = Fastify();
  app.setErrorHandler(problemHandler);
  const guards = createSessionGuards({
    origin: 'https://factory.example', resolveRequester: () => ({ id: 'owner' }), verifyCsrf: () => false,
  });
  registerInformationRoutes(app, guards, undefined);
  const url = '/api/connections/one/repository-information';
  try {
    expect((await app.inject({ url })).statusCode).toBe(401);
    const headers = { cookie: 'factory_session=one', origin: 'https://other.example' };
    expect((await app.inject({ url, headers: { cookie: headers.cookie } })).statusCode).toBe(503);
    expect((await app.inject({ url: `${url}/recheck`, method: 'POST', headers, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ url: `${url}/discover`, method: 'POST', headers, payload: {} })).statusCode).toBe(403);
  } finally {
    await app.close();
  }
});
