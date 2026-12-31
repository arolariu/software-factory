import { defaultRankingPolicy, rank, selectCandidates } from '../../src/server/slices/repository-information/ranking.js';
import type { EvidenceCandidate, EvidenceQuery } from '../../src/server/slices/repository-information/types.js';

// Policy adapters receive only the recipe and production query inputs, never labels.
export function ordered(recipe: string, query: EvidenceQuery, candidates: readonly EvidenceCandidate[]) {
  return selectCandidates(query, candidates, defaultRankingPolicy(recipe));
}

export function admitted(recipe: string, query: EvidenceQuery, candidates: readonly EvidenceCandidate[]) {
  return rank(query, candidates, defaultRankingPolicy(recipe));
}
