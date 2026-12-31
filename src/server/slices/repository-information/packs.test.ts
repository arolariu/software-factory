import { hash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { open, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import Value from 'typebox/value';
import { expect, it, onTestFinished, vi } from 'vitest';
import { packPlan } from '../../../shared/slices/repository-information/schemas.js';
import { languagePacks } from './catalog.js';
import { packStore } from './packs.js';
import type { Pack, PackFile } from './types.js';

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open), statfs: vi.fn(fs.statfs) };
});

const signal = new AbortController().signal;
const revision = 'a'.repeat(40);
function file(name: string, text: string): PackFile {
  return { name, revision, license: 'UNLICENSED', source: 'arolariu/software-factory',
    url: `https://raw.githubusercontent.com/arolariu/software-factory/${revision}/catalog/languages/${name}`,
    bytes: text.length, sha256: hash('sha256', text) };
}
const shared = file('shared.json', 'abc');
const second = file('second.json', 'defg');
const firstPack: Pack = { id: 'first', label: 'First', version: 1, files: [shared] };
const otherPack: Pack = { id: 'second', label: 'Second', version: 2, files: [second, { ...shared }] };
const release = [firstPack, otherPack];

const model = 'hotchpotch/bekko-embedding-v1-a8m';
const graph = { ...shared, source: model, license: 'MIT', name: 'onnx/model.onnx',
  url: `https://huggingface.co/${model}/resolve/${revision}/onnx/model.onnx`, kind: 'model' } as const;
const modelPack = { ...firstPack, files: [graph] };

it.each(['expiry', 'revocation'])('stops before the initial request on %s during stage open', async change => {
  const { store, root, request } = fixture();
  const view = await store.plan([firstPack]);
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  let revoked = false;
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const handle = await fs.open(...args);
    if (change === 'expiry') clock.mockReturnValue(Date.now() + 300_001);
    else revoked = true;
    return handle;
  });
  const work = store.install(view, signal, undefined, () => {
    if (revoked) throw new Error('ACCESS_DENIED');
  });
  await expect(work).rejects.toThrow(change === 'expiry' ? 'PACK_REVIEW_CHANGED' : 'ACCESS_DENIED');
  expect(request).not.toHaveBeenCalled();
  expect(readdirSync(root)).toEqual([]);
});

it.each(['expiry', 'binding', 'source'] as const)('refuses a redirect after a change in %s', async change => {
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  let moved = false;
  const { root, request } = fixture(async url => {
    if (url !== graph.url) return new Response('abc');
    moved = true;
    if (change === 'expiry') clock.mockReturnValue(Date.now() + 300_001);
    return Response.redirect('https://cdn-lfs.hf.co/model');
  });
  const store = packStore(root, request, [modelPack]);
  const work = store.install(await store.plan([modelPack]), signal, async () => {
    if (moved && change === 'source') throw new Error('SOURCE_CHANGED');
  }, () => {
    if (moved && change === 'binding') throw new Error('ACCESS_DENIED');
  });
  await expect(work).rejects.toThrow({ expiry: 'PACK_REVIEW_CHANGED', binding: 'ACCESS_DENIED', source: 'SOURCE_CHANGED' }[change]);
  expect(request).toHaveBeenCalledOnce();
  expect(readdirSync(root)).toEqual([]);
});

it.each(['cancelled', 'revoked', 'different source'])('rechecks a second waiter before continuing a redirect (%s)', async change => {
  const started = Promise.withResolvers<void>(), reply = Promise.withResolvers<Response>();
  const cdn = 'https://cdn-lfs.hf.co/model';
  const source = 'fixture/alternative';
  const other = { ...graph, source, url: graph.url.replace(model, source) };
  const alternate = { ...modelPack, id: 'alternate', files: [other] };
  let revoked = false, authorized = false;
  const { root, request } = fixture(async url => {
    if (url === graph.url) { started.resolve(); return reply.promise; }
    return new Response(authorized ? 'abc' : 'bad');
  });
  const store = packStore(root, request, [modelPack, alternate]);
  const controller = new AbortController();
  const first = store.install(await store.plan([modelPack]), controller.signal, undefined, () => {
    if (revoked) throw new Error('ACCESS_DENIED');
  });
  await started.promise;
  const view = await store.plan([change === 'different source' ? alternate : modelPack]);
  const second = store.install(view, signal, async () => { authorized = true; });
  const results = Promise.allSettled([first, second]);
  if (change === 'cancelled') controller.abort();
  else revoked = true;
  reply.resolve(Response.redirect(cdn));
  expect(await results).toEqual([
    { status: 'rejected', reason: change === 'cancelled' ? controller.signal.reason : new Error('ACCESS_DENIED') },
    { status: 'fulfilled', value: undefined },
  ]);
  expect(request.mock.calls.map(([url]) => url)).toEqual([graph.url, change === 'different source' ? other.url : cdn]);
  expect((await store.plan([modelPack])).missingBytes).toBe(0);
});

