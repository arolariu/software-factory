import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterEach, expect, it, vi } from 'vitest';
import { domainOperation } from './domain.js';
import { startBackendTelemetry } from './sdk.js';

afterEach(() => {
  trace.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  vi.restoreAllMocks();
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
    await expect(domainOperation('run.advance', {}, () =>
      domainOperation('run.phase', { 'run.phase': 'planning', prompt: 'prompt-canary' }, () =>
        domainOperation('run.session', {}, async () => { throw new Error('secret-canary'); }),
      ),
    )).rejects.toThrow('secret-canary');
    const exported = spans.getFinishedSpans();
    expect(exported.map((span) => span.name)).toEqual(['run.session', 'run.phase', 'run.advance']);
    expect(exported[0]?.parentSpanContext?.spanId).toBe(exported[1]?.spanContext().spanId);
    expect(exported[1]?.attributes['run.phase']).toBe('planning');
    expect(exported.every((span) => span.status.code === 2)).toBe(true);
    expect(logs.getFinishedLogRecords().some((log) =>
      log.attributes['span_id'] === exported[0]?.spanContext().spanId)).toBe(true);
    expect(JSON.stringify([exported, logs.getFinishedLogRecords()])).not.toMatch(/prompt-canary|secret-canary/);
  } finally {
    await telemetry.shutdown();
  }
});
