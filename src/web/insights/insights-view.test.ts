import { expect, it } from 'vitest';
import { costBuckets } from '../../shared/analytics.js';
import {
  boundedRatio,
  contributionRows,
  formatCredits,
  formatCreditsCompact,
  formatValue,
  formatValueCompact,
  measurementBreakdown,
  measurementRatio,
  type InsightsSummary,
} from './insights-view.js';

const aggregate = {
  runs: 2,
  measuredRuns: 1,
  sessions: 2,
  credits: 5.5,
  averageCreditsPerRun: 5.5,
  premiumRequests: 1.25,
  unmeasuredRuns: 1,
  unmeasuredSessions: 1,
};

const summary: InsightsSummary = {
  range: '7d',
  repositories: [{ id: 'r1', connectionId: 'c1', name: 'catalog', provider: 'github' }],
  unchecked: [],
  totals: aggregate,
  models: [
    { model: 'Unknown', ...aggregate, credits: null, averageCreditsPerRun: null, premiumRequests: null,
      measuredRuns: 0 },
    { model: 'model-a', ...aggregate },
  ],
  stages: [
    { stage: 'implementation', ...aggregate },
    { stage: 'unknown', ...aggregate, credits: null, averageCreditsPerRun: null, premiumRequests: null,
      measuredRuns: 0 },
  ],
  modelStages: [
    { model: 'model-a', stage: 'implementation', ...aggregate },
  ],
  costBuckets: costBuckets.map((bucket, index) => ({
    ...bucket,
    runs: index + 1,
    credits: index === 0 ? 0 : index * 5.5,
  })) as InsightsSummary['costBuckets'],
};

it('formats lower-bound credits without rounding up or overstating precision', () => {
  expect(formatValue(0.1 + 0.2)).toBe('≈ 0.3');
  expect(formatValue(1e-25)).toBe('1E-25');
  expect(formatValue(null)).toBe('Not measured');
  expect(formatCredits(5.499, 1)).toBe('≥ 5.499');
  expect(formatCredits(5.499, null)).toBe('≥ 5.499');
  expect(formatCredits(null, 0)).toBe('Not measured');
});

it('formats large AI credits compactly without displaying zero or overstating a lower bound', () => {
  expect(formatValueCompact(29_976.2783183)).toBe('≈ 29,976.27');
  expect(formatCreditsCompact(29_976.2783183, 1)).toBe('≥ 29,976.27');
  expect(formatValueCompact(0.00001)).toBe('0.00001');
  expect(formatCreditsCompact(null, 0)).toBe('Not measured');
});

it('bounds chart geometry for absent, invalid, empty, and overflowing values', () => {
  expect(boundedRatio(null, 10)).toBe(0);
  expect(boundedRatio(5, 0)).toBe(0);
  expect(boundedRatio(-1, 10)).toBe(0);
  expect(boundedRatio(Number.NaN, 10)).toBe(0);
  expect(boundedRatio(12, 10)).toBe(1);
  expect(measurementRatio(1, 2)).toBe(0.5);
  expect(measurementRatio(0, 0)).toBe(0);
  expect(measurementRatio(12, 10)).toBe(1);
});

it('separates fully measured, partly measured, and not measured runs', () => {
  expect(measurementBreakdown(4, 3, 2)).toEqual({ fullyMeasured: 2, partlyMeasured: 1, notMeasured: 1 });
  expect(measurementBreakdown(2, 1, 1)).toEqual({ fullyMeasured: 1, partlyMeasured: 0, notMeasured: 1 });
  expect(measurementBreakdown(0, 0, 0)).toEqual({ fullyMeasured: 0, partlyMeasured: 0, notMeasured: 0 });
});

it('projects every contribution lens without dropping unmeasured rows', () => {
  const models = contributionRows(summary, 'models');
  expect(models).toHaveLength(summary.models.length);
  expect(models.map(({ id, label, filter }) => ({ id, label, filter }))).toEqual([
    { id: 'model:Unknown', label: 'Unknown', filter: { model: 'Unknown' } },
    { id: 'model:model-a', label: 'model-a', filter: { model: 'model-a' } },
  ]);
  expect(models[0]?.aggregate).toBe(summary.models[0]);
  expect(models[0]?.credits).toBeNull();
  expect(models[0]?.ratio).toBe(0);
  expect(models.map(({ ratio }) => ratio)).toSatisfy((ratios: readonly number[]) =>
    ratios.every((ratio) => Number.isFinite(ratio) && ratio >= 0 && ratio <= 1));

  const stages = contributionRows(summary, 'stages');
  expect(stages.map(({ label, filter }) => ({ label, filter }))).toEqual([
    { label: 'Implementation', filter: { stage: 'implementation' } },
    { label: 'Unknown', filter: { stage: 'unknown' } },
  ]);
  expect(stages[0]?.aggregate).toBe(summary.stages[0]);

  const buckets = contributionRows(summary, 'buckets');
  expect(buckets).toHaveLength(4);
  expect(buckets.map(({ label, filter }) => ({ label, filter }))).toEqual(
    costBuckets.map((bucket) => ({ label: bucket.label, filter: { bucket: bucket.id } })),
  );
  expect(buckets[0]?.aggregate).toBe(summary.costBuckets[0]);
  expect(buckets[0]?.unmeasuredSessions).toBeNull();
  expect(buckets[1]?.unmeasuredSessions).toBeNull();
});
