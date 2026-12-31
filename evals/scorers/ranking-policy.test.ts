import { expect, it } from 'vitest';
import { rank } from '../../src/server/slices/repository-information/ranking.js';
import type { EvidenceCandidate } from '../../src/server/slices/repository-information/types.js';
import { control } from '../runners/control.js';
import { admitted, ordered } from '../runners/ranking-policy.js';

function passage(id: string, score: number): EvidenceCandidate {
  return {
    id, sourceId: id, duplicateKey: id, path: id, start: 0, end: 8, title: id, kind: 'section',
    nameMatch: null, expandedNameMatch: null, lexical: { documents: 24, length: 1, terms: [] },
    observations: [{ channel: 'semantic', rank: 1, score }],
  };
}

it('orders both control passages but admits only the one above the English control floor', () => {
  const query = { text: 'unload the cargo' };
  const candidates = [passage('low', 0.61), passage('high', 0.7)];
  expect(ordered('bge', query, candidates)).toHaveLength(2);
  const result = admitted('bge', query, candidates);
  expect(result).toMatchObject({ support: 'related', warning: 'PARTIAL_EVIDENCE', hits: [{ id: 'high' }] });
  expect(rank(query, candidates, { ...control.ranking.defaults(), threshold: 0.99 }, control.ranking).hits).toEqual([]);
  expect(admitted('fixture', query, candidates).hits).toEqual([]);
  expect(() => admitted('unknown', query, candidates)).toThrow('INVALID_REQUEST');
});

it('uses the control maximum only with an explicit policy, not a large query limit', () => {
  const query = { text: 'unload the cargo', limit: 100 };
  const candidates = Array.from({ length: 24 }, (_, i) => passage(String(i), 1));
  expect(admitted('bge', query, candidates).hits).toHaveLength(8);
  expect(admitted('bge', query, candidates, { limit: 20 }).hits).toHaveLength(20);
  expect(admitted('bge', query, candidates).hits).toHaveLength(8);
});
