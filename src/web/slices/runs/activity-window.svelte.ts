import type { RunActivityEventDto } from '../../../shared/slices/runs/schemas.js';

/** The stream delivers increasing sequences. Frozen and historical views keep only a high-water mark. */
export function createActivityWindow(limit: number) {
  let events = $state.raw<RunActivityEventDto[]>([]);
  let frozen = $state(false), history = $state(false), unread = $state(0), trimmed = $state(0);
  let latest = 0;

  function reset(rows: RunActivityEventDto[]) {
    latest = rows.at(-1)?.seq ?? 0;
    trimmed = Math.max(0, rows.length - limit);
    events = rows.slice(-limit);
    frozen = history = false;
    unread = 0;
  }

  function append(event: RunActivityEventDto, matches: boolean, following: boolean) {
    if (event.seq <= latest) return;
    latest = event.seq;
    if (matches && (history || frozen || !following)) unread++;
    if (frozen || history) return;
    if (events.length >= limit) trimmed++;
    events = [...events.slice(Math.max(0, events.length - limit + 1)), event];
  }

  function prepend(earlier: readonly RunActivityEventDto[]) {
    if (frozen) return false;
    const seen = new Set(events.map((entry) => entry.seq));
    const fresh = earlier.filter(({ seq }) => {
      if (seen.has(seq)) return false;
      seen.add(seq);
      return true;
    });
    if (!fresh.length) return false;
    history ||= fresh.length + events.length > limit;
    events = [...fresh, ...events].slice(0, limit);
    return true;
  }

  return {
    reset, append, prepend,
    freeze() { frozen = true; unread = 0; },
    markRead() { unread = 0; },
    get events() { return events; },
    get frozen() { return frozen; },
    get history() { return history; },
    get unread() { return unread; },
    get trimmed() { return trimmed; },
  };
}
