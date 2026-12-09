import { analyticsTimeWindowSpecs, costBucketFor, costBuckets, insightsStages,
  type AnalyticsTimeRange, type InsightsStage } from '../../shared/analytics.js';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { InsightsMaterial, InsightsPosition, RunStore } from '../persistence/run-store.js';
import type { SessionRecord, SessionUsage } from './types.js';
import { durableUsage } from './usage.js';

type Aggregate = ApiDto<'insights'>['totals'];
type BucketRows = ApiDto<'insights'>['costBuckets'];
type Run = ApiDto<'insightsRuns'>['items'][number];
type Allocation = { sessionId: string; model: string; stage: InsightsStage; credits: number | null;
  premiumRequests: number | null; unmeasured: boolean };
export type InsightsRun = { run: Run; allocations: readonly Allocation[]; position: InsightsPosition };
type Local = { sessions: Set<string>; unmeasured: Set<string>; credits: number | null; premiumRequests: number | null };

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

function addAllocation(target: Local, row: Allocation): void {
  target.sessions.add(row.sessionId);
  if (row.unmeasured) target.unmeasured.add(row.sessionId);
  target.credits = add(target.credits, row.credits);
  target.premiumRequests = add(target.premiumRequests, row.premiumRequests);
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

function allocations(material: InsightsMaterial, start: number, end: number): Allocation[] {
  const rows = durableUsage(material.sessions, material.costs);
  const present = new Set(rows.map(({ session }) => session.id));
  const result: Allocation[] = [];
  const inWindow = (session: SessionRecord) => {
    const at = session.observedAt ?? session.updatedAt;
    return at >= start && at <= end;
  };
  const sourcesInWindow = new Map<string, boolean>();
  for (const { session, checkpoint } of rows) {
    const source = checkpoint?.sourceId ?? session.sessionId;
    if (source !== null) sourcesInWindow.set(source, (sourcesInWindow.get(source) ?? true) && inWindow(session));
  }
  const sourcesBySession = new Map<string, Set<string>>();
  for (const { session, checkpoint } of rows) {
    const source = checkpoint?.sourceId ?? session.sessionId;
    if (source !== null) {
      if (!sourcesBySession.has(session.id)) sourcesBySession.set(session.id, new Set());
      sourcesBySession.get(session.id)!.add(source);
    }
  }
  for (const row of rows) {
    const { session, usage, aggregateUsage, checkpoint } = row;
    if (!inWindow(session)) continue;
    const source = checkpoint?.sourceId ?? session.sessionId;
    const model = (sourcesBySession.get(session.id)?.size ?? 0) > 1 ||
      (checkpoint && checkpoint.sourceId !== session.sessionId)
      ? 'Unknown' : sessionModel(session);
    const stage = checkpoint
      ? (insightsStages.includes(checkpoint.stage) ? checkpoint.stage : 'unknown')
      : (stages[session.role] ?? 'unknown');
    const base = (value: SessionUsage | null, unit: keyof SessionUsage) => value?.[unit] ?? null;
    const total = source !== null && sourcesInWindow.get(source) ? aggregateUsage : usage;
    result.push({ sessionId: session.id, model, stage, credits: base(usage, 'aiCredits'),
      premiumRequests: base(usage, 'premiumRequests'), unmeasured: base(usage, 'aiCredits') === null });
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
        unmeasured: base(usage, 'aiCredits') === null });
    }
  }
  for (const session of material.sessions) {
    if (!present.has(session.id) && inWindow(session)) {
      result.push({ sessionId: session.id, model: sessionModel(session), stage: stages[session.role] ?? 'unknown',
        credits: null, premiumRequests: null, unmeasured: true });
    }
  }
  return result;
}

