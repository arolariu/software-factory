import { expect, it, onTestFinished, vi } from 'vitest';
import { pairedRepositories } from '../../core/composition/repository-parity.test-helper.js';
import { ApiFailure } from '../../core/http/problems.js';
import { cpuFixture, syntheticEmbedding, syntheticEncoder } from './encoder.test-helper.js';
import { evaluationFixture } from './evaluation.test-helper.js';
import { neighbors } from './neighbors.js';
import { bulkCosine, defaultRetrievalPolicy, exclusions, prepareCorpus, retrieve } from './retrieval.js';
import { validateSnapshot } from './snapshot.js';
import type { EmbeddingLease, EvidenceCandidate, EvidenceQuery, RetrievalPolicy } from './types.js';

const signal = new AbortController().signal;
const lexicalOnly = {
  exact: false, lexical: true, semantic: false, graph: false, perChannel: 64, graphSeeds: 8, graphFanOut: 8,
} as const;

async function fixture(files: Map<string, string>, encoder = syntheticEncoder()) {
  const base = await evaluationFixture(files, syntheticEmbedding(encoder));
  const { service, owner, connectionId, index, deps } = base;
  onTestFinished(service.stop);
  const source = await deps.access(owner, connectionId);
  const reads = vi.spyOn(source.reader, 'read');
  expect(['current', 'empty']).toContain((await index()).state);
  const search = (query: EvidenceQuery, cancel = signal) => service.candidates(owner, connectionId, query, cancel);
  return { ...base, reads, encoder, search };
}

function channel(candidates: readonly EvidenceCandidate[], name: EvidenceCandidate['observations'][number]['channel']) {
  return candidates.flatMap(candidate => candidate.observations.filter(item => item.channel === name)
    .map(item => ({ ...item, candidate }))).sort((a, b) => a.rank - b.rank);
}

