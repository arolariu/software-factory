import { max } from 'd3-array';
import { sankey as d3Sankey, sankeyLinkHorizontal, type SankeyGraph, type SankeyLink, type SankeyNode } from 'd3-sankey';
import { scaleLinear } from 'd3-scale';
import { area as d3Area, curveMonotoneX, line as d3Line } from 'd3-shape';
import type { CostBucketId } from '../../shared/analytics.js';
import type { ApiDto } from '../../shared/api/schemas.js';

export type InsightsSummary = ApiDto<'insights'>;
export type InsightsRun = ApiDto<'insightsRuns'>['items'][number];
export type InsightsTimelineBucket = NonNullable<InsightsSummary['timeline']>[number];
export type InsightsRunPoint = NonNullable<InsightsSummary['distribution']>['runPoints'][number];
export type InsightsTopRun = NonNullable<InsightsSummary['topRuns']>[number];
export type InsightsWorkMode = NonNullable<ApiDto<'insightsRunsQuery'>['workMode']>;
export type InsightsRunState = NonNullable<ApiDto<'insightsRunsQuery'>['state']>;
export const insightsMetrics = ['credits', 'usd', 'sessions', 'runs'] as const;
export type InsightsMetric = (typeof insightsMetrics)[number];
export type ContributionLens = 'models' | 'stages' | 'buckets';

export interface InsightsFilter {
  model?: string;
  stage?: string;
  bucket?: CostBucketId;
  from?: string;
  to?: string;
  timeLabel?: string;
  workMode?: string;
  state?: string;
}

export interface HoverTarget {
  dim: 'stage' | 'model' | 'runtime' | 'day';
  value: string;
}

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
  sessionRatio: number;
  filter: InsightsFilter;
  ariaLabel: string;
  isUnknown: boolean;
}

export interface MeasurementBreakdown {
  fullyMeasured: number;
  partlyMeasured: number;
  notMeasured: number;
}

export interface AttributionSplit {
  knownCredits: number;
  unknownCredits: number;
  knownPercent: number;
  unknownPercent: number;
  hasUnknown: boolean;
  unknownUnmeasured: number;
}

export interface DeltaReadout {
  label: string;
  tone: 'up' | 'good' | 'flat';
}

export interface SankeyNodeData {
  id: string;
  dim: 'stage' | 'model';
  key: string;
  label: string;
  color: string;
  isUnknown: boolean;
  credits: number | null;
  sessions: number;
  runs: number;
  unmeasuredSessions: number;
}

export interface SankeyLinkData {
  source: string;
  target: string;
  value: number;
  stage: string;
  model: string;
  credits: number | null;
  sessions: number;
  runs: number;
  unmeasuredSessions: number;
  isUnknown: boolean;
}

export const stageNames: Record<string, string> = {
  planning: 'Planning',
  implementation: 'Implementation',
  review: 'Review',
  merge_conflict_solving: 'Merge-conflict solving',
  unknown: 'Unknown',
};

export const stageShortNames: Record<string, string> = {
  planning: 'Planning',
  implementation: 'Implementation',
  review: 'Review',
  merge_conflict_solving: 'Merge-conflict',
  unknown: 'Unknown',
};

export const stageColors: Record<string, string> = {
  planning: '#2f5fa7',
  implementation: '#413a9d',
  review: '#7c74d6',
  merge_conflict_solving: '#5a6a8a',
  unknown: '#8387a8',
};

export const runtimeNames: Record<string, string> = {
  github_managed: 'GitHub-managed',
  factory_managed: 'Factory-managed',
};

export const runtimeColors: Record<string, string> = {
  github_managed: '#413a9d',
  factory_managed: '#2f5fa7',
};

const modelPalette = ['#413a9d', '#2f5fa7', '#5a6a8a', '#2f7d4a', '#7c74d6'] as const;

export function modelColor(model: string, index = 0): string {
  if (model === 'Unknown') return '#7c74d6';
  return modelPalette[index % modelPalette.length] ?? '#413a9d';
}

export function outcomeTone(state: string): { label: string; color: string; pill: 'green' | 'blue' | 'slate' | 'amber' | 'red' } {
  if (state === 'completed') return { label: 'Completed', color: '#2f7d4a', pill: 'green' };
  if (state === 'ready_for_review') return { label: 'Ready for review', color: '#2f5fa7', pill: 'blue' };
  if (state === 'needs_attention' || state === 'awaiting_approval' || state === 'needs_auth' || state === 'needs_recovery') {
    const label = state === 'awaiting_approval' ? 'Awaiting approval'
      : state === 'needs_auth' ? 'Needs auth'
        : state === 'needs_recovery' ? 'Needs recovery' : 'Needs attention';
    return { label, color: '#c27a1a', pill: 'amber' };
  }
  if (state === 'failed' || state === 'rejected') {
    return { label: state === 'failed' ? 'Failed' : 'Rejected', color: '#bc2634', pill: 'red' };
  }
  return { label: state.replaceAll('_', ' '), color: '#6c7390', pill: 'slate' };
}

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

