import Fastify from 'fastify';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { problemHandler } from '../../core/http/problems.js';
import { registerInformationRoutes } from './routes.js';
import { evaluationFixture } from './evaluation.test-helper.js';
import { githubSource } from './github-source.js';
import { packStore } from './packs.js';
import { informationStore } from './store.js';

vi.setConfig({ testTimeout: 300_000 });

async function authenticatedRoutes(texts?: Map<string, string>) {
  const { service, owner, connectionId, state, deps } = await evaluationFixture(texts);
  deps.bindings = () => [{ id: connectionId, generation: state.generation, host: 'local', repositoryId: '42' }];
  deps.localGeneration = () => state.generation;
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  app.setErrorHandler(problemHandler);
  const origin = 'https://factory.example';
  const guards = createSessionGuards({ origin, resolveRequester: () => owner, verifyCsrf: () => true });
  registerInformationRoutes(app, guards, service);
  const headers = { cookie: 'factory_session=one', origin, 'x-csrf-token': 'fixture' };
  const url = `/api/connections/${connectionId}/repository-information`;
  const discover = (payload: object = {}) => app.inject({ url: `${url}/discover`, method: 'POST', headers, payload });
  return { app, headers, url, owner, connectionId, service, state, deps, discover, reader: (await deps.access(owner, connectionId)).reader };
}

it('rejects stale defaults, binding replacement and invalid combinations', async () => {
  const { app, headers, url, deps, state, connectionId } = await authenticatedRoutes();
  onTestFinished(async () => { await app.close(); });
  const defaults = '/api/repository-information/defaults';
  const config = `${url}/configuration`;
  const put = (payload: object, path = config) => app.inject({ method: 'PUT', url: path, headers, payload });
  const get = (path: string) => app.inject({ url: path, headers });
  const initial = await get(config);
  expect(initial.statusCode).toBe(200);
  const { binding, revision, defaultsRevision, effective, catalog } = initial.json();
  expect(catalog.models.filter((model: { ready: boolean }) => model.ready)).toMatchObject([{ id: 'granite', maxTokens: 512 }]);
  expect(catalog.limits).toMatchObject({ passageBytes: 4096, perChannel: { maximum: 64 }, limit: { maximum: 20 } });
  expect(JSON.stringify(catalog)).not.toContain('https://');
  const command = { version: 1, requestId: 'save', binding, expectedRevision: revision, defaultsRevision };
  expect((await app.inject({ url: config })).statusCode).toBe(401);
  expect((await app.inject({ url: defaults })).statusCode).toBe(401);
  expect((await app.inject({ url: config, method: 'PUT', headers: { cookie: headers.cookie, origin: headers.origin },
    payload: { ...command, override: {} } })).statusCode).toBe(403);
  for (const override of [{ model: 'granite311' }, { model: 'bekko8' }, { model: 'bekko25' }, { model: 'unknown' },
    { maxTokens: 40 }, { formats: ['unknown'] }, { formats: [] }, { formats: ['tsx', 'tsx'] },
    { retrieval: { semantic: false } }, { retrieval: { graphSeeds: 9 } }, { ranking: { threshold: 0.7 } },
    { ranking: { weights: { extra: 1 } } }, { ranking: { limit: 0 } }]) {
    expect((await put({ ...command, override })).statusCode).toBe(400);
  }
  const preview = (payload: object) => app.inject({ url: `${defaults}/preview`, method: 'POST', headers, payload });
  const proposal = { version: 1, expectedRevision: defaultsRevision, settings: { ...effective, formats: ['markdown'] } };
  const impact = (await preview(proposal)).json();
  expect(impact.affected).toEqual([{ connectionId, rebuild: true }]);
  expect((await get(defaults)).json().settings.formats).toBeNull();
  const save = { ...proposal, requestId: 'defaults', previewDigest: impact.digest };
  expect((await put({ ...save, previewDigest: '0'.repeat(64) }, defaults)).statusCode).toBe(409);
  const saved = await put(save, defaults);
  expect(saved.statusCode).toBe(200);
  expect((await put(save, defaults)).json()).toEqual(saved.json());
  expect((await put({ ...save, requestId: 'stale' }, defaults)).statusCode).toBe(409);
  expect((await put({ ...command, override: {} })).statusCode).toBe(409);
  const current = (await get(config)).json();
  const valid = { ...command, expectedRevision: current.revision, defaultsRevision: current.defaultsRevision,
    override: { formats: null, ranking: { limit: 4 } } };
  const response = await put(valid);
  expect(response.json()).toMatchObject({ effective: { formats: null, ranking: { limit: 4 } } });
  expect((await put(valid)).json()).toEqual(response.json());
  expect((await put({ ...valid, override: {} })).json().code).toBe('REQUEST_ID_REUSED');
  expect((await put({ ...valid, requestId: 'stale' })).statusCode).toBe(409);
  deps.bindings = () => [{ id: connectionId, generation: state.generation, host: 'local', repositoryId: '43' }];
  expect((await get(config)).json()).toMatchObject({ override: {}, effective: { formats: ['markdown'] } });
  expect((await put(valid)).statusCode).toBe(409);
  deps.localGeneration = () => undefined;
  expect((await get(config)).statusCode).toBe(403);
  deps.bindings = () => [];
  expect((await get(config)).statusCode).toBe(404);
  expect(state).toMatchObject({ reads: 0, lists: 0, writes: 0 });
});

