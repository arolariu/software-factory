import type { FastifyInstance, FastifyRequest, onRequestAsyncHookHandler, preHandlerAsyncHookHandler } from 'fastify';
import { NO_STORE_CACHE_CONTROL } from './constants.js';
import type { AuthenticatedSession, HttpSessionGuards } from './guards.js';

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
  readonly preHandler: preHandlerAsyncHookHandler;
}

interface ListedRoute {
  readonly method: string;
  readonly url: string;
  readonly access: RouteAccess;
}

const callers = new WeakMap<FastifyRequest, RouteCaller<RouteAccess>>();
const routes = new WeakMap<FastifyInstance, ListedRoute[]>();

/** Node reads the rest of a refused body and throws it away. This stops it at the route's limit, or a stranger could send forever. */
function limitRest({ raw, routeOptions }: FastifyRequest): void {
  let left = routeOptions.bodyLimit ?? 0;
  raw.on('data', (chunk: Buffer) => {
    left -= chunk.length;
    if (left < 0) raw.destroy();
  });
}

/**
 * Route options that record who may call a route, and check it before the body is read. At the `session` and `owner`
 * level, a change also needs the right origin and CSRF token. For a route that is added without the route builder,
 * spread them into its options, and give it an `errorHandler` that turns the refusal into a reply.
 */
export function routeAccess(access: 'public'): AccessOptions;
export function routeAccess(access: RouteAccess, guards: HttpSessionGuards): AccessOptions;
export function routeAccess(access: RouteAccess, guards?: HttpSessionGuards): AccessOptions {
  const isRead = ({ method }: FastifyRequest) => method === 'GET' || method === 'HEAD';

  async function check(request: FastifyRequest): Promise<void> {
    if (access === 'public') return;
    callers.set(request, access === 'owner'
      ? await (isRead(request) ? guards!.requireRead(request) : guards!.requireWrite(request))
      : { sessionId: isRead(request) ? guards!.requireSession(request) : await guards!.requireCsrf(request) });
  }

  return {
    config: { access },
    async onRequest(request, reply) {
      // A refused request never gets to the handler, so its reply needs these from here.
      reply.header('Cache-Control', NO_STORE_CACHE_CONTROL).header('X-Content-Type-Options', 'nosniff');
      try {
        await check(request);
      } catch (refusal) {
        limitRest(request);
        throw refusal;
      }
    },
    // The body can arrive long after the first check, for example once the owner has signed out.
    async preHandler(request) {
      if (!isRead(request)) await check(request);
    },
  };
}

/** Who called, as {@link routeAccess} found out. */
export function callerOf<A extends RouteAccess>(request: FastifyRequest): RouteCaller<A> {
  return callers.get(request) as RouteCaller<A>;
}

/** Makes `app` refuse every route that doesn't say who may call it, so it never starts with one. Call it before adding routes. */
export function requireRouteAccess(app: FastifyInstance): void {
  const listed: ListedRoute[] = [];
  routes.set(app, listed);
  app.addHook('onRoute', ({ method: methods, url, config }) => {
    // The plugin that serves the portal's files adds this route itself.
    const access = url === '/assets/*' ? 'public' : config?.access;
    for (const method of [methods].flat()) {
      if (!access) throw new Error(`${method} ${url} doesn't say who may call it. Give it an access level.`);
      listed.push({ method, url, access });
    }
  });
}

/** Every route of an app that {@link requireRouteAccess} watches, for the test that calls them all. */
export function listRoutes(app: FastifyInstance): readonly ListedRoute[] {
  return routes.get(app) ?? [];
}
