import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson } from '../../core/security/digest.js';
import { connectedFixture } from '../repo-connectors/local-git/fixtures.test-helper.js';
import { syntheticEmbedding, syntheticEncoder } from './encoder.test-helper.js';
import { evaluationFixture, reviewAll } from './evaluation.test-helper.js';
import { githubPublication } from './github-publication.js';
import { githubSource } from './github-source.js';
import { createRepositoryInformationModule } from './module.js';
import { operations } from './operations.js';
import { treeDigest } from './publication.js';
import { evidenceReader } from './reader.js';
import * as retrieval from './retrieval.js';
import { validateSnapshot } from './snapshot.js';
import { informationStore } from './store.js';
import type { InformationDeps } from './types.js';

const signal = new AbortController().signal;
const texts = new Map([
  ['guide.md', '# 海洋\nMesurer la température de la mer.'],
  ['copies/guide.md', '# 海洋\nMesurer la température de la mer.'],
  ['calcul.js', 'export function 海温(valeur) {}'],
]);

async function fixture(files = texts) {
  const base = await evaluationFixture(files);
  const { deps, owner, connectionId: id, state } = base;
  const store = informationStore(deps.db);
  const reader = evidenceReader(deps, store);
  onTestFinished(reader.stop);
  const current = (cancel = signal) => reader.current(owner, id, cancel);
  const access = await deps.access(owner, id);
  function connect(key: string) {
    deps.db.prepare("INSERT INTO repositories VALUES (?,'github','github.com','fixture',?,'fixture','fixture')").run(key, key);
    deps.db.prepare(`INSERT INTO repo_connections(id,repo_id,user_id,identity_id,connected_at)
      VALUES (?,?,'owner','actor',1)`).run(key, key);
  }
  async function adopt(other: string, requestId: string) {
    const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, writable: false }) });
    const status = await service.discover(owner, other, signal);
    expect(await service.start(owner, other, { requestId, action: 'adopt', generation: state.generation,
      expectedHead: status.head, expectedSource: status.source, discovery: status.fingerprint,
      selected: status.groups.map(group => group.position) })).toMatchObject({ state: 'current' });
  }
  return { ...base, store, reader, current, access, id, connect, adopt };
}

function pauseTree(git: Awaited<ReturnType<InformationDeps['access']>>['git']) {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const read = git.readTree;
  vi.spyOn(git, 'readTree').mockImplementationOnce(async head => {
    started.resolve();
    await finish.promise;
    return read(head);
  });
  return { started: started.promise, resume: finish.resolve };
}

it('isolates equal commits across connections, scope changes and cancelled waiters', async () => {
  const { reader, current, access, id, index, connect, adopt, deps, state, owner } = await fixture();
  await index();
  connect('second');
  const otherRead = () => reader.current(owner, 'second', signal);
  await expect(otherRead()).rejects.toThrow('UNVERIFIED');
  await adopt('second', 'approve');
  const before = state.reads;
  const pause = pauseTree(access.git);
  const loading = current();
  await pause.started;
  const waiting = current();
  const controller = new AbortController();
  const cancelled = current(controller.signal);
  await setImmediate();
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  pause.resume();
  const [first, second] = await Promise.all([loading, waiting]);
  const hydrationsForSameBinding = state.reads - before;
  expect(hydrationsForSameBinding).toBe(1);
  expect(first.corpus).toBe(second.corpus);
  expect(first.snapshot).toBe(second.snapshot);
  const close = vi.spyOn(first.corpus, 'close');
  using other = await otherRead();
  expect(other.snapshot).not.toBe(first.snapshot);
  expect(other.corpus).not.toBe(first.corpus);
  reader.clear(id);
  first[Symbol.dispose]();
  first[Symbol.dispose]();
  await expect(first.verify()).rejects.toThrow('UNVERIFIED');
  expect(close).not.toHaveBeenCalled();
  second[Symbol.dispose]();
  const closesAfterLastLease = close.mock.calls.length;
  expect(closesAfterLastLease).toBe(1);
  await other.verify();

  deps.db.prepare("UPDATE repository_information_scope SET revision='new-review' WHERE connection_id='second'").run();
  await expect(other.verify()).rejects.toThrow('UNVERIFIED');
  await expect(otherRead()).rejects.toThrow('UNVERIFIED');
  await adopt('second', 'approve-again');
  using renewed = await otherRead();
  expect(renewed.snapshot).not.toBe(other.snapshot);
  expect(state.writes).toBe(1);
});

