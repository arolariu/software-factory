import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { evaluationFixture } from './evaluation.test-helper.js';

const signal = new AbortController().signal;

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
  const query = encoder.query;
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
