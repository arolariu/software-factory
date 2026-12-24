/** Maximum length for model identifiers accepted on `/api/insights/runs`. */
export const INSIGHTS_MODEL_NAME_MAX_LENGTH = 128;

/** Pipeline stages tracked in Insights cost attribution. */
export const INSIGHTS_STAGES = [
  'planning',
  'implementation',
  'review',
  'merge_conflict_solving',
  'unknown',
] as const;

/** Pipeline stage identifier union for Insights attribution. */
export type InsightsStage = (typeof INSIGHTS_STAGES)[number];

/** Canonical model provider families recognized by Insights attribution. */
export const MODEL_PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'xai',
  'microsoft',
  'other',
  'unknown',
] as const;

/** Model provider family identifier union. */
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

/** Contiguous non-overlapping AI-credit cost bands (inclusive lower bound, exclusive upper bound). */
export const COST_BUCKETS = [
  { id: '0-100', label: '0 to <100 credits', minimumCredits: 0, maximumCreditsExclusive: 100 },
  { id: '100-300', label: '100 to <300 credits', minimumCredits: 100, maximumCreditsExclusive: 300 },
  { id: '300-1000', label: '300 to <1000 credits', minimumCredits: 300, maximumCreditsExclusive: 1000 },
  { id: '1000+', label: '1000+ credits', minimumCredits: 1000, maximumCreditsExclusive: null },
] as const;

/** Single AI-credit cost band descriptor. */
export type CostBucket = (typeof COST_BUCKETS)[number];

/** Cost band identifier union (`0-100` | `100-300` | `300-1000` | `1000+`). */
export type CostBucketId = CostBucket['id'];

/** Ordered list of AI-credit cost band IDs. */
export const COST_BUCKET_IDS = COST_BUCKETS.map(({ id }) => id);