it('rebuilds an adopted selection with the injected encoder only on cold verification', async () => {
  const { index, current, reader, deps, state, owner, id } = await fixture();
  await index();
  state.generation++;
  const access = await deps.access(owner, id);
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, writable: false }) });
  const status = await service.status(owner, id);
  expect(await service.start(owner, id, { ...await reviewAll(service, owner, id), requestId: 'adopt',
    action: 'adopt', expectedSource: status.source!, expectedHead: status.head, generation: state.generation }))
    .toMatchObject({ state: 'current' });
  const encoder = await deps.embedding.open(signal);
  const infer = vi.spyOn(encoder, 'encode');
  const reads = vi.spyOn(access.reader, 'read');
  using cold = await current();
  using warm = await current();
  await warm.verify();
  expect(warm.corpus).toBe(cold.corpus);
  expect(reads).toHaveBeenCalledTimes(3);
  expect(infer).toHaveBeenCalledTimes(3);
  reader.clear(id);
  vi.spyOn(deps.embedding, 'open').mockResolvedValueOnce(syntheticEncoder(128));
  await expect(current()).rejects.toThrow('MODEL_UNAVAILABLE');
  infer.mockImplementationOnce(async () => [Float32Array.of(1, ...Array<number>(383).fill(0))]);
  await expect(current()).rejects.toThrow('FOREIGN_BRANCH');
  expect(state.writes).toBe(1);
});

it('reuses the checked graph and statistics when only the selection changes', async () => {
  const { index, reader, owner, id, access, state } = await fixture(new Map([
    ['map.md', '# Plan\n[voie](route.js#voir)'], ['route.js', 'export function voir() {}'],
  ]));
  await index();
  const search = (excluded: string[]) => reader.candidates(owner, id, { text: 'voie', excluded }, signal);
  const first = await search([]);
  const guide = first.candidates.find(item => item.path === 'map.md')!;
  const target = first.candidates.find(item => item.path === 'route.js')!;
  expect(target.observations).toContainEqual(expect.objectContaining({ channel: 'graph', originId: guide.id }));
  using prepares = vi.spyOn(retrieval, 'prepareCorpus');
  const reads = vi.spyOn(access.reader, 'read');
  const before = state.reads;
  const filtered = await search([guide.sourceId]);
  expect(filtered.candidates).toMatchObject([{ id: target.id, observations: [{ channel: 'semantic' }] }]);
  expect((await search([])).candidates).toEqual(first.candidates);
  const rebuiltCorpusCount = prepares.mock.calls.length;
  expect(rebuiltCorpusCount).toBe(0);
  expect(reads).not.toHaveBeenCalled();
  expect(state.reads).toBe(before);
  expect(state.writes).toBe(1);
});

it('drops cold adoption preloads before lending the source reader', async () => {
  const { index, connect, adopt, deps, access, reader, owner, state } = await fixture();
  await index();
  connect('adopter');
  await adopt('adopter', 'approve');
  const files = await access.reader.list(await access.reader.pin(signal), signal);
  const batches: number[] = [];
  deps.access = async () => ({
    ...access, writable: false,
    reader: githubSource('42', async path => path === '' ? { id: 42, default_branch: 'trunk' }
      : { ref: 'refs/heads/trunk', object: { type: 'commit', sha: state.source } }, {
      list: async () => files,
      async batch(batch) {
        batches.push(batch.length);
        return batch.map(file => Buffer.from(texts.get(file.path)!));
      },
    }),
  });
  using lease = await reader.current(owner, 'adopter', signal);
  expect(batches).toEqual([3]);
  await lease.ctx.reader.read(lease.ctx.pin, files[0]!, signal);
  expect(batches).toEqual([3, 1]);
});

