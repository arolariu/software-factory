import { analyticsTimeWindowSpecs, costBucketFor, costBuckets, insightsStages, insightsTimeBucketIndex,
  insightsTimeBuckets, modelProvider, type AnalyticsTimeRange, type InsightsStage } from '../../shared/analytics.js';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { InsightsMaterial, InsightsPosition, RunStore } from '../slices/runs/store/store.js';
import { workModes, type RunState, type SessionRecord, type SessionUsage, type WorkMode } from '../slices/runs/types.js';
import { durableUsage } from '../slices/runs/usage.js';

type Aggregate = ApiDto<'insights'>['totals'];
type BucketRows = ApiDto<'insights'>['costBuckets'];
type TimelineBucket = NonNullable<ApiDto<'insights'>['timeline']>[number];
type RunPoint = NonNullable<ApiDto<'insights'>['distribution']>['runPoints'][number];
type TopRun = NonNullable<ApiDto<'insights'>['topRuns']>[number];
type Run = ApiDto<'insightsRuns'>['items'][number];
type Allocation = { sessionId: string; model: string; stage: InsightsStage; credits: number | null;
  premiumRequests: number | null; unmeasured: boolean; at: number };
export type InsightsRun = { run: Omit<Run, 'selection'>; allocations: readonly Allocation[]; position: InsightsPosition };
type Local = { sessions: Set<string>; unmeasured: Set<string>; credits: number | null; premiumRequests: number | null };
type SliceRollup = { runs: number; measuredRuns: number; sessions: number; credits: number | null; unmeasuredSessions: number };

const MAX_RUN_POINTS = 200;
const MAX_TOP_RUNS = 10;

const stages: Partial<Record<SessionRecord['role'], InsightsStage>> = {
  planner: 'planning', implementer: 'implementation', reviewer: 'review', resolver: 'merge_conflict_solving',
};
const add = (a: number | null, b: number | null): number | null => b === null ? a : (a ?? 0) + b;
const modelName = (model: string | null | undefined): string => {
  const name = model?.trim();
  return !name || name.toLowerCase() === 'auto' ? 'Unknown' : name;
};
const sessionModel = (session: SessionRecord): string =>
  session.workMode === 'github_managed' && session.role !== 'planner' && session.modelSource !== 'provider'
    ? 'Unknown' : modelName(session.model);
const empty = (): Aggregate => ({ runs: 0, measuredRuns: 0, sessions: 0, credits: null,
  averageCreditsPerRun: null, premiumRequests: null, unmeasuredRuns: 0, unmeasuredSessions: 0 });
const local = (): Local => ({ sessions: new Set(), unmeasured: new Set(), credits: null, premiumRequests: null });
const emptySlice = (): SliceRollup => ({ runs: 0, measuredRuns: 0, sessions: 0, credits: null, unmeasuredSessions: 0 });

function addAllocation(target: Local, row: Allocation): void {
  target.sessions.add(row.sessionId);
  if (row.unmeasured) target.unmeasured.add(row.sessionId);
  target.credits = add(target.credits, row.credits);
  target.premiumRequests = add(target.premiumRequests, row.premiumRequests);
}

function addStage(groups: Map<InsightsStage, Local>, row: Allocation) {
  if (!groups.has(row.stage)) groups.set(row.stage, local());
  addAllocation(groups.get(row.stage)!, row);
}

function mergeStages(target: Map<InsightsStage, Aggregate>, groups: Map<InsightsStage, Local>) {
  for (const [stage, value] of groups) {
    if (!target.has(stage)) target.set(stage, empty());
    merge(target.get(stage)!, value);
  }
}

function stageAggregates(groups: Map<InsightsStage, Aggregate>) {
  return [...groups].sort(([a], [b]) => insightsStages.indexOf(a) - insightsStages.indexOf(b))
    .map(([stage, value]) => ({ stage, ...value }));
}

const contribution = (value: Local) => ({
  credits: value.credits, sessions: value.sessions.size, unmeasuredSessions: value.unmeasured.size,
});

