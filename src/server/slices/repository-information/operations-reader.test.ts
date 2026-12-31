import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ApiFailure } from '../../core/http/problems.js';
import { ProviderFailure } from '../artifacts/module.js';
import { evaluationFixture, reviewAll } from './evaluation.test-helper.js';
import { defaultRecipe } from './model-catalog.js';
import { SourceFailure } from './types.js';

const signal = new AbortController().signal;

async function fixture() {
  const base = await evaluationFixture(new Map([['guide.md', 'guide']]));
  const { owner, connectionId: id, service, deps, index } = base;
  onTestFinished(service.stop);
  await index();
  const access = await deps.access(owner, id);
  async function select() {
    const { snapshot, candidates } = await service.candidates(owner, id, { text: 'guide' }, signal);
    return () => service.resolve(owner, id, { snapshot: snapshot!, id: candidates[0]!.id }, signal);
  }
  return { ...base, id, access, select, resolve: await select() };
}

it.each(['status', 'discover'])('retires an in-flight resolution when %s observes a stale source even if the pin returns', async operation => {
  const { owner, id, service, state, access, resolve } = await fixture();
  const original = access.reader.read;
  const pin = vi.spyOn(access.reader, 'pin');
  const read = vi.spyOn(access.reader, 'read').mockImplementationOnce(async (...args) => {
    const { source } = state;
    state.source = 'd'.repeat(40);
    if (operation === 'status') expect((await service.status(owner, id)).state).toBe('stale');
    else expect((await service.discover(owner, id, signal)).source.commit).toBe(state.source);
    state.source = source;
    return original(...args);
  });
  await expect(resolve()).rejects.toMatchObject({ code: 'STALE' });
  await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).toHaveBeenCalledOnce();
  expect(pin).toHaveBeenCalledTimes(3);
});

it('retires a resolution as soon as status sees a stale pin, before a stalled head fails', async () => {
  const { owner, id, service, access, state, resolve } = await fixture();
  const reading = Promise.withResolvers<void>();
  const bytes = Promise.withResolvers<Buffer>();
  const read = vi.spyOn(access.reader, 'read').mockImplementationOnce(() => {
    reading.resolve();
    return bytes.promise;
  });
  const pin = vi.spyOn(access.reader, 'pin');
  const resolution = resolve();
  await reading.promise;
  const checking = Promise.withResolvers<void>();
  const head = Promise.withResolvers<string | null>();
  vi.spyOn(access.git, 'head').mockImplementationOnce(() => {
    checking.resolve();
    return head.promise;
  });
  const { source } = state;
  state.source = 'd'.repeat(40);
  const status = service.status(owner, id);
  await checking.promise;
  state.source = source;
  bytes.resolve(Buffer.from('guide'));
  try {
    await expect(resolution).rejects.toMatchObject({ code: 'STALE' });
  } finally {
    head.reject(new Error('offline'));
    await expect(status).rejects.toThrow('offline');
  }
  await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).toHaveBeenCalledOnce();
  expect(pin).toHaveBeenCalledTimes(3);
});

it.each(['author', 'generation'])('retires a changed %s even when status cannot read the pin', async field => {
  const { owner, id, service, deps, access, resolve } = await fixture();
  const change = field === 'author' ? { author: 'other' } : { generation: access.generation + 1 };
  vi.spyOn(deps, 'access').mockResolvedValueOnce({ ...access, ...change });
  vi.spyOn(access.reader, 'pin').mockRejectedValueOnce(new Error('offline'));
  await expect(service.status(owner, id)).rejects.toThrow('offline');
  await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
});

it('retires bindings present when the second observation in a recheck is denied', async () => {
  const { owner, id, service, deps, access, state, select } = await fixture();
  const pending = Promise.withResolvers<string | null>();
  vi.spyOn(access.git, 'head').mockReturnValueOnce(pending.promise);
  const recheck = service.recheck(owner, id);
  await setImmediate();
  service.clearRetry(id);
  const renewed = await select();
  vi.spyOn(deps, 'access').mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
  pending.resolve(state.head);
  await expect(recheck).rejects.toThrow('ACCESS_DENIED');
  await expect(renewed()).rejects.toMatchObject({ code: 'UNVERIFIED' });
});

