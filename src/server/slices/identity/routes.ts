import cookiePlugin from '@fastify/cookie';
import type { FastifyInstance } from 'fastify';
import { ByIdParams, EmptySchema } from '../../../shared/core/schemas.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  AuthorizationIntentSchema,
  AuthorizationStartedResponse,
  CallbackQuery,
  CopilotAccountsResponse,
  CopilotCatalogResponse,
  CopilotDefaultRequest,
  CsrfResponse,
  GitHubHostsResponse,
  MeResponse,
  ProviderPathParams,
} from '../../../shared/slices/identity/schemas.js';
import type { HttpSessionGuards } from '../../core/http/guards.js';
import { isPortalPath } from '../../core/http/navigation.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import type { SseSessionRegistry } from '../../core/http/sse-registry.js';
import type { IdentityPort } from './types.js';

/** Options configuring HTTP route registration for the `identity` vertical slice. */
export interface IdentityRoutesOptions {
  /** Identity domain port, or `undefined` when the portal is unconfigured (`503 TEMPORARILY_UNAVAILABLE`). */
  readonly identity?: IdentityPort | undefined;
  /** Session cookie, principal, and Origin/CSRF guards bound to the portal origin. */
  readonly guards: HttpSessionGuards;
  /** Shared SSE session registry drained for the logged-out `sessionId` on `POST /api/auth/logout`. */
  readonly sseRegistry: SseSessionRegistry;
  /** Optional anonymous pre-session CSRF issuer used during unclaimed management setup. */
  readonly preSession?:
    | ((sessionId: string | undefined) => MaybePromise<{ csrfToken: string; sessionId?: string }>)
    | undefined;
  /** Optional fire-and-forget callback invoked after an OAuth callback connects or reconnects a repository. */
  readonly onRepositoryConnected?:
    | ((requester: Requester, connectionId: string) => MaybePromise<void>)
    | undefined;
}

const registeredCookieApps = new WeakSet<FastifyInstance>();

function ensureCookiePlugin(app: FastifyInstance): void {
  if (!registeredCookieApps.has(app) && !app.hasReplyDecorator('setCookie')) {
    registeredCookieApps.add(app);
    app.register(cookiePlugin);
  }
}

/**
 * Registers `/api/auth/*`, `/auth/:provider/callback`, `/api/me`, and `/api/copilot/accounts*`
 * routes on `app`, closing active session SSE streams and clearing `factory_session` on logout.
 */
export function registerIdentityRoutes(app: FastifyInstance, options: IdentityRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { guards, sseRegistry } = options;

  function requireIdentity(): IdentityPort {
    if (!options.identity) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return options.identity;
  }

  registrar.route('GET', '/api/auth/csrf', {}, async (request, reply) => {
    const issueCsrf = options.preSession ?? requireIdentity().csrf;
    const csrf = await issueCsrf(guards.readSessionId(request));
    if (csrf.sessionId !== undefined) guards.setSessionCookie(reply, csrf.sessionId);
    return registrar.sendJson(reply, 200, CsrfResponse, { csrfToken: csrf.csrfToken });
  });

  registrar.route('GET', '/api/auth/github/hosts', {}, async (_request, reply) =>
    registrar.sendJson(reply, 200, GitHubHostsResponse, {
      items: await requireIdentity().githubHosts(),
    }),
  );

  registrar.route(
    'POST',
    '/api/auth/:provider/start',
    { params: ProviderPathParams, body: AuthorizationIntentSchema },
    async (request, reply) => {
      const identity = requireIdentity();
      const { provider } = request.params;
      const intent = request.body;
      if (
        provider === 'azure-devops' &&
        (intent.intent === 'sign_in' ||
          intent.intent === 'link_copilot' ||
          intent.intent === 'reconnect_copilot')
      ) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      const sessionId = await guards.requireCsrf(request);
      const principal =
        intent.intent === 'sign_in'
          ? await guards.optionalRequester(request)
          : (await guards.requireRead(request)).requester;
      if (
        'hostId' in intent &&
        !(await identity.githubHosts()).some(({ id }) => id === intent.hostId)
      ) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      return registrar.sendJson(
        reply,
        200,
        AuthorizationStartedResponse,
        await identity.beginAuthorization(provider, intent, sessionId, principal),
      );
    },
  );

  registrar.route(
    'GET',
    '/auth/:provider/callback',
    { params: ProviderPathParams, querystring: CallbackQuery },
    async (request, reply) => {
      const sessionId = guards.requireSession(request);
      const identity = requireIdentity();
      const result = await identity.completeAuthorization(request.params.provider, sessionId, {
        state: request.query.state,
        code: request.query.code ?? null,
      });
      const target = result.redirectTo;
      if (!isPortalPath(target)) throw new ApiFailure('INTERNAL_ERROR');
      if (result.sessionId !== undefined) guards.setSessionCookie(reply, result.sessionId);
      if (result.connectionId && options.onRepositoryConnected) {
        const principal = await identity.resolveRequester(result.sessionId ?? sessionId);
        if (principal) {
          void Promise.resolve(
            options.onRepositoryConnected(principal, result.connectionId),
          ).catch(() => {});
        }
      }
      return reply.redirect(target, 303);
    },
  );

  registrar.route('POST', '/api/auth/logout', { body: EmptySchema }, async (request, reply) => {
    const { requester, sessionId } = await guards.requireWrite(request);
    await requireIdentity().logout(requester, sessionId);
    sseRegistry.closeForSession(sessionId);
    guards.clearSessionCookie(reply);
    return reply.code(204).send();
  });

  registrar.route('GET', '/api/me', {}, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, MeResponse, await requireIdentity().me(requester));
  });

  registrar.route('GET', '/api/copilot/accounts', {}, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(
      reply,
      200,
      CopilotAccountsResponse,
      await requireIdentity().copilotAccounts(requester),
    );
  });

  registrar.route(
    'PUT',
    '/api/copilot/accounts/default',
    { body: CopilotDefaultRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      await requireIdentity().setDefaultCopilotAccount(requester, request.body.accountId);
      return reply.code(204).send();
    },
  );

  registrar.route(
    'POST',
    '/api/copilot/accounts/:id/catalog',
    { params: ByIdParams, body: EmptySchema },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const catalog = requireIdentity().copilotCatalog;
      if (!catalog) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        CopilotCatalogResponse,
        await catalog(requester, request.params.id),
      );
    },
  );
}
