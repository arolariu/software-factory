import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, logs, metrics, propagation, SeverityNumber, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, type LogRecordExporter, type ReadableLogRecord } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiFailure } from '../http/problems.js';
import { DEFAULT_HISTOGRAM_S_BOUNDARIES } from './constants.js';
import { recordSafeFailure } from './errors.js';
import { logEvent } from './logger.js';
import { isIgnoredTelemetryPath, startBackendTelemetry } from './sdk.js';

afterEach(() => {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  vi.restoreAllMocks();
});

it('starts with always-on local NDJSON exporters without an OTLP endpoint', async () => {
  const telemetry = startBackendTelemetry({
    NODE_ENV: 'development',
  }, { instrumentations: [] });
  try {
    const tracer = trace.getTracer('software-factory');
    tracer.startActiveSpan('sqlite.select.runs', { kind: SpanKind.INTERNAL }, (span) => {
      span.setAttribute('db.system', 'sqlite');
      span.setAttribute('db.table', 'runs');
      span.setAttribute('run.id', 'run-42');
      span.setAttribute('token', 'ghp_1234567890abcdefghij');
      span.addEvent('attempt.start', { 'session.attempt': 1 });
      logEvent('info', 'SERVER_READY', { 'run.id': 'run-42', secret: 'secret-canary' });
      span.setStatus({ code: SpanStatusCode.OK });
      span.end();
    });

    metrics.getMeter('software-factory').createCounter('factory.test.counter').add(1, {
      'operation.outcome': 'success',
      'run.id': 'run-42',
    });

    // NDJSON trace export is batched asynchronously (never synchronous inside span.end()).
    expect(telemetry.sink.query({ signal: 'trace' })).toHaveLength(0);
    await telemetry.forceFlush();

    const traces = telemetry.sink.query({ signal: 'trace' });
    expect(traces).toHaveLength(1);
    const traceRec = traces[0]!;
    if (traceRec.signal !== 'trace') throw new Error('expected trace');
    expect(traceRec.name).toBe('sqlite.select.runs');
    expect(traceRec.attrs).toEqual({
      'db.system': 'sqlite',
      'db.table': 'runs',
      'run.id': 'run-42',
    });
    expect(traceRec.events).toHaveLength(1);
    expect(traceRec.events![0]!.name).toBe('attempt.start');
    expect(JSON.stringify(traceRec)).not.toContain('ghp_1234567890');

    const logRecords = telemetry.sink.query({ signal: 'log' });
    expect(logRecords).toHaveLength(1);
    const logRec = logRecords[0]!;
    if (logRec.signal !== 'log') throw new Error('expected log');
    expect(logRec.event).toBe('SERVER_READY');
    expect(logRec.traceId).toBe(traceRec.traceId);
    expect(JSON.stringify(logRec)).not.toContain('secret-canary');

    const streamClosed = vi.fn();
    telemetry.sink.trackStream(streamClosed);
    telemetry.forwardBrowserRecords([{
      signal: 'log',
      ts: new Date().toISOString(),
      level: 'info',
      event: 'NOOP_NO_OTLP',
      attrs: {},
    }]);
    await expect(telemetry.shutdown()).resolves.toBeUndefined();
    expect(streamClosed).toHaveBeenCalledOnce();
    await expect(telemetry.shutdown()).resolves.toBeUndefined();

    const metricRecords = telemetry.sink.query({ signal: 'metric' });
    const counter = metricRecords.find((r) => r.signal === 'metric' && r.name === 'factory.test.counter');
    expect(counter).toBeDefined();
    if (counter?.signal === 'metric') {
      expect(counter.value).toBe(1);
      expect(counter.attrs).toEqual({ 'operation.outcome': 'success' });
    }
    const uptime = metricRecords.find((r) => r.signal === 'metric' && r.name === 'factory.process.uptime');
    expect(uptime).toBeDefined();
    if (uptime?.signal === 'metric') {
      expect(uptime.kind).toBe('gauge');
      expect(uptime.unit).toBe('s');
      expect(uptime.value).toBeGreaterThanOrEqual(0);
    }
  } finally {
    await telemetry.shutdown();
  }
});

it('does not emit duplicate console logs when OTEL_LOGS_EXPORTER=console', async () => {
  const consoleDir = vi.spyOn(console, 'dir').mockImplementation(() => undefined);
  const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const otlpLog = new InMemoryLogRecordExporter();
  const telemetry = startBackendTelemetry({
    OTEL_LOGS_EXPORTER: 'console',
    OTEL_METRICS_EXPORTER: 'none',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.invalid:4318',
  }, {
    instrumentations: [],
    otlpLogExporter: otlpLog,
  });
  try {
    logEvent('info', 'CONSOLE_MODE_EVENT', { count: 3 });
    expect(telemetry.sink.query({ signal: 'log' })).toHaveLength(1);
    expect(consoleDir).not.toHaveBeenCalled();
    expect(consoleLog).not.toHaveBeenCalled();
    expect(consoleInfo).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    await telemetry.shutdown();
    expect(otlpLog.getFinishedLogRecords()).toHaveLength(0);
  } finally {
    await telemetry.shutdown();
  }
});

it('suppresses export to both sink and OTLP when a signal exporter is set to none', async () => {
  const otlpTrace = new InMemorySpanExporter();
  const otlpMetric = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const otlpLog = new InMemoryLogRecordExporter();
  const telemetry = startBackendTelemetry({
    OTEL_TRACES_EXPORTER: 'none',
    OTEL_METRICS_EXPORTER: 'none',
    OTEL_LOGS_EXPORTER: 'none',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.invalid:4318',
  }, {
    instrumentations: [],
    otlpTraceExporter: otlpTrace,
    otlpMetricExporter: otlpMetric,
    otlpLogExporter: otlpLog,
  });
  try {
    trace.getTracer('test').startSpan('server.startup').end();
    metrics.getMeter('test').createCounter('factory.suppressed').add(1);
    logEvent('info', 'SUPPRESSED_EVENT');
    await telemetry.shutdown();
    expect(telemetry.sink.query()).toHaveLength(0);
    expect(otlpTrace.getFinishedSpans()).toHaveLength(0);
    expect(otlpMetric.getMetrics()).toHaveLength(0);
    expect(otlpLog.getFinishedLogRecords()).toHaveLength(0);
  } finally {
    await telemetry.shutdown();
  }
});

