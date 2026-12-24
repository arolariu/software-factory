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
  const beforeSignIn = createRouteRegistrar(app);
  const { setup } = options;
  const secureCookie = options.origin.startsWith('https:');

  beforeSignIn.route('GET', '/api/setup/status', { access: 'public' }, (request, reply) => {
    const { state } = setup.status();
    let sid = readSessionId(request);
    if (state === 'unclaimed' && options.nativeSetup) {
      const session = setup.preSession(sid);
      if (session.sessionId !== undefined) {
        sid = session.sessionId;
        writeSessionCookie(reply, sid, secureCookie);
      }
      setup.grantNativeClaim(sid!);
    }
    return beforeSignIn.sendJson(reply, 200, SetupStatus, {
      state,
      pairingAvailable: state === 'unclaimed',
      paired: !!sid && setup.hasClaim(sid),
      signInAvailable: !!options.authorization,
    });
  });

  beforeSignIn.route('POST', '/api/setup/pair', { access: 'public', body: SetupPair }, (request, reply) => {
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
      resolveRequester: (sid) => identity.resolveRequester(sid),
      verifyCsrf: (sid, token) => identity.verifyCsrf(sid, token),
    });
  const registrar = createRouteRegistrar(app, guards);

  registrar.route(
    'POST',
    '/api/authorization/flows',
    { access: 'session', body: AuthorizationIntentSchema },
    async (request, reply, { sessionId }) => {
      if (
        options.nativeSetup &&
        request.body.intent === 'sign_in' &&
        setup.status().state === 'unclaimed'
      ) {
        setup.grantNativeClaim(sessionId);
      }
      return registrar.sendJson(reply, 200, FlowStart, await authorization.start(sessionId, request.body));
    },
  );

  registrar.route('GET', '/api/authorization/flows', { access: 'public' }, (request, reply) => {
    const sid = guards.readSessionId(request);
    return registrar.sendJson(reply, 200, ActiveFlow, {
      flow: sid ? authorization.active(sid) : null,
    });
  });

  registrar.route('GET', '/api/authorization/flows/:id', { access: 'session', params: FlowPath }, (request, reply, { sessionId }) =>
    registrar.sendJson(reply, 200, FlowStatus, authorization.status(sessionId, request.params.id)),
  );

  registrar.route(
    'DELETE',
    '/api/authorization/flows/:id',
    { access: 'session', params: FlowPath },
    async (request, reply, { sessionId }) => {
      authorization.cancel(sessionId, request.params.id);
      return reply.code(204).send();
    },
  );

  registrar.route(
    'POST',
    '/api/authorization/flows/:id/complete',
    { access: 'session', params: FlowPath },
    async (request, reply, { sessionId }) => {
      const completed = authorization.complete(sessionId, request.params.id);
      if (completed.sessionId !== undefined) {
        guards.setSessionCookie(reply, completed.sessionId);
      }
      if (completed.connectionId && (options.syncConnection || options.initializeArtifactBranch)) {
        const requester = await identity.resolveRequester(completed.sessionId ?? sessionId);
        if (requester) {
          options.syncConnection?.(requester, completed.connectionId);
          options.initializeArtifactBranch?.(requester, completed.connectionId);
        }
      }
      return reply.code(204).send();
    },
  );

  registrar.route('GET', '/api/settings/instance', { access: 'owner' }, (_request, reply, { requester }) =>
    registrar.sendJson(reply, 200, InstanceSettings, settings.read(requester)),
  );

  registrar.route(
    'PUT',
    '/api/settings/instance',
    { access: 'owner', body: UpdateInstanceSettings },
    (request, reply, { requester }) =>
      registrar.sendJson(reply, 200, InstanceSettings, settings.update(requester, request.body)),
  );

  registrar.route(
    'DELETE',
    '/api/connections/:id/authorization',
    { access: 'owner', params: ByIdParams },
    async (request, reply, { requester }) => {
      disconnectRepository(request.params.id, requester);
      return reply.code(204).send();
    },
  );
}
