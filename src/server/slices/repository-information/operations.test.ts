import Value from 'typebox/value';
import { expect, it, vi } from 'vitest';
import * as logger from '../../core/telemetry/logger.js';
import { ProviderFailure } from '../artifacts/module.js';
import { informationStatus } from '../../../shared/slices/repository-information/schemas.js';
import { connectedFixture } from '../repo-connectors/local-git/fixtures.test-helper.js';
import { createRepositoryInformationModule } from './module.js';
import { evaluationFixture, reviewAll } from './evaluation.test-helper.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { validateSnapshot } from './snapshot.js';
import { informationStore } from './store.js';
import { githubPublication } from './github-publication.js';
import { legacySchemaText } from './legacy.js';

vi.setConfig({ testTimeout: 300_000 });

it('filters source work and graph edges even when narrowing and widening at an unchanged commit', async () => {
  const texts = new Map([['README.md', '# Root\n[see](notes/omitted.md)'], ['notes/omitted.md', '# Private marker'],
    ['notes/nested/other.md', '# Private marker']]);
  const { deps, owner, connectionId: id, state, service } = await evaluationFixture(texts);
  const { reader } = await deps.access(owner, id);
  const batches: string[][] = [];
  reader.preload = async entries => { batches.push(entries.map(e => e.path)); };
  async function run(selected: number[]) {
    const review = await service.discover(owner, id, new AbortController().signal);
    expect(review.groups.every(g => !g.approved)).toBe(true);
    return service.start(owner, id, { discovery: review.fingerprint, selected, requestId: `write-${state.writes}`,
      action: state.head ? 'reindex' : 'index', generation: state.generation, expectedHead: state.head, expectedSource: review.source });
  }
  expect((await run([0, 1])).counts).toMatchObject({ files: 2, references: 1, skipped: 1 });
  expect(batches).toEqual([['README.md', 'notes/omitted.md']]);
  expect((await run([0])).counts).toMatchObject({ files: 1, references: 0, skipped: 2 });
  expect(validateSnapshot(state.tree).files).toMatchObject([{ file: { path: 'README.md' }, links: [], edges: [], inbound: 0 }]);
  expect([...state.tree.values()].join('')).not.toContain(sha256Hex('notes/omitted.md'));
  expect((await run([0, 1])).counts).toMatchObject({ files: 2, references: 1, skipped: 1 });
  expect(batches.flat()).not.toContain('notes/nested/other.md');
  expect(state.writes).toBe(3);
});

it('allows a reviewed clean upgrade of a trusted previous v2 policy but never infers its selections', async () => {
  const { service, owner, connectionId: id, index, state } = await evaluationFixture();
  await index();
  const { manifest, files } = validateSnapshot(state.tree);
  const shard = manifest.indexMetadata.shards[0]!;
  const previous = files[0]!;
  previous.file.path = 'docs/credentials.md';
  const text = canonicalJson(previous);
  shard.bytes = Buffer.byteLength(text);
  shard.digest = sha256Hex(text);
  state.tree.set(shard.path, text);
  manifest.indexMetadata.policyVersion = 1;
  manifest.indexMetadata.parserVersions.markdown = 2;
  state.tree.set('manifest.json', canonicalJson(manifest));
  expect((await service.status(owner, id)).state).toBe('stale');
  const review = await service.discover(owner, id, new AbortController().signal);
  expect(review.groups.some(g => g.approved)).toBe(false);
  expect((await index()).state).toBe('current');
  expect([...state.tree.values()].join('')).not.toContain('credentials.md');
  expect(state.writes).toBe(2);
});

it('rebuilds a trusted snapshot with searchable destinations from the previous Markdown parser', async () => {
  const texts = new Map([['README.md', '> [ref]: omitted/privatecanary.md\n\n[Guide][ref]']]);
  const { service, owner, connectionId: id, index, state } = await evaluationFixture(texts);
  await index();
  const { manifest, files } = validateSnapshot(state.tree);
  const shard = manifest.indexMetadata.shards[0]!;
  const file = files[0]!;
  file.records[0]!.terms.push('privatecanary');
  const text = canonicalJson(file);
  shard.bytes = Buffer.byteLength(text);
  shard.digest = sha256Hex(text);
  state.tree.set(shard.path, text);
  manifest.indexMetadata.parserVersions.markdown = 2;
  state.tree.set('manifest.json', canonicalJson(manifest));
  expect((await service.status(owner, id)).state).toBe('stale');
  expect((await index()).state).toBe('current');
  expect(validateSnapshot(state.tree).files[0]!.records[0]!.terms).toEqual(['guide', 'ref']);
  expect(state.writes).toBe(2);
});

