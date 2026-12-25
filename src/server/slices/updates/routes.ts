import type { FastifyInstance } from 'fastify';
import { UpdateSchema } from '../../../shared/slices/updates/schemas.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import { UPDATES_CHECK_ROUTE_PATH, UPDATES_ROUTE_PATH } from './constants.js';
import type { UpdatesPort } from './module.js';

/** Options for registering the `updates` HTTP routes. */
interface UpdatesRoutesOptions {
  readonly updates: UpdatesPort;
  /** The portal's guards. */
  readonly guards: HttpSessionGuards;
}

/**
 * Registers `GET /api/updates`, which answers what is known without asking GitHub, and `POST /api/updates/check`,
 * which asks now. Both are for the owner.
 */
export function registerUpdatesRoutes(app: FastifyInstance, options: UpdatesRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app, options.guards);

  registrar.route('GET', UPDATES_ROUTE_PATH, { access: 'owner' }, (_request, reply) =>
    registrar.sendJson(reply, 200, UpdateSchema, options.updates.read()),
  );

  registrar.route('POST', UPDATES_CHECK_ROUTE_PATH, { access: 'owner' }, async (_request, reply) =>
    registrar.sendJson(reply, 200, UpdateSchema, await options.updates.checkNow()),
  );
}
