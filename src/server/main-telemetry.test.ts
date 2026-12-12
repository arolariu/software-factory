import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { expect, it, vi } from 'vitest';
import { startBackendTelemetry } from './telemetry/sdk.js';

it('records a safe startup failure before telemetry shuts down', async () => {
  const logs = new InMemoryLogRecordExporter();
  const spans = new InMemorySpanExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logs })],
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    instrumentations: [],
  });
  const shutdown = vi.fn(async () => {
    expect(logs.getFinishedLogRecords().at(-1)?.attributes['reasonCode']).toBe('INVALID_PORT');
    expect(spans.getFinishedSpans().at(-1)?.events[0]?.attributes?.['exception.message']).toBe('INVALID_PORT');
    await telemetry.shutdown();
  });
  vi.doMock('./bootstrap.js', () => ({
    backendTelemetryReady: Promise.resolve(),
    shutdownBackendTelemetry: shutdown,
  }));
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const previous = process.exitCode;
  try {
    const { runCli } = await import('./main.js');
    await runCli({ PORT: 'invalid' }, []);
    expect(shutdown).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
    expect(output).toHaveBeenCalledWith(expect.stringContaining('"reasonCode":"INVALID_PORT"'));
  } finally {
    process.exitCode = previous;
    output.mockRestore();
    vi.doUnmock('./bootstrap.js');
  }
});