it('streams an approved graph privately through manual HTTPS redirects and seeds its exact nested layout', async () => {
  const cdn = 'https://cas-bridge.xethub.hf.co/xet-bridge-us/fixture?opaque=1';
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const { root, request, source } = fixture(async url => {
    if (url === graph.url) return Response.redirect(cdn);
    return new Response(new ReadableStream({ start(controller) { stream = controller; controller.enqueue(Buffer.from('ab')); } }));
  });
  const store = packStore(root, request, [modelPack]);
  const installing = store.install(await store.plan([modelPack]), signal);
  await vi.waitFor(() => {
    const paths = readdirSync(root).map(entry => join(root, entry, graph.sha256));
    expect(paths.some(path => existsSync(path) && statSync(path).size === 2)).toBe(true);
  });
  expect((await store.plan([modelPack])).missingBytes).toBe(3);
  stream.enqueue(Buffer.from('c'));
  stream.close();
  await installing;
  expect(request.mock.calls.map(([url]) => url)).toEqual([graph.url, cdn]);
  for (const [, options] of request.mock.calls) {
    expect(options).toMatchObject({ redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer',
      headers: { 'accept-encoding': 'identity' } });
  }
  await store.remove(graph);
  mkdirSync(join(source, 'onnx'));
  writeFileSync(join(source, graph.name), 'abc');
  await store.seed([modelPack], source, signal);
  const lease = await store.lease(graph);
  expect(lease.bytes.toString()).toBe('abc');
  lease.release();
  writeFileSync(join(source, 'onnx', 'extra'), 'abc');
  await expect(store.seed([modelPack], source, signal)).rejects.toThrow('INVALID_PACK');
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(['http://huggingface.co', 'https://user@huggingface.co', 'https://huggingface.co:8443',
  'https://huggingface.co.invalid', 'https://example.hf.co', 'https://127.0.0.1', 'https://cdn.jsdelivr.net',
  'https://huggingface.co'])('rejects unapproved model redirects or loops at %s', async location => {
  const { root, request } = fixture(async () => Response.redirect(location));
  const store = packStore(root, request, [modelPack]);
  await expect(store.install(await store.plan([modelPack]), signal)).rejects.toThrow('INVALID_PACK');
  expect(request.mock.calls.length).toBe(location === 'https://huggingface.co' ? 6 : 1);
  expect(readdirSync(root)).toEqual([]);
});

it('reviews only the four qualified packs without acquiring files and counts shared tokenizers once', async () => {
  const { root, request } = fixture();
  const { recipes, defaultRecipe } = await import('./model-catalog.js');
  const store = packStore(root, request);
  expect((await store.plan([defaultRecipe])).missingBytes).toBe(123_564_497);
  const plan = await store.plan(recipes);
  expect(Value.Check(packPlan, plan)).toBe(true);
  expect(plan.packs.map(pack => pack.id)).toEqual(['bekko25', 'bekko8', 'granite', 'granite311']);
  expect(plan).toMatchObject({ redirectHosts: expect.arrayContaining(['cas-bridge.xethub.hf.co']) });
  expect(plan.files.filter(file => file.name === 'tokenizer.json')).toHaveLength(3);
  expect(plan.files.find(file => file.name === 'tokenizer.json' && file.packIds.length === 2)?.bytes).toBe(34_363_442);
  expect(request).not.toHaveBeenCalled();
});

it('rejects an over-budget model and refuses unverified legacy notices before seeding any bytes', async () => {
  const { root, request, source } = fixture();
  const { defaultRecipe } = await import('./model-catalog.js');
  expect(() => packStore(root, request, [{ ...modelPack, files: [{ ...graph, bytes: 600 * 1024 ** 2 }, graph] }]))
    .toThrow('PACK_FULL');
  const store = packStore(root, request);
  const license = join(source, 'LICENSE.txt');
  writeFileSync(license, 'wrong notice');
  await expect(store.seed([defaultRecipe], source, signal)).rejects.toThrow('INVALID_PACK');
  writeFileSync(license, '\n' + readFileSync('node_modules/@huggingface/tokenizers/LICENSE', 'utf8'));
  writeFileSync(join(source, 'assets.json'), 'wrong manifest');
  await expect(store.seed([defaultRecipe], source, signal)).rejects.toThrow('INVALID_PACK');
  expect(readdirSync(root)).toEqual([]);
  expect(request).not.toHaveBeenCalled();
});

function fixture(fetcher: typeof fetch = async url => new Response(url === shared.url ? 'abc' : 'defg')) {
  mkdirSync('.tsbuildinfo', { recursive: true });
  const base = mkdtempSync(resolve('.tsbuildinfo', 'packs-'));
  onTestFinished(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(base, 'store'), source = join(base, 'source');
  mkdirSync(source);
  const request = vi.fn(fetcher);
  const open = () => packStore(root, request, release);
  const installed = () => join(root, readdirSync(root)[0]!, shared.sha256);
  return { root, source, request, installed, open, store: open() };
}

function fakeDeadlines() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  // Node's AbortSignal.timeout uses an internal timer outside Vitest's clock.
  const deadlines = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('deadline', 'TimeoutError')), ms);
    return controller.signal;
  });
  onTestFinished(() => { deadlines.mockRestore(); vi.useRealTimers(); });
}

