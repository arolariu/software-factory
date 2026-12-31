import { rank, selectCandidates } from '../../src/server/slices/repository-information/ranking.js';
import type { EvidenceCandidate, EvidenceQuery } from '../../src/server/slices/repository-information/types.js';

// Policy adapters receive only the recipe and production query inputs, never labels.
export function ordered(_recipe: string, query: EvidenceQuery, candidates: readonly EvidenceCandidate[]) {
  return selectCandidates(query, candidates);
}

export function admitted(_recipe: string, query: EvidenceQuery, candidates: readonly EvidenceCandidate[]) {
  return rank(query, candidates);
}
