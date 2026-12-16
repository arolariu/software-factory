import type { FastifyInstance } from 'fastify';
import { ByIdParams, EmptySchema } from '../../../shared/core/schemas.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  ArtifactBranchDriftQuery,
  ArtifactBranchDriftResponse,
  ArtifactBranchStatus,
  NullableArtifactBranchStatus,
} from '../../../shared/slices/artifacts/schemas.js';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';

/** Port handlers backing the `/api/connections/:id/artifacts/branch*` HTTP endpoints. */
export interface ArtifactRoutesPort {
  /** Reads the connection's `ArtifactBranchStatus` (or `null` before provisioning). */
  readonly getBranch?:
    | ((requester: Requester, connectionId: string) => MaybePromise<ArtifactBranchStatus | null>)
    | undefined;
  /** Reads paginated `jobs/` drift diffs and schema validation diagnostics. */
  readonly getDrift?:
    | ((
        requester: Requester,
        connectionId: string,
        query?: { offset?: number; limit?: number },
      ) => MaybePromise<ArtifactBranchDriftResponse>)
    | undefined;
  /** Ensures or re-initializes the connection's orphan artifact branch. */
  readonly initialize?:
    | ((requester: Requester, connectionId: string) => MaybePromise<ArtifactBranchStatus>)
    | undefined;
  /** Re-inspects the remote artifact branch ref and reconciles unsettled effects. */
  readonly recheck?:
    | ((requester: Requester, connectionId: string) => MaybePromise<ArtifactBranchStatus>)
    | undefined;
  /** Acknowledges external commits on the artifact branch after validating manifest, tree, and `jobs/` YAML. */
  readonly acknowledgeDrift?:
    | ((requester: Requester, connectionId: string) => MaybePromise<ArtifactBranchStatus>)
    | undefined;
}

/** Options configuring HTTP route registration for the `artifacts` vertical slice. */
export interface ArtifactRoutesOptions {
  /** Artifact-branch lifecycle port, or `undefined` when the portal is unconfigured (`503 TEMPORARILY_UNAVAILABLE`). */
  readonly artifacts?: ArtifactRoutesPort | undefined;
  /** Unified session and Origin/CSRF request guards bound to the portal origin. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
}

/**
 * Registers the 5 `/api/connections/:id/artifacts/branch*` routes (`GET /branch`, `GET /drift`,
 * `POST /initialize`, `POST /recheck`, `POST /acknowledge-drift`) on `app` with `Cache-Control: no-store`,
 * strict TypeBox validation, Origin/CSRF guards, and explicit `'null'` UTF-8 JSON bodies when unprovisioned.
 */
export function registerArtifactRoutes(app: FastifyInstance, options: ArtifactRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { guards } = options;

  function requireArtifacts(): ArtifactRoutesPort {
    if (!options.artifacts) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return options.artifacts;
  }

  registrar.route(
    'GET',
    '/api/connections/:id/artifacts/branch',
    { params: ByIdParams },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const port = requireArtifacts();
      if (!port.getBranch) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        NullableArtifactBranchStatus,
        await port.getBranch(requester, request.params.id),
      );
    },
  );

  registrar.route(
    'GET',
    '/api/connections/:id/artifacts/branch/drift',
    { params: ByIdParams, querystring: ArtifactBranchDriftQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const port = requireArtifacts();
      if (!port.getDrift) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const query: { offset?: number; limit?: number } = {};
      if (request.query.offset !== undefined) query.offset = Number(request.query.offset);
      if (request.query.limit !== undefined) query.limit = Number(request.query.limit);
      const result = Object.keys(query).length > 0
        ? await port.getDrift(requester, request.params.id, query)
        : await port.getDrift(requester, request.params.id);
      return registrar.sendJson(reply, 200, ArtifactBranchDriftResponse, result);
    },
  );

  registrar.route(
    'POST',
    '/api/connections/:id/artifacts/branch/initialize',
    { params: ByIdParams, body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireArtifacts();
      if (!port.initialize) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        ArtifactBranchStatus,
        await port.initialize(requester, request.params.id),
      );
    },
  );

  registrar.route(
    'POST',
    '/api/connections/:id/artifacts/branch/recheck',
    { params: ByIdParams, body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireArtifacts();
      if (!port.recheck) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        ArtifactBranchStatus,
        await port.recheck(requester, request.params.id),
      );
    },
  );

  registrar.route(
    'POST',
    '/api/connections/:id/artifacts/branch/acknowledge-drift',
    { params: ByIdParams, body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireArtifacts();
      if (!port.acknowledgeDrift) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        ArtifactBranchStatus,
        await port.acknowledgeDrift(requester, request.params.id),
      );
    },
  );
}