it('never fetches while planning, on a changed plan or from a stale approval', async () => {
  const { store, request, open } = fixture();
  const plan = await store.plan(release);
  expect(Value.Check(packPlan, plan)).toBe(true);
  expect(JSON.stringify(plan)).not.toMatch(/https:|sha256|url/iu);
  expect(plan).toMatchObject({ missingBytes: 7, storageBytes: 7, packs: [{ label: 'First' }, { version: 2 }] });
  expect(plan.files).toHaveLength(2);
  expect(plan.files).toContainEqual(expect.objectContaining({
    name: 'shared.json', packIds: ['first', 'second'], installed: false, license: 'UNLICENSED',
  }));
  expect((await store.plan([otherPack, firstPack])).digest).toBe(plan.digest);
  await expect(store.install({ ...plan }, signal)).rejects.toThrow('PACK_REVIEW_CHANGED');
  await expect(open().install(plan, signal)).rejects.toThrow('PACK_REVIEW_CHANGED');
  const injected = await store.plan([firstPack]);
  Object.assign(injected.files[0]!, { url: 'https://example.invalid/override' });
  expect(Value.Check(packPlan, injected)).toBe(false);
  await expect(store.install(injected, signal)).rejects.toThrow('PACK_REVIEW_CHANGED');
  plan.missingBytes = 0;
  await expect(store.install(plan, signal)).rejects.toThrow('PACK_REVIEW_CHANGED');
  const expired = await store.plan(release);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_001);
  try {
    await expect(store.install(expired, signal)).rejects.toThrow('PACK_REVIEW_CHANGED');
  } finally { clock.mockRestore(); }
  expect(request).not.toHaveBeenCalled();
});

it('uses the release catalog only, counting shared TypeScript and TSX rules once', async () => {
  const { root, request } = fixture();
  const production = packStore(root, request);
  const local = languagePacks.filter(pack => pack.adapter === 'markdown');
  await production.install(await production.plan(local), signal);
  const plan = await production.plan(languagePacks);
  expect(Value.Check(packPlan, plan)).toBe(true);
  expect(plan.files).toHaveLength(15);
  expect(plan.files.find(item => item.name === 'typescript.json')?.packIds).toEqual(['tsx', 'typescript']);
  expect(plan.missingBytes).toBe(10_585_589);
  await expect(production.plan([firstPack])).rejects.toThrow('INVALID_PACK');
  await expect(production.plan([{ ...local[0]!, files: [shared] }])).rejects.toThrow('INVALID_PACK');
  await expect(production.lease(shared)).rejects.toThrow('INVALID_PACK');
  expect(request).not.toHaveBeenCalled();
});

