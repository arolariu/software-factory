import { describe, expect, it } from 'vitest';
import {
  analyticsTimeWindows, costBucketFor, costBuckets, type CostBucketId,
} from './analytics.js';

describe('analytics definitions', () => {
  it('keeps all Overview windows in their existing order', () => {
    expect(analyticsTimeWindows.map(({ id }) => id)).toEqual([
      '1h', '3h', '6h', '24h', '3d', '7d', '14d', '30d', '3m', '6m', '1y', '3y', '10y',
    ]);
    expect(analyticsTimeWindows.find(({ id }) => id === '7d')).toMatchObject({
      label: 'Last 7 days', windowMs: 7 * 86_400_000, days: 7,
    });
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
    expect(costBuckets.map(({ minimumCredits, maximumCreditsExclusive }) =>
      [minimumCredits, maximumCreditsExclusive])).toEqual([
      [0, 100], [100, 300], [300, 1000], [1000, null],
    ]);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid credit value %s', (credits) => {
    expect(() => costBucketFor(credits)).toThrow(RangeError);
  });
});
