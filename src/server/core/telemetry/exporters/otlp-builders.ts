import {
  SeverityNumber,
  SpanStatusCode,
  type HrTime,
} from '@opentelemetry/api';
import type { Resource } from '@opentelemetry/resources';
import type { ReadableSpan, TimedEvent } from '@opentelemetry/sdk-trace';
import type {
  LogTelemetryRecord,
  MetricTelemetryRecord,
  SafeErrorInfo,
  TraceTelemetryRecord,
} from '../../../../shared/core/telemetry-schemas.js';
import {
  DEFAULT_SAFE_ERROR_CODE,
  DEFAULT_TELEMETRY_SERVICE_NAME,
  MAX_BROWSER_BASE_SERVICE_NAME_LENGTH,
  MAX_EPOCH_SECONDS,
  MAX_HISTOGRAM_BOUNDARIES,
  MAX_HISTOGRAM_COUNTS,
  MAX_ISO_DATE_MS,
  MAX_METRIC_UNIT_CHARS,
  MAX_RESOURCE_ATTR_VALUE_LENGTH,
  MAX_SANITIZED_SPAN_EVENTS,
  MAX_SANITIZED_SPAN_LINKS,
  MAX_TELEMETRY_ERROR_FRAME_LENGTH,
  MAX_TELEMETRY_ERROR_FRAMES,
  MIN_ISO_DATE_MS,
  SAFE_ERROR_CODE_REGEX,
  SAFE_ERROR_TYPE_REGEX,
  SAFE_LOG_EVENT_CODE_PATTERN,
  SAFE_METRIC_NAME_PATTERN,
  SAFE_SPAN_EVENT_NAME_PATTERN,
  SAFE_STACK_FRAME_PATTERN,
  SPAN_ID_HEX_PATTERN,
  TELEMETRY_REDACTED_VALUE,
  TRACE_ID_HEX_PATTERN,
  UNIX_NANO_DIGITS_PATTERN,
  UNSAFE_LOG_EVENT_FALLBACK,
} from '../constants.js';
import { getRecordedErrorInfo } from '../errors.js';
import {
  matchesSecretPattern,
  normalizeError,
  redactString,
  sanitizeAttributes,
} from '../sanitize.js';

/** Returns `true` when `ms` falls within the valid 4-digit-year ISO-8601 epoch millisecond range. */
export function isValidEpochMs(ms: number): boolean {
  return Number.isFinite(ms) && ms >= MIN_ISO_DATE_MS && ms <= MAX_ISO_DATE_MS;
}

/** Converts epoch milliseconds into an OpenTelemetry `[seconds, nanoseconds]` `HrTime` tuple. */
export function msToHrTime(ms: number): HrTime {
  const safeMs = isValidEpochMs(ms) ? ms : Date.now();
  const seconds = Math.floor(safeMs / 1_000);
  const nanos = Math.round((safeMs - seconds * 1_000) * 1_000_000);
  return [seconds, nanos];
}

/** Converts an OpenTelemetry `HrTime` tuple into a UTC ISO-8601 timestamp string. */
export function hrTimeToIso(hrTime: HrTime): string {
  const [seconds, nanos] = hrTime;
  const ms = seconds * 1_000 + Math.floor(nanos / 1_000_000);
  return new Date(isValidEpochMs(ms) ? ms : Date.now()).toISOString();
}

/** Converts an OpenTelemetry duration `HrTime` tuple into non-negative milliseconds rounded to microseconds. */
export function hrTimeToMs(hrTime: HrTime): number {
  const ms = hrTime[0] * 1_000 + hrTime[1] / 1_000_000;
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms * 1_000) / 1_000 : 0;
}

