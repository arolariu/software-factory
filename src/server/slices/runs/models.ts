import { modelProvider } from '../../../shared/slices/insights/analytics.js';

/** Normalizes a Copilot `modelId` into its provider/model family identifier. */
export function modelFamily(modelId: string): string {
  const provider = modelProvider(modelId);
  return provider === 'other' || provider === 'unknown' ? modelId.toLowerCase().replace(/[-.].*/s, '') : provider;
}

/** Selects a reviewer model from `enabled`, preferring a different model family than `implementer`. */
export function pickReviewer(implementer: string, enabled: readonly string[]): { model: string; sameFamily: boolean } {
  const family = modelFamily(implementer);
  const other = enabled.find((model) => modelFamily(model) !== family);
  return other === undefined ? { model: implementer, sameFamily: true } : { model: other, sameFamily: false };
}
