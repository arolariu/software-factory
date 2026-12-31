import { expect, it, onTestFinished, vi } from 'vitest';
import type { InformationOverrideDto, InformationSettingsDto } from '../../../shared/slices/repository-information/configuration.js';
import { effective } from './configuration.js';
import { evaluationFixture } from './evaluation.test-helper.js';
import { createRepositoryInformationModule } from './module.js';
import * as ranking from './ranking.js';
import { fixtureRanking } from './ranking.test-helper.js';

const signal = new AbortController().signal;

async function fixture() {
  const base = await evaluationFixture();
  const { deps, service, connectionId: a, owner, state } = base;
  const b = 'second';
  deps.db.exec(`INSERT INTO repositories VALUES ('two','github','github.com','fixture','42','fixture','fixture');
    INSERT INTO repo_connections(id,repo_id,user_id,identity_id,connected_at) VALUES ('second','two','owner','actor',1)`);
  deps.bindings = () => [{ id: a, generation: state.generation, host: 'local', repositoryId: '42' },
    { id: b, generation: 1, host: 'github.com', repositoryId: '42' }];
  deps.localGeneration = (_, id) => id === a ? state.generation : 1;
  onTestFinished(service.stop);
  let request = 0;
  const read = (id = a) => service.configuration(owner, id);
  function save(override: InformationOverrideDto, id = a) {
    const { binding, revision, defaultsRevision } = read(id);
    return service.saveConfiguration(owner, id, { version: 1, requestId: `override-${++request}`,
      expectedRevision: revision, defaultsRevision, binding, override });
  }
  function propose(settings: InformationSettingsDto) {
    const proposal = { version: 1 as const, expectedRevision: service.defaults().revision, settings };
    const preview = service.previewDefaults(owner, proposal);
    return { ...preview, save: () => service.saveDefaults(owner, { ...proposal,
      requestId: `defaults-${++request}`, previewDigest: preview.digest }) };
  }
  return { ...base, a, b, read, save, propose };
}

it('never treats impact metadata alone as authority for repository settings', async () => {
  const { a, owner, deps, read, service } = await fixture();
  delete deps.localGeneration;
  expect(() => read()).toThrow('ACCESS_DENIED');
  expect(() => service.saveConfiguration(owner, a, { version: 1, binding: '0'.repeat(64), requestId: 'missing-authority',
    expectedRevision: 0, defaultsRevision: 0, override: {} })).toThrow('ACCESS_DENIED');
});

it('inherits individual weights and fields across restarts without changing another repository', async () => {
  const { a, b, owner, deps, read, save, propose } = await fixture();
  const original = read(b);
  const override = { retrieval: { graphSeeds: 2 }, ranking: { weights: { lexical: 4 }, limit: 1 } };
  const custom = save(override);
  expect(read(b)).toEqual(original);
  expect(custom.effective).toMatchObject({ retrieval: { graph: true, graphSeeds: 2 }, ranking: {
    weights: { exact: 1, lexical: 4, semantic: 1 }, limit: 1 } });
  const { effective } = original;
  const proposal = propose({ ...effective, ranking: { ...effective.ranking, limit: 6 } });
  expect(proposal.affected).toEqual([{ connectionId: b, rebuild: false }]);
  save({ ...override, formats: ['markdown'] });
  expect(() => proposal.save()).toThrow('ACTION_UNAVAILABLE');
  const next = propose({ ...effective, ranking: { ...effective.ranking, limit: 6,
    weights: { exact: 3, lexical: 2, semantic: 1 } } });
  expect(next.affected).toHaveLength(2);
  next.save();
  const restarted = createRepositoryInformationModule(deps);
  onTestFinished(restarted.stop);
  expect(restarted.configuration(owner, a).effective).toMatchObject({ formats: ['markdown'],
    ranking: { limit: 1, weights: { exact: 3, lexical: 4, semantic: 1 } } });
  expect(save({ ranking: { weights: { lexical: 4 } } }).effective).toMatchObject({
    formats: null, retrieval: { graphSeeds: 8 }, ranking: { limit: 6, weights: { exact: 3, lexical: 4 } } });
  expect(save({}).effective).toEqual(read(b).effective);
  save({ ranking: { limit: 2 } });
  deps.db.prepare('UPDATE repo_connections SET generation=generation+1 WHERE id=?').run(a);
  expect(read().override).toEqual({});
});

it('refuses incompatible inherited channel weights and never silently substitutes a held recipe', async () => {
  const { save, read, propose } = await fixture();
  const { effective } = read();
  save({ ranking: { weights: { semantic: 2 } } });
  const settings = { ...effective, retrieval: { ...effective.retrieval, semantic: false },
    ranking: { ...effective.ranking, weights: { ...effective.ranking.weights, semantic: 0 } } };
  expect(() => propose(settings)).toThrow('INVALID_REQUEST');
  expect(() => propose({ ...effective, model: 'bekko8' })).toThrow('INVALID_REQUEST');
  expect(() => save({ retrieval: { graph: false, lexical: false, exact: false, semantic: false } })).toThrow('INVALID_REQUEST');
  expect(() => save({ ranking: { corroboration: 0.9 } })).toThrow('INVALID_REQUEST');
  expect(read().effective.retrieval.semantic).toBe(true);
});

