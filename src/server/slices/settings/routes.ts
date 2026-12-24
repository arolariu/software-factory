import type { FastifyInstance } from 'fastify';
import { ByIdParams } from '../../../shared/core/schemas.js';
import { AuthorizationIntentSchema } from '../../../shared/slices/identity/schemas.js';
import {
  ActiveFlow,
  FlowPath,
  FlowStart,
  FlowStatus,
  InstanceSettings,
  SetupPair,
  SetupStatus,
  UpdateInstanceSettings,
} from '../../../shared/slices/settings/schemas.js';
import { CSRF_HEADER_NAME } from '../../core/http/constants.js';
import {
  createSessionGuards,
  ensureCookiePlugin,
  readSessionId,
  writeSessionCookie,
} from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import type { SettingsRoutesOptions } from './types.js';

/**
 * Registers `/api/setup/status`, `/api/setup/pair`, `/api/authorization/flows*`,
 * `/api/settings/instance`, and `/api/connections/:id/authorization` on `app`.
 */
export function registerSettingsRoutes(app: FastifyInstance, options: SettingsRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { setup } = options;
  const secureCookie = options.origin.startsWith('https:');

  registrar.route('GET', '/api/setup/status', {}, (request, reply) => {
    const { state } = setup.status();
    let sid = readSessionId(request);
    if (state === 'unclaimed' && options.nativeSetup) {
      const session = setup.preSession(sid);
      if (session.sessionId !== undefined) {
        sid = session.sessionId;
        writeSessionCookie(reply, sid, secureCookie, options.cookieMaxAge);
      }
      setup.grantNativeClaim(sid!);
    }
    return registrar.sendJson(reply, 200, SetupStatus, {
      state,
      pairingAvailable: state === 'unclaimed',
      paired: !!sid && setup.hasClaim(sid),
      signInAvailable: !!options.authorization,
    });
  });

  registrar.route('POST', '/api/setup/pair', { body: SetupPair }, (request, reply) => {
    const session = readSessionId(request);
    const csrf = request.headers[CSRF_HEADER_NAME];
    if (
      request.headers.origin !== options.origin ||
      !session ||
      typeof csrf !== 'string' ||
      !setup.validateAnonymous(session, csrf)
    ) {
      throw new ApiFailure('CSRF_INVALID');
    }
    setup.pair(session, request.body.code);
    return reply.code(204).send();
  });

  const { authorization, identity, settings, disconnectRepository } = options;
  if (!authorization || !identity || !settings || !disconnectRepository) return;

  const guards =
    options.guards ??
    createSessionGuards({
      origin: options.origin,
      cookieMaxAge: options.cookieMaxAge,
      resolveRequester: (sid) => identity.resolveRequester(sid),
      verifyCsrf: (sid, token) => identity.verifyCsrf(sid, token),
    });

  registrar.route(
    'POST',
    '/api/authorization/flows',
    { body: AuthorizationIntentSchema },
    async (request, reply) => {
      const sid = await guards.requireCsrf(request);
      if (
        options.nativeSetup &&
        request.body.intent === 'sign_in' &&
        setup.status().state === 'unclaimed'
      ) {
        setup.grantNativeClaim(sid);
      }
      return registrar.sendJson(reply, 200, FlowStart, await authorization.start(sid, request.body));
    },
  );

  registrar.route('GET', '/api/authorization/flows', {}, (request, reply) => {
    const sid = guards.readSessionId(request);
    return registrar.sendJson(reply, 200, ActiveFlow, {
      flow: sid ? authorization.active(sid) : null,
    });
  });

  registrar.route('GET', '/api/authorization/flows/:id', { params: FlowPath }, (request, reply) =>
    registrar.sendJson(
      reply,
      200,
      FlowStatus,
      authorization.status(guards.requireSession(request), request.params.id),
    ),
  );

  registrar.route(
    'DELETE',
    '/api/authorization/flows/:id',
    { params: FlowPath },
    async (request, reply) => {
      authorization.cancel(await guards.requireCsrf(request), request.params.id);
      return reply.code(204).send();
    },
  );

  registrar.route(
    'POST',
    '/api/authorization/flows/:id/complete',
    { params: FlowPath },
    async (request, reply) => {
      const sid = await guards.requireCsrf(request);
      const completed = authorization.complete(sid, request.params.id);
      if (completed.sessionId !== undefined) {
        guards.setSessionCookie(reply, completed.sessionId);
      }
      if (completed.connectionId && (options.syncConnection || options.initializeArtifactBranch)) {
        const requester = await identity.resolveRequester(completed.sessionId ?? sid);
        if (requester) {
          options.syncConnection?.(requester, completed.connectionId);
          options.initializeArtifactBranch?.(requester, completed.connectionId);
        }
      }
      return reply.code(204).send();
    },
  );

  registrar.route('GET', '/api/settings/instance', {}, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, InstanceSettings, settings.read(requester));
  });

  registrar.route(
    'PUT',
    '/api/settings/instance',
    { body: UpdateInstanceSettings },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        200,
        InstanceSettings,
        settings.update(requester, request.body),
      );
    },
  );

  registrar.route(
    'DELETE',
    '/api/connections/:id/authorization',
    { params: ByIdParams },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      disconnectRepository(request.params.id, requester);
      return reply.code(204).send();
    },
  );
}