it('returns the exact source ref through authenticated status without trimming Unicode whitespace', async () => {
  const { app, headers, url, reader, state } = await authenticatedRoutes();
  onTestFinished(async () => { await app.close(); });
  const ref = 'refs/heads/reviewed\u00a0';
  reader.pin = async () => ({ repositoryId: '42', ref, commit: state.source });
  const status = await app.inject({ url, headers });
  expect(status.statusCode).toBe(200);
  expect(status.json().source.ref).toBe(ref);
  const page = (await app.inject({ url: `${url}/discover`, method: 'POST', headers, payload: {} })).json();
  const result = await app.inject({ url: `${url}/operations`, method: 'POST', headers, payload: {
    requestId: 'exact-ref', discovery: page.fingerprint, action: 'index', generation: page.generation,
    expectedHead: null, expectedSource: page.source, selected: [0],
  } });
  expect(result.json()).toMatchObject({ state: 'current', audit: { source: { ref } } });
});

it('does not download on listing, settings, or unconfirmed review', async () => {
  const { app, headers, url, state, deps, discover, reader } = await authenticatedRoutes(
    new Map([['a.ts', 'export class A {}'], ['src/b.ts', 'export class B {}']]));
  const root = mkdtempSync(join(tmpdir(), 'review-'));
  onTestFinished(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
  let downloads = 0;
  deps.packs = packStore(root, async url => {
    downloads++;
    const name = String(url).split('/').at(-1)!;
    const folder = name.endsWith('.wasm') ? 'node_modules/@vscode/tree-sitter-wasm/wasm' : 'catalog/languages';
    return new Response(readFileSync(join(folder, name)));
  });
  const read = vi.spyOn(reader, 'read');
  const post = (path: string, payload: object) => app.inject({ url: url + path, method: 'POST', headers, payload });
  expect((await app.inject({ url, headers })).json().state).toBe('not_indexed');
  const page = (await discover()).json();
  const selection = { discovery: page.fingerprint, selected: [0], action: 'index' };
  const command = { ...selection, requestId: 'first', generation: state.generation, expectedHead: null, expectedSource: page.source };
  expect((await post('/plan', { ...selection, url: 'https://example.org' })).statusCode).toBe(400);
  expect((await post('/plan', { ...selection, selected: [2] })).statusCode).toBe(400);
  const plan = (await post('/plan', selection)).json();
  expect(page.groups[0].label).toBe('TypeScript');
  expect(plan).toMatchObject({
    missingBytes: 1415624, storageBytes: 1415624, packs: [{ label: 'TypeScript', version: 1 }],
    files: [{ license: 'MIT', host: 'cdn.jsdelivr.net', installed: false },
      { license: 'UNLICENSED', host: 'raw.githubusercontent.com', installed: false }],
  });
  expect(JSON.stringify(plan)).not.toContain('https://');
  expect((await post('/operations', { ...command, selected: [1], planDigest: plan.digest })).statusCode).toBe(409);
  expect((await post('/operations', { ...command, planDigest: '0'.repeat(64) })).statusCode).toBe(409);
  expect((await post('/operations', { ...command, requestId: 'missing' })).json().reason).toBe('PACK_MISSING');
  expect(downloads).toBe(0);
  expect(read).not.toHaveBeenCalled();
  expect(state.writes).toBe(0);
  const again = (await discover()).json();
  expect(again.groups[0].approved).toBe(false);
  const approved = { ...command, discovery: again.fingerprint,
    planDigest: (await post('/plan', { ...selection, discovery: again.fingerprint })).json().digest };
  const access = deps.access;
  deps.access = async (...args) => ({ ...await access(...args), author: 'Changed' });
  expect((await post('/operations', approved)).statusCode).toBe(409);
  deps.access = access;
  expect((await post('/operations', approved)).statusCode).toBe(409);
  expect(downloads).toBe(0);
  const renewed = { ...selection, discovery: (await discover()).json().fingerprint };
  const confirmed = { ...command, ...renewed, planDigest: (await post('/plan', renewed)).json().digest };
  expect((await post('/operations', confirmed)).json()).toMatchObject({ state: 'current', counts: { symbols: 1 } });
  expect((await post('/operations', confirmed)).json().state).toBe('current');
  const refresh = { action: 'reindex', discovery: (await discover()).json().fingerprint, selected: [0] };
  const offline = (await post('/plan', refresh)).json();
  expect(offline).toMatchObject({ missingBytes: 0, files: [{ installed: true }, { installed: true }] });
  expect((await post('/operations', { ...command, ...refresh, expectedHead: state.head, planDigest: offline.digest,
    requestId: 'refresh' })).json().state).toBe('current');
  expect(downloads).toBe(2);
  expect(state.writes).toBe(1);
});

it('never revives a superseded plan or an earlier session after the pack inspection completes', async () => {
  const { app, headers, url, owner, state, deps, discover } = await authenticatedRoutes();
  onTestFinished(async () => { await app.close(); });
  deps.sessionOwner = () => owner;
  const plan = (payload: object) => app.inject({ url: url + '/plan', method: 'POST', headers, payload });
  const first = (await discover()).json();
  const initial = { discovery: first.fingerprint, selected: [1], action: 'index' };
  const prior = (await plan(initial)).json();
  const command = { ...initial, planDigest: prior.digest, requestId: 'stale', generation: state.generation,
    expectedHead: null, expectedSource: first.source };
  expect((await app.inject({ url: url + '/operations', method: 'POST',
    headers: { ...headers, cookie: 'factory_session=other' }, payload: command })).statusCode).toBe(409);
  expect((await plan(initial)).statusCode).toBe(409);
  const selection = { ...initial, discovery: (await discover()).json().fingerprint };
  const approved = { ...command, ...selection, planDigest: (await plan(selection)).json().digest };
  const store = deps.packs!;
  const release = Promise.withResolvers<void>(), inspecting = Promise.withResolvers<void>();
  deps.packs = { ...store, async plan(input) {
    inspecting.resolve();
    await release.promise;
    return store.plan(input);
  } };
  const delayed = plan(selection).then(reply => reply.statusCode);
  await inspecting.promise;
  deps.packs = store;
  await plan({ ...selection, selected: [0, 1] });
  release.resolve();
  expect(await delayed).toBe(409);
  expect((await app.inject({ url: url + '/operations', method: 'POST', headers, payload: approved })).statusCode).toBe(409);
  deps.packs = { ...store, async plan(input) {
    state.source = 'e'.repeat(40);
    return store.plan(input);
  } };
  expect((await plan(selection)).statusCode).toBe(409);
  deps.packs = store;
  state.source = first.source.commit;
  expect((await plan(selection)).statusCode).toBe(409);
  expect(state.writes).toBe(0);
});

it('retires reviews only for the owner and connection with observed drift', async () => {
  const { service, owner, connectionId, state, deps } = await evaluationFixture();
  let live = true;
  deps.sessionOwner = session => live || session === 'two' ? owner : null;
  const signal = new AbortController().signal;
  const discover = () => service.discover(owner, connectionId, signal, undefined, 'one');
  const selection = { action: 'index' as const, discovery: (await discover()).fingerprint, selected: [1] };
  const plan = () => service.plan(owner, connectionId, selection, 'one');
  await service.status(owner, connectionId);
  state.head = 'a'.repeat(40);
  await service.status(owner, 'unrelated');
  await service.status({ id: 'another' }, connectionId);
  state.head = null;
  expect(await plan()).toMatchObject({ missingBytes: 0 });
  state.head = 'a'.repeat(40);
  await service.status(owner, connectionId);
  state.head = null;
  await expect(plan()).rejects.toThrow('ACTION_UNAVAILABLE');
  selection.discovery = (await discover()).fingerprint;
  const other = await service.discover(owner, connectionId, signal, undefined, 'two');
  live = false;
  await expect(plan()).rejects.toThrow('ACCESS_DENIED');
  expect(await service.plan(owner, connectionId, { ...selection, discovery: other.fingerprint }, 'two')).toMatchObject({ missingBytes: 0 });
  live = true;
  await expect(plan()).rejects.toThrow('ACTION_UNAVAILABLE');
  selection.discovery = (await discover()).fingerprint;
  state.allowed = false;
  await expect(service.status(owner, connectionId)).rejects.toThrow('ACCESS_DENIED');
  state.allowed = true;
  await expect(plan()).rejects.toThrow('ACTION_UNAVAILABLE');
});

it.each([
  ['write access', 'head'], ['author', 'head'], ['source', 'head'], ['generation', 'pin'], ['host', 'pin'],
  ['default branch', 'ref'], ['GitHub write access', 'ref'], ['none', 'ref'], ['none', 'head'], ['none', 'pin'],
] as const)('retains only approvals without observed drift (%s) before a %s timeout', async (change, timeout) => {
  const { app, headers, url, owner, connectionId, deps, discover, state, service } = await authenticatedRoutes();
  onTestFinished(async () => { await app.close(); });
  const post = (path: string, payload: object) => app.inject({ url: url + path, method: 'POST', headers, payload });
  const page = (await discover()).json();
  const selection = { discovery: page.fingerprint, selected: [1], action: 'index' };
  const plan = (await post('/plan', selection)).json();
  expect(plan.digest).toBeTypeOf('string');
  const access = deps.access;
  const original = await access(owner, connectionId);
  const unavailable = async () => { throw new DOMException('unavailable', 'TimeoutError'); };
  let branch = 'release/next';
  const paths: string[] = [];
  const github = githubSource('42', async path => {
    paths.push(path);
    return path ? unavailable() : { id: 42, default_branch: branch,
      ...(change === 'GitHub write access' && { permissions: { push: false } }) };
  });
  deps.access = async () => ({
    ...original,
    writable: change !== 'write access',
    author: change === 'author' ? 'Changed' : original.author,
    generation: change === 'generation' ? original.generation + 1 : original.generation,
    ...(change === 'host' && { host: 'github.com' }),
    reader: timeout === 'ref' ? github : timeout === 'pin' ? { ...original.reader, pin: unavailable } : original.reader,
    git: { ...original.git, head: unavailable },
  });
  if (timeout === 'ref' && change === 'none') {
    await expect(service.status(owner, 'unrelated')).rejects.toMatchObject({ name: 'TimeoutError' });
    await expect(service.status({ id: 'another' }, connectionId)).rejects.toMatchObject({ name: 'TimeoutError' });
    paths.length = 0;
  }
  if (change !== 'default branch') branch = 'trunk';
  if (change === 'source') state.source = 'e'.repeat(40);
  expect((await discover()).json()).toEqual({ reason: 'TIMEOUT' });
  if (timeout === 'ref') expect(paths).toEqual(['', `/git/ref/heads/${branch}`]);
  deps.access = access;
  state.source = page.source.commit;
  const result = await post('/operations', { ...selection, planDigest: plan.digest, requestId: 'reviewed',
    expectedSource: page.source, expectedHead: page.head, generation: page.generation });
  expect(result.statusCode).toBe(change === 'none' ? 200 : 409);
  expect(state.writes).toBe(change === 'none' ? 1 : 0);
});

it('does not reserve scope or download when a newer inspection supersedes operation preflight', async () => {
  const { app, url, connectionId, state, deps, discover, headers } = await authenticatedRoutes(new Map([['a.ts', 'class A {}']]));
  const root = mkdtempSync(join(tmpdir(), 'superseded-'));
  onTestFinished(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
  const request = vi.fn(async () => new Response('unexpected'));
  const store = packStore(root, request);
  deps.packs = store;
  const post = (path: string, payload: object) => app.inject({ url: url + path, method: 'POST', headers, payload });
  const page = (await discover()).json();
  const selection = { discovery: page.fingerprint, selected: [0], action: 'index' };
  const plan = (await post('/plan', selection)).json();
  const command = { ...selection, planDigest: plan.digest, requestId: 'superseded', generation: state.generation,
    expectedHead: null, expectedSource: page.source };
  const inspecting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  deps.packs = { ...store, async plan(input) {
    inspecting.resolve();
    await release.promise;
    return store.plan(input);
  } };
  const work = post('/operations', command).then(reply => reply.statusCode);
  await Promise.race([inspecting.promise, work]);
  deps.packs = store;
  try {
    expect((await post('/plan', selection)).statusCode).toBe(200);
  } finally { release.resolve(); }
  expect.soft(await work).toBe(409);
  expect.soft(request).not.toHaveBeenCalled();
  expect.soft(informationStore(deps.db).previous(connectionId, state.generation, command.requestId)).toBeUndefined();
  expect((await discover()).json().groups[0].approved).toBe(false);
});

it.each([
  ['source', 'approved'], ['source', 'installed-only'], ['head', 'installed-only'],
] as const)('does not save a stale selection if the %s moves during final file inspection (%s)', async (change, mode) => {
  const { app, url, connectionId, state, deps, discover, headers, reader } = await authenticatedRoutes();
  onTestFinished(async () => { await app.close(); });
  const post = (path: string, payload: object) => app.inject({ url: url + path, method: 'POST', headers, payload });
  const page = (await discover()).json();
  const selection = { discovery: page.fingerprint, selected: [0, 1], action: 'index' };
  const planDigest = mode === 'approved' ? (await post('/plan', selection)).json().digest : undefined;
  const read = vi.spyOn(reader, 'read');
  const packs = deps.packs!;
  deps.packs = { ...packs, async plan(input) {
    state[change] = 'f'.repeat(40);
    return packs.plan(input);
  } };
  const result = await post('/operations', { ...selection, planDigest, requestId: 'changed',
    generation: state.generation, expectedHead: null, expectedSource: page.source });
  expect.soft(result.statusCode).toBe(409);
  expect.soft(informationStore(deps.db).previous(connectionId, state.generation, 'changed')).toBeUndefined();
  expect.soft(read).not.toHaveBeenCalled();
  expect((await discover()).json().groups.some((group: { approved: boolean }) => group.approved)).toBe(false);
  expect(state.writes).toBe(0);
});

it('returns only actionable storage problems when checking files, and rejects cross-origin plans', async () => {
  const { app, url, state, deps, discover, headers } = await authenticatedRoutes();
  onTestFinished(async () => { await app.close(); });
  const payload = { discovery: (await discover()).json().fingerprint, selected: [1], action: 'index' };
  const plan = () => app.inject({ url: url + '/plan', method: 'POST', headers, payload });
  expect((await app.inject({ url: url + '/plan', method: 'POST', headers: { ...headers, origin: 'https://other.example' }, payload }))
    .statusCode).toBe(403);
  for (const [error, reason] of [
    [Object.assign(new Error('private'), { code: 'ENOSPC' }), 'PACK_FULL'],
    [new Error('private'), 'PACK_STORAGE_FAILED'], [new Error('PACK_BUSY'), 'PACK_BUSY'],
    [new Error('INVALID_PACK'), 'INVALID_PACK'],
  ] as const) {
    deps.packs = { ...deps.packs!, async plan() { throw error; } };
    expect((await plan()).json()).toEqual({ reason });
  }
  delete deps.packs;
  expect((await plan()).json()).toEqual({ reason: 'PACK_MISSING' });
  expect(state.writes).toBe(0);
});

it.each(['download', 'timeout', 'invalid', 'cancel', 'logout', 'reconnect', 'source', 'head', 'expiry', 'lateExpiry', 'scope'] as const)(
  'protects the pending download and requires a new decision after %s', async change => {
    const { app, headers, url, state, deps, discover, reader } = await authenticatedRoutes(new Map([['a.ts', 'class A {}']]));
    const root = mkdtempSync(join(tmpdir(), 'pending-'));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    onTestFinished(async () => { clock.mockRestore(); await app.close(); rmSync(root, { recursive: true, force: true }); });
    let downloads = 0, live = true;
    const owner = { id: 'fixture' };
    const post = (path: string, payload: object) => app.inject({ url: url + path, method: 'POST', headers, payload });
    const read = vi.spyOn(reader, 'read');
    const fetchStarted = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    deps.packs = packStore(root, async (path, init) => {
      downloads++;
      if (change === 'download') throw new Error('private host diagnostic');
      if (change === 'timeout') throw new DOMException('private timeout', 'TimeoutError');
      if (change === 'invalid') return new Response('not verified');
      if (change === 'lateExpiry' && downloads === 2) clock.mockReturnValue(Date.now() + 300_001);
      if (downloads === 1) {
        fetchStarted.resolve();
        await resume.promise;
        init?.signal?.throwIfAborted();
      }
      const name = String(path).split('/').at(-1)!;
      return new Response(readFileSync(join(name.endsWith('.wasm') ? 'node_modules/@vscode/tree-sitter-wasm/wasm' : 'catalog/languages', name)));
    });
    const access = deps.access;
    deps.access = async (requester, id) => { owner.id = requester.id; return access(requester, id); };
    deps.sessionOwner = () => live ? owner : null;
    const page = (await discover()).json();
    const selection = { discovery: page.fingerprint, selected: [0], action: 'index' };
    const plan = (await post('/plan', selection)).json();
    const command = { ...selection, planDigest: plan.digest, requestId: 'first', generation: state.generation,
      expectedHead: null, expectedSource: page.source };
    const work = post('/operations', command).then(response => response.json());
    await Promise.race([fetchStarted.promise, work]);
    try {
      if (!['download', 'timeout', 'invalid'].includes(change)) {
        expect((await app.inject({ url, headers })).json()).toMatchObject({ phase: 'downloading', done: 0, total: 2 });
      }
      if (change === 'cancel') await post('/operations/first/cancel', {});
      if (change === 'expiry') clock.mockReturnValue(Date.now() + 300_001);
      if (change === 'logout') live = false;
      if (change === 'reconnect') state.generation++;
      if (change === 'scope') deps.db.prepare('DELETE FROM repository_information_scope').run();
      if (change === 'head') state.head = 'a'.repeat(40);
      if (change === 'source') state.source = 'a'.repeat(40);
    } finally { resume.resolve(); await work; }
    const result = await work;
    expect(result.reason ?? result.code).toBe({
      download: 'PACK_DOWNLOAD_FAILED', timeout: 'PACK_TIMEOUT', invalid: 'INVALID_PACK', cancel: 'CANCELLED',
      logout: 'ACCESS_DENIED', reconnect: 'ACCESS_DENIED', source: 'SOURCE_CHANGED', head: 'HEAD_CHANGED',
      expiry: 'PACK_REVIEW_CHANGED', lateExpiry: 'PACK_REVIEW_CHANGED', scope: 'PACK_REVIEW_CHANGED',
    }[change]);
    expect(JSON.stringify(result)).not.toContain('private');
    if (['download', 'timeout', 'invalid'].includes(change)) {
      const poll = () => app.inject({ url, headers }).then(response => response.json());
      expect(await poll()).toMatchObject({ state: 'not_indexed', reason: result.reason });
      clock.mockReturnValue(Date.now() + 300_001);
      expect((await poll()).reason).toBeNull();
    }
    expect(read).not.toHaveBeenCalled();
    expect(state.writes).toBe(0);
    live = true;
    expect((await post('/operations', { ...command, requestId: 'retry' })).statusCode).toBe(409);
    expect(downloads).toBe(change === 'lateExpiry' ? 2 : 1);
    if (change === 'lateExpiry') {
      const next = { ...selection, discovery: (await discover()).json().fingerprint };
      expect((await post('/plan', next)).json().missingBytes).toBe(0);
    }
  });

it.each(['cancel', 'reconnect'])('cancels only the bound pending download without remote reads during a GitHub outage (%s)', async action => {
  const { app, url, headers, owner, connectionId: id, service, state, deps, discover } =
    await authenticatedRoutes(new Map([['a.ts', 'class A {}']]));
  const root = mkdtempSync(join(tmpdir(), 'offline-cancel-'));
  onTestFinished(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
  const post = (path: string, payload: object) => app.inject({ url: url + path, method: 'POST', headers, payload });
  const started = Promise.withResolvers<AbortSignal>(), resume = Promise.withResolvers<void>();
  const access = deps.access;
  deps.access = async (...args) => ({ ...await access(...args), host: 'github.com' });
  deps.localGeneration = () => state.generation;
  deps.sessionOwner = () => owner;
  deps.packs = packStore(root, async (_, init) => {
    started.resolve(init!.signal!);
    await resume.promise;
    init!.signal!.throwIfAborted();
    return new Response('unexpected');
  });
  const page = (await discover()).json();
  const selection = { discovery: page.fingerprint, selected: [0], action: 'index' };
  const plan = (await post('/plan', selection)).json();
  const work = post('/operations', { ...selection, planDigest: plan.digest, requestId: 'offline',
    generation: state.generation, expectedHead: null, expectedSource: page.source }).then(reply => reply.json());
  const signal = await Promise.race([started.promise, work.then(() => { throw new Error('Download did not start'); })]);
  const offline = vi.spyOn(deps, 'access').mockRejectedValue(new Error('private remote failure'));
  try {
    await expect.soft(service.cancel({ id: 'other' }, id, 'offline')).rejects.toThrow('ACTION_UNAVAILABLE');
    await expect.soft(service.cancel(owner, 'other', 'offline')).rejects.toThrow('ACTION_UNAVAILABLE');
    await expect.soft(service.cancel(owner, id, 'wrong')).rejects.toThrow('ACTION_UNAVAILABLE');
    state.generation++;
    await expect.soft(service.cancel(owner, id, 'offline')).rejects.toThrow('ACCESS_DENIED');
    expect(signal.aborted).toBe(false);
    if (action === 'reconnect') {
      service.clearRetry('other');
      expect(signal.aborted).toBe(false);
      service.clearRetry(id);
    } else {
      state.generation--;
      const reply = await post('/operations/offline/cancel', {});
      expect.soft(reply.statusCode).toBe(200);
      expect(reply.json()).toMatchObject({ phase: 'downloading', source: null, head: null, counts: null, audit: null });
    }
    expect.soft(signal.aborted).toBe(true);
  } finally { resume.resolve(); await work; }
  expect(await work).toMatchObject({ reason: 'CANCELLED', source: null, head: null });
  expect(offline).not.toHaveBeenCalled();
  expect(state.writes).toBe(0);
});

it('reviews a read-only adoption separately, and never uses an earlier download approval for another choice', async () => {
  const { app, headers, url, state, deps, discover } = await authenticatedRoutes();
  onTestFinished(async () => { await app.close(); });
  const post = (path: string, payload: object) => app.inject({ url: url + path, method: 'POST', headers, payload });
  const first = (await discover()).json();
  const command = { requestId: 'publish', generation: state.generation, expectedHead: null, expectedSource: first.source,
    action: 'index', discovery: first.fingerprint, selected: [0, 1, 2] };
  expect((await post('/operations', command)).json().state).toBe('current');
  state.generation++;
  const access = deps.access;
  deps.access = async (...args) => ({ ...await access(...args), writable: false });
  const root = mkdtempSync(join(tmpdir(), 'adopt-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  let downloads = 0;
  deps.packs = packStore(root, async url => {
    downloads++;
    const name = String(url).split('/').at(-1)!;
    return new Response(readFileSync(join(name.endsWith('.wasm') ? 'node_modules/@vscode/tree-sitter-wasm/wasm' : 'catalog/languages', name)));
  });
  const selection = { action: 'adopt', discovery: (await discover()).json().fingerprint, selected: command.selected };
  const old = (await post('/plan', selection)).json();
  expect((await post('/plan', { ...selection, action: 'reindex' })).statusCode).toBe(403);
  const plan = (await post('/plan', selection)).json();
  const adopt = { ...command, ...selection, generation: state.generation, expectedHead: state.head, requestId: 'verify' };
  expect((await post('/operations', { ...adopt, planDigest: old.digest })).statusCode).toBe(409);
  expect(downloads).toBe(0);
  expect((await post('/operations', { ...adopt, planDigest: plan.digest })).json()).toMatchObject({ state: 'current' });
  expect(downloads).toBe(2);
  expect(state.writes).toBe(1);
});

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