it('rejects unknown fields even when a non-HTTP caller supplies a policy or override', async () => {
  const { read } = await fixture();
  const settings = read().effective;
  const override = { ranking: { limit: 1, acceptAll: true } };
  const badDefaults = { ...settings, maxSourceBytes: 1000000000 };
  expect(() => effective(settings, override)).toThrow('INVALID_REQUEST');
  expect(() => effective(badDefaults, {})).toThrow('INVALID_REQUEST');
});

it('does not revive evidence or reviews on processing A-B-A, even after restart', async () => {
  const { a, b, owner, service, deps, index, save, state } = await fixture();
  expect((await index()).state).toBe('current');
  const first = await service.discover(owner, a, signal);
  const other = await service.discover(owner, b, signal);
  const prior = await service.candidates(owner, a, { text: 'cancel' }, signal);
  expect(prior.snapshot).toBeTruthy();
  save({ formats: ['markdown'] });
  expect((await service.status(owner, a)).state).toBe('stale');
  expect((await service.discover(owner, a, signal)).groups.map(item => item.format)).toEqual(['markdown', 'markdown']);
  expect((await service.discover(owner, b, signal, { fingerprint: other.fingerprint, offset: 0 })).fingerprint).toBe(other.fingerprint);
  save({});
  await expect(service.plan(owner, a, { discovery: first.fingerprint, selected: [0], action: 'reindex' }))
    .rejects.toThrow('ACTION_UNAVAILABLE');
  expect((await service.candidates(owner, a, { text: 'cancel' }, signal)).snapshot).toBeNull();
  const restarted = createRepositoryInformationModule(deps);
  onTestFinished(restarted.stop);
  expect((await restarted.status(owner, a)).state).toBe('stale');
  expect(state.writes).toBe(1);
  expect((await index()).state).toBe('current');
  await expect(service.resolve(owner, a, { id: prior.candidates[0]!.id, snapshot: prior.snapshot! }, signal))
    .rejects.toMatchObject({ code: 'UNVERIFIED' });
});

it('applies query-only edits without reading source, reopening the encoder or refreshing the index', async () => {
  const { a, service, owner, index, save, deps, state } = await fixture();
  await index();
  const prior = await service.candidates(owner, a, { text: 'cancel' }, signal);
  const review = await service.discover(owner, a, signal);
  const { reader } = await deps.access(owner, a);
  const read = vi.spyOn(reader, 'read');
  const open = vi.spyOn(deps.embedding, 'open');
  const before = { ...state };
  save({ retrieval: { semantic: false }, ranking: { weights: { semantic: 0 }, limit: 1 } });
  expect(state).toEqual(before);
  await expect(service.plan(owner, a, { action: 'reindex', discovery: review.fingerprint, selected: [0] }))
    .rejects.toThrow('ACTION_UNAVAILABLE');
  await expect(service.resolve(owner, a, { snapshot: prior.snapshot!, id: prior.candidates[0]!.id }, signal))
    .rejects.toMatchObject({ code: 'UNVERIFIED' });
  const result = await service.search(owner, a, { text: 'ReconcileWriter' }, signal);
  expect(result.hits).toHaveLength(1);
  expect((await service.candidates(owner, a, { text: 'cancel' }, signal)).snapshot).toBeTruthy();
  expect(open).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(state.reads).toBe(before.reads);
  expect((await service.status(owner, a)).state).toBe('current');
  expect(state.writes).toBe(1);
});

it('uses the saved ranking policy for repositories connected after a defaults change', async () => {
  const { a, owner, service, deps, index, read, propose } = await fixture();
  const { effective } = read();
  const bindings = deps.bindings!;
  deps.bindings = () => [];
  propose({ ...effective, ranking: { ...effective.ranking, constant: 37, limit: 2 } }).save();
  deps.bindings = bindings;
  await index();
  const rank = vi.spyOn(ranking, 'rank');
  expect((await service.search(owner, a, { text: 'ReconcileWriter' }, signal)).hits).toHaveLength(1);
  expect(rank.mock.calls[0]![2]).toMatchObject({ constant: 37, limit: 2 });
});