it('reuses refused staging across fresh reviews only for the same owner and inventory', async () => {
  const texts = new Map([['README.md', 'first']]);
  const { deps, owner, connectionId: id, state } = await evaluationFixture(texts);
  const access = await deps.access(owner, id);
  const read = vi.spyOn(access.reader, 'read');
  let refused = true;
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, git: {
    ...access.git, async write(...args) {
      if (refused) throw new Error('PUSH_REFUSED');
      return access.git.write(...args);
    },
  } }) });
  async function review(who: typeof owner, requestId: string) {
    const page = await service.discover(who, id, new AbortController().signal);
    return { action: 'index' as const, generation: state.generation, expectedHead: null, expectedSource: page.source,
      requestId, discovery: page.fingerprint, selected: [0] };
  }
  const first = await review(owner, 'first');
  expect((await service.start(owner, id, first)).reason).toBe('PUSH_REFUSED');
  const retry = await review(owner, 'retry');
  expect.soft(retry.discovery).not.toBe(first.discovery);
  expect((await service.start(owner, id, retry)).reason).toBe('PUSH_REFUSED');
  expect(read).toHaveBeenCalledTimes(1);
  const other = { id: 'another' };
  expect((await service.start(other, id, await review(other, 'other'))).reason).toBe('PUSH_REFUSED');
  expect(read).toHaveBeenCalledTimes(2);
  texts.set('README.md', 'later');
  refused = false;
  const final = await review(other, 'final');
  expect((await service.start(other, id, final)).state).toBe('current');
  expect(validateSnapshot(state.tree).files[0]!.records[0]!.terms).toEqual(['later']);
  await expect(service.start(owner, id, final)).rejects.toThrow('REQUEST_ID_REUSED');
  expect(state.writes).toBe(1);
});

