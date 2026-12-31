import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson } from '../../core/security/digest.js';
import * as telemetry from '../../core/telemetry/logger.js';
import { sanitizeAttributes } from '../../core/telemetry/sanitize.js';
import { ProviderFailure } from '../artifacts/module.js';
import { connectedFixture } from '../repo-connectors/local-git/fixtures.test-helper.js';
import { cpuFixture, syntheticEmbedding, syntheticEncoder } from './encoder.test-helper.js';
import { evaluationFixture, reviewAll } from './evaluation.test-helper.js';
import { githubPublication } from './github-publication.js';
import { githubSource } from './github-source.js';
import { recipes } from './model-catalog.js';
import { createRepositoryInformationModule, defaultRankingPolicy } from './module.js';
import { operations } from './operations.js';
import { treeDigest } from './publication.js';
import * as ranking from './ranking.js';
import { fixtureRanking } from './ranking.test-helper.js';
import { evidenceReader } from './reader.js';
import * as retrieval from './retrieval.js';
import { EvidenceFailure, grantBytes } from './selection.js';
import * as snapshots from './snapshot.js';
import { validateSnapshot } from './snapshot.js';
import { informationStore } from './store.js';
import type { EvidenceSelection, InformationDeps } from './types.js';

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

it('copies both policies before access and never opens a disabled semantic channel or grants truncated hits', async () => {
  const { service, owner, id, index, deps } = await fixture(new Map([
    ['one.js', 'export function WindUp() {}'], ['two.js', 'export function Unwind() {}'],
  ]));
  onTestFinished(service.stop);
  await index();
  const channels = { ...retrieval.defaultRetrievalPolicy, semantic: false, lexical: false, graph: false };
  const adapter = fixtureRanking();
  const settings = { ...adapter.defaults(channels), limit: 1 };
  const policy = { ...settings, weights: { ...settings.weights } };
  const input = { text: 'WindUp', expanded: ['Unwind'] };
  using access = vi.spyOn(deps, 'access');
  using open = vi.spyOn(deps.embedding, 'open');
  for (const invalid of [{ ...settings, limit: 21 }, { ...settings, threshold: NaN }, adapter.defaults()]) {
    await expect(service.search(owner, id, input, signal, channels, invalid)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  }
  expect(access).not.toHaveBeenCalled();
  const pending = service.search(owner, id, input, signal, channels, policy);
  channels.semantic = true;
  policy.limit = 20;
  policy.weights.exact = 0;
  const result = await pending;
  expect(result.hits.map(hit => hit.title)).toEqual(['WindUp']);
  channels.semantic = false;
  const all = await service.search(owner, id, input, signal, channels);
  expect(all.hits.map(hit => hit.title)).toEqual(['WindUp', 'Unwind']);
  expect(open).not.toHaveBeenCalled();
  const resolve = (index: number) => service.resolve(owner, id, { snapshot: result.snapshot!, id: all.hits[index]!.id }, signal);
  await expect(resolve(1)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(resolve(0)).resolves.toMatchObject({ text: 'WindUp()' });
});

it('validates explicit ranking against the connection adapter before using its scores', async () => {
  const encoder = syntheticEncoder();
  const adapter = ranking.rankingAdapter(encoder.descriptor, { model: 'local', threshold: 0.85, corroboration: 0.7 });
  const selected = { ...syntheticEmbedding(encoder), ranking: adapter };
  const binding = { ...syntheticEmbedding(), forConnection: () => selected };
  const { service, owner, connectionId: id, index } = await evaluationFixture(texts, binding);
  onTestFinished(service.stop);
  await index();
  const policy = { ...adapter.defaults() };
  const pending = service.search(owner, id, { text: '海温' }, signal, retrieval.defaultRetrievalPolicy, policy);
  policy.threshold = 0.5;
  expect(await pending).toMatchObject({ reason: null, support: 'direct' });
  await expect(service.search(owner, id, { text: '海温' }, signal, retrieval.defaultRetrievalPolicy, policy))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
});

it('binds the selected admission profile to the checked recipe, not the process default or caller', async () => {
  const files = new Map([['music.md', '# Orchestra\nStrings and woodwinds']]);
  const encoder = syntheticEncoder();
  encoder.similarity = () => 0.55;
  const pack = recipes.find(recipe => recipe.id === 'bekko8')!;
  const selected = syntheticEmbedding({ ...encoder, descriptor: pack.descriptor });
  const binding = { ...syntheticEmbedding(), forConnection: () => selected };
  const { service, owner, connectionId: id, index } = await evaluationFixture(files, binding);
  onTestFinished(service.stop);
  await index();
  const input = { text: '乐器' };
  const search = (model: string, threshold: number) => service.search(owner, id, input, signal, retrieval.defaultRetrievalPolicy,
    { ...defaultRankingPolicy(model), threshold });
  const result = await service.search(owner, id, input, signal);
  expect(result).toMatchObject({ reason: null, support: 'related', warning: 'PARTIAL_EVIDENCE' });
  await expect(search('granite', 0.9)).resolves.toMatchObject({ reason: 'INCOMPATIBLE', hits: [], snapshot: null });
  await expect(search('bekko8', 0.8)).resolves.toMatchObject({ reason: 'BELOW_THRESHOLD', hits: [], snapshot: null });
  await expect(service.resolve(owner, id, { snapshot: result.snapshot!, id: result.hits[0]!.id }, signal))
    .resolves.toMatchObject({ text: files.get('music.md') });
});

it('rejects unknown input recipes rather than using a known model threshold', async () => {
  const descriptor = { ...recipes[0]!.descriptor, inputRecipe: 'f'.repeat(64) };
  const embedding = syntheticEmbedding({ ...syntheticEncoder(), descriptor });
  const { service, owner, connectionId: id, index } = await evaluationFixture(texts, embedding);
  onTestFinished(service.stop);
  await index();
  await expect(service.search(owner, id, { text: '海温' }, signal)).resolves.toMatchObject({
    reason: 'INCOMPATIBLE', hits: [], snapshot: null,
  });
});

it.each(['unbound', 'changed'] as const)('rejects %s synthetic descriptors before granting exact hits', async mode => {
  const encoder = syntheticEncoder();
  const descriptor = { ...encoder.descriptor };
  const embedding = syntheticEmbedding({ ...encoder, descriptor });
  const binding = mode === 'unbound' ? { descriptor, open: embedding.open } : embedding;
  if (mode === 'changed') descriptor.assetDigest = 'c'.repeat(64);
  const { service, owner, connectionId: id, index } = await evaluationFixture(texts, binding);
  onTestFinished(service.stop);
  expect((await index()).state).toBe('current');
  await expect(service.search(owner, id, { text: '海温' }, signal)).resolves.toMatchObject({
    reason: 'INCOMPATIBLE', hits: [], snapshot: null,
  });
});

it('rejects conflicting release and adapter bindings, including pack drift during search', async () => {
  const pack = recipes[0]!;
  const encoder = { ...syntheticEncoder(), descriptor: pack.descriptor };
  const embedding = syntheticEmbedding(encoder);
  const { service, owner, connectionId: id, index, deps } = await evaluationFixture(texts, embedding);
  onTestFinished(service.stop);
  expect((await index()).state).toBe('current');
  const search = () => service.search(owner, id, { text: '海温' }, signal);
  const denied = { reason: 'INCOMPATIBLE', hits: [], snapshot: null };
  deps.embedding = { ...embedding, ranking: ranking.rankingAdapter(pack.descriptor, fixtureRanking().defaults()) };
  await expect(search()).resolves.toMatchObject(denied);
  deps.embedding = { ...embedding, pack: recipes[1]! };
  await expect(search()).resolves.toMatchObject(denied);
  deps.embedding = { ...embedding, pack };
  await expect(search()).resolves.toMatchObject({ support: 'direct' });
  const original = encoder.query;
  encoder.query = (...args) => {
    deps.embedding = { ...embedding, pack: { ...pack, descriptor: recipes[1]!.descriptor } };
    return original(...args);
  };
  await expect(search()).resolves.toMatchObject(denied);
});

it('authorizes only selected hits from one checked search, not rejected or truncated candidates', async () => {
  const files = new Map([
    ['first.js', 'export function TrimSail(angle) {}'], ['second.js', 'export function Unfurl() {}'],
    ['note.md', '# Ocean'], ['extra.js', 'export function Fold() {}'],
  ]);
  const encoder = syntheticEncoder(2);
  encoder.encode = async inputs => inputs.map(() => Float32Array.of(1, 0));
  encoder.query = async () => Float32Array.of(0, 1);
  const { service, owner, connectionId: id, deps, index } = await evaluationFixture(files, syntheticEmbedding(encoder));
  onTestFinished(service.stop);
  await index();
  const input = { text: 'TrimSail', expanded: ['Unfurl', 'Fold'], limit: 1 };
  const all = await service.candidates(owner, id, input, signal);
  expect(all.candidates.length).toBe(4);
  const excluded = [all.candidates.find(item => item.title === 'Fold')!.sourceId];
  using access = vi.spyOn(deps, 'access');
  using retrieve = vi.spyOn(retrieval, 'retrieve');
  using query = vi.spyOn(encoder, 'query');
  await expect(service.search(owner, id, { ...input, limit: 0 }, signal)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(access.mock.calls.length).toBe(0);
  const request = service.search(owner, id, { ...input, excluded }, signal);
  input.expanded.length = 0;
  const result = await request;
  expect([access.mock.calls.length, retrieve.mock.calls.length, query.mock.calls.length]).toEqual([2, 1, 1]);
  expect(result.reason).toBeNull();
  expect([result.hits.length, result.rejected]).toEqual([1, 1]);
  expect(result.hits[0]!.title === 'TrimSail').toBe(true);
  const resolve = (entry: string, exclusions: string[] = []) =>
    service.resolve(owner, id, { id: entry, snapshot: result.snapshot!, excluded: exclusions }, signal)
      .then(() => null, (error: unknown) => error instanceof EvidenceFailure ? error.code : 'unexpected');
  const selected = result.hits[0]!.id;
  expect(await resolve(selected)).toBe('ACCESS_DENIED');
  for (const candidate of all.candidates) {
    expect(await resolve(candidate.id, excluded)).toBe(candidate.id === selected ? null : 'ACCESS_DENIED');
  }
  const partial = await service.search(owner, id, { text: '`TrimSail` `Fold`', excluded }, signal);
  expect(partial.support).toBe('related');
  expect(partial.warning).toBe('PARTIAL_EVIDENCE');
  expect(partial.gaps).toEqual([{ start: 12, end: 16 }]);
  const blocked = await service.search(owner, id, { ...input, excluded: all.candidates.map(item => item.id) }, signal);
  expect(blocked.reason).toBe('NO_MATCH');
  expect(blocked.snapshot).toBeNull();
});

it('distinguishes an empty search index from a missing one without opening the encoder', async () => {
  const { service, owner, id, index, deps, state } = await fixture(new Map([['guide.md', ' ']]));
  onTestFinished(service.stop);
  const search = () => service.search(owner, id, { text: 'TrimSail' }, signal);
  expect((await search()).reason).toBe('NOT_INDEXED');
  await index();
  using open = vi.spyOn(deps.embedding, 'open');
  const empty = await search();
  expect(empty.reason).toBe('EMPTY');
  expect(empty.snapshot).toBeNull();
  expect(open.mock.calls.length).toBe(0);
  expect(state.writes).toBe(1);
});

it('distinguishes no candidates and below threshold from failed or cancelled searches and permits retry', async () => {
  const { service, owner, id, index, deps, state } = await fixture(new Map([['helm.js', 'export function TrimSail(angle) {}']]));
  onTestFinished(service.stop);
  const query = (text: string, cancel = signal) => service.search(owner, id, { text }, cancel);
  await index();
  expect((await query(' ')).reason).toBe('NO_MATCH');
  const model = await deps.embedding.open(signal);
  using encode = vi.spyOn(model, 'query');
  encode.mockImplementationOnce(async () => {
    throw new Error('MODEL_UNAVAILABLE');
  });
  expect((await query('TrimSail')).reason).toBe('MODEL_UNAVAILABLE');
  const controller = new AbortController();
  encode.mockImplementationOnce(async () => {
    controller.abort();
    throw controller.signal.reason;
  });
  expect((await query('TrimSail', controller.signal)).reason).toBe('CANCELLED');
  const low = await query('breakwater');
  expect(low.reason).toBe('BELOW_THRESHOLD');
  expect([low.hits.length, low.rejected]).toEqual([0, 1]);
  expect(low.snapshot).toBeNull();
  expect((await query('TrimSail')).support).toBe('direct');
  expect(state.writes).toBe(1);
});

it('rechecks the information head after ranking no hits and access after a failed model call', async () => {
  const { service, owner, id, index, state, deps } = await fixture();
  onTestFinished(service.stop);
  await index();
  const search = () => service.search(owner, id, { text: '海温' }, signal);
  const head = state.head;
  const rank = ranking.rank;
  using finish = vi.spyOn(ranking, 'rank');
  finish.mockImplementationOnce((...args) => {
    const ranked = rank(...args);
    state.head = 'c'.repeat(40);
    return ranked;
  });
  const changed = await service.search(owner, id, { text: ' ' }, signal);
  expect(changed.reason).toBe('STALE');
  expect(changed.snapshot).toBeNull();
  state.head = head;
  const old = await search();
  const encoder = await deps.embedding.open(signal);
  using encode = vi.spyOn(encoder, 'query');
  encode.mockImplementationOnce(async () => {
    state.allowed = false;
    throw new Error('MODEL_UNAVAILABLE');
  });
  const failed = await search();
  expect(failed.reason).toBe('ACCESS_DENIED');
  expect(failed.snapshot).toBeNull();
  expect([failed.hits.length, failed.rejected, failed.gaps.length]).toEqual([0, 0, 0]);
  state.allowed = true;
  await expect(service.resolve(owner, id, { snapshot: old.snapshot!, id: old.hits[0]!.id }, signal))
    .rejects.toMatchObject({ code: 'UNVERIFIED' });
});

it('rechecks access when the encoder fails during cold verification of an adopted index', async () => {
  const { index, connect, adopt, owner, deps, state, reader } = await fixture();
  await index();
  connect('adopter');
  await adopt('adopter', 'approve');
  const search = () => reader.search(owner, 'adopter', { text: '海温' }, signal);
  const encoder = await deps.embedding.open(signal);
  using encode = vi.spyOn(encoder, 'encode');
  encode.mockImplementationOnce(async () => {
    state.allowed = false;
    throw new Error('MODEL_UNAVAILABLE');
  });
  const denied = await search();
  expect(denied.reason).toBe('ACCESS_DENIED');
  expect(denied.snapshot).toBeNull();
  expect(denied.hits.length).toBe(0);
  state.allowed = true;
  encode.mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
  expect((await search()).reason).toBe('MODEL_UNAVAILABLE');
  expect((await search()).support).toBe('direct');
  expect(state.writes).toBe(1);
});

it.each([
  ['search', 'MODEL_UNAVAILABLE'], ['candidates', 'MODEL_UNAVAILABLE'],
  ['search', 'ACCESS_DENIED'], ['search', 'STALE'],
] as const)('keeps a sibling grant only on unchanged authority during cold %s recheck: %s', async (method, reason) => {
  const { index, connect, adopt, owner, deps, state, reader } = await fixture();
  await index();
  const id = 'adopter';
  connect(id);
  await adopt(id, 'approve');
  const query = { text: '海温' };
  const { access } = deps;
  const { source } = state;
  let sibling: EvidenceSelection | undefined;
  using probe = vi.spyOn(deps, 'access');
  const encoder = await deps.embedding.open(signal);
  using encode = vi.spyOn(encoder, 'encode');
  encode.mockImplementationOnce(async () => {
    probe.mockImplementationOnce(async (...args) => {
      // A second request hydrates the same key before the first recheck completes.
      const grant = await reader.search(owner, id, query, signal);
      sibling = { snapshot: grant.snapshot!, id: grant.hits[0]!.id };
      if (reason === 'ACCESS_DENIED') state.allowed = false;
      if (reason === 'STALE') state.source = 'c'.repeat(40);
      return access(...args);
    });
    throw new Error('MODEL_UNAVAILABLE');
  });
  expect(await reader[method](owner, id, query, signal)).toMatchObject({ reason, snapshot: null });
  state.allowed = true;
  state.source = source;
  expect(sibling).toBeDefined();
  const resolved = reader.resolve(owner, id, sibling!, signal);
  if (reason === 'MODEL_UNAVAILABLE') await expect(resolved).resolves.toMatchObject({ text: '海温(valeur)' });
  else await expect(resolved).rejects.toMatchObject({ code: 'UNVERIFIED' });
});

it('checks consent before releasing a ranking failure and never retries ranking on the error path', async () => {
  const { service, owner, id, index, deps } = await fixture();
  onTestFinished(service.stop);
  await index();
  using finish = vi.spyOn(ranking, 'rank').mockImplementationOnce(() => {
    deps.db.prepare("UPDATE repository_information_scope SET revision='changed' WHERE connection_id=?").run(id);
    throw new Error('private diagnostic');
  });
  const result = await service.search(owner, id, { text: '海温' }, signal);
  expect(result.reason).toBe('UNVERIFIED');
  expect(result.snapshot).toBeNull();
  expect(result.hits.length).toBe(0);
  expect(finish.mock.calls.length).toBe(1);
});

it('keeps only sanitized aggregate search metrics on success and failure', async () => {
  const { service, owner, id, index, deps } = await fixture(new Map([
    ['helm.js', 'export function TrimSail(angle) {}'], ['guide.md', '# Tide\n[details](helm.js#TrimSail)'],
  ]));
  onTestFinished(service.stop);
  await index();
  const encoder = await deps.embedding.open(signal);
  using events = vi.spyOn(telemetry, 'logEvent');
  const search = () => service.search(owner, id, { text: 'TrimSail' }, signal);
  const result = await search();
  expect(result.support).toBe('direct');
  using encode = vi.spyOn(encoder, 'query');
  encode.mockRejectedValueOnce(new Error('private diagnostic'));
  const failed = await search();
  expect(failed.reason).toBe('FAILED');
  expect([failed.rejected, failed.hits.length, failed.gaps.length]).toEqual([0, 0, 0]);
  const logs = events.mock.calls;
  expect(logs.length).toBe(2);
  for (const [i, [level, event, attrs, error]] of logs.entries()) {
    expect(event === 'INFORMATION_SEARCH').toBe(true);
    expect(level).toBe('debug');
    expect(error === undefined).toBe(true);
    expect(Number.isFinite(attrs?.['duration_ms'])).toBe(true);
    const expected = {
      duration_ms: attrs!['duration_ms'], outcome: i ? 'FAILED' : 'direct', count: i ? 0 : 2, selected: i ? 0 : 1,
      'search.policy_version': result.queryPolicyVersion, 'search.rejected': i ? 0 : 1,
      'search.exact': i ? 0 : 1, 'search.lexical': i ? 0 : 1, 'search.semantic': i ? 0 : 2, 'search.graph': i ? 0 : 1,
    };
    expect(isDeepStrictEqual(attrs, expected)).toBe(true);
    expect(isDeepStrictEqual(sanitizeAttributes(attrs!), expected)).toBe(true);
  }
});

it('keeps a new folder out of search until explicitly reviewed and indexed', async () => {
  const files = new Map([['first.js', 'export function TrimSail(angle) {}']]);
  const { service, owner, id, index, state } = await fixture(files);
  onTestFinished(service.stop);
  await index();
  files.set('new/extra.js', 'export function Unfurl() {}');
  state.source = 'e'.repeat(40);
  const search = () => service.search(owner, id, { text: 'Unfurl' }, signal);
  expect((await search()).reason).toBe('STALE');
  const review = await service.discover(owner, id, signal);
  expect(review.groups.find(group => group.directory === 'new')?.approved).toBe(false);
  const refreshed = await service.start(owner, id, {
    action: 'reindex', generation: state.generation, expectedHead: state.head, expectedSource: review.source,
    requestId: 'keep-approved', discovery: review.fingerprint, selected: review.groups.filter(g => g.approved).map(g => g.position),
  });
  expect(refreshed.state).toBe('current');
  expect((await search()).hits.length).toBe(0);
  await index();
  expect((await search()).support).toBe('direct');
});

it('resolves every permitted ID, rejects changed refs and narrowed permissions before release', async () => {
  const bytes = Buffer.from('# 第一\r\nUn.\r\n# 海洋\r\nTempérature 🌊.\r\n');
  const { service, owner, id, state, index, access } = await fixture(new Map([
    ['a.md', bytes.toString()], ['b.js', 'export function 翻訳(mot) { return mot; }'],
  ]));
  onTestFinished(service.stop);
  await index();
  const original = access.reader.read;
  const read = vi.spyOn(access.reader, 'read');
  const search = () => service.candidates(owner, id, { text: '翻訳' }, signal);
  const result = await search();
  expect(result.candidates).toHaveLength(3);
  const resolve = (selection: EvidenceSelection) => service.resolve(owner, id, selection, signal);
  for (const { id: evidence, kind, signature, path, start, end } of result.candidates) {
    const selection = { snapshot: result.snapshot!, id: evidence };
    const section = await resolve(selection);
    expect(section).toEqual({ ...selection, commit: state.source, blob: read.mock.calls.at(-1)![1].blob,
      path, start, end, kind, text: kind === 'section' ? bytes.subarray(start, end).toString() : '翻訳(mot)' });
    if (kind === 'declaration') expect(section.text).toBe(signature);
  }
  expect(read).toHaveBeenCalledTimes(3);
  const selection = { snapshot: result.snapshot!, id: result.candidates[0]!.id };
  const source = state.source;
  read.mockImplementationOnce(async (...args) => {
    state.source = 'd'.repeat(40);
    return original(...args);
  });
  await expect(resolve(selection)).rejects.toMatchObject({ code: 'STALE' });
  state.source = source;
  await expect(resolve(selection)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  const fresh = { ...selection, snapshot: (await search()).snapshot! };
  read.mockImplementationOnce(async (...args) => {
    state.allowed = false;
    return original(...args);
  });
  await expect(resolve(fresh)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  state.allowed = true;
  await search();
  await expect(resolve(fresh)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).toHaveBeenCalledTimes(5);
  expect(state.writes).toBe(1);
});

it('binds membership to one owner, connection, query and original exclusions without trusting mutable results', async () => {
  const { service, owner, id, access, index, connect, adopt } = await fixture();
  onTestFinished(service.stop);
  await index();
  connect('second');
  await adopt('second', 'approve');
  const search = (excluded: string[]) => service.candidates(owner, id, { text: '海洋', excluded }, signal);
  const first = await search([]);
  const guide = first.candidates.find(item => item.path === 'guide.md')!;
  const blocked = [guide.sourceId];
  const restricted = await search(blocked);
  expect(restricted.snapshot).not.toBe(first.snapshot);
  const selection = { snapshot: restricted.snapshot!, id: restricted.candidates[0]!.id };
  restricted.candidates[0]!.id = guide.id;
  const read = vi.spyOn(access.reader, 'read');
  const resolve = (input: EvidenceSelection) => service.resolve(owner, id, input, signal);
  await expect(resolve(selection)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(resolve({ ...selection, id: guide.id, excluded: blocked })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(resolve({ ...selection, excluded: [selection.id, ...blocked] })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  const altered = [...blocked, selection.id];
  Object.defineProperty(altered, 'slice', { value: () => blocked });
  await expect(resolve({ ...selection, excluded: altered })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(resolve({ ...selection, excluded: ['bad'] })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(resolve({ ...selection, snapshot: 'z'.repeat(8192) })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(service.resolve({ id: 'different' }, id, selection, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  await expect(service.resolve(owner, 'second', selection, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).not.toHaveBeenCalled();
  const pending = resolve({ ...selection, excluded: blocked });
  blocked.push(selection.id);
  await expect(pending).resolves.toMatchObject({ text: '海温(valeur)' });
  expect(read).toHaveBeenCalledOnce();
});

it('requires an admitted unblocked graph origin after a batch-shifted bridge copy is excluded', async () => {
  const guide = '# Hinge\nlatch [ref](hub.md#rotor)\n';
  const files = new Map([['guide.md', guide], ['copy.md', `# Intro\n${guide}`], ['hub.md', '# Rotor'],
    ['extra.md', '# Link\nlatch [ref](hub.md#rotor)']]);
  for (let i = 0; i < 70; i++) files.set(`docs/${i}.md`, `note ${i}`);
  const encoder = syntheticEncoder(2);
  encoder.encode = async inputs => inputs.map(text => inputs.length === 1 && !text.includes('Rotor') ?
    Float32Array.of(1, 0) : Float32Array.of(0, 1));
  encoder.query = async () => Float32Array.of(1, 0);
  const { service, owner, connectionId: id, deps, index } = await evaluationFixture(files, syntheticEmbedding(encoder));
  onTestFinished(service.stop);
  await index();
  const search = (text: string) => service.candidates(owner, id, { text }, signal);
  const first = await search('latch');
  const hub = first.candidates.find(hit => hit.path === 'hub.md')!;
  const bridge = first.candidates.find(hit => hit.path === 'guide.md')!;
  const copy = first.candidates.find(hit => hit.path === 'copy.md')!;
  const extra = first.candidates.find(hit => hit.path === 'extra.md')!;
  expect(hub.observations.map(item => item.channel)).toEqual(['graph', 'graph']);
  expect(hub.observations.map(item => item.originId)).toContain(extra.id);
  expect(copy.duplicateKey).toBe(bridge.duplicateKey);
  hub.observations = [{ channel: 'semantic', rank: 1, score: 1 }];
  const read = vi.spyOn((await deps.access(owner, id)).reader, 'read');
  const selection = { id: hub.id, snapshot: first.snapshot!, excluded: [copy.sourceId, extra.id] };
  await expect(service.resolve(owner, id, selection, signal)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(service.resolve(owner, id, { ...selection, id: bridge.id }, signal)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(read).not.toHaveBeenCalled();
  await expect(service.resolve(owner, id, { ...selection, excluded: [copy.id] }, signal)).resolves.toMatchObject({ text: '# Rotor' });
  const direct = await search('Rotor latch');
  await expect(service.resolve(owner, id, { ...selection, snapshot: direct.snapshot! }, signal))
    .resolves.toMatchObject({ text: '# Rotor' });
  expect(read).toHaveBeenCalledTimes(2);
});

it('expires old queries, evicts oldest grants and never revives them after invalidation', async () => {
  const { service, owner, id, index, access } = await fixture();
  onTestFinished(service.stop);
  await index();
  const search = async () => {
    const result = await service.candidates(owner, id, { text: '温' }, signal);
    return { snapshot: result.snapshot!, id: result.candidates[0]!.id };
  };
  const resolve = (input: EvidenceSelection) => service.resolve(owner, id, input, signal);
  const read = vi.spyOn(access.reader, 'read');
  const first = await search();
  for (let i = 0; i < 7; i++) await search();
  const last = await search();
  await expect(resolve(first)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  const now = Date.now();
  using clock = vi.spyOn(Date, 'now').mockReturnValue(now + 300_001);
  await expect(resolve(last)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  clock.mockRestore();
  const before = await search();
  service.clearRetry(id);
  await search();
  await expect(resolve(before)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).not.toHaveBeenCalled();
});

it('retires a query when the observed principal changes, even if restored before the next read', async () => {
  const { service, owner, deps, id, index, access } = await fixture();
  onTestFinished(service.stop);
  await index();
  const first = await service.candidates(owner, id, { text: '温' }, signal);
  const resolve = () => service.resolve(owner, id, { snapshot: first.snapshot!, id: first.candidates[0]!.id }, signal);
  const read = vi.spyOn(access.reader, 'read');
  vi.spyOn(deps, 'access').mockResolvedValueOnce({ ...access, author: 'replacement' });
  await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).not.toHaveBeenCalled();
});

it('revokes previous handles on a late generation failure while filtering a selection', async () => {
  const { service, owner, deps, id, index, access, state } = await fixture();
  onTestFinished(service.stop);
  await index();
  const first = await service.candidates(owner, id, { text: '温' }, signal);
  const resolve = () => service.resolve(owner, id, { snapshot: first.snapshot!, id: first.candidates[0]!.id }, signal);
  const read = vi.spyOn(access.reader, 'read');
  const before = retrieval.exclusions;
  using blocked = vi.spyOn(retrieval, 'exclusions').mockImplementationOnce(async (...args) => {
    deps.localGeneration = () => undefined;
    return before(...args);
  });
  await expect(resolve()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  deps.localGeneration = () => state.generation;
  await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).not.toHaveBeenCalled();
  expect(blocked).toHaveBeenCalledOnce();
});

it('does not mistake a malformed checked tree for a generic provider failure', async () => {
  const { service, owner, id, index, state } = await fixture();
  await index();
  state.tree.set('schema.json', '{}');
  expect(await service.candidates(owner, id, { text: '温' }, signal))
    .toEqual({ reason: 'UNVERIFIED', snapshot: null, candidates: [] });
});

it('retires a pending folder review on a late hydration denial', async () => {
  const { service, owner, id, index, access } = await fixture();
  await index();
  const pending = await reviewAll(service, owner, id);
  vi.spyOn(access.git, 'commit').mockRejectedValueOnce(new ProviderFailure(403));
  expect(await service.candidates(owner, id, { text: '温' }, signal)).toMatchObject({ reason: 'ACCESS_DENIED' });
  await expect(service.plan(owner, id, { ...pending, action: 'reindex' })).rejects.toThrow('ACTION_UNAVAILABLE');
});

it('retires confirmed read denial even when the caller cancels while waiting for that read', async () => {
  const { service, owner, id, index, access } = await fixture();
  onTestFinished(service.stop);
  await index();
  const { candidates, snapshot } = await service.candidates(owner, id, { text: '温' }, signal);
  const resolve = (cancel: AbortSignal) => service.resolve(owner, id, { snapshot: snapshot!, id: candidates[0]!.id }, cancel);
  const controller = new AbortController();
  const read = vi.spyOn(access.reader, 'read').mockImplementationOnce(async () => {
    controller.abort();
    throw new ApiFailure('ACCESS_DENIED');
  });
  await expect(resolve(controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  await expect(resolve(signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).toHaveBeenCalledOnce();
});

it('rejects a known nonmember even with no exclusions and expires an outstanding grant during read', async () => {
  const { service, owner, id, state, index, access } = await fixture();
  onTestFinished(service.stop);
  await index();
  const evidence = validateSnapshot(state.tree).files[0]!.records[0]!.id;
  const search = (text: string) => service.candidates(owner, id, { text }, signal);
  const select = (snapshot: string) => service.resolve(owner, id, { snapshot, id: evidence }, signal);
  const original = access.reader.read;
  const read = vi.spyOn(access.reader, 'read');
  await expect(select((await search(' ')).snapshot!)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(read).not.toHaveBeenCalled();
  const start = Date.now();
  using clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  read.mockImplementationOnce(async (...args) => {
    clock.mockReturnValue(start + 300_000);
    return original(...args);
  });
  await expect(select((await search('温')).snapshot!)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).toHaveBeenCalledOnce();
});

it('rejects substituted blobs, consent drift, revoked reads and deadlines without leaking provider details', async () => {
  const { service, owner, id, index, access, deps } = await fixture(new Map([['note.md', 'sample']]));
  onTestFinished(service.stop);
  await index();
  const read = vi.spyOn(access.reader, 'read');
  const resolve = async (cancel = signal) => {
    const result = await service.candidates(owner, id, { text: 'sample' }, signal);
    return service.resolve(owner, id, { snapshot: result.snapshot!, id: result.candidates[0]!.id }, cancel);
  };
  using events = vi.spyOn(telemetry, 'logEvent');
  await expect(resolve(AbortSignal.abort())).rejects.toMatchObject({ code: 'CANCELLED' });
  await expect(resolve(AbortSignal.abort(new DOMException('deadline', 'TimeoutError')))).rejects.toMatchObject({ code: 'TIMEOUT' });
  expect(read).not.toHaveBeenCalled();
  read.mockRejectedValueOnce(new Error('provider canary'));
  await expect(resolve()).rejects.toMatchObject({ code: 'FAILED', message: 'FAILED' });
  for (const data of ['tamper', 'short', 'a\0bdef']) {
    read.mockResolvedValueOnce(Buffer.from(data));
    await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  }
  read.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
  await expect(resolve()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(resolve()).resolves.toMatchObject({ text: 'sample' });
  read.mockImplementationOnce(async () => {
    deps.db.prepare("UPDATE repository_information_scope SET revision='new' WHERE connection_id=?").run(id);
    return Buffer.from('sample');
  });
  await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(events.mock.calls).toContainEqual(['debug', 'INFORMATION_CANDIDATES', { count: 1 }]);
  expect(events.mock.calls).toContainEqual(['debug', 'INFORMATION_RESOLUTION', { count: 1 }]);
  expect(events.mock.calls.every(call => call.length === 3 && Object.keys(call[2]!).join() === 'count' &&
    [0, 1].includes(Number(call[2]!['count'])))).toBe(true);
});

it('retires the grant if the selected section digest disagrees with a verified blob', async () => {
  const { service, owner, id, index, access } = await fixture(new Map([['note.md', '# First\n# Second']]));
  onTestFinished(service.stop);
  await index();
  const prepare = retrieval.prepareCorpus;
  using corrupt = vi.spyOn(retrieval, 'prepareCorpus').mockImplementationOnce((files, dimensions) => {
    const [first, second] = files[0]!.records;
    if (first?.kind !== 'section' || second?.kind !== 'section') throw new Error('Expected two sections');
    first.digest = second.digest;
    return prepare(files, dimensions);
  });
  const { snapshot, candidates } = await service.candidates(owner, id, { text: 'First' }, signal);
  const read = vi.spyOn(access.reader, 'read');
  const resolve = (title: string) =>
    service.resolve(owner, id, { snapshot: snapshot!, id: candidates.find(hit => hit.title === title)!.id }, signal);
  await expect(resolve('First')).rejects.toMatchObject({ code: 'UNVERIFIED' });
  await expect(resolve('Second')).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).toHaveBeenCalledOnce();
  expect(corrupt).toHaveBeenCalledOnce();
});

it('distinguishes missing, building, unverified and incompatible snapshots before loading evidence', async () => {
  const { service, index, id, owner, deps, state, store } = await fixture();
  onTestFinished(service.stop);
  const search = () => service.candidates(owner, id, { text: '海洋' }, signal);
  expect((await search()).reason).toBe('NOT_INDEXED');
  await index();
  const result = await search();
  const selection = { id: result.candidates[0]!.id, snapshot: result.snapshot! };
  const receipt = store.latest(id, state.generation)!;
  deps.db.prepare(`INSERT INTO repository_information_operations
    (connection_id,generation,request_id,fingerprint,repository_key,source_commit,digest,marker,author_hash,state,adopted)
    VALUES (?,1,'busy','busy',?,?,'','busy','busy','staging',0)`).run(id, receipt.repositoryKey, state.source);
  await expect(service.resolve(owner, id, selection, signal)).rejects.toMatchObject({ code: 'BUILDING' });
  const pending = store.pending(receipt.repositoryKey)!;
  store.dispatch(pending.sequence, receipt.digest);
  expect((await search()).reason).toBe('UNVERIFIED');
  store.finish(pending.sequence, null);
  deps.embedding = syntheticEmbedding(syntheticEncoder(2));
  expect((await search()).reason).toBe('INCOMPATIBLE');
});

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
  const release = vi.spyOn(encoder, 'release');
  const reads = vi.spyOn(access.reader, 'read');
  using cold = await current();
  using warm = await current();
  await warm.verify();
  expect(warm.corpus).toBe(cold.corpus);
  expect(reads).toHaveBeenCalledTimes(3);
  expect(infer).toHaveBeenCalledTimes(3);
  expect(release).toHaveBeenCalledOnce();
  reader.clear(id);
  const wrong = syntheticEncoder(128);
  const discarded = vi.spyOn(wrong, 'release');
  vi.spyOn(deps.embedding, 'open').mockResolvedValueOnce(wrong);
  await expect(current()).rejects.toThrow('MODEL_UNAVAILABLE');
  expect(discarded).toHaveBeenCalledOnce();
  infer.mockImplementationOnce(async () => [Float32Array.of(1, ...Array<number>(383).fill(0))]);
  await expect(current()).rejects.toThrow('INCOMPATIBLE');
  expect(release).toHaveBeenCalledTimes(2);
  expect(state.writes).toBe(1);
});

it('still reproduces adopted v5 bytes for a cold lexical search and never opens an encoder for a warm one', async () => {
  const { deps, service, owner, id, index, state, access } = await fixture();
  onTestFinished(service.stop);
  const encoder = syntheticEncoder(16);
  const selected = syntheticEmbedding(encoder);
  const fallback = syntheticEmbedding();
  const wrong = vi.spyOn(fallback, 'open');
  deps.embedding = { ...fallback, forConnection: connection => connection === id ? selected : fallback };
  await index();
  state.head = 'c'.repeat(40);
  const page = await service.discover(owner, id, signal);
  expect((await service.start(owner, id, { ...await reviewAll(service, owner, id), requestId: 'adopted',
    action: 'adopt', expectedSource: page.source, expectedHead: page.head, generation: state.generation })).state).toBe('current');
  const policy = { exact: false, lexical: true, semantic: false, graph: false, perChannel: 1, graphSeeds: 1, graphFanOut: 1 };
  const search = () => service.candidates(owner, id, { text: 'mer' }, signal, policy);
  const open = vi.spyOn(selected, 'open');
  const query = vi.spyOn(encoder, 'query');
  const release = vi.spyOn(encoder, 'release');
  open.mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
  expect(await search()).toEqual({ reason: 'MODEL_UNAVAILABLE', candidates: [], snapshot: null });
  const cold = await search();
  expect(cold.candidates).toMatchObject([{ observations: [{ channel: 'lexical' }] }]);
  const read = vi.spyOn(access.reader, 'read');
  open.mockRejectedValue(new Error('MODEL_UNAVAILABLE'));
  expect((await search()).candidates).toEqual(cold.candidates);
  expect(read).not.toHaveBeenCalled();
  expect(query).not.toHaveBeenCalled();
  expect(wrong).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledOnce();
  expect(state.writes).toBe(1);
});

it('isolates encoder queue overflow from admitted queries, warm leases and lexical grants', async () => {
  const { reader, owner, id, deps, current, index, state } = await fixture(new Map([['guide.md', 'guide']]));
  const cpu = await cpuFixture();
  onTestFinished(cpu.close);
  deps.embedding = cpu;
  await index();
  const query = { text: 'guide' };
  const lexical = { ...retrieval.defaultRetrievalPolicy, exact: false, semantic: false, graph: false };
  const grant = await reader.candidates(owner, id, query, signal, lexical);
  const selection = { snapshot: grant.snapshot!, id: grant.candidates[0]!.id };
  using lease = await current();
  const { reads } = state;
  const blocker = await cpu.open(signal);
  const pending = Array.from({ length: 10 }, () => reader.candidates(owner, id, query, signal));
  const unavailable = { reason: 'MODEL_UNAVAILABLE', candidates: [], snapshot: null };
  try {
    expect(await Promise.race(pending)).toEqual(unavailable);
    // Check before eight successful searches would normally evict the oldest grant.
    await expect.soft(reader.resolve(owner, id, selection, signal)).resolves.toMatchObject({ text: 'guide' });
  } finally {
    await blocker.release();
  }
  const results = await Promise.all(pending);
  expect.soft(results.filter(result => result.reason !== null)).toEqual([unavailable, unavailable]);
  await expect.soft(lease.verify()).resolves.toBeUndefined();
  expect((await reader.candidates(owner, id, query, signal, lexical)).reason).toBeNull();
  expect(state.reads).toBe(reads);
});

it('refuses out-of-budget observations from a selected adapter instead of issuing an oversized grant', async () => {
  const { deps, store, owner, id, index } = await fixture(new Map([
    ['guide.md', '# Relay\n[x](target.md#x) [y](target.md#y)\n# Relay two\n[x](target.md#x) [y](target.md#y)'],
    ['target.md', '# X\n# Y'],
  ]));
  await index();
  const policy = { ...retrieval.defaultRetrievalPolicy, exact: false, semantic: false, perChannel: 1 };
  const { lexical, graph } = retrieval.retrievalChannels;
  const reader = evidenceReader(deps, store, {
    ...retrieval.retrievalChannels,
    async exact() { throw new Error('Exact disabled'); },
    async semantic() { throw new Error('Semantic disabled'); },
    lexical: input => lexical({ ...input, limit: 2 }),
    graph: (corpus, seeds, blocked, signal) => graph(corpus, seeds, blocked, signal, retrieval.defaultRetrievalPolicy),
  });
  onTestFinished(reader.stop);
  const over = { reason: 'LIMIT_EXCEEDED', candidates: [], snapshot: null };
  expect(await reader.candidates(owner, id, { text: 'Relay' }, signal, policy)).toEqual(over);
  expect(await reader.candidates(owner, id, { text: 'two' }, signal, policy)).toEqual(over);
  expect.soft(await reader.candidates(owner, id, { text: 'two' }, signal,
    { ...policy, perChannel: 4, graphFanOut: 1 })).toEqual(over);
  expect.soft(await reader.candidates(owner, id, { text: 'Relay' }, signal,
    { ...policy, perChannel: 4, graphSeeds: 1 })).toEqual(over);
  const direct = await reader.candidates(owner, id, { text: 'two' }, signal, { ...policy, graph: false });
  expect(direct.candidates).toMatchObject([{ title: 'Relay two', observations: [{ channel: 'lexical' }] }]);
  const unproven = evidenceReader(deps, store, {
    ...retrieval.retrievalChannels,
    graph: (...args) => graph(...args).map(hit => ({ ...hit, observations: [] })),
  });
  onTestFinished(unproven.stop);
  expect(await unproven.candidates(owner, id, { text: 'two' }, signal, policy))
    .toEqual({ reason: 'UNVERIFIED', candidates: [], snapshot: null });
});

it('does not grant graph evidence from a separate definition on old or upgraded snapshots', async () => {
  const { index, reader, owner, id } = await fixture(new Map([
    ['map.md', '# Beacon\n[go][r] [local](other.md#near)\n\n# Notes\n\n[r]: target.md#rotor'],
    ['target.md', '# Rotor'], ['other.md', '# Near'],
  ]));
  const build = snapshots.buildSnapshot;
  using old = vi.spyOn(snapshots, 'buildSnapshot').mockImplementationOnce((input, cancel) =>
    build({ ...input, reproduceGraph5: true }, cancel));
  await index();
  expect(old).toHaveBeenCalledOnce();
  const search = (text: string, excluded: string[] = []) => reader.candidates(owner, id, { text, excluded }, signal,
    { ...retrieval.defaultRetrievalPolicy, semantic: false });
  const notes = (await search('Notes')).candidates[0]!.id;
  expect((await search('Beacon', [notes])).candidates.map(hit => hit.title)).toEqual(['Beacon']);
  await index();
  expect((await search('Beacon', [notes])).candidates.map(hit => hit.title).sort()).toEqual(['Beacon', 'Near']);
});

it('never expands a link whose destination falls outside the origin passage', async () => {
  const { index, reader, owner, id, state } = await fixture(new Map([
    ['map.md', 'voie '.padEnd(4095) + '[go](target.md#rotor)'], ['target.md', '# Rotor'],
  ]));
  await index();
  const map = validateSnapshot(state.tree).files.find(shard => shard.file.path === 'map.md')!;
  const [first, continuation] = map.records;
  expect(first!.end).toBe(4096);
  const result = await reader.candidates(owner, id, { text: 'voie', excluded: [continuation!.id] }, signal,
    { ...retrieval.defaultRetrievalPolicy, semantic: false });
  expect(result.candidates.map(item => item.path)).toEqual(['map.md']);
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
  let charge = 80 * 1024 ** 2 - grantBytes + 1;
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

it('bounds concurrent warm exclusion work and releases the slot on disposal', async () => {
  const { index, reader, current, owner, id, state } = await fixture();
  await index();
  const excluded = [validateSnapshot(state.tree).files.find(file => file.file.path === 'guide.md')!.records[0]!.sourceId];
  const search = () => reader.candidates(owner, id, { text: '温', excluded }, signal);
  using leases = new DisposableStack();
  for (let i = 0; i < 16; i++) leases.use(await current());
  expect(await search()).toMatchObject({ snapshot: null, reason: 'CACHE_UNAVAILABLE' });
  leases.dispose();
  expect((await search()).candidates.map(item => item.path)).toEqual(['calcul.js']);
});

it('keeps idle evidence grants when a fifth cold snapshot cannot be verified', async () => {
  const { reader, index, connect, adopt, owner, id, access } = await fixture();
  await index();
  const { candidates, snapshot } = await reader.candidates(owner, id, { text: '温' }, signal);
  for (const key of ['second', 'third', 'fourth', 'fifth']) {
    connect(key);
    await adopt(key, 'review');
    if (key === 'fifth') break;
    using lease = await reader.current(owner, key, signal);
    await lease.verify();
  }
  vi.spyOn(access.git, 'readTree').mockRejectedValueOnce(new Error('CACHE_UNAVAILABLE'));
  await expect(reader.current(owner, 'fifth', signal)).rejects.toThrow('CACHE_UNAVAILABLE');
  const selection = { snapshot: snapshot!, id: candidates[0]!.id };
  await expect(reader.resolve(owner, id, selection, signal)).resolves.toMatchObject(selection);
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
  const { current, access, index, state, deps, service, owner, id } = await fixture();
  onTestFinished(service.stop);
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
  const result = await service.candidates(owner, id, { text: '温' }, signal);
  const selection = { snapshot: result.snapshot!, id: result.candidates[0]!.id };
  repositoryId = 43;
  await expect(current()).rejects.toThrow('Repository binding changed');
  await expect(service.resolve(owner, id, selection, signal)).rejects.toMatchObject({ code: 'STALE' });
  repositoryId = 42;
  expect(restored.signal.aborted).toBe(true);
  await expect(service.resolve(owner, id, selection, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  branch = '..';
  expect((await service.candidates(owner, id, { text: '温' }, signal)).reason).toBe('STALE');
});

it('checks Classic Git committed tips and the live generation without a GitHub grant', async () => {
  const { db, connector, owner, connectionId: id, binding, git, root } = await connectedFixture();
  const deps: InformationDeps = {
    db, embedding: syntheticEmbedding(),
    localGeneration: (requester, key) => connector.resolve(key, requester)?.generation,
    access: async () => ({ reader: connector.informationSource(binding), git: connector.informationPublication(binding),
      generation: binding.generation, writable: true, author: 'Software Factory' }),
  };
  const service = createRepositoryInformationModule(deps);
  onTestFinished(service.stop);
  const page = await service.discover(owner, id, signal);
  await service.start(owner, id, { action: 'index', expectedHead: null, requestId: 'index', selected: [0],
    generation: page.generation, expectedSource: page.source, discovery: page.fingerprint });
  const reader = evidenceReader(deps, informationStore(db));
  onTestFinished(reader.stop);
  using lease = await reader.current(owner, id, signal);
  expect(lease.corpus.entries).toHaveLength(1);
  await lease.verify();
  const result = await service.candidates(owner, id, { text: 'initial' }, signal);
  const selection = { snapshot: result.snapshot!, id: result.candidates[0]!.id };
  writeFileSync(join(root, 'README.md'), 'dirty');
  await expect(service.resolve(owner, id, selection, signal)).resolves.toMatchObject({ text: 'initial\n' });
  renameSync(root, `${root}-old`);
  mkdirSync(root);
  await expect(service.resolve(owner, id, selection, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  renameSync(root, `${root}-swapped`);
  renameSync(`${root}-old`, root);
  await expect(service.resolve(owner, id, selection, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  git('commit', '--allow-empty', '-qm', 'next');
  await expect(lease.verify()).rejects.toThrow('STALE');
});