it('is a complete no-op with no-op sink and providers when explicitly disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-otel-disabled-'));
  const written: string[] = [];
  const telemetry = startBackendTelemetry({
    OTEL_SDK_DISABLED: 'true',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.invalid',
  }, { instrumentations: [] });
  try {
    telemetry.attachStdout({ write: (chunk: string) => { written.push(chunk); return true; } });
    telemetry.attachFileSink(dir);
    telemetry.sink.attachStdout({ write: (chunk: string) => { written.push(chunk); return true; } });
    telemetry.sink.attachFileSink(dir);
    const unsub = telemetry.sink.subscribe({}, () => undefined);
    unsub();
    const untrack = telemetry.sink.trackStream(() => undefined);
    untrack();
    telemetry.sink.closeAllStreams();
    await telemetry.sink.flushAndClose();
    telemetry.sink.write({
      signal: 'log',
      ts: new Date().toISOString(),
      source: 'server',
      service: 'software-factory',
      level: 'info',
      event: 'IGNORED_EVENT',
      attrs: {},
    });
    telemetry.forwardBrowserRecords([{
      signal: 'log',
      ts: new Date().toISOString(),
      level: 'info',
      event: 'UI_IGNORED',
      attrs: {},
    }]);
    expect(telemetry.sink.query()).toEqual([]);
    expect(telemetry.sink.lastSeq()).toBe(0);
    expect(telemetry.sink.droppedCount()).toBe(0);
    expect(written).toEqual([]);
    expect(existsSync(join(dir, 'telemetry'))).toBe(false);
    await expect(telemetry.shutdown()).resolves.toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('fans out sanitized records to both local NDJSON sink and OTLP exporters and preserves descriptive spans and SafeErrorInfo', async () => {
  const otlpSpans: ReadableSpan[] = [];
  const otlpTrace: SpanExporter = {
    export(spans, callback) {
      otlpSpans.push(...spans);
      callback({ code: 0 });
    },
    forceFlush: async () => undefined,
    shutdown: async () => undefined,
  };
  const otlpMetric = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const otlpLogs: ReadableLogRecord[] = [];
  const otlpLog: LogRecordExporter = {
    export(records, callback) {
      otlpLogs.push(...records);
      callback({ code: 0 });
    },
    forceFlush: async () => undefined,
    shutdown: async () => undefined,
  };
  const telemetry = startBackendTelemetry({
    OTEL_SERVICE_NAME: 'factory-dual',
    OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=staging',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.invalid:4318',
  }, {
    instrumentations: [],
    otlpTraceExporter: otlpTrace,
    otlpMetricExporter: otlpMetric,
    otlpLogExporter: otlpLog,
  });
  try {
    trace.getTracer('software-factory').startActiveSpan(
      'POST /api/connections/:id/runs',
      { kind: SpanKind.SERVER },
      (span) => {
        span.setAttribute('http.request.method', 'POST');
        span.setAttribute('http.route', '/api/connections/:id/runs');
        span.setAttribute('run.id', 'run-99');
        span.setAttribute('authorization', 'Bearer secret-canary');
        span.addEvent('retry.scheduled', { 'session.retry_count': 2, cookie: 'cookie-canary' });
        const failure = new ApiFailure('RATE_LIMITED');
        failure.message = 'raw-secret-message ghp_1234567890abcdef';
        recordSafeFailure(failure, 'warn', { 'provider.name': 'github' });
        span.end();
      },
    );

    const meter = metrics.getMeter('software-factory');
    meter.createCounter('factory.dual.count', {
      unit: '1',
      description: 'Dual fanout counter',
    }).add(2, {
      'provider.name': 'github',
      'run.id': 'run-99',
      authorization: 'Bearer metric-secret-canary',
    });
    meter.createCounter('bad metric?token=metric-name-canary', {
      unit: 'ms?secret=unit-canary',
      description: 'Bearer metric-desc-canary',
    }).add(1, {
      'operation.outcome': 'success',
      'session.id': 'session-99',
    });

    const directTraceId = '1'.repeat(32);
    const directSpanId = '2'.repeat(16);
    logs.getLogger('software-factory').emit({
      severityNumber: SeverityNumber.WARN,
      severityText: 'Bearer severity-canary',
      body: 'raw prompt ghp_1234567890abcdef direct-log-body-canary',
      eventName: 'bad event?token=event-name-canary',
      attributes: {
        'provider.name': 'github',
        'run.id': 'run-99',
        prompt: 'direct-prompt-canary',
        authorization: 'Bearer direct-auth-canary',
        'unknown.attr': 'dropped-canary',
        trace_id: directTraceId,
        span_id: directSpanId,
        'error.type': 'ApiFailure',
        'error.code': 'RATE_LIMITED',
        'error.frames': ['src/server/telemetry/sdk.ts:42', '/Users/alice/secret.ts:10'],
      },
    });
    logs.getLogger('software-factory').emit({
      severityNumber: SeverityNumber.INFO,
      body: 'DIRECT_FRAMES_ONLY',
      attributes: {
        trace_id: 'not-a-trace-id',
        span_id: 'not-a-span-id',
        'error.frames': ['src/server/main.ts:10', 'Bearer frame-secret-canary'],
      },
    });

    telemetry.forwardBrowserRecords([{
      signal: 'trace',
      ts: '2026-12-13T12:00:00.000Z',
      startTimeUnixNano: '1765627200000000000',
      endTimeUnixNano: '1765627200100000000',
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      name: 'ui.action.run_launch',
      kind: 'internal',
      status: 'ok',
      durationMs: 100,
      attrs: { 'ui.action': 'run_launch' },
    }]);

    await telemetry.shutdown();

    const sinkTrace = telemetry.sink.query({ signal: 'trace' })[0];
    expect(sinkTrace?.signal).toBe('trace');
    if (sinkTrace?.signal === 'trace') {
      expect(sinkTrace.name).toBe('POST /api/connections/:id/runs');
      expect(sinkTrace.attrs).toEqual({
        'http.request.method': 'POST',
        'http.route': '/api/connections/:id/runs',
        'run.id': 'run-99',
      });
      expect(sinkTrace.events?.[0]).toMatchObject({
        name: 'retry.scheduled',
        attrs: { 'session.retry_count': 2 },
      });
      expect(sinkTrace.error?.type).toBe('ApiFailure');
      expect(sinkTrace.error?.code).toBe('RATE_LIMITED');
      expect(sinkTrace.error?.frames?.length).toBeGreaterThan(0);
    }

    const serverSpan = otlpSpans.find((s) => s.name === 'POST /api/connections/:id/runs');
    const browserSpan = otlpSpans.find((s) => s.name === 'ui.action.run_launch');
    expect(serverSpan).toBeDefined();
    expect(browserSpan).toBeDefined();
    expect(browserSpan?.resource.attributes['service.name']).toBe('factory-dual-web');
    expect(serverSpan?.attributes).toMatchObject({
      'http.request.method': 'POST',
      'http.route': '/api/connections/:id/runs',
      'run.id': 'run-99',
    });
    expect(serverSpan?.events.find((e) => e.name === 'retry.scheduled')?.attributes).toEqual({
      'session.retry_count': 2,
    });
    expect(serverSpan?.events.find((e) => e.name === 'exception')?.attributes).toMatchObject({
      'exception.type': 'ApiFailure',
      'exception.message': 'RATE_LIMITED',
    });

    const sinkMetrics = telemetry.sink.query({ signal: 'metric' });
    const sinkDualMetric = sinkMetrics.find((m) => m.signal === 'metric' && m.name === 'factory.dual.count');
    expect(sinkDualMetric?.signal).toBe('metric');
    if (sinkDualMetric?.signal === 'metric') {
      expect(sinkDualMetric.attrs).toEqual({ 'provider.name': 'github' });
      expect(sinkDualMetric.unit).toBe('1');
    }
    const sinkSanitizedMetric = sinkMetrics.find((m) => m.signal === 'metric' && m.name === 'metric');
    expect(sinkSanitizedMetric?.signal).toBe('metric');
    if (sinkSanitizedMetric?.signal === 'metric') {
      expect(sinkSanitizedMetric.attrs).toEqual({ 'operation.outcome': 'success' });
      expect(sinkSanitizedMetric.unit).toBeUndefined();
    }

    const exportedMetrics = otlpMetric.getMetrics().flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics));
    const otlpDualMetric = exportedMetrics.find((m) => m.descriptor.name === 'factory.dual.count');
    expect(otlpDualMetric).toBeDefined();
    expect(otlpDualMetric?.descriptor.unit).toBe('1');
    expect(otlpDualMetric?.descriptor.description).toBe('Dual fanout counter');
    expect(otlpDualMetric?.dataPoints[0]?.attributes).toEqual({ 'provider.name': 'github' });

    const otlpSanitizedMetric = exportedMetrics.find((m) => m.descriptor.name === 'metric');
    expect(otlpSanitizedMetric).toBeDefined();
    expect(otlpSanitizedMetric?.descriptor.unit).toBe('');
    expect(otlpSanitizedMetric?.descriptor.description).toBe('[REDACTED]');
    expect(otlpSanitizedMetric?.dataPoints[0]?.attributes).toEqual({ 'operation.outcome': 'success' });

    const sinkLogs = telemetry.sink.query({ signal: 'log' });
    const sinkDirectLog = sinkLogs.find((l) => l.signal === 'log' && l.event === 'UNSAFE_LOG_EVENT');
    expect(sinkDirectLog?.signal).toBe('log');
    if (sinkDirectLog?.signal === 'log') {
      expect(sinkDirectLog.traceId).toBe(directTraceId);
      expect(sinkDirectLog.spanId).toBe(directSpanId);
      expect(sinkDirectLog.attrs).toEqual({
        'provider.name': 'github',
        'run.id': 'run-99',
        'error.type': 'ApiFailure',
        'error.code': 'RATE_LIMITED',
      });
      expect(sinkDirectLog.error).toEqual({
        type: 'ApiFailure',
        code: 'RATE_LIMITED',
        frames: ['src/server/telemetry/sdk.ts:42'],
      });
    }

    const otlpDirectLog = otlpLogs.find((l) => l.body === 'UNSAFE_LOG_EVENT');
    expect(otlpDirectLog).toBeDefined();
    expect(otlpDirectLog?.eventName).toBe('UNSAFE_LOG_EVENT');
    expect(otlpDirectLog?.severityText).toBe('WARN');
    expect(otlpDirectLog?.attributes).toEqual({
      'provider.name': 'github',
      'run.id': 'run-99',
      trace_id: directTraceId,
      span_id: directSpanId,
      'error.type': 'ApiFailure',
      'error.code': 'RATE_LIMITED',
      'error.frames': ['src/server/telemetry/sdk.ts:42'],
    });

    const otlpFramesOnlyLog = otlpLogs.find((l) => l.body === 'DIRECT_FRAMES_ONLY');
    expect(otlpFramesOnlyLog).toBeDefined();
    expect(otlpFramesOnlyLog?.attributes).toEqual({
      'error.frames': ['src/server/main.ts:10'],
    });

    const otlpFailureLog = otlpLogs.find((l) => l.body === 'OPERATION_FAILED');
    expect(otlpFailureLog).toBeDefined();
    expect(otlpFailureLog?.attributes).toMatchObject({
      'provider.name': 'github',
      'error.type': 'ApiFailure',
      'error.code': 'RATE_LIMITED',
    });
    expect(otlpFailureLog?.attributes['trace_id']).toBe(serverSpan?.spanContext().traceId);
    expect(otlpFailureLog?.attributes['span_id']).toBe(serverSpan?.spanContext().spanId);
    expect(Array.isArray(otlpFailureLog?.attributes['error.frames'])).toBe(true);

    const serialized = JSON.stringify([
      telemetry.sink.query(),
      otlpSpans,
      otlpMetric.getMetrics(),
      otlpLogs,
    ]);
    expect(serialized).not.toContain('secret-canary');
    expect(serialized).not.toContain('cookie-canary');
    expect(serialized).not.toContain('raw-secret-message');
    expect(serialized).not.toContain('ghp_1234567890abcdef');
    expect(serialized).not.toContain('metric-secret-canary');
    expect(serialized).not.toContain('metric-name-canary');
    expect(serialized).not.toContain('unit-canary');
    expect(serialized).not.toContain('metric-desc-canary');
    expect(serialized).not.toContain('session-99');
    expect(serialized).not.toContain('severity-canary');
    expect(serialized).not.toContain('direct-log-body-canary');
    expect(serialized).not.toContain('event-name-canary');
    expect(serialized).not.toContain('direct-prompt-canary');
    expect(serialized).not.toContain('direct-auth-canary');
    expect(serialized).not.toContain('dropped-canary');
    expect(serialized).not.toContain('/Users/alice/secret.ts');
    expect(serialized).not.toContain('frame-secret-canary');
    expect(serialized).not.toContain('not-a-trace-id');
    expect(serialized).not.toContain('not-a-span-id');
  } finally {
    await telemetry.shutdown();
  }
});