it('will not adopt evidence outside the selection or reuse refused staging for another selection', async () => {
  const { deps, owner, connectionId: id, state, index } = await evaluationFixture();
  const access = await deps.access(owner, id);
  let refused = true;
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, git: {
    ...access.git, async write(...args) {
      if (refused) throw new Error('PUSH_REFUSED');
      return access.git.write(...args);
    },
  } }) });
  const review = await service.discover(owner, id, new AbortController().signal);
  const command = { discovery: review.fingerprint, action: 'index' as const, generation: state.generation,
    expectedHead: null, expectedSource: review.source, requestId: 'first', selected: [0, 1, 2] };
  expect((await service.start(owner, id, command)).reason).toBe('PUSH_REFUSED');
  refused = false;
  const retry = await service.start(owner, id, { ...command, requestId: 'retry', selected: [0] });
  expect(retry.counts).toMatchObject({ files: 1, symbols: 0 });
  await index();
  state.head = 'f'.repeat(40);
  const next = await service.discover(owner, id, new AbortController().signal);
  const read = vi.spyOn(access.reader, 'read');
  const adopt = await service.start(owner, id, { ...command, action: 'adopt', discovery: next.fingerprint,
    requestId: 'adopt', expectedHead: next.head, selected: [0] });
  expect(adopt.reason).toBe('FOREIGN_BRANCH');
  expect(read).not.toHaveBeenCalled();
  expect((await service.status(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  expect(state.writes).toBe(2);
});

it('verifies a stale reviewed snapshot without treating new groups as historical coverage', async () => {
  const { deps, owner, connectionId: id, state, index, service } = await evaluationFixture(new Map([['README.md', '# Home']]));
  await index();
  const { reader } = await deps.access(owner, id);
  const list = reader.list;
  const historical = state.source;
  state.source = 'c'.repeat(40);
  state.head = 'e'.repeat(40);
  reader.list = async (pin, signal) => {
    const original = await list(pin, signal);
    return pin.commit === historical ? original : [...original, { path: 'new/note.md', blob: 'd'.repeat(40), size: 3 }];
  };
  const batches: string[][] = [];
  reader.preload = async entries => { batches.push(entries.map(e => e.path)); };
  const review = await service.discover(owner, id, new AbortController().signal);
  const result = await service.start(owner, id, { action: 'adopt', discovery: review.fingerprint, selected: [0],
    requestId: 'adopt', generation: state.generation, expectedHead: state.head, expectedSource: review.source });
  expect(result).toMatchObject({ state: 'stale', reason: null, counts: { files: 1, skipped: 0 } });
  expect(batches).toEqual([['README.md']]);
  expect(state.writes).toBe(1);
});

it('measures oversize selected groups before preloading, but accepts a smaller selection', async () => {
  const texts = new Map(Array.from({ length: 5001 }, (_, i) => [`notes/${i}.md`, 'a']));
  texts.set('entry.md', '   ');
  const { deps, owner, connectionId: id, state, service } = await evaluationFixture(texts);
  const { reader } = await deps.access(owner, id);
  reader.preload = vi.fn(async () => undefined);
  const review = await service.discover(owner, id, new AbortController().signal);
  const command = { discovery: review.fingerprint, action: 'index' as const, generation: state.generation,
    expectedHead: null, expectedSource: review.source, requestId: 'first', selected: [1] };
  expect((await service.start(owner, id, command)).limit).toMatchObject({ actual: 5001, maximum: 5000 });
  expect(reader.preload).not.toHaveBeenCalled();
  expect((await service.start(owner, id, { ...command, requestId: 'small', selected: [0] })).state).toBe('empty');
  expect(state.writes).toBe(1);
});

async function legacyFixture(bge = false, vector = Buffer.alloc(384 * 4).toString('base64')) {
  const fixture = await evaluationFixture();
  const { deps, state, connectionId } = fixture;
  state.head = 'a'.repeat(40);
  const shard = canonicalJson({
    file: { path: 'docs/credentials.md', blob: 'c'.repeat(40), size: 4 }, links: [], inbound: 0, edges: [], vectors: [vector],
    records: [{ title: 'Old', start: 0, end: 4, kind: 'section', sourceId: 'd'.repeat(64), id: 'e'.repeat(64), terms: ['old'] }],
  });
  const manifest = {
    schemaVersion: 1, repositoryId: '42', source: { ref: 'refs/heads/trunk', commit: state.source },
    lastIndexedAt: '2026-12-26T12:00:00.000Z', lastIndexedBy: { name: 'Fixture' },
    indexMetadata: {
      policyVersion: 1, parserVersions: { markdown: bge ? 3 : 2, typescript: 2, csharp: 2 },
      chunkerVersion: bge ? 2 : 1, rankingVersion: bge ? 2 : 1,
      embedding: bge ? {
        modelId: 'Xenova/bge-small-en-v1.5', modelRevision: 'ea104dacec62c0de699686887e3f920caeb4f3e3',
        tokenizerVersion: 'transformers.js-4.3.2:int8:cls:normalized:batch16:query-v1', dimensions: 384,
      } : { modelId: '@ternlight/base', modelRevision: '0.1.1', tokenizerVersion: '0.1.1', dimensions: 384 },
      counts: { files: 1, sections: 1, symbols: 0, references: 0, vectors: 1, skipped: 0 },
      shards: [{ kind: 'records', path: 'records/0000.json', bytes: Buffer.byteLength(shard), digest: sha256Hex(shard) }],
    },
  };
  state.tree = new Map([['schema.json', legacySchemaText], ['manifest.json', canonicalJson(manifest)], ['records/0000.json', shard]]);
  const trust = () => {
    const store = informationStore(deps.db);
    const sequence = store.reserve({ connectionId, generation: state.generation, repositoryKey: sha256Hex(canonicalJson(['local', '42'])),
      requestId: 'legacy', fingerprint: 'legacy', marker: 'legacy', authorHash: sha256Hex('Fixture'), source: state.source,
      adopted: 0, head: null, parent: null, state: 'staging', digest: '' });
    store.finish(sequence, state.head);
  };
  return { ...fixture, manifest, trust };
}

it.each([false, true])('only upgrades a locally trusted v1 with an explicit clean rebuild (BGE: %s)', async bge => {
  const { service, owner, connectionId: id, index, state, trust, manifest } = await legacyFixture(bge);
  expect(sha256Hex(legacySchemaText)).toBe('0091921c14d4396335bcf3297cf5c48786be5395a13b1a9791dc28eed01aa50f');
  const untrusted = await service.status(owner, id);
  expect(untrusted).toMatchObject({ state: 'blocked', reason: 'INCOMPATIBLE' });
  const attempted = await service.start(owner, id, { generation: state.generation, action: 'adopt', requestId: 'old',
    ...await reviewAll(service, owner, id), expectedHead: state.head, expectedSource: manifest.source });
  expect(attempted.state).toBe('blocked');
  expect((await service.recheck(owner, id)).state).toBe('blocked');
  expect(state.writes).toBe(0);
  trust();
  const stale = await service.status(owner, id);
  expect(stale).toMatchObject({ state: 'stale', reason: null, audit: { source: manifest.source } });
  expect(stale.counts).not.toHaveProperty('vectors');
  expect(state.writes).toBe(0);
  expect((await index()).state).toBe('current');
  const upgraded = validateSnapshot(state.tree);
  expect(upgraded.manifest.schemaVersion).toBe(2);
  expect(upgraded.files[0]!.records[0]!.title).toBe('README.md');
  expect(state.writes).toBe(1);
});

it('refuses malformed legacy shards even with a trusted head and matching digest', async () => {
  const { service, owner, connectionId: id, index, state, trust } = await legacyFixture(false, 'bad');
  trust();
  expect((await service.status(owner, id)).reason).toBe('FOREIGN_BRANCH');
  expect((await index()).state).toBe('blocked');
  expect(state.writes).toBe(0);
});

it('never overwrites newer or unrecognized trees even on a trusted head', async () => {
  const { service, owner, connectionId: id, state, trust, manifest } = await legacyFixture();
  trust();
  const attempt = async (requestId: string) => {
    expect((await service.status(owner, id)).state).toBe('blocked');
    const result = await service.start(owner, id, { requestId, generation: state.generation,
      ...await reviewAll(service, owner, id), action: 'reindex', expectedSource: manifest.source, expectedHead: state.head });
    expect(result.state).toBe('blocked');
    expect(state.writes).toBe(0);
  };
  state.tree.set('manifest.json', canonicalJson({ ...manifest, schemaVersion: 3 }));
  await attempt('newer');
  state.tree.set('manifest.json', canonicalJson({ ...manifest, extra: true }));
  await attempt('unknown');
  state.tree.set('manifest.json', canonicalJson(manifest));
  state.tree.set('schema.json', '{}');
  await attempt('schema');
});

it('does not downgrade a trusted v2 from a newer processor', async () => {
  const { service, owner, connectionId: id, state, index } = await evaluationFixture();
  await index();
  const { manifest } = validateSnapshot(state.tree);
  manifest.indexMetadata.chunkerVersion++;
  state.tree.set('manifest.json', canonicalJson(manifest));
  expect((await service.status(owner, id)).reason).toBe('INCOMPATIBLE');
  expect((await index()).state).toBe('blocked');
  expect(state.writes).toBe(1);
});

it('never consumes a failed reindex as permission to write during adoption', async () => {
  const { deps, owner, connectionId: id, index, state } = await evaluationFixture();
  const initial = await index();
  const access = await deps.access(owner, id);
  let refuse = true;
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, git: {
    ...access.git, async write(...args) {
      if (refuse) throw new Error('PUSH_REFUSED');
      return access.git.write(...args);
    },
  } }) });
  state.source = 'f'.repeat(40);
  const command = { expectedHead: initial.head, expectedSource: { ...initial.source!, commit: state.source },
    generation: state.generation, ...await reviewAll(service, owner, id) };
  expect((await service.start(owner, id, { ...command, action: 'reindex', requestId: 'denied' })).reason).toBe('PUSH_REFUSED');
  refuse = false;
  state.head = 'e'.repeat(40);
  await service.start(owner, id, { ...command, ...await reviewAll(service, owner, id),
    action: 'adopt', expectedHead: state.head, requestId: 'other' });
  state.head = initial.head;
  const adopted = await service.start(owner, id, { ...command, action: 'adopt', requestId: 'restored' });
  expect(state.writes).toBe(1);
  expect(adopted.state).toBe('stale');
});

