import { expect, it } from 'vitest';
import { evaluationFixture } from './evaluation.test-helper.js';
import { createRepositoryInformationModule } from './module.js';

it('hydrates concurrent cold searches once and lets one borrower cancel independently', async () => {
  const { service, owner, connectionId: id, index, state } = await evaluationFixture();
  await index();
  const reads = state.reads;
  const controller = new AbortController();
  const query = (signal = new AbortController().signal) => service.search(owner, id, { text: 'ReconcileWriter' }, signal);
  const cold = Promise.all([query(), query(), query(controller.signal)]);
  controller.abort();
  const [first, second, cancelled] = await cold;
  expect(first.hits[0]?.title).toBe('ReconcileWriter');
  expect(second).toEqual(first);
  expect(cancelled.reason).toBe('CANCELLED');
  expect(state.reads - reads).toBe(1);
  service.stop();
});

it('cancels a pending search on shutdown and releases the warm index', async () => {
  const { service, owner, connectionId: id, index, state } = await evaluationFixture();
  const query = () => service.search(owner, id, { text: 'ReconcileWriter' }, new AbortController().signal);
  await index();
  expect((await query()).hits[0]?.title).toBe('ReconcileWriter');
  const pending = query();
  service.stop();
  expect(await pending).toMatchObject({ reason: 'CANCELLED', hits: [] });
  const reads = state.reads;
  expect((await query()).hits[0]?.title).toBe('ReconcileWriter');
  expect(state.reads).toBeGreaterThan(reads);
});

it('rejects invalid bounds, disconnected bindings, deleted branches and malformed cold snapshots', async () => {
  const { service, owner, connectionId: id, state, index, deps } = await evaluationFixture();
  const signal = new AbortController().signal;
  for (const query of [{ text: 'x', limit: 0 }, { text: 'x', limit: 0.5 }, { text: 'x'.repeat(8193) },
    { text: 'x', expanded: ['x'.repeat(129)] }, { text: 'x', expanded: Array<string>(33).fill('a') }]) {
    await expect(service.search(owner, id, query, signal)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  }
  const query = { text: 'cancel' };
  await index();
  expect((await service.search(owner, id, { text: 'word '.repeat(600) }, signal)).reason).toBe('LIMIT_EXCEEDED');
  const search = () => service.search(owner, id, query, signal);
  const result = await search();
  const hit = result.hits[0]!;
  const selection = { snapshot: result.snapshot!, id: hit.id };
  await expect(service.resolve(owner, id, { ...selection, snapshot: 'earlier' }, signal)).rejects.toThrow();
  await expect(service.resolve(owner, id, { ...selection, id: 'unknown' }, signal)).rejects.toThrow();
  await expect(service.resolve(owner, id, { ...selection, excluded: [hit.sourceId] }, signal)).rejects.toThrow();
  state.allowed = false;
  expect(await search()).toMatchObject({ reason: 'ACCESS_DENIED', support: 'none', gaps: [], hits: [], warning: null });
  state.allowed = true;
  state.generation++;
  expect((await search()).reason).toBe('UNVERIFIED');
  state.generation--;
  const original = state.head;
  state.head = null;
  expect((await service.status(owner, id)).reason).toBe('BRANCH_DELETED');
  await expect(index()).rejects.toThrow();
  expect((await search()).reason).toBe('UNVERIFIED');
  state.head = original;
  state.tree.set('unknown', 'unlisted');
  expect((await service.status(owner, id)).reason).toBe('FOREIGN_BRANCH');
  expect((await createRepositoryInformationModule(deps).search(owner, id, query, signal)).reason).toBe('FAILED');
});

it('refuses a revoked warm result before resolve and never rescans or writes on warm search', async () => {
  const { service, index, state, owner, connectionId: id, deps } = await evaluationFixture();
  const signal = new AbortController().signal;
  const query = { text: 'stop a running task' };
  expect((await service.search(owner, id, query, signal)).reason).toBe('NOT_INDEXED');
  expect((await index()).state).toBe('current');
  const cold = await service.search(owner, id, query, signal);
  expect(cold.hits).toHaveLength(1);
  expect(cold.hits[0]?.lexical).toBe(0);
  expect(cold).toMatchObject({ support: 'related', hits: [{ support: 'related' }], warning: 'PARTIAL_EVIDENCE', gaps: [] });
  const { reads, lists, sourceReads } = state;
  expect(await service.search(owner, id, query, signal)).toEqual(cold);
  expect(state).toMatchObject({ reads, lists, sourceReads, writes: 1 });
  const selection = { snapshot: cold.snapshot!, id: cold.hits[0]!.id };
  expect((await service.resolve(owner, id, selection, signal)).text).toBe('cancel ongoing work');
  const excluded = [selection.id];
  expect((await service.search(owner, id, { ...query, excluded }, signal)).hits).toHaveLength(0);
  await expect(service.resolve(owner, id, { ...selection, excluded }, signal)).rejects.toThrow();
  const expanded = await service.search(owner, id, { text: 'xqzyzx', expanded: ['ReconcileWriter'], limit: 1 }, signal);
  expect(expanded.hits[0]?.kind).toBe('declaration');
  expect(expanded).toMatchObject({ support: 'related', hits: [{ support: 'related' }], warning: 'PARTIAL_EVIDENCE' });
  const declaration = { snapshot: expanded.snapshot!, id: expanded.hits[0]!.id };
  expect((await service.resolve(owner, id, declaration, signal)).text).toBe('ReconcileWriter()');
  expect(await createRepositoryInformationModule(deps).search(owner, id, query, signal)).toEqual(cold);
  state.allowed = false;
  await expect(service.resolve(owner, id, selection, signal)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  state.allowed = true;
  state.source = 'f'.repeat(40);
  expect(await service.search(owner, id, query, signal)).toMatchObject({ reason: 'STALE', support: 'none', gaps: [], hits: [] });
  await expect(service.resolve(owner, id, selection, signal)).rejects.toThrow();
  state.head = 'e'.repeat(40);
  expect((await service.search(owner, id, query, signal)).reason).toBe('UNVERIFIED');
  expect((await service.search(owner, id, query, AbortSignal.abort())).reason).toBe('CANCELLED');
});