it('installs once for concurrent waiters and verifies again on use', async () => {
  const response = Promise.withResolvers<Response>(), started = Promise.withResolvers<void>();
  const { store, request, installed } = fixture(async () => { started.resolve(); return response.promise; });
  const a = await store.plan([firstPack]), b = await store.plan([firstPack]);
  const controller = new AbortController();
  const cancelled = store.install(a, controller.signal);
  await started.promise;
  const other = store.install(b, signal);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  response.resolve(new Response('abc'));
  await other;
  expect(request).toHaveBeenCalledExactlyOnceWith(shared.url, expect.objectContaining({
    redirect: 'error', credentials: 'omit', headers: { 'accept-encoding': 'identity' },
  }));
  const lease = await store.lease(shared);
  expect(lease.bytes.toString()).toBe('abc');
  writeFileSync(installed(), 'bad');
  await expect(store.lease(shared)).rejects.toThrow('INVALID_PACK');
  expect(lease.bytes.toString()).toBe('abc');
  lease.release();
  await expect(store.plan([firstPack])).rejects.toThrow('INVALID_PACK');
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(['cancelled', 'expired', 'valid'])('rechecks each queued approval when the first is %s', async mode => {
  const started = Promise.withResolvers<void>(), response = Promise.withResolvers<Response>();
  const { store, request } = fixture(async url => {
    if (url !== shared.url) return new Response('defg');
    started.resolve();
    return response.promise;
  });
  const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const old = await store.plan([otherPack]);
    clock.mockReturnValue(now + 299_999);
    const fresh = await store.plan([otherPack]);
    const blocker = store.install(await store.plan([firstPack]), signal);
    await started.promise;
    const controller = new AbortController();
    const first = store.install(mode === 'expired' ? old : fresh, controller.signal);
    const next = store.install(mode === 'expired' ? fresh : old, signal);
    const results = Promise.allSettled([first, next]);
    if (mode === 'cancelled') controller.abort();
    clock.mockReturnValue(now + 300_001);
    response.resolve(new Response('abc'));
    await blocker;
    const stale = { status: 'rejected', reason: new Error('PACK_REVIEW_CHANGED') };
    const valid = { status: 'fulfilled', value: undefined };
    const cancelled = { status: 'rejected', reason: controller.signal.reason };
    expect(await results).toEqual(mode === 'cancelled' ? [cancelled, stale] : mode === 'expired' ? [stale, valid] : [valid, stale]);
    expect(request).toHaveBeenCalledTimes(mode === 'cancelled' ? 1 : 2);
  } finally { clock.mockRestore(); }
});

it('does not download a removed or damaged file, or any other file in the same stale review', async () => {
  const { store, source, installed, request } = fixture();
  writeFileSync(join(source, shared.name), 'abc');
  await store.seed([firstPack], source, signal);
  const plan = await store.plan(release);
  expect(plan.missingBytes).toBe(4);
  writeFileSync(installed(), 'bad');
  await expect(store.install(plan, signal)).rejects.toThrow('INVALID_PACK');
  writeFileSync(installed(), 'abc');
  const current = await store.plan(release);
  await store.remove(shared);
  await expect(store.install(current, signal)).rejects.toThrow('PACK_REVIEW_CHANGED');
  await expect(store.lease(shared)).rejects.toThrow('PACK_MISSING');
  expect(request).not.toHaveBeenCalled();
});

it.each(['authorization', 'transfer'])('stops a mixed install when a reusable file is damaged during %s', async when => {
  const { root, installed, source } = fixture();
  const third = file('third.json', 'xyz');
  const mixed = { ...otherPack, files: [shared, second, third] };
  const requests: string[] = [];
  const store = packStore(root, async url => {
    requests.push(String(url));
    if (when === 'transfer') writeFileSync(path, 'bad');
    return new Response(url === second.url ? 'defg' : 'xyz');
  }, [firstPack, mixed]);
  writeFileSync(join(source, shared.name), 'abc');
  await store.seed([firstPack], source, signal);
  const path = installed();
  const plan = await store.plan([mixed]);
  await expect(store.install(plan, signal, async () => {
    if (when === 'authorization') writeFileSync(path, 'bad');
  })).rejects.toThrow('INVALID_PACK');
  expect(requests).toEqual(when === 'transfer' ? [second.url] : []);
  expect(readdirSync(root)).toHaveLength(1);
  await expect(store.lease(second)).rejects.toThrow('PACK_MISSING');
});

it('publishes a whole verified set once, reuses shared files offline and removes only idle files', async () => {
  const { store, open, request } = fixture();
  await store.install(await store.plan(release), signal);
  expect(request).toHaveBeenCalledTimes(2);
  const offline = open();
  const view = await offline.plan(release);
  expect(view).toMatchObject({ missingBytes: 0, storageBytes: 0 });
  await offline.install(view, signal);
  const a = await offline.lease(shared), b = await offline.lease(shared);
  a.release();
  a.release();
  await expect(offline.remove(shared)).rejects.toThrow('PACK_BUSY');
  b.release();
  await offline.remove(shared);
  expect((await offline.plan(release)).missingBytes).toBe(3);
  const data = await offline.lease(second);
  expect(data.bytes.toString()).toBe('defg');
  data.release();
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([
  { url: 'https://example.invalid/file' },
  { url: shared.url.replace('https:', 'http:') },
  { url: shared.url.replace('//', '//token@') },
  { url: `${shared.url}?q=extra` },
  { name: '../shared.json' },
  { revision: 'main' },
  { license: '' },
  { sha256: 'not-a-digest' },
  { bytes: 0 },
  { bytes: 16_385 },
])('rejects a bad release pin before any network access: %j', async override => {
  const { root, request } = fixture();
  const invalid = [{ ...firstPack, files: [{ ...shared, ...override }] }];
  await expect(async () => packStore(root, request, invalid).plan(invalid)).rejects.toThrow('INVALID_PACK');
  expect(request).not.toHaveBeenCalled();
});

it.each([
  () => Response.redirect('https://example.invalid/', 302),
  () => Response.redirect(shared.url, 301),
  () => Object.defineProperty(new Response('abc'), 'redirected', { value: true }) as Response,
  () => Object.defineProperty(new Response('defg'), 'url', { value: shared.url }) as Response,
  () => new Response(),
  () => new Response(null, { status: 204 }),
  () => new Response('defg', { headers: { 'content-length': '5' } }),
  () => new Response('defg', { headers: { 'content-encoding': 'gzip' } }),
  () => new Response('defgh'),
  () => new Response('def'),
  () => new Response('bad!'),
  () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('INVALID_PACK')); } })),
])('rejects bad responses without exposing a partial set (%#)', async invalid => {
  const { store, root, request } = fixture(async url => url === shared.url ? new Response('abc') : invalid());
  await expect(store.install(await store.plan(release), signal)).rejects.toThrow('INVALID_PACK');
  expect(readdirSync(root)).toEqual([]);
  await expect(store.lease(shared)).rejects.toThrow('PACK_MISSING');
  expect(request.mock.calls.length).toBeLessThanOrEqual(2);
});