export function formatMetricCompact(
  metric: InsightsMetric,
  values: { credits: number | null; sessions: number; runs: number; unmeasuredSessions: number | null },
): string {
  if (metric === 'runs') return String(values.runs);
  if (metric === 'sessions') return String(values.sessions);
  if (values.credits === null) return 'Not measured';
  const prefix = values.unmeasuredSessions === null || values.unmeasuredSessions > 0 ? '≥ ' : '';
  if (metric === 'usd') {
    return `${prefix}$${formatCompactNumber(values.credits * 0.01)}`;
  }
  return formatCreditsCompact(values.credits, values.unmeasuredSessions);
}

export function metricNumericValue(
  metric: InsightsMetric,
  values: { credits: number | null; sessions: number; runs: number },
): number {
  if (metric === 'runs') return values.runs;
  if (metric === 'sessions') return values.sessions;
  if (metric === 'usd') return (values.credits ?? 0) * 0.01;
  return values.credits ?? 0;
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

export function attributionSplit(summary: InsightsSummary): AttributionSplit {
  let knownCredits = 0;
  let unknownCredits = 0;
  let hasUnknown = false;
  let unknownUnmeasured = 0;
  for (const row of summary.models) {
    if (row.model === 'Unknown') {
      hasUnknown = true;
      unknownCredits += row.credits ?? 0;
      unknownUnmeasured += row.unmeasuredSessions;
    } else {
      knownCredits += row.credits ?? 0;
    }
  }
  const total = knownCredits + unknownCredits;
  return {
    knownCredits,
    unknownCredits,
    knownPercent: total > 0 ? (knownCredits / total) * 100 : 0,
    unknownPercent: total > 0 ? (unknownCredits / total) * 100 : 0,
    hasUnknown,
    unknownUnmeasured,
  };
}

export function periodDelta(current: number | null, prior: number | null | undefined, lowerIsBetter = false): DeltaReadout | null {
  if (current === null || prior === null || prior === undefined || !Number.isFinite(current) || !Number.isFinite(prior)) {
    return null;
  }
  if (prior === 0) {
    if (current === 0) return { label: '0% vs prev', tone: 'flat' };
    return { label: 'New vs prev', tone: 'up' };
  }
  const pct = ((current - prior) / prior) * 100;
  if (!Number.isFinite(pct) || Math.abs(pct) < 0.5) return { label: '0% vs prev', tone: 'flat' };
  const sign = pct > 0 ? '+' : '';
  const rounded = Math.abs(pct) >= 100 ? Math.round(pct) : Math.round(pct * 10) / 10;
  const tone = lowerIsBetter ? (pct < 0 ? 'good' : 'up') : (pct > 0 ? 'good' : 'flat');
  return { label: `${sign}${rounded}% vs prev`, tone };
}

export interface SparklineGeometry {
  line: string;
  area: string;
  points: Array<{ x: number; y: number; value: number; index: number }>;
}

export function sparklinePaths(values: readonly number[], width = 140, height = 22): SparklineGeometry | null {
  if (values.length < 2) return null;
  const peak = max(values) ?? 0;
  if (peak <= 0) return null;
  const x = scaleLinear().domain([0, values.length - 1]).range([2, width - 2]);
  const y = scaleLinear().domain([0, peak]).range([height - 2, 2]);
  const lineGen = d3Line<number>()
    .x((_, idx) => x(idx))
    .y((d) => y(d))
    .curve(curveMonotoneX);
  const areaGen = d3Area<number>()
    .x((_, idx) => x(idx))
    .y0(height)
    .y1((d) => y(d))
    .curve(curveMonotoneX);
  const line = lineGen([...values]);
  const area = areaGen([...values]);
  if (!line || !area) return null;
  const points = values.map((value, index) => ({ x: x(index), y: y(value), value, index }));
  return { line, area, points };
}

export function linearTrendValues(values: readonly number[]): number[] {
  const n = values.length;
  if (n < 2) return [];
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    const v = Number.isFinite(values[i]) ? values[i]! : 0;
    sumX += i;
    sumY += v;
    sumXY += i * v;
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return [];
  const slope = (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;
  return Array.from({ length: n }, (_, i) => Math.max(0, intercept + slope * i));
}

export function hasActiveFilters(filter: InsightsFilter | null): boolean {
  if (!filter) return false;
  return Boolean(
    filter.model || filter.stage || filter.bucket || filter.from || filter.to || filter.workMode || filter.state,
  );
}

export function contributionRows(
  summary: InsightsSummary,
  lens: ContributionLens,
  excludeUnknown = false,
): ContributionRow[] {
  const totalSessions = summary.totals.sessions;
  if (lens === 'models') {
    const models = excludeUnknown ? summary.models.filter((row) => row.model !== 'Unknown') : summary.models;
    const total = excludeUnknown
      ? models.reduce((sum, row) => sum + (row.credits ?? 0), 0)
      : (summary.totals.credits ?? 0);
    const sessionsDenom = excludeUnknown
      ? models.reduce((sum, row) => sum + row.sessions, 0)
      : totalSessions;
    return models.map((aggregate) => ({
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
      sessionRatio: boundedRatio(aggregate.sessions, sessionsDenom),
      filter: { model: aggregate.model },
      ariaLabel: `Drill into model ${aggregate.model}`,
      isUnknown: aggregate.model === 'Unknown',
    }));
  }
  if (lens === 'stages') {
    if (excludeUnknown) {
      const knownByStage = new Map<string, {
        runs: number; measuredRuns: number; sessions: number; credits: number | null;
        premiumRequests: number | null; unmeasuredRuns: number; unmeasuredSessions: number;
      }>();
      for (const row of summary.modelStages) {
        if (row.model === 'Unknown') continue;
        const entry = knownByStage.get(row.stage) ?? {
          runs: 0, measuredRuns: 0, sessions: 0, credits: null,
          premiumRequests: null, unmeasuredRuns: 0, unmeasuredSessions: 0,
        };
        entry.runs += row.runs;
        entry.measuredRuns += row.measuredRuns;
        entry.sessions += row.sessions;
        if (row.credits !== null) entry.credits = (entry.credits ?? 0) + row.credits;
        if (row.premiumRequests !== null) entry.premiumRequests = (entry.premiumRequests ?? 0) + row.premiumRequests;
        entry.unmeasuredRuns += row.unmeasuredRuns;
        entry.unmeasuredSessions += row.unmeasuredSessions;
        knownByStage.set(row.stage, entry);
      }
      const total = [...knownByStage.values()].reduce((sum, v) => sum + (v.credits ?? 0), 0);
      const sessSum = [...knownByStage.values()].reduce((sum, v) => sum + v.sessions, 0);
      return summary.stages
        .filter((s) => knownByStage.has(s.stage))
        .map((aggregate) => {
          const entry = knownByStage.get(aggregate.stage)!;
          const label = stageNames[aggregate.stage] ?? aggregate.stage;
          const avg = entry.measuredRuns > 0 && entry.credits !== null ? entry.credits / entry.measuredRuns : null;
          return {
            id: `stage:${aggregate.stage}`,
            label,
            aggregate,
            runs: entry.runs,
            measuredRuns: entry.measuredRuns,
            sessions: entry.sessions,
            credits: entry.credits,
            averageCreditsPerRun: avg,
            premiumRequests: entry.premiumRequests,
            unmeasuredRuns: entry.unmeasuredRuns,
            unmeasuredSessions: entry.unmeasuredSessions,
            ratio: boundedRatio(entry.credits, total),
            sessionRatio: boundedRatio(entry.sessions, sessSum),
            filter: { stage: aggregate.stage },
            ariaLabel: `Drill into stage ${label}`,
            isUnknown: aggregate.stage === 'unknown',
          };
        });
    }
    const total = summary.totals.credits ?? 0;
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
        sessionRatio: boundedRatio(aggregate.sessions, totalSessions),
        filter: { stage: aggregate.stage },
        ariaLabel: `Drill into stage ${label}`,
        isUnknown: aggregate.stage === 'unknown',
      };
    });
  }
  const total = summary.totals.credits ?? 0;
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
    unmeasuredSessions: aggregate.runs > 0 ? null : 0,
    ratio: boundedRatio(aggregate.credits, total),
    sessionRatio: 0,
    filter: { bucket: aggregate.id },
    ariaLabel: `Drill into ${aggregate.label}`,
    isUnknown: false,
  }));
}

