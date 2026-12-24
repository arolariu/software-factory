import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Static, TSchema } from 'typebox';
import Compile from 'typebox/compile';
import { EmptySchema } from '../../../shared/core/schemas.js';
import type { MaybePromise } from '../../../shared/core/types.js';
import { callerOf, routeAccess, type RouteAccess, type RouteCaller } from './access.js';
import { ACCEPTED_HTTP_STATUS, JSON_CONTENT_TYPE, NO_STORE_CACHE_CONTROL, OWNER_BODY_LIMIT } from './constants.js';
import type { HttpSessionGuards } from './guards.js';
import { ApiFailure, sendProblem } from './problems.js';

/** HTTP methods that the factory's routes use. */
type RouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const compiledSchemas = new WeakMap<TSchema, { Check(value: unknown): boolean }>();

function checkSchema(schema: TSchema, value: unknown): boolean {
  let validator = compiledSchemas.get(schema);
  if (validator === undefined) {
    validator = Compile(schema);
    compiledSchemas.set(schema, validator);
  }
  return validator.Check(value);
}

/** Fastify request typed from TypeBox `params`, `querystring`, and `body` schemas. */
type TypedFastifyRequest<
  P extends TSchema = typeof EmptySchema,
  Q extends TSchema = typeof EmptySchema,
  B extends TSchema = typeof EmptySchema,
> = FastifyRequest<{ Params: Static<P>; Querystring: Static<Q>; Body: Static<B> }>;

/** Access level, schemas and payload limit of a single route registered via {@link RouteRegistrar.route}. */
interface RouteParts<
  P extends TSchema = typeof EmptySchema,
  Q extends TSchema = typeof EmptySchema,
  B extends TSchema = typeof EmptySchema,
  A extends RouteAccess = 'public',
> {
  /** Who may call the route. Checked before the body is read. */
  readonly access: A;
  /** Optional TypeBox route-parameter schema (`request.params`). */
  readonly params?: P | undefined;
  /** Optional TypeBox query-string schema (`request.query`); defaults to closed {@link EmptySchema}. */
  readonly querystring?: Q | undefined;
  /** Optional TypeBox request-body schema (`request.body`). */
  readonly body?: B | undefined;
  /** When `true` (or when `body === EmptySchema`), coerces an omitted `undefined` body to `{}` before validation. */
  readonly optionalBody?: boolean | undefined;
  /** The largest body in bytes. Without it, the owner may send {@link OWNER_BODY_LIMIT}, and anyone else what the app allows. */
  readonly bodyLimit?: number | undefined;
}

/** Route handler signature receiving a TypeBox-validated request, the Fastify reply and who called. */
type RouteHandler<
  P extends TSchema = typeof EmptySchema,
  Q extends TSchema = typeof EmptySchema,
  B extends TSchema = typeof EmptySchema,
  A extends RouteAccess = 'public',
> = (request: TypedFastifyRequest<P, Q, B>, reply: FastifyReply, caller: RouteCaller<A>) => MaybePromise<unknown>;

/** Typed Fastify route registrar enforcing `no-store` caching, TypeBox output checks, and RFC 9457 problem replies. */
export interface RouteRegistrar {
  /**
   * Registers a Fastify route with an access level, closed default querystring validation, `exposeHeadRoute: false`
   * on `GET`, optional `{}` body `preValidation`, `Cache-Control: no-store`, and problem replies for errors.
   */
  route<
    P extends TSchema = typeof EmptySchema,
    Q extends TSchema = typeof EmptySchema,
    B extends TSchema = typeof EmptySchema,
    A extends RouteAccess = 'public',
  >(
    method: RouteMethod,
    url: string,
    parts: RouteParts<P, Q, B, A>,
    handler: RouteHandler<P, Q, B, A>,
  ): void;
  /** Validates `output` against `schema` (`500 INTERNAL_ERROR` on mismatch) and sends JSON with `Cache-Control: no-store`. */
  sendJson<S extends TSchema>(reply: FastifyReply, status: number, schema: S, output: Static<S>): FastifyReply;
  /** Validates `output` against `schema` and sends `202 Accepted` with `Location` and `Cache-Control: no-store`. */
  sendAccepted<S extends TSchema>(reply: FastifyReply, location: string, schema: S, output: Static<S>): FastifyReply;
}

/**
 * Validates `output` against `schema` (throwing `ApiFailure('INTERNAL_ERROR')` on mismatch)
 * and sends it with `Cache-Control: no-store` and HTTP `status`.
 */
export function sendJson<S extends TSchema>(
  reply: FastifyReply,
  status: number,
  schema: S,
  output: Static<S>,
): FastifyReply {
  if (!checkSchema(schema, output)) throw new ApiFailure('INTERNAL_ERROR');
  reply.header('Cache-Control', NO_STORE_CACHE_CONTROL).code(status);
  if (output === null) {
    return reply.type(JSON_CONTENT_TYPE).send('null');
  }
  return reply.send(output);
}

/**
 * Validates `output` against `schema` (throwing `ApiFailure('INTERNAL_ERROR')` on mismatch)
 * and sends an HTTP `202 Accepted` receipt with `Location` and `Cache-Control: no-store`.
 */
export function sendAccepted<S extends TSchema>(
  reply: FastifyReply,
  location: string,
  schema: S,
  output: Static<S>,
): FastifyReply {
  if (!checkSchema(schema, output)) throw new ApiFailure('INTERNAL_ERROR');
  return reply
    .header('Cache-Control', NO_STORE_CACHE_CONTROL)
    .header('Location', location)
    .code(ACCEPTED_HTTP_STATUS)
    .send(output);
}

const emptyBodySchema: TSchema = EmptySchema;

/** Creates a {@link RouteRegistrar} bound to `app`. Only public routes work without `guards`. */
export function createRouteRegistrar(app: FastifyInstance, guards?: HttpSessionGuards): RouteRegistrar {
  function accessOptions(access: RouteAccess, method: RouteMethod, url: string) {
    if (access === 'public') return routeAccess(access);
    if (!guards) throw new Error(`${method} ${url} needs session guards.`);
    return routeAccess(access, guards);
  }

  function route<
    P extends TSchema = typeof EmptySchema,
    Q extends TSchema = typeof EmptySchema,
    B extends TSchema = typeof EmptySchema,
    A extends RouteAccess = 'public',
  >(
    method: RouteMethod,
    url: string,
    parts: RouteParts<P, Q, B, A>,
    handler: RouteHandler<P, Q, B, A>,
  ): void {
    const { access, params, querystring, body, optionalBody, bodyLimit = access === 'owner' ? OWNER_BODY_LIMIT : undefined } = parts;
    const allowEmptyBody = optionalBody ?? body === emptyBodySchema;
    app.route<{ Params: Static<P>; Querystring: Static<Q>; Body: Static<B> }>({
      method,
      url,
      ...accessOptions(access, method, url),
      ...(method === 'GET' && { exposeHeadRoute: false }),
      schema: {
        querystring: querystring ?? EmptySchema,
        ...(params !== undefined && { params }),
        ...(body !== undefined && { body }),
      },
      ...(bodyLimit !== undefined && { bodyLimit }),
      ...(allowEmptyBody && {
        preValidation: (request, _reply, done) => {
          if (request.body === undefined) Object.assign(request, { body: {} });
          done();
        },
      }),
      errorHandler: sendProblem,
      async handler(request, reply) {
        return handler(request, reply, callerOf<A>(request));
      },
    });
  }

  return { route, sendJson, sendAccepted };
}
