import { modelProvider } from '../../shared/analytics.js';

export function modelFamily(modelId: string): string {
  const provider = modelProvider(modelId);
  return provider === 'other' || provider === 'unknown' ? modelId.toLowerCase().replace(/[-.].*/s, '') : provider;
}

export function pickReviewer(implementer: string, enabled: readonly string[]): { model: string; sameFamily: boolean } {
  const family = modelFamily(implementer);
  const other = enabled.find((model) => modelFamily(model) !== family);
  return other === undefined ? { model: implementer, sameFamily: true } : { model: other, sameFamily: false };
}
