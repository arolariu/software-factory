import type { CostBucketId } from '../../shared/analytics.js';
import type { ApiDto } from '../../shared/api/schemas.js';

export type InsightsSummary = ApiDto<'insights'>;
export type InsightsRun = ApiDto<'insightsRuns'>['items'][number];
export type InsightsFilter = { model?: string; stage?: string; bucket?: CostBucketId };
export type ContributionLens = 'models' | 'stages' | 'buckets';
type ContributionAggregate =
  | InsightsSummary['models'][number]
  | InsightsSummary['stages'][number]
  | InsightsSummary['costBuckets'][number];

export interface ContributionRow {
  id: string;
  label: string;
  aggregate: ContributionAggregate;
  runs: number;
  measuredRuns: number | null;
  sessions: number | null;
  credits: number | null;
  averageCreditsPerRun: number | null;
  premiumRequests: number | null;
  unmeasuredRuns: number | null;
  unmeasuredSessions: number | null;
  ratio: number;
  filter: InsightsFilter;
  ariaLabel: string;
}

export interface MeasurementBreakdown {
  fullyMeasured: number;
  partlyMeasured: number;
  notMeasured: number;
}

export const stageNames: Record<string, string> = {
  planning: 'Planning',
  implementation: 'Implementation',
  review: 'Review',
  merge_conflict_solving: 'Merge-conflict solving',
  unknown: 'Unknown',
};

function formatNumber(n: number): string {
  return new Intl.NumberFormat('en-US', {
    maximumSignificantDigits: 12,
    roundingMode: 'floor',
    notation: n > 0 && (n < 0.000001 || n >= 1e15) ? 'scientific' : 'standard',
  }).format(n);
}

function formatCompactNumber(n: number): string {
  if (n !== 0 && (Math.abs(n) < 0.1 || n >= 1e15)) return formatNumber(n);
  return new Intl.NumberFormat('en-US', {
    maximumFractionDigits: 2,
    roundingMode: 'floor',
  }).format(n);
}

export function formatValue(n: number | null): string {
  if (n === null) return 'Not measured';
  const formatted = formatNumber(n);
  return `${Number(formatted.replaceAll(',', '')) === n ? '' : '≈ '}${formatted}`;
}

export function formatCredits(n: number | null, unmeasured: number | null): string {
  if (n === null) return 'Not measured';
  return unmeasured === null || unmeasured > 0 ? `≥ ${formatNumber(n)}` : formatValue(n);
}

export function formatValueCompact(n: number | null): string {
  if (n === null) return 'Not measured';
  const formatted = formatCompactNumber(n);
  return `${Number(formatted.replaceAll(',', '')) === n ? '' : '≈ '}${formatted}`;
}

export function formatCreditsCompact(n: number | null, unmeasured: number | null): string {
  if (n === null) return 'Not measured';
  return unmeasured === null || unmeasured > 0 ? `≥ ${formatCompactNumber(n)}` : formatValueCompact(n);
}

export function boundedRatio(value: number | null, total: number): number {
  if (value === null || !Number.isFinite(value) || value <= 0 ||
      !Number.isFinite(total) || total <= 0) return 0;
  const ratio = value / total;
  return Number.isFinite(ratio) ? Math.min(1, ratio) : 0;
}

export function measurementRatio(measured: number, total: number): number {
  return boundedRatio(measured, total);
}

export function measurementBreakdown(
  totalRuns: number,
  measuredRuns: number,
  unmeasuredRuns: number,
): MeasurementBreakdown {
  const validCount = (value: number, maximum: number) =>
    Math.min(maximum, Math.max(0, Number.isFinite(value) ? Math.floor(value) : 0));
  const total = validCount(totalRuns, Number.MAX_SAFE_INTEGER);
  const measured = validCount(measuredRuns, total);
  const unmeasured = validCount(unmeasuredRuns, total);
  const notMeasured = total - measured;
  const partlyMeasured = Math.min(measured, Math.max(0, unmeasured - notMeasured));
  return {
    fullyMeasured: measured - partlyMeasured,
    partlyMeasured,
    notMeasured,
  };
}

export function contributionRows(
  summary: InsightsSummary,
  lens: ContributionLens,
): ContributionRow[] {
  const total = summary.totals.credits ?? 0;
  if (lens === 'models') {
    return summary.models.map((aggregate) => ({
      id: `model:${aggregate.model}`,
      label: aggregate.model,
      aggregate,
      runs: aggregate.runs,
      measuredRuns: aggregate.measuredRuns,
      sessions: aggregate.sessions,
      credits: aggregate.credits,
      averageCreditsPerRun: aggregate.averageCreditsPerRun,
      premiumRequests: aggregate.premiumRequests,
      unmeasuredRuns: aggregate.unmeasuredRuns,
      unmeasuredSessions: aggregate.unmeasuredSessions,
      ratio: boundedRatio(aggregate.credits, total),
      filter: { model: aggregate.model },
      ariaLabel: `Drill into model ${aggregate.model}`,
    }));
  }
  if (lens === 'stages') {
    return summary.stages.map((aggregate) => {
      const label = stageNames[aggregate.stage] ?? aggregate.stage;
      return {
        id: `stage:${aggregate.stage}`,
        label,
        aggregate,
        runs: aggregate.runs,
        measuredRuns: aggregate.measuredRuns,
        sessions: aggregate.sessions,
        credits: aggregate.credits,
        averageCreditsPerRun: aggregate.averageCreditsPerRun,
        premiumRequests: aggregate.premiumRequests,
        unmeasuredRuns: aggregate.unmeasuredRuns,
        unmeasuredSessions: aggregate.unmeasuredSessions,
        ratio: boundedRatio(aggregate.credits, total),
        filter: { stage: aggregate.stage },
        ariaLabel: `Drill into stage ${label}`,
      };
    });
  }
  return summary.costBuckets.map((aggregate) => ({
    id: `bucket:${aggregate.id}`,
    label: aggregate.label,
    aggregate,
    runs: aggregate.runs,
    measuredRuns: null,
    sessions: null,
    credits: aggregate.credits,
    averageCreditsPerRun: null,
    premiumRequests: null,
    unmeasuredRuns: null,
    unmeasuredSessions: aggregate.credits > 0 ? null : 0,
    ratio: boundedRatio(aggregate.credits, total),
    filter: { bucket: aggregate.id },
    ariaLabel: `Drill into ${aggregate.label}`,
  }));
}
