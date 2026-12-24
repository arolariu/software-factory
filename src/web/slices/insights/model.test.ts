import { expect, it } from 'vitest';
import { COST_BUCKETS } from '../../../shared/slices/insights/constants.js';
import type { InsightsDto } from '../../../shared/slices/insights/schemas.js';
import {
  attributionSplit,
  boundedRatio,
  buildSankeyLayout,
  contributionRows,
  formatCredits,
  formatCreditsCompact,
  formatMetricCompact,
  formatValue,
  formatValueCompact,
  hasActiveFilters,
  linearTrendValues,
  measurementBreakdown,
  measurementRatio,
  metricNumericValue,
  modelColor,
  outcomeTone,
  periodDelta,
  sparklinePaths,
} from './model.js';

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

const summary: InsightsDto = {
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
  attributedStages: [{ stage: 'implementation', ...aggregate }],
  modelStages: [
    { model: 'model-a', stage: 'implementation', ...aggregate },
  ],
  costBuckets: COST_BUCKETS.map((bucket, index) => ({
    ...bucket,
    runs: index + 1,
    credits: index === 0 ? 0 : index * 5.5,
  })) as InsightsDto['costBuckets'],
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
  expect(formatValueCompact(null)).toBe('Not measured');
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
    COST_BUCKETS.map((bucket) => ({ label: bucket.label, filter: { bucket: bucket.id } })),
  );
  expect(buckets[0]?.aggregate).toBe(summary.costBuckets[0]);
  expect(buckets[0]?.unmeasuredSessions).toBeNull();
  expect(buckets[1]?.unmeasuredSessions).toBeNull();

  // Excluding Unknown filters Unknown out of models and rescales stage rows from attributed modelStages
  expect(contributionRows(summary, 'models', true).map((r) => r.label)).toEqual(['model-a']);
  expect(contributionRows(summary, 'stages', true).map((r) => r.label)).toEqual(['Implementation']);
});

