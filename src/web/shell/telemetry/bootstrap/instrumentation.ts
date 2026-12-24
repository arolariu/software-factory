import {
  SpanStatusCode,
  TraceFlags,
  type Attributes,
  type Context,
  type HrTime,
  type Link,
  type Span,
  type SpanKind,
} from '@opentelemetry/api';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  TraceIdRatioBasedSampler,
  type ReadableSpan,
  type Sampler,
  type SamplingResult,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import type { BrowserIngestRecord, SafeErrorInfo } from '../../../../shared/core/telemetry-schemas.js';
import { routeTemplateOf } from '../../routing/routes.js';
import {
  HARD_BLOCKED_KEY_SUBSTRINGS,
  MAX_ATTR_KEY_LENGTH,
  MAX_ATTR_STRING_LENGTH,
  MAX_ERROR_CAUSE_DEPTH,
  MAX_ERROR_FRAME_LENGTH,
  MAX_ERROR_FRAMES,
  MAX_EVENTS,
  SAFE_ERROR_CODE_REGEX,
  SAFE_ERROR_TYPE_REGEX,
  SECRET_VALUE_PATTERNS,
  SPAN_KIND_TO_WIRE,
  SPAN_STATUS_TO_WIRE,
} from '../constants.js';

/** Minimal transport sink consumed by {@link BrowserIngestSpanProcessor}. */
export interface BrowserIngestRecordSink {
  /** Whether telemetry collection is currently active. */
  readonly enabled: boolean;
  /** Enqueues a sanitized trace, metric, or log record for batched delivery. */
  enqueue(record: BrowserIngestRecord): void;
  /** Flushes queued records to the server ingest endpoint. */
  flush(): Promise<void>;
  /** Stops background timers and clears queued state. */
  shutdown(): Promise<void>;
}

const spanSafeErrors = new WeakMap<object, SafeErrorInfo>();

/** Associates a sanitized {@link SafeErrorInfo} descriptor with an in-flight OpenTelemetry span. */
export function setSpanSafeError(span: Span, error: SafeErrorInfo): void {
  spanSafeErrors.set(span as object, error);
}

/** Reads any sanitized {@link SafeErrorInfo} previously attached to `span` via {@link setSpanSafeError}. */
export function getSpanSafeError(span: object): SafeErrorInfo | undefined {
  return spanSafeErrors.get(span);
}