it('rebuilds an adopted index without requiring access to discarded source history', async () => {
  const { deps, owner, connectionId: id, index, state, service } = await evaluationFixture();
  const first = await index();
  state.head = 'e'.repeat(40);
  await service.start(owner, id, { action: 'adopt', requestId: 'initial', generation: state.generation,
    ...await reviewAll(service, owner, id), expectedHead: state.head, expectedSource: first.source! });
  const access = await deps.access(owner, id);
  const reader = { ...access.reader, async list(...args: Parameters<typeof access.reader.list>) {
    if (args[0].commit !== state.source) throw new Error('SOURCE_CHANGED');
    return access.reader.list(...args);
  } };
  state.source = 'f'.repeat(40);
  const fresh = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader }) });
  const result = await fresh.start(owner, id, { action: 'reindex', requestId: 'force-updated', generation: state.generation,
    ...await reviewAll(fresh, owner, id), expectedSource: { ...first.source!, commit: state.source }, expectedHead: state.head });
  expect(result.state).toBe('current');
  expect(result.audit?.source.commit).toBe(state.source);
});

it('cancels a Classic start still acquiring its context at shutdown without reserving a write', async () => {
  const { db, connector, binding, initial, owner, connectionId } = await connectedFixture();
  const git = connector.informationPublication(binding);
  const resume = Promise.withResolvers<void>();
  let pause = false;
  const service = createRepositoryInformationModule({ db, async access() {
    if (pause) await resume.promise;
    return { reader: connector.informationSource(binding), git, generation: binding.generation,
      writable: true, author: 'Software Factory' };
  } });
  const review = await reviewAll(service, owner, connectionId);
  pause = true;
  const work = service.start(owner, connectionId, { ...review, requestId: 'stopping', action: 'index',
    generation: binding.generation, expectedSource: { ref: 'refs/heads/main', commit: initial }, expectedHead: null });
  service.stop();
  resume.resolve();
  expect(await work).toMatchObject({ reason: 'CANCELLED', phase: 'idle', head: null });
  expect(await git.head()).toBeNull();
  expect(informationStore(db).previous(connectionId, binding.generation, 'stopping')).toBeFalsy();
});

it('cancels staging at shutdown before publication', async () => {
  const { deps, owner, connectionId: id, state } = await evaluationFixture();
  const access = await deps.access(owner, id);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const reader = { ...access.reader, async read(...args: Parameters<typeof access.reader.read>) {
    started.resolve();
    await resume.promise;
    return access.reader.read(...args);
  } };
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader }) });
  const source = (await service.status(owner, id)).source!;
  const work = service.start(owner, id, { requestId: 'shutdown', generation: state.generation,
    ...await reviewAll(service, owner, id), action: 'index', expectedSource: source, expectedHead: null });
  await started.promise;
  try { service.stop(); } finally { resume.resolve(); await work; }
  expect((await work).reason).toBe('CANCELLED');
  expect(state.writes).toBe(0);
});