it('ignores /healthz and /api/telemetry/*, emits exactly one SERVER span per Fastify request, and preserves outgoing http.get CLIENT spans', async () => {
  expect(isIgnoredTelemetryPath('/healthz')).toBe(true);
  expect(isIgnoredTelemetryPath('/healthz?probe=1')).toBe(true);
  expect(isIgnoredTelemetryPath('/api/telemetry/config')).toBe(true);
  expect(isIgnoredTelemetryPath('/api/telemetry/ingest')).toBe(true);
  expect(isIgnoredTelemetryPath('/api/telemetry/recent?limit=25')).toBe(true);
  expect(isIgnoredTelemetryPath('/api/telemetry/stream?signal=trace')).toBe(true);
  expect(isIgnoredTelemetryPath('http://127.0.0.1:3000/api/telemetry/ingest?x=1')).toBe(true);
  expect(isIgnoredTelemetryPath('http://[invalid')).toBe(false);
  expect(isIgnoredTelemetryPath('/api/telemetry-other')).toBe(false);
  expect(isIgnoredTelemetryPath('/api/runs')).toBe(false);
  expect(isIgnoredTelemetryPath(undefined)).toBe(false);

  const telemetry = startBackendTelemetry({ NODE_ENV: 'test' });
  const { default: Fastify } = await import('fastify');
  const http = createRequire(import.meta.url)('http') as typeof import('node:http');
  const { connect } = await import('node:net');

  const upstream = createServer((_req, res) => res.end('ok'));
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const app = Fastify();
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/api/telemetry/config', async () => ({ enabled: true }));
  app.post('/api/telemetry/ingest', async () => ({ accepted: 0 }));
  app.get('/api/telemetry/recent', async () => ({ items: [] }));
  app.get('/api/telemetry/stream', async () => 'ok');
  app.get('/api/runs', async () => ({ items: [] }));
  app.get('/api/runs/:id', async () => {
    await new Promise<void>((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${upstreamPort}/upstream-ping`, (res) => {
        res.resume();
        res.on('end', () => undefined);
      });
      req.on('close', resolve);
      req.on('error', reject);
    });
    return { ok: true };
  });

  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve, reject) => {
      const req = http.get(`${app.listeningOrigin}/healthz`, (res) => {
        res.resume();
        res.on('end', () => undefined);
      });
      req.on('close', resolve);
      req.on('error', reject);
    });
    await fetch(`${app.listeningOrigin}/healthz?check=1`);
    await fetch(`${app.listeningOrigin}/api/telemetry/config`);
    await fetch(`${app.listeningOrigin}/api/telemetry/ingest`, { method: 'POST', body: '{}' });
    await fetch(`${app.listeningOrigin}/api/telemetry/recent?limit=5`);
    await fetch(`${app.listeningOrigin}/api/telemetry/stream?signal=trace`);
    await telemetry.forceFlush();

    expect(telemetry.sink.query({ signal: 'trace' })).toHaveLength(0);

    // Send one raw TCP HTTP request (so the test client itself creates no client span)
    // and assert Fastify produces exactly ONE SERVER span while outgoing http.get produces a CLIENT span.
    const addr = app.server.address() as { port: number };
    const beforeSingleReqSeq = telemetry.sink.lastSeq();
    await new Promise<void>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port: addr.port }, () => {
        socket.write('GET /api/runs/run-456 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      });
      socket.resume();
      socket.on('end', resolve);
      socket.on('error', reject);
    });
    await telemetry.forceFlush();

    const singleReqSpans = telemetry.sink
      .query({ signal: 'trace', afterSeq: beforeSingleReqSeq })
      .filter((r) => r.signal === 'trace');
    const serverSpans = singleReqSpans.filter((s) => s.kind === 'server');
    expect(serverSpans).toHaveLength(1);
    expect(serverSpans[0]!.name).toBe('GET /api/runs/:id');
    expect(serverSpans[0]!.attrs['http.route']).toBe('/api/runs/:id');

    const clientSpans = singleReqSpans.filter((s) => s.kind === 'client');
    expect(clientSpans).toHaveLength(1);
    expect(clientSpans[0]!.traceId).toBe(serverSpans[0]!.traceId);

    await fetch(`${app.listeningOrigin}/api/runs`);
    await fetch(`${app.listeningOrigin}/api/does-not-exist`);
    await telemetry.forceFlush();

    const spans = telemetry.sink.query({ signal: 'trace' });
    expect(spans.length).toBeGreaterThan(0);
    expect(spans.some((s) => s.signal === 'trace' && s.attrs['http.route'] === '/api/runs')).toBe(true);
  } finally {
    await app.close();
    await new Promise<void>((resolve, reject) => upstream.close((err) => err ? reject(err) : resolve()));
    await telemetry.shutdown();
  }
});

it('treats a failed shutdown as best-effort, safe and idempotent', async () => {
  const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const emitted: Array<{ body?: unknown; attributes?: Record<string, unknown> }> = [];
  const getLogger = vi.spyOn(logs, 'getLogger').mockReturnValue({
    emit: (record: { body?: unknown; attributes?: Record<string, unknown> }) => { emitted.push(record); },
  } as ReturnType<typeof logs.getLogger>);
  const shutdown = vi.fn().mockRejectedValue(new Error('sensitive collector response'));
  const telemetry = startBackendTelemetry({}, {
    spanProcessors: [{ onStart: () => undefined, onEnd: () => undefined, forceFlush: async () => undefined, shutdown }],
    instrumentations: [],
  });
  try {
    await Promise.all([telemetry.shutdown(), telemetry.shutdown()]);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(diagnostic).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.body).toBe('OPERATION_FAILED');
    expect(emitted[0]?.attributes?.['error.code']).toBe('TELEMETRY_SHUTDOWN_FAILED');
    expect(JSON.stringify(emitted)).not.toContain('sensitive collector response');
  } finally {
    getLogger.mockRestore();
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
    const span = trace.getTracer('factory-tests').startSpan('server.startup');
    span.end();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(exporter.getFinishedSpans()).toHaveLength(1);
    expect(exporter.getFinishedSpans()[0]!.resource.attributes).toMatchObject({
      'service.name': 'factory-tests',
      'service.version': telemetry.config.serviceVersion,
      'deployment.environment.name': 'test',
    });
  } finally {
    await telemetry.shutdown();
  }
});

it('drops out-of-range HTTP status codes and caps span events at 64 in privacyProcessor', async () => {
  const exporter = new InMemorySpanExporter();
  const telemetry = startBackendTelemetry({}, {
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
    metricReaders: [],
    instrumentations: [],
  });
  try {
    const tracer = trace.getTracer('test');
    const linked = tracer.startSpan('server.startup');
    linked.end();
    const span = tracer.startSpan('server.shutdown', {
      links: [{ context: linked.spanContext() }],
      attributes: { 'http.method': 'GET', 'http.status_code': 999 },
    });
    for (let i = 0; i < 70; i += 1) {
      span.addEvent(`step.item_${i}`);
    }
    span.end();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const finished = exporter.getFinishedSpans().find((s) => s.name === 'server.shutdown');
    expect(finished).toBeDefined();
    expect(finished?.attributes['http.request.method']).toBe('GET');
    expect(finished?.attributes['http.response.status_code']).toBeUndefined();
    expect(finished?.events).toHaveLength(64);
    expect(finished?.links).toHaveLength(1);
  } finally {
    await telemetry.shutdown();
  }
});

it('builds OTLP exporters for grpc, http/json, http/protobuf and logs invalid endpoints safely', async () => {
  const emitted: Array<{ body?: unknown }> = [];
  const getLogger = vi.spyOn(logs, 'getLogger').mockReturnValue({
    emit: (record: { body?: unknown }) => { emitted.push(record); },
  } as ReturnType<typeof logs.getLogger>);
  const invalidTelemetry = startBackendTelemetry({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'ftp://collector.invalid:4318',
  }, { instrumentations: [] });
  try {
    expect(emitted.some((entry) => entry.body === 'TELEMETRY_ENDPOINT_INVALID')).toBe(true);
  } finally {
    getLogger.mockRestore();
    await invalidTelemetry.shutdown();
  }

  const dummyCollector = createServer((_req, res) => res.end());
  await new Promise<void>((resolve) => dummyCollector.listen(0, '127.0.0.1', resolve));
  const collectorPort = (dummyCollector.address() as { port: number }).port;
  try {
    for (const [protocol, endpoint] of [
      ['grpc', `localhost:${collectorPort}`],
      ['grpc', `http://127.0.0.1:${collectorPort}`],
      ['http/json', `http://127.0.0.1:${collectorPort}`],
      ['http/protobuf', `http://127.0.0.1:${collectorPort}/otlp`],
    ] as const) {
      trace.disable();
      logs.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
      const telemetry = startBackendTelemetry({
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        OTEL_EXPORTER_OTLP_PROTOCOL: protocol,
        OTEL_EXPORTER_OTLP_TIMEOUT: '100',
        OTEL_METRIC_EXPORT_INTERVAL: '60000',
      }, { instrumentations: [] });
      await telemetry.shutdown();
    }
  } finally {
    await new Promise<void>((resolve, reject) => dummyCollector.close((err) => err ? reject(err) : resolve()));
  }

  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  const selectAggregationTemporality = vi.fn(() => AggregationTemporality.CUMULATIVE);
  const selectAggregation = vi.fn(() => ({ type: 0 }));
  const customMetricExporter = {
    export: (_metrics: unknown, cb: (r: { code: number }) => void) => cb({ code: 0 }),
    forceFlush: async () => undefined,
    shutdown: async () => undefined,
    selectAggregationTemporality,
    selectAggregation,
  };
  const customTelemetry = startBackendTelemetry({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.invalid:4318',
    OTEL_METRIC_EXPORT_INTERVAL: '60000',
  }, {
    instrumentations: [],
    otlpTraceExporter: new InMemorySpanExporter(),
    otlpMetricExporter: customMetricExporter as never,
    otlpLogExporter: new InMemoryLogRecordExporter(),
  });
  try {
    trace.getTracer('test').startActiveSpan('server.plain_error', (span) => {
      recordSafeFailure('PLAIN_CODE');
      span.end();
    });
    metrics.getMeter('test').createCounter('factory.no_desc.count').add(1, { 'operation.outcome': 'ok' });
    logs.getLogger('test').emit({
      eventName: 'ONLY_EVENT_NAME',
      attributes: {
        'error.type': 'Error',
        'error.code': 'NO_FRAMES_CODE',
      },
    });
    customTelemetry.forwardBrowserRecords([{
      signal: 'metric',
      ts: '2026-12-13T12:00:00.000Z',
      name: 'ui.ping',
      kind: 'counter',
      value: 1,
      attrs: {},
    }]);
    await customTelemetry.shutdown();
    expect(selectAggregationTemporality).toHaveBeenCalled();
  } finally {
    await customTelemetry.shutdown();
  }

  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  const consoleModeTelemetry = startBackendTelemetry({
    OTEL_TRACES_EXPORTER: 'console',
    OTEL_METRICS_EXPORTER: 'console',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.invalid:4318',
  }, { instrumentations: [] });
  await consoleModeTelemetry.shutdown();
});

it('preserves trailing exception events past the 64-event cap into NdjsonSpanExporter and OTLP', async () => {
  const otlpSpans: ReadableSpan[] = [];
  const otlpTrace: SpanExporter = {
    export(spans, callback) {
      otlpSpans.push(...spans);
      callback({ code: 0 });
    },
    forceFlush: async () => undefined,
    shutdown: async () => undefined,
  };
  const telemetry = startBackendTelemetry({
    OTEL_METRICS_EXPORTER: 'none',
    OTEL_LOGS_EXPORTER: 'none',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.invalid:4318',
  }, {
    instrumentations: [],
    otlpTraceExporter: otlpTrace,
  });
  try {
    trace.getTracer('software-factory').startActiveSpan('run.session', (span) => {
      for (let i = 0; i < 70; i += 1) {
        span.addEvent(`tool.call_${i}`, { 'session.attempt': i + 1 });
      }
      const failure = Object.assign(new TypeError('sensitive-session-message'), { code: 'SESSION_FAILED' });
      recordSafeFailure(failure, 'error');
      span.end();
    });
    await telemetry.shutdown();

    const sinkTrace = telemetry.sink.query({ signal: 'trace' }).find(
      (r) => r.signal === 'trace' && r.name === 'run.session',
    );
    expect(sinkTrace?.signal).toBe('trace');
    if (sinkTrace?.signal !== 'trace') throw new Error('expected trace');
    expect(sinkTrace.error).toBeDefined();
    expect(sinkTrace.error?.type).toBe('TypeError');
    expect(sinkTrace.error?.code).toBe('SESSION_FAILED');
    expect(sinkTrace.error?.frames?.some((f) => f.includes('src/server/core/telemetry/sdk.test.ts:'))).toBe(true);
    expect(sinkTrace.events).toHaveLength(63);
    expect(JSON.stringify(sinkTrace)).not.toContain('sensitive-session-message');

    const otlpSpan = otlpSpans.find((s) => s.name === 'run.session');
    expect(otlpSpan).toBeDefined();
    expect(otlpSpan!.events).toHaveLength(64);
    const exceptionEvent = otlpSpan!.events.find((e) => e.name === 'exception');
    expect(exceptionEvent?.attributes?.['exception.type']).toBe('TypeError');
    expect(exceptionEvent?.attributes?.['exception.message']).toBe('SESSION_FAILED');
    expect(String(exceptionEvent?.attributes?.['exception.stacktrace'])).toContain('src/server/core/telemetry/sdk.test.ts:');
  } finally {
    await telemetry.shutdown();
  }
});

it('batches NDJSON trace export asynchronously and flushes deterministically via forceFlush() and shutdown()', async () => {
  const telemetry = startBackendTelemetry({
    NODE_ENV: 'test',
    OTEL_METRICS_EXPORTER: 'none',
    OTEL_LOGS_EXPORTER: 'none',
  }, { instrumentations: [] });
  try {
    const writeSpy = vi.spyOn(telemetry.sink, 'write');
    trace.getTracer('software-factory.sqlite').startSpan('sqlite.select.runs').end();
    // Ending a span must NOT synchronously invoke sink.write() inside the caller's critical section
    expect(writeSpy).not.toHaveBeenCalled();
    expect(telemetry.sink.query({ signal: 'trace' })).toHaveLength(0);

    await telemetry.forceFlush();
    expect(
      telemetry.sink.query({ signal: 'trace' }).some(
        (r) => r.signal === 'trace' && r.name === 'sqlite.select.runs',
      ),
    ).toBe(true);

    trace.getTracer('software-factory.sqlite').startSpan('sqlite.insert.runs').end();
    expect(
      telemetry.sink.query({ signal: 'trace' }).some(
        (r) => r.signal === 'trace' && r.name === 'sqlite.insert.runs',
      ),
    ).toBe(false);

    await telemetry.shutdown();
    expect(
      telemetry.sink.query({ signal: 'trace' }).some(
        (r) => r.signal === 'trace' && r.name === 'sqlite.insert.runs',
      ),
    ).toBe(true);
  } finally {
    await telemetry.shutdown();
  }

  // Disabled telemetry forceFlush() is a safe no-op
  const disabled = startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' }, { instrumentations: [] });
  await expect(disabled.forceFlush()).resolves.toBeUndefined();
});

it('installs explicit second-scale histogram boundaries across all server meters', async () => {
  const otlpMetric = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const telemetry = startBackendTelemetry({
    OTEL_TRACES_EXPORTER: 'none',
    OTEL_LOGS_EXPORTER: 'none',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.invalid:4318',
    OTEL_METRIC_EXPORT_INTERVAL: '60000',
  }, {
    instrumentations: [],
    otlpMetricExporter: otlpMetric,
  });

  try {
    const serverMeters = [
      { meter: metrics.getMeter('software-factory', '1'), name: 'http.server.request.duration' },
      { meter: metrics.getMeter('software-factory.sqlite'), name: 'factory.db.query.duration' },
      { meter: metrics.getMeter('software-factory.domain'), name: 'factory.domain.duration' },
      { meter: metrics.getMeter('software-factory.git'), name: 'factory.git.exec.duration' },
    ];

    for (const { meter, name } of serverMeters) {
      const hist = meter.createHistogram(name, { unit: 's' });
      hist.record(0.02, { 'operation.outcome': 'success' }); // 20 ms -> <= 0.025 bucket (index 2)
      hist.record(4, { 'operation.outcome': 'success' }); // 4 s -> <= 5 bucket (index 11)
    }

    await telemetry.forceFlush();

    const expectedCounts = [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0];
    const sinkMetrics = telemetry.sink.query({ signal: 'metric' });
    const otlpMetrics = otlpMetric.getMetrics().flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics));

    for (const { name } of serverMeters) {
      const sinkRec = sinkMetrics.find((r) => r.signal === 'metric' && r.name === name);
      expect(sinkRec).toBeDefined();
      if (sinkRec?.signal !== 'metric') throw new Error(`expected metric ${name}`);
      expect(sinkRec.temporality).toBe('delta');
      expect(sinkRec.buckets).toEqual({
        boundaries: [...DEFAULT_HISTOGRAM_S_BOUNDARIES],
        counts: expectedCounts,
      });

      const otlpRec = otlpMetrics.find((m) => m.descriptor.name === name);
      expect(otlpRec).toBeDefined();
      const dp = otlpRec?.dataPoints[0];
      expect((dp?.value as { buckets?: { boundaries: number[]; counts: number[] } })?.buckets).toEqual({
        boundaries: [...DEFAULT_HISTOGRAM_S_BOUNDARIES],
        counts: expectedCounts,
      });
    }
  } finally {
    await telemetry.shutdown();
  }
});

