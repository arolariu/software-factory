import type { FastifyInstance } from 'fastify';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  InsightsQuery,
  InsightsResponse,
  InsightsRunsQuery,
  InsightsRunsResponse,
  type InsightsDto,
  type InsightsQueryDto,
  type InsightsRunsDto,
  type InsightsRunsQueryDto,
} from '../../../shared/slices/insights/schemas.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import { INSIGHTS_ROUTE_PATH, INSIGHTS_RUNS_ROUTE_PATH } from './constants.js';

/** Domain port backing the `insights` vertical slice HTTP endpoints (`/api/insights`, `/api/insights/runs`). */
export interface InsightsRoutesPort {
  insights(requester: Requester, query: InsightsQueryDto): MaybePromise<InsightsDto>;
  insightsRuns(requester: Requester, query: InsightsRunsQueryDto): MaybePromise<InsightsRunsDto>;
}

/** Options configuring HTTP route registration for the `insights` vertical slice. */
export interface InsightsRoutesOptions {
  /** Insights domain port (or lazy resolver), returning `409 CAPABILITY_UNAVAILABLE` when `undefined`. */
  readonly insights?: InsightsRoutesPort | (() => InsightsRoutesPort | undefined) | undefined;
  /** Unified session read guard bound to the portal origin. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead'>;
}

/**
 * Registers `GET /api/insights` and `GET /api/insights/runs` on `app` with session authentication,
 * `Cache-Control: no-store`, and closed TypeBox query/response validation.
 */
export function registerInsightsRoutes(app: FastifyInstance, options: InsightsRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { guards } = options;

  function requireInsights(): InsightsRoutesPort {
    const port = typeof options.insights === 'function' ? options.insights() : options.insights;
    if (!port) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return port;
  }

  registrar.route('GET', INSIGHTS_ROUTE_PATH, { querystring: InsightsQuery }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(
      reply,
      200,
      InsightsResponse,
      await requireInsights().insights(requester, request.query),
    );
  });

  registrar.route(
    'GET',
    INSIGHTS_RUNS_ROUTE_PATH,
    { querystring: InsightsRunsQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      return registrar.sendJson(
        reply,
        200,
        InsightsRunsResponse,
        await requireInsights().insightsRuns(requester, request.query),
      );
    },
  );
}
