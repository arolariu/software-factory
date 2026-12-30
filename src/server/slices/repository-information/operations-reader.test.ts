import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { evaluationFixture } from './evaluation.test-helper.js';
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

it('does not revoke trusted reads on write refusal, temporary failure or an unrelated owner’s observation', async () => {
  const { owner, id, service, deps, state, access, resolve } = await fixture();
  vi.spyOn(deps, 'access').mockResolvedValue({ ...access, writable: false });
  expect(await service.status(owner, id)).toMatchObject({ state: 'current', reason: 'ACCESS_DENIED' });
  await expect(service.discover(owner, id, signal)).rejects.toThrow('ACCESS_DENIED');
  await expect(resolve()).resolves.toMatchObject({ text: 'guide' });
  vi.spyOn(access.git, 'head').mockRejectedValueOnce(new Error('offline'));
  await expect(service.status(owner, id)).rejects.toThrow('offline');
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
