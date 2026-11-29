const second = 1_000;
const minute = 60 * second;
const hour = 60 * minute;
const day = 24 * hour;
const dates = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const datesWithYear = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export function formatWhen(iso: string, now: number): { text: string; relative: boolean } {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return { text: 'Unknown time', relative: false };
  const age = now - at;
  // A clock up to a minute ahead reads 0 s; a time further ahead, such as a quota reset, reads as a date.
  if (age < -minute || age >= day) {
    // A date names its year only when that local year isn't now's.
    const format = new Date(at).getFullYear() === new Date(now).getFullYear() ? dates : datesWithYear;
    return { text: format.format(at), relative: false };
  }
  if (age < minute) return { text: `${Math.max(0, Math.floor(age / second))} s`, relative: true };
  if (age < hour) return { text: `${Math.floor(age / minute)} m`, relative: true };
  const hours = `${Math.floor(age / hour)} h`;
  const minutes = Math.floor((age % hour) / minute);
  return { text: minutes ? `${hours} ${minutes} m` : hours, relative: true };
}

export function exactUtc(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? 'Unknown time' : `${new Date(at).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}