it('does not cancel a dispatched write or reuse it after an unconfirmed reply', async () => {
  const { deps, owner, connectionId: id, state } = await evaluationFixture();
  const access = await deps.access(owner, id);
  const sent = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, git: {
    ...access.git, async write(...args) {
      args[5]?.();
      sent.resolve();
      await resume.promise;
      return 'e'.repeat(40);
    },
  } }) });
  const expectedSource = (await service.status(owner, id)).source!;
  const command = { ...await reviewAll(service, owner, id), requestId: 'pending', action: 'index' as const,
    generation: state.generation, expectedHead: null, expectedSource };
  const result = service.start(owner, id, command);
  await sent.promise;
  try {
    expect((await service.status(owner, id)).phase).toBe('publishing');
    expect((await service.cancel(owner, id, command.requestId)).phase).toBe('publishing');
    service.stop();
  } finally { resume.resolve(); await result; }
  expect((await result).reason).toBe('UNVERIFIED');
  expect((await service.recheck(owner, id)).reason).toBe('UNVERIFIED');
  await expect(service.start(owner, id, { ...command, requestId: 'second' })).rejects.toThrow();
});

it('invalidates refused staging after source drift and blocks read-only writes on the resulting index', async () => {
  const { deps, owner, connectionId: id, state } = await evaluationFixture();
  const access = await deps.access(owner, id);
  let writable = true;
  let refused = false;
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, writable, git: {
    ...access.git, async write(...args) {
      if (refused) return access.git.write(...args);
      args[5]?.();
      refused = true;
      throw new ProviderFailure(422);
    },
  } }) });
  const command = { action: 'index' as const, generation: state.generation, expectedHead: null,
    ...await reviewAll(service, owner, id), expectedSource: (await service.status(owner, id)).source! };
  expect((await service.start(owner, id, { ...command, requestId: 'first' })).reason).toBe('FAILED');
  state.source = 'a'.repeat(40);
  const retry = { ...command, ...await reviewAll(service, owner, id),
    expectedSource: { ...command.expectedSource, commit: state.source }, requestId: 'retry' };
  expect((await service.start(owner, id, retry)).audit?.source.commit).toBe(state.source);
  expect(state.lists).toBe(2);
  writable = false;
  expect((await service.status(owner, id)).reason).toBe('ACCESS_DENIED');
});

it('aggregates repeated file phases and reports the measured failure category before publication', async () => {
  const { deps, owner, connectionId: id, index, state } = await evaluationFixture();
  const log = vi.spyOn(logger, 'logEvent');
  try {
    await index();
    const phases = log.mock.calls.filter(call => call[1] === 'INFORMATION_PHASE');
    expect(phases.map(call => call[2]?.['index.phase'])).toEqual(['reading', 'extracting', 'verifying', 'publishing']);
    for (const call of phases) expect(call[2]?.['duration_ms']).toEqual(expect.any(Number));
    const access = await deps.access(owner, id);
    state.source = 'f'.repeat(40);
    const reader = { ...access.reader, list: async () => Array.from({ length: 5001 }, (_, i) =>
      ({ path: `docs/${i}.md`, blob: state.source, size: 10 })) };
    const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader }) });
    const status = await service.status(owner, id);
    const result = await service.start(owner, id, { action: 'reindex', expectedSource: status.source!,
      ...await reviewAll(service, owner, id), expectedHead: state.head, generation: state.generation, requestId: 'too-many' });
    expect(result.limit).toEqual({ resource: 'Source files', actual: 5001, maximum: 5000, unit: 'items' });
    const failed = log.mock.calls.find(call => call[1] === 'INFORMATION_OPERATION_FAILED');
    expect(failed?.[2]).toMatchObject({ 'index.phase': 'reading', 'limit.resource': 'Source files', 'limit.actual': 5001 });
    expect(state.writes).toBe(1);
  } finally { log.mockRestore(); }
});

it('polls locally while active and reuses verified staging only after a definite refusal', async () => {
  const { deps, owner, connectionId: id, state } = await evaluationFixture();
  const access = await deps.access(owner, id);
  const waiting = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let calls = 0;
  let attempts = 0;
  let live = true;
  const service = createRepositoryInformationModule({
    ...deps, localGeneration: () => live ? state.generation : undefined,
    async access() {
      calls++;
      return { ...access, git: { ...access.git, async write(...args) {
        if (attempts++ === 0) {
          entered.resolve();
          await waiting.promise;
          throw new Error('declined');
        }
        return access.git.write(...args);
      } } };
    },
  });
  const command = { expectedSource: (await service.status(owner, id)).source!, generation: state.generation,
    ...await reviewAll(service, owner, id), expectedHead: null, action: 'index' as const };
  const pending = service.start(owner, id, { ...command, requestId: 'attempt' });
  await entered.promise;
  try {
    const before = calls;
    expect((await service.status(owner, id)).operationId).toBe('attempt');
    expect(calls).toBe(before);
    expect((await service.status(owner, 'unrelated')).operationId).toBeNull();
    live = false;
    await expect(service.status(owner, id)).rejects.toThrow();
    live = true;
  } finally { waiting.resolve(); await pending; }
  expect((await service.start(owner, id, { ...command, requestId: 'retry' })).state).toBe('current');
  expect(state.lists).toBe(1);
  expect(state.writes).toBe(1);
});