/** Parses an unsigned decimal `unixNano` string into an `HrTime` tuple, falling back to `Date.now()`. */
export function unixNanoToHrTime(unixNano: string): HrTime {
  if (UNIX_NANO_DIGITS_PATTERN.test(unixNano)) {
    const ns = BigInt(unixNano);
    const seconds = ns / 1_000_000_000n;
    if (seconds <= MAX_EPOCH_SECONDS) {
      return [Number(seconds), Number(ns % 1_000_000_000n)];
    }
  }
  return msToHrTime(Date.now());
}

/** Parses an optional ISO-8601 timestamp string into an `HrTime` tuple, falling back to `Date.now()`. */
export function isoToHrTime(iso?: string): HrTime {
  return msToHrTime(iso !== undefined ? Date.parse(iso) : Date.now());
}

/** Normalizes an optional ISO-8601 timestamp string, falling back to `fallbackHrTime` or `new Date()`. */
export function sanitizeIsoTimestamp(iso: string | undefined, fallbackHrTime?: HrTime): string {
  if (iso !== undefined) {
    const ms = Date.parse(iso);
    if (isValidEpochMs(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return fallbackHrTime ? hrTimeToIso(fallbackHrTime) : new Date().toISOString();
}

/** Computes non-negative elapsed `HrTime` between `start` and `end` (`[0, 0]` when `end < start`). */
export function durationHrTime(start: HrTime, end: HrTime): HrTime {
  let seconds = end[0] - start[0];
  let nanos = end[1] - start[1];
  if (nanos < 0) {
    seconds -= 1;
    nanos += 1_000_000_000;
  }
  return seconds < 0 ? [0, 0] : [seconds, nanos];
}

/** Compares two `HrTime` tuples chronologically. */
export function compareHrTime(a: HrTime, b: HrTime): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] - b[1];
}

/** Returns whichever of `a` or `b` represents the later `HrTime`. */
export function maxHrTime(a: HrTime, b: HrTime): HrTime {
  return compareHrTime(a, b) >= 0 ? a : b;
}

/** Extracts and clamps `service.name` (`<= 120` chars) from an OpenTelemetry `Resource`. */
export function serviceNameFromResource(resource: Resource, fallback: string): string {
  const raw = resource.attributes['service.name'];
  const name = typeof raw === 'string' && raw.trim().length > 0 ? redactString(raw) : fallback;
  return name.slice(0, MAX_RESOURCE_ATTR_VALUE_LENGTH);
}

/** Derives the canonical `<service>-web` browser service name (`<= 120` chars). */
export function browserServiceName(serviceName: string): string {
  const safe = redactString(serviceName) || DEFAULT_TELEMETRY_SERVICE_NAME;
  if (safe.endsWith('-web')) {
    return safe.length <= MAX_RESOURCE_ATTR_VALUE_LENGTH
      ? safe
      : `${safe.slice(0, MAX_BROWSER_BASE_SERVICE_NAME_LENGTH)}-web`;
  }
  return `${safe.slice(0, MAX_BROWSER_BASE_SERVICE_NAME_LENGTH)}-web`;
}

/** Resolves a browser record's optional `ts` and `timeUnixNano` into both ISO-8601 and `HrTime`. */
export function resolveBrowserTimestamp(
  ts?: string,
  timeUnixNano?: string,
): { ts: string; hrTime: HrTime } {
  if (timeUnixNano) {
    const hrTime = unixNanoToHrTime(timeUnixNano);
    return { ts: sanitizeIsoTimestamp(ts, hrTime), hrTime };
  }
  const hrTime = isoToHrTime(ts);
  return { ts: hrTimeToIso(hrTime), hrTime };
}

/** Maps OpenTelemetry `SeverityNumber` or `severityText` to a canonical wire log `level`. */
export function mapSeverityToLevel(
  severityNumber?: SeverityNumber,
  severityText?: string,
): LogTelemetryRecord['level'] {
  if (severityNumber !== undefined && severityNumber !== SeverityNumber.UNSPECIFIED) {
    if (severityNumber >= SeverityNumber.ERROR) return 'error';
    if (severityNumber >= SeverityNumber.WARN) return 'warn';
    if (severityNumber >= SeverityNumber.INFO) return 'info';
    return 'debug';
  }
  const lower = severityText?.toLowerCase();
  if (lower === 'debug' || lower === 'info' || lower === 'warn' || lower === 'error') {
    return lower;
  }
  return 'info';
}

/** Validates a structured log event code or returns `'UNSAFE_LOG_EVENT'`. */
export function sanitizeEventName(raw: unknown): string {
  if (typeof raw === 'string' && SAFE_LOG_EVENT_CODE_PATTERN.test(raw) && !matchesSecretPattern(raw)) {
    return raw;
  }
  return UNSAFE_LOG_EVENT_FALLBACK;
}

/** Validates a metric instrument name (`1..160` chars, no `?`/`#`) or falls back to `'metric'`. */
export function sanitizeMetricName(raw: string): string {
  const redacted = redactString(raw);
  if (/[?#]/.test(raw) || !SAFE_METRIC_NAME_PATTERN.test(redacted)) {
    return 'metric';
  }
  return redacted;
}

/** Validates a span event name (`1..120` chars, no `?`/`#`), redacting unsafe names. */
export function sanitizeSpanEventName(raw: string): string {
  const redacted = redactString(raw);
  if (redacted.length === 0) return 'event';
  if (/[?#]/.test(raw) || !SAFE_SPAN_EVENT_NAME_PATTERN.test(redacted)) {
    return TELEMETRY_REDACTED_VALUE;
  }
  return redacted;
}

/** Validates an optional UCUM/metric unit string (`<= 32` chars, no `?`/`#`). */
export function sanitizeUnit(raw?: string): string | undefined {
  if (!raw || /[?#]/.test(raw)) return undefined;
  const cleaned = redactString(raw).slice(0, MAX_METRIC_UNIT_CHARS);
  return cleaned.length > 0 && cleaned !== TELEMETRY_REDACTED_VALUE ? cleaned : undefined;
}

/** Returns `raw` when it is a valid lowercase 32-hex-character trace ID, or `undefined` otherwise. */
export function sanitizeTraceId(raw: unknown): string | undefined {
  return typeof raw === 'string' && TRACE_ID_HEX_PATTERN.test(raw) ? raw : undefined;
}

/** Returns `raw` when it is a valid lowercase 16-hex-character span ID, or `undefined` otherwise. */
export function sanitizeSpanId(raw: unknown): string | undefined {
  return typeof raw === 'string' && SPAN_ID_HEX_PATTERN.test(raw) ? raw : undefined;
}

/** Filters an untrusted stack-frame array down to at most `6` safe repo-relative or `node:` frames. */
export function sanitizeFrames(rawFrames: unknown): string[] | undefined {
  if (!Array.isArray(rawFrames)) return undefined;
  const safe: string[] = [];
  for (const frame of rawFrames) {
    if (safe.length >= MAX_TELEMETRY_ERROR_FRAMES) break;
    if (typeof frame !== 'string') continue;
    const normalized = frame.replaceAll('\\', '/').trim();
    if (
      normalized.length <= MAX_TELEMETRY_ERROR_FRAME_LENGTH &&
      !normalized.includes('..') &&
      !matchesSecretPattern(frame) &&
      SAFE_STACK_FRAME_PATTERN.test(normalized)
    ) {
      safe.push(normalized);
    }
  }
  return safe.length > 0 ? safe : undefined;
}

/** Validates and normalizes untrusted `{ type, code, frames }` error metadata into {@link SafeErrorInfo}. */
export function sanitizeSafeErrorInfo(raw: {
  type?: unknown;
  code?: unknown;
  frames?: unknown;
}): SafeErrorInfo | undefined {
  if (raw.type === undefined && raw.code === undefined) return undefined;
  const type =
    typeof raw.type === 'string' &&
    SAFE_ERROR_TYPE_REGEX.test(raw.type) &&
    !matchesSecretPattern(raw.type)
      ? raw.type
      : 'Error';
  const code =
    typeof raw.code === 'string' &&
    SAFE_ERROR_CODE_REGEX.test(raw.code) &&
    !matchesSecretPattern(raw.code)
      ? raw.code
      : DEFAULT_SAFE_ERROR_CODE;
  const frames = sanitizeFrames(raw.frames);
  return frames ? { type, code, frames } : { type, code };
}

/** Extracts `SafeErrorInfo` from a completed `ReadableSpan`'s recorded exception, event, or `ERROR` status. */
export function extractSpanError(
  span: ReadableSpan,
  safeAttrs: Record<string, string | number | boolean>,
): SafeErrorInfo | undefined {
  const recorded = getRecordedErrorInfo(span);
  if (recorded) return recorded;

  const exceptionEvent = span.events.find((event) => event.name === 'exception');
  if (exceptionEvent) {
    const stacktrace = exceptionEvent.attributes?.['exception.stacktrace'];
    return sanitizeSafeErrorInfo({
      type: exceptionEvent.attributes?.['exception.type'],
      code: exceptionEvent.attributes?.['exception.message'],
      frames: typeof stacktrace === 'string' ? stacktrace.split('\n') : undefined,
    });
  }

  if (span.status.code === SpanStatusCode.ERROR) {
    const codeCandidate = span.status.message ?? safeAttrs['error.code'];
    return normalizeError(typeof codeCandidate === 'string' ? codeCandidate : DEFAULT_SAFE_ERROR_CODE);
  }
  return undefined;
}

/** Sanitizes and caps non-exception `TimedEvent` entries from a span (`<= 64` events). */
export function sanitizeSpanEvents(
  events: readonly TimedEvent[],
): NonNullable<TraceTelemetryRecord['events']> {
  const out: NonNullable<TraceTelemetryRecord['events']> = [];
  for (const event of events) {
    if (out.length >= MAX_SANITIZED_SPAN_EVENTS) break;
    if (event.name === 'exception') continue;
    const name = sanitizeSpanEventName(event.name);
    const attrs = event.attributes
      ? sanitizeAttributes(event.attributes as Record<string, unknown>)
      : {};
    out.push(
      Object.keys(attrs).length > 0
        ? { ts: hrTimeToIso(event.time), name, attrs }
        : { ts: hrTimeToIso(event.time), name },
    );
  }
  return out;
}

/** Sanitizes and caps causal span links (`<= 32` valid `{ traceId, spanId }` entries). */
export function sanitizeSpanLinks(
  links: readonly { context?: { traceId?: unknown; spanId?: unknown }; traceId?: unknown; spanId?: unknown }[],
): NonNullable<TraceTelemetryRecord['links']> {
  const out: NonNullable<TraceTelemetryRecord['links']> = [];
  for (const link of links) {
    if (out.length >= MAX_SANITIZED_SPAN_LINKS) break;
    const traceId = sanitizeTraceId(link.context ? link.context.traceId : link.traceId);
    const spanId = sanitizeSpanId(link.context ? link.context.spanId : link.spanId);
    if (traceId && spanId) {
      out.push({ traceId, spanId });
    }
  }
  return out;
}

/** Sanitizes explicit histogram bucket boundaries (`<= 64`) and non-negative integer counts (`<= 65`). */
export function sanitizeMetricBuckets(
  raw: { boundaries: readonly number[]; counts: readonly number[] } | undefined,
): MetricTelemetryRecord['buckets'] | undefined {
  if (!raw) return undefined;
  const boundaries = raw.boundaries.filter((b) => Number.isFinite(b)).slice(0, MAX_HISTOGRAM_BOUNDARIES);
  const counts = raw.counts
    .slice(0, MAX_HISTOGRAM_COUNTS)
    .map((c) => (Number.isFinite(c) && c >= 0 ? Math.floor(c) : 0));
  return { boundaries, counts };
}
