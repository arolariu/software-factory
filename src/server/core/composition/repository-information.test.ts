import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import { pairedRepositories } from './repository-parity.test-helper.js';
import { openCredentialVault } from '../../slices/identity/credentials.js';
import { createRegistry } from '../../slices/identity/github-hosts.js';
import { connectedFixture } from '../../slices/repo-connectors/local-git/fixtures.test-helper.js';
import { createLocalSelections } from '../../slices/repo-connectors/module.js';
import { createConfiguredPortal } from './portal.js';
import { legacySchemaText } from '../../slices/repository-information/legacy.js';
import { cpuFixture, invalidTokenBatch, syntheticEmbedding, syntheticEncoder } from '../../slices/repository-information/encoder.test-helper.js';
import { validateSnapshot } from '../../slices/repository-information/snapshot.js';

vi.setConfig({ testTimeout: 300_000 });

it.each(['classic', 'github'] as const)('reports the failed adoption command before offering verification again on %s', async connector => {
  const embedding = syntheticEmbedding();
  const pair = await pairedRepositories(new Map([['README.md', '# Reviewed']]), embedding);
  const { module, owner, id, review, index, republishExternally, costs } = pair[connector];
  await index();
  const head = republishExternally();
  const adopt = async (requestId: string) => module.start(owner, id, { ...await review(requestId), action: 'adopt' });
  vi.spyOn(embedding, 'open').mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
  expect(await adopt('failed')).toMatchObject({ reason: 'MODEL_UNAVAILABLE', head });
  expect(costs()).toMatchObject({ pushes: 0, mutations: 0, updates: 0 });
  expect((await module.status(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  expect((await module.recheck(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  expect(await adopt('retry')).toMatchObject({ state: 'current', reason: null, head });
  expect(costs()).toMatchObject({ pushes: 0, mutations: 0, updates: 0 });
});

it('reports the declaration token limit without publishing partial vectors on either connector', async () => {
  const encoder = syntheticEncoder();
  encoder.budget.countTokens = text => text === 'Ready(value)' ? 513 : 3;
  const pair = await pairedRepositories(new Map([
    ['README.md', '# Introduction'], ['view.js', 'export function Ready(value) { return value; }'],
  ]), syntheticEmbedding(encoder));
  for (const { module, id, owner, review, costs } of [pair.classic, pair.github]) {
    const expected = {
      reason: 'LIMIT_EXCEEDED', head: null,
      limit: { resource: 'Declaration signature', actual: 513, maximum: 512, unit: 'tokens' },
    };
    expect(await module.start(owner, id, await review('oversized'))).toMatchObject(expected);
    expect(await module.status(owner, id)).toMatchObject({ ...expected, phase: 'idle', operationId: null });
    expect(costs()).toMatchObject({ pushes: 0, mutations: 0, updates: 0 });
  }
});

it.each(['classic', 'github'] as const)('does not dispatch after cancellation or a failed native batch on %s', async connector => {
  const localEmbedding = await cpuFixture();
  const embedding = { ...localEmbedding };
  const pair = await pairedRepositories(new Map([['README.md', '# First']]), embedding);
  const { module, id, owner, costs, head, index, review } = pair[connector];
  await index();
  const before = head();
  pair.edit(new Map([['README.md', '# Second\n'.repeat(17)]]));
  const phases: string[] = [];
  const openings: AbortSignal[] = [];
  embedding.open = async signal => {
    openings.push(signal);
    phases.push((await module.status(owner, id)).phase);
    return localEmbedding.open(signal);
  };
  for (const reason of ['CANCELLED', 'MODEL_UNAVAILABLE']) {
    const command = await review(reason);
    const pending = Promise.withResolvers<() => void>();
    const send = Worker.prototype.postMessage;
    using dispatch = vi.spyOn(Worker.prototype, 'postMessage');
    // Hold the first native request until cancellation, or force a real inference failure.
    dispatch.mockImplementationOnce(function(this: Worker, batch) {
      pending.resolve(() => send.call(this, reason === 'CANCELLED' ? batch : invalidTokenBatch));
    });
    const result = module.start(owner, id, command);
    const release = await Promise.race([pending.promise, result.then(() => { throw new Error('No native batch'); })]);
    try {
      expect(await module.status(owner, id)).toMatchObject({ phase: 'embedding', operationId: reason });
      if (reason === 'CANCELLED') await module.cancel(owner, id, command.requestId);
    } finally {
      release();
    }
    expect(await result).toMatchObject({ state: 'stale', reason, head: before });
    expect(openings.at(-1)?.aborted).toBe(reason === 'CANCELLED');
    expect(dispatch.mock.calls.length).toBe(1);
    expect(costs()).toMatchObject({ pushes: 0, mutations: 0, updates: 0, reads: [1] });
    expect(head()).toBe(before);
    await expect(module.start(owner, id, command)).rejects.toThrow();
    expect(await module.status(owner, id)).toMatchObject({
      state: 'stale', phase: 'idle', operationId: null, head: before, reason,
    });
  }
  expect(await module.start(owner, id, await review('fresh'))).toMatchObject({ state: 'current', reason: null });
  expect((await module.status(owner, id)).reason).toBeNull();
  const { pushes, mutations, updates } = costs();
  expect(pushes + mutations + updates).toBe(1);
  expect(head()).not.toBe(before);
  expect(phases).toEqual(['embedding', 'embedding', 'embedding']);
});

it('publishes and refreshes over 10 MiB and 1,000 changed shards through both configured connectors', async () => {
  const corpus = (revision: number) => new Map(Array.from({ length: 1001 }, (_, i) =>
    [`docs/${i}.md`, `# Guide ${i} edition ${revision}\n${'# Section\n'.repeat(18)}`]));
  const encoder = syntheticEncoder(8);
  const encode = vi.spyOn(encoder, 'encode');
  const pair = await pairedRepositories(new Map([...corpus(1), ['README.md', '# First'], ['empty.md', ' ']]),
    syntheticEmbedding(encoder));
  const previous = new Map<string, string>();
  const digests = new Map<string, string[]>();
  for (const phase of ['cold', 'unchanged', 'edit', 'large']) {
    if (phase === 'edit') pair.edit(new Map([['README.md', '# Second']]));
    if (phase === 'large') pair.edit(corpus(2));
    for (const adapter of [pair.classic, pair.github]) {
      const { module, id, owner, costs } = adapter;
      const github = adapter === pair.github;
      const prior = previous.get(id);
      const command = await adapter.review(phase);
      let polls = 0;
      pair.duringRead(async () => {
        const before = costs();
        for (let i = 0; i < 3; i++) {
          expect((await module.status(owner, id)).operationId).toBe(phase);
          polls++;
        }
        expect(costs()).toEqual(before);
      });
      encode.mockClear();
      const result = await module.start(owner, id, command);
      pair.duringRead();
      expect(result).toMatchObject({ state: 'current', reason: null, counts: { files: 1002, skipped: 1 } });
      const cost = costs();
      const pack = phase === 'large' || phase === 'cold';
      const reads = phase === 'unchanged' ? [] : [phase === 'cold' ? 1003 : phase === 'edit' ? 1 : 1001];
      expect(cost.reads).toEqual(reads);
      expect(encode).toHaveBeenCalledTimes(phase === 'cold' ? 1002 : phase === 'large' ? 1001 : phase === 'edit' ? 1 : 0);
      expect(polls).toBe(reads.length * 3);
      expect(cost).toMatchObject({ blobGets: 0, individual: 0, pushes: Number(github && pack),
        mutations: Number(github && phase === 'edit'), updates: Number(!github && phase !== 'unchanged') });
      if (!github) expect(cost).toMatchObject({ networkCalls: 0, transfers: 0 });
      else expect(cost.networkCalls).toBeLessThan(50);
      expect(result.head).toBe(adapter.head());
      if (phase === 'unchanged') expect(result.head).toBe(prior);
      else expect(adapter.parents()).toBe(prior ?? '');
      previous.set(id, result.head!);
      const tree = await adapter.readTree(result.head!);
      const { manifest } = validateSnapshot(tree);
      expect(manifest.source).toEqual(command.expectedSource);
      expect(manifest.indexMetadata.shards.reduce((sum, item) => sum + item.bytes, 0)).toBeGreaterThan(10 * 1024 ** 2);
      const shards = manifest.indexMetadata.shards.map(item => item.digest);
      const before = digests.get(id);
      expect(shards.filter((value, i) => value !== before?.[i])).toHaveLength(
        phase === 'cold' ? 1002 : phase === 'large' ? 1001 : phase === 'edit' ? 1 : 0);
      digests.set(id, shards);
    }
    const classic = digests.get(pair.classic.id)!;
    expect(digests.get(pair.github.id)!.every((value, i) => value === classic[i])).toBe(true);
  }
});

it.each(['classic', 'github'] as const)('recovers a lost %s update after restart without redispatch', async connector => {
  const pair = await pairedRepositories(new Map([['README.md', '# First']]));
  const adapter = pair[connector];
  const { module, id, owner, costs } = adapter;
  await adapter.index();
  pair.edit(new Map([['README.md', '# Second']]));
  const cancel = await adapter.review('cancel');
  pair.duringRead(async () => { await module.cancel(owner, id, cancel.requestId); });
  expect((await module.start(owner, id, cancel)).reason).toBe('CANCELLED');
  pair.duringRead();
  expect(adapter.head()).toBe(cancel.expectedHead);
  expect(costs()).toMatchObject({ pushes: 0, mutations: 0, updates: 0 });
  const moved = await adapter.review('moved');
  pair.duringRead(async () => { pair.edit(new Map([['README.md', '# Third']])); });
  expect((await module.start(owner, id, moved)).reason).toBe('SOURCE_CHANGED');
  pair.duringRead();
  expect(adapter.head()).toBe(moved.expectedHead);
  expect(costs()).toMatchObject({ pushes: 0, mutations: 0, updates: 0 });
  const command = await adapter.review('update');
  pair.loseReply();
  expect((await module.start(owner, id, command)).reason).toBe('UNVERIFIED');
  const actualHead = adapter.head();
  expect(actualHead !== command.expectedHead).toBe(true);
  const restarted = await pair.restart();
  expect((await restarted.start(owner, id, command)).reason).toBe('UNVERIFIED');
  const rechecked = await restarted.recheck(owner, id);
  expect(rechecked).toMatchObject({ state: 'current', head: actualHead });
  expect((await restarted.start(owner, id, command)).head).toBe(actualHead);
  const { mutations, updates, pushes } = costs();
  expect(mutations + updates + pushes).toBe(1);
});

it('preserves the trusted GitHub head without dispatch after write permission loss', async () => {
  const pair = await pairedRepositories(new Map([['README.md', '# First']]));
  const { module, id, owner, review, costs, head } = pair.github;
  await pair.github.index();
  pair.edit(new Map([['README.md', '# Next']]));
  const command = await review('lost');
  pair.duringRead(async () => { pair.forbidWrite(); });
  expect(await module.start(owner, id, command)).toMatchObject({ state: 'stale', reason: 'ACCESS_DENIED' });
  expect(head()).toBe(command.expectedHead);
  expect(costs()).toMatchObject({ pushes: 0, mutations: 0 });
});

it.each([
  ['revoked write access', 'identity', { permissions: { push: false } }, true],
  ['changed default branch', 'identity', { default_branch: 'release/next' }, true],
  ['unchanged metadata', 'identity', { permissions: { push: true }, default_branch: 'reviewed' }, false],
  ['unknown metadata', 'identity', {}, false],
  ['unreported write access', 'ref', { default_branch: 'reviewed' }, false],
] as const)('compares only confirmed GitHub fields (%s) before a %s timeout', async (_, timeout, metadata, changed) => {
  const pair = await pairedRepositories(new Map([['README.md', '# Reviewed']]));
  const { module, owner, id, review, costs } = pair.github;
  const command = await review('approved');
  const plan = await module.plan(owner, id, command);
  if ('reason' in plan) throw new Error(plan.reason);
  const entered = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<Response>();
  const repo = '/repos/fixture/catalog';
  const probes = [repo, '/user'];
  if (timeout === 'ref') probes.push(`${repo}/git/ref/heads/reviewed`);
  pair.respondOnce(repo, async () => Response.json({ id: 91, ...metadata }));
  pair.respondOnce(probes.at(-1)!, () => { entered.resolve(); return stalled.promise; });
  const before = pair.paths.length;
  const checking = module.status(owner, id);
  await Promise.race([entered.promise, checking.then(() => { throw new Error('Missing GitHub probe'); })]);
  try {
    expect(pair.paths.slice(before)).toEqual(probes);
    const page = module.discover(owner, id, new AbortController().signal, { fingerprint: command.discovery, offset: 0 });
    if (changed) await expect(page).rejects.toThrow('ACTION_UNAVAILABLE');
    else await expect(page).resolves.toMatchObject({ fingerprint: command.discovery });
  } finally {
    stalled.reject(new DOMException('unavailable', 'TimeoutError'));
    await expect(checking).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  }
  const start = () => module.start(owner, id, { ...command, planDigest: plan.digest });
  if (timeout === 'ref') {
    pair.respondOnce(repo, async () => Response.json({ id: 91, ...metadata }));
    await expect(start()).rejects.toThrow('ACCESS_DENIED');
  }
  if (changed) await expect(start()).rejects.toThrow('ACTION_UNAVAILABLE');
  else await expect(start()).resolves.toMatchObject({ state: 'current' });
  expect(costs().pushes).toBe(changed ? 0 : 1);
});

it('revokes the cache and reports a denied repository probe but preserves access on rate limiting', async () => {
  const pair = await pairedRepositories(new Map([['README.md', '# First']]));
  const { module, owner, id, review } = pair.github;
  await review('probe');
  const repo = '/repos/fixture/catalog';
  pair.respondOnce(repo, async () => Response.json({}, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }));
  await expect(module.status(owner, id)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  expect(pair.cacheStatus().state).toBe('ready');
  pair.respondOnce(repo, async () => Response.json({}, { status: 403 }));
  await expect(module.status(owner, id)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(() => pair.cacheStatus()).toThrow('ACCESS_DENIED');
});

it('requires renewed access after observing a replacement GitHub repository even if the original returns', async () => {
  const pair = await pairedRepositories(new Map([['README.md', '# First']]));
  const { module, owner, id, review, costs } = pair.github;
  const command = await review('replacement');
  const plan = await module.plan(owner, id, command);
  if ('reason' in plan) throw new Error(plan.reason);
  pair.respondOnce('/repos/fixture/catalog', async () => Response.json({ id: 92, permissions: { push: true } }));
  await expect(module.status(owner, id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(() => pair.cacheStatus()).toThrow('ACCESS_DENIED');
  await expect(module.start(owner, id, { ...command, planDigest: plan.digest })).rejects.toThrow('ACCESS_DENIED');
  expect(costs().pushes).toBe(0);
});

it('preserves a GitHub review when a different repository disconnects', async () => {
  const pair = await pairedRepositories(new Map([['README.md', '# First']]));
  const { module, owner, id, review } = pair.github;
  const command = await review('unchanged');
  pair.disconnectClassic();
  await expect(module.start(owner, id, command)).resolves.toMatchObject({ state: 'current' });
});

it('retires pending reviews and staged retries on Classic disconnect', async () => {
  const pair = await pairedRepositories(new Map([['README.md', '# First']]));
  const clear = vi.spyOn(pair.classic.module, 'clearRetry');
  const command = await pair.classic.review('disconnect');
  pair.disconnectClassic();
  const { module, owner, id } = pair.classic;
  await expect(module.start(owner, id, command)).rejects.toThrow();
  expect(clear).toHaveBeenCalledOnce();
  expect(pair.classic.costs().updates).toBe(0);
});

it('distinguishes committed approved C# overloads without inferring calls on both configured connectors', async () => {
  const pair = await pairedRepositories(new Map([
    ['Api.cs', 'namespace Catalog; static class Api { public static void Run(string s) {} public static void Run(int i) {} }'],
    ['Client.cs', `using Alias = Catalog.Api;
      class View { string Name() => nameof(Show); void Show(dynamic x) { Alias.Run(42); Alias.Run(x); } }`],
    ['conditional/Feature.cs', 'class Feature { void Run() {\n#if FEATURE\nRun();\n#endif\n} }'],
    ['omit/privatecanary.cs', 'namespace Catalog; static class Api { public static void Run(int n) {} }'],
    ['Catalog.csproj', '<Project><Target Name="Build"><Error Text="never evaluate"/></Target></Project>'],
  ]));
  const snapshots = [];
  for (const { module, owner, id, index } of [pair.classic, pair.github]) {
    const review = await module.discover(owner, id, new AbortController().signal);
    const result = await index(review.groups.filter(g => ['.', 'conditional'].includes(g.directory)).map(g => g.position));
    const api = result.records.find(f => f.file.path === 'Api.cs')!;
    const client = result.records.find(f => f.file.path === 'Client.cs')!;
    expect(api.records.slice(-2)).toMatchObject([
      { signature: 'Catalog.Api.Run(s: string)' }, { signature: 'Catalog.Api.Run(i: int)' },
    ]);
    expect(client.edges.map(e => e.kind)).toEqual(['defines', 'defines', 'defines']);
    const feature = result.records.find(f => f.file.path === 'conditional/Feature.cs')!;
    expect(feature.edges.map(e => e.kind)).toEqual(['defines', 'defines']);
    expect(JSON.stringify(result.records)).not.toMatch(/privatecanary|Alias\.Run|never evaluate/u);
    expect(result.individual).toBe(0);
    expect(result.blobGets).toBe(0);
    snapshots.push(result.records);
  }
  expect(snapshots[0]).toEqual(snapshots[1]);
});

it('keeps committed approved TypeScript overloads and only explicit imports on both configured connectors', async () => {
  const pair = await pairedRepositories(new Map([
    ['api.ts', `export function run(n: string): string;
      export function run(n: number): number;
      export function run(n: string | number) { return n; }`],
    ['bridge.ts', 'export { run as render } from "./api.ts";'],
    ['client.tsx', `import { render as show } from "./bridge.ts";
      import { hidden } from "./omit/privatecanary.ts";
      export function View(x: any) { hidden(); return <b>{show(42)}{show(x)}</b>; }`],
    ['omit/privatecanary.ts', 'export function hidden() {}'],
  ]));
  const snapshots = [];
  for (const { module, owner, id, index } of [pair.classic, pair.github]) {
    const review = await module.discover(owner, id, new AbortController().signal);
    const result = await index(review.groups.filter(g => g.directory === '.').map(g => g.position));
    const api = result.records.find(f => f.file.path === 'api.ts')!;
    const client = result.records.find(f => f.file.path === 'client.tsx')!;
    expect(api.records).toMatchObject([
      { signature: 'run(n: string)' }, { signature: 'run(n: number)' }, { signature: 'run(n: string | number)' },
    ]);
    expect(client.edges.map(e => e.kind)).toEqual(['defines', 'import']);
    expect(JSON.stringify(result.records)).not.toMatch(/privatecanary|hidden/u);
    expect(result.individual).toBe(0);
    expect(result.blobGets).toBe(0);
    snapshots.push(result.records);
  }
  expect(snapshots[0]).toEqual(snapshots[1]);
});

it('publishes the same multilingual profile inputs and scoped structural facts on both configured connectors', async () => {
  const pair = await pairedRepositories(new Map([['README.md', '# Café 🚀\n测量测量 [File](A.java) [Other](omit/secretly.md)'],
    ['A.java', 'class A {}'], ['B.py', 'class B: pass'], ['c.go', 'package c\nfunc Read() {}'],
    ['d.rs', 'pub fn read() {}'], ['e.js', 'import "./f.ts"; export class E {}'], ['f.ts', 'export class F {}'],
    ['g.tsx', 'export function View() { return <div/>; }'], ['H.cs', 'class H {}'],
    ['omit/secretly.md', '# Unselected'], ['.gitignore', 'ignored.js'], ['ignored.js', 'class Ignored {}']]));
  const results = [];
  for (const { module, owner, id, index } of [pair.classic, pair.github]) {
    const review = await module.discover(owner, id, new AbortController().signal);
    const root = review.groups.filter(g => g.directory === '.');
    expect(root.map(g => g.format)).toEqual(['csharp', 'go', 'java', 'javascript', 'markdown', 'python', 'rust', 'tsx', 'typescript']);
    const { records } = await index(root.map(g => g.position));
    expect((await module.status(owner, id)).counts).toMatchObject({ files: 9, symbols: 8, references: 2, coverage: { resolved: 2 } });
    expect(JSON.stringify(records)).not.toMatch(/secretly|Unselected|Ignored/iu);
    results.push(records);
  }
  expect(results[0]).toEqual(results[1]);
});

it('requires the connector’s own reviewed inventory and publishes only selected groups on both connectors', async () => {
  const pair = await pairedRepositories(new Map([['README.md', '# Root'], ['資料/章.md', '# Guide'],
    ['資料/inner/x.md', '# Guide'], ['資料/api.ts', 'export class Api {}'], ['vendor/denied.md', 'denied']]));
  const reviews = [];
  for (const { module, owner, id } of [pair.classic, pair.github]) {
    const review = await module.discover(owner, id, new AbortController().signal);
    expect(review.groups.map(g => [g.directory, g.format, g.approved])).toEqual([
      ['.', 'markdown', false], ['資料', 'markdown', false], ['資料', 'typescript', false], ['資料/inner', 'markdown', false],
    ]);
    reviews.push(review);
  }
  for (const [i, adapter] of [pair.classic, pair.github].entries()) {
    const { module, owner, id } = adapter;
    const review = reviews[i]!;
    const command = { action: 'index' as const, requestId: 'bad', generation: review.generation,
      expectedHead: review.head, expectedSource: review.source, selected: [1], discovery: review.fingerprint };
    await expect(module.start(owner, id, { ...command, discovery: reviews[1 - i]!.fingerprint })).rejects.toThrow();
    await expect(module.start(owner, id, { ...command, selected: [1, 1] })).rejects.toThrow();
    const result = await adapter.index([1]);
    expect(result.records.map(f => f.file.path)).toEqual(['資料/章.md']);
  }
});

it.each([
  [1, 4_194_305, { resource: 'Index shard', actual: 4_194_305, maximum: 4_194_304 }],
  [16, 4_194_304, { resource: 'Index', actual: 67_108_868, maximum: 67_108_864 }],
  [17, 4_194_304, { resource: 'Index', actual: 71_303_172, maximum: 67_108_864 }],
] as const)('reports %i oversized index entries of %i bytes before reading any blobs on either connector', async (count, size, limit) => {
  const pair = await pairedRepositories(new Map([['README.md', '# Reviewed']]));
  const { head, batches } = pair.informationHead(count, size);
  const expected = { state: 'blocked', reason: 'LIMIT_EXCEEDED', limit: { ...limit, unit: 'bytes' }, head };
  for (const { module, owner, id } of [pair.classic, pair.github]) {
    const status = await module.status(owner, id);
    expect(status).toMatchObject(expected);
    const review = await module.discover(owner, id, new AbortController().signal);
    const result = await module.start(owner, id, { generation: status.generation, action: 'adopt',
      requestId: 'oversized', expectedHead: head, expectedSource: status.source!, discovery: review.fingerprint, selected: [0] });
    expect(result).toMatchObject(expected);
  }
  expect(batches()).toBe(0);
  expect(pair.cacheStatus().state).toBe('ready');
});

it('keeps the v1 metadata allowance above 64 MiB without allowing adoption of an untrusted head', async () => {
  const pair = await pairedRepositories(new Map([['README.md', '# Reviewed']]));
  const { head } = pair.informationHead(16, 4_194_304, legacySchemaText);
  const { module, owner, id } = pair.classic;
  expect(await module.status(owner, id)).toMatchObject({ state: 'blocked', reason: 'INCOMPATIBLE', head });
});

it('uses committed default and configured target, not working HEAD', async () => {
  const files = new Map([['README.md', '# Reviewed\n'], ['.gitignore', 'docs/private.md\n'],
    ['docs/private.md', '# Ignored'], ['src/example.ts', 'export function reviewed() {}']]);
  for (let i = 0; i < 1024; i++) files.set(`docs/guide-${i}.md`, `# Guide ${i}\n\nConfigure operation ${i}.\n`);
  const pair = await pairedRepositories(files);
  const classic = await pair.classic.index();
  const github = await pair.github.index();
  expect(classic.records).toEqual(github.records);
  expect(classic.records).toHaveLength(1026);
  expect(classic.records[0]!.records[0]!.title).toBe('Reviewed');
  expect(classic.networkCalls).toBe(0);
  expect(github.blobGets).toBe(0);
  for (const result of [classic, github]) {
    expect(result.gitProcesses).toBeLessThan(100);
    expect(result.batches).toBe(4);
    expect(result.individual).toBe(0);
  }
  expect(github.networkCalls).toBeLessThan(40);
  expect(github.sourceGets).toBeGreaterThan(0);
  expect(github.sourceGets).toBeLessThanOrEqual(4);
  expect(pair.git('branch', '--show-current')).toBe('main');
  expect(pair.git('status', '--porcelain')).toBe('M README.md');
  pair.deny();
  const { module, owner, id } = pair.github;
  await expect(module.status(owner, id)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});

it('does not fall through to blob requests if a ready GitHub copy becomes unsafe', async () => {
  const { github, repositoriesRoot, paths, cacheStatus } = await pairedRepositories(new Map([['README.md', '# Reviewed']]));
  const dir = join(repositoriesRoot, readdirSync(repositoriesRoot)[0]!);
  writeFileSync(join(dir, 'objects', 'info', 'alternates'), 'untrusted');
  const { module, owner, id } = github;
  await expect(module.discover(owner, id, new AbortController().signal)).rejects.toThrow('CACHE_UNAVAILABLE');
  expect(paths.some(path => /\/git\/(?:blobs|trees)\//u.test(path))).toBe(false);
  expect(cacheStatus().state).toBe('failed');
});

it('indexes, detects drift and refreshes committed sections through the configured Classic Git portal', async () => {
  const { db, data, root, git, owner, connector, binding, connectionId: id } = await connectedFixture();
  const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'fixture' }]);
  const repositoriesRoot = join(data, 'repositories');
  const portal = createConfiguredPortal(db, { origin: 'https://factory.example', registry, repositoriesRoot, embedding: syntheticEmbedding(),
    localSelections: createLocalSelections(db, data) }, openCredentialVault(join(data, 'vault.sqlite'), randomBytes(32)),
  randomBytes(32), vi.fn(async () => { throw new Error('offline'); }));
  const service = portal.portal.slices.repositoryInformation!;
  async function index(requestId: string) {
    const status = await service.discover(owner, id, new AbortController().signal);
    return service.start(owner, id, { requestId, action: status.head ? 'reindex' : 'index',
      discovery: status.fingerprint, selected: [0], generation: status.generation, expectedSource: status.source, expectedHead: status.head });
  }
  try {
    portal.start();
    expect(() => portal.portal.slices.githubCache!.status(owner, id)).toThrow('ACCESS_DENIED');
    expect((await index('first')).state).toBe('current');
    const text = '# Glossary\r\nNew evidence: scopedApproval.\r\n';
    writeFileSync(join(root, 'README.md'), text);
    git('add', 'README.md');
    git('commit', '-qm', 'new revision');
    const newTip = git('rev-parse', 'HEAD');
    const blob = git('rev-parse', 'HEAD:README.md');
    writeFileSync(join(root, 'README.md'), 'working tree canary');
    expect((await service.status(owner, id)).state).toBe('stale');
    const after = await index('refresh');
    expect(after.audit?.source.commit).toBe(newTip);
    const { files } = validateSnapshot(await connector.informationPublication(binding).readTree(after.head!));
    expect(files).toMatchObject([{ file: { path: 'README.md', blob }, records: [{ title: 'Glossary', start: 0 }] }]);
    expect(files[0]!.records[0]!.terms).toContain('approval');
    expect((await index('unchanged')).head).toBe(after.head);
    expect(git('rev-list', '--count', 'software-factory-information')).toBe('2');
    expect(existsSync(repositoriesRoot)).toBe(false);
  } finally { await portal.close(); }
});
