import {
  ANALYTICS_TIME_WINDOW_IDS,
  ANALYTICS_TIME_WINDOW_SPECS,
  ANALYTICS_TIME_WINDOWS,
  COST_BUCKET_IDS,
  COST_BUCKETS,
  INSIGHTS_STAGES,
  MODEL_PROVIDERS,
  type AnalyticsTimeRange,
  type AnalyticsTimeWindow,
  type CostBucket,
  type CostBucketId,
  type InsightsStage,
  type ModelProvider,
} from './constants.js';

export {
  type AnalyticsTimeRange,
  type AnalyticsTimeWindow,
  type CostBucket,
  type CostBucketId,
  type InsightsStage,
  type ModelProvider,
};

/** Backward-compatible camelCase alias for {@link ANALYTICS_TIME_WINDOWS}. */
export const analyticsTimeWindows = ANALYTICS_TIME_WINDOWS;
/** Backward-compatible camelCase alias for {@link ANALYTICS_TIME_WINDOW_IDS}. */
export const analyticsTimeWindowIds = ANALYTICS_TIME_WINDOW_IDS;
/** Backward-compatible camelCase alias for {@link ANALYTICS_TIME_WINDOW_SPECS}. */
export const analyticsTimeWindowSpecs = ANALYTICS_TIME_WINDOW_SPECS;
/** Backward-compatible camelCase alias for {@link INSIGHTS_STAGES}. */
export const insightsStages = INSIGHTS_STAGES;
/** Backward-compatible camelCase alias for {@link MODEL_PROVIDERS}. */
export const modelProviders = MODEL_PROVIDERS;
/** Backward-compatible camelCase alias for {@link COST_BUCKETS}. */
export const costBuckets = COST_BUCKETS;
/** Backward-compatible camelCase alias for {@link COST_BUCKET_IDS}. */
export const costBucketIds = COST_BUCKET_IDS;

/** Returns the human-readable label for a supported {@link AnalyticsTimeRange}. */
export function analyticsTimeWindowLabel(range: AnalyticsTimeRange): string {
  return ANALYTICS_TIME_WINDOW_SPECS[range].label;
}

const PROVIDER_PATTERNS: readonly (readonly [RegExp, ModelProvider])[] = [
  [/^(gpt|o\d|chatgpt|codex)/i, 'openai'],
  [/^claude/i, 'anthropic'],
  [/^gemini/i, 'google'],
  [/^grok/i, 'xai'],
  [/^(mai|phi)/i, 'microsoft'],
];

/** Classifies a model identifier into its {@link ModelProvider} family (`unknown` for empty/`auto`/`unknown`). */
export function modelProvider(model: string): ModelProvider {
  if (!model.trim() || /^(auto|unknown)$/i.test(model)) return 'unknown';
  return PROVIDER_PATTERNS.find(([pattern]) => pattern.test(model))?.[1] ?? 'other';
}

/** Resolves the contiguous {@link CostBucket} containing `credits`, throwing `RangeError` for negative/non-finite inputs. */
export function costBucketFor(credits: number): CostBucket {
  if (!Number.isFinite(credits) || credits < 0) {
    throw new RangeError('credits must be finite and non-negative');
  }
  const bucket = COST_BUCKETS.find(
    ({ minimumCredits: minimum, maximumCreditsExclusive: maximum }) =>
      credits >= minimum && (maximum === null || credits < maximum),
  );
  if (!bucket) throw new RangeError('credits do not belong to a cost bucket');
  return bucket;
}

/** Single time-bucket interval produced by {@link insightsTimeBuckets}. */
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

const timeFmt = new Intl.DateTimeFormat('en-US', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'UTC',
});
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

/** Partitions `range` ending at `now` (epoch ms) into contiguous {@link InsightsTimeBucket} intervals. */
export function insightsTimeBuckets(range: AnalyticsTimeRange, now: number): InsightsTimeBucket[] {
  const spec = ANALYTICS_TIME_WINDOW_SPECS[range];
  const windowStart = now - spec.windowMs;
  const stepMs = spec.windowMs / spec.buckets;
  return Array.from({ length: spec.buckets }, (_, index) => {
    const startMs = Math.round(windowStart + index * stepMs);
    const endMs =
      index === spec.buckets - 1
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

/** Maps `timestamp` (epoch ms) into the `0`-based bucket index for `range` ending at `now`, or `-1` when outside the window. */
export function insightsTimeBucketIndex(timestamp: number, range: AnalyticsTimeRange, now: number): number {
  const spec = ANALYTICS_TIME_WINDOW_SPECS[range];
  const windowStart = now - spec.windowMs;
  if (timestamp < windowStart || timestamp > now) return -1;
  if (timestamp === now) return spec.buckets - 1;
  const index = Math.floor(((timestamp - windowStart) / spec.windowMs) * spec.buckets);
  return Math.min(spec.buckets - 1, Math.max(0, index));
}
