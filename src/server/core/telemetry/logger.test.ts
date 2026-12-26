import { context, trace, type Span } from '@opentelemetry/api';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor as SimpleLogProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { logEvent } from './logger.js';
import {
  getRecordedErrorInfo,
  installProcessErrorLogging,
  recordSafeFailure,
} from './errors.js';
import { startBackendTelemetry } from './sdk.js';
import { buildApp } from '../app.js';
import { openDatabase } from '../persistence/open.js';
import { ApiFailure } from '../http/problems.js';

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

it('emits structured OTel logs with active span correlation and zero direct console calls', () => {
  const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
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
      'run.id': 'run-123',
      'db.table': 'runs',
      prompt: 'prompt-canary',
      token: 'token-canary',
      repositoryName: 'private-repository-canary',
    });
  });

  expect(consoleInfo).not.toHaveBeenCalled();
  expect(consoleError).not.toHaveBeenCalled();

  const log = logExporter.getFinishedLogRecords().at(-1);
  expect(log?.body).toBe('REPOSITORY_SYNC_QUEUED');
  expect(log?.severityText).toBe('INFO');
  expect(log?.attributes).toMatchObject({
    trace_id: '0123456789abcdef0123456789abcdef',
    span_id: '0123456789abcdef',
    count: 2,
    'run.id': 'run-123',
    'db.table': 'runs',
  });
  const exported = JSON.stringify(log);
  for (const canary of ['prompt-canary', 'token-canary', 'private-repository-canary']) {
    expect(exported).not.toContain(canary);
  }
});

it('exports indexing diagnostics without the repository contents or input identifiers', () => {
  const safe = {
    'index.phase': 'reading', 'limit.resource': 'Source files', 'limit.actual': 5100, 'limit.maximum': 5000,
    'files.count': 5000, 'files.reused': 50, 'bytes.count': 42000, 'candidate.count': 14, 'selected.count': 2,
    'score.max': 0.7, 'cache.hit': true, duration_ms: 70,
  };
  logEvent('warn', 'INFORMATION_OPERATION_FAILED', { ...safe, path: 'canary', author: 'canary', vectors: [1], ref: 'canary' });
  const log = logExporter.getFinishedLogRecords().at(-1);
  expect(log?.attributes).toMatchObject(safe);
  expect(JSON.stringify(log)).not.toContain('canary');
  expect(log?.attributes).not.toHaveProperty('vectors');
});

it('accepts dotted event codes and attaches normalized SafeErrorInfo frames when error is provided', () => {
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const failure = new ApiFailure('RATE_LIMITED');
  failure.message = 'Bearer secret.jwt.token ghp_abcdefghij1234';

  logEvent('warn', 'provider.rate_limit', { 'provider.name': 'github' }, failure);

  expect(consoleWarn).not.toHaveBeenCalled();
  const log = logExporter.getFinishedLogRecords().at(-1);
  expect(log?.body).toBe('provider.rate_limit');
  expect(log?.attributes['provider.name']).toBe('github');
  expect(log?.attributes['error.type']).toBe('ApiFailure');
  expect(log?.attributes['error.code']).toBe('RATE_LIMITED');
  expect(Array.isArray(log?.attributes['error.frames'])).toBe(true);
  expect((log?.attributes['error.frames'] as string[])[0]).toMatch(/^src\/server\/core\/telemetry\/logger\.test\.ts:\d+$/);
  const exported = JSON.stringify(log);
  expect(exported).not.toContain('secret.jwt.token');
  expect(exported).not.toContain('ghp_abcdefghij1234');
});

it('exports bounded draft diagnostics with active trace context', () => {
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const span = trace.getTracer('test').startSpan('draft');
  context.with(trace.setSpan(context.active(), span), () => {
    logEvent('warn', 'WORK_ITEM_DRAFT_FAILED', {
      category: 'network',
      phase: 'send',
      attempts: 2,
      prompt: 'prompt-canary',
      token: 'token-canary',
    });
  });
  span.end();
  expect(consoleWarn).not.toHaveBeenCalled();
  const log = logExporter.getFinishedLogRecords().at(-1);
  expect(log?.body).toBe('WORK_ITEM_DRAFT_FAILED');
  expect(log?.attributes).toMatchObject({
    category: 'network', phase: 'send', attempts: 2,
    trace_id: span.spanContext().traceId, span_id: span.spanContext().spanId,
  });
  expect(JSON.stringify(log)).not.toContain('prompt-canary');
  expect(JSON.stringify(log)).not.toContain('token-canary');
});

