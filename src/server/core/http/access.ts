import type { FastifyInstance, FastifyRequest } from 'fastify';
import { NO_STORE_CACHE_CONTROL } from './constants.js';
import type { AuthenticatedSession, HttpSessionGuards } from './guards.js';

/**
 * Who may call a route: anyone, a browser with a session cookie, or the signed-in owner. That the session of the cookie
 * exists is only certain at the `owner` level and before a change.
 */
export type RouteAccess = 'public' | 'session' | 'owner';

/** What a handler learns about its caller. */
export type RouteCaller<A extends RouteAccess> =
  A extends 'owner' ? AuthenticatedSession : A extends 'session' ? Pick<AuthenticatedSession, 'sessionId'> : undefined;

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Who may call the route. */
    access?: RouteAccess;
  }
}

interface ListedRoute {
  readonly method: string;
  readonly url: string;
  readonly access: RouteAccess;
}

interface GuardedApp {
  readonly guards: HttpSessionGuards | undefined;
  readonly routes: ListedRoute[];
}

const callers = new WeakMap<FastifyRequest, RouteCaller<RouteAccess>>();
const guardedApps = new WeakMap<FastifyInstance, GuardedApp>();

const isRead = ({ method }: FastifyRequest) => method === 'GET' || method === 'HEAD';

/** Finds out who called, and refuses a caller that the level doesn't allow. A change also needs the right origin and CSRF token. */
async function checkCaller(request: FastifyRequest, access: RouteAccess, guards: HttpSessionGuards): Promise<void> {
  callers.set(request, access === 'owner'
    ? await (isRead(request) ? guards.requireRead(request) : guards.requireWrite(request))
    : { sessionId: isRead(request) ? guards.requireSession(request) : await guards.requireCsrf(request) });
}

/**
 * Makes `app` check who calls its routes, by the level that each names in its `config`. It refuses a route without a
 * level, so it never starts with one. Call this before adding routes. A route that is added without the route builder also
 * needs an `errorHandler` that turns a refusal into a reply.
 *
 * It can't see a plugin that answers from a hook or a not-found handler of its own.
 */
export function guardRoutes(app: FastifyInstance, guards?: HttpSessionGuards): void {
  const known = guardedApps.get(app);
  if (known) {
    if (known.guards !== guards) throw new Error('This app already has other guards.');
    return;
  }
  const routes: ListedRoute[] = [];
  guardedApps.set(app, { guards, routes });
  app.addHook('onRoute', (route) => {
    // The plugin that serves the portal's files adds this route itself, and sets its own caching.
    const isFile = route.url === '/assets/*';
    const access = isFile ? 'public' : route.config?.access;
    for (const method of [route.method].flat()) {
      const name = `${method} ${route.url}`;
      if (!access) throw new Error(`${name} doesn't say who may call it. Give it an access level.`);
      if (access !== 'public' && !guards) throw new Error(`${name} needs session guards.`);
      routes.push({ method, url: route.url, access });
    }
    if (isFile) return;
    route.onRequest = [async (request, reply) => {
      // For refusals, which never get to the handler, and for handlers that don't set it themselves.
      reply.header('Cache-Control', NO_STORE_CACHE_CONTROL);
      if (access !== 'public') await checkCaller(request, access!, guards!);
    }, ...[route.onRequest ?? []].flat()];
    if (access === 'public') return;
    route.preHandler = [async (request) => {
      // The body can arrive long after the first check, for example once the owner has signed out.
      if (!isRead(request)) await checkCaller(request, access!, guards!);
    }, ...[route.preHandler ?? []].flat()];
  });
}

/** Who called, as {@link guardRoutes} found out. */
export function callerOf<A extends RouteAccess>(request: FastifyRequest): RouteCaller<A> {
  return callers.get(request) as RouteCaller<A>;
}

/** Every route of an app that {@link guardRoutes} watches, for the test that calls them all. */
export function listRoutes(app: FastifyInstance): readonly ListedRoute[] {
  return guardedApps.get(app)?.routes ?? [];
}
