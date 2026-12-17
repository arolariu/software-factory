import type { FastifyInstance } from 'fastify';
import { EmptySchema } from '../../../shared/core/schemas.js';
import {
  ByocSettingsDto,
  FlowStart,
  FlowStatus,
  PairingCreatedDto,
  PairingIdParam,
  PairingStatusDto,
  RunnerFlowParam,
  RunnerIdParam,
  RunnersResponseDto,
  RunnerSummaryDto,
  RunnerUnpairedDto,
  UpdateByocSettingsBody,
  UpdateRunnerBody,
} from '../../../shared/slices/runners/schemas.js';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import type { RunnersModule } from './module.js';

/** Route registration options for {@link registerRunnersRoutes}. */
export interface RunnersRoutesOptions {
  /** Runners domain module backing `/api/runners*` and `/api/settings/byoc`. */
  readonly runners: RunnersModule;
  /** Unified session and Origin/CSRF request guards. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
}

/**
 * Registers all 11 BYOC runner, pairing, runner Copilot grant, and `/api/settings/byoc`
 * endpoints on `app` with `Cache-Control: no-store`, strict TypeBox validation, and Origin/CSRF guards.
 */
export function registerRunnersRoutes(app: FastifyInstance, options: RunnersRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { runners, guards } = options;

  registrar.route('GET', '/api/runners', {}, async (request, reply) => {
    const { requester, sessionId } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, RunnersResponseDto, runners.list(requester, sessionId));
  });

  registrar.route(
    'POST',
    '/api/runners/pairings',
    { body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 201, PairingCreatedDto, runners.createPairing(requester));
    },
  );

  registrar.route('GET', '/api/runners/pairings/:id', { params: PairingIdParam }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, PairingStatusDto, runners.getPairing(requester, request.params.id));
  });

  registrar.route(
    'DELETE',
    '/api/runners/pairings/:id',
    { params: PairingIdParam, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      runners.cancelPairing(requester, request.params.id);
      return reply.code(204).send();
    },
  );

  registrar.route(
    'POST',
    '/api/runners/:id/copilot-grant',
    { params: RunnerIdParam, body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester, sessionId } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        200,
        FlowStart,
        await runners.startCopilotGrant(requester, sessionId, request.params.id),
      );
    },
  );

  registrar.route(
    'GET',
    '/api/runners/:id/copilot-grant/:flowId',
    { params: RunnerFlowParam },
    async (request, reply) => {
      const { requester, sessionId } = await guards.requireRead(request);
      return registrar.sendJson(
        reply,
        200,
        FlowStatus,
        runners.getCopilotGrantStatus(requester, sessionId, request.params.id, request.params.flowId),
      );
    },
  );

  registrar.route(
    'POST',
    '/api/runners/:id/copilot-grant/:flowId/complete',
    { params: RunnerFlowParam, body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester, sessionId } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        200,
        RunnerSummaryDto,
        runners.completeCopilotGrant(requester, sessionId, request.params.id, request.params.flowId),
      );
    },
  );

  registrar.route(
    'DELETE',
    '/api/runners/:id/copilot-grant/:flowId',
    { params: RunnerFlowParam, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester, sessionId } = await guards.requireWrite(request);
      runners.cancelCopilotGrant(requester, sessionId, request.params.id, request.params.flowId);
      return reply.code(204).send();
    },
  );

  registrar.route(
    'PATCH',
    '/api/runners/:id',
    { params: RunnerIdParam, body: UpdateRunnerBody, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester, sessionId } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        200,
        RunnerSummaryDto,
        runners.updateRunner(requester, request.params.id, request.body, sessionId),
      );
    },
  );

  registrar.route(
    'DELETE',
    '/api/runners/:id',
    { params: RunnerIdParam, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 200, RunnerUnpairedDto, runners.unpairRunner(requester, request.params.id));
    },
  );

  registrar.route(
    'PATCH',
    '/api/settings/byoc',
    { body: UpdateByocSettingsBody, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 200, ByocSettingsDto, await runners.updateSettings(requester, request.body));
    },
  );
}
