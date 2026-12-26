import { expect, it } from 'vitest';
import { connectedFixture } from '../repo-connectors/local-git/fixtures.test-helper.js';
import { createRepositoryInformationModule } from './module.js';
import { evaluationFixture } from './evaluation.test-helper.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { validateSnapshot } from './snapshot.js';
import { informationStore } from './store.js';
import { githubPublication } from './github-publication.js';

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
    action: 'index', expectedHead: null, expectedSource: status.source! });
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
    expectedHead: null, expectedSource: status.source! })).reason).toBe('UNVERIFIED');
  state.generation++;
  expect((await service.recheck(owner, id)).reason).toBe('ADOPTION_REQUIRED');
  expect((await service.search(owner, id, { text: 'cancel' }, new AbortController().signal)).reason).toBe('UNVERIFIED');
  state.head = null;
  expect((await service.status(owner, id)).reason).toBe('BRANCH_DELETED');
  expect(state.writes).toBe(1);
});

it('only trusts foreign records after verification and uses locally regenerated vectors after restart', async () => {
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
  const adopt = (requestId: string) => service.start(owner, id, { requestId, action: 'adopt',
    expectedSource: manifest.source, expectedHead: state.head, generation: state.generation });
  manifest.lastIndexedBy.name = 'Spoof';
  replaceFile();
  expect((await service.status(owner, id)).reason).toBe('FOREIGN_BRANCH');
  manifest.lastIndexedBy.name = 'Fixture';
  file.inbound++;
  replaceFile();
  expect((await adopt('tampered')).reason).toBe('FOREIGN_BRANCH');
  file.inbound--;
  const model = manifest.indexMetadata.embedding;
  const revision = model.modelRevision;
  model.modelRevision = 'unknown';
  replaceFile();
  expect((await adopt('incompatible')).reason).toBe('INCOMPATIBLE');
  model.modelRevision = revision;
  file.vectors[0] = Buffer.alloc(384 * 4).toString('base64');
  replaceFile();
  expect((await adopt('safe')).state).toBe('current');
  const restarted = createRepositoryInformationModule(deps);
  const result = await restarted.search(owner, id, { text: 'stop a running task' }, new AbortController().signal);
  expect(result.hits[0]?.semantic).toBeGreaterThan(0.35);
  expect((await index()).head).toBe(state.head);
  expect(state.writes).toBe(1);
  state.source = 'f'.repeat(40);
  expect((await restarted.search(owner, id, { text: 'cancel' }, new AbortController().signal)).reason).toBe('STALE');
  expect((await restarted.start(owner, id, { requestId: 'new', action: 'reindex', generation: state.generation,
    expectedSource: { ...manifest.source, commit: state.source }, expectedHead: state.head })).state).toBe('current');
  expect(state.writes).toBe(2);
});

it('blocks publication when access, author, source or destination changes during staging', async () => {
  const { owner, connectionId: id, deps, state } = await evaluationFixture();
  const access = await deps.access(owner, id);
  const { ref, commit } = await access.reader.pin(new AbortController().signal);
  const command = { generation: state.generation, action: 'index' as const, expectedHead: null, expectedSource: { ref, commit } };
  const run = async (requestId: string, change: () => typeof access) => {
    let calls = 0;
    const service = createRepositoryInformationModule({ ...deps, access: async () => ++calls === 2 ? change() : access });
    return service.start(owner, id, { ...command, requestId });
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
  await expect(denied.start(owner, id, { ...command, requestId: 'write' })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  const service = createRepositoryInformationModule(deps);
  await expect(service.start(owner, id, { ...command, requestId: 'denied' })).rejects.toThrow();
  await expect(service.cancel(owner, id, 'missing')).rejects.toThrow();
  expect(state.writes).toBe(0);
});

it('reports staging failures, refuses a second writer and retires interrupted staging on recheck', async () => {
  const { owner, connectionId: id, deps, state, service } = await evaluationFixture();
  const access = await deps.access(owner, id);
  const { ref, commit } = await access.reader.pin(new AbortController().signal);
  const command = { generation: state.generation, action: 'index' as const, expectedHead: null, expectedSource: { ref, commit } };
  const failures = [
    [new Error('LIMIT_EXCEEDED'), 'LIMIT_EXCEEDED'], [new DOMException('timeout', 'TimeoutError'), 'TIMEOUT'],
    [Object.assign(new Error(), { code: 'MODEL_UNAVAILABLE' }), 'MODEL_UNAVAILABLE'],
    [new ApiFailure('LOCAL_GIT_DRIFT'), 'FAILED'], [new Error('invalid source'), 'FAILED'],
  ] as const;
  for (const [i, [cause, reason]] of failures.entries()) {
    const reader = { ...access.reader, list: async () => { throw cause; } };
    const broken = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader }) });
    expect((await broken.start(owner, id, { ...command, requestId: `failure-${i}` })).reason).toBe(reason);
  }
  const store = informationStore(deps.db);
  const key = sha256Hex(canonicalJson(['local', '42']));
  const sequence = store.reserve({ connectionId: id, generation: state.generation, repositoryKey: key,
    fingerprint: 'interrupted', requestId: 'lost', source: commit, marker: 'lost', parent: null, adopted: 0,
    authorHash: sha256Hex(access.author), head: null, state: 'staging', digest: '' });
  const search = () => service.search(owner, id, { text: 'cancel' }, new AbortController().signal);
  expect((await search()).reason).toBe('BUILDING');
  await expect(service.start(owner, id, { ...command, requestId: 'another' })).rejects.toThrow();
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
