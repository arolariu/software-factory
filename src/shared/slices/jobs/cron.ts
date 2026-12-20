import {
  CRON_DAY_NAMES,
  CRON_MONTH_NAMES,
  DIGITS_PATTERN,
  FALLBACK_LOOKBACK_MINUTES,
  IANA_TIMEZONE_PATTERN,
  MAX_CRON_FORMATTER_CACHE_SIZE,
  MAX_LOOKAHEAD_MINUTES,
  MINUTE_MS,
} from './constants.js';

/** Parsed 5-field cron schedule sets (`minutes`, `hours`, `doms`, `months`, `dows`). */
export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  doms: Set<number>;
  months: Set<number>;
  dows: Set<number>;
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dow: number;
}

const dayNameToIndex: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat | null {
  if (!IANA_TIMEZONE_PATTERN.test(timezone)) return null;
  const cached = formatterCache.get(timezone);
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    if (formatterCache.size >= MAX_CRON_FORMATTER_CACHE_SIZE) formatterCache.clear();
    formatterCache.set(timezone, formatter);
    return formatter;
  } catch {
    return null;
  }
}

function readLocalParts(formatter: Intl.DateTimeFormat, epochMs: number): LocalDateParts {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const part of formatter.formatToParts(epochMs)) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'weekday') dow = dayNameToIndex[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, dow };
}

function wallClockKey(parts: LocalDateParts): string {
  return `${parts.year}-${parts.month}-${parts.day}-${parts.hour}-${parts.minute}`;
}

function isRepeatedFallbackWallClock(
  formatter: Intl.DateTimeFormat,
  epochMs: number,
  parts: LocalDateParts,
): boolean {
  const target = wallClockKey(parts);
  for (const offsetMinutes of FALLBACK_LOOKBACK_MINUTES) {
    const prior = readLocalParts(formatter, epochMs - offsetMinutes * MINUTE_MS);
    if (wallClockKey(prior) === target) return true;
  }
  return false;
}

function matchesCron(parsed: ParsedCron, parts: LocalDateParts): boolean {
  return (
    parsed.months.has(parts.month) &&
    parsed.doms.has(parts.day) &&
    parsed.dows.has(parts.dow) &&
    parsed.hours.has(parts.hour) &&
    parsed.minutes.has(parts.minute)
  );
}

function parseStrictInt(raw: string): number | null {
  if (!DIGITS_PATTERN.test(raw)) return null;
  return Number.parseInt(raw, 10);
}

function parseField(part: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const segment of part.split(',')) {
    const trimmed = segment.trim();
    if (!trimmed) return null;
    const slashParts = trimmed.split('/');
    if (slashParts.length > 2) return null;
    const rangePart = slashParts[0]!;
    const stepPart = slashParts[1];
    const step = stepPart === undefined ? 1 : parseStrictInt(stepPart);
    if (step === null || step <= 0) return null;

    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const bounds = rangePart.split('-');
        if (bounds.length !== 2) return null;
        const a = parseStrictInt(bounds[0]!);
        const b = parseStrictInt(bounds[1]!);
        if (a === null || b === null || a < min || b > max || a > b) return null;
        start = a;
        end = b;
      } else {
        const value = parseStrictInt(rangePart);
        if (value === null || value < min || value > max) return null;
        start = value;
        end = stepPart === undefined ? value : max;
      }
    }
    for (let value = start; value <= end; value += step) out.add(value);
  }
  return out;
}

/** Returns `true` when `tz` is a valid IANA timezone identifier supported by `Intl.DateTimeFormat`. */
export function validateTimezone(tz: string): boolean {
  return getFormatter(tz) !== null;
}

/** Parses a standard 5-field cron expression (`min hour dom month dow`) or returns `null` if invalid. */
export function parseCron(expr: string): ParsedCron | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minutes = parseField(parts[0]!, 0, 59);
  const hours = parseField(parts[1]!, 0, 23);
  const doms = parseField(parts[2]!, 1, 31);
  const months = parseField(parts[3]!, 1, 12);
  const dows = parseField(parts[4]!, 0, 6);
  if (!minutes || !hours || !doms || !months || !dows) return null;
  return { minutes, hours, doms, months, dows };
}

