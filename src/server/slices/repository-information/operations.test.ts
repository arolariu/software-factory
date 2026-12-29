import { expect, it, vi } from 'vitest';
import * as logger from '../../core/telemetry/logger.js';
import { ProviderFailure } from '../artifacts/module.js';
import { connectedFixture } from '../repo-connectors/local-git/fixtures.test-helper.js';
import { createRepositoryInformationModule } from './module.js';
import { evaluationFixture } from './evaluation.test-helper.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { validateSnapshot } from './snapshot.js';
import { informationStore } from './store.js';
import { githubPublication } from './github-publication.js';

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
    generation: state.generation };
  expect((await service.start(owner, id, { ...command, action: 'reindex', requestId: 'denied' })).reason).toBe('PUSH_REFUSED');
  refuse = false;
  state.head = 'e'.repeat(40);
  await service.start(owner, id, { ...command, action: 'adopt', expectedHead: state.head, requestId: 'other' });
  state.head = initial.head;
  const adopted = await service.start(owner, id, { ...command, action: 'adopt', requestId: 'restored' });
  expect(state.writes).toBe(1);
  expect(adopted.state).toBe('stale');
});

it('rebuilds an adopted index without requiring access to discarded source history', async () => {
  const { deps, owner, connectionId: id, index, state, service } = await evaluationFixture();
  const first = await index();
  state.head = 'e'.repeat(40);
  await service.start(owner, id, { action: 'adopt', requestId: 'initial', generation: state.generation,
    expectedHead: state.head, expectedSource: first.source! });
  const access = await deps.access(owner, id);
  const reader = { ...access.reader, async list(...args: Parameters<typeof access.reader.list>) {
    if (args[0].commit !== state.source) throw new Error('SOURCE_CHANGED');
    return access.reader.list(...args);
  } };
  state.source = 'f'.repeat(40);
  const fresh = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader }) });
  const result = await fresh.start(owner, id, { action: 'reindex', requestId: 'force-updated', generation: state.generation,
    expectedSource: { ...first.source!, commit: state.source }, expectedHead: state.head });
  expect(result.state).toBe('current');
  expect(result.audit?.source.commit).toBe(state.source);
});

it('cancels staging at shutdown before publication', async () => {
  const { deps, owner, connectionId: id, state } = await evaluationFixture();
  const access = await deps.access(owner, id);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const reader = { ...access.reader, async list(...args: Parameters<typeof access.reader.list>) {
    started.resolve();
    await resume.promise;
    return access.reader.list(...args);
  } };
  const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader }) });
  const source = (await service.status(owner, id)).source!;
  const work = service.start(owner, id, { requestId: 'shutdown', generation: state.generation,
    action: 'index', expectedSource: source, expectedHead: null });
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
  const command = { requestId: 'pending', action: 'index' as const, generation: state.generation, expectedHead: null, expectedSource };
  const result = service.start(owner, id, command);
  await sent.promise;
  try {
    expect((await service.status(owner, id)).phase).toBe('publishing');
    expect((await service.cancel(owner, id, command.requestId)).phase).toBe('publishing');
    service.stop();
  } finally { resume.resolve(); await result; }
  expect((await result).reason).toBe('UNVERIFIED');
  expect((await service.recheck(owner, id)).reason).toBe('UNVERIFIED');
  const search = await service.search(owner, id, { text: 'cancel' }, new AbortController().signal);
  expect(search.reason).toBe('UNVERIFIED');
  await expect(service.start(owner, id, { ...command, requestId: 'second' })).rejects.toThrow();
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
    expectedSource: (await service.status(owner, id)).source! };
  expect((await service.start(owner, id, { ...command, requestId: 'first' })).reason).toBe('FAILED');
  state.source = 'a'.repeat(40);
  const retry = { ...command, expectedSource: { ...command.expectedSource, commit: state.source }, requestId: 'retry' };
  expect((await service.start(owner, id, retry)).audit?.source.commit).toBe(state.source);
  expect(state.lists).toBe(2);
  writable = false;
  expect((await service.status(owner, id)).reason).toBe('ACCESS_DENIED');
});

it('rebuilds on processing-version drift even at an unchanged source commit', async () => {
  const { index, state, owner, connectionId: id, service } = await evaluationFixture();
  await index();
  const { manifest } = validateSnapshot(state.tree);
  manifest.indexMetadata.embedding.modelRevision = 'earlier';
  state.tree.set('manifest.json', canonicalJson(manifest));
  expect(await service.status(owner, id)).toMatchObject({ state: 'stale', reason: 'INCOMPATIBLE' });
  expect((await service.search(owner, id, { text: 'cancel' }, new AbortController().signal)).reason).toBe('INCOMPATIBLE');
  expect((await index()).state).toBe('current');
  expect(state.writes).toBe(2);
  expect(validateSnapshot(state.tree).manifest.indexMetadata.embedding.modelRevision).not.toBe('earlier');
});

it('requires trust before an explicit processing upgrade of a previously adopted index', async () => {
  const { index, state, owner, connectionId: id, service } = await evaluationFixture();
  const initial = await index();
  state.head = 'e'.repeat(40);
  const { manifest } = validateSnapshot(state.tree);
  const command = { generation: state.generation, expectedHead: state.head, expectedSource: initial.source! };
  await expect(service.start(owner, id, { ...command, action: 'reindex', requestId: 'untrusted' })).rejects.toThrow();
  expect((await service.start(owner, id, { ...command, action: 'adopt', requestId: 'verify' })).state).toBe('current');
  expect(state.writes).toBe(1);
  manifest.indexMetadata.chunkerVersion = 1;
  state.tree.set('manifest.json', canonicalJson(manifest));
  expect((await service.status(owner, id)).state).toBe('stale');
  expect((await index()).state).toBe('current');
  expect(state.writes).toBe(2);
});

it('aggregates repeated file phases and reports the measured failure category before publication', async () => {
  const { deps, owner, connectionId: id, index, state } = await evaluationFixture();
  const log = vi.spyOn(logger, 'logEvent');
  try {
    await index();
    const phases = log.mock.calls.filter(call => call[1] === 'INFORMATION_PHASE');
    expect(phases.map(call => call[2]?.['index.phase'])).toEqual(['reading', 'extracting', 'embedding', 'verifying', 'publishing']);
    for (const call of phases) expect(call[2]?.['duration_ms']).toEqual(expect.any(Number));
    const access = await deps.access(owner, id);
    state.source = 'f'.repeat(40);
    const reader = { ...access.reader, list: async () => Array.from({ length: 5001 }, (_, i) =>
      ({ path: `docs/${i}.md`, blob: state.source, size: 10 })) };
    const service = createRepositoryInformationModule({ ...deps, access: async () => ({ ...access, reader }) });
    const status = await service.status(owner, id);
    const result = await service.start(owner, id, { action: 'reindex', expectedSource: status.source!,
      expectedHead: state.head, generation: state.generation, requestId: 'too-many' });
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
    expectedHead: null, action: 'index' as const };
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
  expect((await service.start(owner, id, { ...command, requestId: 'retry' })).state).toBe('current');
  expect(state.lists).toBe(1);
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
    generation: state.generation, requestId: 'rename' })).state).toBe('current');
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
