import type { FastifyInstance } from 'fastify';
import Type from 'typebox';
import { ByIdParams, EmptySchema, id, strictObject } from '../../../shared/core/schemas.js';
import { GitHubCacheStatus } from '../../../shared/slices/repositories/schemas.js';
import type { createGitHubCache } from './github-cache.js';
import type { Requester } from '../../../shared/core/types.js';
import { InspectLocal, LocalConnect, LocalConnectionResult, LocalInspection, LocalSelections } from '../../../shared/slices/repo-connectors/local-git.js';
import type { HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import type { LocalGitConnector } from './local-git/connector.js';

export function registerGitHubCacheRoutes(app: FastifyInstance, guards: HttpSessionGuards, cache: ReturnType<typeof createGitHubCache>) {
  const { route, sendJson } = createRouteRegistrar(app, guards);
  const url = '/api/connections/:id/github-cache';
  const options = { access: 'owner' as const, params: ByIdParams };
  route('GET', url, options, async (req, reply, { requester }) =>
    sendJson(reply, 200, GitHubCacheStatus, cache.status(requester, req.params.id)));
  route('POST', url, { ...options, body: Type.Pick(GitHubCacheStatus, ['generation']) }, async (req, reply, { requester }) => {
    const id = req.params.id;
    if (cache.status(requester, id).generation !== req.body.generation) throw new ApiFailure('ACTION_UNAVAILABLE');
    void cache.prepare(requester, id).catch(() => {}); // Failure is logged and exposed by the connector.
    return sendJson(reply, 202, GitHubCacheStatus, cache.status(requester, id));
  });
}

export function registerLocalGitRoutes(app: FastifyInstance, options: {
  guards: HttpSessionGuards;
  assertOwner(requester: Requester): void;
  localGit: LocalGitConnector;
  syncConnection?: ((requester: Requester, connectionId: string) => void) | undefined;
  native: boolean;
}) {
  const { localGit, native, assertOwner } = options;
  const { selections } = localGit;
  const { route, sendJson } = createRouteRegistrar(app, options.guards);
  route('GET', '/api/connectors/local/attachments/:repo/:commit/:blob/:file', {
    access: 'owner',
    params: strictObject({
      repo: Type.String({ pattern: '^[a-f0-9-]{36}$' }),
      commit: Type.String({ pattern: '^[a-f0-9]{40}$' }), blob: Type.String({ pattern: '^[a-f0-9]{40}$' }),
      file: Type.String({ pattern: '^[a-f0-9]{64}\\.(png|jpg|jpeg|gif|webp)$' }),
    }),
  }, async (req, reply, { requester }) => {
    assertOwner(requester);
    const { repo, commit, blob, file } = req.params;
    const { bytes, mime } = await localGit.image(requester, repo, commit, blob, file);
    return reply.type(mime).header('Cross-Origin-Resource-Policy', 'same-origin').send(bytes);
  });
  route('GET', '/api/connectors/local/selections', { access: 'owner' }, async (_req, reply, { requester }) => {
    assertOwner(requester);
    return sendJson(reply, 200, LocalSelections, { native, items: selections.list(requester.id) });
  });
  route('POST', '/api/connectors/local/inspect', { access: 'owner', body: InspectLocal }, async (req, reply, { requester }) => {
    assertOwner(requester);
    const { preview } = await selections.resolve(requester.id, req.body);
    return sendJson(reply, 200, LocalInspection, preview);
  });
  route('POST', '/api/connectors/local/connect', { access: 'owner', body: LocalConnect }, async (req, reply, { requester }) => {
    assertOwner(requester);
    const connected = await localGit.connectLocal(requester, req.body);
    options.syncConnection?.(requester, connected.connectionId);
    return sendJson(reply, 200, LocalConnectionResult, connected);
  });
  if (!native) return;
  route('POST', '/api/connectors/local/pick', { access: 'owner', body: EmptySchema }, async (_req, reply, { requester }) => {
    assertOwner(requester);
    return reply.code(204).send();
  });
  route('POST', '/api/connectors/local/selected', {
    access: 'owner',
    body: strictObject({ directory: Type.String({ minLength: 1, maxLength: 32767 }) }),
  }, async (req, reply, { requester }) => {
    if (req.headers['x-factory-native-selection'] !== '1') throw new ApiFailure('NOT_FOUND');
    assertOwner(requester);
    const selectionId = await selections.stageLocalSelection(requester.id, req.body.directory);
    return sendJson(reply, 200, strictObject({ selectionId: id }), { selectionId });
  });
}