it('creates a safe error span for failures without an active request span', async () => {
  const info = recordSafeFailure('UNHANDLED_REJECTION');
  expect(info).toEqual({ type: 'Error', code: 'UNHANDLED_REJECTION' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const span = spanExporter.getFinishedSpans().at(-1);
  const log = logExporter.getFinishedLogRecords().at(-1);
  expect(span?.status.code).toBe(2);
  expect(JSON.stringify(span)).toContain('UNHANDLED_REJECTION');
  expect(log?.attributes['error.code']).toBe('UNHANDLED_REJECTION');
  expect(log?.attributes['error.type']).toBe('Error');
  expect(log?.attributes['trace_id']).toBe(span?.spanContext().traceId);
  expect(log?.attributes['span_id']).toBe(span?.spanContext().spanId);
});

it('logs process failures once without rethrowing or exposing content, writes bounded stderr, and guards re-entrancy', () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const immediateSpy = vi.spyOn(globalThis, 'setImmediate');
  const error = Object.assign(new Error('prompt-canary token-canary'), {
    cookie: 'cookie-canary', authorization: 'authorization-canary',
    cause: new Error('exception-property-canary'),
  });

  // 1) unhandledRejection records once, writes bounded stderr, calls terminate directly (no setImmediate rethrow),
  //    and overlapping uncaughtException does not trigger a second flush/exit or stderr write.
  const rejEvents = new EventEmitter();
  const rejTerminate = vi.fn();
  const rejStderr: string[] = [];
  const removeRej = installProcessErrorLogging(rejEvents, {
    terminate: rejTerminate,
    stderr: { write: (chunk: string | Uint8Array) => { rejStderr.push(String(chunk)); return true; } },
  });
  const logsBeforeRej = logExporter.getFinishedLogRecords().length;

  rejEvents.emit('unhandledRejection', error);

  expect(consoleError).not.toHaveBeenCalled();
  expect(immediateSpy).not.toHaveBeenCalled();
  expect(rejTerminate).toHaveBeenCalledExactlyOnceWith('UNHANDLED_REJECTION');
  expect(rejStderr.join('')).toBe('Factory fatal error: UNHANDLED_REJECTION\n');
  expect(logExporter.getFinishedLogRecords().length).toBe(logsBeforeRej + 1);

  // Overlapping fatal error must not invoke terminate a second time
  rejEvents.emit('uncaughtException', error);
  expect(rejTerminate).toHaveBeenCalledTimes(1);
  expect(rejStderr.join('')).toBe('Factory fatal error: UNHANDLED_REJECTION\n');

  const recentLogs = logExporter.getFinishedLogRecords().slice(-2);
  const exported = JSON.stringify([recentLogs, spanExporter.getFinishedSpans()]);
  for (const canary of ['prompt-canary', 'token-canary', 'cookie-canary', 'authorization-canary', 'exception-property-canary']) {
    expect(exported).not.toContain(canary);
  }
  expect(recentLogs[0]?.attributes['error.code']).toBe('UNHANDLED_REJECTION');
  expect(recentLogs[1]?.attributes['error.code']).toBe('UNCAUGHT_EXCEPTION');
  expect(Array.isArray(recentLogs[0]?.attributes['error.frames'])).toBe(true);
  removeRej();
  expect(rejEvents.listenerCount('unhandledRejection')).toBe(0);
  expect(rejEvents.listenerCount('uncaughtException')).toBe(0);

  // 2) uncaughtException independently writes bounded stderr and terminates
  const excEvents = new EventEmitter();
  const excTerminate = vi.fn();
  const excStderr: string[] = [];
  const removeExc = installProcessErrorLogging(excEvents, {
    terminate: excTerminate,
    stderr: { write: (chunk: string | Uint8Array) => { excStderr.push(String(chunk)); return true; } },
  });
  excEvents.emit('uncaughtException', error);
  expect(excTerminate).toHaveBeenCalledExactlyOnceWith('UNCAUGHT_EXCEPTION');
  expect(excStderr.join('')).toBe('Factory fatal error: UNCAUGHT_EXCEPTION\n');
  removeExc();
});

it('records a Fastify failure with correlated, redacted exported telemetry', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-telemetry-'));
  mkdirSync(join(directory, 'assets'));
  writeFileSync(join(directory, 'index.html'), 'test');
  const db = openDatabase(join(directory, 'db.sqlite'));
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const app = await buildApp({
    db,
    staticRoot: directory,
    build: {
      version: '0.1.0',
      get revision(): string | null {
        throw Object.assign(new Error('prompt-canary token-canary'), {
          cookie: 'cookie-canary', authorization: 'authorization-canary',
        });
      },
      builtAt: null,
      runUrl: null,
    },
  });
  try {
    const span = trace.getTracer('test').startSpan('request');
    const response = await context.with(trace.setSpan(context.active(), span), () => app.inject('/api/build'));
    span.end();
    expect(response.statusCode).toBe(500);
    expect(consoleError).not.toHaveBeenCalled();
    const record = logExporter.getFinishedLogRecords().at(-1);
    const exportedSpan = spanExporter.getFinishedSpans().find(
      (item) => item.spanContext().spanId === record?.attributes['span_id'],
    );
    expect(exportedSpan?.status.code).toBe(2);
    expect(exportedSpan?.events[0]?.attributes?.['exception.message']).toBe('UNHANDLED_HTTP_ERROR');
    expect(record?.attributes['trace_id']).toBe(exportedSpan?.spanContext().traceId);
    expect(record?.attributes['span_id']).toBe(exportedSpan?.spanContext().spanId);
    const payload = JSON.stringify([record, exportedSpan]);
    for (const canary of ['prompt-canary', 'token-canary', 'cookie-canary', 'authorization-canary']) {
      expect(payload).not.toContain(canary);
    }
  } finally {
    await app.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('records SafeErrorInfo on the active span for both string codes and Error instances', () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const span = {
    recordException: vi.fn(),
    setStatus: vi.fn(),
    spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
  } as unknown as Span;
  const recordException = span.recordException as ReturnType<typeof vi.fn>;

  const failure = new ApiFailure('RATE_LIMITED');
  failure.message = 'secret-canary ghp_abcdefghij1234';

  const info = context.with(trace.setSpan(context.active(), span), () =>
    recordSafeFailure(failure, 'warn', { 'provider.name': 'github' }),
  );

  expect(consoleError).not.toHaveBeenCalled();
  expect(info.type).toBe('ApiFailure');
  expect(info.code).toBe('RATE_LIMITED');
  expect(info.frames?.length).toBeGreaterThan(0);
  expect(getRecordedErrorInfo(span)).toEqual(info);
  expect(recordException).toHaveBeenCalledOnce();
  expect(recordException.mock.calls[0]?.[0]).toMatchObject({ message: 'RATE_LIMITED' });
  expect(span.setStatus).toHaveBeenCalledWith({ code: 2, message: 'RATE_LIMITED' });

  const log = logExporter.getFinishedLogRecords().at(-1);
  expect(log?.body).toBe('OPERATION_FAILED');
  expect(log?.severityText).toBe('WARN');
  expect(log?.attributes).toMatchObject({
    'provider.name': 'github',
    'error.code': 'RATE_LIMITED',
    'error.type': 'ApiFailure',
  });
  expect(JSON.stringify(log)).not.toContain('secret-canary');
  expect(JSON.stringify(log)).not.toContain('ghp_abcdefghij1234');
});

it('replaces untrusted event names with a fixed safe value', () => {
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  logEvent('warn', 'secret-canary prompt-canary');
  expect(consoleWarn).not.toHaveBeenCalled();
  const log = logExporter.getFinishedLogRecords().at(-1);
  expect(log?.body).toBe('UNSAFE_LOG_EVENT');
  expect(log?.severityText).toBe('WARN');
});

it('correlates nonfatal warn logs with the active span without marking the span ERROR', () => {
  const span = trace.getTracer('test').startSpan('parent.operation');
  context.with(trace.setSpan(context.active(), span), () => {
    logEvent('warn', 'NONFATAL_CLEANUP_WARNING', { 'reason.code': 'NONFATAL_CLEANUP_WARNING' });
  });
  span.end();

  const exportedSpan = spanExporter.getFinishedSpans().find(
    (s) => s.spanContext().spanId === span.spanContext().spanId,
  );
  expect(exportedSpan?.status.code).not.toBe(2);
  expect(exportedSpan?.events).toHaveLength(0);

  const log = logExporter.getFinishedLogRecords().at(-1);
  expect(log?.body).toBe('NONFATAL_CLEANUP_WARNING');
  expect(log?.severityText).toBe('WARN');
  expect(log?.attributes).toMatchObject({
    'reason.code': 'NONFATAL_CLEANUP_WARNING',
    trace_id: span.spanContext().traceId,
    span_id: span.spanContext().spanId,
  });
});

it('still logs OPERATION_FAILED when active span recording throws', () => {
  const brokenSpan = {
    recordException: () => { throw new Error('span-boom'); },
    setStatus: vi.fn(),
    spanContext: () => ({ traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), traceFlags: 1 }),
  } as unknown as Span;

  const info = context.with(trace.setSpan(context.active(), brokenSpan), () =>
    recordSafeFailure('SPAN_BROKEN_CODE', 'error'),
  );
  expect(info).toEqual({ type: 'Error', code: 'SPAN_BROKEN_CODE' });
  const log = logExporter.getFinishedLogRecords().at(-1);
  expect(log?.body).toBe('OPERATION_FAILED');
  expect(log?.attributes['error.code']).toBe('SPAN_BROKEN_CODE');
});

it('wires default process error handlers cleanly when custom handlers are omitted and tolerates stderr write failure', () => {
  const processEvents = new EventEmitter();
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const stderrChunks: string[] = [];
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);

  const remove = installProcessErrorLogging(processEvents);
  try {
    processEvents.emit('unhandledRejection', new Error('rejection-canary'));
    processEvents.emit('uncaughtException', new Error('exception-canary'));
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderrChunks.join('')).toBe('Factory fatal error: UNHANDLED_REJECTION\n');
  } finally {
    remove();
    stderrSpy.mockRestore();
  }

  // Unwritable stderr must not prevent terminate from running
  const brokenEvents = new EventEmitter();
  const terminate = vi.fn();
  const removeBroken = installProcessErrorLogging(brokenEvents, {
    terminate,
    stderr: {
      write() {
        throw new Error('EPIPE');
      },
    },
  });
  try {
    brokenEvents.emit('uncaughtException', new Error('boom'));
    expect(terminate).toHaveBeenCalledExactlyOnceWith('UNCAUGHT_EXCEPTION');
  } finally {
    removeBroken();
  }
});
