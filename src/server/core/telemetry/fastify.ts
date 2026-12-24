import { context, createContextKey, metrics, type Attributes } from '@opentelemetry/api';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ALLOWED_HTTP_METHODS,
  DEFAULT_TELEMETRY_SERVICE_NAME,
  MAX_FASTIFY_ROUTE_TEMPLATE_LENGTH,
  TELEMETRY_SUPPRESSED_CONTEXT_KEY_NAME,
} from './constants.js';

const telemetrySuppressedKey = createContextKey(TELEMETRY_SUPPRESSED_CONTEXT_KEY_NAME);

/** Returns `true` when executing inside a {@link runWithTelemetrySuppressed} context. */
export function isTelemetrySuppressed(): boolean {
  return context.active().getValue(telemetrySuppressedKey) === true;
}

/** Runs `fn` with OpenTelemetry SQLite/internal feedback instrumentation suppressed in AsyncLocalStorage. */
export function runWithTelemetrySuppressed<T>(fn: () => T): T {
  return context.with(context.active().setValue(telemetrySuppressedKey, true), fn);
}

const requestState = Symbol('telemetry.request.state');
interface RequestTelemetryState {
  started: number;
  activeAttrs: Attributes;
  active: boolean;
  rawReply: FastifyReply['raw'];
  onClose: () => void;
}
type TimedRequest = FastifyRequest & { [requestState]?: RequestTelemetryState };

/** Returns `true` when `rawUrl` targets `/healthz` or `/api/telemetry/*` self-excluded paths. */
export function isTelemetryExcludedPath(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  let pathname = rawUrl;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rawUrl)) {
    try {
      pathname = new URL(rawUrl).pathname;
    } catch {
      return false;
    }
  } else {
    const cut = rawUrl.search(/[?#]/);
    pathname = cut >= 0 ? rawUrl.slice(0, cut) : rawUrl;
  }
  return (
    pathname === '/healthz' ||
    pathname === '/api/telemetry' ||
    pathname.startsWith('/api/telemetry/')
  );
}

function routeTemplate(request: FastifyRequest): string {
  const route = request.routeOptions.url;
  return typeof route === 'string' && route.length <= MAX_FASTIFY_ROUTE_TEMPLATE_LENGTH
    ? route
    : 'unmatched';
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
  return ALLOWED_HTTP_METHODS.has(upper) ? upper : 'OTHER';
}

/** Registers Fastify request metrics (`count`, `error.count`, `duration`, `active`) and self-exclusion hooks. */
export function registerFastifyTelemetry(app: FastifyInstance): void {
  const meter = metrics.getMeter(DEFAULT_TELEMETRY_SERVICE_NAME, '1');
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
  const active = meter.createUpDownCounter('http.server.request.active', {
    description: 'In-flight Fastify HTTP requests.',
  });

  function decrementActive(request: FastifyRequest): void {
    const state = (request as TimedRequest)[requestState];
    if (!state || !state.active) return;
    state.active = false;
    state.rawReply.off('close', state.onClose);
    active.add(-1, state.activeAttrs);
  }

  app.addHook('onRequest', (request, _reply, done) => {
    if (isTelemetryExcludedPath(request.url)) {
      runWithTelemetrySuppressed(() => done());
      return;
    }
    done();
  });

  app.addHook('onRequest', async (request, reply) => {
    if (isTelemetryExcludedPath(request.url)) return;
    const activeAttrs: Attributes = {
      'http.request.method': method(request.method),
      'http.route': routeTemplate(request),
    };
    const onClose = (): void => {
      decrementActive(request);
    };
    (request as TimedRequest)[requestState] = {
      started: performance.now(),
      activeAttrs,
      active: true,
      rawReply: reply.raw,
      onClose,
    };
    reply.raw.once('close', onClose);
    active.add(1, activeAttrs);
  });

  app.addHook('onError', async (request) => {
    decrementActive(request);
  });

  app.addHook('onRequestAbort', async (request) => {
    decrementActive(request);
  });

  app.addHook('onResponse', async (request, reply) => {
    const state = (request as TimedRequest)[requestState];
    if (!state) return;
    decrementActive(request);
    const attributes: Attributes = {
      'http.request.method': method(request.method),
      'http.route': routeTemplate(request),
      'http.response.status_class': statusClass(reply.statusCode),
    };
    requests.add(1, attributes);
    duration.record(Math.max(0, (performance.now() - state.started) / 1_000), attributes);
    if (reply.statusCode >= 400) errors.add(1, attributes);
  });
}
