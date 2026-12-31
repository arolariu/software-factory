import Fastify from 'fastify';
import { mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createSessionGuards } from '../../core/http/guards.js';
import { problemHandler } from '../../core/http/problems.js';
import { languagePacks } from './catalog.js';
import { evaluationFixture } from './evaluation.test-helper.js';
import { packStore } from './packs.js';
import { registerInformationRoutes } from './routes.js';

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, unlink: vi.fn(fs.unlink) };
});

async function fixture() {
  const { deps, service, owner, state, connectionId } = await evaluationFixture();
  const root = mkdtempSync(join(tmpdir(), 'managed-'));
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  onTestFinished(async () => { service.stop(); await app.close(); rmSync(root, { recursive: true, force: true }); });
  const origin = 'https://factory.example';
  const headers = { cookie: 'factory_session=one', origin, 'x-csrf-token': 'fixture' };
  const url = '/api/repository-information/packs';
  const fetcher = vi.fn<typeof fetch>(async url => {
    const name = String(url).split('/').at(-1)!;
    const folder = name.endsWith('.wasm') ? 'node_modules/@vscode/tree-sitter-wasm/wasm' : 'catalog/languages';
    return new Response(readFileSync(join(folder, name)));
  });
  deps.packs = packStore(root, fetcher);
  deps.bindings = () => [{ id: connectionId, generation: state.generation, host: 'local', repositoryId: '42' }];
  deps.localGeneration = () => state.generation;
  deps.sessionOwner = () => owner;
  app.setErrorHandler(problemHandler);
  registerInformationRoutes(app, createSessionGuards({ origin, resolveRequester: () => owner, verifyCsrf: () => true }), service);
  const status = () => app.inject({ url, headers });
  const post = (path: string, payload: object, cookie = headers.cookie) =>
    app.inject({ url: url + path, method: 'POST', headers: { ...headers, cookie }, payload });
  const review = (packId = 'typescript', action = 'download') => post('/plan', { version: 1, action, packId });
  const confirm = (digest: string, requestId = 'install', cookie?: string) =>
    post('/operations', { version: 1, digest, requestId }, cookie);
  return { review, confirm, status, post, app, service, deps, owner, state, connectionId, headers, url, fetcher, root };
}

it('requires a current owner review to predownload release packs, independently of source consent', async () => {
  const { app, url, review, confirm, status, post, deps, state, connectionId, fetcher } = await fixture();
  expect((await app.inject({ url })).statusCode).toBe(401);
  expect((await status()).json()).toMatchObject({ version: 1, storageBytes: 0, maxStorageBytes: 1140850688 });
  for (const id of ['unknown', 'markdown', 'granite311', 'bekko8', 'bekko25']) {
    expect((await review(id)).statusCode).toBe(400);
  }
  expect((await post('/plan', { version: 1, action: 'download', packId: 'granite', url: 'untrusted' })).statusCode).toBe(400);
  const model = (await review('granite')).json();
  expect(model.plan.files).toHaveLength(5);
  expect(model.plan.files[0]).toMatchObject({ license: 'Apache-2.0', installed: false });
  const next = (await review()).json();
  expect(next).toMatchObject({ affected: [connectionId], plan: { missingBytes: 1415624 } });
  expect(JSON.stringify(next)).not.toContain('https://');
  expect((await confirm(model.digest)).statusCode).toBe(409);
  expect((await confirm(next.digest, 'other', 'factory_session=two')).statusCode).toBe(409);
  expect(fetcher).not.toHaveBeenCalled();
  expect((await confirm(next.digest)).json()).toMatchObject({ state: 'confirmed' });
  expect((await confirm(next.digest)).json()).toMatchObject({ state: 'confirmed' });
  expect((await confirm(next.digest, 'replay')).statusCode).toBe(409);
  expect((await confirm(model.digest)).json().code).toBe('REQUEST_ID_REUSED');
  expect(fetcher).toHaveBeenCalledTimes(2);
  const installed = (await status()).json();
  expect(installed.storageBytes).toBe(1415624);
  expect(installed.packs).toContainEqual(expect.objectContaining({ id: 'typescript', state: 'installed' }));
  expect(installed.packs).toContainEqual(expect.objectContaining({ id: 'tsx', state: 'partial' }));
  expect(state).toMatchObject({ lists: 0, reads: 0, writes: 0 });
  expect(deps.db.prepare('SELECT * FROM repository_information_scope').all()).toEqual([]);
});

