import { context, trace, type Span } from '@opentelemetry/api';
import { EventEmitter } from 'node:events';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor as SimpleLogProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { logEvent } from './logger.js';
import { installProcessErrorLogging, recordSafeFailure } from './errors.js';
import { startBackendTelemetry } from './sdk.js';

const logExporter = new InMemoryLogRecordExporter();
const spanExporter = new InMemorySpanExporter();
const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
  logRecordProcessors: [new SimpleLogProcessor({ exporter: logExporter })],
  spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
  instrumentations: [],
});

afterAll(async () => {
  await telemetry.shutdown();
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('emits readable structured records and correlates active spans', () => {
  const output = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const span = {
    spanContext: () => ({
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      traceFlags: 1,
    }),
  } as Span;

  context.with(trace.setSpan(context.active(), span), () => {
    logEvent('info', 'REPOSITORY_SYNC_QUEUED', {
      count: 2,
      prompt: 'prompt-canary',
      token: 'token-canary',
      repositoryName: 'private-repository-canary',
    });
  });

  expect(output).toHaveBeenCalledOnce();
  const line = String(output.mock.calls[0]?.[0]);
  expect(line).toContain('[INFO] REPOSITORY_SYNC_QUEUED');
  expect(line).toContain('"trace_id":"0123456789abcdef0123456789abcdef"');
  expect(line).toContain('"span_id":"0123456789abcdef"');
  expect(line).toContain('"count":2');
  for (const canary of ['prompt-canary', 'token-canary', 'private-repository-canary']) {
    expect(line).not.toContain(canary);
  }
  const exported = JSON.stringify(logExporter.getFinishedLogRecords());
  expect(exported).toContain('REPOSITORY_SYNC_QUEUED');
  expect(exported).toContain('0123456789abcdef0123456789abcdef');
  expect(exported).toContain('0123456789abcdef');
  for (const canary of ['prompt-canary', 'token-canary', 'private-repository-canary']) {
    expect(exported).not.toContain(canary);
  }
});

it('creates a safe error span for failures without an active request span', async () => {
  recordSafeFailure('UNHANDLED_REJECTION');
  await new Promise((resolve) => setTimeout(resolve, 0));
  const span = spanExporter.getFinishedSpans().at(-1);
  expect(span?.status.code).toBe(2);
  expect(JSON.stringify(span)).toContain('INTERNAL_ERROR');
  expect(JSON.stringify(span)).not.toContain('UNHANDLED_REJECTION');
});

it('logs process failures without exposing rejection or exception content', () => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const processEvents = new EventEmitter();
  const escalate = vi.fn();
  const terminate = vi.fn();
  const removeHandlers = installProcessErrorLogging(processEvents, { escalate, terminate });

  processEvents.emit('unhandledRejection', new Error('prompt-canary token-canary'));
  processEvents.emit('uncaughtException', new Error('secret-canary'));

  expect(escalate).toHaveBeenCalledWith('UNHANDLED_REJECTION');
  expect(terminate).toHaveBeenCalledWith('UNCAUGHT_EXCEPTION');
  const lines = output.mock.calls.map(([line]) => String(line)).join('\n');
  for (const canary of ['prompt-canary', 'token-canary', 'secret-canary']) {
    expect(lines).not.toContain(canary);
  }
  expect(lines).toContain('"reasonCode":"UNHANDLED_REJECTION"');
  expect(lines).toContain('"reasonCode":"UNCAUGHT_EXCEPTION"');
  removeHandlers();
  expect(processEvents.listenerCount('unhandledRejection')).toBe(0);
  expect(processEvents.listenerCount('uncaughtException')).toBe(0);
});

it('records only a stable safe exception and status', () => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const span = {
    recordException: vi.fn(),
    setStatus: vi.fn(),
    spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
  } as unknown as Span;
  const recordException = span.recordException as ReturnType<typeof vi.fn>;

  context.with(trace.setSpan(context.active(), span), () => {
    recordSafeFailure('PROVIDER_REQUEST_FAILED');
  });

  expect(recordException).toHaveBeenCalledOnce();
  expect(recordException.mock.calls[0]?.[0]).toMatchObject({
    message: 'PROVIDER_REQUEST_FAILED',
  });
  expect(span.setStatus).toHaveBeenCalledWith({
    code: 2,
    message: 'PROVIDER_REQUEST_FAILED',
  });
  const line = String(output.mock.calls[0]?.[0]);
  expect(line).toContain('"reasonCode":"PROVIDER_REQUEST_FAILED"');
  expect(line).not.toContain('undefined');
});

it('replaces untrusted event names with a fixed safe value', () => {
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  logEvent('warn', 'secret-canary prompt-canary');
  expect(output).toHaveBeenCalledWith('[WARN] UNSAFE_LOG_EVENT');
});
