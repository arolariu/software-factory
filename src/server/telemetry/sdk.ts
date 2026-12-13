import { FastifyOtelInstrumentation } from '@fastify/otel';
import { SpanKind, type Attributes, type Span } from '@opentelemetry/api';
import { OTLPMetricExporter as GrpcMetricExporter } from '@opentelemetry/exporter-metrics-otlp-grpc';
import { OTLPMetricExporter as JsonMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPMetricExporter as ProtoMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPLogExporter as GrpcLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { OTLPLogExporter as JsonLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPLogExporter as ProtoLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPTraceExporter as GrpcTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { OTLPTraceExporter as JsonTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPTraceExporter as ProtoTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { AggregationType, PeriodicExportingMetricReader, type IMetricReader } from '@opentelemetry/sdk-metrics';
import {
  BatchLogRecordProcessor,
  ConsoleLogRecordExporter,
  SimpleLogRecordProcessor,
  type LogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  type Sampler,
  type ReadableSpan,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import {
  parseBackendTelemetryConfig,
  type BackendTelemetryConfig,
  type OtlpProtocol,
} from './config.js';
import { logEvent } from './logger.js';
import { isRecordedFailure, recordSafeFailure } from './errors.js';
import { domainAttributes, domainOperations, domainScope } from './domain.js';

const defaultSamplingRatio = 0.1;
const sensitiveUrlAttributes = ['http.target', 'http.url', 'url.full', 'url.path', 'url.query'] as const;

export interface BackendTelemetryOverrides {
  spanProcessors?: SpanProcessor[];
  metricReaders?: IMetricReader[];
  logRecordProcessors?: LogRecordProcessor[];
  instrumentations?: NonNullable<ConstructorParameters<typeof NodeSDK>[0]>['instrumentations'];
}

export interface BackendTelemetry {
  config: BackendTelemetryConfig;
  shutdown(): Promise<void>;
}

export function backendSampler(config: BackendTelemetryConfig): Sampler {
  const ratio = config.samplerArgument ?? defaultSamplingRatio;
  const sampler = (() => {
    switch (config.sampler) {
      case 'always_on':
        return new AlwaysOnSampler();
      case 'always_off':
        return new AlwaysOffSampler();
      case 'traceidratio':
        return new TraceIdRatioBasedSampler(ratio);
      case 'parentbased_always_on':
        return new ParentBasedSampler({ root: new AlwaysOnSampler() });
      case 'parentbased_always_off':
        return new ParentBasedSampler({ root: new AlwaysOffSampler() });
      case 'parentbased_traceidratio':
        return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) });
      default:
        return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(defaultSamplingRatio) });
    }
  })();
  return sampler;
}

function removeUrlQuery(span: Span): void {
  for (const attribute of sensitiveUrlAttributes) span.setAttribute(attribute, '');
}