it('removes only reviewed idle assets and accounts for shared rules and affected bindings', async () => {
  const { review, confirm, status, deps, owner, connectionId, service } = await fixture();
  await confirm((await review()).json().digest);
  const { revision, binding, defaultsRevision } = service.configuration(owner, connectionId);
  service.saveConfiguration(owner, connectionId, { version: 1, requestId: 'save', expectedRevision: revision,
    defaultsRevision, binding, override: { formats: ['tsx'] } });
  const remove = async () => (await review('typescript', 'remove')).json();
  const plan = await remove();
  expect(plan.affected).toEqual([connectionId]);
  expect(plan.sharedWith).toContain('tsx');
  const grammar = languagePacks.find(pack => pack.id === 'typescript')!;
  const lease = await deps.packs!.lease(grammar.files[1]!);
  expect((await confirm(plan.digest, 'busy')).json()).toEqual({ reason: 'PACK_BUSY' });
  expect((await status()).json().storageBytes).toBe(1415624);
  lease.release();
  expect((await confirm((await remove()).digest, 'remove')).json().state).toBe('confirmed');
  expect((await status()).json().storageBytes).toBe(0);
  expect((await review('typescript', 'remove')).statusCode).toBe(409);
});

it.each(['session', 'expiry', 'settings', 'shutdown'] as const)('stops removal between files on %s change', async change => {
  const { review, confirm, status, service, deps, owner, connectionId } = await fixture();
  await confirm((await review()).json().digest);
  const remove = async () => (await review('typescript', 'remove')).json();
  const plan = await remove();
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  vi.mocked(unlink).mockImplementationOnce(async path => {
    await fs.unlink(path);
    if (change === 'session') deps.sessionOwner = () => null;
    if (change === 'expiry') clock.mockReturnValue(plan.expiresAt);
    if (change === 'settings') {
      const { binding } = service.configuration(owner, connectionId);
      service.saveConfiguration(owner, connectionId, { version: 1, requestId: 'edit', expectedRevision: 0,
        defaultsRevision: 0, binding, override: { formats: ['markdown'] } });
    }
    if (change === 'shutdown') service.stop();
  });
  const result = await confirm(plan.digest, 'remove');
  if (change === 'shutdown') expect(result.json()).toEqual({ reason: 'CANCELLED' });
  else expect(result.statusCode).toBe(change === 'session' ? 403 : 409);
  deps.sessionOwner = () => owner;
  expect((await status()).json().packs).toContainEqual(expect.objectContaining({ id: 'typescript', state: 'partial' }));
  expect((await confirm(plan.digest, 'remove')).statusCode).toBe(409);
  expect((await confirm((await remove()).digest, 'retry')).json().state).toBe('confirmed');
  expect((await status()).json().storageBytes).toBe(0);
});

it('checks expiry, current settings and owner before each request and rejects stale retries', async () => {
  const { review, confirm, state, deps, fetcher } = await fixture();
  const expiry = (await review()).json();
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_001);
  expect((await confirm(expiry.digest)).statusCode).toBe(409);
  now.mockRestore();
  const stale = (await review()).json();
  state.generation++;
  expect((await confirm(stale.digest)).statusCode).toBe(409);
  expect(fetcher).not.toHaveBeenCalled();
  const active = (await review()).json();
  fetcher.mockImplementationOnce(async () => {
    deps.sessionOwner = () => null;
    return new Response(readFileSync(join('node_modules/@vscode/tree-sitter-wasm/wasm', 'tree-sitter-typescript.wasm')));
  });

  expect((await confirm(active.digest)).statusCode).toBe(403);
  expect(fetcher).toHaveBeenCalledOnce();
  expect((await confirm(active.digest)).statusCode).toBe(409);
});

