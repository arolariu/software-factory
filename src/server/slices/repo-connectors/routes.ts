import type { FastifyInstance } from 'fastify';
import Type from 'typebox';
import { EmptySchema, id, strictObject } from '../../../shared/core/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import { InspectLocal, LocalInspection, LocalSelections } from '../../../shared/slices/repo-connectors/local-git.js';
import type { HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import type { createLocalSelections } from './local-git/selection.js';

export function registerLocalGitRoutes(app: FastifyInstance, options: {
  guards: HttpSessionGuards;
  assertOwner(requester: Requester): void;
  selections: ReturnType<typeof createLocalSelections>;
  native: boolean;
}) {
  const { guards, selections, native, assertOwner } = options;
  const { route, sendJson } = createRouteRegistrar(app);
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
