import type { FastifyInstance, FastifyReply } from 'fastify';
import Value from 'typebox/value';
import { ByIdParams } from '../../../shared/core/schemas.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  AccessCheckRequest,
  ConfirmedRequest,
  ConnectionsResponse,
  OperationAcceptedResponse,
  OperationResponse,
  SyncRequestSchema,
  type ConnectionsDto,
  type OperationAcceptedDto,
  type OperationDto,
} from '../../../shared/slices/repositories/schemas.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';

/** Domain port backing the `repositories` HTTP routes (`/api/connections*`, `/api/access-checks`, `/api/operations/:id`). */
export interface RepositoryRoutesPort {
  /** Lists connected repositories for `requester` with optional artifact-branch status. */
  connections(requester: Requester): MaybePromise<ConnectionsDto>;
  /** Verifies repository access for `connectionId` (or all due connections when `null`). */
  checkAccess(requester: Requester, connectionId: string | null): MaybePromise<ConnectionsDto>;
  /** Queues a repository Sync operation (`provisionArtifactBranch: false` on automatic triggers). */
  sync(
    requester: Requester,
    connectionId: string,
    options?: { provisionArtifactBranch?: boolean },
  ): MaybePromise<OperationAcceptedDto>;
  /** Reads a repository operation receipt by `operationId`. */
  read(requester: Requester, operationId: string): MaybePromise<OperationDto>;
  /** Optional gated-effect pre-authorization invoked before `remove`. */
  authorizeRemove?: ((requester: Requester, connectionId: string) => MaybePromise<void>) | undefined;
  /** Initiates connection removal after owner confirmation and gated-effect authorization. */
  remove?:
    | ((requester: Requester, connectionId: string) => MaybePromise<OperationAcceptedDto>)
    | undefined;
}

/** Options configuring HTTP route registration for the `repositories` vertical slice. */
export interface RepositoryRoutesOptions {
  /** Repository connections, access-check, and sync/operation port (`503 TEMPORARILY_UNAVAILABLE` when `undefined`). */
  readonly repositories?: RepositoryRoutesPort | undefined;
  /** Optional higher-precedence run-operation reader checked first on `GET /api/operations/:id`. */
  readonly readRunOperation?:
    | ((requester: Requester, operationId: string) => MaybePromise<OperationDto | undefined>)
    | undefined;
  /** Unified session and Origin/CSRF request guards bound to the portal origin. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
}

/**
 * Registers `GET /api/connections`, `POST /api/connections/:id/sync` (`202` + `Location`),
 * `POST /api/connections/:id/remove` (`202` + `Location`), `POST /api/access-checks`, and
 * `GET /api/operations/:id` (checking `readRunOperation` first, then `repositories.read`).
 */
export function registerRepositoryRoutes(
  app: FastifyInstance,
  options: RepositoryRoutesOptions,
): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { guards } = options;

  function requireRepositories(): RepositoryRoutesPort {
    if (!options.repositories) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return options.repositories;
  }

  function sendOperationAccepted(reply: FastifyReply, result: OperationAcceptedDto) {
    if (!Value.Check(OperationAcceptedResponse, result)) throw new ApiFailure('INTERNAL_ERROR');
    return registrar.sendAccepted(
      reply,
      `/api/operations/${encodeURIComponent(result.operationId)}`,
      OperationAcceptedResponse,
      result,
    );
  }

  registrar.route('GET', '/api/connections', {}, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    const port = requireRepositories();
    return registrar.sendJson(reply, 200, ConnectionsResponse, await port.connections(requester));
  });

  registrar.route(
    'POST',
    '/api/connections/:id/sync',
    { params: ByIdParams, body: SyncRequestSchema, optionalBody: true },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireRepositories();
      const result =
        request.body.trigger === 'automatic'
          ? await port.sync(requester, request.params.id, { provisionArtifactBranch: false })
          : await port.sync(requester, request.params.id);
      return sendOperationAccepted(reply, result);
    },
  );

  registrar.route(
    'POST',
    '/api/connections/:id/remove',
    { params: ByIdParams, body: ConfirmedRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireRepositories();
      const connectionId = request.params.id;
      if (port.authorizeRemove) {
        await port.authorizeRemove(requester, connectionId);
      }
      if (!port.remove) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return sendOperationAccepted(reply, await port.remove(requester, connectionId));
    },
  );

  registrar.route(
    'POST',
    '/api/access-checks',
    { body: AccessCheckRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireRepositories();
      return registrar.sendJson(
        reply,
        200,
        ConnectionsResponse,
        await port.checkAccess(requester, request.body.connectionId ?? null),
      );
    },
  );

  registrar.route('GET', '/api/operations/:id', { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    const port = requireRepositories();
    const fromRun = options.readRunOperation
      ? await options.readRunOperation(requester, request.params.id)
      : undefined;
    const result = fromRun ?? (await port.read(requester, request.params.id));
    return registrar.sendJson(reply, 200, OperationResponse, result);
  });
}
