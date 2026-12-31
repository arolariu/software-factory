import { expect, it, onTestFinished, vi } from 'vitest';
import { syntheticEmbedding, syntheticEncoder } from '../../src/server/slices/repository-information/encoder.test-helper.js';
import { evaluationFixture } from '../../src/server/slices/repository-information/evaluation.test-helper.js';
import { validateSnapshot } from '../../src/server/slices/repository-information/snapshot.js';
import type { Repository } from '../experiments/ranking.js';
import { inspect, measure } from '../runners/search.js';

it('checks actual post-admission resolution and refuses substituted bytes even on the right path', async () => {
  const answer = { path: 'tools.ts', kind: 'declaration' as const, start: 16, end: 22, text: 'Rotate()' };
  const repo: Repository = {
    name: 'test', suite: 'english', files: { 'tools.ts': 'export function Rotate() {}' }, spans: [answer],
    cases: [{ text: 'Rotate', control: 'literal', direction: 'en-en', answer }],
  };
  const { index, service, state, connectionId: id, owner } = await evaluationFixture(new Map(Object.entries(repo.files)));
  onTestFinished(service.stop);
  expect((await index()).state).toBe('current');
  const records = inspect(repo, validateSnapshot(state.tree).files);
  const run = () => measure(repo, records, { service, owner, id, commit: state.source }, 'fixture');
  expect((await run()).rows).toMatchObject([{ candidates: [0], ordered: [0], hits: [0], labels: ['direct'] }]);
  const resolve = service.resolve;
  using change = vi.spyOn(service, 'resolve').mockImplementationOnce(async (...args) => ({
    ...await resolve(...args), text: 'Rotate(count)',
  }));
  await expect(run()).rejects.toThrow('Unverified resolution');
  expect(change).toHaveBeenCalledOnce();
});

async function copyProbe() {
  const spans = ['a.md', 'b.md'].flatMap(path => [
    { path, kind: 'section' as const, start: 0, end: 7, text: '# Twin\n' },
    { path, kind: 'section' as const, start: 7, end: 14, text: `Extra ${path[0]}` },
  ]);
  const repo: Repository = {
    name: 'test', suite: 'english', spans, files: { 'a.md': '# Twin\nExtra a', 'b.md': '# Twin\nExtra b' },
    cases: [{ text: 'Twin', control: 'copy', direction: 'en-en', answer: spans[0]! }],
  };
  // Split each source into the shared passage and a different second passage.
  const budget = { maxTokens: 7, countTokens: (text: string) => text.length };
  const embedding = syntheticEmbedding({ ...syntheticEncoder(), budget, similarity: () => 1 });
  const { index, service, state, connectionId: id, owner } = await evaluationFixture(new Map(Object.entries(repo.files)), embedding);
  onTestFinished(service.stop);
  expect((await index()).state).toBe('current');
  const records = inspect(repo, validateSnapshot(state.tree).files);
  const run = () => measure(repo, records, { service, owner, id, commit: state.source }, 'fixture');
  return { run, service, records, spans };
}

it('distinguishes a narrowed abstention on replay even without any copy leak', async () => {
  const { run, service } = await copyProbe();
  const first = await run();
  const { search } = service;
  service.search = async (...args) => {
    const result = await search(...args);
    return args[2].excluded?.length ? { ...result, hits: [], support: 'none', warning: null,
      snapshot: null, reason: 'BELOW_THRESHOLD' } : result;
  };
  const repeat = await run();
  expect(repeat.rows[0]!.excluded).toBe(0);
  expect(repeat.rows).not.toEqual(first.rows);
});

it.each(['direct', 'missing warning', 'outside discovery'])('rejects a narrowed selection with %s', async fault => {
  const { run, service } = await copyProbe();
  const { search, candidates } = service;
  service.search = async (...args) => {
    const result = await search(...args);
    if (!args[2].excluded?.length || fault === 'outside discovery') return result;
    if (fault === 'missing warning') return { ...result, warning: null };
    return { ...result, support: 'direct', warning: null, hits: result.hits.map(hit => ({ ...hit, support: 'direct' as const })) };
  };
  service.candidates = async (...args) => {
    const result = await candidates(...args);
    return args[2].excluded?.length && fault === 'outside discovery' ? { ...result, candidates: [] } : result;
  };
  await expect(run()).rejects.toThrow(/support|discovery/u);
});

it.each(['discovery', 'both'])('counts other passages from an excluded source in narrowed %s', async fault => {
  const { run, service, records, spans } = await copyProbe();
  expect((await run()).rows[0]!.excluded).toBe(0);
  const twins = new Map([...records].filter(([, ref]) => spans[ref.position]!.start === 0).map(([id, ref]) => [ref.sourceId, id]));
  // Simulate honoring only the twin ID even when the whole source was excluded.
  function weakened<T extends { excluded?: readonly string[] }>(input: T) {
    return input.excluded ? { ...input, excluded: input.excluded.map(key => twins.get(key) ?? key) } : input;
  }
  const { search, candidates, resolve } = service;
  service.candidates = (owner, id, query, signal) => candidates(owner, id, weakened(query), signal);
  if (fault === 'both') {
    service.search = (owner, id, query, signal) => search(owner, id, weakened(query), signal);
    service.resolve = (owner, id, selection, signal) => resolve(owner, id, weakened(selection), signal);
  }
  expect((await run()).rows[0]!.excluded).toBe(fault === 'both' ? 2 : 1);
});
