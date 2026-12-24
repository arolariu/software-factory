/** Duration of one hour in milliseconds (`3,600,000`). */
export const HOUR_MS = 3_600_000;

/** Duration of one UTC day in milliseconds (`86,400,000`). */
export const DAY_MS = 86_400_000;

/** Maximum length for model identifiers accepted on `/api/insights/runs`. */
export const INSIGHTS_MODEL_NAME_MAX_LENGTH = 128;

/** Analytics time-window specification describing bucket granularity and lookback span. */
export interface AnalyticsTimeWindow {
  readonly id: '1h' | '3h' | '6h' | '24h' | '3d' | '7d' | '14d' | '30d' | '3m' | '6m' | '1y' | '3y' | '10y';
  readonly label: string;
  readonly windowMs: number;
  readonly days: number;
  readonly unit: 'minute' | 'hour' | 'day' | 'month' | 'year';
  readonly step: number;
  readonly buckets: number;
}

/** Ordered time-window presets supported by Overview and Insights queries. */
export const ANALYTICS_TIME_WINDOWS = [
  { id: '1h', label: 'Last 1 hour', windowMs: HOUR_MS, days: 1, unit: 'minute', step: 10, buckets: 6 },
  { id: '3h', label: 'Last 3 hours', windowMs: 3 * HOUR_MS, days: 1, unit: 'minute', step: 30, buckets: 6 },
  { id: '6h', label: 'Last 6 hours', windowMs: 6 * HOUR_MS, days: 1, unit: 'hour', step: 1, buckets: 6 },
  { id: '24h', label: 'Last 24 hours', windowMs: DAY_MS, days: 1, unit: 'hour', step: 2, buckets: 12 },
  { id: '3d', label: 'Last 3 days', windowMs: 3 * DAY_MS, days: 3, unit: 'day', step: 1, buckets: 3 },
  { id: '7d', label: 'Last 7 days', windowMs: 7 * DAY_MS, days: 7, unit: 'day', step: 1, buckets: 7 },
  { id: '14d', label: 'Last 14 days', windowMs: 14 * DAY_MS, days: 14, unit: 'day', step: 1, buckets: 14 },
  { id: '30d', label: 'Last 30 days', windowMs: 30 * DAY_MS, days: 30, unit: 'day', step: 1, buckets: 30 },
  { id: '3m', label: 'Last 3 months', windowMs: 90 * DAY_MS, days: 90, unit: 'month', step: 1, buckets: 3 },
  { id: '6m', label: 'Last 6 months', windowMs: 180 * DAY_MS, days: 180, unit: 'month', step: 1, buckets: 6 },
  { id: '1y', label: 'Last 1 year', windowMs: 365 * DAY_MS, days: 365, unit: 'month', step: 1, buckets: 12 },
  { id: '3y', label: 'Last 3 years', windowMs: 3 * 365 * DAY_MS, days: 1095, unit: 'year', step: 1, buckets: 3 },
  { id: '10y', label: 'Last 10 years', windowMs: 10 * 365 * DAY_MS, days: 3650, unit: 'year', step: 1, buckets: 10 },
] as const satisfies readonly AnalyticsTimeWindow[];

/** Supported analytics time-window identifier union (`1h`..`10y`). */
export type AnalyticsTimeRange = (typeof ANALYTICS_TIME_WINDOWS)[number]['id'];

/** Ordered list of analytics time-window IDs. */
export const ANALYTICS_TIME_WINDOW_IDS = ANALYTICS_TIME_WINDOWS.map(({ id }) => id);

/** Lookup map of {@link AnalyticsTimeWindow} definitions keyed by {@link AnalyticsTimeRange}. */
export const ANALYTICS_TIME_WINDOW_SPECS = Object.fromEntries(
  ANALYTICS_TIME_WINDOWS.map((window) => [window.id, window]),
) as Record<AnalyticsTimeRange, AnalyticsTimeWindow>;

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
