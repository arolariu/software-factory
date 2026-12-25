import type { FastifyInstance } from 'fastify';
import { ByIdParams, ByKeyParams } from '../../../shared/core/schemas.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  PullRequestsQuery,
  PullRequestsResponse,
  PullBranches, PullCommand, PullRecheck, PullReview, PullWritten, type PullRecheckDto,
  type PullBranchesDto, type PullCommandDto, type PullReviewDto,
  type PullRequestsQueryDto,
  type PullRequestsResponseDto,
} from '../../../shared/slices/pull-requests/schemas.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import { PULL_REQUESTS_ROUTE_PATH } from './constants.js';

/** Domain port backing `GET /api/connections/:id/pull-requests`. */
export interface PullRequestRoutesPort {
  manage?(requester: Requester, connectionId: string): Promise<{
    branches(): Promise<PullBranchesDto>;
    detail(key: string): Promise<PullReviewDto>;
    write(command: PullCommandDto): Promise<{ key: string }>;
    recheck?(input: PullRecheckDto): Promise<{ key: string }>;
  }>;
  /** Reads paginated pull request snapshot rows for `connectionId`. */
  pullRequests(
    requester: Requester,
    connectionId: string,
    query: PullRequestsQueryDto,
  ): MaybePromise<PullRequestsResponseDto>;
}

/** Options configuring HTTP route registration for the `pull-requests` vertical slice. */
interface PullRequestRoutesOptions {
  /** Pull request snapshot read port (`503 TEMPORARILY_UNAVAILABLE` when `undefined`). */
  readonly pullRequests?: PullRequestRoutesPort | undefined;
  /** The portal's guards. */
  readonly guards: HttpSessionGuards;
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
  const registrar = createRouteRegistrar(app, options.guards);
  const inFlight = new Set<string>();

  function requirePullRequests(): PullRequestRoutesPort {
    if (!options.pullRequests) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return options.pullRequests;
  }

  function manage(owner: Requester, id: string) {
    const resolve = requirePullRequests().manage;
    if (!resolve) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return resolve(owner, id);
  }
  registrar.route('GET', `${PULL_REQUESTS_ROUTE_PATH}/branches`, { access: 'owner', params: ByIdParams },
    async (request, reply, { requester }) => {
      const pulls = await manage(requester, request.params.id);
      return registrar.sendJson(reply, 200, PullBranches, await pulls.branches());
    });
  registrar.route('GET', `${PULL_REQUESTS_ROUTE_PATH}/:key`, { access: 'owner', params: ByKeyParams },
    async (request, reply, { requester }) => {
      const pulls = await manage(requester, request.params.id);
      return registrar.sendJson(reply, 200, PullReview, await pulls.detail(request.params.key));
    });
  registrar.route('POST', PULL_REQUESTS_ROUTE_PATH, { access: 'owner', params: ByIdParams, body: PullCommand },
    async (request, reply, { requester }) => {
      const { requestId } = request.body;
      if (inFlight.has(requestId)) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
      inFlight.add(requestId);
      try {
        const pulls = await manage(requester, request.params.id);
        return registrar.sendJson(reply, 200, PullWritten, await pulls.write(request.body));
      } finally {
        inFlight.delete(requestId);
      }
    });
  registrar.route('POST', `${PULL_REQUESTS_ROUTE_PATH}/recheck`, { access: 'owner', params: ByIdParams, body: PullRecheck },
    async (request, reply, { requester }) => {
      if (inFlight.has(request.body.requestId)) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
      const pulls = await manage(requester, request.params.id);
      if (!pulls.recheck) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(reply, 200, PullWritten, await pulls.recheck(request.body));
    });

  registrar.route(
    'GET',
    PULL_REQUESTS_ROUTE_PATH,
    { access: 'owner', params: ByIdParams, querystring: PullRequestsQuery },
    async (request, reply, { requester }) => {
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
