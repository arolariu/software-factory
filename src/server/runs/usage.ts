import type { RunCostCheckpoint, SessionRecord, SessionUsage } from './types.js';

const measured = (usage: SessionUsage) => usage.aiCredits !== null || usage.premiumRequests !== null;
const sum = (values: readonly (number | null)[]) =>
  values.reduce<number | null>((total, value) => value === null ? total : (total ?? 0) + value, null);

// Counts each Copilot task once, by the row observed last, and leaves out rows without a task.
export function countedSessions<T extends Pick<SessionRecord, 'sessionId' | 'observedAt'>>(sessions: readonly T[]): T[] {
  const latest = new Map<string, T>();
  for (const session of sessions) {
    if (session.sessionId === null) continue;
    const kept = latest.get(session.sessionId);
    if (kept === undefined || (session.observedAt ?? -1) >= (kept.observedAt ?? -1)) latest.set(session.sessionId, session);
  }
  return [...latest.values()];
}

export function pickUsage(tasksApi: SessionUsage | null, sdk: SessionUsage | null):
  { source: 'tasks_api' | 'sdk'; usage: SessionUsage } | null {
  if (tasksApi !== null && measured(tasksApi)) return { source: 'tasks_api', usage: tasksApi };
  if (sdk !== null && measured(sdk)) return { source: 'sdk', usage: sdk };
  return null;
}

export function totalUsage(sessions: readonly { usage: SessionUsage | null; aggregateUsage?: SessionUsage | null;
  session?: Pick<SessionRecord, 'id'> }[]):
  { aiCredits: number | null; premiumRequests: number | null; unmeasuredSessions: number } {
  return {
    aiCredits: sum(sessions.map(({ usage, aggregateUsage }) => (aggregateUsage === undefined ? usage : aggregateUsage)?.aiCredits ?? null)),
    premiumRequests: sum(sessions.map(({ usage, aggregateUsage }) => (aggregateUsage === undefined ? usage : aggregateUsage)?.premiumRequests ?? null)),
    unmeasuredSessions: new Set(sessions.flatMap(({ session, usage }, index) =>
      usage === null || !measured(usage) ? [session?.id ?? index] : [])).size,
  };
}

export function durableUsage(sessions: readonly SessionRecord[], checkpoints: readonly RunCostCheckpoint[]):
  { session: SessionRecord; usage: SessionUsage | null; aggregateUsage: SessionUsage | null; aggregateSince: number;
    source: RunCostCheckpoint['source'] | null; sourceId: string; checkpoint: RunCostCheckpoint | undefined }[] {
  const grouped = new Map<string, RunCostCheckpoint>();
  for (const checkpoint of checkpoints) {
    const key = JSON.stringify([checkpoint.runSessionId, checkpoint.sourceId]);
    const previous = grouped.get(key);
    const hasMeasurement = (entry: RunCostCheckpoint) => measured(entry.sourceCoverage ?? entry.usage);
    if (!previous || (!hasMeasurement(previous) && hasMeasurement(checkpoint)) ||
      (hasMeasurement(previous) === hasMeasurement(checkpoint) && previous.source === 'sdk' && checkpoint.source === 'tasks_api')) {
      grouped.set(key, checkpoint);
    }
  }
  type Projection = { session: SessionRecord; usage: SessionUsage | null; aggregateUsage: SessionUsage | null; aggregateSince: number;
    source: RunCostCheckpoint['source'] | null; sourceId: string; checkpoint: RunCostCheckpoint | undefined };
  const rows = sessions.flatMap<Projection>((session) => {
    const entries = [...grouped.values()].filter((checkpoint) => checkpoint.runSessionId === session.id);
    const rows: Projection[] = entries.map((checkpoint) => ({
      session, usage: checkpoint.usage, aggregateUsage: checkpoint.usage, aggregateSince: session.createdAt,
      source: checkpoint.source, sourceId: checkpoint.sourceId, checkpoint,
    }));
    if (session.sessionId !== null && !entries.some((entry) => entry.sourceId === session.sessionId)) {
      const unique = entries.length === 0 && sessions.filter((row) => row.sessionId === session.sessionId).length === 1 &&
        !checkpoints.some((entry) => entry.sourceId === session.sessionId);
      const usage = unique ? session.usage : null;
      rows.push({ session, usage, aggregateUsage: usage, aggregateSince: session.createdAt, source: usage ? session.usageSource : null,
        sourceId: session.sessionId, checkpoint: undefined });
    }
    return rows;
  });
  const sourceIds = new Set(rows.map((row) => row.sourceId));
  for (const sourceId of sourceIds) {
    const matching = rows.filter((row) => row.sourceId === sourceId);
    if (!checkpoints.some((checkpoint) => checkpoint.sourceId === sourceId) && matching.length > 1) {
      const historical = matching.filter((row) => row.session.usage !== null && row.session.usageSource !== null);
      if (historical.length > 0) {
        const latest = historical.reduce((a, b) =>
          (a.session.observedAt ?? a.session.updatedAt) > (b.session.observedAt ?? b.session.updatedAt) ? a : b);
        latest.aggregateUsage = latest.session.usage;
        latest.aggregateSince = Math.min(...matching.map((row) => row.session.createdAt));
      }
    }
    for (const unit of ['aiCredits', 'premiumRequests'] as const) {
      if (matching.every((row) => row.usage?.[unit] != null)) continue;
      const withCoverage = matching.filter((row): row is Projection & { checkpoint: RunCostCheckpoint } =>
        row.checkpoint?.sourceCoverage?.[unit] != null);
      const latestCheckpoint = Math.max(-1, ...matching.map((row) => row.checkpoint?.observationMarker ?? -1));
      const historical = matching.filter((row) => row.checkpoint === undefined && row.session.sessionId === sourceId &&
        row.session.usageSource === 'tasks_api' && row.session.observedAt !== null &&
        row.session.observedAt >= row.session.createdAt && row.session.observedAt > latestCheckpoint &&
        row.session.usage?.[unit] != null);
      const candidates = [
        ...withCoverage.map((row) => ({ row, marker: row.checkpoint.observationMarker, value: row.checkpoint.sourceCoverage![unit]! })),
        ...historical.map((row) => ({ row, marker: row.session.observedAt!, value: row.session.usage![unit]! })),
      ];
      if (candidates.length === 0 || (latestCheckpoint < 0 && matching.length > 1)) continue;
      const latest = candidates.reduce((a, b) => a.marker >= b.marker ? a : b);
      const coverage = latest.value;
      const known = matching.reduce((total, row) => total + (row.usage?.[unit] ?? 0), 0);
      // Coverage includes earlier passes; only its unallocated remainder belongs in the aggregate, never a stage.
      if (coverage > known || (coverage === 0 && matching.every((row) => row.usage?.[unit] == null))) {
        latest.row.aggregateSince = Math.min(...matching.map((row) => row.session.createdAt));
        latest.row.aggregateUsage = { aiCredits: latest.row.aggregateUsage?.aiCredits ?? null,
          premiumRequests: latest.row.aggregateUsage?.premiumRequests ?? null,
          [unit]: (latest.row.aggregateUsage?.[unit] ?? 0) + coverage - known };
      }
    }
  }
  return rows;
}
