import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { afterEach, expect, it, vi } from 'vitest';
import { startBackendTelemetry } from './sdk.js';

afterEach(() => {
  trace.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
});

it('starts and stops without an endpoint', async () => {
  const telemetry = startBackendTelemetry({
    NODE_ENV: 'development',
  }, { instrumentations: [] });
  await expect(telemetry.shutdown()).resolves.toBeUndefined();
  await expect(telemetry.shutdown()).resolves.toBeUndefined();
});

it('is a complete no-op when explicitly disabled', async () => {
  const telemetry = startBackendTelemetry({
    OTEL_SDK_DISABLED: 'true',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.invalid',
  }, { instrumentations: [] });
  await expect(telemetry.shutdown()).resolves.toBeUndefined();
});

it('treats a failed shutdown as best-effort, safe and idempotent', async () => {
  const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const shutdown = vi.fn().mockRejectedValue(new Error('sensitive collector response'));
  const telemetry = startBackendTelemetry({}, {
    spanProcessors: [{ onStart: () => undefined, onEnd: () => undefined, forceFlush: async () => undefined, shutdown }],
    instrumentations: [],
  });
  try {
    await Promise.all([telemetry.shutdown(), telemetry.shutdown()]);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(diagnostic).toHaveBeenCalledOnce();
    expect(diagnostic.mock.calls[0]?.[0]).toContain('"reasonCode":"TELEMETRY_SHUTDOWN_FAILED"');
  } finally {
    diagnostic.mockRestore();
  }
});

it('sets the required resource and exports a configured trace', async () => {
  const exporter = new InMemorySpanExporter();
  const telemetry = startBackendTelemetry({
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector.invalid/v1/traces',
    OTEL_SERVICE_NAME: 'factory-tests',
    OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=test',
    OTEL_TRACES_SAMPLER: 'always_on',
  }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
    metricReaders: [],
    instrumentations: [],
  });
  try {
    const span = trace.getTracer('factory-tests').startSpan('configured');
    span.end();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(exporter.getFinishedSpans()).toHaveLength(1);
    expect(exporter.getFinishedSpans()[0]!.resource.attributes).toMatchObject({
      'service.name': 'factory-tests',
      'service.version': telemetry.config.serviceVersion,
      'deployment.environment': 'test',
    });
  } finally {
    await telemetry.shutdown();
  }
});
