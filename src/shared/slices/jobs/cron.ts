import { Cron } from 'croner';
import { DAY_MS } from '../../core/time-windows.js';
import {
  CRON_DAY_NAMES,
  DIGITS_PATTERN,
  IANA_TIMEZONE_PATTERN,
  LEGACY_CRON_BOUNDS,
  MAX_CRON_FORMATTER_CACHE_SIZE,
  MAX_CRON_LENGTH,
  MAX_LOOKAHEAD_MINUTES,
  MINUTE_MS,
} from './constants.js';

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat | null {
  if (!IANA_TIMEZONE_PATTERN.test(timezone)) return null;
  const cached = formatterCache.get(timezone);
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, month: 'short', day: 'numeric', weekday: 'short',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
    });
    if (formatterCache.size >= MAX_CRON_FORMATTER_CACHE_SIZE) formatterCache.clear();
    formatterCache.set(timezone, formatter);
    return formatter;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

export function validateTimezone(tz: string): boolean {
  return getFormatter(tz) !== null;
}

// Old versions permit n/step through the field maximum and steps wider than the field.
// Keep step syntax (including single-result steps) for Croner's interval DST behavior.
function translateStep(member: string, field: number): string | null {
  const [min, max] = LEGACY_CRON_BOUNDS[field]!;
  // Croner may step past an invalid numeric endpoint even in a mixed range such as MON-8/6.
  const upper = /-(\d+)\//.exec(member);
  if (upper && Number(upper[1]) > (field === 4 ? 7 : max)) return null;
  const prefix = field === 4 && member.startsWith('+') ? '+' : '';
  const match = /^(\*|(\d+)(?:-(\d+))?)\/(\d+)$/.exec(member.slice(prefix.length));
  if (!match) return member;
  const start = Number(match[2] ?? min);
  const end = Number(match[3] ?? max);
  const step = Number(match[4]);
  if (start < min || start > end || step < 1) return null;
  if (end > max) return member;
  const range = match[1] === '*' ? '*' : `${start}-${end}`;
  return `${prefix}${range}/${Math.min(step, max - min + 1)}`;
}

// Croner's stopAt only filters results after searching. Restrict the search itself
// to possible local years, allowing a day on either side for timezone offsets.
function calendarYears(firstMs: number, lastMs: number): string {
  const first = new Date(firstMs - DAY_MS).getUTCFullYear();
  const last = new Date(lastMs + DAY_MS).getUTCFullYear();
  return first === last ? String(first) : `${first}-${last}`;
}

function compileSchedule(expr: string, timezone: string, years = '*'): Cron | null {
  if (expr.length > MAX_CRON_LENGTH || /[@:]/.test(expr) || !validateTimezone(timezone)) return null;
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  for (const [index, field] of fields.entries()) {
    if (!field.includes('/')) continue;
    const members = field.split(',').map((item) => translateStep(item, index));
    if (members.includes(null)) return null;
    fields[index] = members.join(',');
  }
  try {
    return new Cron(`0 ${fields.join(' ')} ${years}`, { timezone, mode: '7-part', domAndDow: false, fixedTimeRule: 'single-value' });
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return null;
    throw error;
  }
}

export function isValidCron(expr: string): boolean {
  return compileSchedule(expr, 'UTC') !== null;
}

/** Produces a concise human-readable summary of a 5-field cron expression, or a validation hint when invalid. */
export function describeCron(expr: string): { valid: boolean; text: string } {
  if (!isValidCron(expr)) return { valid: false, text: 'Enter 5 cron fields: min hour day month weekday' };
  const [min, hour, dom, month, dow] = expr.trim().split(/\s+/) as [string, string, string, string, string];
  const hhmm = DIGITS_PATTERN.test(hour) && DIGITS_PATTERN.test(min)
    ? `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`
    : null;
  if (hhmm && dom === '*' && month === '*') {
    if (dow === '*') return { valid: true, text: `Daily at ${hhmm}` };
    if (dow === '1-5') return { valid: true, text: `Weekdays at ${hhmm}` };
    if (/^[0-6]$/.test(dow)) return { valid: true, text: `Every ${CRON_DAY_NAMES[Number(dow)]} at ${hhmm}` };
  }
  if (/^\*\/(\d+)$/.test(hour) && DIGITS_PATTERN.test(min) && dom === '*' && month === '*' && dow === '*') {
    return { valid: true, text: `Every ${hour.slice(2)} hours at :${min.padStart(2, '0')}` };
  }
  return { valid: true, text: `Custom schedule (${expr.trim()})` };
}

