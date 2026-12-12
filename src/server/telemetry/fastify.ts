import { metrics, type Attributes } from '@opentelemetry/api';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const requestStarted = Symbol('telemetry.request.started');
type TimedRequest = FastifyRequest & { [requestStarted]?: number };

function routeTemplate(request: FastifyRequest): string {
  const route = request.routeOptions.url;
  return typeof route === 'string' && route.length <= 160 ? route : 'unmatched';
}

function statusClass(status: number): string {
  if (status >= 500) return '5xx';
  if (status >= 400) return '4xx';
  if (status >= 300) return '3xx';
  if (status >= 200) return '2xx';
  return 'other';
}

function method(value: string): string {
  const upper = value.toUpperCase();
  return ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT'].includes(upper) ? upper : 'OTHER';
}

export function registerFastifyTelemetry(app: FastifyInstance): void {
  const meter = metrics.getMeter('software-factory', '1');
  const requests = meter.createCounter('http.server.request.count', {
    description: 'Completed Fastify HTTP requests.',
  });
  const errors = meter.createCounter('http.server.request.error.count', {
    description: 'Completed Fastify HTTP requests with a 4xx or 5xx response.',
  });
  const duration = meter.createHistogram('http.server.request.duration', {
    description: 'Fastify HTTP request duration.',
    unit: 's',
  });

  app.addHook('onRequest', async (request) => {
    (request as TimedRequest)[requestStarted] = performance.now();
  });
  app.addHook('onResponse', async (request, reply) => {
    const started = (request as TimedRequest)[requestStarted];
    if (started === undefined) return;
    const attributes: Attributes = {
      'http.request.method': method(request.method),
      'http.route': routeTemplate(request),
      'http.response.status_class': statusClass(reply.statusCode),
    };
    requests.add(1, attributes);
    duration.record(Math.max(0, (performance.now() - started) / 1_000), attributes);
    if (reply.statusCode >= 400) errors.add(1, attributes);
  });
}
