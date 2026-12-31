import type { ResolvedEvidence } from '../../src/server/slices/repository-information/types.js';

export type Answer = Pick<ResolvedEvidence, 'path' | 'kind' | 'start' | 'end' | 'text'>;

export function answerRank(resolved: readonly Answer[], gold: Answer) {
  return 1 + resolved.findIndex(entry => entry.path === gold.path && entry.kind === gold.kind
    && entry.start === gold.start && entry.end === gold.end && entry.text === gold.text);
}

// Ranks are one-based. Zero and ranks outside the eight returned slots are misses even for MRR.
export function metrics(ranks: readonly number[]) {
  const within = (limit: number) => ranks.filter(rank => rank > 0 && rank <= limit).length;
  const mrr = ranks.reduce((sum, rank) => sum + (rank > 0 && rank <= 8 ? 1 / rank : 0), 0) / ranks.length;
  return { first: within(1), top3: within(3), top8: within(8), mrr };
}

export function macro(groups: readonly (readonly number[])[]) {
  const scores = groups.map(ranks => {
    const { mrr, top8 } = metrics(ranks);
    return { mrr, recall8: top8 / ranks.length };
  });
  const mean = (key: 'mrr' | 'recall8') => scores.reduce((sum, score) => sum + score[key], 0) / scores.length;
  return { mrr: mean('mrr'), recall8: mean('recall8') };
}