it('requires explicit refresh for a renamed trusted branch even when the commit is unchanged', async () => {
  const { deps, owner, connectionId: id, state, index } = await evaluationFixture();
  await index();
  const access = await deps.access(owner, id);
  const reader = { ...access.reader, pin: async () => ({ repositoryId: '42', ref: 'refs/heads/main', commit: state.source }) };
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader }) });
  const status = await service.status(owner, id);
  expect(status.state).toBe('stale');
  expect((await service.start(owner, id, { action: 'reindex', expectedSource: status.source!, expectedHead: state.head,
    ...await reviewAll(service, owner, id), generation: state.generation, requestId: 'rename' })).state).toBe('current');
  expect(state.writes).toBe(2);
});

it('leaves a rate-limited GitHub root preparation retryable without an uncertain ref', async () => {
  const { deps, owner, connectionId: id, state, index } = await evaluationFixture();
  const access = await deps.access(owner, id);
  const git = githubPublication({
    ref: async () => null,
    request: async () => { throw new ApiFailure('RATE_LIMITED'); },
    createCommitOnBranch: async () => { throw new Error('unexpected update'); },
  });
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, git }) });
  const status = await service.status(owner, id);
  const result = await service.start(owner, id, { requestId: 'limited', generation: state.generation,
    ...await reviewAll(service, owner, id), action: 'index', expectedHead: null, expectedSource: status.source! });
  expect(result).toMatchObject({ state: 'not_indexed', reason: 'FAILED' });
  expect((await index()).state).toBe('current');
});

it('reconciles a sent operation after reconnect without transferring trust to the new generation', async () => {
  const { deps, owner, connectionId: id, state, service } = await evaluationFixture();
  const access = await deps.access(owner, id);
  const lost = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, git: {
    ...access.git, async write(...args) {
      await access.git.write(...args);
      throw new Error('reply lost');
    },
  } }) });
  const status = await lost.status(owner, id);
  expect((await lost.start(owner, id, { requestId: 'lost', generation: state.generation, action: 'index',
    ...await reviewAll(lost, owner, id), expectedHead: null, expectedSource: status.source! })).reason).toBe('UNVERIFIED');
  state.generation++;
  expect((await service.recheck(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  state.head = null;
  expect((await service.status(owner, id)).reason).toBe('BRANCH_DELETED');
  await expect(service.start(owner, id, { requestId: 'deleted', generation: state.generation,
    ...await reviewAll(service, owner, id), action: 'index', expectedHead: null, expectedSource: status.source! })).rejects.toThrow();
  expect(state.writes).toBe(1);
});

it('only trusts foreign records after verification and retains the verified head after restart', async () => {
  const { service, owner, connectionId: id, deps, state, index } = await evaluationFixture();
  await index();
  const { manifest, files } = validateSnapshot(state.tree);
  const shard = manifest.indexMetadata.shards[0]!;
  const file = files[0]!;
  function replaceFile() {
    const text = canonicalJson(file);
    shard.digest = sha256Hex(text);
    shard.bytes = Buffer.byteLength(text);
    state.tree.set(shard.path, text);
    state.tree.set('manifest.json', canonicalJson(manifest));
  }
  state.head = 'e'.repeat(40);
  const review = await reviewAll(service, owner, id);
  const adopt = (requestId: string) => service.start(owner, id, { ...review, requestId, action: 'adopt',
    expectedSource: manifest.source, expectedHead: state.head, generation: state.generation });
  manifest.lastIndexedBy.name = 'Spoof';
  replaceFile();
  expect((await service.status(owner, id)).reason).toBe('FOREIGN_BRANCH');
  manifest.lastIndexedBy.name = 'Fixture';
  file.inbound++;
  replaceFile();
  expect((await adopt('tampered')).reason).toBe('FOREIGN_BRANCH');
  file.inbound--;
  replaceFile();
  expect((await adopt('safe')).state).toBe('current');
  const restarted = createRepositoryInformationModule(deps);
  expect((await restarted.status(owner, id)).state).toBe('current');
  expect((await index()).head).toBe(state.head);
  expect(state.writes).toBe(1);
  state.source = 'f'.repeat(40);
  expect((await restarted.status(owner, id)).state).toBe('stale');
  expect((await restarted.start(owner, id, { requestId: 'new', action: 'reindex', generation: state.generation,
    ...await reviewAll(restarted, owner, id), expectedSource: { ...manifest.source, commit: state.source },
    expectedHead: state.head })).state).toBe('current');
  expect(state.writes).toBe(2);
  state.tree.set('unknown', 'unlisted');
  expect((await restarted.status(owner, id)).reason).toBe('FOREIGN_BRANCH');
});

it('blocks publication when access, author, source or destination changes during staging', async () => {
  const { owner, connectionId: id, deps, state } = await evaluationFixture();
  const access = await deps.access(owner, id);
  const { ref, commit } = await access.reader.pin(new AbortController().signal);
  const command = { generation: state.generation, action: 'index' as const, expectedHead: null, expectedSource: { ref, commit } };
  const run = async (requestId: string, change: () => typeof access) => {
    let calls = 0;
    const service = createRepositoryInformationModule({ ...deps, access: async () => ++calls === 3 ? change() : access });
    return service.start(owner, id, { ...command, ...await reviewAll(service, owner, id), requestId });
  };
  expect((await run('author', () => ({ ...access, author: 'Other' }))).reason).toBe('ACCESS_DENIED');
  expect((await run('denied', () => ({ ...access, writable: false }))).reason).toBe('ACCESS_DENIED');
  expect((await run('rebound', () => ({ ...access, generation: 2 }))).reason).toBe('ACCESS_DENIED');
  expect((await run('moved', () => ({ ...access, git: { ...access.git, head: async () => 'e'.repeat(40) } }))).reason)
    .toBe('HEAD_CHANGED');
  expect((await run('stale', () => { state.source = 'e'.repeat(40); return access; })).reason).toBe('SOURCE_CHANGED');
  state.source = commit;
  const denied = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, writable: false }) });
  expect((await denied.status(owner, id)).reason).toBe('ACCESS_DENIED');
  await expect(denied.discover(owner, id, new AbortController().signal)).rejects.toThrow('ACCESS_DENIED');
  const service = createRepositoryInformationModule(deps);
  const review = await reviewAll(service, owner, id);
  await expect(denied.start(owner, id, { ...command, ...review, requestId: 'write' })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(service.start(owner, id, { ...command, ...review, requestId: 'denied' })).rejects.toThrow();
  await expect(service.cancel(owner, id, 'missing')).rejects.toThrow();
  expect(state.writes).toBe(0);
});

