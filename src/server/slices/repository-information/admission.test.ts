import { describe, expect, it } from 'vitest';
import { classify } from './admission.js';
import type { EvidenceCandidate } from './types.js';

const symbol: EvidenceCandidate = {
  id: 'a', sourceId: 'a', duplicateKey: 'a', path: 'source', start: 4, end: 10,
  kind: 'declaration', title: 'Panel.$move', signature: 'Panel.$move(point: Point)',
  nameMatch: 'literal', expandedNameMatch: null, lexical: { documents: 40, length: 5, terms: [] },
  observations: [{ channel: 'exact', rank: 1, score: 3 }],
};

describe('classify', () => {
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