it('cancels an oversized stream immediately and leaves nothing to load', async () => {
  const cancelled = vi.fn();
  const { store, root } = fixture(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('abcd')); },
    cancel: cancelled,
  })));
  await expect(store.install(await store.plan([firstPack]), signal)).rejects.toThrow('INVALID_PACK');
  expect(cancelled).toHaveBeenCalled();
  expect(readdirSync(root)).toEqual([]);
});

it('aborts the last waiter, cleans partial files and reconciles interrupted staging on restart', async () => {
  const started = Promise.withResolvers<void>();
  const { store, open, root } = fixture(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('a')); started.resolve(); },
  })));
  const abort = new AbortController();
  const work = store.install(await store.plan([firstPack]), abort.signal);
  await started.promise;
  abort.abort();
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  expect(readdirSync(root)).toEqual([]);
  const stage = join(root, `.stage-${randomUUID()}`);
  mkdirSync(stage);
  writeFileSync(join(stage, shared.sha256), 'a');
  expect((await open().plan([firstPack])).missingBytes).toBe(3);
  expect(existsSync(stage)).toBe(false);
});

it('bounds a stalled stream and keeps staging invisible during inspection', async () => {
  const reading = Promise.withResolvers<void>(), timeout = new AbortController();
  const { store, root } = fixture(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('a')); },
    pull() { reading.resolve(); },
  })));
  const plan = await store.plan([firstPack]);
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
  const work = store.install(plan, signal);
  deadline.mockRestore();
  await reading.promise;
  expect((await store.plan([firstPack])).missingBytes).toBe(3);
  await expect(store.lease(shared)).rejects.toThrow('PACK_MISSING');
  timeout.abort(new DOMException('deadline', 'TimeoutError'));
  await expect(work).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(readdirSync(root)).toEqual([]);
});

it.each(['cancelled', 'timed out'])('serves a late waiter after the initiator %s and its deadline passed', async mode => {
  fakeDeadlines();
  const started = Promise.withResolvers<void>(), response = Promise.withResolvers<Response>();
  const { store, request } = fixture(async () => { started.resolve(); return response.promise; });
  const controller = new AbortController();
  const first = store.install(await store.plan([firstPack]), controller.signal);
  await started.promise;
  vi.advanceTimersByTime(110_000);
  const late = store.install(await store.plan([firstPack]), signal);
  if (mode === 'cancelled') controller.abort();
  vi.advanceTimersByTime(11_000);
  await expect(first).rejects.toMatchObject({ name: mode === 'cancelled' ? 'AbortError' : 'TimeoutError' });
  response.resolve(new Response('abc'));
  await expect(late).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
  expect((await store.plan([firstPack])).missingBytes).toBe(0);
});

it('counts queue time for each waiter and caps a shared stream despite new arrivals', async () => {
  fakeDeadlines();
  const reading = Promise.withResolvers<void>(), started = Date.now();
  let cancelledAt: number | undefined;
  const { store, root, request } = fixture(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('a')); },
    pull() { reading.resolve(); },
    cancel() { cancelledAt = Date.now() - started; },
  })));
  const views = await Promise.all([1, 2, 3].map(() => store.plan([firstPack])));
  const first = store.install(views[0]!, signal);
  await reading.promise;
  vi.advanceTimersByTime(110_000);
  const queued = store.install(views[1]!, signal);
  vi.advanceTimersByTime(110_000);
  await expect(first).rejects.toMatchObject({ name: 'TimeoutError' });
  const last = store.install(views[2]!, signal);
  vi.advanceTimersByTime(10_000);
  await expect(queued).rejects.toMatchObject({ name: 'TimeoutError' });
  vi.advanceTimersByTime(10_000);
  await expect(last).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(cancelledAt).toBe(240_000);
  expect(request).toHaveBeenCalledTimes(1);
  expect(readdirSync(root)).toEqual([]);
});

