import { createServer } from 'node:http';
import { connect } from 'node:net';
import { context, metrics, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { afterAll, expect, it } from 'vitest';

trace.disable();
metrics.disable();
propagation.disable();
context.disable();

const spanExporter = new InMemorySpanExporter();
const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const metricReader = new PeriodicExportingMetricReader({
  exporter: metricExporter,
  exportIntervalMillis: 60_000,
});
const { startBackendTelemetry } = await import('./sdk.js');
const telemetry = startBackendTelemetry({
  NODE_ENV: 'test',
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector.invalid/v1/traces',
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://collector.invalid/v1/metrics',
  OTEL_TRACES_SAMPLER: 'always_on',
}, {
  spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
  metricReaders: [metricReader],
});
const { default: Fastify } = await import('fastify');
const { isTelemetryExcludedPath, registerFastifyTelemetry } = await import('./fastify.js');

async function rawRequest(origin: string, path: string, traceparent: string): Promise<number> {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(url.port), url.hostname, () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: ${url.host}\r\ntraceparent: ${traceparent}\r\nUser-Agent: agent-canary\r\nX-Forwarded-For: 192.0.2.123\r\nConnection: close\r\n\r\n`,
      );
    });
    let status = '';
    socket.on('data', (chunk) => {
      if (!status) status += chunk.toString('utf8');
    });
    socket.on('end', () => {
      const match = /^HTTP\/1\.1 ([0-9]{3})/.exec(status);
      if (!match) return reject(new Error('Missing HTTP status.'));
      resolve(Number(match[1]));
    });
    socket.on('error', reject);
  });
}

afterAll(async () => {
  await telemetry.shutdown();
  trace.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
});

it('propagates a W3C trace through a Fastify request and outbound fetch', async () => {
  const upstream = createServer((_request, response) => response.end('ok'));
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;
  const app = Fastify();
  registerFastifyTelemetry(app);
  app.get('/probe/:id', async () => {
    await fetch(`http://127.0.0.1:${upstreamPort}/private?token=hidden`);
    return { ok: true };
  });
  app.get('/unavailable', async (_request, reply) => reply.code(503).send({ ok: false }));
  app.get('/bad-request', async (_request, reply) => reply.code(400).send({ ok: false }));
  app.get('/informational', async (_request, reply) => {
    reply.code(199).send();
  });
  app.get('/redirect', async (_request, reply) => reply.code(302).header('location', '/probe/1').send());
  app.get('/slow-abort', (request, reply) => new Promise((resolve) => {
    const done = () => resolve({ aborted: true });
    request.raw.once('close', done);
    reply.raw.once('close', done);
  }));
  app.get('/failure', async () => { throw new Error('exception-canary'); });
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/api/telemetry/config', async () => ({ enabled: true }));
  const traceId = '0123456789abcdef0123456789abcdef';
  const parentId = '0123456789abcdef';

  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    expect((await fetch(`${app.listeningOrigin}/healthz`)).status).toBe(200);
    expect((await fetch(`${app.listeningOrigin}/api/telemetry/config`)).status).toBe(200);
    expect((await fetch(`${app.listeningOrigin}/redirect`, { redirect: 'manual' })).status).toBe(302);
    // Destroy a raw socket mid-request to verify onRequestAbort decrements http.server.request.active cleanly
    await new Promise<void>((resolve) => {
      const url = new URL(app.listeningOrigin);
      const socket = connect(Number(url.port), url.hostname, () => {
        socket.write(`GET /slow-abort HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`);
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 20);
      });
    });
    expect(await rawRequest(
      app.listeningOrigin,
      '/probe/secret?token=hidden',
      `00-${traceId}-${parentId}-01`,
    )).toBe(200);
    expect((await fetch(`${app.listeningOrigin}/unavailable`)).status).toBe(503);
    expect((await fetch(`${app.listeningOrigin}/bad-request`)).status).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/informational' })).statusCode).toBe(199);
    expect((await app.inject({ method: 'TRACE' as never, url: '/bad-request' })).statusCode).toBe(404);
    expect((await fetch(`${app.listeningOrigin}/does-not-exist`)).status).toBe(404);
    expect(await rawRequest(app.listeningOrigin, '/failure?secret=query-canary', `00-${traceId}-${parentId}-01`)).toBe(500);
    const unsafe = trace.getTracer('test').startSpan('name-canary');
    unsafe.setAttribute('private', 'attribute-canary');
    unsafe.addEvent('event-canary', { private: 'event-attribute-canary' });
    unsafe.recordException(new Error('manual-exception-canary'));
    unsafe.setStatus({ code: SpanStatusCode.ERROR, message: 'status-canary' });
    unsafe.end();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const spans = spanExporter.getFinishedSpans();
    const serverSpans = spans.filter((span) =>
      span.kind === SpanKind.SERVER && span.spanContext().traceId === traceId);
    const clientSpans = spans.filter((span) =>
      span.kind === SpanKind.CLIENT && span.spanContext().traceId === traceId);
    expect(serverSpans.length).toBeGreaterThan(0);
    expect(clientSpans.length).toBeGreaterThan(0);
    const bySpanId = new Map(spans.map((span) => [span.spanContext().spanId, span]));
    const descendantsOfServer = clientSpans.some((client) => {
      let parent = client.parentSpanContext?.spanId;
      while (parent) {
        if (serverSpans.some((server) => server.spanContext().spanId === parent)) return true;
        parent = bySpanId.get(parent)?.parentSpanContext?.spanId;
      }
      return false;
    });
    expect(descendantsOfServer).toBe(true);

    await metricReader.forceFlush();
    const metrics = metricExporter.getMetrics().flatMap((resource) =>
      resource.scopeMetrics.flatMap((scope) => scope.metrics));
    const requestMetric = metrics.find(({ descriptor }) =>
      descriptor.name === 'http.server.request.count');
    const durationMetric = metrics.find(({ descriptor }) =>
      descriptor.name === 'http.server.request.duration');
    const errorMetric = metrics.find(({ descriptor }) =>
      descriptor.name === 'http.server.request.error.count');
    const activeMetric = metrics.find(({ descriptor }) =>
      descriptor.name === 'http.server.request.active');
    expect(requestMetric).toBeDefined();
    expect(durationMetric).toBeDefined();
    expect(errorMetric).toBeDefined();
    expect(activeMetric).toBeDefined();
    expect(activeMetric?.dataPoints.every((dp) => dp.value === 0)).toBe(true);
    const serialized = JSON.stringify([requestMetric, durationMetric, errorMetric, activeMetric]);
    expect(serialized).toContain('/probe/:id');
    expect(serialized).toContain('/unavailable');
    expect(serialized).toContain('5xx');
    expect(serialized).not.toContain('/healthz');
    expect(serialized).not.toContain('/api/telemetry');
    expect(serialized).not.toContain('/probe/secret');
    expect(serialized).not.toContain('token');
    expect(JSON.stringify(metrics)).not.toContain('127.0.0.1');
    expect(JSON.stringify(metrics)).not.toContain('192.0.2.123');
    const exportedSpans = JSON.stringify(spans);
    expect(exportedSpans).not.toContain('/healthz');
    expect(exportedSpans).not.toContain('/api/telemetry');
    for (const canary of ['hidden', '/probe/secret', '/private', 'agent-canary', '192.0.2.123',
      'query-canary', 'exception-canary', 'name-canary', 'attribute-canary', 'event-canary',
      'event-attribute-canary', 'manual-exception-canary', 'status-canary']) {
      expect(exportedSpans).not.toContain(canary);
    }
    expect(exportedSpans).toContain('INTERNAL_ERROR');
  } finally {
    await app.close();
    await new Promise<void>((resolve, reject) =>
      upstream.close((error) => error ? reject(error) : resolve()));
  }
});

