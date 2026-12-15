const dayMs = 86_400_000;
const hourMs = 3_600_000;

export interface AnalyticsTimeWindow {
  id: '1h' | '3h' | '6h' | '24h' | '3d' | '7d' | '14d' | '30d' | '3m' | '6m' | '1y' | '3y' | '10y';
  label: string;
  windowMs: number;
  days: number;
  unit: 'minute' | 'hour' | 'day' | 'month' | 'year';
  step: number;
  buckets: number;
}

export const analyticsTimeWindows = [
  { id: '1h', label: 'Last 1 hour', windowMs: hourMs, days: 1, unit: 'minute', step: 10, buckets: 6 },
  { id: '3h', label: 'Last 3 hours', windowMs: 3 * hourMs, days: 1, unit: 'minute', step: 30, buckets: 6 },
  { id: '6h', label: 'Last 6 hours', windowMs: 6 * hourMs, days: 1, unit: 'hour', step: 1, buckets: 6 },
  { id: '24h', label: 'Last 24 hours', windowMs: dayMs, days: 1, unit: 'hour', step: 2, buckets: 12 },
  { id: '3d', label: 'Last 3 days', windowMs: 3 * dayMs, days: 3, unit: 'day', step: 1, buckets: 3 },
  { id: '7d', label: 'Last 7 days', windowMs: 7 * dayMs, days: 7, unit: 'day', step: 1, buckets: 7 },
  { id: '14d', label: 'Last 14 days', windowMs: 14 * dayMs, days: 14, unit: 'day', step: 1, buckets: 14 },
  { id: '30d', label: 'Last 30 days', windowMs: 30 * dayMs, days: 30, unit: 'day', step: 1, buckets: 30 },
  { id: '3m', label: 'Last 3 months', windowMs: 90 * dayMs, days: 90, unit: 'month', step: 1, buckets: 3 },
  { id: '6m', label: 'Last 6 months', windowMs: 180 * dayMs, days: 180, unit: 'month', step: 1, buckets: 6 },
  { id: '1y', label: 'Last 1 year', windowMs: 365 * dayMs, days: 365, unit: 'month', step: 1, buckets: 12 },
  { id: '3y', label: 'Last 3 years', windowMs: 3 * 365 * dayMs, days: 1095, unit: 'year', step: 1, buckets: 3 },
  { id: '10y', label: 'Last 10 years', windowMs: 10 * 365 * dayMs, days: 3650, unit: 'year', step: 1, buckets: 10 },
] as const satisfies readonly AnalyticsTimeWindow[];

export type AnalyticsTimeRange = (typeof analyticsTimeWindows)[number]['id'];
export const analyticsTimeWindowIds = analyticsTimeWindows.map(({ id }) => id);
export const analyticsTimeWindowSpecs = Object.fromEntries(
  analyticsTimeWindows.map((window) => [window.id, window]),
) as Record<AnalyticsTimeRange, AnalyticsTimeWindow>;

export function analyticsTimeWindowLabel(range: AnalyticsTimeRange): string {
  return analyticsTimeWindowSpecs[range].label;
}

export const insightsStages = ['planning', 'implementation', 'review', 'merge_conflict_solving', 'unknown'] as const;
export type InsightsStage = (typeof insightsStages)[number];

export const modelProviders = ['openai', 'anthropic', 'google', 'xai', 'microsoft', 'other', 'unknown'] as const;
export type ModelProvider = typeof modelProviders[number];
const families: readonly (readonly [RegExp, ModelProvider])[] = [
  [/^(gpt|o\d|chatgpt|codex)/i, 'openai'],
  [/^claude/i, 'anthropic'],
  [/^gemini/i, 'google'],
  [/^grok/i, 'xai'],
  [/^(mai|phi)/i, 'microsoft'],
];

export function modelProvider(model: string): ModelProvider {
  if (!model.trim() || /^(auto|unknown)$/i.test(model)) return 'unknown';
  return families.find(([pattern]) => pattern.test(model))?.[1] ?? 'other';
}

