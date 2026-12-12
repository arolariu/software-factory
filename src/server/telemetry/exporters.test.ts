import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { afterEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => [] as { type: string; url: string }[]);
const exporter = vi.hoisted(() => (type: string) => class {
  constructor(options: { url: string }) { calls.push({ type, url: options.url }); }
  export(_data: unknown, callback: (result: { code: number }) => void) { callback({ code: 0 }); }
  shutdown() { return Promise.resolve(); }
  forceFlush() { return Promise.resolve(); }
  selectAggregationTemporality() { return 1; }
});

vi.mock('@opentelemetry/exporter-trace-otlp-grpc', () => ({ OTLPTraceExporter: exporter('trace-grpc') }));
vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({ OTLPTraceExporter: exporter('trace-json') }));
vi.mock('@opentelemetry/exporter-trace-otlp-proto', () => ({ OTLPTraceExporter: exporter('trace-proto') }));
vi.mock('@opentelemetry/exporter-metrics-otlp-grpc', () => ({ OTLPMetricExporter: exporter('metric-grpc') }));
vi.mock('@opentelemetry/exporter-metrics-otlp-http', () => ({ OTLPMetricExporter: exporter('metric-json') }));
vi.mock('@opentelemetry/exporter-metrics-otlp-proto', () => ({ OTLPMetricExporter: exporter('metric-proto') }));

import { startBackendTelemetry } from './sdk.js';

afterEach(() => {
  calls.length = 0;
  trace.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
});

it.each([
  ['grpc', 'grpc'],
  ['http/json', 'json'],
  ['http/protobuf', 'proto'],
] as const)('selects %s exporters for both signals', async (protocol, type) => {
  const telemetry = startBackendTelemetry({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318/base',
    OTEL_EXPORTER_OTLP_PROTOCOL: protocol,
  }, { instrumentations: [] });
  expect(calls).toEqual([
    { type: `trace-${type}`, url: `http://collector:4318/base${protocol === 'grpc' ? '' : '/v1/traces'}` },
    { type: `metric-${type}`, url: `http://collector:4318/base${protocol === 'grpc' ? '' : '/v1/metrics'}` },
  ]);
  await telemetry.shutdown();
});

it('honors per-signal protocols and blank endpoint fallback', async () => {
  const telemetry = startBackendTelemetry({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318/base/',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: ' ',
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://collector:4318/custom',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/protobuf',
  }, { instrumentations: [] });
  expect(calls).toEqual([
    { type: 'trace-json', url: 'http://collector:4318/base/v1/traces' },
    { type: 'metric-proto', url: 'http://collector:4318/custom' },
  ]);
  await telemetry.shutdown();
});

it('falls back for a blank metric endpoint and an unsupported protocol', async () => {
  const telemetry = startBackendTelemetry({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector:4318/custom',
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: ' ',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'unsupported',
  }, { instrumentations: [] });
  expect(calls).toEqual([
    { type: 'trace-proto', url: 'http://collector:4318/custom' },
    { type: 'metric-proto', url: 'http://collector:4318/v1/metrics' },
  ]);
  await telemetry.shutdown();
});

it('disables invalid endpoints without revealing their values or failing startup', async () => {
  const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const telemetry = startBackendTelemetry({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'not a valid endpoint',
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'file:///sensitive',
    }, { instrumentations: [] });
    expect(calls).toEqual([]);
    expect(diagnostic).toHaveBeenCalledTimes(2);
    expect(diagnostic).toHaveBeenCalledWith('Invalid telemetry endpoint; export disabled.');
    await telemetry.shutdown();
  } finally {
    diagnostic.mockRestore();
  }
});
