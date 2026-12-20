import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS } from '../constants.js';

const dates = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const datesWithYear = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const localTime = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
});

/** Show local and UTC timestamps together when comparing events across devices. */
export function formatDualTimestamp(iso: string) {
  const utc = exactUtc(iso);
  return { local: Number.isFinite(Date.parse(iso)) ? localTime.format(new Date(iso)) : utc, utc };
}

/** Formats an ISO-8601 timestamp as a relative age under 24 hours or a localized calendar date otherwise. */
export function formatWhen(iso: string, now: number): { text: string; relative: boolean } {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return { text: 'Unknown time', relative: false };
  const age = now - at;
  // A clock up to a minute ahead reads 0 s; a time further ahead, such as a quota reset, reads as a date.
  if (age < -MINUTE_MS || age >= DAY_MS) {
    // A date names its year only when that local year isn't now's.
    const format = new Date(at).getFullYear() === new Date(now).getFullYear() ? dates : datesWithYear;
    return { text: format.format(at), relative: false };
  }
  if (age < MINUTE_MS) return { text: `${Math.max(0, Math.floor(age / SECOND_MS))} s`, relative: true };
  if (age < HOUR_MS) return { text: `${Math.floor(age / MINUTE_MS)} m`, relative: true };
  const hours = `${Math.floor(age / HOUR_MS)} h`;
  const minutes = Math.floor((age % HOUR_MS) / MINUTE_MS);
  return { text: minutes ? `${hours} ${minutes} m` : hours, relative: true };
}

/** Formats an ISO-8601 timestamp to exact second-resolution UTC (`YYYY-MM-DD HH:mm:ss UTC`). */
export function exactUtc(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? 'Unknown time' : `${new Date(at).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}
