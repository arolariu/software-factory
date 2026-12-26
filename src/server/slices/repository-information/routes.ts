import type { FastifyInstance } from 'fastify';
import { ByIdParams, EmptySchema, id, strictObject } from '../../../shared/core/schemas.js';
import { informationCommand, informationStatus } from '../../../shared/slices/repository-information/schemas.js';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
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
  route('POST', `${url}/recheck`, { ...options, body: EmptySchema }, async (req, reply, { requester }) =>
    sendJson(reply, 200, informationStatus, await service().recheck(requester, req.params.id)));
  route('POST', `${url}/operations`, { ...options, body: informationCommand }, async (req, reply, { requester }) =>
    sendJson(reply, 200, informationStatus, await service().start(requester, req.params.id, req.body)));
  route('POST', `${url}/operations/:operationId/cancel`, {
    ...options, body: EmptySchema, params: strictObject({ id, operationId: id }),
  }, async (req, reply, { requester }) =>
    sendJson(reply, 200, informationStatus, await service().cancel(requester, req.params.id, req.params.operationId)));
}
