import { createRequire } from 'node:module';
import type { FastifyOtelInstrumentation } from '@fastify/otel';
import {
  createTraceState,
  metrics,
  trace,
  TraceFlags,
  type Attributes,
  type Context,
  type ObservableResult,
  type Span,
  type TextMapGetter,
  type TextMapPropagator,
} from '@opentelemetry/api';
import type { OTLPLogExporter as GrpcLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import type { OTLPLogExporter as JsonLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import type { OTLPLogExporter as ProtoLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import type { OTLPMetricExporter as GrpcMetricExporter } from '@opentelemetry/exporter-metrics-otlp-grpc';
import type { OTLPMetricExporter as JsonMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import type { OTLPMetricExporter as ProtoMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import type { OTLPTraceExporter as GrpcTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import type { OTLPTraceExporter as JsonTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import type { OTLPTraceExporter as ProtoTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import type { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import type { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchLogRecordProcessor,
  SimpleLogRecordProcessor,
  type LogRecordExporter,
  type LogRecordProcessor,
  type ReadableLogRecord,
} from '@opentelemetry/sdk-logs';
import {
  AggregationType,
  InstrumentType,
  PeriodicExportingMetricReader,
  type IMetricReader,
  type MetricData,
  type PushMetricExporter,
  type ResourceMetrics,
  type ViewOptions,
} from '@opentelemetry/sdk-metrics';
import type { NodeSDK } from '@opentelemetry/sdk-node';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  type ReadableSpan,
  type Sampler,
  type SpanExporter,
  type SpanProcessor,
  type TimedEvent,
} from '@opentelemetry/sdk-trace';
import type { BrowserIngestRecord, TelemetryRecord } from '../../../shared/core/telemetry-schemas.js';
import {
  parseBackendTelemetryConfig,
  type BackendTelemetryConfig,
  type OtlpProtocol,
} from './config.js';
import {
  DEFAULT_HISTOGRAM_S_BOUNDARIES,
  DEFAULT_SAFE_ERROR_CODE,
  DEFAULT_SAMPLING_RATIO,
  DEFAULT_TELEMETRY_SERVICE_NAME,
  MAX_METRIC_EXPORT_TIMEOUT_MS,
  MAX_SANITIZED_SPAN_EVENTS,
  NDJSON_BATCH_DELAY_MS,
  NDJSON_BATCH_MAX_EXPORT_SIZE,
  NDJSON_BATCH_MAX_QUEUE_SIZE,
  SAFE_STRUCTURED_SPAN_EVENT_PATTERN,
  SENSITIVE_URL_SPAN_ATTRIBUTES,
  SERVER_HISTOGRAM_METERS,
  SHUTDOWN_FLUSH_TIMEOUT_MS,
  W3C_TRACEPARENT_PATTERN,
  ZERO_SPAN_ID,
  ZERO_TRACE_ID,
} from './constants.js';
import { getRecordedErrorInfo, recordSafeFailure } from './errors.js';
import {
  createBrowserMetricAggregator,
  forwardBrowserRecordsToOtlp,
} from './exporters/browser-ingest.js';
import {
  NdjsonLogRecordExporter,
  NdjsonMetricExporter,
  NdjsonSpanExporter,
} from './exporters/exporters.js';
import {
  mapSeverityToLevel,
  sanitizeEventName,
  sanitizeFrames,
  sanitizeMetricName,
  sanitizeSafeErrorInfo,
  sanitizeSpanId,
  sanitizeTraceId,
  sanitizeUnit,
} from './exporters/otlp-builders.js';
import { isTelemetryExcludedPath } from './fastify.js';
import { logEvent } from './logger.js';
import {
  matchesSecretPattern,
  redactString,
  sanitizeAttributes,
  sanitizeDeploymentEnvironment,
  sanitizeResourceAttributes,
  sanitizeServiceName,
  sanitizeSpanName,
} from './sanitize.js';
import {
  createTelemetrySink,
  type TelemetryRecordInput,
  type TelemetrySink,
  type TelemetryStdoutStream,
} from './sink.js';

export { isTelemetryExcludedPath, isTelemetryExcludedPath as isIgnoredTelemetryPath } from './fastify.js';

/**
 * Extract-only W3C Trace Context propagator (ADR 0023): extracts incoming same-origin `traceparent`
 * while never injecting factory trace context onto outbound provider or MCP requests.
 */
export const extractOnlyW3cPropagator: TextMapPropagator = {
  inject(): void {
    // Intentionally no-op: outbound provider/MCP calls must not receive factory traceparent.
  },
  extract(ctx: Context, carrier: unknown, getter: TextMapGetter): Context {
    const rawHeader = getter.get(carrier, 'traceparent');
    const traceparent = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (typeof traceparent !== 'string') return ctx;
    const match = W3C_TRACEPARENT_PATTERN.exec(traceparent.trim().toLowerCase());
    if (!match) return ctx;
    const [, version, traceId, spanId, flagsHex, extra] = match;
    if (!version || version === 'ff' || (version === '00' && extra !== undefined)) return ctx;
    if (!traceId || !spanId || !flagsHex || traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) {
      return ctx;
    }
    const rawState = getter.get(carrier, 'tracestate');
    const traceStateHeader = Array.isArray(rawState) ? rawState.join(',') : rawState;
    const parsedFlags = Number.parseInt(flagsHex, 16);
    const traceFlags =
      (parsedFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED
        ? TraceFlags.SAMPLED
        : TraceFlags.NONE;
    return trace.setSpanContext(ctx, {
      traceId,
      spanId,
      isRemote: true,
      traceFlags,
      ...(typeof traceStateHeader === 'string' && traceStateHeader.length > 0
        ? { traceState: createTraceState(traceStateHeader) }
        : {}),
    });
  },
  fields(): string[] {
    return ['traceparent', 'tracestate'];
  },
};

function createAlwaysOnParentBasedSampler(): Sampler {
  return new ParentBasedSampler({
    root: new AlwaysOnSampler(),
    remoteParentSampled: new AlwaysOnSampler(),
    remoteParentNotSampled: new AlwaysOnSampler(),
    localParentSampled: new AlwaysOnSampler(),
    localParentNotSampled: new AlwaysOnSampler(),
  });
}

/** Dependency-injection overrides for deterministic testing of {@link startBackendTelemetry}. */
export interface BackendTelemetryOverrides {
  sink?: TelemetrySink;
  spanProcessors?: SpanProcessor[];
  metricReaders?: IMetricReader[];
  logRecordProcessors?: LogRecordProcessor[];
  instrumentations?: NonNullable<ConstructorParameters<typeof NodeSDK>[0]>['instrumentations'];
  otlpTraceExporter?: SpanExporter;
  otlpMetricExporter?: PushMetricExporter;
  otlpLogExporter?: LogRecordExporter;
}

/** Running backend OpenTelemetry SDK handle owning the local NDJSON sink and OTLP fan-out. */
export interface BackendTelemetry {
  config: BackendTelemetryConfig;
  sink: TelemetrySink;
  attachStdout(stream?: TelemetryStdoutStream): void;
  attachFileSink(dataDir: string): void;
  forwardBrowserRecords(records: readonly BrowserIngestRecord[]): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

/** Resolves the OpenTelemetry `Sampler` configured by `config.sampler` and `config.samplerArgument`. */
export function backendSampler(config: BackendTelemetryConfig): Sampler {
  const ratio = config.samplerArgument ?? DEFAULT_SAMPLING_RATIO;
  switch (config.sampler) {
    case 'always_on':
      return new AlwaysOnSampler();
    case 'always_off':
      return new AlwaysOffSampler();
    case 'traceidratio':
      return new TraceIdRatioBasedSampler(ratio);
    case 'parentbased_always_on':
      return createAlwaysOnParentBasedSampler();
    case 'parentbased_always_off':
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case 'parentbased_traceidratio':
      return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) });
    default:
      return createAlwaysOnParentBasedSampler();
  }
}

function removeUrlQuery(span: Span): void {
  for (const attribute of SENSITIVE_URL_SPAN_ATTRIBUTES) span.setAttribute(attribute, '');
}

function createNoopTelemetrySink(): TelemetrySink {
  return {
    write: (record: TelemetryRecordInput) => ({ ...record, seq: 0 } as TelemetryRecord),
    attachStdout: () => undefined,
    attachFileSink: () => undefined,
    query: () => [],
    subscribe: () => () => undefined,
    trackStream: () => () => undefined,
    closeAllStreams: () => undefined,
    droppedCount: () => 0,
    oldestSeq: () => undefined,
    lastSeq: () => 0,
    flushAndClose: async () => undefined,
  };
}

function sanitizeSpan(span: ReadableSpan): ReadableSpan {
  const rawAttrs: Record<string, unknown> = { ...(span.attributes as Record<string, unknown>) };
  if (rawAttrs['http.request.method'] === undefined && typeof rawAttrs['http.method'] === 'string') {
    rawAttrs['http.request.method'] = rawAttrs['http.method'];
  }
  if (rawAttrs['http.response.status_code'] === undefined && typeof rawAttrs['http.status_code'] === 'number') {
    rawAttrs['http.response.status_code'] = rawAttrs['http.status_code'];
  }
  const attributes: Attributes = sanitizeAttributes(rawAttrs);
  const statusCode = attributes['http.response.status_code'];
  if (
    typeof statusCode === 'number' &&
    (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599)
  ) {
    delete attributes['http.response.status_code'];
  }

  const recorded = getRecordedErrorInfo(span);
  let exceptionCount = 0;
  for (const event of span.events) {
    if (event.name === 'exception') exceptionCount += 1;
  }
  const nonExceptionBudget = Math.max(
    0,
    MAX_SANITIZED_SPAN_EVENTS - Math.min(exceptionCount, MAX_SANITIZED_SPAN_EVENTS),
  );
  let nonExceptionUsed = 0;
  const events: TimedEvent[] = [];
  for (const event of span.events) {
    if (events.length >= MAX_SANITIZED_SPAN_EVENTS) break;
    if (event.name === 'exception') {
      const exceptionAttrs: Attributes = recorded
        ? {
            'exception.type': recorded.type,
            'exception.message': recorded.code,
            ...(recorded.frames ? { 'exception.stacktrace': recorded.frames.join('\n') } : {}),
          }
        : {
            'exception.type': 'Error',
            'exception.message': DEFAULT_SAFE_ERROR_CODE,
          };
      events.push({ name: 'exception', time: event.time, attributes: exceptionAttrs });
    } else if (
      nonExceptionUsed < nonExceptionBudget &&
      SAFE_STRUCTURED_SPAN_EVENT_PATTERN.test(event.name) &&
      !matchesSecretPattern(event.name)
    ) {
      nonExceptionUsed += 1;
      events.push({
        name: event.name,
        time: event.time,
        attributes: event.attributes
          ? sanitizeAttributes(event.attributes as Record<string, unknown>)
          : {},
      });
    }
  }

  const cloneCtx = (value: ReturnType<ReadableSpan['spanContext']>) => ({
    traceId: value.traceId,
    spanId: value.spanId,
    traceFlags: value.traceFlags,
  });

  return {
    name: sanitizeSpanName(span.name, span.kind),
    kind: span.kind,
    spanContext: () => cloneCtx(span.spanContext()),
    ...(span.parentSpanContext && { parentSpanContext: cloneCtx(span.parentSpanContext) }),
    startTime: span.startTime,
    endTime: span.endTime,
    status: recorded ? { code: span.status.code, message: recorded.code } : { code: span.status.code },
    attributes,
    links: span.links.map((link) => ({ context: cloneCtx(link.context) })),
    events,
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

function privacyProcessor(processor: SpanProcessor): SpanProcessor {
  return {
    onStart: (span, parent) => processor.onStart(span, parent),
    onEnd: (span) => processor.onEnd(sanitizeSpan(span)),
    forceFlush: () => processor.forceFlush(),
    shutdown: () => processor.shutdown(),
  };
}

function sanitizeResourceMetrics(resourceMetrics: ResourceMetrics): ResourceMetrics {
  return {
    resource: resourceMetrics.resource,
    scopeMetrics: resourceMetrics.scopeMetrics.map((scopeMetrics) => ({
      scope: scopeMetrics.scope,
      metrics: scopeMetrics.metrics.map(
        (metricData) =>
          ({
            ...metricData,
            descriptor: {
              ...metricData.descriptor,
              name: sanitizeMetricName(metricData.descriptor.name),
              description: metricData.descriptor.description
                ? redactString(metricData.descriptor.description)
                : '',
              unit: sanitizeUnit(metricData.descriptor.unit) ?? '',
            },
            dataPoints: metricData.dataPoints.map((dp) => ({
              ...dp,
              attributes: sanitizeAttributes(dp.attributes as Record<string, unknown>, {
                forMetric: true,
              }),
            })),
          }) as MetricData,
      ),
    })),
  };
}

function sanitizingMetricExporter(exporter: PushMetricExporter): PushMetricExporter {
  const selectAggregationTemporality = exporter.selectAggregationTemporality?.bind(exporter);
  const selectAggregation = exporter.selectAggregation?.bind(exporter);
  return {
    export: (metricsData, resultCallback) =>
      exporter.export(sanitizeResourceMetrics(metricsData), resultCallback),
    forceFlush: () => exporter.forceFlush(),
    shutdown: () => exporter.shutdown(),
    ...(selectAggregationTemporality ? { selectAggregationTemporality } : {}),
    ...(selectAggregation ? { selectAggregation } : {}),
  };
}

function sanitizeLogRecord(record: ReadableLogRecord): ReadableLogRecord {
  const rawAttrs = record.attributes as Record<string, unknown>;
  const attributes: Attributes = sanitizeAttributes(rawAttrs);

  const attrTraceId = sanitizeTraceId(rawAttrs['trace_id']);
  if (attrTraceId) attributes['trace_id'] = attrTraceId;
  const attrSpanId = sanitizeSpanId(rawAttrs['span_id']);
  if (attrSpanId) attributes['span_id'] = attrSpanId;

  const error = sanitizeSafeErrorInfo({
    type: rawAttrs['error.type'],
    code: rawAttrs['error.code'],
    frames: rawAttrs['error.frames'],
  });
  if (error) {
    attributes['error.type'] = error.type;
    attributes['error.code'] = error.code;
    if (error.frames) attributes['error.frames'] = error.frames;
  } else {
    const safeFrames = sanitizeFrames(rawAttrs['error.frames']);
    if (safeFrames) attributes['error.frames'] = safeFrames;
  }

  const contextTraceId = sanitizeTraceId(record.spanContext?.traceId);
  const contextSpanId = sanitizeSpanId(record.spanContext?.spanId);
  const spanContext =
    contextTraceId && contextSpanId && record.spanContext
      ? { traceId: contextTraceId, spanId: contextSpanId, traceFlags: record.spanContext.traceFlags }
      : undefined;

  return {
    hrTime: record.hrTime,
    hrTimeObserved: record.hrTimeObserved,
    ...(spanContext ? { spanContext } : {}),
    ...(record.severityNumber !== undefined ? { severityNumber: record.severityNumber } : {}),
    severityText: mapSeverityToLevel(record.severityNumber, record.severityText).toUpperCase(),
    body: sanitizeEventName(record.body ?? record.eventName),
    ...(record.eventName !== undefined ? { eventName: sanitizeEventName(record.eventName) } : {}),
    resource: record.resource,
    instrumentationScope: record.instrumentationScope,
    attributes,
    droppedAttributesCount: record.droppedAttributesCount,
  };
}

function sanitizingLogRecordExporter(exporter: LogRecordExporter): LogRecordExporter {
  return {
    export: (records, resultCallback) =>
      exporter.export(records.map(sanitizeLogRecord), resultCallback),
    forceFlush: () => exporter.forceFlush(),
    shutdown: () => exporter.shutdown(),
  };
}

function exporterUrl(
  env: NodeJS.ProcessEnv,
  signal: 'TRACES' | 'METRICS' | 'LOGS',
  endpoint: string | null,
  protocol: OtlpProtocol,
): string | null {
  if (!endpoint) return null;
  try {
    if (protocol === 'grpc') {
      new URL(/^[\w]{1,8}:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`);
      return endpoint;
    }
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
    if (!env[`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`]?.trim()) {
      url.pathname = `${url.pathname.replace(/\/?$/, '/')}v1/${signal.toLowerCase()}`;
    }
    return url.toString();
  } catch {
    logEvent('error', 'TELEMETRY_ENDPOINT_INVALID');
    return null;
  }
}

function requireOtelEsm<T>(lazyRequire: NodeRequire, specifier: string): T {
  const resolved = lazyRequire.resolve(specifier);
  return lazyRequire(resolved.replace(/\.cjs$/, '.mjs')) as T;
}

/** Starts the backend OpenTelemetry NodeSDK with privacy processors, NDJSON sink, and optional OTLP fan-out. */
export function startBackendTelemetry(
  env: NodeJS.ProcessEnv = process.env,
  overrides: BackendTelemetryOverrides = {},
): BackendTelemetry {
  const rawConfig = parseBackendTelemetryConfig(env);
  const config: BackendTelemetryConfig = {
    ...rawConfig,
    serviceName: sanitizeServiceName(rawConfig.serviceName),
    deploymentEnvironment: sanitizeDeploymentEnvironment(rawConfig.deploymentEnvironment),
    resourceAttributes: sanitizeResourceAttributes(rawConfig.resourceAttributes),
  };
  if (config.disabled) {
    const noopSink = createNoopTelemetrySink();
    return {
      config,
      sink: noopSink,
      attachStdout: () => undefined,
      attachFileSink: () => undefined,
      forwardBrowserRecords: () => undefined,
      forceFlush: async () => undefined,
      shutdown: async () => undefined,
    };
  }

  const lazyRequire = createRequire(import.meta.url);
  const sink = overrides.sink ?? createTelemetrySink();
  const exportTimeoutMillis = Math.min(MAX_METRIC_EXPORT_TIMEOUT_MS, config.metricExportIntervalMs);

  let otlpTraceExporter: SpanExporter | undefined;
  let otlpMetricExporter: PushMetricExporter | undefined;
  let otlpLogExporter: LogRecordExporter | undefined;

  let spanProcessors: SpanProcessor[];
  if (overrides.spanProcessors) {
    spanProcessors = [...overrides.spanProcessors];
  } else if (config.tracesExporter === 'none') {
    spanProcessors = [];
  } else {
    spanProcessors = [
      new BatchSpanProcessor({
        exporter: new NdjsonSpanExporter(sink, config.serviceName),
        scheduledDelayMillis: NDJSON_BATCH_DELAY_MS,
        maxExportBatchSize: NDJSON_BATCH_MAX_EXPORT_SIZE,
        maxQueueSize: NDJSON_BATCH_MAX_QUEUE_SIZE,
      }),
    ];
    if (config.tracesExporter === 'otlp') {
      if (overrides.otlpTraceExporter) {
        otlpTraceExporter = overrides.otlpTraceExporter;
      } else {
        const traceUrl = exporterUrl(env, 'TRACES', config.traceEndpoint, config.traceProtocol);
        if (traceUrl) {
          const TraceExporter =
            config.traceProtocol === 'grpc'
              ? requireOtelEsm<{ OTLPTraceExporter: typeof GrpcTraceExporter }>(lazyRequire, '@opentelemetry/exporter-trace-otlp-grpc').OTLPTraceExporter
              : config.traceProtocol === 'http/json'
                ? requireOtelEsm<{ OTLPTraceExporter: typeof JsonTraceExporter }>(lazyRequire, '@opentelemetry/exporter-trace-otlp-http').OTLPTraceExporter
                : requireOtelEsm<{ OTLPTraceExporter: typeof ProtoTraceExporter }>(lazyRequire, '@opentelemetry/exporter-trace-otlp-proto').OTLPTraceExporter;
          otlpTraceExporter = new TraceExporter({ url: traceUrl });
        }
      }
      if (otlpTraceExporter) {
        spanProcessors.push(new BatchSpanProcessor({ exporter: otlpTraceExporter }));
      }
    }
  }

  let metricReaders: IMetricReader[];
  if (overrides.metricReaders) {
    metricReaders = [...overrides.metricReaders];
  } else if (config.metricsExporter === 'none') {
    metricReaders = [];
  } else {
    metricReaders = [
      new PeriodicExportingMetricReader({
        exporter: new NdjsonMetricExporter(sink, config.serviceName),
        exportIntervalMillis: config.metricExportIntervalMs,
        exportTimeoutMillis,
      }),
    ];
    if (config.metricsExporter === 'otlp') {
      if (overrides.otlpMetricExporter) {
        otlpMetricExporter = overrides.otlpMetricExporter;
      } else {
        const metricUrl = exporterUrl(env, 'METRICS', config.metricEndpoint, config.metricProtocol);
        if (metricUrl) {
          const MetricExporter =
            config.metricProtocol === 'grpc'
              ? requireOtelEsm<{ OTLPMetricExporter: typeof GrpcMetricExporter }>(lazyRequire, '@opentelemetry/exporter-metrics-otlp-grpc').OTLPMetricExporter
              : config.metricProtocol === 'http/json'
                ? requireOtelEsm<{ OTLPMetricExporter: typeof JsonMetricExporter }>(lazyRequire, '@opentelemetry/exporter-metrics-otlp-http').OTLPMetricExporter
                : requireOtelEsm<{ OTLPMetricExporter: typeof ProtoMetricExporter }>(lazyRequire, '@opentelemetry/exporter-metrics-otlp-proto').OTLPMetricExporter;
          otlpMetricExporter = new MetricExporter({ url: metricUrl });
        }
      }
      if (otlpMetricExporter) {
        otlpMetricExporter = sanitizingMetricExporter(otlpMetricExporter);
        metricReaders.push(
          new PeriodicExportingMetricReader({
            exporter: otlpMetricExporter,
            exportIntervalMillis: config.metricExportIntervalMs,
            exportTimeoutMillis,
          }),
        );
      }
    }
  }

  let logRecordProcessors: LogRecordProcessor[];
  if (overrides.logRecordProcessors) {
    logRecordProcessors = [...overrides.logRecordProcessors];
  } else if (config.logsExporter === 'none') {
    logRecordProcessors = [];
  } else {
    logRecordProcessors = [
      new SimpleLogRecordProcessor({ exporter: new NdjsonLogRecordExporter(sink, config.serviceName) }),
    ];
    if (config.logsExporter === 'otlp') {
      if (overrides.otlpLogExporter) {
        otlpLogExporter = overrides.otlpLogExporter;
      } else {
        const logUrl = exporterUrl(env, 'LOGS', config.logEndpoint, config.logProtocol);
        if (logUrl) {
          const LogExporter =
            config.logProtocol === 'grpc'
              ? requireOtelEsm<{ OTLPLogExporter: typeof GrpcLogExporter }>(lazyRequire, '@opentelemetry/exporter-logs-otlp-grpc').OTLPLogExporter
              : config.logProtocol === 'http/json'
                ? requireOtelEsm<{ OTLPLogExporter: typeof JsonLogExporter }>(lazyRequire, '@opentelemetry/exporter-logs-otlp-http').OTLPLogExporter
                : requireOtelEsm<{ OTLPLogExporter: typeof ProtoLogExporter }>(lazyRequire, '@opentelemetry/exporter-logs-otlp-proto').OTLPLogExporter;
          otlpLogExporter = new LogExporter({ url: logUrl });
        }
      }
      if (otlpLogExporter) {
        otlpLogExporter = sanitizingLogRecordExporter(otlpLogExporter);
        logRecordProcessors.push(new BatchLogRecordProcessor({ exporter: otlpLogExporter }));
      }
    }
  }

  const instrumentations = overrides.instrumentations ?? (() => {
    const { HttpInstrumentation: HttpInst } = requireOtelEsm<{
      HttpInstrumentation: typeof HttpInstrumentation;
    }>(lazyRequire, '@opentelemetry/instrumentation-http');
    const { UndiciInstrumentation: UndiciInst } = requireOtelEsm<{
      UndiciInstrumentation: typeof UndiciInstrumentation;
    }>(lazyRequire, '@opentelemetry/instrumentation-undici');
    const { FastifyOtelInstrumentation: FastifyInst } = lazyRequire('@fastify/otel') as {
      FastifyOtelInstrumentation: typeof FastifyOtelInstrumentation;
    };
    return [
      new HttpInst({
        disableIncomingRequestInstrumentation: true,
        ignoreOutgoingRequestHook: (request) => isTelemetryExcludedPath(request.path),
        requestHook: removeUrlQuery,
        headersToSpanAttributes: {
          client: { requestHeaders: [], responseHeaders: [] },
          server: { requestHeaders: [], responseHeaders: [] },
        },
      }),
      new UndiciInst({
        ignoreRequestHook: (request) => isTelemetryExcludedPath(request.path),
        requestHook: removeUrlQuery,
        headersToSpanAttributes: { requestHeaders: [], responseHeaders: [] },
      }),
      new FastifyInst({
        registerOnInitialization: true,
        ignorePaths: ({ url }) => isTelemetryExcludedPath(url),
        requestHook: (span, request) => {
          removeUrlQuery(span);
          const route = request.routeOptions.url ?? 'unmatched';
          span.setAttribute('http.route', route);
          span.setAttribute('url.path', route);
          span.updateName(`${request.method} ${route}`);
        },
      }),
    ];
  })();

  const views: ViewOptions[] = [
    ...['@opentelemetry/instrumentation-http', '@opentelemetry/instrumentation-undici'].map(
      (meterName): ViewOptions => ({
        meterName,
        instrumentName: '*',
        aggregation: { type: AggregationType.DROP },
      }),
    ),
    ...SERVER_HISTOGRAM_METERS.map((meterName): ViewOptions => ({
      meterName,
      instrumentType: InstrumentType.HISTOGRAM,
      aggregation: {
        type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
        options: { boundaries: [...DEFAULT_HISTOGRAM_S_BOUNDARIES] },
      },
    })),
  ];

  const wrappedSpanProcessors = spanProcessors.map(privacyProcessor);
  const { NodeSDK: NodeSdkCtor } = requireOtelEsm<{
    NodeSDK: typeof NodeSDK;
  }>(lazyRequire, '@opentelemetry/sdk-node');
  const sdk = new NodeSdkCtor({
    resource: resourceFromAttributes({
      ...config.resourceAttributes,
      'service.name': config.serviceName,
      'service.version': config.serviceVersion,
      'deployment.environment.name': config.deploymentEnvironment,
    }),
    resourceDetectors: [],
    autoDetectResources: false,
    textMapPropagator: extractOnlyW3cPropagator,
    sampler: backendSampler(config),
    spanProcessors: wrappedSpanProcessors,
    metricReaders,
    views,
    logRecordProcessors,
    instrumentations,
  });
  sdk.start();

  let cleanupUptimeGauge: (() => void) | undefined;
  if (metricReaders.length > 0) {
    const uptimeGauge = metrics
      .getMeter(DEFAULT_TELEMETRY_SERVICE_NAME, '1')
      .createObservableGauge('factory.process.uptime', {
        description: 'Process uptime in seconds.',
        unit: 's',
      });
    const observeUptime = (result: ObservableResult): void => {
      result.observe(process.uptime());
    };
    uptimeGauge.addCallback(observeUptime);
    cleanupUptimeGauge = () => uptimeGauge.removeCallback(observeUptime);
  }

  const browserMetricAggregator = createBrowserMetricAggregator();
  let shutdownPromise: Promise<void> | undefined;
  return {
    config,
    sink,
    attachStdout: (stream) => sink.attachStdout(stream),
    attachFileSink: (dataDir) => sink.attachFileSink(dataDir),
    forwardBrowserRecords: (records) => {
      if (!otlpTraceExporter && !otlpMetricExporter && !otlpLogExporter) return;
      forwardBrowserRecordsToOtlp(
        records,
        {
          serviceName: config.serviceName,
          serviceVersion: config.serviceVersion,
          deploymentEnvironment: config.deploymentEnvironment,
          resourceAttributes: config.resourceAttributes,
        },
        {
          ...(otlpTraceExporter ? { trace: otlpTraceExporter } : {}),
          ...(otlpMetricExporter ? { metric: otlpMetricExporter } : {}),
          ...(otlpLogExporter ? { log: otlpLogExporter } : {}),
        },
        browserMetricAggregator,
      );
    },
    forceFlush: async () => {
      await Promise.allSettled([
        ...wrappedSpanProcessors.map((processor) => processor.forceFlush()),
        ...metricReaders.map((reader) => reader.forceFlush()),
        ...logRecordProcessors.map((processor) => processor.forceFlush()),
      ]);
    },
    shutdown: () =>
      (shutdownPromise ??= (async () => {
        try {
          await sdk.shutdown();
        } catch {
          recordSafeFailure('TELEMETRY_SHUTDOWN_FAILED');
        } finally {
          cleanupUptimeGauge?.();
          for (const item of instrumentations.flat()) {
            if (
              typeof item === 'object' &&
              item !== null &&
              'disable' in item &&
              typeof item.disable === 'function'
            ) {
              item.disable();
            }
          }
          sink.closeAllStreams();
          await sink.flushAndClose(SHUTDOWN_FLUSH_TIMEOUT_MS);
        }
      })()),
  };
}