// Bucket lower bounds are inclusive and upper bounds are exclusive. The last bucket has no upper bound.
export const costBuckets = [
  { id: '0-100', label: '0 to <100 credits', minimumCredits: 0, maximumCreditsExclusive: 100 },
  { id: '100-300', label: '100 to <300 credits', minimumCredits: 100, maximumCreditsExclusive: 300 },
  { id: '300-1000', label: '300 to <1000 credits', minimumCredits: 300, maximumCreditsExclusive: 1000 },
  { id: '1000+', label: '1000+ credits', minimumCredits: 1000, maximumCreditsExclusive: null },
] as const;

export type CostBucket = (typeof costBuckets)[number];
export type CostBucketId = CostBucket['id'];
export const costBucketIds = costBuckets.map(({ id }) => id);

export function costBucketFor(credits: number): CostBucket {
  if (!Number.isFinite(credits) || credits < 0) throw new RangeError('credits must be finite and non-negative');
  const bucket = costBuckets.find(({ minimumCredits: minimum, maximumCreditsExclusive: maximum }) =>
    credits >= minimum && (maximum === null || credits < maximum));
  if (!bucket) throw new RangeError('credits do not belong to a cost bucket');
  return bucket;
}

export interface InsightsTimeBucket {
  id: string;
  label: string;
  shortLabel: string;
  startMs: number;
  endMs: number;
  startAt: string;
  endAt: string;
  partial: boolean;
}

const timeFmt = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' });
const dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const weekdayFmt = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' });
const monthFmt = new Intl.DateTimeFormat('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });

function formatBucketLabels(
  spec: AnalyticsTimeWindow,
  startMs: number,
  endMs: number,
): { label: string; shortLabel: string } {
  const anchor = new Date(spec.unit === 'day' ? endMs : startMs);
  if (spec.unit === 'minute' || spec.unit === 'hour') {
    const text = timeFmt.format(anchor);
    return { label: `${dayFmt.format(anchor)} ${text}`, shortLabel: text };
  }
  if (spec.unit === 'day') {
    const day = dayFmt.format(anchor);
    return { label: day, shortLabel: spec.buckets <= 7 ? weekdayFmt.format(anchor) : day };
  }
  if (spec.unit === 'month') {
    const text = monthFmt.format(anchor);
    return { label: text, shortLabel: text };
  }
  const year = String(anchor.getUTCFullYear());
  return { label: year, shortLabel: year };
}

export function insightsTimeBuckets(range: AnalyticsTimeRange, now: number): InsightsTimeBucket[] {
  const spec = analyticsTimeWindowSpecs[range];
  const windowStart = now - spec.windowMs;
  const stepMs = spec.windowMs / spec.buckets;
  return Array.from({ length: spec.buckets }, (_, index) => {
    const startMs = Math.round(windowStart + index * stepMs);
    const endMs = index === spec.buckets - 1
      ? now
      : Math.max(startMs, Math.round(windowStart + (index + 1) * stepMs) - 1);
    const { label, shortLabel } = formatBucketLabels(spec, startMs, endMs);
    return {
      id: new Date(startMs).toISOString(),
      label,
      shortLabel,
      startMs,
      endMs,
      startAt: new Date(startMs).toISOString(),
      endAt: new Date(endMs).toISOString(),
      partial: index === spec.buckets - 1,
    };
  });
}

export function insightsTimeBucketIndex(timestamp: number, range: AnalyticsTimeRange, now: number): number {
  const spec = analyticsTimeWindowSpecs[range];
  const windowStart = now - spec.windowMs;
  if (timestamp < windowStart || timestamp > now) return -1;
  if (timestamp === now) return spec.buckets - 1;
  const index = Math.floor(((timestamp - windowStart) / spec.windowMs) * spec.buckets);
  return Math.min(spec.buckets - 1, Math.max(0, index));
}
