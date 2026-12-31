import type { FastifyInstance } from 'fastify';
import Type from 'typebox';
import { ByIdParams, EmptySchema, id, strictObject } from '../../../shared/core/schemas.js';
import { informationConfiguration, informationDefaults, informationImpact, informationProposal, saveInformationConfiguration,
  saveInformationDefaults } from '../../../shared/slices/repository-information/configuration.js';
import { informationCommand, informationDiscovery, informationDiscoveryProblem, informationPage,
  informationSelection, informationStatus, packCommand, packPlan, packProblem, packProgress, packReview, packSelection,
  packStorage } from '../../../shared/slices/repository-information/schemas.js';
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
  const factory = { access: 'owner' as const, bodyLimit: SMALL_JSON_BODY_LIMIT };
  const packs = '/api/repository-information/packs';
  const operation = `${packs}/operations/:id`;
  route('GET', packs, factory, async (_req, reply, { requester, sessionId }) => {
    const result = await service().packs.storage(requester, sessionId);
    return 'reason' in result ? sendJson(reply, 200, packProblem, result) : sendJson(reply, 200, packStorage, result);
  });
  route('POST', `${packs}/plan`, { ...factory, body: packSelection }, async (req, reply, { requester, sessionId }) => {
    const result = await service().packs.plan(requester, sessionId, req.body);
    return 'reason' in result ? sendJson(reply, 200, packProblem, result) : sendJson(reply, 200, packReview, result);
  });
  route('POST', `${packs}/operations`, { ...factory, body: packCommand }, async (req, reply, { requester, sessionId }) => {
    const result = await service().packs.start(requester, sessionId, req.body);
    return 'reason' in result ? sendJson(reply, 200, packProblem, result) : sendJson(reply, 200, packProgress, result);
  });
  route('GET', operation, options, (req, reply, { requester, sessionId }) =>
    sendJson(reply, 200, packProgress, service().packs.status(requester, sessionId, req.params.id)));
  route('POST', `${operation}/cancel`, { ...options, body: EmptySchema }, (req, reply, { requester, sessionId }) =>
    sendJson(reply, 200, packProgress, service().packs.cancel(requester, sessionId, req.params.id)));
  const defaults = '/api/repository-information/defaults';
  route('GET', defaults, factory, (_req, reply) => sendJson(reply, 200, informationDefaults, service().defaults()));
  route('POST', `${defaults}/preview`, { ...factory, body: informationProposal }, (req, reply, { requester }) =>
    sendJson(reply, 200, informationImpact, service().previewDefaults(requester, req.body)));
  route('PUT', defaults, { ...factory, body: saveInformationDefaults }, (req, reply, { requester }) =>
    sendJson(reply, 200, informationDefaults, service().saveDefaults(requester, req.body)));
  route('GET', `${url}/configuration`, options, (req, reply, { requester }) =>
    sendJson(reply, 200, informationConfiguration, service().configuration(requester, req.params.id)));
  route('PUT', `${url}/configuration`, { ...options, body: saveInformationConfiguration }, (req, reply, { requester }) =>
    sendJson(reply, 200, informationConfiguration, service().saveConfiguration(requester, req.params.id, req.body)));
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
