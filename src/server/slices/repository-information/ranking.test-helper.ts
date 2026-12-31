import { rankingAdapter } from './ranking.js';
import type { PassageEncoder } from './types.js';

export function syntheticDescriptor(dimensions: number): PassageEncoder['descriptor'] {
  return {
    modelId: 'fixture', modelRevision: 'a'.repeat(40), tokenizerVersion: 'fixture@1', dimensions,
    inputRecipe: 'fixture:batch16', pooling: 'fixture', normalization: 'l2', quantization: 'fixture', assetDigest: 'b'.repeat(64),
  };
}

export function fixtureRanking(descriptor = syntheticDescriptor(384)) {
  return rankingAdapter(descriptor, { model: 'fixture', threshold: 0.8, corroboration: 0.6 });
}
