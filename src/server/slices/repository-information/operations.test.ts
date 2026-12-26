import { expect, it } from 'vitest';
import { connectedFixture } from '../repo-connectors/local-git/fixtures.test-helper.js';
import { createRepositoryInformationModule } from './module.js';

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
  const command = { generation: status.generation, requestId: 'first', action: 'index' as const, expectedSource: status.source!, expectedHead: null };
  const uncertain = await module.start(owner, connectionId, command);
  expect(uncertain.reason).toBe('UNVERIFIED');
  const restarted = createRepositoryInformationModule({ db, access });
  const confirmed = await restarted.recheck(owner, connectionId);
  expect(confirmed.state).toBe('current');
  expect(confirmed.audit?.lastIndexedBy.name).toBe('Software Factory');
  expect((await restarted.start(owner, connectionId, command)).head).toBe(confirmed.head);
  expect(writes).toBe(1);
  await expect(restarted.start(owner, connectionId, { ...command, action: 'reindex' })).rejects.toThrow();
  const refresh = { ...command, requestId: 'again', expectedHead: confirmed.head, action: 'reindex' as const };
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
  const adopt = { ...refresh, action: 'adopt' as const, expectedHead: foreign, expectedSource: observed.source!, requestId: 'adopt' };
  expect((await restarted.start(owner, connectionId, adopt)).state).toBe('stale');
  expect(await target.head()).toBe(foreign);
  expect(writes).toBe(1);
}, 90_000);

it('keeps an occupied branch retryable after a definite pre-write refusal', async () => {
  const { db, connector, binding, owner, connectionId, git } = await connectedFixture();
  const target = connector.informationPublication(binding);
  const module = createRepositoryInformationModule({ db, access: async () => ({
    reader: connector.informationSource(binding), git: target, generation: binding.generation,
    writable: true, author: 'Software Factory',
  }) });
  const status = await module.status(owner, connectionId);
  const command = { generation: status.generation, requestId: 'first', action: 'index' as const,
    expectedSource: status.source!, expectedHead: null };
  const indexed = await module.start(owner, connectionId, command);
  git('commit', '--allow-empty', '-qm', 'advance');
  git('switch', '-q', 'software-factory-information');
  const stale = await module.status(owner, connectionId);
  const refresh = { ...command, action: 'reindex' as const, requestId: 'second',
    expectedSource: stale.source!, expectedHead: indexed.head };
  expect((await module.start(owner, connectionId, refresh)).reason).toBe('BRANCH_OCCUPIED');
  git('switch', '-q', 'main');
  expect((await module.start(owner, connectionId, { ...refresh, requestId: 'third' })).state).toBe('current');
}, 90_000);

it('cancels before dispatch, rejects competing writers and binds confirmation to the connection generation', async () => {
  const { db, connector, binding, owner, connectionId } = await connectedFixture();
  const source = connector.informationSource(binding);
  const started = Promise.withResolvers<void>();
  const reader = { ...source, async list(pin: { commit: string }, signal: AbortSignal) {
    started.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return source.list(pin, signal);
  } };
  const git = connector.informationPublication(binding);
  const module = createRepositoryInformationModule({ db, access: async () => ({
    reader, git, generation: binding.generation, writable: true, author: 'Software Factory',
  }) });
  const status = await module.status(owner, connectionId);
  const command = { generation: status.generation, requestId: 'one', action: 'index' as const,
    expectedSource: status.source!, expectedHead: null };
  await expect(module.start(owner, connectionId, { ...command, generation: status.generation + 1 })).rejects.toThrow();
  const result = module.start(owner, connectionId, command);
  await started.promise;
  await expect(module.start(owner, connectionId, { ...command, requestId: 'other' })).rejects.toThrow();
  await module.cancel(owner, connectionId, 'one');
  expect((await result).reason).toBe('CANCELLED');
  expect(await git.head()).toBeNull();
});
