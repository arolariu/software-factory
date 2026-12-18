import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Static, TSchema } from 'typebox';
import Compile from 'typebox/compile';
import { EmptySchema } from '../../../shared/core/schemas.js';
import type { MaybePromise } from '../../../shared/core/types.js';
import { ACCEPTED_HTTP_STATUS, JSON_CONTENT_TYPE, NO_STORE_CACHE_CONTROL } from './constants.js';
import { ApiFailure, sendProblem } from './problems.js';

const compiledSchemas = new WeakMap<TSchema, { Check(value: unknown): boolean }>();

function checkSchema(schema: TSchema, value: unknown): boolean {
  let validator = compiledSchemas.get(schema);
  if (validator === undefined) {
    validator = Compile(schema);
    compiledSchemas.set(schema, validator);
  }
  return validator.Check(value);
}

/** HTTP methods supported by {@link RouteRegistrar.route}. */
export type RouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Fastify request typed from TypeBox `params`, `querystring`, and `body` schemas. */
export type TypedFastifyRequest<
  P extends TSchema = typeof EmptySchema,
  Q extends TSchema = typeof EmptySchema,
  B extends TSchema = typeof EmptySchema,
> = FastifyRequest<{ Params: Static<P>; Querystring: Static<Q>; Body: Static<B> }>;

/** Schema and payload-limit configuration for a single route registered via {@link RouteRegistrar.route}. */
export interface RouteParts<
  P extends TSchema = typeof EmptySchema,
  Q extends TSchema = typeof EmptySchema,
  B extends TSchema = typeof EmptySchema,
> {
  /** Optional TypeBox route-parameter schema (`request.params`). */
  readonly params?: P | undefined;
  /** Optional TypeBox query-string schema (`request.query`); defaults to closed {@link EmptySchema}. */
  readonly querystring?: Q | undefined;
  /** Optional TypeBox request-body schema (`request.body`). */
  readonly body?: B | undefined;
  /** When `true` (or when `body === EmptySchema`), coerces an omitted `undefined` body to `{}` before validation. */
  readonly optionalBody?: boolean | undefined;
  /** Optional per-route request payload byte ceiling overriding Fastify's default limit. */
  readonly bodyLimit?: number | undefined;
}

/** Route handler signature receiving a TypeBox-validated request and Fastify reply. */
export type RouteHandler<
  P extends TSchema = typeof EmptySchema,
  Q extends TSchema = typeof EmptySchema,
  B extends TSchema = typeof EmptySchema,
> = (request: TypedFastifyRequest<P, Q, B>, reply: FastifyReply) => MaybePromise<unknown>;

/** Typed Fastify route registrar enforcing `no-store` caching, TypeBox output checks, and RFC 9457 problem replies. */
export interface RouteRegistrar {
  /**
   * Registers a Fastify route with closed default querystring validation, `exposeHeadRoute: false` on `GET`,
   * optional `{}` body `preValidation`, `Cache-Control: no-store`, and {@link sendProblem} error handling.
   */
  route<
    P extends TSchema = typeof EmptySchema,
    Q extends TSchema = typeof EmptySchema,
    B extends TSchema = typeof EmptySchema,
  >(
    method: RouteMethod,
    url: string,
    parts: RouteParts<P, Q, B>,
    handler: RouteHandler<P, Q, B>,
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

/** Creates a {@link RouteRegistrar} bound to `app`. */
export function createRouteRegistrar(app: FastifyInstance): RouteRegistrar {
  function route<
    P extends TSchema = typeof EmptySchema,
    Q extends TSchema = typeof EmptySchema,
    B extends TSchema = typeof EmptySchema,
  >(
    method: RouteMethod,
    url: string,
    parts: RouteParts<P, Q, B>,
    handler: RouteHandler<P, Q, B>,
  ): void {
    const { params, querystring, body, optionalBody, bodyLimit } = parts;
    const allowEmptyBody = optionalBody ?? body === emptyBodySchema;
    app.route<{ Params: Static<P>; Querystring: Static<Q>; Body: Static<B> }>({
      method,
      url,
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
        reply.header('Cache-Control', NO_STORE_CACHE_CONTROL);
        return handler(request, reply);
      },
    });
  }

  return { route, sendJson, sendAccepted };
}