export function selectedUsage(rows: InsightsRun['allocations'], filter: ApiDto<'insightsRunsQuery'>): Run['selection'] | null {
  const from = filter.from === undefined ? -Infinity : Date.parse(filter.from);
  const to = filter.to === undefined ? Infinity : Date.parse(filter.to);
  const result = local();
  const groups = new Map<string, { model: string; stage: InsightsStage; value: Local }>();
  for (const row of rows) {
    if ((filter.excludeUnknown === '1' && row.model === 'Unknown') ||
        (filter.provider !== undefined && modelProvider(row.model) !== filter.provider) ||
        (filter.model !== undefined && row.model !== filter.model) ||
        (filter.stage !== undefined && row.stage !== filter.stage) || row.at < from || row.at > to) continue;
    addAllocation(result, row);
    const key = JSON.stringify([row.model, row.stage]);
    if (!groups.has(key)) groups.set(key, { model: row.model, stage: row.stage, value: local() });
    addAllocation(groups.get(key)!.value, row);
  }
  if (!result.sessions.size) return null;
  return {
    ...contribution(result),
    byModelStage: [...groups.values()].map(({ model, stage, value }) => ({ model, stage, ...contribution(value) })),
  };
}

function merge(target: Aggregate, row: Local): void {
  target.runs += 1;
  target.sessions += row.sessions.size;
  target.unmeasuredSessions += row.unmeasured.size;
  if (row.unmeasured.size > 0) target.unmeasuredRuns += 1;
  if (row.credits !== null) target.measuredRuns += 1;
  target.credits = add(target.credits, row.credits);
  target.premiumRequests = add(target.premiumRequests, row.premiumRequests);
  target.averageCreditsPerRun = target.measuredRuns === 0 ? null : target.credits! / target.measuredRuns;
}

function mergeSlice(target: SliceRollup, row: Local): void {
  target.runs += 1;
  if (row.credits !== null) target.measuredRuns += 1;
  target.sessions += row.sessions.size;
  target.unmeasuredSessions += row.unmeasured.size;
  target.credits = add(target.credits, row.credits);
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  if (p === 0.5 && sorted.length % 2 === 0) {
    const mid = sorted.length / 2;
    return (sorted[mid - 1]! + sorted[mid]!) / 2;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index]!;
}

function allocations(material: InsightsMaterial, rows: ReturnType<typeof durableUsage>, start: number, end: number): Allocation[] {
  const present = new Set(rows.map(({ session }) => session.id));
  const result: Allocation[] = [];
  const sessionAt = (session: SessionRecord) => session.observedAt ?? session.updatedAt;
  const inWindow = (session: SessionRecord) => {
    const at = sessionAt(session);
    return at >= start && at <= end;
  };
  const sourcesInWindow = new Map<string, boolean>();
  for (const { session, sourceId } of rows) {
    sourcesInWindow.set(sourceId, (sourcesInWindow.get(sourceId) ?? true) && inWindow(session));
  }
  const sourcesBySession = new Map<string, Set<string>>();
  for (const { session, sourceId } of rows) {
    if (!sourcesBySession.has(session.id)) sourcesBySession.set(session.id, new Set());
    sourcesBySession.get(session.id)!.add(sourceId);
  }
  for (const row of rows) {
    const { session, usage, aggregateUsage, checkpoint, sourceId } = row;
    if (!inWindow(session)) continue;
    const at = sessionAt(session);
    const model = sourcesBySession.get(session.id)!.size > 1 ||
      (checkpoint && checkpoint.sourceId !== session.sessionId)
      ? 'Unknown' : sessionModel(session);
    const stage = checkpoint
      ? (insightsStages.includes(checkpoint.stage) ? checkpoint.stage : 'unknown')
      : (stages[session.role] ?? 'unknown');
    const base = (value: SessionUsage | null, unit: keyof SessionUsage) => value?.[unit] ?? null;
    const total = sourcesInWindow.get(sourceId) ? aggregateUsage : usage;
    result.push({ sessionId: session.id, model, stage, credits: base(usage, 'aiCredits'),
      premiumRequests: base(usage, 'premiumRequests'), unmeasured: base(usage, 'aiCredits') === null, at });
    const remainder = (unit: keyof SessionUsage) => {
      const value = base(total, unit);
      if (value === null) return null;
      const known = base(usage, unit);
      return known === null ? value : value > known ? value - known : null;
    };
    const credits = remainder('aiCredits');
    const premiumRequests = remainder('premiumRequests');
    if (credits !== null || premiumRequests !== null) {
      result.push({ sessionId: session.id, model: 'Unknown', stage: 'unknown', credits, premiumRequests,
        unmeasured: base(usage, 'aiCredits') === null, at });
    }
  }
  for (const session of material.sessions) {
    if (!present.has(session.id) && inWindow(session)) {
      result.push({ sessionId: session.id, model: sessionModel(session), stage: stages[session.role] ?? 'unknown',
        credits: null, premiumRequests: null, unmeasured: true, at: sessionAt(session) });
    }
  }
  return result;
}

