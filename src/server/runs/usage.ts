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

export function totalUsage(sessions: readonly { usage: SessionUsage | null }[]):
  { aiCredits: number | null; premiumRequests: number | null; unmeasuredSessions: number } {
  return {
    aiCredits: sum(sessions.map(({ usage }) => usage?.aiCredits ?? null)),
    premiumRequests: sum(sessions.map(({ usage }) => usage?.premiumRequests ?? null)),
    unmeasuredSessions: sessions.filter(({ usage }) => usage === null || !measured(usage)).length,
  };
}

export function durableUsage(sessions: readonly SessionRecord[], checkpoints: readonly RunCostCheckpoint[]):
  { session: SessionRecord; usage: SessionUsage | null; source: RunCostCheckpoint['source'] | null }[] {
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
  return sessions.flatMap<{ session: SessionRecord; usage: SessionUsage | null; source: RunCostCheckpoint['source'] | null }>((session) => {
    const entries = [...grouped.values()].filter((checkpoint) => checkpoint.runSessionId === session.id);
    if (entries.length === 0) return session.sessionId === null ? [] : [{ session, usage: null, source: null }];
    return entries.map((checkpoint) => ({ session, usage: checkpoint.usage, source: checkpoint.source }));
  });
}
