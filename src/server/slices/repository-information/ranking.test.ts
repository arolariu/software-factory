import { describe, expect, it } from 'vitest';
import { selectCandidates } from './ranking.js';
import type { EvidenceCandidate, EvidenceQuery } from './types.js';

function candidate(id: string, overrides: Partial<EvidenceCandidate> = {}): EvidenceCandidate {
  return {
    id, sourceId: id, duplicateKey: id, path: id, start: 0, end: 8, title: id, kind: 'declaration',
    nameMatch: null, expandedNameMatch: null, lexical: { documents: 20, length: 1, terms: [] },
    observations: [{ channel: 'semantic', rank: 1, score: 1 }],
    ...overrides,
  };
}

describe('selectCandidates', () => {
  it('prefers whole literal names and preserves overloads under ties', () => {
    const query: EvidenceQuery = { text: 'Orbit.riseFall', expanded: ['cycle'], limit: 1 };
    const literal = candidate('m', {
      path: 'orbit', sourceId: 'method', title: 'Orbit.riseFall', nameMatch: 'literal',
      observations: [{ channel: 'exact', rank: 2, score: 3 }],
    });
    const overload = { ...literal, id: 'n', duplicateKey: 'n', start: 24, end: 32 };
    const original = [
      candidate('a', { title: 'Orbit.fallRise' }),
      candidate('b', { title: 'rise' }),
      candidate('c', { title: 'Extra.Orbit.riseFall', nameMatch: 'suffix' }),
      candidate('d', { title: 'orbit.risefall', nameMatch: 'folded' }),
      candidate('e', { title: 'View.cycle', expandedNameMatch: 'suffix' }),
      candidate('f', { title: 'CYCLE', expandedNameMatch: 'folded' }),
      candidate('g', { title: 'cycle', expandedNameMatch: 'literal' }),
      overload, literal,
    ];
    const order = (input: readonly EvidenceCandidate[]) => selectCandidates(query, input).map(hit => hit.id);
    const first = selectCandidates(query, original)[0]!;
    expect(first.id).toBe(literal.id);
    expect(order(original)).toEqual(['m', 'n', 'd', 'c', 'g', 'f', 'e', 'a', 'b']);
    expect(order(original.toReversed())).toEqual(order(original));
  });

  it('does not double count channels or copies', () => {
    const query = { text: 'speed' };
    const best = candidate('b', {
      path: 'shared', start: 8, end: 16,
      observations: [{ channel: 'semantic', rank: 2, score: 0.4 }, { channel: 'lexical', rank: 2, score: 0.01 }],
    });
    const repeated = candidate('a', {
      observations: [
        { channel: 'semantic', rank: 1, score: 1 },
        { channel: 'semantic', rank: 3, score: 0.1 },
        { channel: 'semantic', rank: 1, score: 1 },
      ],
    });
    const input = [
      candidate('c', { duplicateKey: best.duplicateKey }),
      candidate('d', { path: best.path, start: 7, end: 9 }),
      candidate('e', { path: best.path, start: 15, end: 17 }),
      candidate('f', { path: best.path, sourceId: best.sourceId }),
      candidate('g', { start: best.start, end: best.end }),
      repeated, best, repeated,
    ];
    const selected = selectCandidates(query, input);
    const selectedKeys = new Set(selected.map(hit => hit.duplicateKey));
    expect(selectedKeys.size).toBe(selected.length);
    expect(selected.map(hit => hit.id)).toEqual(['b', 'a', 'f', 'g']);
    const replay = input.toReversed().map(hit => ({ ...hit, observations: hit.observations.toReversed() }));
    expect(selectCandidates(query, replay)).toEqual(selected);
  });

  it('fuses the best direct ranks per ID, not raw scores, across replayed channel fragments', () => {
    const query = { text: 'speed' };
    const lexical = candidate('c', { observations: [{ channel: 'lexical', rank: 4, score: 0.01 }] });
    const semantic = candidate('c', { observations: [{ channel: 'semantic', rank: 1, score: 0.3 }] });
    const other = candidate('a', {
      observations: [{ channel: 'lexical', rank: 2, score: 9 }, { channel: 'semantic', rank: 3, score: 0.2 }],
    });
    const input = [
      candidate('b', { observations: [{ channel: 'lexical', rank: 1, score: 100 }] }),
      lexical, semantic, other,
      candidate('c', { observations: [{ channel: 'lexical', rank: 6, score: 0.001 }] }),
      candidate('d', { observations: [{ channel: 'lexical', rank: 20, score: 0.0001 }, { channel: 'semantic', rank: 30, score: 0.1 }] }),
    ];
    const before = structuredClone(input);
    const selected = selectCandidates(query, input);
    expect(selected.map(hit => hit.id)).toEqual(['c', 'a', 'd', 'b']);
    expect(selected[0]!.observations).toEqual(expect.arrayContaining([...lexical.observations, ...semantic.observations]));
    expect(selectCandidates(query, [input[4]!, semantic, input[0]!, other, input[5]!, lexical])).toEqual(selected);
    expect(input).toEqual(before);
  });

  it('uses a linked record’s best graph rank only after direct ranks, retaining distinct origins', () => {
    const query = { text: 'speed' };
    const graph = (rank: number) => ({ channel: 'graph' as const, rank, originId: `seed${rank}`, score: 1 });
    const linked = candidate('b', {
      observations: [graph(3), graph(1), graph(1), { channel: 'semantic', rank: 3, score: 0.1 }],
    });
    const input = [
      linked,
      candidate('a', { observations: [{ channel: 'lexical', rank: 3, score: 0.5 }, graph(2)] }),
      candidate('c', { observations: [graph(4)] }),
      candidate('d'),
    ];
    const selected = selectCandidates(query, input);
    expect(selected.map(hit => hit.id)).toEqual(['d', 'b', 'a', 'c']);
    expect(selected[1]!.observations.filter(o => o.channel === 'graph')).toEqual([graph(1), graph(3)]);
    const shuffled = input.toReversed().map(hit => ({ ...hit, observations: hit.observations.toReversed() }));
    expect(selectCandidates(query, shuffled)).toEqual(selected);
    expect(selectCandidates(query, [])).toEqual([]);
  });
});
