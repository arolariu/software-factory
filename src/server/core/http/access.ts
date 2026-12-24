import type { FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { NO_STORE_CACHE_CONTROL } from './constants.js';
import type { AuthenticatedSession, HttpSessionGuards } from './guards.js';
import { sendProblem } from './problems.js';

/** HTTP methods that the factory's routes use. */
export type RouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Who may call a route: anyone, a browser with a session, or the signed-in owner. */
export type RouteAccess = 'public' | 'session' | 'owner';

/** What a handler learns about its caller. */
export type RouteCaller<A extends RouteAccess> =
  A extends 'owner' ? AuthenticatedSession : A extends 'session' ? Pick<AuthenticatedSession, 'sessionId'> : undefined;

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: RouteAccess;
  }
}

interface AccessOptions {
  readonly config: { readonly access: RouteAccess };
  readonly onRequest: onRequestAsyncHookHandler;
  readonly errorHandler: typeof sendProblem;
}

const callers = new WeakMap<FastifyRequest, RouteCaller<RouteAccess>>();

/**
 * Route options that record who may call a route, and check it before the body is read. Every method but `GET` also
 * needs the right origin and CSRF token. For a route that is added without the route builder, spread them into its options.
 */
export function routeAccess(access: 'public', method: RouteMethod): AccessOptions;
export function routeAccess(access: RouteAccess, method: RouteMethod, guards: HttpSessionGuards): AccessOptions;
export function routeAccess(access: RouteAccess, method: RouteMethod, guards?: HttpSessionGuards): AccessOptions {
  return {
    config: { access },
    errorHandler: sendProblem,
    async onRequest(request, reply) {
      // A refused request never gets to the handler, so its reply needs these from here.
      reply.header('Cache-Control', NO_STORE_CACHE_CONTROL).header('X-Content-Type-Options', 'nosniff');
      if (access === 'public') return;
      const isRead = method === 'GET';
      callers.set(request, access === 'owner'
        ? await (isRead ? guards!.requireRead(request) : guards!.requireWrite(request))
        : { sessionId: isRead ? guards!.requireSession(request) : await guards!.requireCsrf(request) });
    },
  };
}

/** Who called, as {@link routeAccess} found out. */
export function callerOf<A extends RouteAccess>(request: FastifyRequest): RouteCaller<A> {
  return callers.get(request) as RouteCaller<A>;
}