it('checks free space before transfer and before publication', async () => {
  const { store, root, request } = fixture();
  const review = await store.plan([firstPack]);
  const space = await statfs(root);
  const full = await statfs(root);
  full.bavail = 0;
  vi.mocked(statfs).mockResolvedValueOnce(full);
  await expect(store.install(review, signal)).rejects.toThrow('PACK_FULL');
  expect(request).not.toHaveBeenCalled();
  vi.mocked(statfs).mockResolvedValueOnce(space).mockResolvedValueOnce(full);
  await expect(store.install(await store.plan([firstPack]), signal)).rejects.toThrow('PACK_FULL');
  expect(request).toHaveBeenCalledTimes(1);
  expect(readdirSync(root)).toEqual([]);
});

it.each(['ENOSPC', 'EIO'])('preserves a streaming storage failure (%s) for the operation remedy', async code => {
  const { store, root, request } = fixture();
  const view = await store.plan([firstPack]);
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const handle = await fs.open(...args);
    vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('write failed'), { code }));
    return handle;
  });
  await expect(store.install(view, signal)).rejects.toMatchObject({ code });
  expect(request).toHaveBeenCalledOnce();
  expect(readdirSync(root)).toEqual([]);
});

it.each(['request', 'body'])('classifies a failed transport during %s without leaving staging', async phase => {
  const { store, root } = fixture(async () => {
    const failure = Object.assign(new Error('transport error'), { code: 'ECONNRESET' });
    if (phase === 'request') throw failure;
    return new Response(new ReadableStream({ start(controller) { controller.error(failure); } }));
  });
  await expect(store.install(await store.plan([firstPack]), signal)).rejects.toThrow('PACK_DOWNLOAD_FAILED');
  expect(readdirSync(root)).toEqual([]);
});

it('seeds strictly from regular files with the exact release names and digests', async () => {
  const { store, root, source, request } = fixture();
  const path = join(source, shared.name);
  writeFileSync(path, 'bad');
  await expect(store.seed([firstPack], source, signal)).rejects.toThrow('INVALID_PACK');
  writeFileSync(path, 'abc');
  const extra = join(source, 'extra');
  writeFileSync(extra, 'unknown');
  await expect(store.seed([firstPack], source, signal)).rejects.toThrow('INVALID_PACK');
  rmSync(extra);
  const alias = `${source}-alias`;
  linkSync(path, alias);
  await expect(store.seed([firstPack], source, signal)).rejects.toThrow('INVALID_PACK');
  rmSync(alias);
  symlinkSync(source, alias, 'junction');
  await expect(store.seed([firstPack], alias, signal)).rejects.toThrow('INVALID_PACK');
  await store.seed([firstPack], source, signal);
  expect((await store.plan([firstPack])).missingBytes).toBe(0);
  expect(readdirSync(root)).toHaveLength(1);
  expect(request).not.toHaveBeenCalled();
});

it('refuses hard links, redirected storage and unexpected files on disk', async () => {
  const { store, open, root, installed, source } = fixture();
  await store.install(await store.plan([firstPack]), signal);
  const alias = join(source, 'alias');
  linkSync(installed(), alias);
  await expect(store.lease(shared)).rejects.toThrow('INVALID_PACK');
  rmSync(alias);
  writeFileSync(join(root, 'unknown'), 'do not delete');
  await expect(store.plan([firstPack])).rejects.toThrow('INVALID_PACK');
  expect(existsSync(join(root, 'unknown'))).toBe(true);
  rmSync(root, { recursive: true });
  symlinkSync(source, root, 'junction');
  await expect(open().plan(release)).rejects.toThrow('INVALID_PACK');
});

