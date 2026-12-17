import type { FastifyInstance } from 'fastify';
import { ByIdParams } from '../../../shared/core/schemas.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  PullRequestsQuery,
  PullRequestsResponse,
  type PullRequestsQueryDto,
  type PullRequestsResponseDto,
} from '../../../shared/slices/pull-requests/schemas.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import { PULL_REQUESTS_ROUTE_PATH } from './constants.js';

/** Domain port backing `GET /api/connections/:id/pull-requests`. */
export interface PullRequestRoutesPort {
  /** Reads paginated pull request snapshot rows for `connectionId`. */
  pullRequests(
    requester: Requester,
    connectionId: string,
    query: PullRequestsQueryDto,
  ): MaybePromise<PullRequestsResponseDto>;
}

/** Options configuring HTTP route registration for the `pull-requests` vertical slice. */
export interface PullRequestRoutesOptions {
  /** Pull request snapshot read port (`503 TEMPORARILY_UNAVAILABLE` when `undefined`). */
  readonly pullRequests?: PullRequestRoutesPort | undefined;
  /** Session read guard bound to the portal origin. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead'>;
}

/**
 * Registers `GET /api/connections/:id/pull-requests` on `app` with strict TypeBox query/response
 * validation, `exposeHeadRoute: false`, and `Cache-Control: no-store`.
 */
export function registerPullRequestRoutes(
  app: FastifyInstance,
  options: PullRequestRoutesOptions,
): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { guards } = options;

  function requirePullRequests(): PullRequestRoutesPort {
    if (!options.pullRequests) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return options.pullRequests;
  }

  registrar.route(
    'GET',
    PULL_REQUESTS_ROUTE_PATH,
    { params: ByIdParams, querystring: PullRequestsQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const port = requirePullRequests();
      return registrar.sendJson(
        reply,
        200,
        PullRequestsResponse,
        await port.pullRequests(requester, request.params.id, request.query),
      );
    },
  );
}
