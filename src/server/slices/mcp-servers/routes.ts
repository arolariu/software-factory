import type { FastifyInstance } from 'fastify';
import Type from 'typebox';
import { ByIdParams, EmptySchema, strictObject } from '../../../shared/core/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import {
  AddServerVersion,
  CreateServer,
  ImportResult,
  ImportServers,
  McpServerDetail,
  McpServerListQuery,
  McpServerPage,
  McpServerSaved,
  SetSecret,
  ToolListing,
} from '../../../shared/slices/mcp-servers/schemas.js';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import { MAX_MCP_IMPORT_BODY_BYTES, SECRET_NAME_PATTERN } from './constants.js';
import type { McpServerStore } from './store.js';

const BySecretParams = strictObject({
  ...ByIdParams.properties,
  name: Type.String({ pattern: SECRET_NAME_PATTERN.source }),
});

const ByListingParams = strictObject({
  ...ByIdParams.properties,
  listingId: ByIdParams.properties.id,
});

const toServerListOptions = ({ archived, cursor, limit }: McpServerListQuery) => ({
  archived: archived === 'true',
  ...(cursor !== undefined && { cursor }),
  ...(limit !== undefined && { limit: Number(limit) }),
});

/** Route registration options for {@link registerMcpServerRoutes}. */
export interface McpServerRoutesOptions {
  /** MCP server store backing `/api/settings/mcp-servers*`. */
  readonly servers: McpServerStore;
  /** Guarded remote MCP tool-discovery handler from {@link createMcpServersModule}. */
  readonly listTools: (requester: Requester, serverId: string) => Promise<ToolListing>;
  /** Unified session and Origin/CSRF request guards. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
}

/**
 * Registers `/api/settings/mcp-servers*` CRUD, JSON import (`1.5 MiB`), write-only vault secret,
 * remote tool-listing, and archive/restore routes on `app` (Ruling P5 HTTP wire parity).
 */
export function registerMcpServerRoutes(app: FastifyInstance, options: McpServerRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { servers, listTools, guards } = options;

  registrar.route('GET', '/api/settings/mcp-servers', { querystring: McpServerListQuery }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, McpServerPage, servers.list(requester, toServerListOptions(request.query)));
  });

  registrar.route(
    'POST',
    '/api/settings/mcp-servers',
    { body: CreateServer, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 201, McpServerSaved, servers.create(requester, request.body));
    },
  );

  registrar.route(
    'POST',
    '/api/settings/mcp-servers/import',
    { body: ImportServers, bodyLimit: MAX_MCP_IMPORT_BODY_BYTES },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 200, ImportResult, servers.importServers(requester, request.body));
    },
  );

  registrar.route('GET', '/api/settings/mcp-servers/:id', { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, McpServerDetail, servers.detail(requester, request.params.id));
  });

  registrar.route(
    'POST',
    '/api/settings/mcp-servers/:id/versions',
    { params: ByIdParams, body: AddServerVersion, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const saved = servers.addVersion(requester, request.params.id, request.body);
      return registrar.sendJson(reply, saved.created ? 201 : 200, McpServerSaved, saved);
    },
  );

  registrar.route(
    'PUT',
    '/api/settings/mcp-servers/:id/secrets/:name',
    { params: BySecretParams, body: SetSecret, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      servers.setSecret(requester, request.params.id, request.params.name, request.body.value);
      return reply.code(204).send();
    },
  );

  registrar.route(
    'DELETE',
    '/api/settings/mcp-servers/:id/secrets/:name',
    { params: BySecretParams, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      servers.deleteSecret(requester, request.params.id, request.params.name);
      return reply.code(204).send();
    },
  );

  registrar.route(
    'POST',
    '/api/settings/mcp-servers/:id/secrets/:name/confirm',
    { params: BySecretParams, body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      servers.confirmSecret(requester, request.params.id, request.params.name);
      return reply.code(204).send();
    },
  );

  registrar.route(
    'POST',
    '/api/settings/mcp-servers/:id/tool-listing',
    { params: ByIdParams, body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 200, ToolListing, await listTools(requester, request.params.id));
    },
  );

  registrar.route(
    'POST',
    '/api/settings/mcp-servers/:id/tool-listings/:listingId/accept',
    { params: ByListingParams, body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        200,
        McpServerDetail,
        servers.acceptListing(requester, request.params.id, request.params.listingId),
      );
    },
  );

  for (const action of ['archive', 'restore'] as const) {
    registrar.route(
      'POST',
      `/api/settings/mcp-servers/:id/${action}`,
      { params: ByIdParams, body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
      async (request, reply) => {
        const { requester } = await guards.requireWrite(request);
        return registrar.sendJson(reply, 200, McpServerDetail, servers[action](requester, request.params.id));
      },
    );
  }

  registrar.route(
    'DELETE',
    '/api/settings/mcp-servers/:id',
    { params: ByIdParams, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      servers.remove(requester, request.params.id);
      return reply.code(204).send();
    },
  );
}