it('distinguishes empty, missing, stale, changed and deleted heads without writes', async () => {
  const { state, current, index, reader, access, deps } = await fixture(new Map([['vide.md', ' ']]));
  await expect(current()).rejects.toThrow('NOT_INDEXED');
  await index();
  using empty = await current();
  expect(empty.corpus.entries).toHaveLength(0);
  const original = { ...state };
  state.source = 'a'.repeat(40);
  await expect(empty.verify()).rejects.toThrow('STALE');
  await expect(current()).rejects.toThrow('STALE');
  state.source = original.source;
  state.head = 'c'.repeat(40);
  await expect(current()).rejects.toThrow('UNVERIFIED');
  state.head = null;
  await expect(current()).rejects.toThrow('UNVERIFIED');
  state.head = original.head;
  state.generation++;
  await expect(current()).rejects.toThrow('UNVERIFIED');
  state.generation--;
  reader.stop();
  vi.spyOn(access.reader, 'pin').mockResolvedValueOnce({ ...await access.reader.pin(signal), ref: 'refs/heads/other' });
  await expect(current()).rejects.toThrow('UNVERIFIED');
  deps.localGeneration = () => undefined;
  await expect(current()).rejects.toThrow('ACCESS_DENIED');
  expect(state.writes).toBe(1);
});

it('checks pending publications, private consent and trusted tree digest even with a warm corpus', async () => {
  const { index, current, state, deps, store, id } = await fixture();
  await index();
  using leased = await current();
  const receipt = store.latest(id, state.generation)!;
  deps.db.prepare(`INSERT INTO repository_information_operations
    (connection_id,generation,request_id,fingerprint,repository_key,source_commit,digest,marker,author_hash,state,adopted)
    VALUES (?,1,'busy','busy',?,?,'','busy','busy','staging',0)`).run(id, receipt.repositoryKey, state.source);
  await expect(current()).rejects.toThrow('BUILDING');
  expect(leased.signal.aborted).toBe(true);
  await expect(leased.verify()).rejects.toThrow('BUILDING');
  const pending = store.pending(receipt.repositoryKey)!;
  store.dispatch(pending.sequence, receipt.digest);
  await expect(current()).rejects.toThrow('UNVERIFIED');
  store.finish(pending.sequence, null);
  using next = await current();
  const alter = deps.db.prepare('UPDATE repository_information_operations SET digest=? WHERE sequence=?');
  alter.run('a'.repeat(64), receipt.sequence);
  await expect(next.verify()).rejects.toThrow('UNVERIFIED');
  await expect(current()).rejects.toThrow('FOREIGN_BRANCH');
  alter.run('', receipt.sequence);
  await expect(current()).rejects.toThrow('UNVERIFIED');
  alter.run(receipt.digest, receipt.sequence);
  deps.db.prepare('DELETE FROM repository_information_scope WHERE connection_id=?').run(id);
  await expect(current()).rejects.toThrow('UNVERIFIED');
});

it('does not treat a trusted parent as permission to read an obsolete snapshot', async () => {
  const { current, index, state, deps, id } = await fixture();
  await index();
  const { manifest } = validateSnapshot(state.tree);
  function replace(next: typeof manifest) {
    state.tree.set('manifest.json', canonicalJson(next));
    deps.db.prepare('UPDATE repository_information_operations SET digest=? WHERE connection_id=?').run(treeDigest(state.tree), id);
  }
  replace({ ...manifest, selectionDigest: '0'.repeat(64) });
  await expect(current()).rejects.toThrow('UNVERIFIED');
  replace({ ...manifest, source: { ...manifest.source, commit: 'a'.repeat(40) } });
  await expect(current()).rejects.toThrow('STALE');
  replace({ ...manifest, source: { ...manifest.source, ref: 'refs/heads/previous' } });
  await expect(current()).rejects.toThrow('STALE');
  replace({ ...manifest, indexMetadata: { ...manifest.indexMetadata, icuVersion: '1.0' } });
  await expect(current()).rejects.toThrow('INCOMPATIBLE');
});

it('rejects a late change during hydration, closes the unpublished corpus and rechecks warm authority', async () => {
  const { current, access, index, state, deps } = await fixture();
  await index();
  using prepares = vi.spyOn(retrieval, 'prepareCorpus');
  const pause = pauseTree(access.git);
  const pending = current();
  await pause.started;
  const original = state.source;
  state.source = 'c'.repeat(40);
  pause.resume();
  await expect(pending).rejects.toThrow('STALE');
  const discarded = prepares.mock.results[0]!.value as ReturnType<typeof retrieval.prepareCorpus>;
  expect(() => discarded.score(0, new Float32Array(), () => 0)).toThrow();
  state.source = original;
  using good = await current();
  expect(good.corpus).not.toBe(discarded);
  state.allowed = false;
  await expect(good.verify()).rejects.toThrow('ACCESS_DENIED');
  state.allowed = true;
  using restored = await current();
  expect(restored.corpus).not.toBe(good.corpus);
  expect(restored.snapshot).not.toBe(good.snapshot);
  deps.embedding = syntheticEmbedding(syntheticEncoder(128));
  await expect(restored.verify()).rejects.toThrow('INCOMPATIBLE');
  await expect(current()).rejects.toThrow('INCOMPATIBLE');
});