it('sanitizes token-shaped OTEL_SERVICE_NAME and deployment.environment before resource creation so neither leaks to OTLP or NDJSON', async () => {
  const otlpSpans: ReadableSpan[] = [];
  const otlpMetric = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const otlpLogs: ReadableLogRecord[] = [];
  const tokenService = 'ghp_1234567890abcdef';
  const tokenEnv = 'github_pat_1234567890abcdef';

  const telemetry = startBackendTelemetry({
    OTEL_SERVICE_NAME: tokenService,
    OTEL_RESOURCE_ATTRIBUTES: `deployment.environment=${tokenEnv}`,
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.invalid:4318',
    OTEL_METRIC_EXPORT_INTERVAL: '60000',
  }, {
    instrumentations: [],
    otlpTraceExporter: {
      export: (spans, cb) => { otlpSpans.push(...spans); cb({ code: 0 }); },
      forceFlush: async () => undefined,
      shutdown: async () => undefined,
    },
    otlpMetricExporter: otlpMetric,
    otlpLogExporter: {
      export: (records, cb) => { otlpLogs.push(...records); cb({ code: 0 }); },
      forceFlush: async () => undefined,
      shutdown: async () => undefined,
    },
  });

  try {
    expect(telemetry.config.serviceName).toBe('software-factory');
    expect(telemetry.config.deploymentEnvironment).toBe('development');

    trace.getTracer('software-factory').startSpan('server.startup').end();
    metrics.getMeter('software-factory').createCounter('factory.resource.test').add(1);
    logEvent('info', 'RESOURCE_SANITIZED_EVENT');
    telemetry.forwardBrowserRecords([{
      signal: 'log',
      ts: '2026-12-13T12:00:00.000Z',
      level: 'info',
      event: 'UI_RESOURCE_TEST',
      attrs: {},
    }]);

    await telemetry.shutdown();

    expect(otlpSpans.length).toBeGreaterThan(0);
    expect(otlpMetric.getMetrics().length).toBeGreaterThan(0);
    expect(otlpLogs.length).toBeGreaterThan(0);
    expect(telemetry.sink.query().length).toBeGreaterThan(0);

    expect(otlpSpans[0]!.resource.attributes['service.name']).toBe('software-factory');
    expect(otlpSpans[0]!.resource.attributes['deployment.environment.name']).toBe('development');
    expect(otlpMetric.getMetrics()[0]!.resource.attributes['service.name']).toBe('software-factory');
    expect(otlpMetric.getMetrics()[0]!.resource.attributes['deployment.environment.name']).toBe('development');
    const serverLog = otlpLogs.find((l) => l.body === 'RESOURCE_SANITIZED_EVENT');
    const browserLog = otlpLogs.find((l) => l.body === 'UI_RESOURCE_TEST');
    expect(serverLog?.resource.attributes['service.name']).toBe('software-factory');
    expect(serverLog?.resource.attributes['deployment.environment.name']).toBe('development');
    expect(browserLog?.resource.attributes['service.name']).toBe('software-factory-web');
    expect(browserLog?.resource.attributes['deployment.environment.name']).toBe('development');

    const serialized = JSON.stringify({
      config: telemetry.config,
      sink: telemetry.sink.query(),
      otlpSpans,
      otlpMetrics: otlpMetric.getMetrics(),
      otlpLogs,
    });
    expect(serialized).not.toContain(tokenService);
    expect(serialized).not.toContain(tokenEnv);
  } finally {
    await telemetry.shutdown();
  }

  // Also verify token-shaped NODE_ENV fallback is sanitized
  const nodeEnvToken = 'Bearer secret-node-env-token';
  const envTelemetry = startBackendTelemetry({
    OTEL_SDK_DISABLED: 'true',
    NODE_ENV: nodeEnvToken,
  }, { instrumentations: [] });
  expect(envTelemetry.config.deploymentEnvironment).toBe('development');
  expect(JSON.stringify(envTelemetry.config)).not.toContain('secret-node-env-token');
});

