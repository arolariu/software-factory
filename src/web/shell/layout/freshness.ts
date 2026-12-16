/** Freshness indicator state reported by active portal pages to the shell top bar. */
export type Freshness =
  | { kind: 'read' | 'synced'; at: string }
  | { kind: 'stale'; since: string }
  | { kind: 'unavailable' }
  | { kind: 'syncing' };

const sameDayFormat = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const otherDayFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function isSameLocalDay(left: Date, right: Date): boolean {
  return left.getFullYear() === right.getFullYear()
    && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate();
}

/** Formats a {@link Freshness} state into its lead phrase, localized clock string, and canonical ISO timestamp. */
export function freshnessLabel(freshness: Freshness, now: number): { lead: string; time: string | null; iso: string | null } {
  if (freshness.kind === 'syncing') return { lead: 'Syncing', time: null, iso: null };
  if (freshness.kind === 'unavailable') return { lead: 'Unavailable', time: null, iso: null };
  const raw = freshness.kind === 'stale' ? freshness.since : freshness.at;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return {
      lead: freshness.kind === 'read' ? 'Read' : freshness.kind === 'synced' ? 'Synced' : 'Stale',
      time: null,
      iso: null,
    };
  }
  const sameDay = isSameLocalDay(parsed, new Date(now));
  const time = (sameDay ? sameDayFormat : otherDayFormat).format(parsed);
  const lead = freshness.kind === 'stale' ? 'Stale since'
    : freshness.kind === 'read' ? (sameDay ? 'Read at' : 'Read')
      : (sameDay ? 'Synced at' : 'Synced');
  return { lead, time, iso: parsed.toISOString() };
}
