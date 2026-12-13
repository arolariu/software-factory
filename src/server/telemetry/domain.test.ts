import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { afterEach, expect, it, vi } from 'vitest';
import { domainOperation, observeScheduler } from './domain.js';
import { startBackendTelemetry } from './sdk.js';

afterEach(() => {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  vi.restoreAllMocks();
});

it('records operation metrics and observes live scheduler state without leaking attributes', async () => {
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 60_000,
  });
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    metricReaders: [reader], instrumentations: [],
  });
  const stop = observeScheduler(() => ({ queued: 2, inFlight: 3 }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await domainOperation('provider.github.request', {
      url: 'secret-canary', 'run.id': '00000000-0000-4000-8000-000000000001',
    }, async () => ({ ok: false }), (r) => !r.ok);
    const collected = await reader.collect();
    const payload = JSON.stringify(collected);
    expect(payload).toContain('factory.domain.duration');
    expect(payload).toContain('factory.domain.operations');
    expect(payload).toContain('factory.job.queue.depth');
    expect(payload).toContain('factory.job.in_flight');
    expect(payload).toContain('failure');
    expect(payload).not.toContain('secret-canary');
    expect(payload).not.toContain('00000000-0000-4000-8000-000000000001');
  } finally {
    stop();
    await telemetry.shutdown();
  }
});

it('exports bounded nested domain operations and correlated safe failures', async () => {
  const spans = new InMemorySpanExporter();
  const logs = new InMemoryLogRecordExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logs })],
    instrumentations: [],
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await expect(domainOperation('run.advance', { 'run.id': '00000000-0000-4000-8000-000000000001' }, () =>
      domainOperation('run.phase', { 'run.phase': 'planning', prompt: 'prompt-canary' }, () =>
        domainOperation('run.session', {}, async () => { throw new Error('secret-canary'); }),
      ),
    )).rejects.toThrow('secret-canary');
    const exported = spans.getFinishedSpans();
    expect(exported.map((span) => span.name)).toEqual(['run.session', 'run.phase', 'run.advance']);
    expect(exported[0]?.parentSpanContext?.spanId).toBe(exported[1]?.spanContext().spanId);
    expect(exported[1]?.attributes['run.phase']).toBe('planning');
    expect(exported[2]?.attributes['run.id']).toBe('00000000-0000-4000-8000-000000000001');
    expect(exported[2]?.attributes['operation.outcome']).toBeUndefined();
    expect(exported.every((span) => span.status.code === 2)).toBe(true);
    expect(logs.getFinishedLogRecords().some((log) =>
      log.attributes['span_id'] === exported[0]?.spanContext().spanId)).toBe(true);
    expect(JSON.stringify([exported, logs.getFinishedLogRecords()])).not.toMatch(/prompt-canary|secret-canary/);
  } finally {
    await telemetry.shutdown();
  }
});