function safeSpan(span: ReadableSpan): ReadableSpan {
  const attributes: Attributes = {};
  const domain = span.instrumentationScope.name === domainScope
    && (domainOperations as readonly string[]).includes(span.name);
  if (domain) Object.assign(attributes, domainAttributes(span.attributes));
  const method = span.attributes['http.request.method'] ?? span.attributes['http.method'];
  if (typeof method === 'string') {
    attributes['http.request.method'] = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT']
      .includes(method) ? method : 'OTHER';
  }
  const status = span.attributes['http.response.status_code'] ?? span.attributes['http.status_code'];
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
    attributes['http.response.status_code'] = status;
  }
  const route = span.attributes['http.route'];
  if (span.instrumentationScope.name === '@fastify/otel' && typeof route === 'string' && route.length <= 160) {
    attributes['http.route'] = route;
  }
  const context = (value: ReturnType<ReadableSpan['spanContext']>) => ({
    traceId: value.traceId, spanId: value.spanId, traceFlags: value.traceFlags,
  });
  return {
    name: domain ? span.name : span.kind === SpanKind.SERVER ? 'http.server.request'
      : span.kind === SpanKind.CLIENT ? 'http.client.request' : 'operation',
    kind: span.kind,
    spanContext: () => context(span.spanContext()),
    ...(span.parentSpanContext && { parentSpanContext: context(span.parentSpanContext) }),
    startTime: span.startTime,
    endTime: span.endTime,
    status: { code: span.status.code },
    attributes,
    links: span.links.map((link) => ({ context: context(link.context) })),
    events: span.events.filter((event) => event.name === 'exception').map((event) => ({
      name: 'exception',
      time: event.time,
      attributes: {
        'exception.type': 'Error',
        'exception.message': isRecordedFailure(span, event.attributes?.['exception.message'])
          ? event.attributes!['exception.message'] : 'INTERNAL_ERROR',
      },
    })),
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
    onEnd: (span) => processor.onEnd(safeSpan(span)),
    forceFlush: () => processor.forceFlush(),
    shutdown: () => processor.shutdown(),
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

export function startBackendTelemetry(
  env: NodeJS.ProcessEnv = process.env,
  overrides: BackendTelemetryOverrides = {},
): BackendTelemetry {
  const config = parseBackendTelemetryConfig(env);
  if (config.disabled) return { config, shutdown: async () => undefined };

  const traceUrl = overrides.spanProcessors ? null : exporterUrl(env, 'TRACES', config.traceEndpoint, config.traceProtocol);
  const metricUrl = overrides.metricReaders ? null : exporterUrl(env, 'METRICS', config.metricEndpoint, config.metricProtocol);
  const logUrl = overrides.logRecordProcessors || config.logsExporter !== 'otlp'
    ? null
    : exporterUrl(env, 'LOGS', config.logEndpoint, config.logProtocol);
  const spanProcessors = overrides.spanProcessors
    ?? (traceUrl
      ? [new BatchSpanProcessor({ exporter: new ({
        grpc: GrpcTraceExporter, 'http/json': JsonTraceExporter, 'http/protobuf': ProtoTraceExporter,
      }[config.traceProtocol])({ url: traceUrl }) })]
      : []);
  const metricReaders = overrides.metricReaders
    ?? (metricUrl
      ? [new PeriodicExportingMetricReader({ exporter: new ({
        grpc: GrpcMetricExporter, 'http/json': JsonMetricExporter, 'http/protobuf': ProtoMetricExporter,
      }[config.metricProtocol])({ url: metricUrl }) })]
      : []);
  const logRecordProcessors = overrides.logRecordProcessors
    ?? (config.logsExporter === 'console'
      ? [new SimpleLogRecordProcessor({ exporter: new ConsoleLogRecordExporter() })]
      : logUrl
      ? [new BatchLogRecordProcessor({
        exporter: new ({
          grpc: GrpcLogExporter, 'http/json': JsonLogExporter, 'http/protobuf': ProtoLogExporter,
        }[config.logProtocol])({ url: logUrl }),
      })]
      : []);
  const instrumentations = overrides.instrumentations ?? [
    new HttpInstrumentation({
      requestHook: removeUrlQuery,
      headersToSpanAttributes: {
        client: { requestHeaders: [], responseHeaders: [] },
        server: { requestHeaders: [], responseHeaders: [] },
      },
    }),
    new UndiciInstrumentation({
      requestHook: removeUrlQuery,
      headersToSpanAttributes: { requestHeaders: [], responseHeaders: [] },
    }),
    new FastifyOtelInstrumentation({
      registerOnInitialization: true,
      requestHook: (span, request) => {
        removeUrlQuery(span);
        const route = request.routeOptions.url ?? 'unmatched';
        span.setAttribute('http.route', route);
        span.setAttribute('url.path', route);
        span.updateName(`${request.method} ${route}`);
      },
    }),
  ];
  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      'service.name': config.serviceName,
      'service.version': config.serviceVersion,
      'deployment.environment': config.deploymentEnvironment,
    }),
    resourceDetectors: [],
    autoDetectResources: false,
    sampler: backendSampler(config),
    spanProcessors: spanProcessors.map(privacyProcessor),
    metricReaders,
    views: ['@opentelemetry/instrumentation-http', '@opentelemetry/instrumentation-undici'].map((meterName) => ({
      meterName,
      instrumentName: '*',
      aggregation: { type: AggregationType.DROP },
    })),
    logRecordProcessors,
    instrumentations,
  });
  sdk.start();

  let shutdown: Promise<void> | undefined;
  return {
    config,
    shutdown: () => shutdown ??= sdk.shutdown().catch(() => {
      recordSafeFailure('TELEMETRY_SHUTDOWN_FAILED');
    }),
  };
}
