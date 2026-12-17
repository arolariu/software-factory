import Type, { type Static, type TSchema } from 'typebox';
import {
  BUILD_REVISION_SHA_PATTERN,
  HTTPS_URL_PATTERN,
  ISO_UTC_DATETIME_PATTERN,
  MAX_CURSOR_LENGTH,
  MAX_PROBLEM_HTTP_STATUS,
  MAX_REASON_CODE_LENGTH,
  MAX_URL_LENGTH,
  MIN_PROBLEM_HTTP_STATUS,
  OPAQUE_ID_PATTERN,
  PAGINATION_LIMIT_PATTERN,
  PROBLEM_TYPE_URI,
  REASON_CODE_PATTERN,
} from './constants.js';

const nonemptyString = Type.String({ minLength: 1 });

/** Builds a closed TypeBox object schema with `additionalProperties: false`. */
export const strictObject = <P extends Record<string, TSchema>>(properties: P) =>
  Type.Object(properties, { additionalProperties: false });

/** Wraps `schema` in a nullable union (`T | null`). */
export const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);

/** Builds a literal string-union enum schema from a tuple of wire values. */
export const names = <const T extends readonly string[]>(...values: T) => Type.Enum(values);

/** Schema for an opaque URL-safe entity identifier (`1..128` characters). */
export const id = Type.String({ pattern: OPAQUE_ID_PATTERN });

/** Schema for an ISO-8601 UTC timestamp string ending in `Z`. */
export const at = Type.String({
  format: 'date-time',
  pattern: ISO_UTC_DATETIME_PATTERN,
});

/** Schema for an HTTPS URL up to `4,096` characters without credentials or backslashes. */
export const urlSchema = Type.String({
  format: 'uri',
  pattern: HTTPS_URL_PATTERN,
  maxLength: MAX_URL_LENGTH,
});

/** Schema for a machine-readable `SCREAMING_SNAKE_CASE` reason or problem code. */
export const reasonCodeSchema = Type.String({
  pattern: REASON_CODE_PATTERN,
  maxLength: MAX_REASON_CODE_LENGTH,
});

/** Schema for a non-empty opaque pagination cursor or OAuth state parameter. */
export const cursorSchema = Type.String({ minLength: 1, maxLength: MAX_CURSOR_LENGTH });

/** Optional query-string limit schema accepting integer strings in `1..100`. */
export const paginationLimitSchema = Type.Optional(Type.String({ pattern: PAGINATION_LIMIT_PATTERN }));

/** Reusable query property map `{ cursor?, limit? }` for cursor-paginated endpoints. */
export const pagination = {
  cursor: Type.Optional(cursorSchema),
  limit: paginationLimitSchema,
};

/** Wraps an item schema in a cursor-paginated `{ items, nextCursor }` response envelope. */
export const page = <T extends TSchema>(item: T) =>
  strictObject({ items: Type.Array(item), nextCursor: nullable(cursorSchema) });

/** Wraps an item schema in an unpaginated `{ items }` collection response envelope. */
export const listOf = <T extends TSchema>(item: T) =>
  strictObject({ items: Type.Array(item) });

/** Wraps an item schema in a repository synchronization snapshot union (`not_synced | unavailable | syncing` vs `current | stale`). */
export const snapshot = <T extends TSchema>(item: T) => Type.Union([
  strictObject({
    freshness: names('not_synced', 'unavailable', 'syncing'),
    items: Type.Null(),
    nextCursor: Type.Null(),
    fetchedAt: Type.Null(),
  }),
  strictObject({
    freshness: names('current', 'stale'),
    items: Type.Array(item),
    nextCursor: nullable(cursorSchema),
    fetchedAt: at,
  }),
]);

/** Schema for an enabled capability/action availability state (`{ available: true }`). */
export const available = strictObject({ available: Type.Literal(true) });

/** Schema for an unavailable capability/action state carrying an actionable `reasonCode`. */
export const unavailable = strictObject({ available: Type.Literal(false), reasonCode: reasonCodeSchema });

/** Discriminated availability union (`{ available: true } | { available: false, reasonCode }`). */
export const availability = Type.Union([available, unavailable]);

/** Wraps an item schema in a paginated collection gated by an `availability` discriminated union. */
export const availablePage = <T extends TSchema>(item: T) => Type.Union([
  strictObject({ availability: available, items: Type.Array(item), nextCursor: nullable(cursorSchema) }),
  strictObject({ availability: unavailable, items: Type.Null(), nextCursor: Type.Null() }),
]);

/** Closed empty JSON object schema (`{}`). */
export const EmptySchema = strictObject({});

/** Route parameter schema for endpoints addressed by a single `:id` segment. */
export const ByIdParams = strictObject({ id });

/** Route parameter schema for nested endpoints addressed by `:id` and `:key` segments. */
export const ByKeyParams = strictObject({ id, key: id });

/** Query-string schema for standard cursor-paginated endpoints (`{ cursor?, limit? }`). */
export const PagingQuery = strictObject(pagination);

/** Response schema for `/healthz` readiness probes. */
export const HealthSchema = strictObject({ status: names('ok', 'unavailable') });

/** Static wire type for `/healthz` readiness probe responses. */
export type HealthDto = Static<typeof HealthSchema>;

/** Response schema for `/api/build` provenance metadata. */
export const BuildSchema = strictObject({
  revision: nullable(Type.String({ pattern: BUILD_REVISION_SHA_PATTERN })),
  builtAt: nullable(at),
  runUrl: nullable(urlSchema),
});

/** Static wire type for `/api/build` provenance metadata responses. */
export type BuildDto = Static<typeof BuildSchema>;

/** RFC 9457 `application/problem+json` error payload schema returned by API routes. */
export const ApiProblemSchema = strictObject({
  type: Type.Literal(PROBLEM_TYPE_URI),
  title: nonemptyString,
  status: Type.Integer({ minimum: MIN_PROBLEM_HTTP_STATUS, maximum: MAX_PROBLEM_HTTP_STATUS }),
  code: reasonCodeSchema,
  requestId: nonemptyString,
  fields: Type.Optional(Type.Array(strictObject({ field: nonemptyString, code: reasonCodeSchema }))),
  existingId: Type.Optional(id),
});

/** Static wire type for an RFC 9457 `application/problem+json` response body. */
export type ApiProblem = Static<typeof ApiProblemSchema>;