it('returns only measured overflow details in the operation status and never dispatches a write', async () => {
  const files = new Map(Array.from({ length: 5001 }, (_, i) => [`private/a-${i}.md`, '']));
  const { index, state } = await evaluationFixture(files);
  const result = await index();
  expect(result.reason).toBe('LIMIT_EXCEEDED');
  expect(result.limit).toEqual({ resource: 'Source files', unit: 'items', actual: 5001, maximum: 5000 });
  expect(Value.Check(informationStatus, result)).toBe(true);
  expect(Value.Check(informationStatus, { ...result, limit: { ...result.limit, resource: 'private-0/.gitignore' } })).toBe(false);
  expect(state.writes).toBe(0);
});

it('reports staging failures, refuses a second writer and retires interrupted staging on recheck', async () => {
  const { owner, connectionId: id, deps, state, service } = await evaluationFixture();
  const access = await deps.access(owner, id);
  const { ref, commit } = await access.reader.pin(new AbortController().signal);
  const command = { generation: state.generation, action: 'index' as const, expectedHead: null, expectedSource: { ref, commit } };
  const failures = [
    [new Error('LIMIT_EXCEEDED'), 'LIMIT_EXCEEDED'], [new DOMException('timeout', 'TimeoutError'), 'TIMEOUT'],
    [new ApiFailure('LOCAL_GIT_DRIFT'), 'FAILED'], [new Error('invalid source'), 'FAILED'],
  ] as const;
  for (const [i, [cause, reason]] of failures.entries()) {
    const reader = { ...access.reader, read: async () => { throw cause; } };
    const broken = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader }) });
    expect((await broken.start(owner, id, { ...command, ...await reviewAll(broken, owner, id), requestId: `failure-${i}` })).reason).toBe(reason);
  }
  const store = informationStore(deps.db);
  const key = sha256Hex(canonicalJson(['local', '42']));
  const sequence = store.reserve({ connectionId: id, generation: state.generation, repositoryKey: key,
    fingerprint: 'interrupted', requestId: 'lost', source: commit, marker: 'lost', parent: null, adopted: 0,
    authorHash: sha256Hex(access.author), head: null, state: 'staging', digest: '' });
  expect((await service.status(owner, id)).reason).toBe('UNVERIFIED');
  await expect(service.start(owner, id, { ...command, ...await reviewAll(service, owner, id), requestId: 'another' })).rejects.toThrow();
  state.generation++;
  expect((await service.recheck(owner, id)).state).toBe('not_indexed');
  expect(() => store.dispatch(sequence, 'late')).toThrow('UNVERIFIED');
  expect(state.writes).toBe(0);
});