/** Produces a concise human-readable summary of a 5-field cron expression, or a validation hint when invalid. */
export function describeCron(expr: string): { valid: boolean; text: string } {
  const parsed = parseCron(expr);
  if (!parsed) return { valid: false, text: 'Enter 5 cron fields: min hour day month weekday' };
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

/** Future epoch milliseconds in the job's calendar, counting a repeated wall time once. */
export function nextScheduledInstants(expr: string, timezone: string, fromDate = new Date(), count = 3): number[] {
  const parsed = parseCron(expr);
  const formatter = getFormatter(timezone);
  if (!parsed || !formatter || count <= 0 || !Number.isFinite(fromDate.getTime())) return [];

  const results: number[] = [];
  const seenWallClock = new Set<string>();
  const startMs = Math.floor(fromDate.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const endMs = startMs + MAX_LOOKAHEAD_MINUTES * MINUTE_MS;

  for (let cursorMs = startMs; cursorMs < endMs && results.length < count;) {
    const parts = readLocalParts(formatter, cursorMs);
    if (matchesCron(parsed, parts)) {
      const key = wallClockKey(parts);
      if (!seenWallClock.has(key) && !isRepeatedFallbackWallClock(formatter, cursorMs, parts)) {
        seenWallClock.add(key);
        results.push(cursorMs);
      }
      cursorMs += MINUTE_MS;
    } else if (!parsed.hours.has(parts.hour)) {
      const stepMinutes = 15 - (parts.minute % 15);
      cursorMs += stepMinutes * MINUTE_MS;
    } else {
      cursorMs += MINUTE_MS;
    }
  }
  return results;
}

/** Compute in the job timezone; the optional preview timezone changes presentation only. */
export function nextScheduledRuns(expr: string, timezone: string, fromDate = new Date(), count = 3, displayZone = timezone): string[] {
  const display = getFormatter(displayZone);
  if (!display) return [];
  const tzTag = displayZone === 'UTC' ? '' : ` ${displayZone.split('/').at(-1)}`;
  return nextScheduledInstants(expr, timezone, fromDate, count).map((instant) => {
    const shown = readLocalParts(display, instant);
    const day = CRON_DAY_NAMES[shown.dow]!;
    const mon = CRON_MONTH_NAMES[shown.month - 1]!;
    const hh = String(shown.hour).padStart(2, '0');
    const mm = String(shown.minute).padStart(2, '0');
    return `${day} ${mon} ${shown.day} ${hh}:${mm}${tzTag}`;
  });
}

/** Computes all due epoch-millisecond cron slots within `[windowStartMs, nowMs]`, deduplicating DST fall-back repeats. */
export function dueSlotsInWindow(
  expr: string,
  timezone: string,
  windowStartMs: number,
  nowMs: number,
): number[] {
  const parsed = parseCron(expr);
  const formatter = getFormatter(timezone);
  if (!parsed || !formatter || !Number.isFinite(windowStartMs) || !Number.isFinite(nowMs) || windowStartMs > nowMs) {
    return [];
  }

  const slots: number[] = [];
  const seenWallClock = new Set<string>();
  const firstMs = Math.ceil(windowStartMs / MINUTE_MS) * MINUTE_MS;
  const lastMs = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;

  for (let cursorMs = firstMs; cursorMs <= lastMs; cursorMs += MINUTE_MS) {
    const parts = readLocalParts(formatter, cursorMs);
    if (!matchesCron(parsed, parts)) continue;
    const key = wallClockKey(parts);
    if (seenWallClock.has(key) || isRepeatedFallbackWallClock(formatter, cursorMs, parts)) continue;
    seenWallClock.add(key);
    slots.push(cursorMs);
  }
  return slots;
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