function matchesSecretPattern(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function isHardBlockedKey(key: string): boolean {
  const lower = key.toLowerCase();
  const normalized = lower.replaceAll('-', '_');
  return HARD_BLOCKED_KEY_SUBSTRINGS.some((blocked) => lower.includes(blocked) || normalized.includes(blocked));
}

/**
 * Strips sensitive keys, control characters, and credential-like values from browser telemetry attributes.
 */
export function sanitizeBrowserAttrs(
  attrs: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const safe: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(attrs)) {
    if (!key || key.length > MAX_ATTR_KEY_LENGTH || isHardBlockedKey(key)) continue;
    const value: unknown = attrs[key];
    if (typeof value === 'string') {
      const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
      if (!cleaned) continue;
      safe[key] = matchesSecretPattern(value) || matchesSecretPattern(cleaned)
        ? '[REDACTED]'
        : cleaned.slice(0, MAX_ATTR_STRING_LENGTH);
    } else if (typeof value === 'boolean') {
      safe[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      safe[key] = value;
    }
  }
  return safe;
}

function ownProperty(target: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function extractSafeType(error: object): string {
  const ctorName = typeof error.constructor === 'function' ? error.constructor.name : undefined;
  if (typeof ctorName === 'string' && ctorName !== 'Object' && ctorName !== 'Error' && SAFE_ERROR_TYPE_REGEX.test(ctorName)) {
    return ctorName;
  }
  const ownName = ownProperty(error, 'name');
  if (typeof ownName === 'string' && SAFE_ERROR_TYPE_REGEX.test(ownName)) {
    return ownName;
  }
  return 'Error';
}

function extractSafeCode(error: object, depth = 0, seen = new Set<object>()): string | undefined {
  if (depth > MAX_ERROR_CAUSE_DEPTH || seen.has(error)) return undefined;
  seen.add(error);

  const rawCode = ownProperty(error, 'code');
  if (typeof rawCode === 'string' && SAFE_ERROR_CODE_REGEX.test(rawCode) && !matchesSecretPattern(rawCode)) {
    return rawCode;
  }

  const rawStatus = ownProperty(error, 'status') ?? ownProperty(error, 'statusCode');
  if (typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599) {
    return `HTTP_${rawStatus}`;
  }

  const cause = ownProperty(error, 'cause');
  if (typeof cause === 'object' && cause !== null) {
    return extractSafeCode(cause, depth + 1, seen);
  }
  return undefined;
}

function normalizeBrowserFrame(rawLocation: string): string | undefined {
  const normalized = rawLocation.replaceAll('\\', '/').trim();
  if (!normalized || normalized.includes('node_modules/')) return undefined;

  const assetsMatch = /(?:^|\/)(assets\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?::(\d+))?/.exec(normalized);
  if (assetsMatch) {
    return assetsMatch[3]
      ? `${assetsMatch[1]}:${assetsMatch[2]}:${assetsMatch[3]}`
      : `${assetsMatch[1]}:${assetsMatch[2]}`;
  }

  const srcMatch = /(?:^|\/)((?:src|dist)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?/.exec(normalized);
  if (srcMatch) {
    return `${srcMatch[1]}:${srcMatch[2]}`;
  }
  return undefined;
}

function extractBrowserFrames(stack: unknown): string[] {
  if (typeof stack !== 'string') return [];
  const frames: string[] = [];
  for (const line of stack.split(/\r?\n/)) {
    if (frames.length >= MAX_ERROR_FRAMES) break;
    const match = /^\s*at\s+(?:.+?\((.+)\)|(.+))$/.exec(line);
    const location = match ? (match[1] ?? match[2]) : undefined;
    if (!location) continue;
    const frame = normalizeBrowserFrame(location);
    if (frame && frame.length <= MAX_ERROR_FRAME_LENGTH && !matchesSecretPattern(frame)) {
      frames.push(frame);
    }
  }
  return frames;
}

/**
 * Converts an arbitrary thrown value into a secret-free {@link SafeErrorInfo} record with bounded app frames.
 */
export function normalizeBrowserError(error: unknown, fallbackCode = 'UI_ERROR'): SafeErrorInfo {
  const safeFallback = SAFE_ERROR_CODE_REGEX.test(fallbackCode) && !matchesSecretPattern(fallbackCode)
    ? fallbackCode
    : 'UI_ERROR';

  if (typeof error === 'string') {
    const code = SAFE_ERROR_CODE_REGEX.test(error) && !matchesSecretPattern(error) ? error : safeFallback;
    return { type: 'Error', code };
  }

  if (typeof error === 'object' && error !== null) {
    const type = extractSafeType(error);
    const code = extractSafeCode(error) ?? safeFallback;
    const stack = error instanceof Error ? error.stack : ownProperty(error, 'stack');
    const frames = extractBrowserFrames(stack);
    return frames.length > 0 ? { type, code, frames } : { type, code };
  }

  return { type: 'Error', code: safeFallback };
}

/** Converts an OpenTelemetry `[seconds, nanoseconds]` tuple into an unsigned nanosecond decimal string. */
export function hrTimeToUnixNano(hrTime: HrTime): string {
  const seconds = BigInt(Math.max(0, Math.trunc(hrTime[0])));
  const nanos = BigInt(Math.max(0, Math.trunc(hrTime[1])));
  return (seconds * 1_000_000_000n + nanos).toString();
}

/** Converts an OpenTelemetry `[seconds, nanoseconds]` tuple into an ISO-8601 UTC timestamp string. */
export function hrTimeToIso(hrTime: HrTime): string {
  const ms = hrTime[0] * 1_000 + Math.floor(hrTime[1] / 1_000_000);
  return new Date(ms).toISOString();
}

/** Converts an OpenTelemetry duration tuple into milliseconds rounded to microsecond precision. */
export function hrTimeToMs(hrTime: HrTime): number {
  const ms = hrTime[0] * 1_000 + hrTime[1] / 1_000_000;
  return ms > 0 ? Math.round(ms * 1_000) / 1_000 : 0;
}

/** Captures the current wall-clock timestamp as both ISO-8601 UTC and unsigned Unix nanoseconds. */
export function nowUnixNano(): { ts: string; timeUnixNano: string } {
  const ms = Date.now();
  return {
    ts: new Date(ms).toISOString(),
    timeUnixNano: (BigInt(ms) * 1_000_000n).toString(),
  };
}

/** Resolves the normalized portal route template for `window.location.href`. */
export function currentRouteTemplate(): string {
  return routeTemplateOf(new URL(location.href));
}

/** Converts epoch milliseconds into an OpenTelemetry `[seconds, nanoseconds]` tuple. */
export function msToHrTime(ms: number): HrTime {
  const seconds = Math.trunc(ms / 1_000);
  const nanos = Math.trunc((ms - seconds * 1_000) * 1_000_000);
  return [seconds, nanos];
}

/** Clamps negative durations to `0` and rounds positive millisecond measurements to `0.001` ms. */
export function roundMs(value: number): number {
  return value > 0 ? Math.round(value * 1_000) / 1_000 : 0;
}

/**
 * Mutable ratio sampler starting in `AlwaysOffSampler` mode until `/api/telemetry/config` supplies `samplingRatio`.
 */
export class DynamicRatioSampler implements Sampler {
  #delegate: Sampler = new AlwaysOffSampler();

  /** Updates the active sampling ratio (`<= 0` off, `>= 1` always on, `(0, 1)` trace-id ratio). */
  setRatio(ratio: number): void {
    if (!Number.isFinite(ratio) || ratio >= 1) {
      this.#delegate = new AlwaysOnSampler();
    } else if (ratio <= 0) {
      this.#delegate = new AlwaysOffSampler();
    } else {
      this.#delegate = new TraceIdRatioBasedSampler(ratio);
    }
  }

  /** Evaluates sampling for a newly started span using the current delegate sampler. */
  shouldSample(
    ctx: Context,
    traceId: string,
    spanName: string,
    spanKind: SpanKind,
    attributes: Attributes,
    links: Link[],
  ): SamplingResult {
    return this.#delegate.shouldSample(ctx, traceId, spanName, spanKind, attributes, links);
  }

  /** Returns a diagnostic description of the sampler and its active delegate. */
  toString(): string {
    return `DynamicRatioSampler{${this.#delegate.toString()}}`;
  }
}

/**
 * OpenTelemetry `SpanProcessor` that sanitizes completed sampled spans and enqueues wire trace records.
 */
export class BrowserIngestSpanProcessor implements SpanProcessor {
  readonly #sink: BrowserIngestRecordSink;

  constructor(sink: BrowserIngestRecordSink) {
    this.#sink = sink;
  }

  /** No-op on span start; spans are serialized when ended. */
  onStart(): void {
    // Spans are converted and enqueued on completion.
  }

  /** Sanitizes attributes, events, and error metadata for sampled spans and forwards them to the sink. */
  onEnd(span: ReadableSpan): void {
    if (!this.#sink.enabled) return;
    const sc = span.spanContext();
    if ((sc.traceFlags & TraceFlags.SAMPLED) !== TraceFlags.SAMPLED) return;
    const parentSpanId = span.parentSpanContext?.spanId;
    const attrs = sanitizeBrowserAttrs(span.attributes as Record<string, unknown>);
    const events = span.events
      .filter((event) => event.name !== 'exception')
      .slice(0, MAX_EVENTS)
      .map((event) => {
        const eventAttrs = sanitizeBrowserAttrs((event.attributes ?? {}) as Record<string, unknown>);
        return Object.keys(eventAttrs).length > 0
          ? { ts: hrTimeToIso(event.time), name: event.name, attrs: eventAttrs }
          : { ts: hrTimeToIso(event.time), name: event.name };
      });

    let safeError = getSpanSafeError(span as object);
    if (!safeError && span.status.code === SpanStatusCode.ERROR) {
      safeError = { type: 'Error', code: 'UI_SPAN_ERROR' };
    }

    this.#sink.enqueue({
      signal: 'trace',
      ts: hrTimeToIso(span.startTime),
      startTimeUnixNano: hrTimeToUnixNano(span.startTime),
      endTimeUnixNano: hrTimeToUnixNano(span.endTime),
      traceId: sc.traceId,
      spanId: sc.spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      name: span.name,
      kind: SPAN_KIND_TO_WIRE[span.kind],
      status: SPAN_STATUS_TO_WIRE[span.status.code],
      durationMs: hrTimeToMs(span.duration),
      attrs,
      ...(events.length > 0 ? { events } : {}),
      ...(safeError ? { error: safeError } : {}),
    });
  }

  /** Flushes queued records in the underlying batch sink. */
  forceFlush(): Promise<void> {
    return this.#sink.flush();
  }

  /** Shuts down the underlying batch sink. */
  shutdown(): Promise<void> {
    return this.#sink.shutdown();
  }
}
