import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { EvidenceCandidate } from '../../src/server/slices/repository-information/types.js';
import { candidatePin, candidates } from '../experiments/candidates.js';
import { fingerprint } from '../experiments/embedding.js';
import { freezeRanking } from '../experiments/ranking.js';
import { answerRank, macro, metrics } from '../scorers/spans.js';
import { admitted, ordered } from './ranking-policy.js';

it('replays identical BGE candidate observations independently of search and admission', () => {
  const { frames, dataset, model } = candidates();
  let i = 0;
  const observations = freezeRanking().map(repo => ({
    suite: repo.suite,
    ranks: repo.cases.filter(probe => !probe.control).map(({ text, answer }) => {
      const { candidates, positions } = frames[i++]!;
      const target = answerRank(repo.spans, answer!) - 1;
      const sources = new Map(candidates.map((hit, n) => [hit.id, positions[n]!]));
      const query = { text };
      const rank = (hits: readonly EvidenceCandidate[]) => {
        if (hits.some(hit => !sources.has(hit.id))) throw new Error('Replay invented a candidate');
        return hits.findIndex(hit => sources.get(hit.id) === target) + 1;
      };
      const before = rank(ordered('bge', query, candidates));
      const result = admitted('bge', query, candidates);
      const reversed = admitted('bge', query, [...candidates].reverse());
      expect(fingerprint(result)).toBe(fingerprint(reversed));
      return { found: positions.includes(target), before, after: rank(result.hits) };
    }),
  }));
  expect(i).toBe(frames.length);
  function summary(suite: string) {
    const groups = observations.filter(group => group.suite === suite).map(group => group.ranks);
    function stage(key: 'before' | 'after') {
      const ranks = groups.map(group => group.map(row => row[key]));
      return { ...metrics(ranks.flat()), macro: macro(ranks) };
    }
    return { found: groups.flat().filter(row => row.found).length, queries: groups.flat().length,
      ordered: stage('before'), final: stage('after') };
  }
  const result = { dataset, model, candidatePin, english: summary('english'), multilingual: summary('multilingual') };
  mkdirSync('evals/reports', { recursive: true });
  writeFileSync('evals/reports/replay.json', JSON.stringify(result, null, 2) + '\n');
});