it('merges sanitized OTEL_RESOURCE_ATTRIBUTES and emits deployment.environment.name across server and browser OTLP', async () => {
  const otlpSpans: ReadableSpan[] = [];
  const otlpLogs: ReadableLogRecord[] = [];
  const otlpTrace: SpanExporter = {
    export: (spans, done) => { otlpSpans.push(...spans); done({ code: 0 }); },
    shutdown: async () => undefined,
  };
  const otlpLog: LogRecordExporter = {
    export: (records, done) => { otlpLogs.push(...records); done({ code: 0 }); },
    forceFlush: async () => undefined,
    shutdown: async () => undefined,
  };

  const telemetry = startBackendTelemetry({
    OTEL_SERVICE_NAME: 'factory-prod',
    OTEL_RESOURCE_ATTRIBUTES:
      'service.namespace=control-plane,service.instance.id=inst-7,deployment.environment.name=production,secret.key=ghp_1234567890abcdef',
    OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_LOGS_EXPORTER: 'otlp',
  }, {
    otlpTraceExporter: otlpTrace,
    otlpLogExporter: otlpLog,
    metricReaders: [],
    instrumentations: [],
  });
  try {
    trace.getTracer('software-factory').startSpan('server.startup').end();
    telemetry.forwardBrowserRecords([{
      signal: 'log',
      ts: '2026-12-14T12:00:00.000Z',
      level: 'info',
      event: 'UI_RESOURCE_MERGE',
      attrs: {},
    }]);
    await telemetry.shutdown();

    expect(otlpSpans[0]!.resource.attributes).toMatchObject({
      'service.name': 'factory-prod',
      'service.namespace': 'control-plane',
      'service.instance.id': 'inst-7',
      'deployment.environment.name': 'production',
    });
    expect(otlpSpans[0]!.resource.attributes['secret.key']).toBeUndefined();
    expect(otlpSpans[0]!.resource.attributes['deployment.environment']).toBeUndefined();

    const browserLog = otlpLogs.find((l) => l.body === 'UI_RESOURCE_MERGE');
    expect(browserLog?.resource.attributes).toMatchObject({
      'service.name': 'factory-prod-web',
      'service.namespace': 'control-plane',
      'service.instance.id': 'inst-7',
      'deployment.environment.name': 'production',
    });
  } finally {
    await telemetry.shutdown();
  }
});

