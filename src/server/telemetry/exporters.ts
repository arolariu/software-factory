import {
  SeverityNumber,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  ValueType,
  type Attributes,
  type HrTime,
} from '@opentelemetry/api';
import { resourceFromAttributes, type Resource } from '@opentelemetry/resources';
import type { LogRecordExporter, ReadableLogRecord } from '@opentelemetry/sdk-logs';
import {
  AggregationTemporality,
  DataPointType,
  type InstrumentType,
  type MetricData,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import type { ReadableSpan, SpanExporter, TimedEvent } from '@opentelemetry/sdk-trace';
import type {
  BrowserIngestRecord,
  LogTelemetryRecord,
  MetricTelemetryRecord,
  SafeErrorInfo,
  TraceTelemetryRecord,
} from '../../shared/api/telemetry-schemas.js';
import { getRecordedErrorInfo } from './errors.js';
import {
  matchesSecretPattern,
  normalizeError,
  redactString,
  sanitizeAttributes,
  sanitizeDeploymentEnvironment,
  sanitizeResourceAttributes,
  sanitizeServiceName,
  sanitizeSpanName,
} from './sanitize.js';
import type { TelemetryRecordInput, TelemetrySink } from './sink.js';

type SpanExportCallback = Parameters<SpanExporter['export']>[1];
type MetricExportCallback = Parameters<PushMetricExporter['export']>[1];
type LogExportCallback = Parameters<LogRecordExporter['export']>[1];

const EXPORT_SUCCESS = { code: 0 } as const;
const MAX_EVENTS = 64;
const MAX_LINKS = 32;
const MAX_ERROR_FRAMES = 6;
const MAX_HISTOGRAM_BOUNDARIES = 64;
const MAX_HISTOGRAM_COUNTS = 65;
const MAX_SERVICE_NAME_LENGTH = 120;
const MAX_BROWSER_BASE_SERVICE_NAME_LENGTH = 116;
const SAFE_EVENT_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;
const SAFE_METRIC_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,159}$/;
const SAFE_SPAN_EVENT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,119}$/;
const SAFE_ERROR_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const SAFE_ERROR_CODE_PATTERN = /^[A-Z0-9_:-]{1,64}$/;
const SAFE_FRAME_PATTERN = /^(?:node:[A-Za-z0-9_./-]+|(?:assets|src|dist)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):\d+(?::\d+)?$/;
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
const UNIX_NANO_PATTERN = /^\d{1,22}$/;
const MIN_ISO_DATE_MS = 0; // 1970-01-01T00:00:00.000Z
const MAX_ISO_DATE_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z
const MAX_EPOCH_SECONDS = 253_402_300_799n;

const SPAN_KIND_TO_WIRE: Record<SpanKind, TraceTelemetryRecord['kind']> = {
  [SpanKind.INTERNAL]: 'internal',
  [SpanKind.SERVER]: 'server',
  [SpanKind.CLIENT]: 'client',
  [SpanKind.PRODUCER]: 'producer',
  [SpanKind.CONSUMER]: 'consumer',
};

const WIRE_KIND_TO_SPAN_KIND: Record<TraceTelemetryRecord['kind'], SpanKind> = {
  internal: SpanKind.INTERNAL,
  server: SpanKind.SERVER,
  client: SpanKind.CLIENT,
  producer: SpanKind.PRODUCER,
  consumer: SpanKind.CONSUMER,
};

const SPAN_STATUS_TO_WIRE: Record<SpanStatusCode, TraceTelemetryRecord['status']> = {
  [SpanStatusCode.UNSET]: 'unset',
  [SpanStatusCode.OK]: 'ok',
  [SpanStatusCode.ERROR]: 'error',
};

const WIRE_STATUS_TO_SPAN_STATUS: Record<TraceTelemetryRecord['status'], SpanStatusCode> = {
  unset: SpanStatusCode.UNSET,
  ok: SpanStatusCode.OK,
  error: SpanStatusCode.ERROR,
};

const LEVEL_TO_SEVERITY: Record<LogTelemetryRecord['level'], SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

function isValidEpochMs(ms: number): boolean {
  return Number.isFinite(ms) && ms >= MIN_ISO_DATE_MS && ms <= MAX_ISO_DATE_MS;
}

function msToHrTime(ms: number): HrTime {
  const safeMs = isValidEpochMs(ms) ? ms : Date.now();
  const seconds = Math.floor(safeMs / 1_000);
  const nanos = Math.round((safeMs - seconds * 1_000) * 1_000_000);
  return [seconds, nanos];
}

