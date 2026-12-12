import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { FastifyOtelInstrumentation } from '@fastify/otel';
import type { Span } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { PeriodicExportingMetricReader, type IMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  type Sampler,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import {
  parseBackendTelemetryConfig,
  type BackendTelemetryConfig,
} from './config.js';

const defaultSamplingRatio = 0.1;
const sensitiveUrlAttributes = ['http.target', 'http.url', 'url.full', 'url.path', 'url.query'] as const;

export interface BackendTelemetryOverrides {
  spanProcessors?: SpanProcessor[];
  metricReaders?: IMetricReader[];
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

export function startBackendTelemetry(
  env: NodeJS.ProcessEnv = process.env,
  overrides: BackendTelemetryOverrides = {},
): BackendTelemetry {
  const config = parseBackendTelemetryConfig(env);
  if (config.disabled) return { config, shutdown: async () => undefined };

  const spanProcessors = overrides.spanProcessors
    ?? (config.traceEndpoint
      ? [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })]
      : []);
  const metricReaders = overrides.metricReaders
    ?? (config.metricEndpoint
      ? [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() })]
      : []);
  const instrumentations = overrides.instrumentations ?? [
    ...getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-fs': { enabled: false },
      '@opentelemetry/instrumentation-dns': { enabled: false },
      '@opentelemetry/instrumentation-net': { enabled: false },
      '@opentelemetry/instrumentation-http': {
        requestHook: removeUrlQuery,
        headersToSpanAttributes: {
          client: { requestHeaders: [], responseHeaders: [] },
          server: { requestHeaders: [], responseHeaders: [] },
        },
      },
      '@opentelemetry/instrumentation-undici': {
        requestHook: removeUrlQuery,
        headersToSpanAttributes: { requestHeaders: [], responseHeaders: [] },
      },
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
    spanProcessors,
    metricReaders,
    logRecordProcessors: [],
    instrumentations,
  });
  sdk.start();

  let shutdown: Promise<void> | undefined;
  return {
    config,
    shutdown: () => shutdown ??= sdk.shutdown(),
  };
}
