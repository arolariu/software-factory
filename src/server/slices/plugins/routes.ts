import type { FastifyInstance } from 'fastify';
import Type from 'typebox';
import { ByIdParams, EmptySchema, strictObject } from '../../../shared/core/schemas.js';
import {
  AddPluginVersion,
  CreatePlugin,
  ImportPluginZip,
  PluginDetail,
  PluginListQuery,
  PluginPage,
  PluginSaved,
  PluginVersionFiles,
  PluginZipPreview,
} from '../../../shared/slices/plugins/schemas.js';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import {
  MAX_PLUGIN_BODY_BYTES,
  MAX_PLUGIN_ZIP_BODY_BYTES,
  PLUGIN_VERSION_PARAM_PATTERN,
} from './constants.js';
import type { PluginStore } from './store.js';

const versionParam = Type.String({ pattern: PLUGIN_VERSION_PARAM_PATTERN });

const ByPluginVersionParams = strictObject({
  ...ByIdParams.properties,
  version: versionParam,
});

const ExportPluginQuery = strictObject({
  version: Type.Optional(versionParam),
});

const toPluginListOptions = ({ archived, cursor, limit }: PluginListQuery) => ({
  archived: archived === 'true',
  ...(cursor !== undefined && { cursor }),
  ...(limit !== undefined && { limit: Number(limit) }),
});

/** Route registration options for {@link registerPluginRoutes}. */
export interface PluginRoutesOptions {
  /** Plugin store backing `/api/settings/plugins*`. */
  readonly plugins: PluginStore;
  /** Unified session and Origin/CSRF request guards. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
}

/** Registers `/api/settings/plugins*` CRUD, version, `.zip` import/export, and archive/restore routes on `app`. */
export function registerPluginRoutes(app: FastifyInstance, options: PluginRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { plugins, guards } = options;

  registrar.route('GET', '/api/settings/plugins', { querystring: PluginListQuery }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, PluginPage, plugins.list(requester, toPluginListOptions(request.query)));
  });

  registrar.route(
    'POST',
    '/api/settings/plugins',
    { body: CreatePlugin, bodyLimit: MAX_PLUGIN_BODY_BYTES },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 201, PluginSaved, plugins.create(requester, request.body));
    },
  );

  registrar.route(
    'POST',
    '/api/settings/plugins/import-zip',
    { body: ImportPluginZip, bodyLimit: MAX_PLUGIN_ZIP_BODY_BYTES },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const outcome = plugins.importZip(requester, request.body);
      if ('isUpdate' in outcome) return registrar.sendJson(reply, 200, PluginZipPreview, outcome);
      return registrar.sendJson(reply, outcome.created ? 201 : 200, PluginSaved, outcome);
    },
  );

  registrar.route('GET', '/api/settings/plugins/:id', { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, PluginDetail, plugins.detail(requester, request.params.id));
  });

  registrar.route(
    'GET',
    '/api/settings/plugins/:id/versions/:version',
    { params: ByPluginVersionParams },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      return registrar.sendJson(
        reply,
        200,
        PluginVersionFiles,
        plugins.readVersion(requester, request.params.id, Number(request.params.version)),
      );
    },
  );

  registrar.route(
    'POST',
    '/api/settings/plugins/:id/versions',
    { params: ByIdParams, body: AddPluginVersion, bodyLimit: MAX_PLUGIN_BODY_BYTES },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const saved = plugins.addVersion(requester, request.params.id, request.body);
      return registrar.sendJson(reply, saved.created ? 201 : 200, PluginSaved, saved);
    },
  );

  registrar.route(
    'GET',
    '/api/settings/plugins/:id/export',
    { params: ByIdParams, querystring: ExportPluginQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const version = request.query.version === undefined ? undefined : Number(request.query.version);
      const { filename, bytes } = plugins.exportZip(requester, request.params.id, version);
      return reply
        .code(200)
        .type('application/zip')
        .header('Content-Disposition', `attachment; filename="${filename}"`)
        .send(Buffer.from(bytes));
    },
  );

  for (const action of ['archive', 'restore'] as const) {
    registrar.route(
      'POST',
      `/api/settings/plugins/:id/${action}`,
      { params: ByIdParams, body: EmptySchema, bodyLimit: SMALL_JSON_BODY_LIMIT },
      async (request, reply) => {
        const { requester } = await guards.requireWrite(request);
        return registrar.sendJson(reply, 200, PluginDetail, plugins[action](requester, request.params.id));
      },
    );
  }

  registrar.route(
    'DELETE',
    '/api/settings/plugins/:id',
    { params: ByIdParams, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      plugins.remove(requester, request.params.id);
      return reply.code(204).send();
    },
  );
}
