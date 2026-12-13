import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import Type, { type Static, type TSchema } from 'typebox';
import Value from 'typebox/value';
import {
  AddAgentVersion, AddServerVersion, AddSkillVersion, AgentDetail, AgentListQuery, AgentPage, AgentSaved, AgentVersionContent,
  CreateAgent, CreateServer, CreateSkill, DefaultLoadouts, DuplicateAgent, DuplicateSkill, GenerateAgent, GeneratedAgent,
  GenerateSkill, GeneratedSkill, ImportResult, ImportServers, LoadoutPreview, McpServerDetail, McpServerListQuery, McpServerPage,
  McpServerSaved, SetSecret, SkillDetail, SkillListQuery, SkillPage, SkillSaved, SkillVersionFiles, ToolListing,
} from '../../shared/api/capability-schemas.js';
import {
  AddPluginVersion, CreatePlugin, ImportPluginZip, PluginDetail, PluginListQuery, PluginPage, PluginSaved,
  PluginVersionFiles, PluginZipPreview,
} from '../../shared/api/plugin-schemas.js';
import { ApiSchemas, strictObject } from '../../shared/api/schemas.js';
import type { AgentGenerator } from '../capabilities/agent-generation.js';
import { secretNamePattern } from '../capabilities/mcp-format.js';
import type { CapabilityStores } from '../capabilities/module.js';
import type { SkillGenerator } from '../capabilities/skill-generation.js';
import type { Requester } from './portal-modules.js';
import { ApiFailure, sendProblem } from './problems.js';