function hrTimeToIso(hrTime: HrTime): string {
  const [seconds, nanos] = hrTime;
  const ms = seconds * 1_000 + Math.floor(nanos / 1_000_000);
  return new Date(isValidEpochMs(ms) ? ms : Date.now()).toISOString();
}

function hrTimeToMs(hrTime: HrTime): number {
  const ms = hrTime[0] * 1_000 + hrTime[1] / 1_000_000;
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms * 1_000) / 1_000 : 0;
}

function unixNanoToHrTime(unixNano: string): HrTime {
  if (UNIX_NANO_PATTERN.test(unixNano)) {
    const ns = BigInt(unixNano);
    const seconds = ns / 1_000_000_000n;
    if (seconds <= MAX_EPOCH_SECONDS) {
      return [Number(seconds), Number(ns % 1_000_000_000n)];
    }
  }
  return msToHrTime(Date.now());
}

function isoToHrTime(iso?: string): HrTime {
  return msToHrTime(iso !== undefined ? Date.parse(iso) : Date.now());
}

function sanitizeIsoTimestamp(iso: string | undefined, fallbackHrTime?: HrTime): string {
  if (iso !== undefined) {
    const ms = Date.parse(iso);
    if (isValidEpochMs(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return fallbackHrTime ? hrTimeToIso(fallbackHrTime) : new Date().toISOString();
}

function durationHrTime(start: HrTime, end: HrTime): HrTime {
  let seconds = end[0] - start[0];
  let nanos = end[1] - start[1];
  if (nanos < 0) {
    seconds -= 1;
    nanos += 1_000_000_000;
  }
  return seconds < 0 ? [0, 0] : [seconds, nanos];
}

function serviceNameFromResource(resource: Resource, fallback: string): string {
  const raw = resource.attributes['service.name'];
  const name = typeof raw === 'string' && raw.trim().length > 0 ? redactString(raw) : fallback;
  return name.slice(0, MAX_SERVICE_NAME_LENGTH);
}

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

export function sanitizeEventName(raw: unknown): string {
  if (typeof raw === 'string' && SAFE_EVENT_CODE.test(raw) && !matchesSecretPattern(raw)) {
    return raw;
  }
  return 'UNSAFE_LOG_EVENT';
}

export function sanitizeMetricName(raw: string): string {
  const redacted = redactString(raw);
  if (/[?#]/.test(raw) || !SAFE_METRIC_NAME_PATTERN.test(redacted)) {
    return 'metric';
  }
  return redacted;
}

function sanitizeSpanEventName(raw: string): string {
  const redacted = redactString(raw);
  if (redacted.length === 0) return 'event';
  if (/[?#]/.test(raw) || !SAFE_SPAN_EVENT_NAME_PATTERN.test(redacted)) {
    return '[REDACTED]';
  }
  return redacted;
}

export function sanitizeUnit(raw?: string): string | undefined {
  if (!raw || /[?#]/.test(raw)) return undefined;
  const cleaned = redactString(raw).slice(0, 32);
  return cleaned.length > 0 && cleaned !== '[REDACTED]' ? cleaned : undefined;
}

export function sanitizeTraceId(raw: unknown): string | undefined {
  return typeof raw === 'string' && TRACE_ID_PATTERN.test(raw) ? raw : undefined;
}

export function sanitizeSpanId(raw: unknown): string | undefined {
  return typeof raw === 'string' && SPAN_ID_PATTERN.test(raw) ? raw : undefined;
}

export function sanitizeFrames(rawFrames: unknown): string[] | undefined {
  if (!Array.isArray(rawFrames)) return undefined;
  const safe: string[] = [];
  for (const frame of rawFrames) {
    if (safe.length >= MAX_ERROR_FRAMES) break;
    if (typeof frame !== 'string') continue;
    const normalized = frame.replaceAll('\\', '/').trim();
    if (
      normalized.length <= 200
      && !normalized.includes('..')
      && !matchesSecretPattern(frame)
      && SAFE_FRAME_PATTERN.test(normalized)
    ) {
      safe.push(normalized);
    }
  }
  return safe.length > 0 ? safe : undefined;
}

export function sanitizeSafeErrorInfo(raw: {
  type?: unknown;
  code?: unknown;
  frames?: unknown;
}): SafeErrorInfo | undefined {
  if (raw.type === undefined && raw.code === undefined) return undefined;
  const type = typeof raw.type === 'string'
    && SAFE_ERROR_TYPE_PATTERN.test(raw.type)
    && !matchesSecretPattern(raw.type)
    ? raw.type
    : 'Error';
  const code = typeof raw.code === 'string'
    && SAFE_ERROR_CODE_PATTERN.test(raw.code)
    && !matchesSecretPattern(raw.code)
    ? raw.code
    : 'INTERNAL_ERROR';
  const frames = sanitizeFrames(raw.frames);
  return frames ? { type, code, frames } : { type, code };
}

function extractSpanError(span: ReadableSpan, safeAttrs: Record<string, string | number | boolean>): SafeErrorInfo | undefined {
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
    return normalizeError(typeof codeCandidate === 'string' ? codeCandidate : 'INTERNAL_ERROR');
  }
  return undefined;
}

function sanitizeSpanEvents(events: readonly TimedEvent[]): NonNullable<TraceTelemetryRecord['events']> {
  const out: NonNullable<TraceTelemetryRecord['events']> = [];
  for (const event of events) {
    if (out.length >= MAX_EVENTS) break;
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

function sanitizeSpanLinks(
  links: readonly { context?: { traceId?: unknown; spanId?: unknown }; traceId?: unknown; spanId?: unknown }[],
): NonNullable<TraceTelemetryRecord['links']> {
  const out: NonNullable<TraceTelemetryRecord['links']> = [];
  for (const link of links) {
    if (out.length >= MAX_LINKS) break;
    const traceId = sanitizeTraceId(link.context ? link.context.traceId : link.traceId);
    const spanId = sanitizeSpanId(link.context ? link.context.spanId : link.spanId);
    if (traceId && spanId) {
      out.push({ traceId, spanId });
    }
  }
  return out;
}

function sanitizeMetricBuckets(
  raw: { boundaries: readonly number[]; counts: readonly number[] } | undefined,
): MetricTelemetryRecord['buckets'] | undefined {
  if (!raw) return undefined;
  const boundaries = raw.boundaries.filter((b) => Number.isFinite(b)).slice(0, MAX_HISTOGRAM_BOUNDARIES);
  const counts = raw.counts
    .slice(0, MAX_HISTOGRAM_COUNTS)
    .map((c) => (Number.isFinite(c) && c >= 0 ? Math.floor(c) : 0));
  return { boundaries, counts };
}

export class NdjsonSpanExporter implements SpanExporter {
  readonly #sink: TelemetrySink;
  readonly #defaultService: string;

  constructor(sink: TelemetrySink, defaultService = 'software-factory') {
    this.#sink = sink;
    this.#defaultService = defaultService;
  }

  export(spans: ReadableSpan[], resultCallback: SpanExportCallback): void {
    for (const span of spans) {
      const spanContext = span.spanContext();
      const parentSpanId = span.parentSpanContext?.spanId;
      const attrs = sanitizeAttributes(span.attributes as Record<string, unknown>);
      const events = sanitizeSpanEvents(span.events);
      const links = sanitizeSpanLinks(span.links);
      const error = extractSpanError(span, attrs);

      this.#sink.write({
        signal: 'trace',
        ts: hrTimeToIso(span.startTime),
        source: 'server',
        service: serviceNameFromResource(span.resource, this.#defaultService),
        traceId: spanContext.traceId,
        spanId: spanContext.spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        name: sanitizeSpanName(span.name, span.kind),
        kind: SPAN_KIND_TO_WIRE[span.kind],
        status: SPAN_STATUS_TO_WIRE[span.status.code],
        durationMs: hrTimeToMs(span.duration),
        attrs,
        ...(events.length > 0 ? { events } : {}),
        ...(links.length > 0 ? { links } : {}),
        ...(error ? { error } : {}),
      });
    }
    resultCallback(EXPORT_SUCCESS);
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

export class NdjsonMetricExporter implements PushMetricExporter {
  readonly #sink: TelemetrySink;
  readonly #defaultService: string;

  constructor(sink: TelemetrySink, defaultService = 'software-factory') {
    this.#sink = sink;
    this.#defaultService = defaultService;
  }

  selectAggregationTemporality(_instrumentType?: InstrumentType): AggregationTemporality {
    return AggregationTemporality.DELTA;
  }

  export(metrics: ResourceMetrics, resultCallback: MetricExportCallback): void {
    const service = serviceNameFromResource(metrics.resource, this.#defaultService);

    for (const scopeMetrics of metrics.scopeMetrics) {
      for (const metricData of scopeMetrics.metrics) {
        const name = sanitizeMetricName(metricData.descriptor.name);
        const unit = sanitizeUnit(metricData.descriptor.unit);
        const temporality = metricData.aggregationTemporality === AggregationTemporality.DELTA
          ? 'delta'
          : 'cumulative';

        if (metricData.dataPointType === DataPointType.SUM || metricData.dataPointType === DataPointType.GAUGE) {
          const kind = metricData.dataPointType === DataPointType.GAUGE
            ? 'gauge'
            : metricData.isMonotonic
            ? 'counter'
            : 'up_down_counter';
          for (const dp of metricData.dataPoints) {
            this.#sink.write({
              signal: 'metric',
              ts: hrTimeToIso(dp.endTime),
              startTs: hrTimeToIso(dp.startTime),
              temporality,
              source: 'server',
              service,
              name,
              kind,
              ...(unit ? { unit } : {}),
              attrs: sanitizeAttributes(dp.attributes as Record<string, unknown>, { forMetric: true }),
              value: dp.value,
            });
          }
        } else if (metricData.dataPointType === DataPointType.HISTOGRAM) {
          for (const dp of metricData.dataPoints) {
            const buckets = sanitizeMetricBuckets(dp.value.buckets);
            this.#sink.write({
              signal: 'metric',
              ts: hrTimeToIso(dp.endTime),
              startTs: hrTimeToIso(dp.startTime),
              temporality,
              source: 'server',
              service,
              name,
              kind: 'histogram',
              ...(unit ? { unit } : {}),
              attrs: sanitizeAttributes(dp.attributes as Record<string, unknown>, { forMetric: true }),
              count: dp.value.count,
              ...(dp.value.sum !== undefined ? { sum: dp.value.sum } : {}),
              ...(dp.value.min !== undefined ? { min: dp.value.min } : {}),
              ...(dp.value.max !== undefined ? { max: dp.value.max } : {}),
              ...(buckets ? { buckets } : {}),
            });
          }
        } else {
          for (const dp of metricData.dataPoints) {
            this.#sink.write({
              signal: 'metric',
              ts: hrTimeToIso(dp.endTime),
              startTs: hrTimeToIso(dp.startTime),
              temporality,
              source: 'server',
              service,
              name,
              kind: 'histogram',
              ...(unit ? { unit } : {}),
              attrs: sanitizeAttributes(dp.attributes as Record<string, unknown>, { forMetric: true }),
              count: dp.value.count,
              ...(dp.value.sum !== undefined ? { sum: dp.value.sum } : {}),
              ...(dp.value.min !== undefined ? { min: dp.value.min } : {}),
              ...(dp.value.max !== undefined ? { max: dp.value.max } : {}),
            });
          }
        }
      }
    }

    resultCallback(EXPORT_SUCCESS);
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

export class NdjsonLogRecordExporter implements LogRecordExporter {
  readonly #sink: TelemetrySink;
  readonly #defaultService: string;

  constructor(sink: TelemetrySink, defaultService = 'software-factory') {
    this.#sink = sink;
    this.#defaultService = defaultService;
  }

  export(records: ReadableLogRecord[], resultCallback: LogExportCallback): void {
    for (const record of records) {
      const rawAttrs = record.attributes as Record<string, unknown>;
      const attrs = sanitizeAttributes(rawAttrs);
      const traceId = sanitizeTraceId(record.spanContext?.traceId) ?? sanitizeTraceId(rawAttrs['trace_id']);
      const spanId = sanitizeSpanId(record.spanContext?.spanId) ?? sanitizeSpanId(rawAttrs['span_id']);
      const error = sanitizeSafeErrorInfo({
        type: rawAttrs['error.type'],
        code: rawAttrs['error.code'],
        frames: rawAttrs['error.frames'],
      });

      this.#sink.write({
        signal: 'log',
        ts: hrTimeToIso(record.hrTime),
        source: 'server',
        service: serviceNameFromResource(record.resource, this.#defaultService),
        ...(traceId ? { traceId } : {}),
        ...(spanId ? { spanId } : {}),
        level: mapSeverityToLevel(record.severityNumber, record.severityText),
        event: sanitizeEventName(record.body ?? record.eventName),
        attrs,
        ...(error ? { error } : {}),
      });
    }
    resultCallback(EXPORT_SUCCESS);
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

function browserServiceName(serviceName: string): string {
  const safe = redactString(serviceName) || 'software-factory';
  if (safe.endsWith('-web')) {
    return safe.length <= MAX_SERVICE_NAME_LENGTH
      ? safe
      : `${safe.slice(0, MAX_BROWSER_BASE_SERVICE_NAME_LENGTH)}-web`;
  }
  return `${safe.slice(0, MAX_BROWSER_BASE_SERVICE_NAME_LENGTH)}-web`;
}

function resolveBrowserTimestamp(ts?: string, timeUnixNano?: string): { ts: string; hrTime: HrTime } {
  if (timeUnixNano) {
    const hrTime = unixNanoToHrTime(timeUnixNano);
    return { ts: sanitizeIsoTimestamp(ts, hrTime), hrTime };
  }
  const hrTime = isoToHrTime(ts);
  return { ts: hrTimeToIso(hrTime), hrTime };
}

export function sanitizeBrowserIngestRecord(
  record: BrowserIngestRecord,
  serviceName = 'software-factory',
): TelemetryRecordInput {
  const service = browserServiceName(serviceName);

  if (record.signal === 'trace') {
    const spanKind = WIRE_KIND_TO_SPAN_KIND[record.kind];
    const startTime = unixNanoToHrTime(record.startTimeUnixNano);
    const error = record.error ? sanitizeSafeErrorInfo(record.error) : undefined;
    const links = record.links ? sanitizeSpanLinks(record.links) : [];
    const events = (record.events ?? []).slice(0, MAX_EVENTS).map((event) => {
      const name = sanitizeSpanEventName(event.name);
      const attrs = event.attrs ? sanitizeAttributes(event.attrs) : {};
      const eventTs = sanitizeIsoTimestamp(event.ts);
      return Object.keys(attrs).length > 0
        ? { ts: eventTs, name, attrs }
        : { ts: eventTs, name };
    });

    return {
      signal: 'trace',
      ts: sanitizeIsoTimestamp(record.ts, startTime),
      source: 'browser',
      service,
      traceId: record.traceId,
      spanId: record.spanId,
      ...(record.parentSpanId ? { parentSpanId: record.parentSpanId } : {}),
      name: sanitizeSpanName(record.name, spanKind),
      kind: record.kind,
      status: record.status,
      durationMs: Number.isFinite(record.durationMs) ? Math.max(0, record.durationMs) : 0,
      attrs: sanitizeAttributes(record.attrs),
      ...(events.length > 0 ? { events } : {}),
      ...(links.length > 0 ? { links } : {}),
      ...(error ? { error } : {}),
    };
  }

  const { ts } = resolveBrowserTimestamp(record.ts, record.timeUnixNano);

  if (record.signal === 'metric') {
    const unit = sanitizeUnit(record.unit);
    const buckets = sanitizeMetricBuckets(record.buckets);
    return {
      signal: 'metric',
      ts,
      temporality: 'delta',
      source: 'browser',
      service,
      ...(record.traceId ? { traceId: record.traceId } : {}),
      ...(record.spanId ? { spanId: record.spanId } : {}),
      name: sanitizeMetricName(record.name),
      kind: record.kind,
      ...(unit ? { unit } : {}),
      attrs: sanitizeAttributes(record.attrs, { forMetric: true }),
      ...(record.value !== undefined ? { value: record.value } : {}),
      ...(record.count !== undefined ? { count: record.count } : {}),
      ...(record.sum !== undefined ? { sum: record.sum } : {}),
      ...(record.min !== undefined ? { min: record.min } : {}),
      ...(record.max !== undefined ? { max: record.max } : {}),
      ...(buckets ? { buckets } : {}),
    };
  }

  const error = record.error ? sanitizeSafeErrorInfo(record.error) : undefined;
  return {
    signal: 'log',
    ts,
    source: 'browser',
    service,
    ...(record.traceId ? { traceId: record.traceId } : {}),
    ...(record.spanId ? { spanId: record.spanId } : {}),
    level: record.level,
    event: sanitizeEventName(record.event),
    attrs: sanitizeAttributes(record.attrs),
    ...(error ? { error } : {}),
  };
}

export interface BrowserOtlpServiceConfig {
  serviceName: string;
  serviceVersion: string;
  deploymentEnvironment: string;
  resourceAttributes?: Readonly<Record<string, string>>;
}

export interface BrowserOtlpExporters {
  trace?: SpanExporter | undefined;
  metric?: PushMetricExporter | undefined;
  log?: LogRecordExporter | undefined;
}

type BrowserMetricIngestRecord = Extract<BrowserIngestRecord, { signal: 'metric' }>;

interface BrowserMetricDescriptor {
  name: string;
  description: string;
  unit: string;
  valueType: ValueType;
}

type AggregatedBrowserSeries =
  | {
      kind: 'counter' | 'up_down_counter' | 'gauge';
      descriptor: BrowserMetricDescriptor;
      attributes: Record<string, string | number | boolean>;
      startTime: HrTime;
      endTime: HrTime;
      value: number;
    }
  | {
      kind: 'histogram';
      descriptor: BrowserMetricDescriptor;
      attributes: Record<string, string | number | boolean>;
      startTime: HrTime;
      endTime: HrTime;
      boundaries: readonly number[];
      bucketCounts: number[];
      count: number;
      sum?: number | undefined;
      min?: number | undefined;
      max?: number | undefined;
    };

export interface BrowserMetricAggregator {
  ingest(records: readonly BrowserMetricIngestRecord[]): MetricData[];
  size(): number;
}

const DEFAULT_MAX_BROWSER_METRIC_SERIES = 2_000;
const DEFAULT_HISTOGRAM_MS_BOUNDARIES: readonly number[] = [
  5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000,
];
export const DEFAULT_HISTOGRAM_S_BOUNDARIES: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
];

function histogramBoundariesForUnit(unit: string): readonly number[] {
  return unit === 's' ? DEFAULT_HISTOGRAM_S_BOUNDARIES : DEFAULT_HISTOGRAM_MS_BOUNDARIES;
}

function addHistogramObservation(
  boundaries: readonly number[],
  bucketCounts: number[],
  record: BrowserMetricIngestRecord,
  countDelta: number,
): void {
  if (countDelta <= 0) return;
  let obs: number | undefined;
  if (record.value !== undefined && Number.isFinite(record.value)) {
    obs = record.value;
  } else if (record.sum !== undefined && Number.isFinite(record.sum)) {
    obs = record.sum / countDelta;
  }
  let bucketIndex = boundaries.length;
  if (obs !== undefined && Number.isFinite(obs)) {
    for (let i = 0; i < boundaries.length; i += 1) {
      if (obs <= boundaries[i]!) {
        bucketIndex = i;
        break;
      }
    }
  }
  bucketCounts[bucketIndex] = (bucketCounts[bucketIndex] ?? 0) + countDelta;
}

function compareHrTime(a: HrTime, b: HrTime): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] - b[1];
}

function maxHrTime(a: HrTime, b: HrTime): HrTime {
  return compareHrTime(a, b) >= 0 ? a : b;
}

function browserSeriesKey(
  kind: BrowserMetricIngestRecord['kind'],
  name: string,
  unit: string,
  attributes: Record<string, string | number | boolean>,
): string {
  const sortedEntries = Object.keys(attributes)
    .sort()
    .map((key) => [key, attributes[key]] as const);
  return `${kind}\0${name}\0${unit}\0${JSON.stringify(sortedEntries)}`;
}

function seriesToMetricData(series: AggregatedBrowserSeries): MetricData {
  if (series.kind === 'histogram') {
    return {
      descriptor: series.descriptor,
      aggregationTemporality: AggregationTemporality.CUMULATIVE,
      dataPointType: DataPointType.HISTOGRAM,
      dataPoints: [{
        startTime: series.startTime,
        endTime: series.endTime,
        attributes: series.attributes,
        value: {
          buckets: { boundaries: [...series.boundaries], counts: [...series.bucketCounts] },
          count: series.count,
          ...(series.sum !== undefined ? { sum: series.sum } : {}),
          ...(series.min !== undefined ? { min: series.min } : {}),
          ...(series.max !== undefined ? { max: series.max } : {}),
        },
      }],
    };
  }
  if (series.kind === 'gauge') {
    return {
      descriptor: series.descriptor,
      aggregationTemporality: AggregationTemporality.CUMULATIVE,
      dataPointType: DataPointType.GAUGE,
      dataPoints: [{
        startTime: series.startTime,
        endTime: series.endTime,
        attributes: series.attributes,
        value: series.value,
      }],
    };
  }
  return {
    descriptor: series.descriptor,
    aggregationTemporality: AggregationTemporality.CUMULATIVE,
    dataPointType: DataPointType.SUM,
    isMonotonic: series.kind === 'counter',
    dataPoints: [{
      startTime: series.startTime,
      endTime: series.endTime,
      attributes: series.attributes,
      value: series.value,
    }],
  };
}

export function createBrowserMetricAggregator(
  maxSeries = DEFAULT_MAX_BROWSER_METRIC_SERIES,
): BrowserMetricAggregator {
  const cap = Math.max(1, Math.floor(maxSeries));
  const seriesMap = new Map<string, AggregatedBrowserSeries>();

  return {
    ingest(records: readonly BrowserMetricIngestRecord[]): MetricData[] {
      const touched = new Map<string, AggregatedBrowserSeries>();
      for (const record of records) {
        const { hrTime: observedTime } = resolveBrowserTimestamp(record.ts, record.timeUnixNano);
        const name = sanitizeMetricName(record.name);
        const unit = sanitizeUnit(record.unit) ?? '';
        const attributes = sanitizeAttributes(record.attrs, { forMetric: true });
        const key = browserSeriesKey(record.kind, name, unit, attributes);

        let entry = seriesMap.get(key);
        if (entry) {
          seriesMap.delete(key);
          entry.endTime = maxHrTime(entry.endTime, observedTime);
          if (entry.kind === 'histogram') {
            const countDelta = Math.max(0, record.count ?? 0);
            entry.count += countDelta;
            addHistogramObservation(entry.boundaries, entry.bucketCounts, record, countDelta);
            if (record.sum !== undefined) {
              entry.sum = (entry.sum ?? 0) + record.sum;
            }
            if (record.min !== undefined) {
              entry.min = entry.min === undefined ? record.min : Math.min(entry.min, record.min);
            }
            if (record.max !== undefined) {
              entry.max = entry.max === undefined ? record.max : Math.max(entry.max, record.max);
            }
          } else if (entry.kind === 'gauge') {
            entry.value = record.value ?? 0;
          } else {
            const delta = entry.kind === 'counter' ? Math.max(0, record.value ?? 0) : (record.value ?? 0);
            entry.value += delta;
          }
          seriesMap.set(key, entry);
        } else {
          if (seriesMap.size >= cap) {
            const oldestKey = seriesMap.keys().next().value;
            if (oldestKey !== undefined) seriesMap.delete(oldestKey);
          }
          const descriptor: BrowserMetricDescriptor = {
            name,
            description: '',
            unit,
            valueType: ValueType.DOUBLE,
          };
          if (record.kind === 'histogram') {
            const boundaries = histogramBoundariesForUnit(unit);
            const bucketCounts = new Array<number>(boundaries.length + 1).fill(0);
            const countDelta = Math.max(0, record.count ?? 0);
            addHistogramObservation(boundaries, bucketCounts, record, countDelta);
            entry = {
              kind: 'histogram',
              descriptor,
              attributes,
              startTime: observedTime,
              endTime: observedTime,
              boundaries,
              bucketCounts,
              count: countDelta,
              ...(record.sum !== undefined ? { sum: record.sum } : {}),
              ...(record.min !== undefined ? { min: record.min } : {}),
              ...(record.max !== undefined ? { max: record.max } : {}),
            };
          } else if (record.kind === 'gauge') {
            entry = {
              kind: 'gauge',
              descriptor,
              attributes,
              startTime: observedTime,
              endTime: observedTime,
              value: record.value ?? 0,
            };
          } else {
            entry = {
              kind: record.kind,
              descriptor,
              attributes,
              startTime: observedTime,
              endTime: observedTime,
              value: record.kind === 'counter' ? Math.max(0, record.value ?? 0) : (record.value ?? 0),
            };
          }
          seriesMap.set(key, entry);
        }
        touched.set(key, entry);
      }
      return [...touched.values()].map(seriesToMetricData);
    },

    size(): number {
      return seriesMap.size;
    },
  };
}

export function forwardBrowserRecordsToOtlp(
  records: readonly BrowserIngestRecord[],
  serviceConfig: BrowserOtlpServiceConfig,
  exporters: BrowserOtlpExporters,
  metricAggregator: BrowserMetricAggregator = createBrowserMetricAggregator(),
): void {
  const webServiceName = browserServiceName(sanitizeServiceName(serviceConfig.serviceName));
  const safeResourceAttributes = serviceConfig.resourceAttributes
    ? sanitizeResourceAttributes(serviceConfig.resourceAttributes)
    : {};
  const resource = resourceFromAttributes({
    ...safeResourceAttributes,
    'service.name': webServiceName,
    'service.version': serviceConfig.serviceVersion,
    'deployment.environment.name': sanitizeDeploymentEnvironment(serviceConfig.deploymentEnvironment),
  });
  const scope = { name: webServiceName, version: serviceConfig.serviceVersion };

  const spans: ReadableSpan[] = [];
  const rawMetricRecords: BrowserMetricIngestRecord[] = [];
  const logRecords: ReadableLogRecord[] = [];

  for (const record of records) {
    if (record.signal === 'trace' && exporters.trace) {
      const kind = WIRE_KIND_TO_SPAN_KIND[record.kind];
      const startTime = unixNanoToHrTime(record.startTimeUnixNano);
      const endTime = unixNanoToHrTime(record.endTimeUnixNano);
      const safeError = record.error ? sanitizeSafeErrorInfo(record.error) : undefined;
      const events: TimedEvent[] = (record.events ?? []).slice(0, MAX_EVENTS).map((event) => ({
        name: sanitizeSpanEventName(event.name),
        time: isoToHrTime(event.ts),
        attributes: event.attrs ? sanitizeAttributes(event.attrs) : {},
      }));
      if (safeError) {
        const exceptionAttrs: Attributes = {
          'exception.type': safeError.type,
          'exception.message': safeError.code,
          ...(safeError.frames ? { 'exception.stacktrace': safeError.frames.join('\n') } : {}),
        };
        events.push({ name: 'exception', time: endTime, attributes: exceptionAttrs });
      }
      const links = record.links
        ? sanitizeSpanLinks(record.links).map((link) => ({
            context: { traceId: link.traceId, spanId: link.spanId, traceFlags: TraceFlags.SAMPLED },
          }))
        : [];
      const spanContext = { traceId: record.traceId, spanId: record.spanId, traceFlags: TraceFlags.SAMPLED };
      const parentSpanContext = record.parentSpanId
        ? { traceId: record.traceId, spanId: record.parentSpanId, traceFlags: TraceFlags.SAMPLED }
        : undefined;

      spans.push({
        name: sanitizeSpanName(record.name, kind),
        kind,
        spanContext: () => spanContext,
        ...(parentSpanContext ? { parentSpanContext } : {}),
        startTime,
        endTime,
        duration: durationHrTime(startTime, endTime),
        status: {
          code: WIRE_STATUS_TO_SPAN_STATUS[record.status],
          ...(safeError ? { message: safeError.code } : {}),
        },
        attributes: sanitizeAttributes(record.attrs),
        links,
        events,
        ended: true,
        resource,
        instrumentationScope: scope,
        droppedAttributesCount: 0,
        droppedEventsCount: 0,
        droppedLinksCount: 0,
      });
    } else if (record.signal === 'metric' && exporters.metric) {
      rawMetricRecords.push(record);
    } else if (record.signal === 'log' && exporters.log) {
      const { hrTime } = resolveBrowserTimestamp(record.ts, record.timeUnixNano);
      const safeError = record.error ? sanitizeSafeErrorInfo(record.error) : undefined;
      const attributes: Attributes = {
        ...sanitizeAttributes(record.attrs),
        ...(safeError
          ? {
              'error.type': safeError.type,
              'error.code': safeError.code,
              ...(safeError.frames ? { 'error.frames': safeError.frames } : {}),
            }
          : {}),
      };
      const spanContext = record.traceId && record.spanId
        ? { traceId: record.traceId, spanId: record.spanId, traceFlags: TraceFlags.SAMPLED }
        : undefined;

      logRecords.push({
        hrTime,
        hrTimeObserved: hrTime,
        ...(spanContext ? { spanContext } : {}),
        severityNumber: LEVEL_TO_SEVERITY[record.level],
        severityText: record.level.toUpperCase(),
        body: sanitizeEventName(record.event),
        resource,
        instrumentationScope: scope,
        attributes,
        droppedAttributesCount: 0,
      });
    }
  }

  const metricList = rawMetricRecords.length > 0 ? metricAggregator.ingest(rawMetricRecords) : [];

  if (spans.length > 0 && exporters.trace) {
    try {
      exporters.trace.export(spans, () => undefined);
    } catch {
      // Best-effort OTLP fan-out must never fail browser ingest.
    }
  }
  if (metricList.length > 0 && exporters.metric) {
    try {
      exporters.metric.export({ resource, scopeMetrics: [{ scope, metrics: metricList }] }, () => undefined);
    } catch {
      // Best-effort OTLP fan-out must never fail browser ingest.
    }
  }
  if (logRecords.length > 0 && exporters.log) {
    try {
      exporters.log.export(logRecords, () => undefined);
    } catch {
      // Best-effort OTLP fan-out must never fail browser ingest.
    }
  }
}