function occurrences(schedule: Cron, firstMs: number, lastMs: number, count: number): number[] {
  if (firstMs > lastMs) return [];
  const instants: number[] = [];
  // enumerate is exclusive; both window boundaries are inclusive UTC minutes.
  let previous = firstMs - MINUTE_MS;
  for (const date of schedule.enumerate(new Date(previous))) {
    const ms = date.getTime();
    if (!Number.isFinite(ms) || ms <= previous || ms % MINUTE_MS !== 0) {
      throw new RangeError('Invalid schedule occurrence.');
    }
    if (ms > lastMs) break;
    instants.push(ms);
    if (instants.length === count) break;
    previous = ms;
  }
  return instants;
}

/** Return UTC instants strictly after the supplied time, even when displayed in another zone. */
export function previewSchedule(expr: string, timezone: string, from: Date, count = 3): { valid: boolean; instants: number[] } {
  const firstMs = (Math.floor(from.getTime() / MINUTE_MS) + 1) * MINUTE_MS;
  const lastMs = firstMs + (MAX_LOOKAHEAD_MINUTES - 1) * MINUTE_MS;
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isFinite(new Date(lastMs).getTime())) {
    return { valid: false, instants: [] };
  }
  const schedule = compileSchedule(expr, timezone, calendarYears(firstMs, lastMs));
  return schedule
    ? { valid: true, instants: occurrences(schedule, firstMs, lastMs, count) }
    : { valid: false, instants: [] };
}

export function formatPreview(instants: readonly number[], zone: string, showOffset = false): string[] {
  const formatter = getFormatter(zone);
  if (!formatter) return [];
  const tag = zone === 'UTC' ? '' : ` ${zone.split('/').at(-1)}`;
  const seen = new Set<string>();
  const repeated = new Set<string>();
  const labels = instants.map((ms) => {
    const { weekday, month, day, hour, minute, timeZoneName } = Object.fromEntries(
      formatter.formatToParts(ms).map(({ type, value }) => [type, value]),
    );
    const label = `${weekday} ${month} ${day} ${hour}:${minute}${tag}`;
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
    return { label, offset: timeZoneName!.replace(/^GMT/, 'UTC') };
  });
  return labels.map(({ label, offset }) => showOffset || repeated.has(label) ? `${label} (${offset})` : label);
}

export function nextScheduledInstants(expr: string, timezone: string, fromDate = new Date(), count = 3): number[] {
  return previewSchedule(expr, timezone, fromDate, count).instants;
}

/** Compute in the job timezone; the optional preview timezone changes presentation only. */
export function nextScheduledRuns(expr: string, timezone: string, fromDate = new Date(), count = 3, displayZone = timezone): string[] {
  return formatPreview(nextScheduledInstants(expr, timezone, fromDate, count), displayZone);
}

/** Compute due UTC minutes without creating timers or making dispatch decisions. */
export function dueSlotsInWindow(expr: string, timezone: string, windowStartMs: number, nowMs: number): number[] {
  const firstMs = Math.ceil(windowStartMs / MINUTE_MS) * MINUTE_MS;
  const lastMs = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  if (!Number.isFinite(new Date(firstMs - MINUTE_MS).getTime()) || !Number.isFinite(new Date(lastMs).getTime())) return [];
  const schedule = compileSchedule(expr, timezone, calendarYears(firstMs, lastMs));
  return schedule ? occurrences(schedule, firstMs, lastMs, Infinity) : [];
}

/** Formats a minute-aligned UTC epoch timestamp as `YYYYMMDDTHHMMZ` for scheduled `runKey` values. */
export function formatUtcSlotKey(epochMs: number): string {
  if (!Number.isFinite(epochMs)) {
    throw new RangeError('Invalid epoch timestamp for UTC slot key.');
  }
  const date = new Date(epochMs);
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0');
  const mo = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}${mo}${dd}T${hh}${mi}Z`;
}
