import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { syntheticEmbedding, syntheticEncoder } from './encoder.test-helper.js';
import { evaluationFixture } from './evaluation.test-helper.js';
import { githubSource } from './github-source.js';
import { createRepositoryInformationModule } from './module.js';

const signal = new AbortController().signal;

it('rejects in-flight retrieval across a saved query policy A-B-A', async () => {
  const { owner, id, deps, service, state, search } = await fixture();
  deps.bindings = () => [{ id, generation: state.generation, repositoryId: '42', host: 'local' }];
  deps.localGeneration = () => state.generation;
  const other = createRepositoryInformationModule(deps);
  onTestFinished(other.stop);
  const encoder = await deps.embedding.open(signal);
  const query = encoder.query!;
  vi.spyOn(encoder, 'query').mockImplementationOnce(async (...args) => {
    for (const limit of [1, 8]) {
      const { binding, revision, defaultsRevision } = service.configuration(owner, id);
      other.saveConfiguration(owner, id, { version: 1, expectedRevision: revision, defaultsRevision, binding,
        requestId: `race-${limit}`, override: { ranking: { limit } } });
    }
    return query(...args);
  });
  expect(await search()).toMatchObject({ reason: 'UNVERIFIED', snapshot: null });
  expect((await search()).reason).toBeNull();
});

async function fixture() {
  const base = await evaluationFixture(new Map([['guide.md', 'guide']]));
  const { service, owner, connectionId: id, deps, index } = base;
  onTestFinished(service.stop);
  await index();
  const access = await deps.access(owner, id);
  const search = () => service.candidates(owner, id, { text: 'guide' }, signal);
  async function selection() {
    const { snapshot, candidates } = await search();
    return { snapshot: snapshot!, id: candidates[0]!.id };
  }
  return { ...base, id, access, search, selection };
}

