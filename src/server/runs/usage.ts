import type { SessionUsage } from './types.js';

const measured = (usage: SessionUsage) => usage.aiCredits !== null || usage.premiumRequests !== null;
const sum = (values: readonly (number | null)[]) =>
  values.reduce<number | null>((total, value) => value === null ? total : (total ?? 0) + value, null);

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
