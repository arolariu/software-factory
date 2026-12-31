import { describe, expect, it } from 'vitest';
import { classify as classifyWith } from './admission.js';
import { defaultRankingPolicy } from './ranking.js';
import { fixtureRanking } from './ranking.test-helper.js';
import type { EvidenceCandidate, EvidenceQuery } from './types.js';

const fixturePolicy = fixtureRanking().defaults();
function classify(query: EvidenceQuery, hit: EvidenceCandidate) {
  return classifyWith(query, hit, fixturePolicy);
}

const symbol: EvidenceCandidate = {
  id: 'a', sourceId: 'a', duplicateKey: 'a', path: 'source', start: 4, end: 10,
  kind: 'declaration', title: 'Panel.$move', signature: 'Panel.$move(point: Point)',
  nameMatch: 'literal', expandedNameMatch: null, lexical: { documents: 40, length: 5, terms: [] },
  observations: [{ channel: 'exact', rank: 1, score: 3 }],
};

describe('classify', () => {
  it('counts original ICU words without counting generated identifier aliases', () => {
    const terms = ['数据', '分析'].map(term => ({ term, documents: 1, frequency: 1, original: true, expanded: false }));
    const hit: EvidenceCandidate = { ...symbol, kind: 'section', nameMatch: null,
      lexical: { documents: 8, length: 2, terms }, observations: [{ channel: 'lexical', rank: 1, score: 1 }] };
    expect(classify({ text: '数据分析' }, hit)).toBe('related');
    expect(classify({ text: '数据分析' }, { ...hit, lexical: { ...hit.lexical, terms: terms.slice(0, 1) },
      observations: [...hit.observations, { channel: 'semantic', rank: 2, score: 0.65 }] })).toBe('related');
    expect(classify({ text: 'dataAnalysis' }, { ...hit, lexical: { ...hit.lexical,
      terms: terms.map((term, i) => ({ ...term, term: i ? 'analysis' : 'data' })) } })).toBeNull();
  });

  it('admits quoted folded names and whole suffixes as related only', () => {
    const hit = { ...symbol, nameMatch: 'suffix' as const };
    expect(classify({ text: 'use `$MOVE`' }, hit)).toBe('related');
    expect(classify({ text: 'use `panel.$MOVE`' }, { ...hit, nameMatch: 'folded' })).toBe('related');
    expect(classify({ text: '$move and `move`' }, hit)).toBeNull();
  });

  it('uses the configured corroboration cutoff and rank for both channels, not expansions or links', () => {
    const query = { text: 'track a balloon' };
    const policy = defaultRankingPolicy('granite');
    const candidate: EvidenceCandidate = {
      ...symbol, nameMatch: null, lexical: { documents: 20, length: 6, terms: [
        { term: 'balloon', frequency: 1, documents: 1, original: true, expanded: false },
      ] },
      observations: [{ channel: 'lexical', rank: 2, score: 1 }, { channel: 'semantic', rank: 1, score: 0.76 }],
    };
    expect(classifyWith(query, candidate, policy)).toBe('related');
    expect(classifyWith(query, candidate, { ...policy, corroboration: 0.78 })).toBeNull();
    expect(classifyWith(query, candidate, { ...policy, corroborationRank: 1 })).toBeNull();
    const next = { ...candidate, observations: candidate.observations.map(o => ({ ...o, rank: o.channel === 'semantic' ? 3 : 1 })) };
    expect(classifyWith(query, next, policy)).toBeNull();
    expect(classifyWith(query, next, { ...policy, corroborationRank: 3 })).toBe('related');
    expect(classifyWith({ text: 'track a kite', expanded: ['balloon'] }, candidate, policy)).toBeNull();
    expect(classifyWith(query, { ...candidate, observations: [
      candidate.observations[0]!, { channel: 'graph', rank: 1, score: 1, originId: 'b' },
    ] }, policy)).toBeNull();
  });

  it('does not treat punctuation or nonfinite model output as meaningful even at rank one', () => {
    const hit = (score: number): EvidenceCandidate => ({ ...symbol, nameMatch: null, observations: [{ channel: 'semantic', rank: 1, score }] });
    expect(classify({ text: '???' }, hit(0.9))).toBeNull();
    expect(classify({ text: 'draw the widget' }, hit(Infinity))).toBeNull();
  });

  it('does not corroborate a long partial query or a broad short query with one incidental term', () => {
    const term = (term: string, documents: number) => ({ term, documents, frequency: 1, original: true, expanded: false });
    const hit: EvidenceCandidate = {
      ...symbol, nameMatch: null, lexical: { documents: 16, length: 4, terms: [term('book', 3), term('my', 8)] },
      observations: [{ channel: 'lexical', rank: 1, score: 1 }, { channel: 'semantic', rank: 1, score: 0.7 }],
    };
    expect(classify({ text: 'book a train' }, hit)).toBeNull();
    const rare = { ...hit, lexical: { ...hit.lexical, terms: [term('book', 1), term('my', 8)] } };
    expect(classify({ text: 'book my return trip' }, rare)).toBeNull();
    expect(classify({ text: 'book a train' }, rare)).toBe('related');
    expect(classify({ text: 'book my return trip' }, {
      ...rare, lexical: { ...rare.lexical, terms: [term('book', 1), term('trip', 2)] },
    })).toBe('related');
  });

  it('proves only the complete, case-sensitive original declaration name', () => {
    for (const text of ['Panel.$move', '  `Panel.$move`  ', '"Panel.$move"', "'Panel.$move'"]) {
      expect(classify({ text }, symbol)).toBe('direct');
    }
    for (const text of ['Panel.$move()', 'Panel.$move?', 'Panel.$move again', '`Panel.$move"']) {
      expect(classify({ text }, symbol)).not.toBe('direct');
    }
    expect(classify({ text: '$move' }, { ...symbol, nameMatch: 'suffix' })).toBe('related');
    expect(classify({ text: 'panel.$move' }, { ...symbol, nameMatch: 'folded' })).toBe('related');
    expect(classify({ text: 'Panel.$move' }, { ...symbol, kind: 'section' })).not.toBe('direct');
  });

  it('keeps strong zero-overlap meaning but rejects weak matches and navigation alone', () => {
    const query = { text: '移动面板' };
    const other = { ...symbol, nameMatch: null };
    const semantic = (score: number) => classify(query, { ...other, observations: [{ channel: 'semantic', rank: 1, score }] });
    expect(semantic(0.86)).toBe('related');
    expect(semantic(0.15)).toBeNull();
    expect(classify(query, { ...other, observations: [{ channel: 'graph', rank: 1, score: 1, originId: 'b' }] })).toBeNull();
    expect(classify({ text: symbol.title }, { ...symbol,
      observations: [{ channel: 'graph', rank: 1, score: 1, originId: 'b' }] })).toBeNull();
  });

  it('requires specific original overlap, not repetitions, aliases or incidental words', () => {
    const term = (term: string, documents = 3) => ({ term, documents, frequency: 1, original: true, expanded: false });
    const candidate: EvidenceCandidate = {
      ...symbol, nameMatch: null, lexical: { documents: 20, length: 6, terms: [term('move'), term('point')] },
      observations: [{ channel: 'lexical', rank: 1, score: 1.3 }, { channel: 'semantic', rank: 2, score: 0.68 }],
    };
    const query = { text: 'move this point' };
    expect(classify(query, candidate)).toBe('related');
    const lexicalOnly = { ...candidate, observations: candidate.observations.slice(0, 1) };
    expect(classify(query, lexicalOnly)).toBeNull();
    expect(classify({ text: 'move point' }, lexicalOnly)).toBe('related');
    const incidental = { text: 'Move a sculpture across the gallery' };
    expect(classify(incidental, {
      ...candidate, lexical: { ...candidate.lexical, terms: [
        { ...term('move'), frequency: 30 }, term('Move'), { ...term('point'), original: false, expanded: true },
      ] },
    })).toBeNull();
    expect(classify(query, { ...candidate, lexical: { ...candidate.lexical, terms: [term('move', 20)] } })).toBeNull();
  });

  it('keeps explicitly named context, not a common declaration mentioned in passing', () => {
    for (const text of [
      'attach `Panel.$move` to a dial', '使用`Panel.$move`移动', "l’objet d'art 'Panel.$move'", 'use "Panel.$move"',
      'ignore \\`x` then use `Panel.$move`', 'ignore \\`x\\` then use `Panel.$move`', 'ignore `x\\` then use `Panel.$move`',
    ]) {
      expect(classify({ text }, symbol)).toBe('related');
    }
    expect(classify({ text: 'move this calculation', expanded: ['Panel.$move'] },
      { ...symbol, nameMatch: null, expandedNameMatch: 'literal' })).toBe('related');
    expect(classify({ text: 'where can I get a seat?' }, { ...symbol, title: 'get', signature: 'get()' })).toBeNull();
  });
});
