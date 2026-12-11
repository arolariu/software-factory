import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ByocSettingsDto,
  EmptyBody,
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
} from '../../shared/api/byoc-schemas.js';
import type { ByocModule } from '../byoc/module.js';
import type { PortalModules } from './portal-modules.js';
import { ApiFailure, sendProblem } from './problems.js';
import { sessionId } from './routes.js';

export interface ByocRoutesOptions {
  origin: string;
  byoc: ByocModule;
  identity: Pick<PortalModules['identity'], 'resolveRequester' | 'verifyCsrf'>;
}

function emptyBodyPreValidation(request: FastifyRequest, _reply: FastifyReply, done: () => void): void {
  if (request.body === undefined) Object.assign(request, { body: {} });
  done();
}

export function registerByocRoutes(app: FastifyInstance, { origin, byoc, identity }: ByocRoutesOptions): void {
  const { resolveRequester, verifyCsrf } = identity;

  function requireSession(request: FastifyRequest): string {
    const id = sessionId(request);
    if (!id) throw new ApiFailure('AUTH_REQUIRED');
    return id;
  }

  async function requireRead(request: FastifyRequest) {
    const sid = requireSession(request);
    const requester = await resolveRequester(sid);
    if (!requester) throw new ApiFailure('AUTH_REQUIRED');
    return { requester, sessionId: sid };
  }

  async function requireWrite(request: FastifyRequest) {
    const sid = requireSession(request);
    const token = request.headers['x-csrf-token'];
    if (request.headers.origin !== origin || typeof token !== 'string' || !await verifyCsrf(sid, token)) {
      throw new ApiFailure('CSRF_INVALID');
    }
    const requester = await resolveRequester(sid);
    if (!requester) throw new ApiFailure('AUTH_REQUIRED');
    return { requester, sessionId: sid };
  }

  app.get('/api/runners', {
    schema: { response: { 200: RunnersResponseDto } },
    errorHandler: sendProblem,
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { requester, sessionId: sid } = await requireRead(request);
    return byoc.list(requester, sid);
  });

  app.post<{ Body: EmptyBody }>('/api/runners/pairings', {
    schema: { body: EmptyBody, response: { 201: PairingCreatedDto } },
    preValidation: emptyBodyPreValidation,
    errorHandler: sendProblem,
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { requester } = await requireWrite(request);
    return reply.code(201).send(byoc.createPairing(requester));
  });

  app.get<{ Params: PairingIdParam }>('/api/runners/pairings/:id', {
    schema: { params: PairingIdParam, response: { 200: PairingStatusDto } },
    errorHandler: sendProblem,
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { requester } = await requireRead(request);
    return byoc.getPairing(requester, request.params.id);
  });

  app.delete<{ Params: PairingIdParam }>('/api/runners/pairings/:id', {
    schema: { params: PairingIdParam },
    errorHandler: sendProblem,
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { requester } = await requireWrite(request);
    byoc.cancelPairing(requester, request.params.id);
    return reply.code(204).send();
  });

  app.post<{ Params: RunnerIdParam; Body: EmptyBody }>('/api/runners/:id/copilot-grant', {
    schema: { params: RunnerIdParam, body: EmptyBody, response: { 200: FlowStart } },
    preValidation: emptyBodyPreValidation,
    errorHandler: sendProblem,
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { requester, sessionId: sid } = await requireWrite(request);
    return byoc.startCopilotGrant(requester, sid, request.params.id);
  });

  app.get<{ Params: RunnerFlowParam }>('/api/runners/:id/copilot-grant/:flowId', {
    schema: { params: RunnerFlowParam, response: { 200: FlowStatus } },
    errorHandler: sendProblem,
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { requester, sessionId: sid } = await requireRead(request);
    return byoc.getCopilotGrantStatus(requester, sid, request.params.id, request.params.flowId);
  });

  app.post<{ Params: RunnerFlowParam; Body: EmptyBody }>('/api/runners/:id/copilot-grant/:flowId/complete', {
    schema: { params: RunnerFlowParam, body: EmptyBody, response: { 200: RunnerSummaryDto } },
    preValidation: emptyBodyPreValidation,
    errorHandler: sendProblem,
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { requester, sessionId: sid } = await requireWrite(request);
    return byoc.completeCopilotGrant(requester, sid, request.params.id, request.params.flowId);
  });

  app.delete<{ Params: RunnerFlowParam }>('/api/runners/:id/copilot-grant/:flowId', {
    schema: { params: RunnerFlowParam },
    errorHandler: sendProblem,
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { requester, sessionId: sid } = await requireWrite(request);
    byoc.cancelCopilotGrant(requester, sid, request.params.id, request.params.flowId);
    return reply.code(204).send();
  });

  app.patch<{ Params: RunnerIdParam; Body: UpdateRunnerBody }>('/api/runners/:id', {
    schema: { params: RunnerIdParam, body: UpdateRunnerBody, response: { 200: RunnerSummaryDto } },
    errorHandler: sendProblem,
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { requester, sessionId: sid } = await requireWrite(request);
    return byoc.updateRunner(requester, request.params.id, request.body, sid);
  });

  app.delete<{ Params: RunnerIdParam }>('/api/runners/:id', {
    schema: { params: RunnerIdParam, response: { 200: RunnerUnpairedDto } },
    errorHandler: sendProblem,
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { requester } = await requireWrite(request);
    return byoc.unpairRunner(requester, request.params.id);
  });

  app.patch<{ Body: UpdateByocSettingsBody }>('/api/settings/byoc', {
    schema: { body: UpdateByocSettingsBody, response: { 200: ByocSettingsDto } },
    errorHandler: sendProblem,
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { requester } = await requireWrite(request);
    return byoc.updateSettings(requester, request.body);
  });
}