it('computes attribution splits, period deltas, sparkline paths, outcome tones, metrics and sankey layouts', () => {
  expect(attributionSplit(summary)).toMatchObject({
    knownCredits: 5.5, unknownCredits: 0, knownPercent: 100, unknownPercent: 0, hasUnknown: true,
  });
  expect(periodDelta(120, 100)).toEqual({ label: '+20% vs prev', tone: 'good' });
  expect(periodDelta(120, 100, true)).toEqual({ label: '+20% vs prev', tone: 'up' });
  expect(periodDelta(80, 100, true)).toEqual({ label: '-20% vs prev', tone: 'good' });
  expect(periodDelta(100, 100)).toEqual({ label: '0% vs prev', tone: 'flat' });
  expect(periodDelta(10, 0)).toEqual({ label: 'New vs prev', tone: 'up' });
  expect(periodDelta(0, 0)).toEqual({ label: '0% vs prev', tone: 'flat' });
  expect(periodDelta(null, 100)).toBeNull();

  expect(sparklinePaths([1])).toBeNull();
  expect(sparklinePaths([0, 0, 0])).toBeNull();
  const spark = sparklinePaths([0, 5, 10]);
  expect(spark).toMatchObject({ line: expect.stringMatching(/^M/), area: expect.stringMatching(/^M/) });
  expect(spark?.points).toHaveLength(3);
  expect(linearTrendValues([5])).toEqual([]);
  expect(linearTrendValues([10, 20, 30])).toEqual([10, 20, 30]);
  expect(linearTrendValues([10, 0, 0]).every((v) => v >= 0)).toBe(true);

  expect(outcomeTone('completed').pill).toBe('green');
  expect(outcomeTone('ready_for_review').pill).toBe('blue');
  expect(outcomeTone('needs_attention').pill).toBe('amber');
  expect(outcomeTone('awaiting_approval').pill).toBe('amber');
  expect(outcomeTone('needs_auth').pill).toBe('amber');
  expect(outcomeTone('needs_recovery').pill).toBe('amber');
  expect(outcomeTone('failed').pill).toBe('red');
  expect(outcomeTone('rejected').pill).toBe('red');
  expect(outcomeTone('working').pill).toBe('slate');

  expect(modelColor('Unknown')).toBe('#7c74d6');
  expect(modelColor('gpt-5', 1)).toBe('#2f5fa7');

  expect(formatMetricCompact('credits', { credits: 100, sessions: 4, runs: 2, unmeasuredSessions: 0 })).toBe('100');
  expect(formatMetricCompact('usd', { credits: 100, sessions: 4, runs: 2, unmeasuredSessions: 1 })).toBe('≥ $1');
  expect(formatMetricCompact('usd', { credits: null, sessions: 4, runs: 2, unmeasuredSessions: 1 })).toBe('Not measured');
  expect(formatMetricCompact('sessions', { credits: 100, sessions: 4, runs: 2, unmeasuredSessions: 0 })).toBe('4');
  expect(formatMetricCompact('runs', { credits: 100, sessions: 4, runs: 2, unmeasuredSessions: 0 })).toBe('2');
  expect(metricNumericValue('usd', { credits: 200, sessions: 4, runs: 2 })).toBe(2);
  expect(metricNumericValue('sessions', { credits: 200, sessions: 4, runs: 2 })).toBe(4);
  expect(metricNumericValue('runs', { credits: 200, sessions: 4, runs: 2 })).toBe(2);
  expect(hasActiveFilters(null)).toBe(false);
  expect(hasActiveFilters({})).toBe(false);
  expect(hasActiveFilters({ workMode: 'github_managed' })).toBe(true);

  const layout = buildSankeyLayout(summary, 'credits', false, 500, 240, { left: 100, right: 100, top: 10, bottom: 10 });
  expect(layout?.nodes).toHaveLength(2);
  expect(layout?.links).toHaveLength(1);
  expect(layout?.basis).toBe('credits');
  expect(buildSankeyLayout({ ...summary, modelStages: [] }, 'credits', false, 500, 240, { left: 100, right: 100, top: 10, bottom: 10 })).toBeNull();
  const sessLayout = buildSankeyLayout(
    { ...summary, modelStages: [{ ...summary.modelStages[0]!, credits: null }] },
    'credits', false, 500, 240, { left: 100, right: 100, top: 10, bottom: 10 },
  );
  expect(sessLayout?.basis).toBe('sessions');

  // Additional edge cases: null credits, NaN inputs, negative non-lowerIsBetter delta, unknown stages, runs/zero sankey
  expect(formatMetricCompact('credits', { credits: null, sessions: 1, runs: 1, unmeasuredSessions: 0 })).toBe('Not measured');
  expect(periodDelta(80, 100, false)).toEqual({ label: '-20% vs prev', tone: 'flat' });
  expect(measurementBreakdown(Number.NaN, Number.NaN, Number.NaN)).toEqual({ fullyMeasured: 0, partlyMeasured: 0, notMeasured: 0 });
  expect(linearTrendValues([Number.NaN, 10])).toEqual([0, 10]);

  const customStageSummary: InsightsDto = {
    ...summary,
    models: [
      { model: 'Unknown', ...aggregate, credits: 1.5 },
      { model: 'model-a', ...aggregate, credits: null, measuredRuns: 0 },
    ],
    stages: [
      { stage: 'custom_stage' as never, ...aggregate, credits: null, measuredRuns: 0 },
    ],
    attributedStages: [
      { stage: 'custom_stage' as never, ...aggregate, credits: null, measuredRuns: 0, averageCreditsPerRun: null },
    ],
    modelStages: [
      { model: 'Unknown', stage: 'custom_stage' as never, ...aggregate, credits: 1.5 },
      { model: 'model-a', stage: 'custom_stage' as never, ...aggregate, credits: null, measuredRuns: 0 },
    ],
  };
  expect(attributionSplit(customStageSummary).unknownCredits).toBe(1.5);
  expect(contributionRows(customStageSummary, 'stages', false)[0]?.label).toBe('custom_stage');
  const excludedStages = contributionRows(customStageSummary, 'stages', true);
  expect(excludedStages[0]?.label).toBe('custom_stage');
  expect(excludedStages[0]?.averageCreditsPerRun).toBeNull();

  const runsOnlyLayout = buildSankeyLayout(
    { ...customStageSummary, modelStages: [{ ...customStageSummary.modelStages[1]!, sessions: 0, runs: 1 }] },
    'credits', false, 500, 240, { left: 100, right: 100, top: 10, bottom: 10 },
  );
  expect(runsOnlyLayout?.basis).toBe('runs');
  expect(buildSankeyLayout(
    { ...customStageSummary, modelStages: [{ ...customStageSummary.modelStages[1]!, sessions: 0, runs: 0 }] },
    'runs', false, 500, 240, { left: 100, right: 100, top: 10, bottom: 10 },
  )).toBeNull();
  const sessMetricLayout = buildSankeyLayout(summary, 'sessions', false, 500, 240, { left: 100, right: 100, top: 10, bottom: 10 });
  expect(sessMetricLayout?.basis).toBe('sessions');
});
