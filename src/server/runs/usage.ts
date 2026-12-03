import type { SessionRecord, SessionUsage } from './types.js';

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
