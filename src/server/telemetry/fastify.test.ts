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
const { startBackendTelemetry } = await import('./sdk.js');
const telemetry = startBackendTelemetry({
  NODE_ENV: 'test',
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector.invalid/v1/traces',
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://collector.invalid/v1/metrics',
  OTEL_TRACES_SAMPLER: 'always_on',
}, {
  spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
  metricReaders: [new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: 60_000,
  })],
});
const { default: Fastify } = await import('fastify');
const { registerFastifyTelemetry } = await import('./fastify.js');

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
  app.get('/failure', async () => { throw new Error('exception-canary'); });
  const traceId = '0123456789abcdef0123456789abcdef';
  const parentId = '0123456789abcdef';

  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    expect(await rawRequest(
      app.listeningOrigin,
      '/probe/secret?token=hidden',
      `00-${traceId}-${parentId}-01`,
    )).toBe(200);
    expect((await fetch(`${app.listeningOrigin}/unavailable`)).status).toBe(503);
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

    await telemetry.shutdown();
    const metrics = metricExporter.getMetrics().flatMap((resource) =>
      resource.scopeMetrics.flatMap((scope) => scope.metrics));
    const requestMetric = metrics.find(({ descriptor }) =>
      descriptor.name === 'http.server.request.count');
    const durationMetric = metrics.find(({ descriptor }) =>
      descriptor.name === 'http.server.request.duration');
    const errorMetric = metrics.find(({ descriptor }) =>
      descriptor.name === 'http.server.request.error.count');
    expect(requestMetric).toBeDefined();
    expect(durationMetric).toBeDefined();
    expect(errorMetric).toBeDefined();
    const serialized = JSON.stringify([requestMetric, durationMetric, errorMetric]);
    expect(serialized).toContain('/probe/:id');
    expect(serialized).toContain('/unavailable');
    expect(serialized).toContain('5xx');
    expect(serialized).not.toContain('/probe/secret');
    expect(serialized).not.toContain('token');
    expect(JSON.stringify(metrics)).not.toContain('127.0.0.1');
    expect(JSON.stringify(metrics)).not.toContain('192.0.2.123');
    const exportedSpans = JSON.stringify(spans);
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
