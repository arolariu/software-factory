import type { FastifyInstance } from 'fastify';
import Type from 'typebox';
import { EmptySchema, id, strictObject } from '../../../shared/core/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import { InspectLocal, LocalConnect, LocalConnectionResult, LocalInspection, LocalSelections } from '../../../shared/slices/repo-connectors/local-git.js';
import type { HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import type { LocalGitConnector } from './local-git/connector.js';

export function registerLocalGitRoutes(app: FastifyInstance, options: {
  guards: HttpSessionGuards;
  assertOwner(requester: Requester): void;
  localGit: LocalGitConnector;
  syncConnection?: ((requester: Requester, connectionId: string) => void) | undefined;
  native: boolean;
}) {
  const { guards, localGit, native, assertOwner } = options;
  const { selections } = localGit;
  const { route, sendJson } = createRouteRegistrar(app);
  route('GET', '/api/connectors/local/attachments/:repo/:commit/:blob/:file', {
    params: strictObject({
      repo: Type.String({ pattern: '^[a-f0-9-]{36}$' }),
      commit: Type.String({ pattern: '^[a-f0-9]{40}$' }), blob: Type.String({ pattern: '^[a-f0-9]{40}$' }),
      file: Type.String({ pattern: '^[a-f0-9]{64}\\.(png|jpg|jpeg|gif|webp)$' }),
    }),
  }, async (req, reply) => {
    const { requester } = await guards.requireRead(req);
    assertOwner(requester);
    const { repo, commit, blob, file } = req.params;
    const { bytes, mime } = await localGit.image(requester, repo, commit, blob, file);
    return reply.type(mime).header('X-Content-Type-Options', 'nosniff').header('Cross-Origin-Resource-Policy', 'same-origin').send(bytes);
  });
  route('GET', '/api/connectors/local/selections', {}, async (req, reply) => {
    const { requester } = await guards.requireRead(req);
    assertOwner(requester);
    return sendJson(reply, 200, LocalSelections, { native, items: selections.list(requester.id) });
  });
  route('POST', '/api/connectors/local/inspect', { body: InspectLocal }, async (req, reply) => {
    const { requester } = await guards.requireWrite(req);
    assertOwner(requester);
    const { preview } = await selections.resolve(requester.id, req.body);
    return sendJson(reply, 200, LocalInspection, preview);
  });
  route('POST', '/api/connectors/local/connect', { body: LocalConnect }, async (req, reply) => {
    const { requester } = await guards.requireWrite(req);
    assertOwner(requester);
    const connected = await localGit.connectLocal(requester, req.body);
    options.syncConnection?.(requester, connected.connectionId);
    return sendJson(reply, 200, LocalConnectionResult, connected);
  });
  if (!native) return;
  route('POST', '/api/connectors/local/pick', { body: EmptySchema }, async (req, reply) => {
    const { requester } = await guards.requireWrite(req);
    assertOwner(requester);
    return reply.code(204).send();
  });
  route('POST', '/api/connectors/local/selected', {
    body: strictObject({ directory: Type.String({ minLength: 1, maxLength: 32767 }) }),
  }, async (req, reply) => {
    if (req.headers['x-factory-native-selection'] !== '1') throw new ApiFailure('NOT_FOUND');
    const { requester } = await guards.requireWrite(req);
    assertOwner(requester);
    const selectionId = await selections.stageLocalSelection(requester.id, req.body.directory);
    return sendJson(reply, 200, strictObject({ selectionId: id }), { selectionId });
  });
}