it('cancels active hydration and queued reads on shutdown without repopulating or poisoning later readers', async () => {
  const { index, current, reader, store, deps, access, state, owner, id } = await fixture();
  await index();
  const service = operations(deps, store, reader);
  const pause = pauseTree(access.git);
  const active = current();
  await pause.started;
  const queued = current();
  await setImmediate();
  service.stop();
  await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
  pause.resume();
  await expect(active).rejects.toMatchObject({ name: 'AbortError' });
  using fresh = await current();
  service.clearRetry(id);
  await expect(fresh.verify()).rejects.toThrow();
  using renewed = await current();
  expect(fresh.corpus).not.toBe(renewed.corpus);
  expect(fresh.snapshot).not.toBe(renewed.snapshot);
  state.allowed = false;
  await expect(service.status(owner, id)).rejects.toThrow('ACCESS_DENIED');
  state.allowed = true;
  await expect(renewed.verify()).rejects.toThrow('ACCESS_DENIED');
});

it('never reauthorizes a failed lease when the observed binding later returns', async () => {
  const { current, index, state, access, deps } = await fixture();
  await index();
  using lease = await current();
  using sibling = await current();
  const source = state.source;
  state.source = 'd'.repeat(40);
  await expect(lease.verify()).rejects.toThrow('STALE');
  state.source = source;
  await expect(lease.verify()).rejects.toThrow();
  await expect(sibling.verify()).rejects.toThrow('STALE');
  expect(sibling.signal.aborted).toBe(true);
  using fresh = await current();
  deps.access = async () => ({ ...access, author: 'Changed' });
  await expect(fresh.verify()).rejects.toThrow('ACCESS_DENIED');
});

it('retires only the obsolete snapshot when a new one is already on loan', async () => {
  const { current, index, state } = await fixture();
  await index();
  using old = await current();
  using sibling = await current();
  state.source = 'd'.repeat(40);
  await index();
  using latest = await current();
  await expect(old.verify()).rejects.toThrow('UNVERIFIED');
  expect(sibling.signal.aborted).toBe(true);
  await latest.verify();
  using warm = await current();
  expect(warm.snapshot).toBe(latest.snapshot);
});

it('keeps sibling leases reusable on caller cancellation and temporary capacity pressure', async () => {
  const { current, index, access } = await fixture();
  await index();
  const controller = new AbortController();
  using lease = await current(controller.signal);
  using sibling = await current();
  controller.abort();
  await expect(lease.verify()).rejects.toMatchObject({ name: 'AbortError' });
  using other = await current();
  expect(other.snapshot).toBe(sibling.snapshot);
  vi.spyOn(access.git, 'head').mockRejectedValueOnce(new Error('CACHE_UNAVAILABLE'));
  await expect(other.verify()).rejects.toThrow('CACHE_UNAVAILABLE');
  await sibling.verify();
  using warm = await current();
  expect(warm.snapshot).toBe(sibling.snapshot);
});

it('keeps an independent borrower live when another observation times out or is rate limited', async () => {
  const { current, index, access, state } = await fixture();
  await index();
  using borrower = await current();
  const head = vi.spyOn(access.git, 'head');
  for (const error of [new DOMException('Timeout', 'TimeoutError'), new Error('offline'), new ApiFailure('RATE_LIMITED')]) {
    head.mockRejectedValueOnce(error);
    await expect(current()).rejects.toBe(error);
    expect(borrower.signal.aborted).toBe(false);
    await borrower.verify();
    using warm = await current();
    expect(warm.snapshot).toBe(borrower.snapshot);
    head.mockRejectedValueOnce(error);
    await expect(warm.verify()).rejects.toBe(error);
    await borrower.verify();
  }
  state.allowed = false;
  await expect(current()).rejects.toThrow('ACCESS_DENIED');
  state.allowed = true;
  await expect(borrower.verify()).rejects.toThrow('ACCESS_DENIED');
  using restored = await current();
  head.mockRejectedValueOnce(new ApiFailure('ACCESS_UNVERIFIED'));
  await expect(current()).rejects.toThrow('ACCESS_UNVERIFIED');
  await expect(restored.verify()).rejects.toThrow('ACCESS_UNVERIFIED');
});