it('samples incoming requests with unsampled traceparent (00) under default parentbased_always_on while keeping parent correlation, and never injects traceparent on outbound HTTP/fetch', async () => {
  let receivedHeaders: Record<string, string | string[] | undefined> = {};
  const upstream = createServer((req, res) => {
    receivedHeaders = { ...req.headers };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const telemetry = startBackendTelemetry({
    OTEL_TRACES_SAMPLER: 'parentbased_always_on',
  });
  const { default: Fastify } = await import('fastify');
  const app = Fastify({ logger: false });
  app.get('/api/probe-outbound', async () => {
    await fetch(`http://127.0.0.1:${upstreamPort}/provider`);
    return { ok: true };
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const appPort = (app.server.address() as { port: number }).port;

  try {
    const incomingTraceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const incomingParentSpanId = 'bbbbbbbbbbbbbbbb';
    const res = await fetch(`http://127.0.0.1:${appPort}/api/probe-outbound`, {
      headers: { traceparent: `00-${incomingTraceId}-${incomingParentSpanId}-00` },
    });
    expect(res.status).toBe(200);
    await telemetry.forceFlush();

    // 1. Outbound provider call MUST NOT receive factory traceparent/tracestate (ADR 0023).
    expect(receivedHeaders['traceparent']).toBeUndefined();
    expect(receivedHeaders['tracestate']).toBeUndefined();

    // 2. Incoming request with unsampled parent (00) MUST still be sampled & correlated under default 100% sampler.
    const serverSpan = telemetry.sink.query({ signal: 'trace' }).find(
      (r) => r.signal === 'trace' && r.name === 'GET /api/probe-outbound',
    );
    expect(serverSpan).toBeDefined();
    if (serverSpan?.signal === 'trace') {
      expect(serverSpan.traceId).toBe(incomingTraceId);
      expect(serverSpan.parentSpanId).toBe(incomingParentSpanId);
    }
  } finally {
    await app.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await telemetry.shutdown();
  }
});

it('does not load the Node SDK, OTLP exporters or instrumentations when telemetry is disabled', async () => {
  const { execFileSync } = await import('node:child_process');
  const { resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const loaderUrl = pathToFileURL(resolve('scripts/ts-loader.mjs')).href;
  const probeScript = `
    import { registerHooks } from 'node:module';
    const loaded = new Set();
    registerHooks({
      resolve(specifier, context, next) {
        const result = next(specifier, context);
        const name = result.url.split('/node_modules/').at(-1);
        if (name.startsWith('@opentelemetry/sdk-node/') || name.startsWith('@grpc/grpc-js/') ||
            name.startsWith('@opentelemetry/exporter-') || name.startsWith('@opentelemetry/instrumentation-') ||
            name.startsWith('@fastify/otel/') || name.startsWith('protobufjs/')) loaded.add(name);
        return result;
      },
    });
    const { startBackendTelemetry } = await import('./src/server/core/telemetry/sdk.js');
    await startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' }).shutdown();
    process.stdout.write(JSON.stringify([...loaded]));
  `;
  const out = execFileSync(process.execPath, ['--import', loaderUrl, '--input-type=module', '-e', probeScript], {
    encoding: 'utf8',
  });
  expect(JSON.parse(out)).toEqual([]);
});
