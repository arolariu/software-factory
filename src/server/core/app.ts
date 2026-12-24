import { readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import fastifyStatic from '@fastify/static';
import type SQLite from 'better-sqlite3';
import Fastify, { LogController, type FastifyInstance, type onRequestAsyncHookHandler } from 'fastify';
import { BuildSchema, HealthSchema, type BuildDto } from '../../shared/core/schemas.js';
import { registerManagementRoutes } from './composition/management-routes.js';
import { createPortalGuards, registerPortalRoutes } from './composition/portal-routes.js';
import type { ManagementRoutes, PortalOptions } from './composition/types.js';
import { requireRouteAccess, routeAccess } from './http/access.js';
import { REQUEST_ARRIVAL_LIMIT_MS, STRANGER_BODY_LIMIT } from './http/constants.js';
import { isApiPath, isPageNavigation } from './http/navigation.js';
import { ApiFailure, sendProblem } from './http/problems.js';
import { contentSecurityPolicy, setSecurityHeaders } from './http/security-headers.js';
import { createSseSessionRegistry, type SseSessionRegistry } from './http/sse-registry.js';
import { limitUnreadBody } from './http/unread-body.js';
import { hasCurrentSchema } from './persistence/migrations.js';
import { recordSafeFailure } from './telemetry/errors.js';
import { isTelemetryExcludedPath, registerFastifyTelemetry } from './telemetry/fastify.js';
import { logEvent } from './telemetry/logger.js';
import { registerTelemetryRoutes } from './telemetry/routes.js';
import { startBackendTelemetry, type BackendTelemetry } from './telemetry/sdk.js';

/** Options passed to {@link buildApp} when constructing the Fastify HTTP server instance. */
interface BuildAppOptions {
  db: SQLite.Database;
  staticRoot: string;
  build: BuildDto;
  isDraining?: (() => boolean) | undefined;
  logger?: boolean | undefined;
  portal?: PortalOptions | undefined;
  management?: ManagementRoutes | undefined;
  /** Runs before every route and can refuse a request that isn't meant for this server. */
  gate?: onRequestAsyncHookHandler | undefined;
  telemetry?: BackendTelemetry | undefined;
  sseRegistry?: SseSessionRegistry | undefined;
}

/**
 * Constructs and readies the Fastify portal application with static assets, `/healthz`, `/api/build`,
 * route error handling, telemetry instrumentation, and `preClose` SSE stream draining.
 */
export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const telemetry = options.telemetry ?? startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' });
  const sseRegistry = options.sseRegistry ?? createSseSessionRegistry();
  const staticRoot = resolve(options.staticRoot);
  const assetsRoot = join(staticRoot, 'assets');
  const page = join(staticRoot, 'index.html');
  if (!statSync(page).isFile() || !statSync(assetsRoot).isDirectory()) {
    throw new Error('The compiled portal assets are missing.');
  }
  const app = Fastify({
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    bodyLimit: STRANGER_BODY_LIMIT,
    requestTimeout: REQUEST_ARRIVAL_LIMIT_MS,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    // A malformed address gets here without passing the hooks.
    frameworkErrors(error, request, reply) {
      setSecurityHeaders(reply);
      limitUnreadBody(request);
      return sendProblem(error, request, reply);
    },
  });
  app.addHook('onRequest', async (_request, reply) => setSecurityHeaders(reply));
  app.addHook('onSend', async (request) => limitUnreadBody(request));
  requireRouteAccess(app);
  app.setErrorHandler((error, request, reply) => {
    const status =
      typeof error === 'object' && error !== null && 'statusCode' in error
        ? error.statusCode
        : undefined;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      if (!isTelemetryExcludedPath(request.url)) {
        logEvent('warn', 'HTTP_CLIENT_PROBLEM', {
          'http.response.status_code': status,
          'error.code': 'INVALID_REQUEST',
          'reason.code': 'INVALID_REQUEST',
        });
      }
      return reply.send(error);
    }
    if (!isTelemetryExcludedPath(request.url)) {
      recordSafeFailure(error, 'error', { 'error.code': 'UNHANDLED_HTTP_ERROR' });
    }
    return reply.send(
      Object.assign(new Error('Internal Server Error'), {
        statusCode: typeof status === 'number' && status >= 500 && status <= 599 ? status : 500,
      }),
    );
  });
  registerFastifyTelemetry(app);
  app.addHook('preClose', async () => {
    sseRegistry.closeAll();
    telemetry.sink.closeAllStreams();
  });
  app.addHook('onClose', async () => {
    sseRegistry.closeAll();
    telemetry.sink.closeAllStreams();
  });
  if (options.gate) app.addHook('onRequest', options.gate);
  app.register(fastifyStatic, {
    root: assetsRoot,
    prefix: '/assets/',
    index: false,
    cacheControl: false,
    setHeaders(response, file) {
      const fingerprinted = file.startsWith(join(assetsRoot, 'immutable') + sep);
      response.header('Cache-Control', fingerprinted ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });
  app.get(
    '/healthz',
    { ...routeAccess('public'), schema: { response: { 200: HealthSchema, 503: HealthSchema } } },
    (_request, reply) => {
      if (options.isDraining?.() || !hasCurrentSchema(options.db)) {
        return reply.code(503).send({ status: 'unavailable' });
      }
      return { status: 'ok' };
    },
  );
  app.get('/api/build', { ...routeAccess('public'), schema: { response: { 200: BuildSchema } } }, () => options.build);
  const guards = createPortalGuards(options.portal);
  registerPortalRoutes(
    app,
    options.portal,
    options.portal ? undefined : options.management?.setup.preSession,
    sseRegistry,
    guards,
  );
  if (options.management) {
    registerManagementRoutes(app, options.management, guards, options.portal?.slices.identity);
  }
  registerTelemetryRoutes(app, {
    telemetry,
    guards,
    db: options.db,
    sseRegistry,
    portal: options.portal,
    management: options.management,
  });
  app.setNotFoundHandler((request, reply) => {
    if (isPageNavigation(request)) {
      // Read once, so that the policy fits the script even if a new build replaces the file meanwhile.
      const html = readFileSync(page, 'utf8');
      return reply
        .header('Cache-Control', 'no-cache')
        .header('Content-Security-Policy', contentSecurityPolicy(html))
        .type('text/html; charset=utf-8')
        .send(html);
    }
    if (isApiPath(request.url)) return sendProblem(new ApiFailure('NOT_FOUND'), request, reply);
    return reply.code(404).send({ statusCode: 404, error: 'Not Found' });
  });
  await app.ready();
  return app;
}