it('retires known evidence when another admission detects a stale pin or untrusted head', async () => {
  const { current, index, state } = await fixture();
  await index();
  const { source, head } = state;
  using first = await current();
  state.source = 'c'.repeat(40);
  await expect(current()).rejects.toThrow('STALE');
  state.source = source;
  await expect(first.verify()).rejects.toThrow('STALE');
  const second = await current();
  expect(second.snapshot).not.toBe(first.snapshot);
  second[Symbol.dispose]();
  state.head = null;
  await expect(current()).rejects.toThrow('UNVERIFIED');
  state.head = head;
  using fresh = await current();
  expect(fresh.snapshot).not.toBe(second.snapshot);
});

it('spares evidence admitted while an older observation was waiting for the head', async () => {
  const { current, index, state, access } = await fixture();
  await index();
  using old = await current();
  const { head } = state;
  const pending = Promise.withResolvers<string | null>();
  vi.spyOn(access.git, 'head').mockReturnValueOnce(pending.promise);
  const delayed = current();
  await setImmediate();
  state.source = 'd'.repeat(40);
  await index();
  using latest = await current();
  pending.resolve(head);
  await expect(delayed).rejects.toThrow('UNVERIFIED');
  expect(old.signal.aborted).toBe(true);
  await latest.verify();
});

it('retires the former model when another admission observes an incompatible descriptor', async () => {
  const { current, index, deps } = await fixture();
  await index();
  using lease = await current();
  const embedding = deps.embedding;
  deps.embedding = syntheticEmbedding(syntheticEncoder(128));
  await expect(current()).rejects.toThrow('INCOMPATIBLE');
  deps.embedding = embedding;
  await expect(lease.verify()).rejects.toThrow('INCOMPATIBLE');
});

it('lets an independent waiter hydrate after the first cold caller cancels', async () => {
  const { index, current, access } = await fixture();
  await index();
  const pause = pauseTree(access.git);
  const cancelled = new AbortController();
  const first = current(cancelled.signal);
  await pause.started;
  const second = current();
  await setImmediate();
  cancelled.abort();
  pause.resume();
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  using lease = await second;
  await lease.verify();
  using warm = await current();
  expect(warm.corpus).toBe(lease.corpus);
});

it('bounds the hydration queue and frees a cancelled slot before the active read settles', async () => {
  const { index, current, access, state } = await fixture();
  await index();
  const reads = state.reads;
  const pause = pauseTree(access.git);
  const active = current();
  await pause.started;
  const failures: string[] = [];
  async function wait(cancel = signal) {
    try {
      using lease = await current(cancel);
      return lease.snapshot;
    } catch (error) {
      failures.push((error as Error).message);
      return null;
    }
  }
  const controller = new AbortController();
  const queued = Array.from({ length: 8 }, (_, i) => wait(i === 3 ? controller.signal : signal));
  const overflow = wait();
  await setImmediate();
  controller.abort(new Error('cancelled'));
  await queued[3];
  const replacement = wait();
  const nextOverflow = wait();
  await setImmediate();
  const early = failures.slice();
  pause.resume();
  using lease = await active;
  const results = await Promise.all([...queued, overflow, replacement, nextOverflow]);
  expect(early).toEqual(['CACHE_UNAVAILABLE', 'cancelled', 'CACHE_UNAVAILABLE']);
  expect(results.filter(Boolean)).toEqual(Array<string>(8).fill(lease.snapshot));
  expect(await replacement).toBe(lease.snapshot);
  expect(state.reads - reads).toBe(1);
});