it('retires prior grants on confirmed principal, information head and source identity changes from status', async () => {
  const { owner, id, service, deps, access, state, select, resolve } = await fixture();
  const status = () => service.status(owner, id);
  const read = vi.spyOn(access.reader, 'read');
  vi.spyOn(deps, 'access').mockResolvedValueOnce({ ...access, author: 'other' });
  await status();
  await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  const second = await select();
  const { head } = state;
  state.head = 'f'.repeat(40);
  await status();
  state.head = head;
  await expect(second()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  const third = await select();
  const changed = new SourceFailure('STALE', 'Repository binding changed');
  vi.spyOn(access.reader, 'pin').mockRejectedValueOnce(changed);
  await expect(status()).rejects.toBe(changed);
  await expect(third()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).not.toHaveBeenCalled();
});

it('retires warm evidence when status inspects a malformed shard at the trusted head', async () => {
  const { owner, id, service, state, access, resolve } = await fixture();
  const invalid = new Map(state.tree).set('records/0000.json', '{}');
  vi.spyOn(access.git, 'readTree').mockResolvedValueOnce(invalid);
  const read = vi.spyOn(access.reader, 'read');
  expect(await service.status(owner, id)).toMatchObject({ state: 'blocked', reason: 'FOREIGN_BRANCH' });
  await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  expect(read).not.toHaveBeenCalled();
});

it('keeps warm evidence on transient Git errors before snapshot inspection', async () => {
  const { owner, id, service, access, resolve } = await fixture();
  vi.spyOn(access.git, 'readTree').mockRejectedValueOnce(new Error('Invalid information shard digest'));
  vi.spyOn(access.git, 'commit').mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  for (let i = 0; i < 2; i++) {
    expect(await service.status(owner, id)).toMatchObject({ state: 'blocked', reason: 'FAILED' });
    await expect(resolve()).resolves.toMatchObject({ text: 'guide' });
  }
});

it.each([403, 503])('retires grants and in-flight reads only for confirmed denial during pack planning (HTTP %i)', async status => {
  const { owner, id, service, deps, access, resolve } = await fixture();
  deps.embedding.pack = defaultRecipe;
  const selection = { ...await reviewAll(service, owner, id), action: 'reindex' as const };
  const commit = vi.spyOn(access.git, 'commit').mockRejectedValueOnce(new ProviderFailure(status));
  const original = access.reader.read;
  vi.spyOn(access.reader, 'read').mockImplementationOnce(async (...args) => {
    await expect(service.plan(owner, id, selection)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
    return original(...args);
  });
  if (status === 403) {
    await expect(resolve()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(resolve()).rejects.toMatchObject({ code: 'UNVERIFIED' });
  } else {
    await expect(resolve()).resolves.toMatchObject({ text: 'guide' });
    await expect(resolve()).resolves.toMatchObject({ text: 'guide' });
  }
  expect(commit).toHaveBeenCalledOnce();
});

it('does not revoke trusted reads on write refusal, temporary failure or an unrelated owner’s observation', async () => {
  const { owner, id, service, deps, state, access, resolve } = await fixture();
  vi.spyOn(deps, 'access').mockResolvedValue({ ...access, writable: false });
  expect(await service.status(owner, id)).toMatchObject({ state: 'current', reason: 'ACCESS_DENIED' });
  await expect(service.discover(owner, id, signal)).rejects.toThrow('ACCESS_DENIED');
  await expect(resolve()).resolves.toMatchObject({ text: 'guide' });
  vi.spyOn(access.git, 'head').mockRejectedValueOnce(new Error('offline'));
  await expect(service.status(owner, id)).rejects.toThrow('offline');
  const cancel = AbortSignal.abort(new Error('STALE'));
  await expect(service.discover(owner, id, cancel)).rejects.toBe(cancel.reason);
  const { source } = state;
  state.source = 'd'.repeat(40);
  await service.status({ id: 'other' }, id);
  state.source = source;
  await expect(resolve()).resolves.toMatchObject({ text: 'guide' });
});

it('does not revoke a re-admitted binding on a delayed status result', async () => {
  const { owner, id, service, access, state, select } = await fixture();
  const pending = Promise.withResolvers<string | null>();
  const { source } = state;
  state.source = 'd'.repeat(40);
  vi.spyOn(access.git, 'head').mockReturnValueOnce(pending.promise);
  const late = service.status(owner, id);
  await setImmediate();
  service.clearRetry(id);
  state.source = source;
  const renewed = await select();
  pending.resolve(state.head);
  expect((await late).state).toBe('stale');
  await expect(renewed()).resolves.toMatchObject({ text: 'guide' });
});