it('indexes once, reconciles a lost reply and refuses stale confirmation and unexpected heads', async () => {
  const { db, connector, binding, owner, connectionId, git } = await connectedFixture();
  const reader = connector.informationSource(binding);
  const target = connector.informationPublication(binding);
  let writes = 0;
  const access = async () => ({
    reader, generation: binding.generation, author: 'Software Factory', writable: true,
    git: {
      ...target, async write(...args: Parameters<typeof target.write>) {
        writes++;
        await target.write(...args);
        throw new Error('reply lost');
      },
    },
  });
  const module = createRepositoryInformationModule({ db, access });
  const status = await module.status(owner, connectionId);
  expect(status.state).toBe('not_indexed');
  expect(await target.head()).toBeNull();
  const command = { generation: status.generation, requestId: 'first', action: 'index' as const,
    ...await reviewAll(module, owner, connectionId), expectedSource: status.source!, expectedHead: null };
  const uncertain = await module.start(owner, connectionId, command);
  expect(uncertain.reason).toBe('UNVERIFIED');
  const restarted = createRepositoryInformationModule({ db, access });
  const confirmed = await restarted.recheck(owner, connectionId);
  expect(confirmed.state).toBe('current');
  expect(confirmed.audit?.lastIndexedBy.name).toBe('Software Factory');
  expect((await restarted.start(owner, connectionId, command)).head).toBe(confirmed.head);
  expect(writes).toBe(1);
  await expect(restarted.start(owner, connectionId, { ...command, action: 'reindex' })).rejects.toThrow();
  const refresh = { ...command, ...await reviewAll(restarted, owner, connectionId),
    requestId: 'again', expectedHead: confirmed.head, action: 'reindex' as const };
  expect((await restarted.start(owner, connectionId, refresh)).head).toBe(confirmed.head);
  expect(writes).toBe(1);
  git('commit', '--allow-empty', '-qm', 'new tip');
  expect((await restarted.status(owner, connectionId)).state).toBe('stale');
  await expect(restarted.start(owner, connectionId, { ...refresh, requestId: 'stale' })).rejects.toThrow();
  const foreign = await target.write(confirmed.head, git('rev-parse', 'HEAD'),
    await target.readTree(confirmed.head!), 'External edit');
  expect((await restarted.status(owner, connectionId)).reason).toBe('ADOPTION_REQUIRED');
  expect(await target.head()).toBe(foreign);
  const observed = await restarted.status(owner, connectionId);
  const adopt = { ...refresh, ...await reviewAll(restarted, owner, connectionId),
    action: 'adopt' as const, expectedHead: foreign, expectedSource: observed.source!, requestId: 'adopt' };
  expect((await restarted.start(owner, connectionId, adopt)).state).toBe('stale');
  expect(await target.head()).toBe(foreign);
  expect(writes).toBe(1);
});

it('keeps an occupied branch retryable after a definite pre-write refusal', async () => {
  const { db, connector, binding, owner, connectionId, git } = await connectedFixture();
  const target = connector.informationPublication(binding);
  const module = createRepositoryInformationModule({ db, access: async () => ({
    reader: connector.informationSource(binding), git: target, generation: binding.generation,
    writable: true, author: 'Software Factory',
  }) });
  const status = await module.status(owner, connectionId);
  const command = { generation: status.generation, requestId: 'first', action: 'index' as const,
    ...await reviewAll(module, owner, connectionId), expectedSource: status.source!, expectedHead: null };
  const indexed = await module.start(owner, connectionId, command);
  git('commit', '--allow-empty', '-qm', 'advance');
  git('switch', '-q', 'software-factory-information');
  const stale = await module.status(owner, connectionId);
  const refresh = { ...command, action: 'reindex' as const, requestId: 'second',
    ...await reviewAll(module, owner, connectionId), expectedSource: stale.source!, expectedHead: indexed.head };
  expect((await module.start(owner, connectionId, refresh)).reason).toBe('BRANCH_OCCUPIED');
  git('switch', '-q', 'main');
  expect((await module.start(owner, connectionId, { ...refresh, requestId: 'third' })).state).toBe('current');
});

it('cancels before dispatch, rejects competing writers and binds confirmation to the connection generation', async () => {
  const { db, connector, binding, owner, connectionId } = await connectedFixture();
  const source = connector.informationSource(binding);
  const started = Promise.withResolvers<void>();
  const reader = { ...source, async preload(files: Parameters<typeof source.preload>[0], signal: AbortSignal) {
    started.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return source.preload(files, signal);
  } };
  const git = connector.informationPublication(binding);
  const module = createRepositoryInformationModule({ db, access: async () => ({
    reader, git, generation: binding.generation, writable: true, author: 'Software Factory',
  }) });
  const status = await module.status(owner, connectionId);
  const command = { generation: status.generation, requestId: 'one', action: 'index' as const,
    ...await reviewAll(module, owner, connectionId), expectedSource: status.source!, expectedHead: null };
  await expect(module.start(owner, connectionId, { ...command, generation: status.generation + 1 })).rejects.toThrow();
  const result = module.start(owner, connectionId, command);
  await started.promise;
  await expect(module.start(owner, connectionId, { ...command, requestId: 'other' })).rejects.toThrow();
  await module.cancel(owner, connectionId, 'one');
  expect((await result).reason).toBe('CANCELLED');
  expect(await git.head()).toBeNull();
});