it('never falls back to the network if an offline seed directory is missing', async () => {
  const { store, request } = fixture();
  await expect(store.seed([firstPack], undefined as unknown as string, signal)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

it('shares a transfer across overlapping approvals without sending a second request for the shared file', async () => {
  const started = Promise.withResolvers<void>(), releaseFirst = Promise.withResolvers<void>();
  const { store, request } = fixture(async url => {
    if (url === shared.url) {
      started.resolve();
      await releaseFirst.promise;
      return new Response('abc');
    }
    return new Response('defg');
  });
  const a = await store.plan([firstPack]), b = await store.plan([otherPack]);
  const first = store.install(a, signal);
  await started.promise;
  const secondInstall = store.install(b, signal);
  await expect(store.remove(shared)).rejects.toThrow('PACK_BUSY');
  expect(request).toHaveBeenCalledTimes(1);
  releaseFirst.resolve();
  await Promise.all([first, secondInstall]);
  expect(request.mock.calls.map(([url]) => url)).toEqual([shared.url, second.url]);
  expect((await store.plan(release)).missingBytes).toBe(0);
});

it.each(['smaller', 'larger'])('keeps only the shared download when the %s plan cancels', async which => {
  const smaller = which === 'smaller';
  const started = Promise.withResolvers<void>(), response = Promise.withResolvers<Response>();
  let initial = true;
  const { store, request } = fixture(async (url, init) => {
    if (url !== shared.url) return new Response('defg');
    if (!initial) return new Response('abc');
    initial = false;
    init!.signal!.addEventListener('abort', () => response.reject(init!.signal!.reason), { once: true });
    started.resolve();
    return response.promise;
  });
  const small = await store.plan([firstPack]), large = await store.plan(release);
  const controller = new AbortController();
  const cancelled = store.install(smaller ? small : large, controller.signal);
  await started.promise;
  const survivor = store.install(smaller ? large : small, signal);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  response.resolve(new Response('abc'));
  await survivor;
  expect(request.mock.calls.map(([url]) => url)).toEqual(smaller ? [shared.url, second.url] : [shared.url]);
  expect((await store.plan(release)).missingBytes).toBe(smaller ? 0 : 4);
});

it('cleans staging when the last overlapping waiter cancels a shared stream', async () => {
  const reading = Promise.withResolvers<void>();
  const { store, request, root } = fixture(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('a')); },
    pull() { reading.resolve(); },
  })));
  const small = await store.plan([firstPack]), large = await store.plan(release);
  const first = new AbortController(), last = new AbortController();
  const work = store.install(small, first.signal);
  await reading.promise;
  const other = store.install(large, last.signal);
  first.abort();
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  last.abort();
  await expect(other).rejects.toMatchObject({ name: 'AbortError' });
  expect(readdirSync(root)).toEqual([]);
  expect(request).toHaveBeenCalledTimes(1);
});

it('shares verified staged bytes without publishing them if an unshared download fails', async () => {
  const started = Promise.withResolvers<void>(), response = Promise.withResolvers<Response>();
  const { store, request, root } = fixture(async url => {
    if (url === shared.url) return new Response('abc');
    started.resolve();
    return response.promise;
  });
  const large = await store.plan(release), small = await store.plan([firstPack]);
  const first = store.install(large, signal);
  await started.promise;
  const other = store.install(small, signal);
  await expect(store.lease(shared)).rejects.toThrow('PACK_MISSING');
  const remaining = await statfs(root);
  remaining.bavail = 64 * 1024 ** 2 / remaining.bsize;
  vi.mocked(statfs).mockResolvedValueOnce(remaining);
  response.resolve(new Response('bad!'));
  await expect(first).rejects.toThrow('INVALID_PACK');
  await other;
  expect(request.mock.calls.map(([url]) => url)).toEqual([shared.url, second.url]);
  expect((await store.plan(release)).missingBytes).toBe(4);
});

it('shares a failed transfer without retrying or publishing an incomplete set', async () => {
  const started = Promise.withResolvers<void>(), response = Promise.withResolvers<void>();
  const { store, request, root } = fixture(async () => {
    started.resolve();
    await response.promise;
    return new Response('bad');
  });
  const small = await store.plan([firstPack]), large = await store.plan(release);
  const first = store.install(small, signal);
  await started.promise;
  const other = store.install(large, signal);
  response.resolve();
  await Promise.all([first, other].map(work => expect(work).rejects.toThrow('INVALID_PACK')));
  expect(request).toHaveBeenCalledTimes(1);
  expect(readdirSync(root)).toEqual([]);
});

it('rejects an old review even if another installation could reduce the transfer', async () => {
  const { store, request } = fixture();
  const waiting = await store.plan(release);
  await store.install(await store.plan([firstPack]), signal);
  await expect(store.install(waiting, signal)).rejects.toThrow('PACK_REVIEW_CHANGED');
  expect(request).toHaveBeenCalledTimes(1);
});

it('cancels queued work promptly without interrupting the active transfer', async () => {
  const started = Promise.withResolvers<void>(), response = Promise.withResolvers<Response>();
  const { store, request } = fixture(async () => { started.resolve(); return response.promise; });
  const a = await store.plan([firstPack]), b = await store.plan([otherPack]);
  const first = store.install(a, signal);
  await started.promise;
  const abort = new AbortController();
  const pending = store.install(b, abort.signal);
  abort.abort();
  const winner = await Promise.race([pending.catch((err: unknown) => err), new Promise(resolve => setImmediate(resolve))]);
  response.resolve(new Response('abc'));
  await first;
  expect(winner).toMatchObject({ name: 'AbortError' });
  expect(request).toHaveBeenCalledTimes(1);
});

