import { context, trace, type Span } from '@opentelemetry/api';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor as SimpleLogProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { logEvent } from './logger.js';
import { installProcessErrorLogging, recordSafeFailure } from './errors.js';
import { startBackendTelemetry } from './sdk.js';
import { buildApp } from '../build-app.js';
import { openDatabase } from '../persistence/open.js';
import { logDraftFailure } from '../http/routes.js';
import { DraftExecutionError } from '../identity/work-item-draft.js';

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

it('exports bounded draft diagnostics with active trace context', () => {
  const output = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const span = trace.getTracer('test').startSpan('draft');
  context.with(trace.setSpan(context.active(), span), () => {
    logDraftFailure(new DraftExecutionError('network', {
      phase: 'send', attempts: 2, source: new Error('prompt-canary token-canary'),
    }));
  });
  span.end();
  const log = logExporter.getFinishedLogRecords().at(-1);
  expect(log?.body).toBe('WORK_ITEM_DRAFT_FAILED');
  expect(log?.attributes).toMatchObject({
    category: 'network', phase: 'send', attempts: 2,
    trace_id: span.spanContext().traceId, span_id: span.spanContext().spanId,
  });
  expect(JSON.stringify([output.mock.calls, log])).not.toContain('prompt-canary');
  expect(JSON.stringify([output.mock.calls, log])).not.toContain('token-canary');
});

it('creates a safe error span for failures without an active request span', async () => {
  recordSafeFailure('UNHANDLED_REJECTION');
  await new Promise((resolve) => setTimeout(resolve, 0));
  const span = spanExporter.getFinishedSpans().at(-1);
  const log = logExporter.getFinishedLogRecords().at(-1);
  expect(span?.status.code).toBe(2);
  expect(JSON.stringify(span)).toContain('UNHANDLED_REJECTION');
  expect(log?.attributes['reasonCode']).toBe('UNHANDLED_REJECTION');
  expect(log?.attributes['trace_id']).toBe(span?.spanContext().traceId);
  expect(log?.attributes['span_id']).toBe(span?.spanContext().spanId);
});

it('logs process failures without exposing rejection or exception content', () => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const processEvents = new EventEmitter();
  const escalate = vi.fn();
  const terminate = vi.fn();
  const removeHandlers = installProcessErrorLogging(processEvents, { escalate, terminate });

  const error = Object.assign(new Error('prompt-canary token-canary'), {
    cookie: 'cookie-canary', authorization: 'authorization-canary',
    cause: new Error('exception-property-canary'),
  });
  processEvents.emit('unhandledRejection', error);
  processEvents.emit('uncaughtException', error);

  expect(escalate).toHaveBeenCalledWith('UNHANDLED_REJECTION');
  expect(terminate).toHaveBeenCalledWith('UNCAUGHT_EXCEPTION');
  const lines = output.mock.calls.map(([line]) => String(line)).join('\n');
  const exported = JSON.stringify([logExporter.getFinishedLogRecords(), spanExporter.getFinishedSpans()]);
  for (const canary of ['prompt-canary', 'token-canary', 'cookie-canary', 'authorization-canary', 'exception-property-canary']) {
    expect(lines).not.toContain(canary);
    expect(exported).not.toContain(canary);
  }
  expect(lines).toContain('"reasonCode":"UNHANDLED_REJECTION"');
  expect(lines).toContain('"reasonCode":"UNCAUGHT_EXCEPTION"');
  expect(exported).toContain('UNHANDLED_REJECTION');
  expect(exported).toContain('UNCAUGHT_EXCEPTION');
  removeHandlers();
  expect(processEvents.listenerCount('unhandledRejection')).toBe(0);
  expect(processEvents.listenerCount('uncaughtException')).toBe(0);
});

it('records a Fastify failure with correlated, redacted exported telemetry', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-telemetry-'));
  mkdirSync(join(directory, 'assets'));
  writeFileSync(join(directory, 'index.html'), 'test');
  const db = openDatabase(join(directory, 'db.sqlite'));
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const app = await buildApp({
    db, staticRoot: directory, build: { revision: null, builtAt: null, runUrl: null },
    isDraining: () => { throw Object.assign(new Error('prompt-canary token-canary'), {
      cookie: 'cookie-canary', authorization: 'authorization-canary',
    }); },
  });
  try {
    const span = trace.getTracer('test').startSpan('request');
    const response = await context.with(trace.setSpan(context.active(), span), () => app.inject('/healthz'));
    span.end();
    expect(response.statusCode).toBe(500);
    const record = logExporter.getFinishedLogRecords().at(-1);
    const exportedSpan = spanExporter.getFinishedSpans().find(
      (item) => item.spanContext().spanId === record?.attributes['span_id'],
    );
    expect(exportedSpan?.status.code).toBe(2);
    expect(exportedSpan?.events[0]?.attributes?.['exception.message']).toBe('UNHANDLED_HTTP_ERROR');
    expect(record?.attributes['trace_id']).toBe(exportedSpan?.spanContext().traceId);
    expect(record?.attributes['span_id']).toBe(exportedSpan?.spanContext().spanId);
    const payload = JSON.stringify([output.mock.calls, record, exportedSpan]);
    for (const canary of ['prompt-canary', 'token-canary', 'cookie-canary', 'authorization-canary']) {
      expect(payload).not.toContain(canary);
    }
  } finally {
    await app.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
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
