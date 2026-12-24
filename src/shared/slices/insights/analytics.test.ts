import { describe, expect, it } from 'vitest';
import { ANALYTICS_TIME_WINDOWS } from '../../core/time-windows.js';
import { COST_BUCKETS } from './constants.js';
import {
  analyticsTimeWindowLabel,
  costBucketFor,
  insightsTimeBucketIndex,
  insightsTimeBuckets,
  modelProvider,
  type CostBucketId,
} from './analytics.js';

describe('analytics definitions', () => {
  it('distinguishes unknown model attribution from a known model outside the recognized providers', () => {
    expect(
      ['gpt-5', 'o3', 'Claude-4', 'gemini', 'GROK', 'phi', 'custom-a', 'Unknown', 'auto'].map(modelProvider),
    ).toEqual(['openai', 'openai', 'anthropic', 'google', 'xai', 'microsoft', 'other', 'unknown', 'unknown']);
  });

  it('keeps all Overview windows in their existing order', () => {
    expect(ANALYTICS_TIME_WINDOWS.map(({ id }) => id)).toEqual([
      '1h', '3h', '6h', '24h', '3d', '7d', '14d', '30d', '3m', '6m', '1y', '3y', '10y',
    ]);
    expect(ANALYTICS_TIME_WINDOWS.find(({ id }) => id === '7d')).toMatchObject({
      label: 'Last 7 days',
      windowMs: 7 * 86_400_000,
      days: 7,
    });
    expect(analyticsTimeWindowLabel('7d')).toBe('Last 7 days');
  });

  it.each([
    [0, '0-100'],
    [99.999, '0-100'],
    [100, '100-300'],
    [299.999, '100-300'],
    [300, '300-1000'],
    [999.999, '300-1000'],
    [1000, '1000+'],
    [Number.MAX_VALUE, '1000+'],
  ] satisfies [number, CostBucketId][])('places %s credits in %s', (credits, bucket) => {
    expect(costBucketFor(credits).id).toBe(bucket);
  });

  it('documents contiguous, non-overlapping bucket boundaries', () => {
    expect(
      COST_BUCKETS.map(({ minimumCredits, maximumCreditsExclusive }) => [
        minimumCredits,
        maximumCreditsExclusive,
      ]),
    ).toEqual([
      [0, 100],
      [100, 300],
      [300, 1000],
      [1000, null],
    ]);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid credit value %s', (credits) => {
    expect(() => costBucketFor(credits)).toThrow(RangeError);
  });

  it('partitions every time range into contiguous buckets and maps timestamps accurately', () => {
    const now = Date.UTC(2026, 11, 12, 16, 0, 0);
    for (const range of ['1h', '24h', '7d', '30d', '3m', '3y'] as const) {
      const buckets = insightsTimeBuckets(range, now);
      const spec = ANALYTICS_TIME_WINDOWS.find((w) => w.id === range)!;
      expect(buckets).toHaveLength(spec.buckets);
      expect(buckets[0]!.startMs).toBe(now - spec.windowMs);
      expect(buckets.at(-1)!.endMs).toBe(now);
      expect(buckets.at(-1)!.partial).toBe(true);
      expect(buckets[0]!.partial).toBe(false);
      expect(insightsTimeBucketIndex(now, range, now)).toBe(spec.buckets - 1);
      expect(insightsTimeBucketIndex(now - spec.windowMs, range, now)).toBe(0);
      expect(insightsTimeBucketIndex(now - spec.windowMs - 1, range, now)).toBe(-1);
      expect(insightsTimeBucketIndex(now + 1, range, now)).toBe(-1);
    }
  });
});