it('invalidates leases as soon as narrowing is reserved, even when publication fails', async () => {
  const { index, current, reader, store, deps, access, owner, id } = await fixture();
  await index();
  const service = operations(deps, store, reader);
  const lease = await current();
  const close = vi.spyOn(lease.corpus, 'close');
  const review = await service.discover(owner, id, signal);
  vi.spyOn(access.git, 'write').mockRejectedValueOnce(new Error('PUSH_REFUSED'));
  const result = await service.start(owner, id, { action: 'reindex', requestId: 'narrow', expectedHead: review.head,
    generation: review.generation, expectedSource: review.source, discovery: review.fingerprint, selected: [0] });
  expect(result.reason).toBe('PUSH_REFUSED');
  lease[Symbol.dispose]();
  expect(close).toHaveBeenCalledTimes(1);
  await expect(current()).rejects.toThrow('UNVERIFIED');
});

it('accounts for retained data and live retirees, never bypassing the 80 MiB limit', async () => {
  const { current, reader, index, id } = await fixture();
  await index();
  const prepare = retrieval.prepareCorpus;
  let charge = 80 * 1024 ** 2 + 1;
  const closed = vi.fn();
  using _prepares = vi.spyOn(retrieval, 'prepareCorpus').mockImplementation((...args) => {
    const corpus = prepare(...args);
    return { ...corpus, bytes: charge, close() { closed(); corpus.close(); } };
  });
  await expect(current()).rejects.toThrow('LIMIT_EXCEEDED');
  expect(closed).toHaveBeenCalledTimes(1);
  charge--;
  const live = await current();
  reader.clear(id);
  await expect(current()).rejects.toThrow('CACHE_UNAVAILABLE');
  live[Symbol.dispose]();
  using next = await current();
  expect(next.corpus.entries).toHaveLength(3);
});

it('admits 19,020 decoded vectors with room for search indexes instead of retaining their wire charge', async () => {
  const files = new Map<string, string>([['README.md', '# First'], ['empty.md', ' ']]);
  for (let i = 0; i < 1001; i++) files.set(`docs/${i}.md`, `# Guide ${i} edition 1\n${'# Section\n'.repeat(18)}`);
  const { index, current, state } = await fixture(files);
  await index();
  const wire = [...state.tree.values()].reduce((bytes, text) => bytes + Buffer.byteLength(text), 0);
  expect(wire).toBeGreaterThan(50_000_000);
  using lease = await current();
  expect(lease.corpus.entries).toHaveLength(19_020);
  expect(lease.corpus.bytes).toBeGreaterThan(29_214_720);
  expect(lease.corpus.bytes).toBeLessThan(64 * 1024 ** 2);
}, 120_000);

it('charges shared file metadata once and accounts for retained record text and term storage', async () => {
  const { index, state } = await fixture(new Map([['a.md', '# One\n# Two']]));
  await index();
  const [shard] = validateSnapshot(state.tree).files;
  const { file, records } = shard!;
  function charge(path: string, extra: string) {
    const corpus = retrieval.prepareCorpus([{ ...shard!, file: { ...file, path },
      records: records.map(record => ({ ...record, title: record.title + extra,
        terms: [...record.terms, extra], frequencies: [...record.frequencies, 1] })) }], 384);
    corpus.close();
    return corpus.bytes;
  }
  const base = charge(file.path, 'a');
  const text = '海'.repeat(60);
  expect(charge(file.path + text, 'a') - base).toBe(120);
  expect(charge(file.path, 'a' + text) - base).toBeGreaterThanOrEqual(480);
});

it('evicts the least recently used idle snapshot without closing an active borrower', async () => {
  const { reader, current, index, connect, adopt, owner } = await fixture();
  await index();
  using first = await current();
  const active = vi.spyOn(first.corpus, 'close');
  async function add(key: string) {
    connect(key);
    await adopt(key, 'review');
    using lease = await reader.current(owner, key, signal);
    return vi.spyOn(lease.corpus, 'close');
  }
  const second = await add('second');
  const third = await add('third');
  await add('fourth');
  const recent = await reader.current(owner, 'second', signal);
  recent[Symbol.dispose]();
  await add('fifth');
  expect(active).not.toHaveBeenCalled();
  expect(second).not.toHaveBeenCalled();
  expect(third).toHaveBeenCalledTimes(1);
  await first.verify();
});

it('bounds even live retired snapshots to four and frees capacity on final disposal', async () => {
  const { reader, current, index, state } = await fixture();
  await index();
  const live = [];
  for (let i = 0; i < 4; i++) {
    live.push(await current());
    reader.clear();
  }
  const reads = state.reads;
  await expect(current()).rejects.toThrow('CACHE_UNAVAILABLE');
  expect(state.reads).toBe(reads);
  for (const lease of live) lease[Symbol.dispose]();
  using renewed = await current();
  await renewed.verify();
});

