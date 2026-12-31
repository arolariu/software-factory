import type { FastifyInstance } from 'fastify';
import Type from 'typebox';
import { ByIdParams, EmptySchema, id, strictObject } from '../../../shared/core/schemas.js';
import { informationCommand, informationDiscovery, informationDiscoveryProblem, informationPage,
  informationSelection, informationStatus, packPlan } from '../../../shared/slices/repository-information/schemas.js';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import { IndexLimit } from './inventory.js';
import type { createRepositoryInformationModule } from './module.js';

export function registerInformationRoutes(app: FastifyInstance, guards: HttpSessionGuards,
  port: ReturnType<typeof createRepositoryInformationModule> | undefined) {
  ensureCookiePlugin(app);
  const { route, sendJson } = createRouteRegistrar(app, guards);
  const url = '/api/connections/:id/repository-information';
  const options = { access: 'owner' as const, params: ByIdParams, bodyLimit: SMALL_JSON_BODY_LIMIT };
  function service() {
    if (!port) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return port;
  }
  route('GET', url, options, async (req, reply, { requester }) =>
    sendJson(reply, 200, informationStatus, await service().status(requester, req.params.id)));
  route('POST', `${url}/discover`, { ...options, body: Type.Union([informationPage, EmptySchema]), optionalBody: true },
    async (req, reply, { requester, sessionId }) => {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      reply.raw.once('close', cancel);
      if (reply.raw.destroyed) cancel();
      try {
        const page = 'fingerprint' in req.body ? req.body : undefined;
        const result = await service().discover(requester, req.params.id, controller.signal, page, sessionId);
        return sendJson(reply, 200, informationDiscovery, result);
      } catch (error) {
        if (error instanceof ApiFailure) throw error;
        if (error instanceof IndexLimit) {
          return sendJson(reply, 200, informationDiscoveryProblem, { reason: 'LIMIT_EXCEEDED', limit: error.limit });
        }
        const cache = error instanceof Error && ['CACHE_FULL', 'UNSAFE_CACHE', 'CACHE_UNAVAILABLE'].includes(error.message);
        const reason = cache ? 'CACHE_UNAVAILABLE' : error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'FAILED';
        return sendJson(reply, 200, informationDiscoveryProblem, { reason });
      } finally { reply.raw.off('close', cancel); }
    });
  route('POST', `${url}/plan`, { ...options, body: informationSelection }, async (req, reply, { requester, sessionId }) => {
    const result = await service().plan(requester, req.params.id, req.body, sessionId);
    return 'reason' in result ? sendJson(reply, 200, informationDiscoveryProblem, result) : sendJson(reply, 200, packPlan, result);
  });
  route('POST', `${url}/recheck`, { ...options, body: EmptySchema }, async (req, reply, { requester }) =>
    sendJson(reply, 200, informationStatus, await service().recheck(requester, req.params.id)));
  route('POST', `${url}/operations`, { ...options, body: informationCommand }, async (req, reply, { requester, sessionId }) =>
    sendJson(reply, 200, informationStatus, await service().start(requester, req.params.id, req.body, sessionId)));
  route('POST', `${url}/operations/:operationId/cancel`, {
    ...options, body: EmptySchema, params: strictObject({ id, operationId: id }),
  }, async (req, reply, { requester }) =>
    sendJson(reply, 200, informationStatus, await service().cancel(requester, req.params.id, req.params.operationId)));
}
