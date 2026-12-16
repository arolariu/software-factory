import type { FastifyInstance } from 'fastify';
import { DefaultLoadouts, LoadoutPreview } from '../../../shared/slices/loadouts/schemas.js';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import type { LoadoutStore } from './default-store.js';

/** Route registration options for {@link registerLoadoutRoutes}. */
export interface LoadoutRoutesOptions {
  /** Per-requester default loadout store backing `/api/copilot/default-loadouts*`. */
  readonly loadouts: LoadoutStore;
  /** Unified session and Origin/CSRF request guards. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
}

/**
 * Registers `/api/copilot/default-loadouts` (`GET`, `PUT`) and
 * `GET /api/copilot/default-loadouts/preview` on `app` (Ruling P5 HTTP wire parity).
 */
export function registerLoadoutRoutes(app: FastifyInstance, options: LoadoutRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { loadouts, guards } = options;

  registrar.route('GET', '/api/copilot/default-loadouts', {}, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, DefaultLoadouts, loadouts.read(requester));
  });

  registrar.route(
    'PUT',
    '/api/copilot/default-loadouts',
    { body: DefaultLoadouts, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(reply, 200, DefaultLoadouts, loadouts.update(requester, request.body));
    },
  );

  registrar.route('GET', '/api/copilot/default-loadouts/preview', {}, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, LoadoutPreview, loadouts.preview(requester));
  });
}