it('honors cancellation during a no-download recheck', async () => {
  const { store, request } = fixture();
  const view = await store.plan([]);
  const abort = new AbortController();
  const work = store.install(view, abort.signal);
  queueMicrotask(() => abort.abort());
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  expect(request).not.toHaveBeenCalled();
});

it('limits waiters and distinct queued jobs before they can start network work', async () => {
  const started = Promise.withResolvers<void>(), response = Promise.withResolvers<Response>();
  const { store, source, request } = fixture(async () => { started.resolve(); return response.promise; });
  writeFileSync(join(source, shared.name), 'abc');
  const views = await Promise.all(Array.from({ length: 9 }, () => store.plan([firstPack])));
  const pending = views.slice(0, 8).map(view => store.install(view, signal));
  await started.promise;
  await expect(store.install(views[8]!, signal)).rejects.toThrow('PACK_BUSY');
  const seeds = Array.from({ length: 7 }, () => store.seed([firstPack], source, signal));
  await expect(store.seed([firstPack], source, signal)).rejects.toThrow('PACK_BUSY');
  response.resolve(new Response('abc'));
  await Promise.all([...pending, ...seeds]);
  expect(request).toHaveBeenCalledTimes(1);
});

it('stops immediately on a digest mismatch, without requesting later files', async () => {
  const { store, request } = fixture(async () => new Response('bad'));
  await expect(store.install(await store.plan(release), signal)).rejects.toThrow('INVALID_PACK');
  expect(request).toHaveBeenCalledTimes(1);
});

it('rejects ambiguous catalog identities and duplicate pack choices', async () => {
  const { root, request, store } = fixture();
  expect(() => packStore(root, request, [firstPack, { ...firstPack }])).toThrow('INVALID_PACK');
  const conflicting: Pack = { ...otherPack, files: [file('other.json', 'abc')] };
  expect(() => packStore(root, request, [firstPack, conflicting])).toThrow('INVALID_PACK');
  await expect(store.plan([firstPack, firstPack])).rejects.toThrow('INVALID_PACK');
  const files = Array.from({ length: 129 }, (_, i) => file(`fixture-${i}.json`, String(i)));
  expect(() => packStore(root, request, [{ ...firstPack, files }])).toThrow('INVALID_PACK');
});

it('bounds the proposed payload and permits explicit removal from an oversized on-disk cache', async () => {
  const { store, root, source, installed, request } = fixture();
  const files = Array.from({ length: 9 }, (_, i) => {
    const name = `tree-sitter-fixture-${i}.wasm`;
    return { name, source: '@vscode/tree-sitter-wasm', revision: '0.3.1', license: 'MIT',
      url: `https://cdn.jsdelivr.net/npm/@vscode/tree-sitter-wasm@0.3.1/wasm/${name}`,
      bytes: 8 * 1024 * 1024, sha256: hash('sha256', name) };
  });
  const packs = [{ ...firstPack, files }];
  await expect(packStore(root, request, packs).plan(packs)).rejects.toThrow('PACK_FULL');
  expect(request).not.toHaveBeenCalled();
  await store.install(await store.plan([firstPack]), signal);
  truncateSync(installed(), 64 * 1024 * 1024 + 1);
  await expect(store.plan(release)).rejects.toThrow('PACK_FULL');
  const alias = join(source, 'alias');
  linkSync(installed(), alias);
  await expect(store.remove(shared)).rejects.toThrow('INVALID_PACK');
  rmSync(alias);
  await store.remove(shared);
  expect(readdirSync(root)).toEqual([]);
  expect((await store.plan(release)).missingBytes).toBe(7);
  expect(request).toHaveBeenCalledTimes(1);
});

it('excludes overlapping mutations and reads until idle removal finishes', async () => {
  const { store, source, request } = fixture();
  const view = await store.plan(release);
  const removal = store.remove(shared);
  const attempts = [store.install(view, signal), store.seed([firstPack], source, signal), store.lease(shared)];
  await Promise.all(attempts.map(attempt => expect(attempt).rejects.toThrow('PACK_BUSY')));
  await removal;
  expect(request).not.toHaveBeenCalled();
});

it('rejects a linked store, then allows a fresh review after local repair', async () => {
  const { store, root, source } = fixture();
  symlinkSync(source, root, 'junction');
  await expect(store.plan(release)).rejects.toThrow('INVALID_PACK');
  rmSync(root);
  expect((await store.plan(release)).missingBytes).toBe(7);
});
