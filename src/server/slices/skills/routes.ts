import type { FastifyInstance } from 'fastify';
import Type from 'typebox';
import { ByIdParams, EmptySchema, strictObject } from '../../../shared/core/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import {
  AddSkillVersion,
  CreateSkill,
  DuplicateSkill,
  GenerateSkill,
  GeneratedSkill,
  SkillDetail,
  SkillListQuery,
  SkillPage,
  SkillSaved,
  SkillVersionFiles,
} from '../../../shared/slices/skills/schemas.js';
import type { MarkdownGenerator } from '../../core/copilot/generation.js';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import { MAX_SKILL_BODY_BYTES, SKILL_VERSION_PARAM_PATTERN } from './constants.js';
import type { SkillStore } from './store.js';

const BySkillVersionParams = strictObject({
  ...ByIdParams.properties,
  version: Type.String({ pattern: SKILL_VERSION_PARAM_PATTERN }),
});

const toSkillListOptions = ({ archived, cursor, limit }: SkillListQuery) => ({
  archived: archived === 'true',
  ...(cursor !== undefined && { cursor }),
  ...(limit !== undefined && { limit: Number(limit) }),
});

/** Route registration options for {@link registerSkillRoutes}. */
export interface SkillRoutesOptions {
  /** Skill store backing `/api/settings/skills*`. */
  readonly skills: SkillStore;
  /** Unified session and Origin/CSRF request guards. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
  /** Owner authorization assertion invoked before AI proposal generation. */
  readonly assertOwner: (requester: Requester) => void;
  /** Optional Copilot `SKILL.md` proposal generator (`409 CAPABILITY_UNAVAILABLE` when omitted). */
  readonly generate?: MarkdownGenerator | undefined;
}

/** Registers `/api/settings/skills*` CRUD, version, duplicate, archive/restore, and AI generation routes on `app`. */
export function registerSkillRoutes(app: FastifyInstance, options: SkillRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { skills, guards, assertOwner, generate } = options;

  registrar.route('GET', '/api/settings/skills', { querystring: SkillListQuery }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, SkillPage, skills.list(requester, toSkillListOptions(request.query)));
  });

  registrar.route(
    'POST',
    '/api/settings/skills',
    { body: CreateSkill, bodyLimit: MAX_SKILL_BODY_BYTES },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 201, SkillSaved, skills.create(requester, request.body));
    },
  );

  registrar.route(
    'POST',
    '/api/settings/skills/generate',
    { body: GenerateSkill, bodyLimit: SMALL_JSON_BODY_LIMIT },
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
        if (!generate) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        return registrar.sendJson(reply, 200, GeneratedSkill, {
          skillMd: await generate(requester, request.body.description, controller.signal),
        });
      } finally {
        reply.raw.off('close', cancel);
      }
    },
  );

  registrar.route('GET', '/api/settings/skills/:id', { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, SkillDetail, skills.detail(requester, request.params.id));
  });

  registrar.route(
    'GET',
    '/api/settings/skills/:id/versions/:version',
    { params: BySkillVersionParams },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      return registrar.sendJson(
        reply,
        200,
        SkillVersionFiles,
        skills.readVersion(requester, request.params.id, Number(request.params.version)),
      );
    },
  );

  registrar.route(
    'POST',
    '/api/settings/skills/:id/versions',
    { params: ByIdParams, body: AddSkillVersion, bodyLimit: MAX_SKILL_BODY_BYTES },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const saved = skills.addVersion(requester, request.params.id, request.body);
      return registrar.sendJson(reply, saved.created ? 201 : 200, SkillSaved, saved);
    },
  );

  registrar.route(
    'POST',
    '/api/settings/skills/:id/duplicate',
    { params: ByIdParams, body: DuplicateSkill, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 201, SkillSaved, skills.duplicate(requester, request.params.id, request.body.name));
    },
  );

  for (const action of ['archive', 'restore'] as const) {
    registrar.route(
      'POST',
      `/api/settings/skills/:id/${action}`,
      { params: ByIdParams, body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
      async (request, reply) => {
        const { requester } = await guards.requireWrite(request);
        return registrar.sendJson(reply, 200, SkillDetail, skills[action](requester, request.params.id));
      },
    );
  }

  registrar.route(
    'DELETE',
    '/api/settings/skills/:id',
    { params: ByIdParams, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      skills.remove(requester, request.params.id);
      return reply.code(204).send();
    },
  );
}
