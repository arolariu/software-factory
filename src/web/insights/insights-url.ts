import {
  analyticsTimeWindowIds,
  costBucketIds,
  insightsStages,
  type AnalyticsTimeRange,
  type CostBucketId,
  type InsightsStage,
} from '../../shared/analytics.js';
import { opaqueIdSegment } from '../../shared/api/opaque-id.js';
import {
  insightsMetrics,
  type InsightsMetric,
  type InsightsRunState,
  type InsightsWorkMode,
} from './insights-view.js';

export const defaultInsightsUrlState = {
  range: '7d',
  metric: 'credits',
  excludeUnknown: false,
} as const satisfies InsightsUrlState;

export interface InsightsUrlState {
  range: AnalyticsTimeRange;
  metric: InsightsMetric;
  excludeUnknown: boolean;
  model?: string;
  stage?: InsightsStage;
  bucket?: CostBucketId;
  from?: string;
  to?: string;
  workMode?: InsightsWorkMode;
  state?: InsightsRunState;
  run?: string;
}

/**
 * Parameters owned by Insights. There is intentionally no `sort` key: the
 * current UI has no sort control, and `run` is the only client-side ordering
 * effect. Chart modes and pagination cursors are unrelated transient state.
 */
export const insightsUrlKeys = [
  'range',
  'metric',
  'excludeUnknown',
  'model',
  'stage',
  'bucket',
  'from',
  'to',
  'workMode',
  'state',
  'run',
] as const;

export const INSIGHTS_URL_KEYS = insightsUrlKeys;
export type InsightsUrlKey = (typeof insightsUrlKeys)[number];
type InsightsUrlCandidate = {
  [Key in keyof InsightsUrlState]?: InsightsUrlState[Key] | undefined;
};

const workModes = ['github_managed', 'factory_managed'] as const satisfies readonly InsightsWorkMode[];
const runStates = [
  'planning',
  'awaiting_approval',
  'filing',
  'working',
  'waiting_for_merge',
  'resolving_conflicts',
  'ready_for_review',
  'completed',
  'needs_attention',
  'needs_auth',
  'needs_recovery',
  'stopping',
  'rejected',
  'stopped',
  'failed',
] as const satisfies readonly InsightsRunState[];
const opaqueRunId = new RegExp(`^${opaqueIdSegment}$`);
const timestamp = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;
const maxModelLength = 128;

function enumValue<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return typeof value === 'string' ? values.find((candidate) => candidate === value) : undefined;
}

function uniqueValue(params: URLSearchParams, key: InsightsUrlKey): string | undefined {
  const values = params.getAll(key);
  return values.length === 1 ? values[0] : undefined;
}

function modelValue(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    Array.from(value).length <= maxModelLength ? value : undefined;
}

function runValue(value: unknown): string | undefined {
  return typeof value === 'string' && opaqueRunId.test(value) ? value : undefined;
}

function timestampValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = timestamp.exec(value);
  if (!match) return undefined;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return undefined;
  const canonical = new Date(milliseconds).toISOString();
  return canonical.slice(0, 19) === value.slice(0, 19) ? value : undefined;
}

function compareTimestamps(left: string, right: string): number {
  const leftSecond = left.slice(0, 19);
  const rightSecond = right.slice(0, 19);
  if (leftSecond < rightSecond) return -1;
  if (leftSecond > rightSecond) return 1;

  const leftFraction = left[19] === '.' ? left.slice(20, -1) : '';
  const rightFraction = right[19] === '.' ? right.slice(20, -1) : '';
  const fractionLength = Math.max(leftFraction.length, rightFraction.length);
  for (let index = 0; index < fractionLength; index += 1) {
    const leftDigit = leftFraction[index] ?? '0';
    const rightDigit = rightFraction[index] ?? '0';
    if (leftDigit < rightDigit) return -1;
    if (leftDigit > rightDigit) return 1;
  }
  return 0;
}

function timePair(
  fromValue: unknown,
  toValue: unknown,
): { from: string; to: string } | undefined {
  const from = timestampValue(fromValue);
  const to = timestampValue(toValue);
  if (from === undefined || to === undefined || compareTimestamps(from, to) > 0) return undefined;
  return { from, to };
}

function normalizeState(candidate: Readonly<InsightsUrlCandidate>): InsightsUrlState {
  const normalized: InsightsUrlState = {
    range: enumValue(candidate.range, analyticsTimeWindowIds) ?? defaultInsightsUrlState.range,
    metric: enumValue(candidate.metric, insightsMetrics) ?? defaultInsightsUrlState.metric,
    excludeUnknown: candidate.excludeUnknown === true,
  };
  const model = modelValue(candidate.model);
  const stage = enumValue(candidate.stage, insightsStages);
  const bucket = enumValue(candidate.bucket, costBucketIds);
  const time = timePair(candidate.from, candidate.to);
  const workMode = enumValue(candidate.workMode, workModes);
  const state = enumValue(candidate.state, runStates);
  const run = runValue(candidate.run);
  if (model !== undefined) normalized.model = model;
  if (stage !== undefined) normalized.stage = stage;
  if (bucket !== undefined) normalized.bucket = bucket;
  if (time !== undefined) {
    normalized.from = time.from;
    normalized.to = time.to;
  }
  if (workMode !== undefined) normalized.workMode = workMode;
  if (state !== undefined) normalized.state = state;
  if (run !== undefined) normalized.run = run;
  return normalized;
}

export function parseInsightsUrl(url: URL): InsightsUrlState {
  const { searchParams } = url;
  const from = uniqueValue(searchParams, 'from');
  const to = uniqueValue(searchParams, 'to');
  return normalizeState({
    range: enumValue(uniqueValue(searchParams, 'range'), analyticsTimeWindowIds),
    metric: enumValue(uniqueValue(searchParams, 'metric'), insightsMetrics),
    excludeUnknown: uniqueValue(searchParams, 'excludeUnknown') === '1',
    model: modelValue(uniqueValue(searchParams, 'model')),
    stage: enumValue(uniqueValue(searchParams, 'stage'), insightsStages),
    bucket: enumValue(uniqueValue(searchParams, 'bucket'), costBucketIds),
    from,
    to,
    workMode: enumValue(uniqueValue(searchParams, 'workMode'), workModes),
    state: enumValue(uniqueValue(searchParams, 'state'), runStates),
    run: runValue(uniqueValue(searchParams, 'run')),
  });
}

export function serializeInsightsUrl(
  current: URL,
  candidate: Readonly<Partial<InsightsUrlState>>,
): URL {
  const next = new URL(current.href);
  for (const key of insightsUrlKeys) next.searchParams.delete(key);

  const state = normalizeState(candidate);
  if (state.range !== defaultInsightsUrlState.range) next.searchParams.set('range', state.range);
  if (state.metric !== defaultInsightsUrlState.metric) next.searchParams.set('metric', state.metric);
  if (state.excludeUnknown) next.searchParams.set('excludeUnknown', '1');
  if (state.model !== undefined) next.searchParams.set('model', state.model);
  if (state.stage !== undefined) next.searchParams.set('stage', state.stage);
  if (state.bucket !== undefined) next.searchParams.set('bucket', state.bucket);
  if (state.from !== undefined && state.to !== undefined) {
    next.searchParams.set('from', state.from);
    next.searchParams.set('to', state.to);
  }
  if (state.workMode !== undefined) next.searchParams.set('workMode', state.workMode);
  if (state.state !== undefined) next.searchParams.set('state', state.state);
  if (state.run !== undefined) next.searchParams.set('run', state.run);
  return next;
}
