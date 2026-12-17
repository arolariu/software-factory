import type { RunStore } from './store/store.js';
import type { RunCostSource, RunCostStage, SessionRecord, SessionUsage } from './types.js';

const stages: Record<SessionRecord['role'], RunCostStage> = {
  planner: 'planning', implementer: 'implementation', reviewer: 'review', resolver: 'merge_conflict_solving',
};

const markers = new WeakMap<RunStore, number>();

/** Computes a strictly monotonic observation marker for `runId` cost checkpoints. */
export function costObservationMarker(store: RunStore, runId: string, now: number): number {
  const persisted = store.costCheckpoints(runId).reduce((last, row) => Math.max(last, row.observationMarker), 0);
  const marker = Math.max(now, persisted + 1, (markers.get(store) ?? 0) + 1);
  markers.set(store, marker);
  return marker;
}

/** Records an incremental `RunCostCheckpoint` delta for `session` under `source`. */
export function captureCost(store: RunStore, session: SessionRecord, source: RunCostSource, sourceId: string,
  sample: SessionUsage, observationMarker: number): void {
  recordCost(store, session, source, sourceId, sample, observationMarker, false);
}

function recordCost(store: RunStore, session: SessionRecord, source: RunCostSource, sourceId: string,
  sample: SessionUsage, observationMarker: number, historical: boolean): void {
  const valid = (value: number | null) => value !== null && Number.isFinite(value) && value >= 0 ? value : null;
  const coverage = { aiCredits: valid(sample.aiCredits), premiumRequests: valid(sample.premiumRequests) };
  if ((coverage.aiCredits === null && coverage.premiumRequests === null) || sourceId.length === 0 || sourceId.length > 200 ||
    !Number.isSafeInteger(observationMarker) || observationMarker < 0) return;
  store.atomic(() => {
    const sessions = store.sessions(session.runId);
    const index = sessions.findIndex(({ id }) => id === session.id);
    if (index < 0 || sessions[index]?.sessionId !== sourceId) return;
    const checkpoints = store.costCheckpoints(session.runId).filter((entry) => entry.source === source && entry.sourceId === sourceId);
    const belongsToSource = (row: SessionRecord) =>
      row.sessionId === sourceId || checkpoints.some((checkpoint) => checkpoint.runSessionId === row.id);
    const previous = sessions.slice(0, index).filter(belongsToSource);
    const later = sessions.slice(index + 1).filter(belongsToSource);
    if (historical && checkpoints.some((checkpoint) => checkpoint.runSessionId === session.id)) return;
    if (later.some((row) => row.createdAt <= observationMarker ||
      (!historical && checkpoints.some((checkpoint) => checkpoint.runSessionId === row.id)))) return;
    const baseline = previous.length === 0 ? { aiCredits: 0, premiumRequests: 0 }
      : checkpoints.find((checkpoint) => checkpoint.runSessionId === previous.at(-1)?.id)?.sourceCoverage ?? null;
    const delta = (value: number | null, base: number | null | undefined) =>
      value === null || base === null || base === undefined || value < base ? null : value - base;
    store.upsertCostCheckpoint({
      runId: session.runId, stage: stages[session.role], runSessionId: session.id, source, sourceId,
      usage: { aiCredits: delta(coverage.aiCredits, baseline?.aiCredits), premiumRequests: delta(coverage.premiumRequests, baseline?.premiumRequests) },
      sourceCoverage: coverage, observationMarker,
    });
  });
}

/** Backfills missing `tasks_api` cost deltas across multi-turn sessions sharing `sourceId`. */
export function recoverPersistedCosts(store: RunStore, runId: string, sourceId: string): void {
  store.atomic(() => {
    const sessions = store.sessions(runId).filter((row) => row.sessionId === sourceId);
    if (sessions.length < 2) return;
    for (const [index, row] of sessions.entries()) {
      const next = sessions[index + 1];
      if (row.usageSource !== 'tasks_api' || row.usage === null || row.observedAt === null ||
        row.observedAt < row.createdAt || (next && (row.observedAt >= next.createdAt || row.updatedAt >= next.createdAt)) ||
        (index > 0 && row.readMarker === null)) continue;
      recordCost(store, row, 'tasks_api', sourceId, row.usage, row.observedAt, true);
    }
    const checkpoints = store.costCheckpoints(runId).filter((entry) => entry.source === 'tasks_api' && entry.sourceId === sourceId);
    for (const [index, row] of sessions.entries()) {
      if (index === 0) continue;
      const previous = checkpoints.find((entry) => entry.runSessionId === sessions[index - 1]?.id);
      const current = checkpoints.find((entry) => entry.runSessionId === row.id);
      if (!previous?.sourceCoverage || previous.observationMarker >= row.createdAt || !current?.sourceCoverage) continue;
      const delta = (value: number | null, base: number | null) =>
        value === null || base === null || value < base ? null : value - base;
      const usage = {
        aiCredits: current.usage.aiCredits === null ? delta(current.sourceCoverage.aiCredits, previous.sourceCoverage.aiCredits) : null,
        premiumRequests: current.usage.premiumRequests === null
          ? delta(current.sourceCoverage.premiumRequests, previous.sourceCoverage.premiumRequests) : null,
      };
      if (usage.aiCredits !== null || usage.premiumRequests !== null) store.fillMissingCostCheckpoint(current, usage);
    }
  });
}