it('discards staged files if the last response arrives after the reviewed settings change', async () => {
  const { review, confirm, status, fetcher, service, owner, connectionId } = await fixture();
  const plan = (await review()).json();
  const respond = fetcher.getMockImplementation()!;
  fetcher.mockImplementationOnce(respond).mockImplementationOnce(async (...args) => {
    const { binding } = service.configuration(owner, connectionId);
    service.saveConfiguration(owner, connectionId, { version: 1, requestId: 'edit', expectedRevision: 0,
      defaultsRevision: 0, binding, override: { formats: ['markdown'] } });
    return respond(...args);
  });
  expect((await confirm(plan.digest)).statusCode).toBe(409);
  expect((await status()).json().storageBytes).toBe(0);
});

it('reports actual bytes for a damaged pack and permits reviewed removal without downloading again', async () => {
  const { review, confirm, status, root, fetcher } = await fixture();
  await confirm((await review()).json().digest);
  const folder = join(root, readdirSync(root)[0]!);
  for (const file of readdirSync(folder)) truncateSync(join(folder, file), 8);
  const inventory = (await status()).json();
  expect(inventory.storageBytes).toBe(16);
  expect(inventory.packs).toContainEqual(expect.objectContaining({ id: 'typescript', state: 'invalid', installedBytes: 16 }));
  expect((await review()).json()).toEqual({ reason: 'INVALID_PACK' });
  const remove = (await review('typescript', 'remove')).json();
  expect((await confirm(remove.digest, 'repair')).json().state).toBe('confirmed');
  expect((await status()).json().storageBytes).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('retires a pack review when defaults change before connecting the first repository', async () => {
  const { deps, service, owner, review, confirm, fetcher } = await fixture();
  deps.bindings = () => [];
  const plan = (await review()).json();
  expect(plan.affected).toEqual([]);
  const { revision, settings } = service.defaults();
  const proposal = { version: 1 as const, expectedRevision: revision, settings: { ...settings, formats: ['markdown'] } };
  const preview = service.previewDefaults(owner, proposal);
  service.saveDefaults(owner, { ...proposal, requestId: 'defaults', previewDigest: preview.digest });
  expect((await confirm(plan.digest)).statusCode).toBe(409);
  expect(fetcher).not.toHaveBeenCalled();
});

it('does not confirm a download if the local store or verified repository bindings are unavailable', async () => {
  const { review, status, confirm, deps, fetcher } = await fixture();
  const plan = (await review()).json();
  const store = deps.packs!;
  delete deps.packs;
  expect((await status()).json()).toEqual({ reason: 'PACK_MISSING' });
  expect((await review()).json()).toEqual({ reason: 'PACK_MISSING' });
  expect((await confirm(plan.digest)).json()).toEqual({ reason: 'PACK_MISSING' });
  deps.packs = store;
  delete deps.bindings;
  expect((await status()).json().code).toBe('CAPABILITY_UNAVAILABLE');
  expect((await review()).json().code).toBe('CAPABILITY_UNAVAILABLE');
  expect(fetcher).not.toHaveBeenCalled();
});

it('reports and cancels an active predownload, releasing the receipt only for a new reviewed retry', async () => {
  const { review, confirm, post, app, headers, url, fetcher, status } = await fixture();
  const plan = (await review()).json();
  expect(plan.digest).toBeTruthy();
  const started = Promise.withResolvers<void>();
  fetcher.mockImplementationOnce((_, init) => new Promise((_resolve, reject) => {
    started.resolve();
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  }));
  const pending = confirm(plan.digest).then(result => result.json());
  await started.promise;
  expect((await app.inject({ url: `${url}/operations/install`, headers })).json())
    .toMatchObject({ state: 'downloading', done: 0, total: 2 });
  expect((await post('/operations/install/cancel', {}, 'factory_session=two')).statusCode).toBe(409);
  expect((await post('/operations/install/cancel', {})).statusCode).toBe(200);
  expect(await pending).toEqual({ reason: 'CANCELLED' });
  expect((await status()).json().storageBytes).toBe(0);
  expect((await confirm(plan.digest)).statusCode).toBe(409);
  expect((await confirm((await review()).json().digest, 'retry')).json().state).toBe('confirmed');
});
