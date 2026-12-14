import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import type SQLite from 'better-sqlite3';
import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from 'fastify';
import { ApiSchemas } from '../shared/api/schemas.js';
import { isApiPath, isPageNavigation } from './http/navigation.js';
import type { PortalOptions } from './http/portal-modules.js';
import { ApiFailure, sendProblem } from './http/problems.js';
import { registerManagementRoutes, type ManagementRoutes } from './http/management-routes.js';
import { registerPortalRoutes } from './http/routes.js';
import { registerTelemetryRoutes } from './http/telemetry-routes.js';
import { hasCurrentSchema } from './persistence/migrations.js';
import { isTelemetryExcludedPath, registerFastifyTelemetry } from './telemetry/fastify.js';
import { recordSafeFailure } from './telemetry/errors.js';
import { logEvent } from './telemetry/logger.js';
import { startBackendTelemetry, type BackendTelemetry } from './telemetry/sdk.js';

export interface BuildMetadata {
  revision: string | null;
  builtAt: string | null;
  runUrl: string | null;
}

export interface BuildAppOptions {
  db: SQLite.Database;
  staticRoot: string;
  build: BuildMetadata;
  isDraining?: () => boolean;
  logger?: boolean;
  portal?: PortalOptions;
  management?: ManagementRoutes;
  allowRequest?: (request: FastifyRequest) => boolean;
  telemetry?: BackendTelemetry;
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const telemetry = options.telemetry ?? startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' });
  const staticRoot = resolve(options.staticRoot);
  const assetsRoot = join(staticRoot, 'assets');
  if (!statSync(join(staticRoot, 'index.html')).isFile() || !statSync(assetsRoot).isDirectory()) {
    throw new Error('The compiled portal assets are missing.');
  }
  const app = Fastify({
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    frameworkErrors: sendProblem,
  });
  app.setErrorHandler((error, request, reply) => {
    const status = typeof error === 'object' && error !== null && 'statusCode' in error
      ? error.statusCode : undefined;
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
    return reply.send(Object.assign(new Error('Internal Server Error'), {
      statusCode: typeof status === 'number' && status >= 500 && status <= 599 ? status : 500,
    }));
  });
  registerFastifyTelemetry(app);
  app.addHook('preClose', async () => {
    telemetry.sink.closeAllStreams();
  });
  app.addHook('onClose', async () => {
    telemetry.sink.closeAllStreams();
  });
  if (options.allowRequest) {
    const allowRequest = options.allowRequest;
    app.addHook('onRequest', async (request, reply) => {
      if (!allowRequest(request)) return sendProblem(new ApiFailure('NOT_FOUND'), request, reply);
    });
  }
  app.register(fastifyStatic, {
    root: assetsRoot,
    prefix: '/assets/',
    index: false,
    maxAge: '1y',
    immutable: true,
  });
  app.get('/healthz', { schema: { response: { 200: ApiSchemas.health, 503: ApiSchemas.health } } }, (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (options.isDraining?.() || !hasCurrentSchema(options.db)) {
      return reply.code(503).send({ status: 'unavailable' });
    }
    return { status: 'ok' };
  });
  app.get('/api/build', { schema: { response: { 200: ApiSchemas.build } } }, (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return options.build;
  });
  registerPortalRoutes(app, options.portal, options.portal ? undefined : options.management?.setup.preSession);
  if (options.management) registerManagementRoutes(app, options.management, options.portal?.modules.identity);
  registerTelemetryRoutes(app, { telemetry, db: options.db, portal: options.portal, management: options.management });
  app.setNotFoundHandler((request, reply) => {
    if (isPageNavigation(request)) {
      return reply.header('Cache-Control', 'no-cache').sendFile('index.html', staticRoot, { cacheControl: false });
    }
    if (isApiPath(request.url)) return sendProblem(new ApiFailure('NOT_FOUND'), request, reply);
    return reply.code(404).send({ statusCode: 404, error: 'Not Found' });
  });
  await app.ready();
  return app;
}