it('does not issue a grant after another request observes a replacement principal during inference', async () => {
  const { owner, id, service, access, deps, search, selection } = await fixture();
  const first = await selection();
  const read = vi.spyOn(access.reader, 'read');
  const encoder = await deps.embedding.open(signal);
  const query = encoder.query!;
  vi.spyOn(encoder, 'query').mockImplementationOnce(async (...args) => {
    vi.spyOn(deps, 'access').mockResolvedValueOnce({ ...access, author: 'replacement' });
    await expect(service.resolve(owner, id, first, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
    return query(...args);
  });
  expect(await search()).toEqual({ reason: 'UNVERIFIED', candidates: [], snapshot: null });
  await expect(service.resolve(owner, id, first, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).not.toHaveBeenCalled();
  expect((await search()).reason).toBeNull();
});

it.each(['ACCESS_DENIED', 'INCOMPATIBLE'] as const)('rechecks the binding on failed inference and retires it on %s', async reason => {
  const { owner, id, service, deps, state, search, selection } = await fixture();
  const first = await selection();
  const original = deps.embedding;
  const encoder = await original.open(signal);
  vi.spyOn(encoder, 'query').mockImplementationOnce(async () => {
    if (reason === 'ACCESS_DENIED') state.allowed = false;
    else deps.embedding = syntheticEmbedding(syntheticEncoder(2));
    throw new Error('MODEL_UNAVAILABLE');
  });
  expect(await search()).toEqual({ reason, candidates: [], snapshot: null });
  state.allowed = true;
  deps.embedding = original;
  await expect(service.resolve(owner, id, first, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
});

it('rechecks a failed ranked query without revoking an earlier discovery grant on encoder overload', async () => {
  const { owner, id, service, deps, selection } = await fixture();
  const first = await selection();
  const encoder = await deps.embedding.open(signal);
  vi.spyOn(encoder, 'query').mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
  expect(await service.search(owner, id, { text: 'guide' }, signal)).toMatchObject({
    reason: 'MODEL_UNAVAILABLE', hits: [], snapshot: null,
  });
  await expect(service.resolve(owner, id, first, signal)).resolves.toMatchObject({ text: 'guide' });
});

it.each(['author', 'generation', 'pin'])('retires a previous grant on %s drift even if the next reader probe fails', async field => {
  const { owner, id, service, access, deps, search, selection } = await fixture();
  const first = await selection();
  if (field === 'pin') {
    const pin = await access.reader.pin(signal);
    vi.spyOn(access.reader, 'pin').mockResolvedValueOnce({ ...pin, ref: 'refs/heads/other' });
    vi.spyOn(access.git, 'head').mockRejectedValueOnce(new Error('offline'));
  } else {
    const change = field === 'author' ? { author: 'other' } : { generation: access.generation + 1 };
    vi.spyOn(deps, 'access').mockResolvedValueOnce({ ...access, ...change });
    vi.spyOn(access.reader, 'pin').mockRejectedValueOnce(new Error('offline'));
  }
  expect((await search()).reason).toBe('FAILED');
  await expect(service.resolve(owner, id, first, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
});

it('retires a grant immediately when final verification sees a changed pin before a head failure', async () => {
  const { owner, id, service, access, selection } = await fixture();
  const first = await selection();
  const resolve = () => service.resolve(owner, id, first, signal);
  const original = access.reader.read;
  const read = vi.spyOn(access.reader, 'read').mockImplementationOnce(async (...args) => {
    vi.spyOn(access.reader, 'pin').mockResolvedValueOnce({ ...args[0], commit: 'd'.repeat(40) });
    vi.spyOn(access.git, 'head').mockRejectedValueOnce(new Error('offline'));
    return original(...args);
  });
  await expect(resolve()).rejects.toMatchObject({ code: 'STALE' });
  vi.mocked(access.git.head).mockRestore();
  await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).toHaveBeenCalledOnce();
});

it('retires grants when standalone GitHub metadata changes before a failed ref lookup', async () => {
  const { owner, id, service, access, deps, selection, search } = await fixture();
  const first = await selection();
  const reader = githubSource('42', async path => {
    if (!path) return { id: 42, default_branch: 'other' };
    throw new Error('offline');
  });
  vi.spyOn(deps, 'access').mockResolvedValueOnce({ ...access, reader });
  expect((await search()).reason).toBe('FAILED');
  await expect(service.resolve(owner, id, first, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
});

it('retires cold and queued discoveries on a replacement principal before a cache slot exists', async () => {
  const { owner, id, service, access, deps, search, state } = await fixture();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(access.git, 'readTree').mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    return state.tree;
  });
  const cold = search();
  await entered.promise;
  const queued = search();
  await setImmediate();
  vi.spyOn(deps, 'access').mockResolvedValueOnce({ ...access, author: 'replacement' });
  const unknown = { snapshot: 'a'.repeat(36), id: 'b'.repeat(64) };
  await expect(service.resolve(owner, id, unknown, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  resume.resolve();
  for (const result of await Promise.all([cold, queued])) {
    expect(result).toEqual({ reason: 'UNVERIFIED', candidates: [], snapshot: null });
  }
  expect((await search()).reason).toBeNull();
});

it('spares another owner on the same connection when an admission observes drift', async () => {
  const { owner, id, service, selection, state } = await fixture();
  const first = await selection();
  const { source } = state;
  state.source = 'd'.repeat(40);
  expect((await service.candidates({ id: 'other' }, id, { text: 'guide' }, signal)).reason).toBe('STALE');
  state.source = source;
  await expect(service.resolve(owner, id, first, signal)).resolves.toMatchObject({ text: 'guide' });
});

it('spares a new lease on the original binding when a replacement observation arrives late', async () => {
  const { owner, id, service, access, deps, search, selection, state } = await fixture();
  const first = await selection();
  const pending = Promise.withResolvers<string | null>();
  vi.spyOn(deps, 'access').mockResolvedValueOnce({ ...access, author: 'replacement' });
  vi.spyOn(access.git, 'head').mockReturnValueOnce(pending.promise);
  const late = expect(service.resolve(owner, id, first, signal)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  await setImmediate();
  const { source } = state;
  state.source = 'd'.repeat(40);
  expect((await search()).reason).toBe('STALE');
  state.source = source;
  const renewed = await selection();
  pending.resolve(state.head);
  await late;
  await expect(service.resolve(owner, id, renewed, signal)).resolves.toMatchObject({ text: 'guide' });
});
