import {
  TraceFlags,
  ValueType,
  type Attributes,
  type HrTime,
} from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { LogRecordExporter, ReadableLogRecord } from '@opentelemetry/sdk-logs';
import {
  AggregationTemporality,
  DataPointType,
  type MetricData,
  type PushMetricExporter,
} from '@opentelemetry/sdk-metrics';
import type { ReadableSpan, SpanExporter, TimedEvent } from '@opentelemetry/sdk-trace';
import type { BrowserIngestRecord } from '../../../../shared/core/telemetry-schemas.js';
import {
  DEFAULT_HISTOGRAM_MS_BOUNDARIES,
  DEFAULT_HISTOGRAM_S_BOUNDARIES,
  DEFAULT_MAX_BROWSER_METRIC_SERIES,
  DEFAULT_TELEMETRY_SERVICE_NAME,
  LOG_LEVEL_SEVERITY,
  MAX_SANITIZED_SPAN_EVENTS,
  WIRE_KIND_TO_SPAN_KIND,
  WIRE_STATUS_TO_SPAN_STATUS,
} from '../constants.js';
import {
  sanitizeAttributes,
  sanitizeDeploymentEnvironment,
  sanitizeResourceAttributes,
  sanitizeServiceName,
  sanitizeSpanName,
} from '../sanitize.js';
import type { TelemetryRecordInput } from '../sink.js';
import {
  browserServiceName,
  durationHrTime,
  isoToHrTime,
  maxHrTime,
  resolveBrowserTimestamp,
  sanitizeEventName,
  sanitizeIsoTimestamp,
  sanitizeMetricBuckets,
  sanitizeMetricName,
  sanitizeSafeErrorInfo,
  sanitizeSpanEventName,
  sanitizeSpanLinks,
  sanitizeUnit,
  unixNanoToHrTime,
} from './otlp-builders.js';

/** Service resource metadata attached when forwarding browser telemetry to OTLP collectors. */
export interface BrowserOtlpServiceConfig {
  serviceName: string;
  serviceVersion: string;
  deploymentEnvironment: string;
  resourceAttributes?: Readonly<Record<string, string>>;
}

/** Optional OTLP trace, metric, and log exporters receiving sanitized browser telemetry. */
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

/** Bounded cumulative metric series aggregator for forwarding browser delta metrics to OTLP. */
export interface BrowserMetricAggregator {
  ingest(records: readonly BrowserMetricIngestRecord[]): MetricData[];
  size(): number;
}

/** Sanitizes an untrusted {@link BrowserIngestRecord} into a canonical `source: 'browser'` sink record. */
export function sanitizeBrowserIngestRecord(
  record: BrowserIngestRecord,
  serviceName = DEFAULT_TELEMETRY_SERVICE_NAME,
): TelemetryRecordInput {
  const service = browserServiceName(serviceName);

  if (record.signal === 'trace') {
    const spanKind = WIRE_KIND_TO_SPAN_KIND[record.kind];
    const startTime = unixNanoToHrTime(record.startTimeUnixNano);
    const error = record.error ? sanitizeSafeErrorInfo(record.error) : undefined;
    const links = record.links ? sanitizeSpanLinks(record.links) : [];
    const events = (record.events ?? []).slice(0, MAX_SANITIZED_SPAN_EVENTS).map((event) => {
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
      dataPoints: [
        {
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
        },
      ],
    };
  }
  if (series.kind === 'gauge') {
    return {
      descriptor: series.descriptor,
      aggregationTemporality: AggregationTemporality.CUMULATIVE,
      dataPointType: DataPointType.GAUGE,
      dataPoints: [
        {
          startTime: series.startTime,
          endTime: series.endTime,
          attributes: series.attributes,
          value: series.value,
        },
      ],
    };
  }
  return {
    descriptor: series.descriptor,
    aggregationTemporality: AggregationTemporality.CUMULATIVE,
    dataPointType: DataPointType.SUM,
    isMonotonic: series.kind === 'counter',
    dataPoints: [
      {
        startTime: series.startTime,
        endTime: series.endTime,
        attributes: series.attributes,
        value: series.value,
      },
    ],
  };
}

/** Creates an LRU-bounded {@link BrowserMetricAggregator} accumulating cumulative OTLP metric series. */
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

/**
 * Sanitizes and forwards ingested browser telemetry records to configured OTLP trace, metric,
 * and log exporters under the `<serviceName>-web` resource identity.
 */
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
      const events: TimedEvent[] = (record.events ?? []).slice(0, MAX_SANITIZED_SPAN_EVENTS).map((event) => ({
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
      const spanContext =
        record.traceId && record.spanId
          ? { traceId: record.traceId, spanId: record.spanId, traceFlags: TraceFlags.SAMPLED }
          : undefined;

      logRecords.push({
        hrTime,
        hrTimeObserved: hrTime,
        ...(spanContext ? { spanContext } : {}),
        severityNumber: LOG_LEVEL_SEVERITY[record.level],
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
