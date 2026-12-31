import { defaultRankingPolicy, rank, selectCandidates } from '../../src/server/slices/repository-information/ranking.js';
import { fixtureRanking } from '../../src/server/slices/repository-information/ranking.test-helper.js';
import type { EvidenceCandidate, EvidenceQuery, RankingPolicy } from '../../src/server/slices/repository-information/types.js';
import { control } from './control.js';

const adapters = new Map([control.ranking, fixtureRanking()].map(adapter => [adapter.model, adapter]));

// Policy adapters receive only the recipe and production query inputs, never labels.
export function ordered(recipe: string, query: EvidenceQuery, candidates: readonly EvidenceCandidate[]) {
  const adapter = adapters.get(recipe);
  return selectCandidates(query, candidates, adapter ? adapter.defaults() : defaultRankingPolicy(recipe), adapter);
}

export function admitted(recipe: string, query: EvidenceQuery, candidates: readonly EvidenceCandidate[], settings?: Pick<RankingPolicy, 'limit'>) {
  const adapter = adapters.get(recipe);
  const policy = adapter ? adapter.defaults() : defaultRankingPolicy(recipe);
  return rank(query, candidates, settings ? { ...policy, limit: settings.limit } : policy, adapter);
}
