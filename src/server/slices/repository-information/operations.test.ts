import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as logger from '../../core/telemetry/logger.js';
import { BeforeDispatchFailure, ProviderFailure } from '../artifacts/module.js';
import { informationStatus } from '../../../shared/slices/repository-information/schemas.js';
import { connectedFixture } from '../repo-connectors/local-git/fixtures.test-helper.js';
import { createRepositoryInformationModule, localEmbedding } from './module.js';
import { corpusV1, evaluationFixture, reviewAll } from './evaluation.test-helper.js';
import { syntheticEmbedding, syntheticEncoder } from './encoder.test-helper.js';
import { collectInventory, IndexLimit, selectInventory } from './inventory.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { reproduceStructure, validateSnapshot } from './snapshot.js';
import { informationStore } from './store.js';
import { githubPublication } from './github-publication.js';
import { legacySchemaText } from './legacy.js';
import { v2SchemaText, v3SchemaText } from './historical.js';
import { policyVersion as currentPolicy } from './policy.js';
import { defaultRecipe, selectedRecipe } from './model-catalog.js';
import { packStore } from './packs.js';
import { fixtureModel, fixtureBytes } from './fixture-model.test-helper.js';

vi.setConfig({ testTimeout: 300_000 });

it('requires reviewed model bytes even for Markdown and releases the lease on a failed file', async () => {
  const { service, owner, connectionId: id, deps, state, index } = await evaluationFixture(new Map([['home.md', 'Text']]));
  const root = await mkdtemp(join(tmpdir(), 'model-'));
  const recipe = fixtureModel('cls');
  const request = vi.fn(async (url: string | URL | Request) =>
    new Response(new Uint8Array(fixtureBytes.get(recipe.files.find(file => file.url === url)!.name)!)));
  const encoder = syntheticEncoder(2);
  encoder.descriptor = recipe.descriptor;
  const release = vi.fn();
  const open = vi.fn(async () => ({ ...encoder, release }));
  const { languagePacks } = await import('./catalog.js');
  deps.packs = packStore(root, request, [...languagePacks, recipe]);
  deps.embedding = { descriptor: recipe.descriptor, pack: recipe, open };
  try {
    const page = await service.discover(owner, id, new AbortController().signal);
    expect(page.groups[0]!.requiresPack).toBe(true);
    expect((await index()).reason).toBe('PACK_MISSING');
    const selection = { action: 'index' as const, discovery: page.fingerprint, selected: [0] };
    const view = await service.plan(owner, id, selection);
    if ('reason' in view) throw new Error(view.reason);
    expect(view.files.map(file => file.name)).toContain('onnx/model.onnx');
    expect(request).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    vi.spyOn(encoder, 'encode').mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
    expect(await service.start(owner, id, { ...selection, requestId: 'approved', expectedHead: null, expectedSource: page.source,
      generation: page.generation, planDigest: view.digest })).toMatchObject({ reason: 'MODEL_UNAVAILABLE' });
    expect(request).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledOnce();
    expect(state.writes).toBe(0);
    expect((await index()).state).toBe('current');
    expect(state.writes).toBe(1);
    state.head = 'c'.repeat(40);
    const adopt = { ...await reviewAll(service, owner, id), action: 'adopt' as const };
    const plan = await service.plan(owner, id, adopt);
    if ('reason' in plan) throw new Error(plan.reason);
    expect(plan.files.every(file => file.installed)).toBe(true);
    expect((await service.start(owner, id, { ...adopt, requestId: 'adopt', expectedHead: state.head, expectedSource: page.source,
      generation: page.generation, planDigest: plan.digest })).state).toBe('current');
    expect(state.writes).toBe(1);
    expect(request).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledTimes(3);
    for (const file of recipe.files) await deps.packs.remove(file);
    const refresh = { ...await reviewAll(service, owner, id), action: 'reindex' as const };
    const unchanged = await service.plan(owner, id, refresh);
    if ('reason' in unchanged) throw new Error(unchanged.reason);
    expect(unchanged).toMatchObject({ files: [], missingBytes: 0 });
    const read = vi.spyOn((await deps.access(owner, id)).reader, 'read');
    expect(await service.start(owner, id, { ...refresh, requestId: 'offline', expectedHead: state.head,
      expectedSource: page.source, generation: page.generation, planDigest: unchanged.digest })).toMatchObject({ state: 'current' });
    expect(read).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(3);
    expect(state.writes).toBe(1);
    state.source = 'd'.repeat(40);
    expect((await index()).reason).toBe('PACK_MISSING');
    expect(request).toHaveBeenCalledTimes(3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('requires a matching cold v5 recipe but permits an explicit local rebuild without old vectors', async () => {
  const original = syntheticEncoder();
  original.descriptor = defaultRecipe.descriptor;
  const { deps, index, state, service, owner, connectionId: id } =
    await evaluationFixture(new Map([['guide.md', 'a']]), syntheticEmbedding(original));
  expect((await index()).state).toBe('current');
  const head = state.head;
  const next = syntheticEncoder();
  next.descriptor = selectedRecipe('bekko25').descriptor;
  const encode = vi.spyOn(next, 'encode');
  deps.embedding = syntheticEmbedding(next);
  expect((await service.status(owner, id)).state).toBe('stale');
  state.head = 'c'.repeat(40);
  expect((await service.status(owner, id)).reason).toBe('INCOMPATIBLE');
  expect(state.writes).toBe(1);
  expect(encode).not.toHaveBeenCalled();
  state.head = head;
  expect((await index()).state).toBe('current');
  expect(encode).toHaveBeenCalledOnce();
  expect(state.writes).toBe(2);
  expect(validateSnapshot(state.tree).manifest.indexMetadata.embedding).toEqual(next.descriptor);
});

it('retires model consent when a connection changes recipe before the transfer', async () => {
  const { service, owner, deps, state, connectionId: id } = await evaluationFixture(new Map([['guide.md', 'a']]));
  const root = await mkdtemp(join(tmpdir(), 'approval-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const request = vi.fn<typeof fetch>();
  deps.packs = packStore(root, request);
  let selected = 'bekko8';
  deps.embedding = localEmbedding(deps.packs, () => selected);
  const selection = { ...await reviewAll(service, owner, id), action: 'index' as const };
  const plan = await service.plan(owner, id, selection);
  if ('reason' in plan) throw new Error(plan.reason);
  expect(plan.packs.some(pack => pack.id === selected)).toBe(true);
  const { generation, source } = await service.status(owner, id);
  const command = { ...selection, requestId: 'old', planDigest: plan.digest, generation, expectedHead: null, expectedSource: source! };
  selected = 'granite311';
  await expect(service.start(owner, id, command)).rejects.toThrow('ACTION_UNAVAILABLE');
  selected = 'bekko8';
  await expect(service.start(owner, id, command)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(state.writes).toBe(0);
  expect(request).not.toHaveBeenCalled();
});

it('revokes a staged publication if the selected recipe changes at the dispatch boundary', async () => {
  const { deps, owner, state, connectionId: id, index } = await evaluationFixture(new Map([['guide.md', 'a']]));
  const { git } = await deps.access(owner, id);
  const write = git.write.bind(git);
  vi.spyOn(git, 'write').mockImplementationOnce((...args) => {
    const other = syntheticEncoder();
    other.descriptor = selectedRecipe('bekko25').descriptor;
    deps.embedding = syntheticEmbedding(other);
    return write(...args);
  });
  expect((await index()).reason).toBe('PACK_REVIEW_CHANGED');
  expect(state.writes).toBe(0);
});

it.each(['index', 'adopt'] as const)('does not process %s sources if review expires during encoder handoff', async action => {
  const { service, deps, owner, connectionId: id, state, index } = await evaluationFixture(new Map([['guide.md', 'a']]));
  if (action === 'adopt') {
    await index();
    state.generation++;
    const access = deps.access;
    deps.access = async (...args) => ({ ...await access(...args), writable: false });
  }
  const read = vi.spyOn((await deps.access(owner, id)).reader, 'read');
  const encoder = syntheticEncoder();
  const encode = vi.spyOn(encoder, 'encode'), release = vi.fn<() => Promise<void>>();
  const opening = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  deps.embedding.open = async () => {
    opening.resolve();
    await resume.promise;
    return { ...encoder, release };
  };
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const page = await service.discover(owner, id, new AbortController().signal);
  const work = service.start(owner, id, { action, generation: page.generation, requestId: 'handoff',
    discovery: page.fingerprint, expectedHead: page.head, expectedSource: page.source, selected: [0] });
  await Promise.race([opening.promise, work]);
  clock.mockReturnValue(Date.now() + 300_001);
  resume.resolve();
  expect((await work).reason).toBe('PACK_REVIEW_CHANGED');
  expect.soft(read).not.toHaveBeenCalled();
  expect.soft(encode).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
  expect(state.writes).toBe(action === 'index' ? 0 : 1);
});

it('verifies cold v4 bytes without an encoder or write, then upgrades only on separate approval', async () => {
  const texts = new Map([['home.md', '![**bold**](hidden) [empty](empty.md)\n' + 'word '.repeat(830)], ['empty.md', ' ']]);
  const { service, owner, connectionId: id, state, deps, index } = await evaluationFixture(texts);
  const open = vi.spyOn(deps.embedding, 'open');
  const { reader } = await deps.access(owner, id);
  // Preserve the original v4 fixture blob IDs, before resolution tests required real Git object IDs.
  reader.list = async () => [...texts].map(([path, text]) =>
    ({ path, blob: sha256Hex(text).slice(0, 40), size: Buffer.byteLength(text) }));
  const signal = new AbortController().signal;
  const pin = await reader.pin(signal);
  const inventory = selectInventory(await collectInventory(reader, pin, signal), [0]);
  const tree = await reproduceStructure({ reader, pin, inventory, author: 'Fixture', now: () => new Date(0) }, signal);
  // Measured on the original v4 writer, including alt text, a word across byte 4096 and an omitted link.
  expect(sha256Hex(tree.get('schema.json')!)).toBe('f8c54f1ef55a591edeb6c1551fbd7123c27028e3ec0d13cc64afce5e49c174bf');
  expect(sha256Hex(tree.get('records/0000.json')!)).toBe('cb7a4ffc0fc96f619a2ab00de7d8094d251e5d4d21a87a663b5dffd2e9ca99f6');
  state.tree = new Map(tree);
  state.head = 'a'.repeat(40);
  const offline = createRepositoryInformationModule({ ...deps, embedding: localEmbedding(deps.packs) });
  const review = await reviewAll(offline, owner, id);
  expect(await offline.plan(owner, id, { ...review, action: 'adopt' })).toMatchObject({ files: [], missingBytes: 0 });
  const adopt = async (requestId: string) => {
    const selection = { ...await reviewAll(service, owner, id), action: 'adopt' as const };
    const plan = await service.plan(owner, id, selection);
    if ('reason' in plan) throw new Error(plan.reason);
    return service.start(owner, id, { ...selection, planDigest: plan.digest, requestId, expectedHead: state.head,
      generation: state.generation, expectedSource: { ref: pin.ref, commit: pin.commit } });
  };
  expect((await service.status(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  state.tree.set('manifest.json', tree.get('manifest.json')!.replace('"prunedReferences":[0,1]', '"prunedReferences":[1,0]'));
  expect((await adopt('forged')).reason).toBe('FOREIGN_BRANCH');
  state.tree = new Map(tree);
  expect((await adopt('approved')).reason).toBeNull();
  expect((await createRepositoryInformationModule(deps).status(owner, id)).state).toBe('stale');
  expect(open).not.toHaveBeenCalled();
  expect(state.writes).toBe(0);
  expect((await index()).state).toBe('current');
  expect(state.writes).toBe(1);
  expect(validateSnapshot(state.tree).manifest).toMatchObject({ schemaVersion: 5,
    indexMetadata: { embedding: deps.embedding.descriptor, prunedReferences: [0, 1] } });
});

it('offers only a guarded rebuild to the original owner of a pre-pack v5 Granite head', async () => {
  const old = syntheticEncoder();
  old.descriptor = { ...defaultRecipe.descriptor,
    tokenizerVersion: 'transformers.js@4.3.2:4f2842d568e2724370aec203652a42ac783c7937f8347a1a2cc7506d71f1582f',
    inputRecipe: 'no-prefix:query-single:passage-file-batch16:specials-included:max512',
    quantization: 'model_quint8_avx2:onnxruntime-node@1.30.0:cpu',
    assetDigest: 'fbdac4c1249bd587500f4b6c953c1ffa6e93bb60846fd00682ab562cf403e8d6' };
  const { service, owner, deps, connectionId: id, index, state } =
    await evaluationFixture(new Map([['guide.md', 'old']]), syntheticEmbedding(old));
  expect((await index()).state).toBe('current');
  deps.embedding = localEmbedding(deps.packs);
  expect((await service.status(owner, id)).state).toBe('stale');
  state.head = 'e'.repeat(40);
  expect((await service.status(owner, id)).reason).toBe('INCOMPATIBLE');
  expect(state.writes).toBe(1);
});

it('invalidates an approved language plan before opening a different recipe at equal dimensions', async () => {
  const { service, owner, connectionId: id, state, deps } = await evaluationFixture();
  const selection = { ...await reviewAll(service, owner, id), action: 'index' as const };
  const plan = await service.plan(owner, id, selection);
  if ('reason' in plan) throw new Error(plan.reason);
  const replacement = syntheticEncoder();
  replacement.descriptor = { ...replacement.descriptor, inputRecipe: 'different' };
  deps.embedding = syntheticEmbedding(replacement);
  const open = vi.spyOn(deps.embedding, 'open');
  await expect(service.start(owner, id, { ...selection, requestId: 'stale-plan', planDigest: plan.digest,
    expectedHead: null, generation: state.generation, expectedSource: { ref: 'refs/heads/trunk', commit: state.source } }))
    .rejects.toThrow('ACTION_UNAVAILABLE');
  expect(open).not.toHaveBeenCalled();
  expect(state.writes).toBe(0);
});

it('limits a recent model failure to the reviewed owner, binding and source for five minutes', async () => {
  const { service, owner, connectionId: id, index, state, deps } = await evaluationFixture();
  vi.spyOn(deps.embedding, 'open').mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
  const now = Date.now();
  using clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  expect((await index()).reason).toBe('MODEL_UNAVAILABLE');
  expect(await service.status(owner, id)).toMatchObject({ state: 'not_indexed', reason: 'MODEL_UNAVAILABLE' });
  expect((await service.status({ id: 'other' }, id)).reason).toBeNull();
  expect((await service.status(owner, 'other')).reason).toBeNull();
  state.generation++;
  expect((await service.status(owner, id)).reason).toBeNull();
  state.generation--;
  const original = state.source;
  state.source = 'd'.repeat(40);
  expect((await service.status(owner, id)).reason).toBeNull();
  state.source = original;
  clock.mockReturnValue(now + 299_999);
  expect((await service.status(owner, id)).reason).toBe('MODEL_UNAVAILABLE');
  clock.mockReturnValue(now + 300_000);
  expect((await service.status(owner, id)).reason).toBeNull();
});

it.each(['SOURCE_CHANGED', 'ACCESS_DENIED'])('reports %s to the failed command without leaking the old limit', async reason => {
  const { service, owner, connectionId: id, index, state, deps } = await evaluationFixture();
  vi.spyOn(deps.embedding, 'open').mockImplementationOnce(async () => {
    if (reason === 'SOURCE_CHANGED') state.source = 'd'.repeat(40);
    else state.generation++;
    throw new IndexLimit({ resource: 'Declaration signature', unit: 'tokens', actual: 513, maximum: 512 });
  });
  const result = await index();
  expect(result).toMatchObject({ reason, generation: state.generation, source: { commit: state.source } });
  expect(result.limit).toBeUndefined();
  const poll = await service.status(owner, id);
  expect(poll.reason).toBeNull();
  expect(poll.limit).toBeUndefined();
  expect(state.writes).toBe(0);
});

it('reports a moved head to failed adoption even when the new head is already trusted', async () => {
  const { service, owner, connectionId: id, index, state, deps } = await evaluationFixture();
  const trusted = await index();
  state.head = 'a'.repeat(40);
  vi.spyOn(deps.embedding, 'open').mockImplementationOnce(async () => {
    state.head = trusted.head;
    throw new Error('MODEL_UNAVAILABLE');
  });
  const result = await service.start(owner, id, {
    ...await reviewAll(service, owner, id), action: 'adopt', requestId: 'return-to-trusted',
    generation: state.generation, expectedHead: state.head, expectedSource: trusted.source!,
  });
  expect(result).toMatchObject({ reason: 'HEAD_CHANGED', head: trusted.head });
  expect(await service.status(owner, id)).toMatchObject({ reason: null, head: trusted.head });
  expect(state.writes).toBe(1);
});

it('never masks inspection, adoption or access errors and clears a model failure on denial', async () => {
  const { service, owner, connectionId: id, index, state, deps } = await evaluationFixture();
  const { head } = await index();
  state.source = 'd'.repeat(40);
  vi.spyOn(deps.embedding, 'open').mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
  expect((await index()).reason).toBe('MODEL_UNAVAILABLE');
  const { git } = await deps.access(owner, id);
  vi.spyOn(git, 'commit').mockRejectedValueOnce(new Error('FOREIGN_BRANCH'));
  expect((await service.status(owner, id)).reason).toBe('FOREIGN_BRANCH');
  state.head = 'a'.repeat(40);
  expect((await service.status(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  state.head = head;
  expect((await service.status(owner, id)).reason).toBe('MODEL_UNAVAILABLE');
  state.allowed = false;
  await expect(service.status(owner, id)).rejects.toThrow('ACCESS_DENIED');
  state.allowed = true;
  expect((await service.status(owner, id)).reason).toBeNull();
});

it('reports an adoption model failure to the command but still offers read-only adoption on recheck', async () => {
  const { owner, connectionId: id, index, state, deps } = await evaluationFixture();
  const { head, source } = await index();
  state.generation++;
  const access = await deps.access(owner, id);
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, writable: false }) });
  const adopt = async (requestId: string) => service.start(owner, id, {
    ...await reviewAll(service, owner, id), action: 'adopt', requestId, generation: state.generation,
    expectedHead: head, expectedSource: source!,
  });
  vi.spyOn(deps.embedding, 'open').mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
  expect(await adopt('failed')).toMatchObject({ state: 'blocked', head, reason: 'MODEL_UNAVAILABLE' });
  expect((await service.status(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  expect((await service.recheck(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  expect(await adopt('retry')).toMatchObject({ state: 'current', head, reason: 'ACCESS_DENIED' });
  expect(state.writes).toBe(1);
});

it.each(['ACCESS_DENIED', 'FOREIGN_BRANCH'])('preserves a late %s instead of reporting a staging limit', async reason => {
  const { service, owner, connectionId: id, index, state, deps } = await evaluationFixture();
  await index();
  state.source = 'd'.repeat(40);
  const { git } = await deps.access(owner, id);
  vi.spyOn(deps.embedding, 'open').mockImplementationOnce(async () => {
    vi.spyOn(git, 'commit').mockRejectedValueOnce(new Error(reason));
    throw new Error('LIMIT_EXCEEDED');
  });
  expect((await index()).reason).toBe(reason);
  expect((await service.status(owner, id)).reason).toBe(reason === 'ACCESS_DENIED' ? null : 'LIMIT_EXCEEDED');
});

it('replaces the model failure on a fresh reservation even if that attempt also fails', async () => {
  const { service, owner, connectionId: id, index, state, deps } = await evaluationFixture();
  vi.spyOn(deps.embedding, 'open').mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'))
    .mockRejectedValueOnce(new Error('LIMIT_EXCEEDED'));
  await index();
  expect((await service.status(owner, id)).reason).toBe('MODEL_UNAVAILABLE');
  const next = await service.start(owner, id, { ...await reviewAll(service, owner, id), action: 'index', requestId: 'fresh',
    generation: state.generation, expectedHead: null, expectedSource: (await service.status(owner, id)).source! });
  expect(next.reason).toBe('LIMIT_EXCEEDED');
  expect((await service.status(owner, id)).reason).toBe('LIMIT_EXCEEDED');
});

it('withholds a model failure if the connection is revoked while polling an absent head', async () => {
  const { service, owner, connectionId: id, index, state, deps } = await evaluationFixture();
  vi.spyOn(deps.embedding, 'open').mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
  deps.localGeneration = () => state.generation;
  expect((await index()).reason).toBe('MODEL_UNAVAILABLE');
  const { git } = await deps.access(owner, id);
  vi.spyOn(git, 'head').mockImplementationOnce(async () => {
    deps.localGeneration = () => undefined;
    return null;
  });
  await expect(service.status(owner, id)).rejects.toThrow('ACCESS_DENIED');
  deps.localGeneration = () => state.generation;
  expect((await service.status(owner, id)).reason).toBeNull();
});

it('never mixes vectors from a restored index with different CPU results for the same recipe', async () => {
  const files = new Map([['first.md', 'One'], ['second.md', 'Two']]);
  const { index, deps, owner, connectionId: id, state } = await evaluationFixture(files);
  await index();
  const encoder = syntheticEncoder();
  encoder.encode = async inputs => inputs.map(() => Float32Array.of(-1, ...Array<number>(383).fill(0)));
  const restored = createRepositoryInformationModule({ ...deps, embedding: syntheticEmbedding(encoder) });
  async function refresh(requestId: string) {
    const command = { ...await reviewAll(restored, owner, id), requestId, action: 'reindex' as const,
      expectedSource: (await restored.status(owner, id)).source!, generation: state.generation, expectedHead: state.head };
    expect((await restored.start(owner, id, command)).state).toBe('current');
  }
  await refresh('unchanged');
  files.set('second.md', 'Edited');
  state.source = 'c'.repeat(40);
  await refresh('edited');
  const vectors = validateSnapshot(state.tree).files.flatMap(file => file.vectors);
  expect(vectors.map(vector => Buffer.from(vector.data, 'base64').readFloatLE())).toEqual([-1, -1]);
});

it('rechecks access without reopening an unchanged batch and recomputes foreign vectors from approved files', async () => {
  const encoder = syntheticEncoder();
  const encode = vi.spyOn(encoder, 'encode');
  const embedding = syntheticEmbedding(encoder);
  const open = vi.spyOn(embedding, 'open');
  const { service, owner, connectionId: id, index, state, deps } = await evaluationFixture(undefined, embedding);
  const access = vi.spyOn(deps, 'access');
  const first = await index();
  expect(first.state).toBe('current');
  expect(encode).toHaveBeenCalledTimes(4);
  access.mockClear();
  open.mockClear();
  encode.mockClear();
  expect((await index()).head).toBe(first.head);
  expect(access.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(encode).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(state.writes).toBe(1);
  const valid = new Map(state.tree);
  const { manifest, files } = validateSnapshot(state.tree);
  const shard = manifest.indexMetadata.shards[0]!;
  const vector = files[0]!.vectors[0]!;
  const bytes = Buffer.from(vector.data, 'base64');
  for (let i = 0; i < bytes.length; i += 4) bytes.writeFloatLE(-bytes.readFloatLE(i), i);
  vector.data = bytes.toString('base64');
  const body = canonicalJson(files[0]);
  shard.digest = sha256Hex(body);
  state.tree.set(shard.path, body).set('manifest.json', canonicalJson(manifest));
  expect((await service.status(owner, id)).reason).toBe('FOREIGN_BRANCH');
  state.head = 'f'.repeat(40);
  const review = await reviewAll(service, owner, id);
  const adopt = (requestId: string) => service.start(owner, id, { ...review, requestId, action: 'adopt',
    expectedSource: manifest.source, expectedHead: state.head, generation: state.generation });
  expect(await adopt('forged')).toMatchObject({ state: 'blocked', reason: 'INCOMPATIBLE' });
  expect((await service.status(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  expect(encode).toHaveBeenCalledTimes(4);
  state.tree = valid;
  expect((await adopt('verified')).state).toBe('current');
  expect(encode).toHaveBeenCalledTimes(8);
  expect(state.writes).toBe(1);
});

it('does not preload or read sources when approval expires during grammar acquisition', async () => {
  const { deps, owner, connectionId, index, state } = await evaluationFixture(new Map([['guide.ts', 'class Guide {}']]));
  const { reader } = await deps.access(owner, connectionId);
  const read = vi.spyOn(reader, 'read');
  reader.preload = vi.fn(async () => undefined);
  const lease = deps.packs!.lease;
  using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  vi.spyOn(deps.packs!, 'lease').mockImplementationOnce(async (...args) => {
    const grammar = await lease(...args);
    clock.mockReturnValue(Date.now() + 300_001);
    return grammar;
  });
  expect((await index()).reason).toBe('PACK_REVIEW_CHANGED');
  expect(reader.preload).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(state.writes).toBe(0);
});

it('narrowing survives restart even on failed publication', async () => {
  const { deps, owner, connectionId: id, index, state } = await evaluationFixture();
  const published = await index();
  const access = await deps.access(owner, id);
  const read = vi.spyOn(access.reader, 'read');
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, git: {
    ...access.git, async write() { throw new Error('PUSH_REFUSED'); },
  } }) });
  const signal = new AbortController().signal;
  const earlier = await reviewAll(service, owner, id);
  const review = await service.discover(owner, id, signal);
  const narrow = { generation: review.generation, action: 'reindex' as const, expectedHead: review.head,
    expectedSource: review.source, discovery: review.fingerprint, selected: [1], requestId: 'narrow' };
  const failed = await service.start(owner, id, narrow);
  expect(failed.reason).toBe('PUSH_REFUSED');
  expect(state.head).toBe(published.head);
  const db = new SQLite(deps.db.serialize());
  try {
    const restarted = createRepositoryInformationModule({ ...deps, db });
    const oldScopeAdmitted = (await restarted.status(owner, id)).state === 'current';
    expect(oldScopeAdmitted).toBe(false);
    expect(failed.state).toBe('stale');
    expect(read.mock.calls.map(([, file]) => file.path)).toEqual(['Writer.ts']);
    await expect(service.start(owner, id, { ...narrow, ...earlier, requestId: 'stale' })).rejects.toThrow('ACTION_UNAVAILABLE');
    await expect(restarted.start(owner, id, narrow)).rejects.toThrow('ACTION_UNAVAILABLE');
    await expect(restarted.start(owner, id, { ...narrow, selected: [0] })).rejects.toThrow('REQUEST_ID_REUSED');
    const page = await restarted.discover(owner, id, signal);
    expect(page.groups.map(group => group.approved)).toEqual([false, true, false]);
    read.mockClear();
    const rebuild = { ...narrow, requestId: 'rebuild', discovery: page.fingerprint };
    const rebuilt = await restarted.start(owner, id, rebuild);
    const reusedStage = read.mock.calls.length === 0;
    expect(reusedStage).toBe(false);
    expect(rebuilt).toMatchObject({ state: 'current', counts: { files: 1, symbols: 1 } });
    expect((await restarted.start(owner, id, rebuild)).head).toBe(rebuilt.head);
    await expect(restarted.start(owner, id, { ...rebuild, selected: [0] })).rejects.toThrow('REQUEST_ID_REUSED');
    expect(state.writes).toBe(2);
  } finally { db.close(); }
});

it('never revives an old review, a refused stage or a published scope by changing scope back', async () => {
  const { deps, owner, connectionId: id, index, state } = await evaluationFixture();
  await index();
  const access = await deps.access(owner, id);
  const read = vi.spyOn(access.reader, 'read');
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, git: {
    ...access.git, async write() { throw new Error('PUSH_REFUSED'); },
  } }) });
  const command = async (requestId: string, selected: number[]) => {
    const page = await service.discover(owner, id, new AbortController().signal);
    return { requestId, generation: page.generation, expectedHead: page.head, expectedSource: page.source,
      discovery: page.fingerprint, action: 'reindex' as const, selected };
  };
  const stale = await command('old-review', [0, 1, 2]);
  const first = await service.start(owner, id, await command('narrow', [1]));
  expect(first.state).toBe('stale');
  read.mockRejectedValueOnce(new Error('unavailable'));
  const back = await service.start(owner, id, await command('back', [0, 1, 2]));
  expect(back).toMatchObject({ state: 'stale', reason: 'FAILED' });
  await expect(service.start(owner, id, stale)).rejects.toThrow('ACTION_UNAVAILABLE');
  read.mockClear();
  expect((await service.start(owner, id, await command('narrow-again', [1]))).reason).toBe('PUSH_REFUSED');
  expect(read.mock.calls.map(([, file]) => file.path)).toEqual(['Writer.ts']);
  expect(state.writes).toBe(1);
});

it('does not admit a reverted wider snapshot or treat it as approval for adoption', async () => {
  const { owner, connectionId: id, index, state, service, deps } = await evaluationFixture();
  const broad = await index();
  const wider = state.tree;
  const page = await service.discover(owner, id, new AbortController().signal);
  const narrow = { requestId: 'narrow', generation: page.generation, expectedHead: page.head, expectedSource: page.source,
    discovery: page.fingerprint, action: 'reindex' as const, selected: [1] };
  const current = await service.start(owner, id, narrow);
  expect(current.counts?.files).toBe(1);
  state.tree = wider;
  expect(await service.status(owner, id)).toMatchObject({ state: 'blocked', reason: 'FOREIGN_BRANCH' });
  state.head = broad.head;
  expect((await service.status(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  const next = await service.discover(owner, id, new AbortController().signal);
  expect(next.groups.map(group => group.approved)).toEqual([false, true, false]);
  const read = vi.spyOn((await deps.access(owner, id)).reader, 'read');
  const result = await service.start(owner, id, { ...narrow, action: 'adopt', requestId: 'restore', discovery: next.fingerprint });
  expect(result.reason).toBe('FOREIGN_BRANCH');
  expect(read).not.toHaveBeenCalled();
  expect(state.writes).toBe(2);
});

it('rechecks the local binding after a status read and before returning approved counts', async () => {
  const { owner, connectionId: id, index, state, deps } = await evaluationFixture();
  await index();
  const access = await deps.access(owner, id);
  let live = true;
  const service = createRepositoryInformationModule({ ...deps, localGeneration: () => live ? state.generation : undefined,
    access: async () => ({ ...access, git: { ...access.git, async readTree() {
      live = false;
      return state.tree;
    } } }),
  });
  expect(await service.status(owner, id)).toMatchObject({ state: 'blocked', counts: null, reason: 'ACCESS_DENIED' });
});

it('does not transfer approvals on reconnect or from a foreign manifest and adopts read-only without publishing', async () => {
  const { deps, owner, connectionId: id, index, state } = await evaluationFixture();
  await index();
  state.generation++;
  const access = await deps.access(owner, id);
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, writable: false }) });
  const page = await service.discover(owner, id, new AbortController().signal);
  expect(page.groups.every(group => !group.approved)).toBe(true);
  expect((await service.status(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  const read = vi.spyOn(access.reader, 'read');
  const command = { requestId: 'adopt', generation: page.generation, expectedHead: page.head, expectedSource: page.source,
    action: 'adopt' as const, discovery: page.fingerprint, selected: [0, 1, 2] };
  expect(await service.start(owner, id, command)).toMatchObject({ state: 'current', reason: 'ACCESS_DENIED' });
  expect(read).toHaveBeenCalledTimes(4);
  const restarted = createRepositoryInformationModule(deps);
  const reviewed = await restarted.discover(owner, id, new AbortController().signal);
  expect(reviewed.groups.every(group => group.approved)).toBe(true);
  const renamed = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader: {
    ...access.reader, pin: async () => ({ repositoryId: '42', ref: 'refs/heads/renamed', commit: state.source }),
  } }) });
  expect((await renamed.status(owner, id)).state).toBe('stale');
  const other = await renamed.discover(owner, id, new AbortController().signal);
  expect(other.groups.some(group => group.approved)).toBe(false);
  expect(state.writes).toBe(1);
});

it.each(['migrated', 'revoked'])('allows read-only verification of a compatible %s head only at full scope', async condition => {
  const texts = new Map([['README.md', ' '], ['notes/blank.md', ' ']]);
  const { deps, owner, connectionId: id, state, index } = await evaluationFixture(texts);
  expect((await index()).state).toBe('empty');
  deps.db.prepare('DELETE FROM repository_information_scope WHERE connection_id=?').run(id);
  if (condition === 'migrated') {
    deps.db.prepare('UPDATE repository_information_operations SET scope_digest=NULL WHERE connection_id=?').run(id);
  }
  const access = await deps.access(owner, id);
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, writable: false }) });
  const read = vi.spyOn(access.reader, 'read');
  expect((await service.status(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  const page = await service.discover(owner, id, new AbortController().signal);
  expect(page.groups.some(group => group.approved)).toBe(false);
  const command = { requestId: 'partial', generation: page.generation, expectedHead: page.head, expectedSource: page.source,
    action: 'adopt' as const, discovery: page.fingerprint, selected: [0] };
  await expect(service.start(owner, id, { ...command, action: 'reindex' })).rejects.toThrow('ACCESS_DENIED');
  expect((await service.start(owner, id, command)).reason).toBe('FOREIGN_BRANCH');
  expect(read).not.toHaveBeenCalled();
  expect((await service.status(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  const full = { ...command, requestId: 'full', ...await reviewAll(service, owner, id) };
  expect(await service.start(owner, id, full)).toMatchObject({ state: 'empty', reason: 'ACCESS_DENIED' });
  expect(read).toHaveBeenCalledTimes(2);
  expect((await createRepositoryInformationModule(deps).status(owner, id)).state).toBe('empty');
  await expect(service.discover(owner, id, new AbortController().signal)).rejects.toThrow('ACCESS_DENIED');
  expect(state.writes).toBe(1);
});

it('rejects a different selection of empty groups before any historical inventory or content read', async () => {
  const { deps, owner, connectionId: id, service, state, index } =
    await evaluationFixture(new Map([['README.md', ' '], ['notes/blank.md', ' ']]));
  await index();
  state.head = 'e'.repeat(40);
  state.source = 'c'.repeat(40);
  const { reader } = await deps.access(owner, id);
  const page = await service.discover(owner, id, new AbortController().signal);
  const list = vi.spyOn(reader, 'list');
  const read = vi.spyOn(reader, 'read');
  const result = await service.start(owner, id, { generation: page.generation, expectedHead: page.head, requestId: 'partial',
    expectedSource: page.source, action: 'adopt', discovery: page.fingerprint, selected: [0] });
  expect(result.reason).toBe('FOREIGN_BRANCH');
  expect(list).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(state.writes).toBe(1);
});

it('revokes before the first candidate read and keeps narrowing cancelled during staging', async () => {
  const { deps, owner, connectionId: id, index, state, service } = await evaluationFixture();
  await index();
  const access = await deps.access(owner, id);
  const signal = new AbortController().signal;
  let during: boolean[] = [];
  const reader = { ...access.reader, async read(...args: Parameters<typeof access.reader.read>) {
    during = (await service.discover(owner, id, signal)).groups.map(group => group.approved);
    await cancellable.cancel(owner, id, 'narrow');
    return access.reader.read(...args);
  } };
  const cancellable = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader }) });
  const page = await cancellable.discover(owner, id, signal);
  const result = await cancellable.start(owner, id, { requestId: 'narrow', generation: page.generation,
    expectedHead: page.head, expectedSource: page.source, action: 'reindex', discovery: page.fingerprint, selected: [0] });
  expect(during).toEqual([true, false, false]);
  expect(result).toMatchObject({ state: 'stale', reason: 'CANCELLED' });
  expect(await cancellable.status(owner, id)).toMatchObject({ state: 'stale', reason: 'CANCELLED' });
  expect((await service.recheck(owner, id)).state).toBe('stale');
  expect(state.writes).toBe(1);
});

it('remembers only exact directory and format on Classic Git until that generation retires', async () => {
  const { db, connector, binding, root, owner, connectionId: id, git } = await connectedFixture();
  const service = createRepositoryInformationModule({ db, embedding: syntheticEmbedding(), access: async () => ({
    reader: connector.informationSource(binding), git: connector.informationPublication(binding),
    generation: binding.generation, writable: true, author: 'Software Factory',
  }) });
  const signal = new AbortController().signal;
  const page = await service.discover(owner, id, signal);
  const published = await service.start(owner, id, { generation: page.generation, expectedSource: page.source,
    expectedHead: null, action: 'index', requestId: 'one', selected: [0], discovery: page.fingerprint });
  mkdirSync(join(root, 'nested'));
  for (const file of ['new.md', 'new.ts', join('nested', 'same.md')]) writeFileSync(join(root, file), 'initial\n');
  git('add', '.');
  git('commit', '-qm', 'more files');
  const more = await service.discover(owner, id, signal);
  expect(more.groups).toMatchObject([{ directory: '.', files: 2, approved: true },
    { format: 'typescript', approved: false }, { directory: 'nested', approved: false }]);
  const refreshed = await service.start(owner, id, { generation: more.generation, expectedSource: more.source,
    expectedHead: published.head, action: 'reindex', requestId: 'two', selected: [0], discovery: more.fingerprint });
  expect(refreshed.counts).toMatchObject({ files: 2, skipped: 2 });
  const store = informationStore(db);
  const key = store.latest(id, binding.generation)!.repositoryKey;
  const approved = () => store.scopeFor(id, binding.generation, key, page.source.ref, currentPolicy);
  expect(approved()).toEqual([sha256Hex('[".","markdown"]')]);
  expect(store.scopeFor(id, binding.generation, key, page.source.ref, 2)).toEqual([]);
  expect(store.scopeFor(id, binding.generation, 'different', page.source.ref, currentPolicy)).toEqual([]);
  db.prepare('UPDATE repo_connections SET generation=generation+1, retired_at=1 WHERE id=?').run(id);
  expect(approved()).toEqual([]);
});

it.each(['binding', 'scope'])('rejects a late %s change at dispatch without admitting a staging row', async change => {
  const { deps, owner, connectionId: id, state } = await evaluationFixture();
  const access = await deps.access(owner, id);
  let generation = state.generation;
  const service = createRepositoryInformationModule({ ...deps, localGeneration: () => generation, access: async () => ({
    ...access, git: { ...access.git, async write(...args) {
      if (change === 'binding') generation++;
      else deps.db.prepare('DELETE FROM repository_information_scope WHERE connection_id=?').run(id);
      return access.git.write(...args);
    } },
  }) });
  const page = await service.discover(owner, id, new AbortController().signal);
  expect((await service.start(owner, id, { generation, expectedHead: null, expectedSource: page.source, action: 'index',
    selected: [0], discovery: page.fingerprint, requestId: 'revoked' })).state).not.toBe('current');
  expect(state.writes).toBe(0);
  expect(informationStore(deps.db).latest(id, state.generation)).toBeUndefined();
});

it('filters source work and graph edges even when narrowing and widening at an unchanged commit', async () => {
  const texts = new Map([['README.md', '# Root\n[see](notes/omitted.md)'], ['notes/omitted.md', '# Private marker'],
    ['notes/nested/other.md', '# Private marker']]);
  const { deps, owner, connectionId: id, state, service } = await evaluationFixture(texts);
  const { reader } = await deps.access(owner, id);
  const batches: string[][] = [];
  reader.preload = async entries => { batches.push(entries.map(e => e.path)); };
  async function run(selected: number[], approved: number[]) {
    const review = await service.discover(owner, id, new AbortController().signal);
    expect(review.groups.filter(group => group.approved).map(group => group.position)).toEqual(approved);
    return service.start(owner, id, { discovery: review.fingerprint, selected, requestId: `write-${state.writes}`,
      action: state.head ? 'reindex' : 'index', generation: state.generation, expectedHead: state.head, expectedSource: review.source });
  }
  expect((await run([0, 1], [])).counts).toMatchObject({ files: 2, references: 1, skipped: 1 });
  expect(batches).toEqual([['README.md', 'notes/omitted.md']]);
  expect((await run([0], [0, 1])).counts).toMatchObject({ files: 1, references: 0, skipped: 2 });
  expect(validateSnapshot(state.tree).files).toMatchObject([{ file: { path: 'README.md' }, links: [],
    edges: [{ kind: 'contains' }], inbound: 0 }]);
  expect([...state.tree.values()].join('')).not.toContain(sha256Hex('notes/omitted.md'));
  expect((await run([0, 1], [0])).counts).toMatchObject({ files: 2, references: 1, skipped: 1 });
  expect(batches.flat()).not.toContain('notes/nested/other.md');
  expect(state.writes).toBe(3);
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
  const retry = await service.start(owner, id, { ...command, ...await reviewAll(service, owner, id),
    requestId: 'retry', selected: [0] });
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
  expect((await service.start(owner, id, { ...command, ...await reviewAll(service, owner, id),
    requestId: 'small', selected: [0] })).state).toBe('empty');
  expect(state.writes).toBe(1);
});

async function legacyFixture(bge = false, vector = Buffer.alloc(384 * 4).toString('base64')) {
  const fixture = await evaluationFixture();
  const { deps, state, connectionId } = fixture;
  state.head = 'a'.repeat(40);
  const legacy = {
    file: { path: 'docs/credentials.md', blob: 'c'.repeat(40), size: 4 }, links: [], inbound: 0, edges: [], vectors: [vector],
    records: [{ title: 'Old', start: 0, end: 4, kind: 'section', sourceId: 'd'.repeat(64), id: 'e'.repeat(64), terms: ['old'] }],
  };
  const shard = canonicalJson(legacy);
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
    deps.db.prepare(`INSERT INTO repository_information_operations
      (connection_id,generation,request_id,fingerprint,repository_key,source_commit,digest,marker,author_hash,state,head,adopted)
      VALUES (?,?,'legacy','legacy',?,?,'','legacy',?,'confirmed',?,0)`)
      .run(connectionId, state.generation, sha256Hex(canonicalJson(['local', '42'])), state.source, sha256Hex('Fixture'), state.head);
  };
  return { ...fixture, manifest, trust, legacy };
}

it.each(['original', 'ternlight', 'bge'])('only upgrades a locally trusted v1 with an explicit clean rebuild (%s)', async recipe => {
  const bge = recipe === 'bge';
  const { service, owner, connectionId: id, index, state, trust, manifest } = await legacyFixture(bge);
  if (recipe === 'original') {
    manifest.indexMetadata.parserVersions = { markdown: 1, typescript: 1, csharp: 1 };
    state.tree.set('manifest.json', canonicalJson(manifest));
  }
  expect(sha256Hex(legacySchemaText)).toBe('0091921c14d4396335bcf3297cf5c48786be5395a13b1a9791dc28eed01aa50f');
  const untrusted = await service.status(owner, id);
  expect(untrusted).toMatchObject({ state: 'blocked', reason: 'INCOMPATIBLE' });
  const attempted = await service.start(owner, id, { generation: state.generation, action: 'adopt', requestId: 'old',
    ...await reviewAll(service, owner, id), expectedHead: state.head, expectedSource: manifest.source });
  expect(attempted.state).toBe('blocked');
  expect((await service.recheck(owner, id)).state).toBe('blocked');
  expect(state.writes).toBe(0);
  trust();
  const metadata = manifest.indexMetadata;
  state.tree.set('manifest.json', canonicalJson({ ...manifest, indexMetadata: { ...metadata,
    parserVersions: { ...metadata.parserVersions, typescript: recipe === 'original' ? 2 : 1 } } }));
  expect((await service.status(owner, id)).reason).toBe('INCOMPATIBLE');
  state.tree.set('manifest.json', canonicalJson(manifest));
  const stale = await service.status(owner, id);
  expect(stale).toMatchObject({ state: 'stale', reason: null, audit: { source: manifest.source } });
  expect(stale.counts).not.toHaveProperty('vectors');
  expect(state.writes).toBe(0);
  expect((await index()).state).toBe('current');
  const upgraded = validateSnapshot(state.tree);
  expect(upgraded.manifest.schemaVersion).toBe(5);
  expect(upgraded.files[0]!.vectors).toHaveLength(1);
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

it('does not upgrade a trusted legacy head when its spans, coverage or reference counts disagree', async () => {
  const { service, owner, connectionId: id, state, trust, manifest, legacy } = await legacyFixture(true);
  trust();
  const shard = manifest.indexMetadata.shards[0]!;
  const record = legacy.records[0]!;
  const nonFinite = Buffer.alloc(384 * 4);
  nonFinite.writeFloatLE(NaN, nonFinite.length - 4);
  for (const patch of [
    { vectors: [] },
    { vectors: [nonFinite.toString('base64')] },
    { vectors: [legacy.vectors[0] + '\n'] },
    { edges: [{ state: 'missing', target: null }] },
    { records: [{ ...record, end: 5 }] },
    { records: [{ ...record, start: 4 }] },
    { records: [{ ...record, kind: 'declaration' }] },
    { links: [{ pathId: 'c'.repeat(64), anchorId: null }], edges: [{ state: 'missing', target: null }] },
  ]) {
    const text = canonicalJson({ ...legacy, ...patch });
    shard.digest = sha256Hex(text);
    shard.bytes = Buffer.byteLength(text);
    state.tree.set(shard.path, text).set('manifest.json', canonicalJson(manifest));
    expect(await service.status(owner, id)).toMatchObject({ state: 'blocked', reason: 'FOREIGN_BRANCH', counts: null });
  }
});

it('rejects inconsistent legacy manifest totals before attempting an embedding upgrade', async () => {
  const { service, owner, connectionId: id, state, trust, manifest } = await legacyFixture();
  trust();
  const { counts } = manifest.indexMetadata;
  for (const patch of [{ vectors: 0 }, { symbols: 1, vectors: 2 }, { references: 1 }]) {
    const indexMetadata = { ...manifest.indexMetadata, counts: { ...counts, ...patch } };
    state.tree.set('manifest.json', canonicalJson({ ...manifest, indexMetadata }));
    expect(await service.status(owner, id)).toMatchObject({ state: 'blocked', reason: 'FOREIGN_BRANCH' });
  }
});

it('rejects duplicate historical files under distinct shard names despite consistent totals', async () => {
  const { service, owner, connectionId: id, state, trust, manifest } = await legacyFixture();
  trust();
  const { counts, shards } = manifest.indexMetadata;
  const copy = { ...shards[0]!, path: 'records/0001.json' };
  shards.push(copy);
  counts.files = counts.sections = counts.vectors = 2;
  state.tree.set(copy.path, state.tree.get(shards[0]!.path)!).set('manifest.json', canonicalJson(manifest));
  expect(await service.status(owner, id)).toMatchObject({ state: 'blocked', reason: 'FOREIGN_BRANCH' });
});

it('does not replace a trusted but unknown v1 recipe', async () => {
  const { service, owner, connectionId: id, index, state, trust, manifest } = await legacyFixture();
  trust();
  manifest.indexMetadata.embedding.modelRevision = '0.1.2';
  state.tree.set('manifest.json', canonicalJson(manifest));
  expect((await service.status(owner, id)).reason).toBe('INCOMPATIBLE');
  expect((await index()).state).toBe('blocked');
  expect(state.writes).toBe(0);
});

it('does not offer read-only adoption of a locally trusted version 1 head', async () => {
  const { deps, owner, connectionId: id, state, trust } = await legacyFixture();
  trust();
  const access = await deps.access(owner, id);
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, writable: false }) });
  expect(await service.status(owner, id)).toMatchObject({ state: 'stale', reason: 'ACCESS_DENIED' });
  await expect(service.discover(owner, id, new AbortController().signal)).rejects.toThrow('ACCESS_DENIED');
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

it.each([
  [2, 3, 5], [2, 4, 6], [3, 4, 6],
])('only rebuilds a known trusted v%i policy %i parser %i in one guarded write', async (version, policyVersion, csharp) => {
  const { service, owner, connectionId: id, state, trust, index, deps } = await legacyFixture();
  const schema = version === 2 ? v2SchemaText : v3SchemaText;
  expect(sha256Hex(schema)).toBe(version === 2 ? 'a8a6e3e4f1df7f7c9fe539e0fd973323158bdf6b780f9266e70095a44be60c49' :
    '37a83ce08918d721fb4f93852c6d33e6aed746c47c6373722110725889e55cf8');
  const fixture = await evaluationFixture(new Map([['docs/old.ts', 'function run() {} run();']]));
  await fixture.index();
  const { files, manifest } = validateSnapshot(fixture.state.tree);
  const { packs: _packs, embedding, counts: { vectors: _coverage, ...counts }, profile, ...metadata } = manifest.indexMetadata;
  const { vectors: _vectors, ...file } = files[0]!;
  const record = file.records[0]!;
  if (record.kind !== 'declaration') throw new Error('Expected declaration');
  const vector = Buffer.alloc(384 * 4);
  vector.writeFloatLE(1);
  const binding = { start: 18, end: 21, state: 'resolved', target: record.id };
  const call = { kind: 'call', source: sha256Hex(file.file.path), ...binding };
  const old = { ...file, bindings: [binding], inbound: 1, edges: [...file.edges, call],
    ...(version === 3 && { vectors: [{ id: record.id, data: vector.toString('base64') }] }) };
  const body = canonicalJson(old);
  const shard = metadata.shards[0]!;
  shard.bytes = Buffer.byteLength(body);
  shard.digest = sha256Hex(body);
  const original = { ...manifest, schemaVersion: version, indexMetadata: {
    ...metadata, policyVersion, graphVersion: 4, chunkerVersion: version + 1,
    parserVersions: { markdown: version + 2, typescript: 5, tsx: 5, javascript: 1, csharp, python: 2, go: 2, rust: 2, java: 2 },
    typescriptVersion: '6.0.3', csharpVersion: '5.0.0-2.25567.12+6c4a46a31302167b425d5e0a31ea83c9a9aa1d09',
    dotnetVersion: '10.0.16',
    profile: { ...profile, formats: { markdown: 0, typescript: 1, tsx: 0, javascript: 0, csharp: 0, python: 0, go: 0, rust: 0, java: 0 } },
    counts: { ...counts, references: 1, coverage: { ...counts.coverage, resolved: 1 },
      ...(version === 3 && { vectors: { sections: 0, symbols: 1 } }) },
    ...(version === 3 && { embedding: {
      modelId: 'ibm-granite/granite-embedding-97m-multilingual-r2', modelRevision: 'd0638e6c9b1f30388df3fd3187951b547c422883',
      tokenizerVersion: 'transformers.js@4.3.2:4f2842d568e2724370aec203652a42ac783c7937f8347a1a2cc7506d71f1582f',
      dimensions: 384, inputRecipe: 'no-prefix:query-single:passage-file-batch16:specials-included:max512',
      pooling: 'cls', normalization: 'l2', quantization: 'model_quint8_avx2:onnxruntime-node@1.30.0:cpu',
      assetDigest: 'fbdac4c1249bd587500f4b6c953c1ffa6e93bb60846fd00682ab562cf403e8d6',
    } }),
  } };
  state.tree = new Map([['schema.json', schema], ['manifest.json', canonicalJson(original)], [shard.path, body]]);
  expect(await service.status(owner, id)).toMatchObject({ state: 'blocked', reason: 'INCOMPATIBLE' });
  trust();
  const stale = await service.status(owner, id);
  expect(stale).toMatchObject({ state: 'stale', counts: { symbols: 1, references: 1 } });
  expect(stale.counts).not.toHaveProperty('vectors');
  original.indexMetadata.chunkerVersion++;
  state.tree.set('manifest.json', canonicalJson(original));
  expect((await service.status(owner, id)).reason).toBe('INCOMPATIBLE');
  original.indexMetadata.chunkerVersion--;
  for (const patch of [{ counts: { ...original.indexMetadata.counts, symbols: 2 } },
    { counts: { ...original.indexMetadata.counts, references: 2 } },
    { counts: { ...original.indexMetadata.counts, sections: 1 } },
    { counts: { ...original.indexMetadata.counts, coverage: { ...counts.coverage, resolved: 1, malformed: 1 } } },
    { parserVersions: { ...original.indexMetadata.parserVersions, csharp: csharp === 5 ? 4 : 5 } },
    { profile: { ...original.indexMetadata.profile, terms: 0 } }, { policyVersion: 5 }]) {
    state.tree.set('manifest.json', canonicalJson({ ...original, indexMetadata: { ...original.indexMetadata, ...patch } }));
    expect((await service.status(owner, id)).state).toBe('blocked');
  }
  state.tree.set('manifest.json', canonicalJson(original));
  state.tree.set(shard.path, body + ' ');
  expect((await service.status(owner, id)).reason).toBe('FOREIGN_BRANCH');
  const mismatch = 'f'.repeat(64);
  const rest = { ...old, bindings: undefined, edges: file.edges, inbound: 0 };
  const altered = (change: object) => ({ bindings: [{ ...binding, ...change }], edges: [...file.edges, { ...call, ...change }] });
  for (const patch of [
    { extra: true }, { edges: file.edges }, { bindings: undefined }, { inbound: 0 },
    { records: [{ ...record, declarationKind: 'class_declaration' }] },
    { ...rest, records: [], edges: [], ...(version === 3 && { vectors: [] }) },
    { ...rest, bindings: [binding, binding], edges: [...file.edges, call, call] },
    { file: { ...file.file, path: 'docs/old.d.ts' } },
    { file: { ...file.file, path: 'docs/old.cs' }, records: [{ ...record, language: 'csharp', declarationKind: 'method_declaration' }],
      ...altered({ state: 'unsupported', target: null }) },
    altered({ start: 28 }), altered({ end: 99 }), altered({ target: null }), altered({ target: mismatch }),
    ...(version === 3 ? [{ vectors: [] }, { vectors: [{ id: mismatch, data: vector.toString('base64') }] },
      { vectors: [{ id: record.id, data: 'invalid' }] }, { vectors: [{ id: record.id, data: Buffer.alloc(384 * 4).toString('base64') }] }] : []),
  ]) {
    const invalid = canonicalJson({ ...old, ...patch });
    state.tree.set(shard.path, invalid);
    state.tree.set('manifest.json', canonicalJson({ ...original, indexMetadata: { ...original.indexMetadata,
      shards: [{ ...shard, bytes: Buffer.byteLength(invalid), digest: sha256Hex(invalid) }] } }));
    expect((await service.status(owner, id)).reason).toBe('FOREIGN_BRANCH');
  }
  const unknown = canonicalJson({ ...rest, records: [{ ...record, declarationKind: 'other' }] });
  state.tree.set(shard.path, unknown);
  state.tree.set('manifest.json', canonicalJson({ ...original, indexMetadata: { ...original.indexMetadata,
    counts: { ...original.indexMetadata.counts, references: 0, coverage: counts.coverage },
    shards: [{ ...shard, bytes: Buffer.byteLength(unknown), digest: sha256Hex(unknown) }] } }));
  expect((await service.status(owner, id)).reason).toBe('FOREIGN_BRANCH');
  state.tree.set('manifest.json', canonicalJson(original));
  state.tree.set(shard.path, body);
  const recorded = deps.db.prepare('UPDATE repository_information_operations SET digest=? WHERE connection_id=?');
  recorded.run(mismatch, id);
  expect((await service.status(owner, id)).reason).toBe('FOREIGN_BRANCH');
  recorded.run('', id);
  expect(state.writes).toBe(0);
  expect((await index()).state).toBe('current');
  expect(state.writes).toBe(1);
  const upgraded = validateSnapshot(state.tree);
  expect(upgraded.manifest).toMatchObject({ schemaVersion: 5, indexMetadata: { embedding,
    counts: { vectors: { sections: 3, symbols: 1 } } } });
  expect(upgraded.files.some(f => f.file.path === 'docs/old.ts')).toBe(false);
});

it('does not downgrade a trusted enriched head from a newer processor', async () => {
  const { service, owner, connectionId: id, state, index } = await evaluationFixture();
  await index();
  const { manifest } = validateSnapshot(state.tree);
  manifest.indexMetadata.chunkerVersion++;
  state.tree.set('manifest.json', canonicalJson(manifest));
  expect((await service.status(owner, id)).reason).toBe('INCOMPATIBLE');
  expect((await index()).state).toBe('blocked');
  expect(state.writes).toBe(1);
});

it.each([
  ['adopt', 'restored head'], ['reindex', 'restored head'], ['reindex', 'expiry'],
] as const)('requires a live review to confirm %s without publication after %s during staging', async (action, change) => {
  const { deps, owner, connectionId: id, service, state, index } = await evaluationFixture(new Map([['README.md', 'Guide']]));
  const initial = await index();
  if (action === 'adopt') state.generation++;
  const command = { action, requestId: 'verify', generation: state.generation, expectedHead: initial.head,
    expectedSource: initial.source!, ...await reviewAll(service, owner, id) };
  const { git } = await deps.access(owner, id);
  vi.spyOn(git, 'readTree').mockImplementationOnce(async () => {
    if (change === 'expiry') {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_000);
      onTestFinished(() => { clock.mockRestore(); });
    } else {
      state.head = 'e'.repeat(40);
      await service.recheck(owner, id);
      state.head = initial.head;
    }
    return state.tree;
  });
  expect((await service.start(owner, id, command)).reason).toBe('PACK_REVIEW_CHANGED');
  await expect(service.start(owner, id, command)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect((await service.status(owner, id)).reason).toBe(action === 'adopt' ? 'ADOPTION_REQUIRED' : null);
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
  const restored = { ...command, action: 'adopt' as const, requestId: 'restored' };
  await expect(service.start(owner, id, restored)).rejects.toThrow('ACTION_UNAVAILABLE');
  const adopted = await service.start(owner, id, { ...restored, ...await reviewAll(service, owner, id) });
  expect(state.writes).toBe(1);
  expect(adopted.state).toBe('stale');
});

it('rebuilds an adopted index without requiring access to discarded source history', async () => {
  const texts = new Map(corpusV1).set('empty.md', ' ');
  const encoder = syntheticEncoder();
  const encode = vi.spyOn(encoder, 'encode');
  const { deps, owner, connectionId: id, index, state, service } = await evaluationFixture(texts, syntheticEmbedding(encoder));
  const first = await index();
  state.head = 'e'.repeat(40);
  await service.start(owner, id, { action: 'adopt', requestId: 'initial', generation: state.generation,
    ...await reviewAll(service, owner, id), expectedHead: state.head, expectedSource: first.source! });
  const access = await deps.access(owner, id);
  const reader = { ...access.reader, async list(...args: Parameters<typeof access.reader.list>) {
    if (args[0].commit !== state.source) throw new Error('SOURCE_CHANGED');
    return access.reader.list(...args);
  } };
  encode.mockClear();
  texts.set('README.md', 'changed');
  state.source = 'f'.repeat(40);
  const fresh = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader }) });
  const result = await fresh.start(owner, id, { action: 'reindex', requestId: 'force-updated', generation: state.generation,
    ...await reviewAll(fresh, owner, id), expectedSource: { ...first.source!, commit: state.source }, expectedHead: state.head });
  expect(result.state).toBe('current');
  expect(result.audit?.source.commit).toBe(state.source);
  expect(encode.mock.calls.map(([inputs]) => inputs)).toEqual([['changed']]);
});

it('cancels a Classic start still acquiring its context at shutdown without reserving a write', async () => {
  const { db, connector, binding, initial, owner, connectionId } = await connectedFixture();
  const git = connector.informationPublication(binding);
  const resume = Promise.withResolvers<void>();
  let pause = false;
  const service = createRepositoryInformationModule({ db, embedding: syntheticEmbedding(), async access() {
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

it.each(['read-only', 'denied', 'forbidden', 'revoked', 'changed'])('drops a refused stage on %s access even after restoration', async reason => {
  const { deps, owner, connectionId: id, state } = await evaluationFixture();
  const access = await deps.access(owner, id);
  const read = vi.spyOn(access.reader, 'read');
  let writable = true;
  const service = createRepositoryInformationModule({ ...deps, access: async () => {
    if (!writable && reason === 'denied') throw new ApiFailure('ACCESS_DENIED');
    if (!writable && reason === 'changed') throw new ApiFailure('LOCAL_GIT_CHANGED');
    return { ...access, writable, git: {
      ...access.git, async write(...args) {
        if (reason === 'forbidden' || reason === 'revoked') {
          args[5]?.();
          if (reason === 'revoked') throw new BeforeDispatchFailure(new ApiFailure('ACCESS_DENIED'));
          throw new ProviderFailure(403);
        }
        throw new Error('PUSH_REFUSED');
      },
    } };
  } });
  const command = { action: 'index' as const, generation: state.generation, expectedHead: null,
    ...await reviewAll(service, owner, id), expectedSource: (await service.status(owner, id)).source! };
  const result = await service.start(owner, id, { ...command, requestId: 'first' });
  if (reason === 'changed') {
    const pending = await reviewAll(service, owner, id);
    writable = false;
    await expect(service.status(owner, id)).rejects.toThrow('LOCAL_GIT_CHANGED');
    writable = true;
    await expect(service.plan(owner, id, { ...pending, action: 'index' })).rejects.toThrow('ACTION_UNAVAILABLE');
  }
  writable = reason === 'forbidden' || reason === 'revoked';
  expect(result.reason).toBe(writable ? 'ACCESS_DENIED' : 'PUSH_REFUSED');
  if (reason === 'denied') await expect(service.status(owner, id)).rejects.toThrow('ACCESS_DENIED');
  if (reason === 'read-only') expect((await service.status(owner, id)).reason).toBe('ACCESS_DENIED');
  writable = true;
  read.mockClear();
  await service.start(owner, id, { ...command, ...await reviewAll(service, owner, id), requestId: 'retry' });
  expect(read).toHaveBeenCalled();
  expect(state.writes).toBe(0);
});

it.each(['commit', 'discovery', 'publication'])('drops a refused reindex after late %s denial', async phase => {
  const files = new Map([['home.md', '# Original']]);
  const { service, deps, owner, connectionId: id, index, state } = await evaluationFixture(files);
  await index();
  files.set('home.md', '# Edited');
  state.source = 'd'.repeat(40);
  const { git, reader } = await deps.access(owner, id);
  const read = vi.spyOn(reader, 'read');
  vi.spyOn(git, 'write').mockRejectedValueOnce(new Error('PUSH_REFUSED'));
  const command = { action: 'reindex' as const, generation: state.generation, expectedHead: state.head,
    expectedSource: (await service.status(owner, id)).source! };
  expect((await service.start(owner, id, { ...command, ...await reviewAll(service, owner, id), requestId: 'edit' })).reason)
    .toBe('PUSH_REFUSED');
  const pending = await reviewAll(service, owner, id);
  if (phase === 'publication') {
    vi.spyOn(git, 'write').mockRejectedValueOnce(new ProviderFailure(403));
    expect((await service.start(owner, id, { ...command, ...pending, requestId: 'blocked' })).reason).toBe('ACCESS_DENIED');
  } else if (phase === 'commit') {
    vi.spyOn(git, 'commit').mockRejectedValueOnce(new ProviderFailure(403));
    expect((await service.status(owner, id)).reason).toBe('ACCESS_DENIED');
  } else {
    vi.spyOn(reader, 'list').mockRejectedValueOnce(new ProviderFailure(403));
    await expect(reviewAll(service, owner, id)).rejects.toBeInstanceOf(ProviderFailure);
  }
  await expect(service.plan(owner, id, { ...pending, action: 'reindex' })).rejects.toThrow('ACTION_UNAVAILABLE');
  read.mockClear();
  const retry = await service.start(owner, id, { ...command, ...await reviewAll(service, owner, id), requestId: 'retry' });
  expect(retry.state).toBe('current');
  expect(read).toHaveBeenCalledTimes(1);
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
    expect(phases.map(call => call[2]?.['index.phase'])).toEqual(['reading', 'embedding', 'extracting', 'verifying', 'publishing']);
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
  expect((await service.start(owner, id, { ...command, ...await reviewAll(service, owner, id), requestId: 'retry' })).state)
    .toBe('current');
  expect(state.lists).toBe(2);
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
  const { index, state, service, owner, connectionId: id } = await evaluationFixture(files);
  const result = await index();
  expect(result.reason).toBe('LIMIT_EXCEEDED');
  expect(result.limit).toEqual({ resource: 'Source files', unit: 'items', actual: 5001, maximum: 5000 });
  expect(await service.status(owner, id)).toMatchObject({ reason: 'LIMIT_EXCEEDED', limit: result.limit });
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
  const scope = store.scope(id, state.generation, key, ref, currentPolicy);
  const { sequence } = store.reserve({ connectionId: id, generation: state.generation, repositoryKey: key,
    fingerprint: 'interrupted', requestId: 'lost', source: commit, marker: 'lost', parent: null, adopted: 0,
    authorHash: sha256Hex(access.author), head: null, state: 'staging', digest: '' },
  { expected: scope.digest, groups: (await service.discover(owner, id, new AbortController().signal)).groups, ref, policy: currentPolicy });
  expect((await service.status(owner, id)).reason).toBe('UNVERIFIED');
  await expect(service.start(owner, id, { ...command, ...await reviewAll(service, owner, id), requestId: 'another' })).rejects.toThrow();
  state.generation++;
  expect((await service.recheck(owner, id)).state).toBe('not_indexed');
  expect(() => store.dispatch(sequence, 'late')).toThrow('UNVERIFIED');
  expect(state.writes).toBe(0);
});

it('reconciles a lost response without another write', async () => {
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
  const module = createRepositoryInformationModule({ db, access, embedding: syntheticEmbedding() });
  const status = await module.status(owner, connectionId);
  expect(status.state).toBe('not_indexed');
  expect(await target.head()).toBeNull();
  const command = { generation: status.generation, requestId: 'first', action: 'index' as const,
    ...await reviewAll(module, owner, connectionId), expectedSource: status.source!, expectedHead: null };
  const uncertain = await module.start(owner, connectionId, command);
  expect(uncertain.reason).toBe('UNVERIFIED');
  const actualHead = await target.head();
  const reopened = new SQLite(db.serialize());
  onTestFinished(() => { reopened.close(); });
  const restarted = createRepositoryInformationModule({ db: reopened, access, embedding: syntheticEmbedding() });
  expect((await restarted.start(owner, connectionId, command)).reason).toBe('UNVERIFIED');
  const rechecked = await restarted.recheck(owner, connectionId);
  expect(writes).toBe(1);
  expect(rechecked.head).toBe(actualHead);
  expect(rechecked.state).toBe('current');
  expect(rechecked.audit?.lastIndexedBy.name).toBe('Software Factory');
  expect((await restarted.start(owner, connectionId, command)).head).toBe(rechecked.head);
  expect(writes).toBe(1);
  await expect(restarted.start(owner, connectionId, { ...command, action: 'reindex' })).rejects.toThrow();
  const refresh = { ...command, ...await reviewAll(restarted, owner, connectionId),
    requestId: 'again', expectedHead: rechecked.head, action: 'reindex' as const };
  expect((await restarted.start(owner, connectionId, refresh)).head).toBe(rechecked.head);
  expect(writes).toBe(1);
  git('commit', '--allow-empty', '-qm', 'new tip');
  expect((await restarted.status(owner, connectionId)).state).toBe('stale');
  await expect(restarted.start(owner, connectionId, { ...refresh, requestId: 'stale' })).rejects.toThrow();
  const foreign = await target.write(rechecked.head, git('rev-parse', 'HEAD'),
    await target.readTree(rechecked.head!), 'External edit');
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
  const module = createRepositoryInformationModule({ db, embedding: syntheticEmbedding(), access: async () => ({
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
  const module = createRepositoryInformationModule({ db, embedding: syntheticEmbedding(), access: async () => ({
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