it('decrements http.server.request.active back to 0 after a hijacked route completes', async () => {
  const app = Fastify();
  registerFastifyTelemetry(app);

  let releaseStream!: () => void;
  const streamReady = new Promise<void>((resolve) => {
    app.get('/hijacked-stream', (_request, reply) => {
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      reply.raw.write('data: hello\n\n');
      resolve();
      releaseStream = () => {
        reply.raw.end();
      };
    });
  });

  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const responsePromise = fetch(`${app.listeningOrigin}/hijacked-stream`);
    await streamReady;

    await metricReader.forceFlush();
    const inFlightBatch = metricExporter.getMetrics().at(-1)?.scopeMetrics.flatMap((scope) => scope.metrics) ?? [];
    const inFlightActive = inFlightBatch.find(({ descriptor }) => descriptor.name === 'http.server.request.active');
    const inFlightPoint = inFlightActive?.dataPoints.find((dp) => dp.attributes['http.route'] === '/hijacked-stream');
    expect(inFlightPoint?.value).toBe(1);

    releaseStream();
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('data: hello\n\n');

    await new Promise((resolve) => setTimeout(resolve, 25));
    await metricReader.forceFlush();

    const finalBatch = metricExporter.getMetrics().at(-1)?.scopeMetrics.flatMap((scope) => scope.metrics) ?? [];
    const finalActive = finalBatch.find(({ descriptor }) => descriptor.name === 'http.server.request.active');
    const finalPoint = finalActive?.dataPoints.find((dp) => dp.attributes['http.route'] === '/hijacked-stream');
    expect(finalPoint?.value).toBe(0);
    expect(finalActive?.dataPoints.every((dp) => dp.value === 0)).toBe(true);
  } finally {
    await app.close();
  }
});

it('excludes /healthz and /api/telemetry/* paths from telemetry instrumentation', () => {
  expect(isTelemetryExcludedPath('/healthz')).toBe(true);
  expect(isTelemetryExcludedPath('/healthz?probe=1')).toBe(true);
  expect(isTelemetryExcludedPath('/api/telemetry')).toBe(true);
  expect(isTelemetryExcludedPath('/api/telemetry/config')).toBe(true);
  expect(isTelemetryExcludedPath('/api/telemetry/ingest')).toBe(true);
  expect(isTelemetryExcludedPath('/api/telemetry/recent?limit=25')).toBe(true);
  expect(isTelemetryExcludedPath('/api/telemetry/stream')).toBe(true);
  expect(isTelemetryExcludedPath('http://127.0.0.1:3000/api/telemetry/ingest?x=1')).toBe(true);
  expect(isTelemetryExcludedPath('/api/telemetry-other')).toBe(false);
  expect(isTelemetryExcludedPath('/api/runs')).toBe(false);
  expect(isTelemetryExcludedPath('http://[invalid')).toBe(false);
  expect(isTelemetryExcludedPath(undefined)).toBe(false);
});