it('checks explicit ranking weights against saved retrieval when channels are omitted', async () => {
  const { a, owner, service, index, save, deps } = await fixture();
  await index();
  const { effective } = save({ retrieval: { semantic: false }, ranking: { weights: { semantic: 0 } } });
  const adapter = fixtureRanking();
  const compatible = adapter.defaults(effective.retrieval);
  const search = (policy: typeof compatible) => service.search(owner, a, { text: 'ReconcileWriter' }, signal, undefined, policy);
  using access = vi.spyOn(deps, 'access');
  using open = vi.spyOn(deps.embedding, 'open');
  await expect(search({ ...compatible, limit: 0 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(access).not.toHaveBeenCalled();
  await expect(search(adapter.defaults())).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(search({ ...compatible, weights: { ...compatible.weights, lexical: 0 } }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const policy = { ...compatible, weights: { ...compatible.weights } };
  const pending = search(policy);
  policy.weights.semantic = 1;
  expect((await pending).hits.map(hit => hit.title)).toEqual(['ReconcileWriter']);
  expect(open).not.toHaveBeenCalled();
});

it('never reads disabled formats or treats enabling one as source approval', async () => {
  const { a, owner, service, index, save, deps } = await fixture();
  const { reader } = await deps.access(owner, a);
  const read = vi.spyOn(reader, 'read');
  save({ formats: ['typescript'] });
  const review = await service.discover(owner, a, signal);
  expect(review.groups).toMatchObject([{ format: 'typescript', approved: false }]);
  expect(review.detected).toEqual([{ format: 'markdown', files: 3 }, { format: 'typescript', files: 1 }]);
  expect((await index()).counts).toMatchObject({ files: 1, sections: 0 });
  expect(read.mock.calls.map(([, file]) => file.path)).toEqual(['Writer.ts']);
  save({});
  const page = await service.discover(owner, a, signal);
  expect(page.groups.filter(item => item.approved).map(item => item.format)).toEqual(['typescript']);
});

it.each(['override', 'defaults'])('retires only disabled folder approvals on %s narrowing across restart', async scope => {
  const { a, owner, service, index, save, propose, deps, state } = await fixture();
  expect((await index()).state).toBe('current');
  const approved = await service.discover(owner, a, signal);
  expect(approved.groups.every(group => group.approved)).toBe(true);
  const automatic = service.defaults().settings;
  if (scope === 'defaults') {
    propose({ ...automatic, formats: ['markdown'] }).save();
    propose(automatic).save();
  } else {
    save({ formats: ['markdown'] });
    save({});
  }
  service.stop();
  const restarted = createRepositoryInformationModule(deps);
  onTestFinished(restarted.stop);
  const page = await restarted.discover(owner, a, signal);
  expect(page.groups).toMatchObject([
    { format: 'markdown', approved: true }, { format: 'typescript', approved: false },
    { format: 'markdown', approved: true },
  ]);
  expect((await restarted.status(owner, a)).state).toBe('stale');
  expect(state.writes).toBe(1);
});

it('keeps reconfirmed legacy approvals but drops unclassified ones on narrowing', async () => {
  const { a, owner, service, index, save, deps } = await fixture();
  await index();
  deps.db.exec('UPDATE repository_information_scope SET format=NULL');
  expect((await index()).state).toBe('current');
  save({ formats: ['markdown'] });
  const discover = () => service.discover(owner, a, signal);
  expect((await discover()).groups.map(group => group.approved)).toEqual([true, true]);
  deps.db.exec('UPDATE repository_information_scope SET format=NULL');
  save({});
  expect((await discover()).groups.map(group => group.approved)).toEqual([true, false, true]);
  save({ formats: ['markdown'] });
  expect((await discover()).groups.map(group => group.approved)).toEqual([false, false]);
});

it.each(['formats', 'query'])('rejects dispatch if %s defaults change and are restored while publishing', async edit => {
  const { a, deps, owner, state, read, propose } = await fixture();
  const indexing = createRepositoryInformationModule(deps);
  onTestFinished(indexing.stop);
  const page = await indexing.discover(owner, a, signal);
  const { git } = await deps.access(owner, a);
  const write = git.write.bind(git);
  vi.spyOn(git, 'write').mockImplementationOnce((...args) => {
    const original = read().effective;
    propose(edit === 'formats' ? { ...original, formats: ['markdown'] } :
      { ...original, ranking: { ...original.ranking, limit: 1 } }).save();
    propose(original).save();
    return write(...args);
  });
  const result = await indexing.start(owner, a, { action: 'index', discovery: page.fingerprint,
    generation: state.generation, expectedHead: null, expectedSource: page.source, selected: [0], requestId: 'dispatch' });
  expect(result.reason).toBe('PACK_REVIEW_CHANGED');
  expect(state.writes).toBe(0);
});

it('confirms a dispatched write after a query-only save without requiring reconciliation', async () => {
  const { a, deps, owner, state, service, save, index } = await fixture();
  save({ formats: ['markdown'] });
  const { git } = await deps.access(owner, a);
  const write = git.write.bind(git);
  vi.spyOn(git, 'write').mockImplementationOnce(async (...args) => {
    const head = await write(...args);
    save({ formats: ['markdown'], ranking: { limit: 1 } });
    return head;
  });
  expect(await index()).toMatchObject({ state: 'current', reason: null });
  service.stop();
  const restarted = createRepositoryInformationModule(deps);
  onTestFinished(restarted.stop);
  expect(await restarted.status(owner, a)).toMatchObject({ state: 'current', head: state.head });
  expect((await restarted.candidates(owner, a, { text: 'cancel' }, signal)).snapshot).toBeTruthy();
  expect(state.writes).toBe(1);
});