it('owns immutable multilingual entries, equivalent spans and exactly one decoded vector per record', async () => {
  const { state, index } = await fixture();
  await index();
  const { files } = validateSnapshot(state.tree);
  expect(() => retrieval.prepareCorpus(files, 128)).toThrow('INCOMPATIBLE');
  const corpus = retrieval.prepareCorpus(files, 384);
  expect(corpus.entries).toHaveLength(3);
  const copies = corpus.entries.filter(entry => entry.record.kind === 'section');
  expect(copies[0]!.record.id).not.toBe(copies[1]!.record.id);
  expect(copies[0]!.duplicateKey).toBe(copies[1]!.duplicateKey);
  expect(Object.isFrozen(copies[0]!.record.terms)).toBe(true);
  expect(Object.isFrozen(copies[0]!.file)).toBe(true);
  expect(JSON.stringify(corpus)).not.toContain(files[0]!.vectors[0]!.data);
  const vectorBytes = 3 * 384 * Float32Array.BYTES_PER_ELEMENT;
  expect(corpus.bytes).toBeGreaterThan(vectorBytes);
  const sample = new Float32Array(384).fill(2);
  for (let i = 0; i < 3; i++) {
    expect(corpus.score(i, sample, (a, b) => a.reduce((n, x, j) => n + x * b[j]!, 0))).toBe(2);
  }
  corpus.close();
  corpus.close();
  expect(() => corpus.score(0, sample, () => 0)).toThrow();
});

it('uses the verified GitHub default ref and remote information head on every verification', async () => {
  const { current, access, index, state, deps } = await fixture();
  const original = deps.access;
  deps.access = async (...args) => ({ ...await original(...args), host: 'github.com' });
  await index();
  let remote = state.head!;
  let branch = 'trunk';
  let repositoryId = 42;
  const git = githubPublication({
    ref: async () => ({ sha: remote, etag: null }),
    request: async () => ({ sha: remote, parents: [], author: { name: 'Fixture' }, message: '' }),
    createCommitOnBranch: async () => { throw new Error('Unexpected write'); },
  }, { readTree: async () => state.tree, publish: async () => { throw new Error('Unexpected write'); } });
  const reader = githubSource('42', async path => path === '' ? { id: repositoryId, default_branch: branch }
    : { ref: `refs/heads/${branch}`, object: { type: 'commit', sha: state.source } });
  deps.access = async () => ({ ...access, git, reader, host: 'github.com', writable: false });
  using first = await current();
  await first.verify();
  remote = 'e'.repeat(40);
  await expect(first.verify()).rejects.toThrow('STALE');
  remote = state.head!;
  using second = await current();
  branch = 'nouveau';
  await expect(second.verify()).rejects.toThrow('STALE');
  branch = 'trunk';
  using restored = await current();
  repositoryId = 43;
  await expect(current()).rejects.toThrow('Repository binding changed');
  repositoryId = 42;
  expect(restored.signal.aborted).toBe(true);
});

it('checks Classic Git committed tips and the live generation without a GitHub grant', async () => {
  const { db, connector, owner, connectionId: id, binding, git } = await connectedFixture();
  const deps: InformationDeps = {
    db, embedding: syntheticEmbedding(),
    localGeneration: (requester, key) => connector.resolve(key, requester)?.generation,
    access: async () => ({ reader: connector.informationSource(binding), git: connector.informationPublication(binding),
      generation: binding.generation, writable: true, author: 'Software Factory' }),
  };
  const service = createRepositoryInformationModule(deps);
  const page = await service.discover(owner, id, signal);
  await service.start(owner, id, { action: 'index', expectedHead: null, requestId: 'index', selected: [0],
    generation: page.generation, expectedSource: page.source, discovery: page.fingerprint });
  const reader = evidenceReader(deps, informationStore(db));
  onTestFinished(reader.stop);
  using lease = await reader.current(owner, id, signal);
  expect(lease.corpus.entries).toHaveLength(1);
  await lease.verify();
  git('commit', '--allow-empty', '-qm', 'next');
  await expect(lease.verify()).rejects.toThrow('STALE');
});
