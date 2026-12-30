import { describe, expect, it } from 'vitest';
import { rank, selectCandidates } from './ranking.js';
import type { EvidenceCandidate, EvidenceQuery } from './types.js';

function candidate(id: string, overrides: Partial<EvidenceCandidate> = {}): EvidenceCandidate {
  return {
    id, sourceId: id, duplicateKey: id, path: id, start: 0, end: 8, title: id, kind: 'declaration',
    nameMatch: null, expandedNameMatch: null, lexical: { documents: 20, length: 1, terms: [] },
    observations: [{ channel: 'semantic', rank: 1, score: 1 }],
    ...overrides,
  };
}

describe('rank', () => {
  it('does not treat a requested relationship as proof', () => {
    const importer = candidate('a', {
      title: 'Port.importBox', signature: 'Port.importBox(crate: Crate)', nameMatch: 'literal',
    });
    for (const text of [
      'Port.importBox calls scan', 'scan calls Port.importBox', 'Add Acme to Port.importBox',
      'Est-ce que Port.importBox accepte ce colis ?', '使用 Port.importBox 可以发货吗？',
      `${'📦配送 depuis le quai '.repeat(200)}Port.importBox`,
    ]) {
      const result = rank({ text }, [importer]);
      expect(result.support).toBe('related');
      expect(result.warning).toBe('PARTIAL_EVIDENCE');
      expect(result.gaps).toEqual([]);
    }
    const expanded = { ...importer, nameMatch: null, expandedNameMatch: 'literal' as const };
    const related = rank({ text: 'Unpack', expanded: ['Port.importBox'] }, [expanded]);
    expect(related.support).toBe('related');
    expect(related.warning).toBe('PARTIAL_EVIDENCE');
    expect(rank({ text: 'port.importbox' }, [{ ...importer, nameMatch: 'folded' }]).support).not.toBe('direct');
    expect(rank({ text: '`importBox`' }, [{ ...importer, nameMatch: 'suffix' }]).support).not.toBe('direct');
  });

  it('keeps per-hit support and reports only provable original name gaps', () => {
    const target = candidate('s', { title: 'go', signature: 'go(value: Label)', nameMatch: 'literal' });
    const other = candidate('t', { title: 'goHome', signature: 'goHome()' });
    const direct = rank({ text: 'go' }, [other, target]);
    expect(direct.hits.map(hit => [hit.id, hit.support])).toEqual([['s', 'direct'], ['t', 'related']]);
    expect(direct).toMatchObject({ support: 'direct', warning: null, gaps: [], rejected: 0, queryPolicyVersion: 2 });
    const text = '📄 `go` + `Label` → `Home`';
    const start = text.indexOf('Home');
    expect(rank({ text }, [target, other]).gaps).toEqual([{ start, end: start + 4 }]);
    expect(rank({ text }, [target, candidate('u', { kind: 'section' })]).gaps).toEqual([]);
    expect(rank({ text }, [candidate('u')]).gaps).toEqual([]);
  });

  it('does not claim absence for a visible qualified member or ambiguous quoting', () => {
    const member = candidate('s', { title: 'App.Draw.paint', signature: 'App.Draw.paint()', nameMatch: 'suffix' });
    const text = 'Use `Draw.paint` and `paint` with ``uncertain`` or a "two word" title';
    expect(rank({ text }, [member]).gaps).toEqual([]);
    const other = '`Print.paint`';
    expect(rank({ text: other }, [{ ...member, nameMatch: null }]).gaps).toEqual([{ start: 1, end: 12 }]);
  });

  it('does not infer a named hit or a missing name from apostrophes or ambiguous delimiters', () => {
    const exact = candidate('n', { nameMatch: 'literal', signature: 'n()', observations: [{ channel: 'exact', rank: 1, score: 3 }] });
    const context = candidate('other', { signature: 'other()' });
    for (const text of [
      "rock'n'roll", "é'n'語", "ل'n'ن", "𐐷'n'", "'n'я", "e\u0301'n'", "'n'2", "x'n' y 'n'z",
      'word"n"word', '""n""', "''n''", '"\'n\'"', 'use \\"n"', "use \\'n'", 'use \\`n`',
    ]) {
      expect.soft(rank({ text }, [exact]).hits.length).toBe(0);
      expect.soft(rank({ text }, [context]).gaps.length).toBe(0);
    }
    const text = "📄 l'art 'n' 用`n`与 \"n\"。";
    expect(rank({ text }, [context]).gaps).toEqual([{ start: 10, end: 11 }, { start: 15, end: 16 }, { start: 20, end: 21 }]);
  });

  it('abstains before dropping duplicates, overlaps or hits beyond the limit', () => {
    const weak = candidate('a', { observations: [{ channel: 'semantic', rank: 1, score: 0.12 }] });
    const unrelated = rank({ text: '轮胎' }, [weak]);
    expect(unrelated.hits).toHaveLength(0);
    expect(unrelated).toMatchObject({ support: 'none', warning: null, gaps: [], rejected: 1 });
    const useful = candidate('b', { duplicateKey: weak.duplicateKey, path: weak.path,
      observations: [{ channel: 'semantic', rank: 2, score: 0.84 }] });
    const result = rank({ text: '轮胎', limit: 1 }, [weak, useful]);
    expect(result.hits.map(hit => hit.id)).toEqual(['b']);
    expect(result.rejected).toBe(1);
  });

  it('checks the requested limit even on empty input and bounds useful results', () => {
    const input = Array.from({ length: 24 }, (_, i) => candidate(String(i)));
    for (const limit of [0, -1, 1.5, NaN, Infinity]) expect(() => rank({ text: 'a', limit }, [])).toThrow();
    expect(rank({ text: 'a' }, input).hits).toHaveLength(8);
    expect(rank({ text: 'a', limit: 100 }, input).hits).toHaveLength(20);
    expect(rank({ text: '  ' }, input).hits).toHaveLength(0);
  });

  it('classifies merged observations once and retains provenance through selection', () => {
    const query = { text: 'schedule a pickup' };
    const lexical = candidate('u', {
      lexical: { documents: 16, length: 6, terms: [
        { term: 'pickup', frequency: 1, original: true, expanded: false, documents: 1 },
      ] },
      observations: [{ channel: 'lexical', rank: 1, score: 1 }],
    });
    const semantic = { ...lexical, observations: [{ channel: 'semantic' as const, rank: 1, score: 0.68 }] };
    const graph = { ...lexical, observations: [{ channel: 'graph' as const, rank: 1, score: 1, originId: 'z' }] };
    const input = [graph, semantic, lexical, lexical];
    const before = structuredClone(input);
    const result = rank(query, input);
    expect(result.support).toBe('related');
    expect(result.hits[0]!.observations).toHaveLength(3);
    expect(result.rejected).toBe(0);
    expect(rank(query, input.toReversed())).toEqual(result);
    expect(input).toEqual(before);
  });
});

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
