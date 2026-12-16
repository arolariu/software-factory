import type { LogRecordExporter, ReadableLogRecord } from '@opentelemetry/sdk-logs';
import {
  AggregationTemporality,
  DataPointType,
  type InstrumentType,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import {
  DEFAULT_HISTOGRAM_S_BOUNDARIES,
  DEFAULT_TELEMETRY_SERVICE_NAME,
  OTLP_EXPORT_SUCCESS,
  SPAN_KIND_TO_WIRE,
  SPAN_STATUS_TO_WIRE,
} from '../constants.js';
import { sanitizeAttributes, sanitizeSpanName } from '../sanitize.js';
import type { TelemetrySink } from '../sink.js';
import {
  createBrowserMetricAggregator,
  forwardBrowserRecordsToOtlp,
  sanitizeBrowserIngestRecord,
  type BrowserMetricAggregator,
  type BrowserOtlpExporters,
  type BrowserOtlpServiceConfig,
} from './browser-ingest.js';
import {
  extractSpanError,
  hrTimeToIso,
  hrTimeToMs,
  mapSeverityToLevel,
  sanitizeEventName,
  sanitizeFrames,
  sanitizeMetricBuckets,
  sanitizeMetricName,
  sanitizeSafeErrorInfo,
  sanitizeSpanEvents,
  sanitizeSpanId,
  sanitizeSpanLinks,
  sanitizeTraceId,
  sanitizeUnit,
  serviceNameFromResource,
} from './otlp-builders.js';

export {
  DEFAULT_HISTOGRAM_S_BOUNDARIES,
  createBrowserMetricAggregator,
  forwardBrowserRecordsToOtlp,
  mapSeverityToLevel,
  sanitizeBrowserIngestRecord,
  sanitizeEventName,
  sanitizeFrames,
  sanitizeMetricName,
  sanitizeSafeErrorInfo,
  sanitizeSpanId,
  sanitizeTraceId,
  sanitizeUnit,
  type BrowserMetricAggregator,
  type BrowserOtlpExporters,
  type BrowserOtlpServiceConfig,
};

type SpanExportCallback = Parameters<SpanExporter['export']>[1];
type MetricExportCallback = Parameters<PushMetricExporter['export']>[1];
type LogExportCallback = Parameters<LogRecordExporter['export']>[1];

/** OpenTelemetry `SpanExporter` writing sanitized `TraceTelemetryRecord` entries into a {@link TelemetrySink}. */
export class NdjsonSpanExporter implements SpanExporter {
  readonly #sink: TelemetrySink;
  readonly #defaultService: string;

  constructor(sink: TelemetrySink, defaultService = DEFAULT_TELEMETRY_SERVICE_NAME) {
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
    resultCallback(OTLP_EXPORT_SUCCESS);
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** OpenTelemetry `PushMetricExporter` writing delta `MetricTelemetryRecord` entries into a {@link TelemetrySink}. */
export class NdjsonMetricExporter implements PushMetricExporter {
  readonly #sink: TelemetrySink;
  readonly #defaultService: string;

  constructor(sink: TelemetrySink, defaultService = DEFAULT_TELEMETRY_SERVICE_NAME) {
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
        const temporality =
          metricData.aggregationTemporality === AggregationTemporality.DELTA
            ? 'delta'
            : 'cumulative';

        if (metricData.dataPointType === DataPointType.SUM || metricData.dataPointType === DataPointType.GAUGE) {
          const kind =
            metricData.dataPointType === DataPointType.GAUGE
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

    resultCallback(OTLP_EXPORT_SUCCESS);
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** OpenTelemetry `LogRecordExporter` writing sanitized `LogTelemetryRecord` entries into a {@link TelemetrySink}. */
export class NdjsonLogRecordExporter implements LogRecordExporter {
  readonly #sink: TelemetrySink;
  readonly #defaultService: string;

  constructor(sink: TelemetrySink, defaultService = DEFAULT_TELEMETRY_SERVICE_NAME) {
    this.#sink = sink;
    this.#defaultService = defaultService;
  }

  export(records: ReadableLogRecord[], resultCallback: LogExportCallback): void {
    for (const record of records) {
      const rawAttrs = record.attributes as Record<string, unknown>;
      const attrs = sanitizeAttributes(rawAttrs);
      const traceId =
        sanitizeTraceId(record.spanContext?.traceId) ?? sanitizeTraceId(rawAttrs['trace_id']);
      const spanId =
        sanitizeSpanId(record.spanContext?.spanId) ?? sanitizeSpanId(rawAttrs['span_id']);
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
    resultCallback(OTLP_EXPORT_SUCCESS);
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