// Resolves the signed-in requester. `write` also verifies the CSRF token and the origin, so every unsafe method uses it.
export interface CapabilityGuard {
  read(request: FastifyRequest): Promise<Requester>;
  write(request: FastifyRequest): Promise<Requester>;
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
type Request<P extends TSchema, Q extends TSchema, B extends TSchema> =
  FastifyRequest<{ Params: Static<P>; Querystring: Static<Q>; Body: Static<B> }>;
interface Parts<P extends TSchema, Q extends TSchema, B extends TSchema> {
  params?: P;
  querystring?: Q;
  body?: B;
  bodyLimit?: number;
}

// A `{}` body, which a request may also leave out.
const empty: TSchema = ApiSchemas.empty;
const byId = { params: ApiSchemas.byId };
const versionNumber = Type.String({ pattern: '^[1-9][0-9]{0,8}$' });
const byVersion = { params: strictObject({ ...ApiSchemas.byId.properties, version: versionNumber }) };
const bySecret = { params: strictObject({ ...ApiSchemas.byId.properties, name: Type.String({ pattern: secretNamePattern.source }) }) };
const byListing = { params: strictObject({ ...ApiSchemas.byId.properties, listingId: ApiSchemas.byId.properties.id }) };
// A skill version holds up to 5 MiB, which grows by a third as base64. The skill parser enforces the real limit.
const skillBodyLimit = 8 * 1024 * 1024;
const pluginBodyLimit = 36 * 1024 * 1024;
const pluginZipBodyLimit = 16 * 1024 * 1024;
const exportQuery = strictObject({ version: Type.Optional(versionNumber) });
// An import's JSON holds up to 1 MiB of text, which grows when it's escaped into the request. Other server and loadout bodies are
// small.
const importBodyLimit = 1.5 * 1024 * 1024;
const smallBodyLimit = 256 * 1024;

// Registers a route that is never cached and answers every failure with a problem. It takes a query only when it declares one.
function route<P extends TSchema, Q extends TSchema, B extends TSchema>(
  app: FastifyInstance, method: Method, url: string, parts: Parts<P, Q, B>,
  handler: (request: Request<P, Q, B>, reply: FastifyReply) => Promise<FastifyReply>,
): void {
  const { params, querystring, body, bodyLimit } = parts;
  app.route<{ Params: Static<P>; Querystring: Static<Q>; Body: Static<B> }>({
    method, url,
    ...(method === 'GET' && { exposeHeadRoute: false }),
    schema: { querystring: querystring ?? empty, ...(params && { params }), ...(body && { body }) },
    ...(bodyLimit !== undefined && { bodyLimit }),
    ...(body === empty && {
      preValidation: (request, _reply, done) => {
        if (request.body === undefined) Object.assign(request, { body: {} });
        done();
      },
    }),
    errorHandler: sendProblem,
    async handler(request, reply) {
      reply.header('Cache-Control', 'no-store');
      return handler(request, reply);
    },
  });
}

// A store result that doesn't match its schema is a server fault, and is never sent.
function send<S extends TSchema>(reply: FastifyReply, status: number, schema: S, output: Static<S>): FastifyReply {
  if (!Value.Check(schema, output)) throw new ApiFailure('INTERNAL_ERROR');
  return reply.code(status).send(output);
}

// `archived=true` lists only archived entries. `false`, or no value, lists only active ones.
const listOptions = ({ archived, cursor, limit }: SkillListQuery) => ({
  archived: archived === 'true', ...(cursor !== undefined && { cursor }), ...(limit !== undefined && { limit: Number(limit) }),
});

// The guard identifies the requester. The skill, agent, and server stores serve only the instance owner, and default loadouts belong to
// the requester.
export function registerCapabilityRoutes(
  app: FastifyInstance,
  stores: CapabilityStores,
  guard: CapabilityGuard,
  generate?: SkillGenerator,
  generateAgent?: AgentGenerator,
): void {
  const { skills, agents, servers, plugins, loadouts } = stores;
  route(app, 'GET', '/api/settings/skills', { querystring: SkillListQuery }, async (request, reply) =>
    send(reply, 200, SkillPage, skills.list(await guard.read(request), listOptions(request.query))));
  route(app, 'POST', '/api/settings/skills', { body: CreateSkill, bodyLimit: skillBodyLimit }, async (request, reply) =>
    send(reply, 201, SkillSaved, skills.create(await guard.write(request), request.body)));
  route(app, 'POST', '/api/settings/skills/generate', { body: GenerateSkill, bodyLimit: smallBodyLimit }, async (request, reply) => {
    const controller = new AbortController();
    const cancel = () => {
      if (!reply.raw.writableEnded && (reply.raw.destroyed || request.raw.aborted)) controller.abort();
    };
    reply.raw.once('close', cancel);
    try {
      cancel();
      const requester = await guard.write(request);
      controller.signal.throwIfAborted();
      stores.assertOwner(requester);
      if (!generate) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return send(reply, 200, GeneratedSkill, { skillMd: await generate(requester, request.body.description, controller.signal) });
    } finally {
      reply.raw.off('close', cancel);
    }
  });
  route(app, 'GET', '/api/settings/skills/:id', byId, async (request, reply) =>
    send(reply, 200, SkillDetail, skills.detail(await guard.read(request), request.params.id)));
  route(app, 'GET', '/api/settings/skills/:id/versions/:version', byVersion, async (request, reply) => {
    const requester = await guard.read(request);
    return send(reply, 200, SkillVersionFiles, skills.readVersion(requester, request.params.id, Number(request.params.version)));
  });
  route(app, 'POST', '/api/settings/skills/:id/versions', { ...byId, body: AddSkillVersion, bodyLimit: skillBodyLimit },
    async (request, reply) => {
      const saved = skills.addVersion(await guard.write(request), request.params.id, request.body);
      return send(reply, saved.created ? 201 : 200, SkillSaved, saved);
    });
  route(app, 'POST', '/api/settings/skills/:id/duplicate', { ...byId, body: DuplicateSkill }, async (request, reply) =>
    send(reply, 201, SkillSaved, skills.duplicate(await guard.write(request), request.params.id, request.body.name)));
  for (const action of ['archive', 'restore'] as const) {
    route(app, 'POST', `/api/settings/skills/:id/${action}`, { ...byId, body: empty }, async (request, reply) =>
      send(reply, 200, SkillDetail, skills[action](await guard.write(request), request.params.id)));
  }
  route(app, 'DELETE', '/api/settings/skills/:id', byId, async (request, reply) => {
    skills.remove(await guard.write(request), request.params.id);
    return reply.code(204).send();
  });

  route(app, 'GET', '/api/settings/agents', { querystring: AgentListQuery }, async (request, reply) =>
    send(reply, 200, AgentPage, agents.list(await guard.read(request), {
      ...(request.query.cursor !== undefined && { cursor: request.query.cursor }),
      ...(request.query.limit !== undefined && { limit: Number(request.query.limit) }),
    })));
  route(app, 'POST', '/api/settings/agents', { body: CreateAgent, bodyLimit: smallBodyLimit }, async (request, reply) =>
    send(reply, 201, AgentSaved, agents.create(await guard.write(request), request.body)));
  route(app, 'POST', '/api/settings/agents/generate', { body: GenerateAgent, bodyLimit: smallBodyLimit }, async (request, reply) => {
    const controller = new AbortController();
    const cancel = () => {
      if (!reply.raw.writableEnded && (reply.raw.destroyed || request.raw.aborted)) controller.abort();
    };
    reply.raw.once('close', cancel);
    try {
      cancel();
      const requester = await guard.write(request);
      controller.signal.throwIfAborted();
      stores.assertOwner(requester);
      if (!generateAgent) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return send(reply, 200, GeneratedAgent, { agentMd: await generateAgent(requester, request.body.description, controller.signal) });
    } finally {
      reply.raw.off('close', cancel);
    }
  });
  route(app, 'GET', '/api/settings/agents/:id', byId, async (request, reply) =>
    send(reply, 200, AgentDetail, agents.detail(await guard.read(request), request.params.id)));
  route(app, 'GET', '/api/settings/agents/:id/versions/:version', byVersion, async (request, reply) => {
    const requester = await guard.read(request);
    return send(reply, 200, AgentVersionContent, agents.readVersion(requester, request.params.id, Number(request.params.version)));
  });
  route(app, 'POST', '/api/settings/agents/:id/versions', { ...byId, body: AddAgentVersion, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      const saved = agents.addVersion(await guard.write(request), request.params.id, request.body);
      return send(reply, saved.created ? 201 : 200, AgentSaved, saved);
    });
  route(app, 'POST', '/api/settings/agents/:id/duplicate', { ...byId, body: DuplicateAgent, bodyLimit: smallBodyLimit },
    async (request, reply) =>
      send(reply, 201, AgentSaved, agents.duplicate(await guard.write(request), request.params.id, request.body.name)));
  route(app, 'DELETE', '/api/settings/agents/:id', byId, async (request, reply) => {
    agents.remove(await guard.write(request), request.params.id);
    return reply.code(204).send();
  });

  route(app, 'GET', '/api/settings/mcp-servers', { querystring: McpServerListQuery }, async (request, reply) =>
    send(reply, 200, McpServerPage, servers.list(await guard.read(request), listOptions(request.query))));
  route(app, 'POST', '/api/settings/mcp-servers', { body: CreateServer, bodyLimit: smallBodyLimit }, async (request, reply) =>
    send(reply, 201, McpServerSaved, servers.create(await guard.write(request), request.body)));
  route(app, 'POST', '/api/settings/mcp-servers/import', { body: ImportServers, bodyLimit: importBodyLimit }, async (request, reply) =>
    send(reply, 200, ImportResult, servers.importServers(await guard.write(request), request.body)));
  route(app, 'GET', '/api/settings/mcp-servers/:id', byId, async (request, reply) =>
    send(reply, 200, McpServerDetail, servers.detail(await guard.read(request), request.params.id)));
  route(app, 'POST', '/api/settings/mcp-servers/:id/versions', { ...byId, body: AddServerVersion, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      const saved = servers.addVersion(await guard.write(request), request.params.id, request.body);
      return send(reply, saved.created ? 201 : 200, McpServerSaved, saved);
    });
  // A secret's value is only ever written: no response carries it.
  route(app, 'PUT', '/api/settings/mcp-servers/:id/secrets/:name', { ...bySecret, body: SetSecret, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      servers.setSecret(await guard.write(request), request.params.id, request.params.name, request.body.value);
      return reply.code(204).send();
    });
  route(app, 'DELETE', '/api/settings/mcp-servers/:id/secrets/:name', { ...bySecret, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      servers.deleteSecret(await guard.write(request), request.params.id, request.params.name);
      return reply.code(204).send();
    });
  route(app, 'POST', '/api/settings/mcp-servers/:id/secrets/:name/confirm', { ...bySecret, body: empty, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      servers.confirmSecret(await guard.write(request), request.params.id, request.params.name);
      return reply.code(204).send();
    });
  route(app, 'POST', '/api/settings/mcp-servers/:id/tool-listing', { ...byId, body: empty, bodyLimit: smallBodyLimit },
    async (request, reply) => send(reply, 200, ToolListing, await stores.listTools(await guard.write(request), request.params.id)));
  route(app, 'POST', '/api/settings/mcp-servers/:id/tool-listings/:listingId/accept',
    { ...byListing, body: empty, bodyLimit: smallBodyLimit }, async (request, reply) => {
      const requester = await guard.write(request);
      return send(reply, 200, McpServerDetail, servers.acceptListing(requester, request.params.id, request.params.listingId));
    });
  for (const action of ['archive', 'restore'] as const) {
    route(app, 'POST', `/api/settings/mcp-servers/:id/${action}`, { ...byId, body: empty, bodyLimit: smallBodyLimit },
      async (request, reply) => send(reply, 200, McpServerDetail, servers[action](await guard.write(request), request.params.id)));
  }
  route(app, 'DELETE', '/api/settings/mcp-servers/:id', { ...byId, bodyLimit: smallBodyLimit }, async (request, reply) => {
    servers.remove(await guard.write(request), request.params.id);
    return reply.code(204).send();
  });

  // Plugins store (owner-only)
  route(app, 'GET', '/api/settings/plugins', { querystring: PluginListQuery }, async (request, reply) =>
    send(reply, 200, PluginPage, plugins.list(await guard.read(request), listOptions(request.query))));
  route(app, 'POST', '/api/settings/plugins', { body: CreatePlugin, bodyLimit: pluginBodyLimit }, async (request, reply) =>
    send(reply, 201, PluginSaved, plugins.create(await guard.write(request), request.body)));
  route(app, 'POST', '/api/settings/plugins/import-zip', { body: ImportPluginZip, bodyLimit: pluginZipBodyLimit },
    async (request, reply) => {
      const outcome = plugins.importZip(await guard.write(request), request.body);
      if ('isUpdate' in outcome) return send(reply, 200, PluginZipPreview, outcome);
      return send(reply, outcome.created ? 201 : 200, PluginSaved, outcome);
    });
  route(app, 'GET', '/api/settings/plugins/:id', byId, async (request, reply) =>
    send(reply, 200, PluginDetail, plugins.detail(await guard.read(request), request.params.id)));
  route(app, 'GET', '/api/settings/plugins/:id/versions/:version', byVersion, async (request, reply) => {
    const requester = await guard.read(request);
    return send(reply, 200, PluginVersionFiles, plugins.readVersion(requester, request.params.id, Number(request.params.version)));
  });
  route(app, 'POST', '/api/settings/plugins/:id/versions', { ...byId, body: AddPluginVersion, bodyLimit: pluginBodyLimit },
    async (request, reply) => {
      const saved = plugins.addVersion(await guard.write(request), request.params.id, request.body);
      return send(reply, saved.created ? 201 : 200, PluginSaved, saved);
    });
  route(app, 'GET', '/api/settings/plugins/:id/export', { ...byId, querystring: exportQuery }, async (request, reply) => {
    const requester = await guard.read(request);
    const version = request.query.version === undefined ? undefined : Number(request.query.version);
    const { filename, bytes } = plugins.exportZip(requester, request.params.id, version);
    return reply
      .code(200)
      .type('application/zip')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .send(Buffer.from(bytes));
  });
  for (const action of ['archive', 'restore'] as const) {
    route(app, 'POST', `/api/settings/plugins/:id/${action}`, { ...byId, body: empty, bodyLimit: smallBodyLimit },
      async (request, reply) => send(reply, 200, PluginDetail, plugins[action](await guard.write(request), request.params.id)));
  }
  route(app, 'DELETE', '/api/settings/plugins/:id', { ...byId, bodyLimit: smallBodyLimit }, async (request, reply) => {
    plugins.remove(await guard.write(request), request.params.id);
    return reply.code(204).send();
  });

  // Each requester reads and changes only their own defaults, so the loadout store needs no owner check.
  route(app, 'GET', '/api/copilot/default-loadouts', {}, async (request, reply) =>
    send(reply, 200, DefaultLoadouts, loadouts.read(await guard.read(request))));
  route(app, 'PUT', '/api/copilot/default-loadouts', { body: DefaultLoadouts, bodyLimit: smallBodyLimit }, async (request, reply) =>
    send(reply, 200, DefaultLoadouts, loadouts.update(await guard.write(request), request.body)));
  route(app, 'GET', '/api/copilot/default-loadouts/preview', {}, async (request, reply) =>
    send(reply, 200, LoadoutPreview, loadouts.preview(await guard.read(request))));
}
