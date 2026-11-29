import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import Type, { type Static, type TSchema } from 'typebox';
import Value from 'typebox/value';
import {
  AddSkillVersion, CreateSkill, DuplicateSkill, SkillDetail, SkillListQuery, SkillPage, SkillSaved, SkillVersionFiles,
} from '../../shared/api/capability-schemas.js';
import { ApiSchemas, strictObject } from '../../shared/api/schemas.js';
import type { CapabilityStores } from '../capabilities/module.js';
import type { Requester } from './portal-modules.js';
import { ApiFailure, sendProblem } from './problems.js';

// Resolves the signed-in requester. `write` also verifies the CSRF token and the origin, so every unsafe method uses it.
export interface CapabilityGuard {
  read(request: FastifyRequest): Promise<Requester>;
  write(request: FastifyRequest): Promise<Requester>;
}

type Method = 'GET' | 'POST' | 'DELETE';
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
// A skill version holds up to 5 MiB, which grows by a third as base64. The skill parser enforces the real limit.
const skillBodyLimit = 8 * 1024 * 1024;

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

// The guard identifies the requester, and the skill store serves only the instance owner.
export function registerCapabilityRoutes(app: FastifyInstance, stores: CapabilityStores, guard: CapabilityGuard): void {
  const { skills } = stores;
  route(app, 'GET', '/api/settings/skills', { querystring: SkillListQuery }, async (request, reply) => {
    const requester = await guard.read(request);
    const { archived, cursor, limit } = request.query;
    return send(reply, 200, SkillPage, skills.list(requester, {
      archived: archived === 'true', ...(cursor !== undefined && { cursor }), ...(limit !== undefined && { limit: Number(limit) }),
    }));
  });
  route(app, 'POST', '/api/settings/skills', { body: CreateSkill, bodyLimit: skillBodyLimit }, async (request, reply) =>
    send(reply, 201, SkillSaved, skills.create(await guard.write(request), request.body)));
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
}
