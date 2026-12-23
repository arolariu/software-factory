import type { FastifyInstance } from 'fastify';
import Type from 'typebox';
import { ByIdParams, strictObject } from '../../../shared/core/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import {
  AddAgentVersion,
  AgentDetail,
  AgentListQuery,
  AgentPage,
  AgentSaved,
  AgentVersionContent,
  CreateAgent,
  DuplicateAgent,
  GenerateAgent,
  GeneratedAgent,
} from '../../../shared/slices/agents/schemas.js';
import type { MarkdownGenerator } from '../../core/copilot/generation.js';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import { AGENT_VERSION_PARAM_PATTERN } from './constants.js';
import type { AgentStore } from './store.js';

const ByAgentVersionParams = strictObject({
  ...ByIdParams.properties,
  version: Type.String({ pattern: AGENT_VERSION_PARAM_PATTERN }),
});

/** Route registration options for {@link registerAgentRoutes}. */
export interface AgentRoutesOptions {
  /** Agent store backing `/api/settings/agents*`. */
  readonly agents: AgentStore;
  /** Unified session and Origin/CSRF request guards. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
  /** Owner authorization assertion invoked before AI `.agent.md` proposal generation. */
  readonly assertOwner: (requester: Requester) => void;
  /** Optional Copilot `.agent.md` proposal generator (`409 CAPABILITY_UNAVAILABLE` when omitted). */
  readonly generateAgent?: MarkdownGenerator | undefined;
}

/** Registers `/api/settings/agents*` CRUD, version, duplicate, and AI generation routes on `app`. */
export function registerAgentRoutes(app: FastifyInstance, options: AgentRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { agents, guards, assertOwner, generateAgent } = options;

  registrar.route('GET', '/api/settings/agents', { querystring: AgentListQuery }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(
      reply,
      200,
      AgentPage,
      agents.list(requester, {
        ...(request.query.cursor !== undefined && { cursor: request.query.cursor }),
        ...(request.query.limit !== undefined && { limit: Number(request.query.limit) }),
      }),
    );
  });

  registrar.route(
    'POST',
    '/api/settings/agents',
    { body: CreateAgent, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 201, AgentSaved, agents.create(requester, request.body));
    },
  );

  registrar.route(
    'POST',
    '/api/settings/agents/generate',
    { body: GenerateAgent, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const controller = new AbortController();
      const cancel = () => {
        if (!reply.raw.writableEnded && (reply.raw.destroyed || request.raw.aborted)) controller.abort();
      };
      reply.raw.once('close', cancel);
      try {
        cancel();
        const { requester } = await guards.requireWrite(request);
        controller.signal.throwIfAborted();
        assertOwner(requester);
        if (!generateAgent) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        return registrar.sendJson(reply, 200, GeneratedAgent, {
          agentMd: await generateAgent(requester, request.body.description, controller.signal),
        });
      } finally {
        reply.raw.off('close', cancel);
      }
    },
  );

  registrar.route('GET', '/api/settings/agents/:id', { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, AgentDetail, agents.detail(requester, request.params.id));
  });

  registrar.route(
    'GET',
    '/api/settings/agents/:id/versions/:version',
    { params: ByAgentVersionParams },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      return registrar.sendJson(
        reply,
        200,
        AgentVersionContent,
        agents.readVersion(requester, request.params.id, Number(request.params.version)),
      );
    },
  );

  registrar.route(
    'POST',
    '/api/settings/agents/:id/versions',
    { params: ByIdParams, body: AddAgentVersion, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const saved = agents.addVersion(requester, request.params.id, request.body);
      return registrar.sendJson(reply, saved.created ? 201 : 200, AgentSaved, saved);
    },
  );

  registrar.route(
    'POST',
    '/api/settings/agents/:id/duplicate',
    { params: ByIdParams, body: DuplicateAgent, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 201, AgentSaved, agents.duplicate(requester, request.params.id, request.body.name));
    },
  );

  registrar.route(
    'DELETE',
    '/api/settings/agents/:id',
    { params: ByIdParams, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      agents.remove(requester, request.params.id);
      return reply.code(204).send();
    },
  );
}