export function summarizeInsights(store: Pick<RunStore, 'insightsMaterials'>, scope: {
  requesterId: string; connectionIds: readonly string[]; repoId?: string; range: AnalyticsTimeRange; now: number; after?: InsightsPosition;
}, visit?: (run: InsightsRun) => unknown): Omit<ApiDto<'insights'>, 'range' | 'repositories' | 'unchecked' | 'priorTotals'> {
  const start = scope.now - analyticsTimeWindowSpecs[scope.range].windowMs;
  const totals = empty();
  const models = new Map<string, Aggregate>();
  const stagesMap = new Map<InsightsStage, Aggregate>();
  const attributedStages = new Map<InsightsStage, Aggregate>();
  const matrix = new Map<string, { model: string; stage: InsightsStage; value: Aggregate }>();
  const buckets: BucketRows = [
    { ...costBuckets[0], runs: 0, credits: 0 }, { ...costBuckets[1], runs: 0, credits: 0 },
    { ...costBuckets[2], runs: 0, credits: 0 }, { ...costBuckets[3], runs: 0, credits: 0 },
  ];
  const collectRich = visit === undefined;
  const timeSpecs = collectRich ? insightsTimeBuckets(scope.range, scope.now) : [];
  const timelineAcc = timeSpecs.map((spec) => ({
    spec,
    total: emptySlice(),
    byStage: new Map<InsightsStage, SliceRollup>(),
    byModel: new Map<string, SliceRollup>(),
    byRuntime: new Map<WorkMode, SliceRollup>(),
  }));
  const measuredRunCredits: number[] = [];
  const runPoints: RunPoint[] = [];
  const topRuns: TopRun[] = [];
  const repoMap = new Map<string, { repoId: string; repoName: string; value: SliceRollup }>();
  const runtimeMap = new Map<WorkMode, SliceRollup>();
  const outcomeMap = new Map<RunState, { runs: number; credits: number | null; unmeasuredSessions: number }>();

  for (const material of store.insightsMaterials({ requesterId: scope.requesterId, connectionIds: scope.connectionIds,
    ...(scope.repoId !== undefined && { repoId: scope.repoId }), ...(scope.after && { after: scope.after }), start, end: scope.now })) {
    const usage = durableUsage(material.sessions, material.costs);
    const rows = allocations(material, usage, start, scope.now);
    if (rows.length === 0) continue;
    const total = local();
    const modelRows = new Map<string, Local>();
    const stageRows = new Map<InsightsStage, Local>();
    const attributedRows = new Map<InsightsStage, Local>();
    const matrixRows = new Map<string, { model: string; stage: InsightsStage; value: Local }>();
    const bucketLocals = collectRich ? new Map<number, {
      total: Local; byStage: Map<InsightsStage, Local>; byModel: Map<string, Local>;
    }>() : null;

    for (const row of rows) {
      addAllocation(total, row);
      if (!modelRows.has(row.model)) modelRows.set(row.model, local());
      const key = JSON.stringify([row.model, row.stage]);
      if (!matrixRows.has(key)) matrixRows.set(key, { model: row.model, stage: row.stage, value: local() });
      addAllocation(modelRows.get(row.model)!, row);
      addStage(stageRows, row);
      // One run can use several known models at a stage. Count its membership before merging runs.
      if (collectRich && row.model !== 'Unknown') addStage(attributedRows, row);
      addAllocation(matrixRows.get(key)!.value, row);

      if (bucketLocals) {
        const idx = insightsTimeBucketIndex(row.at, scope.range, scope.now);
        if (idx >= 0) {
          let entry = bucketLocals.get(idx);
          if (!entry) {
            entry = { total: local(), byStage: new Map(), byModel: new Map() };
            bucketLocals.set(idx, entry);
          }
          addAllocation(entry.total, row);
          addStage(entry.byStage, row);
          if (!entry.byModel.has(row.model)) entry.byModel.set(row.model, local());
          addAllocation(entry.byModel.get(row.model)!, row);
        }
      }
    }

    merge(totals, total);
    for (const [key, value] of modelRows) {
      if (!models.has(key)) models.set(key, empty());
      merge(models.get(key)!, value);
    }
    mergeStages(stagesMap, stageRows);
    mergeStages(attributedStages, attributedRows);
    for (const [key, row] of matrixRows) {
      if (!matrix.has(key)) matrix.set(key, { model: row.model, stage: row.stage, value: empty() });
      merge(matrix.get(key)!.value, row.value);
    }
    let runBucketId: (typeof costBuckets)[number]['id'] | null = null;
    if (total.credits !== null) {
      const bucket = buckets.find(({ id }) => id === costBucketFor(total.credits!).id)!;
      bucket.runs += 1;
      bucket.credits += total.credits;
      runBucketId = bucket.id;
    }

    const run = material.run;
    const repoName = `${run.repoOwner}/${run.repoName}`;
    const updatedAtIso = new Date(run.updatedAt).toISOString();
    const stageCredits = [...stageRows]
      .sort(([a], [b]) => insightsStages.indexOf(a) - insightsStages.indexOf(b))
      .map(([stage, value]) => ({
        stage, credits: value.credits, sessions: value.sessions.size, unmeasuredSessions: value.unmeasured.size,
      }));

    if (collectRich) {
      for (const [idx, entry] of bucketLocals!) {
        const target = timelineAcc[idx]!;
        mergeSlice(target.total, entry.total);
        for (const [stage, value] of entry.byStage) {
          if (!target.byStage.has(stage)) target.byStage.set(stage, emptySlice());
          mergeSlice(target.byStage.get(stage)!, value);
        }
        for (const [model, value] of entry.byModel) {
          if (!target.byModel.has(model)) target.byModel.set(model, emptySlice());
          mergeSlice(target.byModel.get(model)!, value);
        }
        if (!target.byRuntime.has(run.workMode)) target.byRuntime.set(run.workMode, emptySlice());
        mergeSlice(target.byRuntime.get(run.workMode)!, entry.total);
      }

      if (total.credits !== null && runBucketId !== null) {
        measuredRunCredits.push(total.credits);
        runPoints.push({
          runId: run.id, workItemKey: run.workItemKey, title: run.title, repoId: run.repoId, repoName,
          state: run.state, workMode: run.workMode, credits: total.credits, sessions: total.sessions.size,
          unmeasuredSessions: total.unmeasured.size, bucketId: runBucketId, updatedAt: updatedAtIso,
        });
      }

      topRuns.push({
        runId: run.id, repoId: run.repoId, repoName, workItemKey: run.workItemKey, title: run.title,
        issueUrl: run.issueUrl, state: run.state, workMode: run.workMode, credits: total.credits,
        sessions: total.sessions.size, unmeasuredSessions: total.unmeasured.size, updatedAt: updatedAtIso,
        stageCredits,
      });

      let repoEntry = repoMap.get(run.repoId);
      if (!repoEntry) {
        repoEntry = { repoId: run.repoId, repoName, value: emptySlice() };
        repoMap.set(run.repoId, repoEntry);
      }
      mergeSlice(repoEntry.value, total);

      if (!runtimeMap.has(run.workMode)) runtimeMap.set(run.workMode, emptySlice());
      mergeSlice(runtimeMap.get(run.workMode)!, total);

      let outcome = outcomeMap.get(run.state);
      if (!outcome) {
        outcome = { runs: 0, credits: null, unmeasuredSessions: 0 };
        outcomeMap.set(run.state, outcome);
      }
      outcome.runs += 1;
      outcome.credits = add(outcome.credits, total.credits);
      outcome.unmeasuredSessions += total.unmeasured.size;
    }

    if (visit) {
      const whole = local();
      for (const row of allocations(material, usage, -Infinity, Infinity)) addAllocation(whole, row);
      if (visit({ run: { runId: run.id, repoId: run.repoId, repoName,
        workItemKey: run.workItemKey, title: run.title, issueUrl: run.issueUrl, state: run.state,
        workMode: run.workMode, credits: total.credits, premiumRequests: total.premiumRequests,
        sessions: total.sessions.size, unmeasuredSessions: total.unmeasured.size,
        models: [...modelRows.keys()].sort(), stages: [...stageRows.keys()].sort(), updatedAt: updatedAtIso,
        stageCredits, wholeRun: contribution(whole) },
      allocations: rows, position: { connectionId: run.connectionId, repoId: run.repoId, id: run.id } }) === false) break;
    }
  }

  const base = {
    totals,
    models: [...models].sort(([a], [b]) => a.localeCompare(b)).map(([model, value]) => ({ model, ...value })),
    stages: stageAggregates(stagesMap),
    modelStages: [...matrix.values()].sort((a, b) => a.model.localeCompare(b.model) ||
      insightsStages.indexOf(a.stage) - insightsStages.indexOf(b.stage)).map(({ model, stage, value }) => ({ model, stage, ...value })),
    costBuckets: buckets,
  };

  if (!collectRich) return base;

  const timeline: TimelineBucket[] = timelineAcc.map(({ spec, total, byStage, byModel, byRuntime }) => ({
    id: spec.id,
    label: spec.label,
    shortLabel: spec.shortLabel,
    startAt: spec.startAt,
    endAt: spec.endAt,
    partial: spec.partial,
    runs: total.runs,
    measuredRuns: total.measuredRuns,
    sessions: total.sessions,
    credits: total.credits,
    unmeasuredSessions: total.unmeasuredSessions,
    byStage: [...byStage].sort(([a], [b]) => insightsStages.indexOf(a) - insightsStages.indexOf(b))
      .map(([stage, v]) => ({ stage, credits: v.credits, sessions: v.sessions, runs: v.runs, unmeasuredSessions: v.unmeasuredSessions })),
    byModel: [...byModel].sort(([a], [b]) => a.localeCompare(b))
      .map(([model, v]) => ({ model, credits: v.credits, sessions: v.sessions, runs: v.runs, unmeasuredSessions: v.unmeasuredSessions })),
    byRuntime: [...byRuntime].sort(([a], [b]) => workModes.indexOf(a) - workModes.indexOf(b))
      .map(([workMode, v]) => ({ workMode, credits: v.credits, sessions: v.sessions, runs: v.runs, unmeasuredSessions: v.unmeasuredSessions })),
  }));

  measuredRunCredits.sort((a, b) => a - b);
  runPoints.sort((a, b) => b.credits - a.credits || b.updatedAt.localeCompare(a.updatedAt) || a.runId.localeCompare(b.runId));
  topRuns.sort((a, b) => (b.credits ?? -1) - (a.credits ?? -1) || b.updatedAt.localeCompare(a.updatedAt) || a.runId.localeCompare(b.runId));

  return {
    ...base,
    attributedStages: stageAggregates(attributedStages),
    timeline,
    distribution: {
      medianCredits: percentile(measuredRunCredits, 0.5),
      p90Credits: percentile(measuredRunCredits, 0.9),
      runPoints: runPoints.slice(0, MAX_RUN_POINTS),
    },
    topRuns: topRuns.slice(0, MAX_TOP_RUNS),
    repoBreakdown: [...repoMap.values()]
      .sort((a, b) => (b.value.credits ?? -1) - (a.value.credits ?? -1) || b.value.runs - a.value.runs || a.repoName.localeCompare(b.repoName))
      .map(({ repoId, repoName, value }) => ({ repoId, repoName, ...value })),
    runtimes: [...runtimeMap]
      .sort(([a], [b]) => workModes.indexOf(a) - workModes.indexOf(b))
      .map(([workMode, value]) => ({ workMode, ...value })),
    outcomes: [...outcomeMap]
      .sort((a, b) => b[1].runs - a[1].runs || a[0].localeCompare(b[0]))
      .map(([state, value]) => ({ state, ...value })),
  };
}