export interface ComputedSankey {
  nodes: Array<SankeyNode<SankeyNodeData, SankeyLinkData>>;
  links: Array<SankeyLink<SankeyNodeData, SankeyLinkData> & { path: string }>;
  basis: 'credits' | 'sessions' | 'runs';
}

export function buildSankeyLayout(
  summary: InsightsSummary,
  metric: InsightsMetric,
  excludeUnknown: boolean,
  width: number,
  height: number,
  margin: { left: number; right: number; top: number; bottom: number },
): ComputedSankey | null {
  const rows = summary.modelStages.filter((row) => !excludeUnknown || row.model !== 'Unknown');
  if (rows.length === 0) return null;

  const hasMeasuredCredits = rows.some((row) => (row.credits ?? 0) > 0);
  const basis: 'credits' | 'sessions' | 'runs' = metric === 'runs'
    ? 'runs'
    : metric === 'sessions'
      ? 'sessions'
      : hasMeasuredCredits
        ? 'credits'
        : rows.some((row) => row.sessions > 0) ? 'sessions' : 'runs';

  const weightOf = (row: InsightsSummary['modelStages'][number]) =>
    basis === 'credits' ? (row.credits ?? 0) : basis === 'sessions' ? row.sessions : row.runs;

  const positive = rows.filter((row) => weightOf(row) > 0);
  if (positive.length === 0) return null;

  const stageTotals = new Map<string, { credits: number | null; sessions: number; runs: number; unmeasuredSessions: number }>();
  const modelTotals = new Map<string, { credits: number | null; sessions: number; runs: number; unmeasuredSessions: number }>();
  for (const row of positive) {
    const st = stageTotals.get(row.stage) ?? { credits: null, sessions: 0, runs: 0, unmeasuredSessions: 0 };
    if (row.credits !== null) st.credits = (st.credits ?? 0) + row.credits;
    st.sessions += row.sessions;
    st.runs += row.runs;
    st.unmeasuredSessions += row.unmeasuredSessions;
    stageTotals.set(row.stage, st);

    const md = modelTotals.get(row.model) ?? { credits: null, sessions: 0, runs: 0, unmeasuredSessions: 0 };
    if (row.credits !== null) md.credits = (md.credits ?? 0) + row.credits;
    md.sessions += row.sessions;
    md.runs += row.runs;
    md.unmeasuredSessions += row.unmeasuredSessions;
    modelTotals.set(row.model, md);
  }

  const stageOrder = ['planning', 'implementation', 'review', 'merge_conflict_solving', 'unknown'];
  const stageKeys = [...stageTotals.keys()].sort((a, b) => stageOrder.indexOf(a) - stageOrder.indexOf(b));
  const modelKeys = [...modelTotals.keys()].sort((a, b) => a.localeCompare(b));

  const nodes: SankeyNodeData[] = [
    ...stageKeys.map((stage) => {
      const tot = stageTotals.get(stage)!;
      return {
        id: `stage:${stage}`,
        dim: 'stage' as const,
        key: stage,
        label: stageShortNames[stage] ?? stage,
        color: stageColors[stage] ?? '#5a6a8a',
        isUnknown: stage === 'unknown',
        ...tot,
      };
    }),
    ...modelKeys.map((model, index) => {
      const tot = modelTotals.get(model)!;
      return {
        id: `model:${model}`,
        dim: 'model' as const,
        key: model,
        label: model,
        color: modelColor(model, index),
        isUnknown: model === 'Unknown',
        ...tot,
      };
    }),
  ];

  const links: SankeyLinkData[] = positive.map((row) => ({
    source: `stage:${row.stage}`,
    target: `model:${row.model}`,
    value: weightOf(row),
    stage: row.stage,
    model: row.model,
    credits: row.credits,
    sessions: row.sessions,
    runs: row.runs,
    unmeasuredSessions: row.unmeasuredSessions,
    isUnknown: row.model === 'Unknown' || row.unmeasuredSessions > 0,
  }));

  const layout = d3Sankey<SankeyNodeData, SankeyLinkData>()
    .nodeId((node) => node.id)
    .nodeWidth(14)
    .nodePadding(12)
    .nodeSort(null)
    .extent([[margin.left, margin.top], [width - margin.right, height - margin.bottom]]);

  const graph: SankeyGraph<SankeyNodeData, SankeyLinkData> = layout({
    nodes: nodes.map((n) => ({ ...n })),
    links: links.map((l) => ({ ...l })),
  });
  const pathGen = sankeyLinkHorizontal<SankeyNodeData, SankeyLinkData>();

  return {
    nodes: graph.nodes,
    links: graph.links.map((link) => ({ ...link, path: pathGen(link) ?? '' })),
    basis,
  };
}