it('runs selected channels only', async () => {
  const { service, owner, connectionId: id, deps, encoder, reads, state } = await fixture(new Map([
    ['a.md', '# Relay\n[see](link.md#end)'], ['link.md', '# End'], ['relay.js', 'function Relay() {}'],
  ]));
  const run = (policy: RetrievalPolicy) => service.candidates(owner, id, { text: 'Relay' }, signal, policy);
  const before = reads.mock.calls.length;
  const infer = vi.spyOn(encoder, 'query');
  const open = vi.spyOn(deps.embedding, 'open');
  const release = vi.spyOn(encoder, 'release');
  const policy = { ...lexicalOnly, perChannel: 1, semantic: false };
  const pending = run(policy);
  policy.semantic = true;
  policy.perChannel = 64;
  const lexical = await pending;
  expect(lexical.reason).toBeNull();
  expect(lexical.candidates).toMatchObject([{ observations: [{ channel: 'lexical', rank: 1 }] }]);
  expect((await run({ ...lexicalOnly, exact: true, lexical: false })).candidates)
    .toMatchObject([{ path: 'relay.js', observations: [{ channel: 'exact', score: 3 }] }]);
  expect(open).not.toHaveBeenCalled();
  expect(infer).not.toHaveBeenCalled();
  await expect(run({ ...lexicalOnly, lexical: false, graph: true })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  infer.mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
  expect(await run(policy)).toEqual({ candidates: [], reason: 'MODEL_UNAVAILABLE', snapshot: null });
  expect(release).toHaveBeenCalledOnce();
  expect(channel((await run(policy)).candidates, 'semantic')).toHaveLength(3);
  expect(release).toHaveBeenCalledTimes(2);
  expect(reads.mock.calls.length).toBe(before);
  expect(state.writes).toBe(1);
});

it('rejects malformed policies before accessing the repository', async () => {
  const { service, owner, connectionId: id, deps } = await fixture(new Map([['a.md', 'relay']]));
  const access = vi.spyOn(deps, 'access');
  for (const invalid of [
    null, [], {}, { ...lexicalOnly, lexical: false }, { ...lexicalOnly, unknown: true },
    ...['exact', 'lexical', 'semantic', 'graph'].map(key => ({ ...lexicalOnly, [key]: 1 })),
    ...['perChannel', 'graphSeeds', 'graphFanOut'].flatMap(key =>
      [0, 1.5, NaN, Infinity, '1', key === 'perChannel' ? 65 : 9].map(value => ({ ...lexicalOnly, [key]: value }))),
  ]) {
    await expect(service.candidates(owner, id, { text: 'relay' }, signal, invalid as RetrievalPolicy))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  }
  expect(access).not.toHaveBeenCalled();
});

it('caps independent observations including graph origins, seeds and fan-out before issuing grants', async () => {
  const links = '[a](target.md#a) [b](target.md#b) [c](target.md#c) [d](target.md#d)';
  const { service, owner, connectionId: id } = await fixture(new Map([
    ['guide.md', [1, 2, 3, 4].map(n => `# Relay ${n}\n${links}`).join('\n')],
    ['target.md', '# A\n# B\n# C\n# D'],
    ['code.js', 'class Unit { Relay() {} }\nfunction Relay() {}\nfunction relay() {}'],
  ]));
  const run = (policy: RetrievalPolicy) => service.candidates(owner, id, { text: 'Relay' }, signal, policy);
  const hybrid = await run({ ...lexicalOnly, exact: true, semantic: true, graph: true, perChannel: 2 });
  for (const name of ['exact', 'lexical', 'semantic', 'graph'] as const) {
    expect(channel(hybrid.candidates, name).map(hit => hit.rank)).toEqual([1, 2]);
  }
  expect(channel(hybrid.candidates, 'exact').map(hit => hit.candidate.nameMatch)).toEqual(['literal', 'folded']);
  const bounded = await run({ ...lexicalOnly, graph: true, graphSeeds: 2, graphFanOut: 3 });
  const graph = channel(bounded.candidates, 'graph');
  expect(graph.map(hit => hit.rank)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(new Set(graph.map(hit => hit.originId)).size).toBe(2);
  expect(graph.slice(0, 3).map(hit => hit.candidate.id)).toEqual(graph.slice(3).map(hit => hit.candidate.id));
  const narrow = await run({ ...lexicalOnly, graph: true, graphSeeds: 1, graphFanOut: 1 });
  expect(channel(narrow.candidates, 'graph')).toHaveLength(1);
  await expect(service.resolve(owner, id, { snapshot: narrow.snapshot!, id: graph[1]!.candidate.id }, signal))
    .rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});

it('finds a literal beyond the BM25 cap and a translation without shared words', async () => {
  const files = new Map([
    ['capteur.js', 'export function sonde(très, longue, liste, de, paramètres) { return hiddenBody(); }'],
    ['海.md', '# 海温\n测量方法'],
    ['計.js', 'export function 温度() {}'],
  ]);
  for (let i = 0; i < 70; i++) files.set(`docs/${i}.md`, `sonde sonde sonde ${i}`);
  const encoder = syntheticEncoder(2);
  encoder.encode = async inputs => inputs.map(text => /海温|温度/u.test(text) ? Float32Array.of(1, 0) : Float32Array.of(0, 1));
  encoder.query = async text => text === 'température' ? Float32Array.of(1, 0) : Float32Array.of(0, 1);
  encoder.similarity = (a, b) => a[0] === b[0] ? 0.04 : -0.8;
  const { search, reads, state } = await fixture(files, encoder);
  const sourceReadsBefore = reads.mock.calls.length;
  const result = await search({ text: 'sonde', limit: 1 });
  expect(result.reason).toBeNull();
  const literal = channel(result.candidates, 'exact')[0]!;
  expect(literal.rank).toBe(1);
  expect(literal.candidate).toMatchObject({ title: 'sonde', nameMatch: 'literal', path: 'capteur.js' });
  const lexical = channel(result.candidates, 'lexical');
  expect(lexical).toHaveLength(64);
  expect(lexical.some(item => item.candidate.title === 'sonde')).toBe(false);
  expect(channel(result.candidates, 'semantic')).toHaveLength(64);
  expect(JSON.stringify(result)).not.toMatch(/hiddenBody|vector|support|corpus|reader/);

  const translated = await search({ text: 'température' });
  const dense = channel(translated.candidates, 'semantic');
  const semanticOnly = dense[0]!.candidate.observations[0]!;
  expect(semanticOnly.channel).toBe('semantic');
  expect(dense.slice(0, 2).map(item => item.candidate.title).sort()).toEqual(['海温', '温度']);
  expect(dense[1]!.score).toBe(0.04);
  expect(dense[2]!.score).toBe(-0.8);
  expect(channel(translated.candidates, 'lexical')).toHaveLength(0);
  expect(translated.snapshot).not.toBe(result.snapshot);
  const sourceReadsAfter = reads.mock.calls.length;
  expect(sourceReadsAfter).toBe(sourceReadsBefore);
  expect(state.writes).toBe(1);
});

it('keeps exact names, verified dotted suffixes and overloads distinct from aliases and expansions', async () => {
  const { search } = await fixture(new Map([['outil.js', `class Outil {
    mesurer(texte) {}
    mesurer(valeur) {}
  }
  function mesurer() {}
  function Mesurer() {}
  function mesurerVite() {}`]]));
  const results = (await search({ text: 'mesurer' })).candidates;
  const exact = channel(results, 'exact');
  expect(exact.map(item => item.candidate.nameMatch)).toEqual(['literal', 'folded', 'suffix', 'suffix']);
  expect(exact.slice(2).map(item => item.candidate.signature))
    .toEqual(expect.arrayContaining(['Outil.mesurer(texte)', 'Outil.mesurer(valeur)']));
  expect(exact[2]!.candidate.id < exact[3]!.candidate.id).toBe(true);
  expect(exact[0]!.candidate.observations.map(item => item.channel).sort()).toEqual(['exact', 'lexical', 'semantic']);
  expect(channel((await search({ text: 'Autre.mesurer' })).candidates, 'exact')).toHaveLength(0);
  expect(channel((await search({ text: '`Outil.mesurer`' })).candidates, 'exact')).toHaveLength(2);
  const expanded = await search({ text: '速度', expanded: ['mesurerVite'] });
  const [hit] = channel(expanded.candidates, 'exact');
  expect(hit!.candidate).toMatchObject({ title: 'mesurerVite', nameMatch: null, expandedNameMatch: 'literal' });
  expect(hit!.candidate.lexical.terms).toContainEqual(expect.objectContaining({ term: 'mesurerVite', original: false, expanded: true }));
});

it('treats FTS operators literally, scores checked frequencies and preserves approved statistics after exclusion', async () => {
  const { search } = await fixture(new Map([
    ['a.md', 'renard renard renard'], ['b.md', 'renard doux noir'], ['c.md', 'éléphant'],
    ['d.md', 'renardeau'], ['e.md', 'NOT'], ['f.md', 'éléphant'],
  ]));
  const find = async (text: string, excluded?: string[]) =>
    channel((await search({ text, ...excluded && { excluded } })).candidates, 'lexical');
  const hits = await find('renard');
  expect(hits.map(item => item.candidate.path)).toEqual(['a.md', 'b.md']);
  expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  expect(hits[0]!.candidate.lexical).toMatchObject({ documents: 6,
    terms: [{ term: 'renard', original: true, expanded: false, frequency: 3, documents: 2 }] });
  const remaining = await find('renard', [hits[0]!.candidate.id]);
  expect(remaining).toMatchObject([{ rank: 1, score: hits[1]!.score,
    candidate: { path: 'b.md', lexical: hits[1]!.candidate.lexical } }]);
  const quoted = await find('") renard* NOT (éléphant:"');
  expect(quoted.map(item => item.candidate.path).sort()).toEqual(['a.md', 'b.md', 'c.md', 'e.md', 'f.md']);
  expect(await find('éléphant', [quoted.find(item => item.candidate.path === 'c.md')!.candidate.sourceId])).toEqual([]);
});

it('excludes IDs, sources and identical spans before every cap, with stable ID ties', async () => {
  const code = Array.from({ length: 70 }, (_, i) => `function charger(arg${i}) {}`).join('\n');
  const { search, state } = await fixture(new Map([['a.js', code], ['b.js', code]]));
  const [a, b] = validateSnapshot(state.tree).files;
  const excluded = a!.records.slice(0, 38).map((record, i) => i % 2 ? record.sourceId : record.id);
  const eligible = [a!, b!].flatMap(file => file.records.slice(38).map(record => record.id)).sort();
  const result = await search({ text: 'charger', excluded });
  for (const name of ['exact', 'semantic', 'lexical'] as const) {
    const items = channel(result.candidates, name);
    expect(items.map(item => item.candidate.id).sort()).toEqual(eligible);
    expect(items.at(-1)!.rank).toBe(64);
  }
  expect(channel(result.candidates, 'exact').map(item => item.candidate.id)).toEqual(eligible);
  expect(await search({ text: 'charger', excluded: [...excluded, ...eligible] }))
    .toMatchObject({ candidates: [], reason: 'NO_MATCH' });
});

it('excludes copies before channel caps and revokes their graph path on narrowing', async () => {
  const guide = '# Hinge\nlatch [ref](hub.md#rotor)';
  const encoder = syntheticEncoder(2);
  encoder.encode = async inputs => inputs.map(() => inputs.length === 1 ? Float32Array.of(1, 0) : Float32Array.of(0, 1));
  encoder.query = async () => Float32Array.of(1, 0);
  const pair = await pairedRepositories(new Map([
    ['README.md', '# Beacon\n[left](guide.md#hinge) [right](copy.md#hinge)'],
    ['guide.md', guide], ['copy.md', `# Intro\n${guide} \t\n`], ['hub.md', '# Rotor\n軸'],
    ['spare.md', 'latch with a longer independent explanation and no link'],
  ]), syntheticEmbedding(encoder));
  for (const { module, owner, id, index, costs } of [pair.classic, pair.github]) {
    await index();
    const search = (text: string, excluded: string[] = [], perChannel = 64) =>
      module.candidates(owner, id, { text, excluded }, signal, { ...lexicalOnly, graph: true, perChannel });
    const full = await module.candidates(owner, id, { text: 'latch' }, signal);
    const hits = channel(full.candidates, 'semantic').filter(hit => hit.candidate.title === 'Hinge');
    expect(hits.map(hit => hit.score)).toEqual([1, 0]);
    const copies = hits.map(hit => hit.candidate);
    const before = costs();
    const targets = async (excluded: string[]) => (await search('Beacon', excluded)).candidates.filter(item => item.title === 'Hinge');
    const links = await targets([]);
    const other = copies.find(item => item.id !== links[0]!.id)!;
    const after = await targets([other.id]);
    expect([links.length, after.length]).toEqual([1, 0]);
    expect(new Set(copies.map(hit => hit.duplicateKey)).size).toBe(1);
    const limited = await search('latch', [], 1);
    const seed = channel(limited.candidates, 'lexical')[0]!.candidate;
    const hub = limited.candidates.find(item => item.title === 'Rotor')!;
    expect(hub.observations).toEqual([{ channel: 'graph', originId: seed.id, rank: 1, score: 1 }]);
    const omitted = copies.find(item => item.id !== seed.id)!;
    const resolve = (evidence: string, excluded: string[] = []) =>
      module.resolve(owner, id, { snapshot: limited.snapshot!, id: evidence, excluded }, signal);
    await expect(resolve(omitted.id)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(resolve(seed.id, [omitted.id])).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(resolve(hub.id, [omitted.sourceId])).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    const remaining = await search('latch', [omitted.sourceId], 1);
    const spare = channel(full.candidates, 'lexical').find(hit => hit.candidate.path === 'spare.md')!;
    expect(spare.candidate.lexical).toMatchObject({ documents: 6, terms: [{ documents: 3 }] });
    expect(remaining.candidates).toMatchObject([{ id: spare.candidate.id, lexical: spare.candidate.lexical,
      observations: [{ channel: 'lexical', rank: 1, score: spare.score }] }]);
    expect(costs().reads).toEqual(before.reads);
    await expect(resolve(hub.id)).resolves.toMatchObject({ text: '# Rotor\n軸' });
    expect(costs()).toMatchObject({ reads: [...before.reads, 1], blobGets: before.blobGets, individual: before.individual,
      pushes: before.pushes, mutations: before.mutations, updates: before.updates });
  }
});

it('never traverses a hidden, unresolved or two-hop intermediary', async () => {
  const guide = '# Hinge\nlatch [hub](hub.md#rotor) [doc](doc.md#keeper) [self](#hinge) ' +
    '[ambiguous](part.js#pair) [missing](part.js#gone) [file](part.js)\n';
  const encoder = syntheticEncoder(2);
  encoder.encode = async inputs => inputs.map(text => text.includes('Distractor') ? Float32Array.of(1, 0) : Float32Array.of(0, 1));
  encoder.query = async () => Float32Array.of(1, 0);
  const { search, reads } = await fixture(new Map([
    ['guide.md', guide], ['copy.md', `# Intro\n${guide}# Retained\nlatch`],
    ['hub.md', '# Rotor\n[return](guide.md#hinge) [next](part.js#axle)'],
    ['doc.md', '# Keeper\nlatch'],
    ['part.js', 'function pair(x) {} function pair(y) {} function axle() {}'],
    ['noise.md', Array.from({ length: 70 }, (_, i) => `# Distractor ${i}\n`).join('')],
  ]), encoder);
  const before = reads.mock.calls.length;
  const find = async (excluded: string[]) => (await search({ text: 'latch', excluded })).candidates;
  const initial = await find([]);
  const original = initial.find(item => item.path === 'guide.md')!;
  const copy = initial.find(item => item.title === 'Hinge' && item.path === 'copy.md')!;
  expect(copy.start).not.toBe(original.start);
  expect(copy.duplicateKey).toBe(original.duplicateKey);
  const hits = channel(initial, 'graph');
  expect(hits.map(hit => hit.candidate.title).sort()).toEqual(['Keeper', 'Rotor']);
  expect(new Set(hits.map(hit => hit.originId)).size).toBe(1);
  expect([original.id, copy.id]).toContain(hits[0]!.originId);
  expect(initial.some(item => item.path === 'part.js')).toBe(false);
  const hub = hits.find(item => item.candidate.title === 'Rotor')!.candidate;
  expect(hub.observations.map(item => item.channel)).toEqual(['graph']);
  expect(channel(await find([hub.id]), 'graph').map(hit => hit.candidate.title)).toEqual(['Keeper']);
  for (const excluded of [original.id, copy.sourceId]) {
    const filtered = await find([excluded]);
    const viaBlocked = channel(filtered, 'graph');
    expect(viaBlocked).toHaveLength(0);
    expect(filtered.some(item => ['Hinge', 'Rotor'].includes(item.title))).toBe(false);
    const independentOrigin = filtered.find(item => item.title === 'Keeper')!.observations[0]!;
    expect(independentOrigin.channel).toBe('lexical');
    expect(filtered.some(item => item.title === 'Retained')).toBe(true);
  }
  expect(reads.mock.calls.length).toBe(before);
});

it.each([
  ['a repeated empty heading', '#\nfirst\n#\nlatch [ref](hub.md#rotor)'],
  ['a heading matching one path', '# guide.md\nlatch [ref](hub.md#rotor)'],
])('blocks both copies of %s even when a title matches the file path', async (_, guide) => {
  const { search, reads } = await fixture(new Map([
    ['guide.md', guide], ['copy.md', guide], ['hub.md', '# Rotor'],
  ]));
  const before = reads.mock.calls.length;
  const find = async (excluded: string[]) => (await search({ text: 'latch', excluded })).candidates;
  const initial = await find([]);
  const copies = channel(initial, 'lexical').map(hit => hit.candidate);
  expect(copies.map(item => item.path).sort()).toEqual(['copy.md', 'guide.md']);
  expect(copies[0]!.duplicateKey).toBe(copies[1]!.duplicateKey);
  expect(channel(initial, 'graph').some(hit => hit.candidate.title === 'Rotor')).toBe(true);
  for (const excluded of [copies[0]!.id, copies[1]!.sourceId]) {
    const filtered = await find([excluded]);
    expect(channel(filtered, 'graph')).toHaveLength(0);
    expect(filtered.some(item => copies.some(copy => copy.id === item.id))).toBe(false);
  }
  expect(reads.mock.calls.length).toBe(before);
});

it('blocks shifted copies as results, seeds and link targets even when the batch changes their vectors', async () => {
  const guide = '# Hinge\nlatch [ref](hub.md#rotor)\n';
  const encoder = syntheticEncoder(2);
  encoder.encode = async inputs => inputs.map(() => inputs.length === 1 ? Float32Array.of(1, 0) : Float32Array.of(0, 1));
  encoder.query = async () => Float32Array.of(1, 0);
  const { search, reads } = await fixture(new Map([
    ['guide.md', guide], ['copy.md', `# Intro\n${guide}`], ['hub.md', '# Rotor'],
    ['links.md', '# Links\n[one](guide.md#hinge) [two](copy.md#hinge)'],
  ]), encoder);
  const before = reads.mock.calls.length;
  const find = async (excluded: string[]) => (await search({ text: 'latch', excluded })).candidates;
  const initial = await find([]);
  const copies = channel(initial, 'semantic').filter(hit => hit.candidate.title === 'Hinge');
  expect(copies.map(hit => hit.score)).toEqual([1, 0]);
  const [original, copy] = copies.map(hit => hit.candidate);
  expect(copy!.start).not.toBe(original!.start);
  expect(copy!.duplicateKey).toBe(original!.duplicateKey);
  expect(channel(initial, 'graph').map(hit => hit.candidate.title).sort()).toEqual(['Hinge', 'Rotor']);
  for (const excluded of [original!.id, copy!.sourceId]) {
    const filtered = await find([excluded]);
    expect(channel(filtered, 'graph')).toHaveLength(0);
    expect(filtered.map(item => item.title).sort()).toEqual(['Intro', 'Links', 'Rotor']);
  }
  expect(reads.mock.calls.length).toBe(before);
});

it('distinguishes reordered passages with identical projections without excluding distinct spans or declarations', async () => {
  const encoder = syntheticEncoder(2);
  encoder.encode = async inputs => inputs.map(() => Float32Array.of(1, 0));
  const long = `# Long\n${'alpha '.repeat(800)}`;
  const { search, state } = await fixture(new Map([
    ['a.md', '# Mix\namber ash amber ash'], ['b.md', '# Mix\namber amber ash ash'],
    ['c.md', '# Mix\nash amber ash amber'], ['d.md', long], ['e.md', `# Other\n${long}`],
    ['f.md', '# Mix\namber ash amber ash!'], ['g.md', '# Mix\namber ash ash ash!!'],
    ['a.js', 'function pick(x) {} function pick(y) {}'], ['b.js', 'function pick(x) { return x; }'],
  ]), encoder);
  const { files } = validateSnapshot(state.tree);
  const first = (path: string) => files.find(file => file.file.path === path)!.records[0]!;
  const excluded = [first('a.md').id, first('a.js').id, first('d.md').id];
  const find = async (ids: string[]) => (await search({ text: 'pick', excluded: ids })).candidates;
  const mixes = (await find([])).filter(item => item.title === 'Mix');
  expect(mixes.map(item => item.path).sort()).toEqual(['a.md', 'b.md', 'c.md', 'f.md', 'g.md']);
  expect(new Set(mixes.map(item => item.duplicateKey)).size).toBe(5);
  const result = await find(excluded);
  expect(result.filter(item => item.title === 'Mix').map(item => item.path).sort()).toEqual(['b.md', 'c.md', 'f.md', 'g.md']);
  expect(result.filter(item => item.title === 'pick').map(item => item.signature!).sort()).toEqual(['pick(x)', 'pick(y)']);
  const continuations = result.filter(item => item.title === 'Long');
  expect(continuations).toHaveLength(2);
  expect(continuations.every(item => item.start >= 4000)).toBe(true);
  expect((await find([first('d.md').sourceId])).some(item => item.title === 'Long')).toBe(false);
});

it('does not charge the graph seed limit for a seed whose only target is excluded', async () => {
  const { service, owner, connectionId: id } = await fixture(new Map([
    ['a.md', '# Latch\n[one](closed.md#closed)'], ['closed.md', '# Closed'],
    ['b.md', '# Latch\nlonger independent guide [two](open.md#open)'], ['open.md', '# Open'],
  ]));
  const search = (excluded: string[]) => service.candidates(owner, id, { text: 'latch', excluded }, signal,
    { ...lexicalOnly, graph: true, graphSeeds: 1 });
  const [first] = channel((await search([])).candidates, 'graph');
  expect(first!.candidate.title).toBe('Closed');
  const narrowed = await search([first!.candidate.id]);
  expect(channel(narrowed.candidates, 'graph')).toMatchObject([{ rank: 1, candidate: { title: 'Open' } }]);
});

it('caps eight distinct eligible seeds and eight eligible targets each, preserving every independent origin', async () => {
  const links = Array.from({ length: 12 }, (_, i) => `[ref](ref.js#zone${i})`).join(' ');
  const { search, state } = await fixture(new Map([
    ['guide.md', Array.from({ length: 10 }, (_, i) => `# Relay ${i}\n${links} ${links}\n`).join('')],
    ['ref.js', Array.from({ length: 12 }, (_, i) => `function zone${i}() {}`).join('\n')],
  ]));
  const all = (await search({ text: 'relay' })).candidates;
  const seeds = channel(all, 'lexical').map(item => item.candidate);
  const targets = all.filter(item => item.path === 'ref.js').map(item => item.id).sort();
  const excluded = [seeds[0]!.id, seeds[1]!.sourceId, targets[0]!, targets[1]!];
  const query = { text: 'relay', excluded };
  const results = (await search(query)).candidates;
  const graph = channel(results, 'graph');
  expect(graph).toHaveLength(64);
  expect(graph.map(item => item.rank)).toEqual(Array.from({ length: 64 }, (_, i) => i + 1));
  expect(results.flatMap(item => item.observations).length).toBeLessThanOrEqual(256);
  expect(results.map(item => item.id)).toEqual(results.map(item => item.id).sort());
  for (const seed of seeds.slice(2)) {
    const group = graph.filter(item => item.originId === seed.id);
    expect(group.map(item => item.candidate.id)).toEqual(targets.slice(2, 10));
  }
  expect(new Set(channel(all, 'graph').map(item => item.originId)).size).toBe(8);
  expect((await search(query)).candidates).toEqual(results);
  const { files } = validateSnapshot(state.tree);
  const linked = prepareCorpus(files, 384);
  const bare = prepareCorpus(files.map(file => ({ ...file, edges: [] })), 384);
  onTestFinished(linked.close);
  onTestFinished(bare.close);
  expect(linked.bytes).toBeGreaterThan(bare.bytes);
});

it('checks canonical seed eligibility, graph-only provenance and cancellation before expanding', async () => {
  const { search, state } = await fixture(new Map([
    ['a.md', '# A\n[see](b.md#b)'], ['b.md', '# B\n[see](a.md#a)'],
  ]));
  const { candidates } = await search({ text: 'see' });
  const corpus = prepareCorpus(validateSnapshot(state.tree).files, 384);
  onTestFinished(corpus.close);
  const seed = candidates.find(item => item.path === 'a.md')!;
  const blocked = await exclusions(corpus, [seed.id], signal);
  const forged = { ...seed, duplicateKey: 'unknown' };
  expect(neighbors(corpus, [forged], blocked, signal, defaultRetrievalPolicy)).toHaveLength(0);
  expect(neighbors(corpus, [{ ...seed, id: '0'.repeat(64) }], blocked, signal, defaultRetrievalPolicy)).toHaveLength(0);
  const next = neighbors(corpus, [seed], new Set(), signal, defaultRetrievalPolicy);
  expect(next).toMatchObject([{ path: 'b.md', observations: [{ channel: 'graph', originId: seed.id }] }]);
  expect(neighbors(corpus, next, new Set(), signal, defaultRetrievalPolicy)).toHaveLength(0);
  expect(() => neighbors(corpus, [seed], blocked, AbortSignal.abort(), defaultRetrievalPolicy)).toThrow();
});

it('bounds exclusions before reading or copying oversized input and accepts 256 canonical IDs', async () => {
  const { search, state, deps } = await fixture(new Map([['guide.md', 'guide']]));
  const { files } = validateSnapshot(state.tree);
  const corpus = prepareCorpus(files, 384);
  onTestFinished(corpus.close);
  const access = vi.spyOn(deps, 'access');
  const many = Array<string>(257);
  Object.defineProperty(many, '0', { get() { throw new Error('read past count limit'); } });
  const long = ['a'.repeat(65)];
  Object.defineProperty(long, 'slice', { value() { throw new Error('copied invalid ID'); } });
  for (const excluded of [many, long, ['g'.repeat(64)], [''], Array<string>(1)]) {
    await expect(search({ text: 'guide', excluded })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(exclusions(corpus, excluded, signal)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  }
  expect(access).not.toHaveBeenCalled();
  const ids = Array.from({ length: 255 }, (_, i) => i.toString(16).padStart(64, '0'));
  ids.push(files[0]!.records[0]!.sourceId);
  const result = search({ text: 'guide', excluded: ids });
  ids.pop();
  expect(await result).toMatchObject({ candidates: [], reason: 'NO_MATCH' });
});

it('interrupts scoring from a timer while concurrent scans keep independent ordered SQLite results', async () => {
  const code = 'function charger() {}\n'.repeat(2100);
  const { state } = await fixture(new Map([['a.js', code], ['b.js', `\n${code}`]]), syntheticEncoder(2));
  const { files } = validateSnapshot(state.tree);
  const ids = files.flatMap(file => file.records.map(record => record.id)).sort();
  const corpus = prepareCorpus(files, 2);
  onTestFinished(corpus.close);
  const controller = new AbortController();
  const query = { text: 'charger' };
  const vector = Float32Array.of(0, 1);
  let scored = 0;
  const interrupted = async () => {
    await retrieve(corpus, query, controller.signal, { model: { vector, similarity: () => {
      if (++scored === 1) setImmediate(() => controller.abort());
      return 1;
    } } });
  };
  const [, first, second] = await Promise.all([
    expect(interrupted()).rejects.toMatchObject({ name: 'AbortError' }),
    retrieve(corpus, query, signal, { model: { vector, similarity: () => -1 } }),
    retrieve(corpus, { ...query, excluded: [ids[0]!] }, signal, { model: { vector, similarity: () => -1 } }),
  ]);
  expect(scored).toBeLessThan(ids.length);
  for (const name of ['exact', 'lexical', 'semantic'] as const) {
    expect(channel(first, name).map(hit => hit.candidate.id)).toEqual(ids.slice(0, 64));
    expect(channel(second, name).map(hit => hit.candidate.id)).toEqual(ids.slice(1, 65));
  }
});

it('preserves unrounded CPU cosine scores and ID ties without replacing custom similarities', async () => {
  const cpu = await cpuFixture();
  onTestFinished(cpu.close);
  const model = await cpu.open(signal);
  onTestFinished(model.release);
  const cos_sim = model.similarity;
  const encoder = syntheticEncoder(3);
  const passage = Float32Array.of(0.26726124, -0.53452248, 0.80178373);
  const other = Float32Array.of(-0.6, 0.8, 0);
  const vector = Float32Array.of(0.8, 0, 0.6);
  encoder.encode = async inputs => inputs.map(text => text.includes('gamma') ? other : passage);
  const { state } = await fixture(new Map([['a.md', 'alpha'], ['b.md', 'beta'], ['c.md', 'gamma']]), encoder);
  const { files } = validateSnapshot(state.tree);
  const corpus = prepareCorpus(files, 3);
  onTestFinished(corpus.close);
  const dense = async (similarity: EmbeddingLease['similarity']) =>
    channel(await retrieve(corpus, { text: 'delta' }, signal, { model: { vector, similarity } }), 'semantic');
  const similarity = bulkCosine(cos_sim);
  expect(similarity(vector, passage)).toBe(cos_sim(vector, passage));
  const scores = await dense(similarity);
  expect(scores.map(item => item.score)).toEqual([cos_sim(vector, passage), cos_sim(vector, passage), cos_sim(vector, other)]);
  expect(scores[0]!.candidate.id < scores[1]!.candidate.id).toBe(true);
  expect((await dense((_a, b) => -b[0]!))[0]!.candidate.path).toBe('c.md');
});

it('validates input before encoding and distinguishes empty queries, model limits and cancelled searches', async () => {
  const { search, encoder } = await fixture(new Map([['guide.md', 'guide']]));
  const infer = vi.spyOn(encoder, 'query');
  for (const query of [{ text: 'x'.repeat(8193) }, { text: 'x', limit: 0 }, { text: 'x', limit: 0.5 },
    { text: 'x', expanded: ['x'.repeat(129)] }, { text: 'x', expanded: Array<string>(33).fill('x') }]) {
    await expect(search(query)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  }
  expect(await search({ text: ' ', expanded: ['guide'] })).toMatchObject({ candidates: [], reason: 'NO_MATCH' });
  expect(await search({ text: 'x' }, AbortSignal.abort())).toEqual({ candidates: [], snapshot: null, reason: 'CANCELLED' });
  expect(await search({ text: 'x'.repeat(8192) })).toMatchObject({ candidates: [], reason: 'LIMIT_EXCEEDED' });
  expect(infer).not.toHaveBeenCalled();
  encoder.budget.countTokens = () => 512;
  const result = await search({ text: 'x'.repeat(8192), expanded: Array<string>(32).fill('g'.repeat(128)) });
  expect(result.reason).toBeNull();
  expect(infer).toHaveBeenCalledOnce();
});

it('rechecks access after query inference and rejects incompatible, failed or malformed model results', async () => {
  const { search, state, deps, encoder } = await fixture(new Map([['guide.md', 'guide']]));
  const query = () => search({ text: 'guide' });
  const rejected = { candidates: [], snapshot: null };
  vi.spyOn(deps.embedding, 'open').mockResolvedValueOnce(syntheticEncoder(128));
  expect(await query()).toEqual({ ...rejected, reason: 'MODEL_UNAVAILABLE' });
  const infer = vi.spyOn(encoder, 'query');
  for (const vector of [Float32Array.of(1), new Float32Array(384), new Float32Array(384).fill(NaN)]) {
    infer.mockResolvedValueOnce(vector);
    expect(await query()).toEqual({ ...rejected, reason: 'MODEL_UNAVAILABLE' });
  }
  vi.spyOn(encoder, 'similarity').mockReturnValueOnce(NaN);
  expect(await query()).toEqual({ ...rejected, reason: 'MODEL_UNAVAILABLE' });
  infer.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'));
  expect(await query()).toEqual({ ...rejected, reason: 'TIMEOUT' });
  infer.mockImplementationOnce(async () => {
    state.allowed = false;
    return Float32Array.of(1, ...new Float32Array(383));
  });
  expect(await query()).toEqual({ ...rejected, reason: 'ACCESS_DENIED' });
});

it('returns the verified empty snapshot without loading a model', async () => {
  const { search, deps, state } = await fixture(new Map([['vide.md', ' ']]));
  const open = vi.spyOn(deps.embedding, 'open');
  expect(await search({ text: 'ici' })).toEqual({ candidates: [], reason: 'EMPTY', snapshot: expect.any(String) });
  expect(open).not.toHaveBeenCalled();
  state.source = 'c'.repeat(40);
  expect(await search({ text: ' ' })).toEqual({ candidates: [], reason: 'STALE', snapshot: null });
});

it('keeps caller deadlines distinct from shutdown during inference, then permits an independent query', async () => {
  const { search, service, encoder } = await fixture(new Map([['guide.md', 'guide']]));
  const controller = new AbortController();
  const infer = vi.spyOn(encoder, 'query');
  infer.mockImplementationOnce(async (_text, cancel) => {
    controller.abort(new DOMException('deadline', 'TimeoutError'));
    if (cancel.aborted) throw new DOMException('interrupted', 'AbortError');
    throw new Error('Expected the model to receive the caller signal');
  });
  expect(await search({ text: 'guide' }, controller.signal)).toEqual({ reason: 'TIMEOUT', snapshot: null, candidates: [] });
  infer.mockImplementationOnce(async (_text, cancel) => {
    service.stop();
    cancel.throwIfAborted();
    throw new Error('Expected the model to receive the shutdown signal');
  });
  expect(await search({ text: 'guide' })).toEqual({ reason: 'CANCELLED', snapshot: null, candidates: [] });
  expect((await search({ text: 'guide' })).reason).toBeNull();
});

it('does not expose stale or unverifiable evidence on a failed final observation, even for no matches', async () => {
  const { search, deps } = await fixture(new Map([['guide.md', 'guide']]));
  const { candidates } = await search({ text: 'guide' });
  const access = deps.access;
  const observe = vi.spyOn(deps, 'access');
  observe.mockImplementationOnce(access).mockRejectedValueOnce(new ApiFailure('ACCESS_UNVERIFIED'));
  expect(await search({ text: 'guide', excluded: [candidates[0]!.id] }))
    .toEqual({ reason: 'UNVERIFIED', snapshot: null, candidates: [] });
  observe.mockRejectedValueOnce(new Error('Repository binding changed'));
  expect(await search({ text: 'guide' })).toEqual({ reason: 'FAILED', snapshot: null, candidates: [] });
});

it('charges the FTS pages even when only frequency values grow and releases the index with its corpus', async () => {
  const { state, encoder } = await fixture(new Map([
    ['guide.md', '# Guide\n'.repeat(128)], ['import.js', 'import "./logic.js";'], ['logic.js', 'export function lire() {}'],
  ]));
  const { files } = validateSnapshot(state.tree);
  const expanded = files.map(file => ({ ...file, records: file.records.map(record => record.kind === 'section'
    ? { ...record, frequencies: [512], length: 512 } : record) }));
  const large = prepareCorpus(expanded, 384);
  const small = prepareCorpus(files, 384);
  try {
    expect(large.bytes).toBeGreaterThan(small.bytes);
    const query = { text: 'guide' };
    const vector = await encoder.query(query.text, signal);
    const hits = await retrieve(small, query, signal, { model: { vector, similarity: encoder.similarity } });
    expect(channel(hits, 'lexical')).toHaveLength(64);
  } finally {
    small.close();
    large.close();
  }
  expect(() => small.documents('guide')).toThrow();
});

it('rejects inflated postings before expanding frequency metadata into an oversized document', async () => {
  const { state } = await fixture(new Map([['guide.md', 'guide']]));
  const { files } = validateSnapshot(state.tree);
  const record = files[0]!.records[0]!;
  record.terms = ['潮'.repeat(64)];
  record.frequencies = [65536];
  record.length = 65536;
  expect(() => prepareCorpus(files, 384)).toThrow('LIMIT_EXCEEDED');
});