export function summarizeInsights(store: Pick<RunStore, 'insightsMaterials'>, scope: {
  requesterId: string; connectionIds: readonly string[]; repoId?: string; range: AnalyticsTimeRange; now: number; after?: InsightsPosition;
}, visit?: (run: InsightsRun) => unknown): Omit<ApiDto<'insights'>, 'range' | 'repositories' | 'unchecked'> {
  const start = scope.now - analyticsTimeWindowSpecs[scope.range].windowMs;
  const totals = empty();
  const models = new Map<string, Aggregate>();
  const stagesMap = new Map<InsightsStage, Aggregate>();
  const matrix = new Map<string, { model: string; stage: InsightsStage; value: Aggregate }>();
  const buckets: BucketRows = [
    { ...costBuckets[0], runs: 0, credits: 0 }, { ...costBuckets[1], runs: 0, credits: 0 },
    { ...costBuckets[2], runs: 0, credits: 0 }, { ...costBuckets[3], runs: 0, credits: 0 },
  ];
  for (const material of store.insightsMaterials({ requesterId: scope.requesterId, connectionIds: scope.connectionIds,
    ...(scope.repoId !== undefined && { repoId: scope.repoId }), ...(scope.after && { after: scope.after }), start, end: scope.now })) {
    const rows = allocations(material, start, scope.now);
    if (rows.length === 0) continue;
    const total = local();
    const modelRows = new Map<string, Local>();
    const stageRows = new Map<InsightsStage, Local>();
    const matrixRows = new Map<string, { model: string; stage: InsightsStage; value: Local }>();
    for (const row of rows) {
      addAllocation(total, row);
      if (!modelRows.has(row.model)) modelRows.set(row.model, local());
      if (!stageRows.has(row.stage)) stageRows.set(row.stage, local());
      const key = JSON.stringify([row.model, row.stage]);
      if (!matrixRows.has(key)) matrixRows.set(key, { model: row.model, stage: row.stage, value: local() });
      addAllocation(modelRows.get(row.model)!, row);
      addAllocation(stageRows.get(row.stage)!, row);
      addAllocation(matrixRows.get(key)!.value, row);
    }
    merge(totals, total);
    for (const [key, value] of modelRows) {
      if (!models.has(key)) models.set(key, empty());
      merge(models.get(key)!, value);
    }
    for (const [key, value] of stageRows) {
      if (!stagesMap.has(key)) stagesMap.set(key, empty());
      merge(stagesMap.get(key)!, value);
    }
    for (const [key, row] of matrixRows) {
      if (!matrix.has(key)) matrix.set(key, { model: row.model, stage: row.stage, value: empty() });
      merge(matrix.get(key)!.value, row.value);
    }
    if (total.credits !== null) {
      const bucket = buckets.find(({ id }) => id === costBucketFor(total.credits!).id)!;
      bucket.runs += 1;
      bucket.credits += total.credits;
    }
    if (visit) {
      const run = material.run;
      if (visit({ run: { runId: run.id, repoId: run.repoId, repoName: `${run.repoOwner}/${run.repoName}`,
        workItemKey: run.workItemKey, title: run.title, issueUrl: run.issueUrl, state: run.state,
        credits: total.credits, premiumRequests: total.premiumRequests, unmeasuredSessions: total.unmeasured.size,
        models: [...modelRows.keys()].sort(), stages: [...stageRows.keys()].sort(), updatedAt: new Date(run.updatedAt).toISOString() },
      allocations: rows, position: { connectionId: run.connectionId, repoId: run.repoId, id: run.id } }) === false) break;
    }
  }
  return {
    totals,
    models: [...models].sort(([a], [b]) => a.localeCompare(b)).map(([model, value]) => ({ model, ...value })),
    stages: [...stagesMap].sort(([a], [b]) => insightsStages.indexOf(a) - insightsStages.indexOf(b))
      .map(([stage, value]) => ({ stage, ...value })),
    modelStages: [...matrix.values()].sort((a, b) => a.model.localeCompare(b.model) ||
      insightsStages.indexOf(a.stage) - insightsStages.indexOf(b.stage)).map(({ model, stage, value }) => ({ model, stage, ...value })),
    costBuckets: buckets,
  };
}
