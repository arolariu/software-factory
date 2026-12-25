import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  HTTPS_URL_PATTERN,
  ISO_UTC_DATETIME_PATTERN,
  MAX_CURSOR_LENGTH,
  MAX_REASON_CODE_LENGTH,
  MAX_URL_LENGTH,
  OPAQUE_ID_PATTERN,
  OPAQUE_ID_SEGMENT,
  PAGINATION_LIMIT_PATTERN,
  REASON_CODE_PATTERN,
} from './constants.js';
import { opaqueIdSegment } from './opaque-id.js';
import {
  ApiProblemSchema,
  at,
  availability,
  available,
  BuildSchema,
  ByIdParams,
  ByKeyParams,
  EmptySchema,
  HealthSchema,
  id,
  listOf,
  names,
  nullable,
  page,
  pagination,
  reasonCodeSchema,
  snapshot,
  strictObject,
  unavailable,
  urlSchema,
  type ApiProblem,
} from './schemas.js';
import type { MaybePromise, Requester } from './types.js';

describe('shared core constants, types, and schemas', () => {
  it('exports canonical core constants and opaque ID segment', () => {
    expect(opaqueIdSegment).toBe(OPAQUE_ID_SEGMENT);
    expect(OPAQUE_ID_PATTERN).toBe(`^${OPAQUE_ID_SEGMENT}$`);
    expect(MAX_URL_LENGTH).toBe(4096);
    expect(MAX_CURSOR_LENGTH).toBe(2048);
    expect(MAX_REASON_CODE_LENGTH).toBe(80);
    expect(new RegExp(HTTPS_URL_PATTERN).test('https://github.com/org/repo')).toBe(true);
    expect(new RegExp(ISO_UTC_DATETIME_PATTERN).test('2026-12-16T10:00:00.000Z')).toBe(true);
    expect(new RegExp(REASON_CODE_PATTERN).test('RATE_LIMITED')).toBe(true);
    expect(new RegExp(PAGINATION_LIMIT_PATTERN).test('100')).toBe(true);

    const requester: Requester = { id: 'owner_1' };
    const syncOrAsync: MaybePromise<Requester> = requester;
    expect(syncOrAsync.id).toBe('owner_1');
  });

  it('validates id, at, urlSchema, reasonCodeSchema, strictObject, nullable, and names', () => {
    expect(Value.Check(id, 'run_01-abc.def:42')).toBe(true);
    expect(Value.Check(id, '')).toBe(false);
    expect(Value.Check(id, '-leading-dash')).toBe(false);
    expect(Value.Check(id, `a${'b'.repeat(128)}`)).toBe(false);

    expect(Value.Check(at, '2026-12-16T10:15:30Z')).toBe(true);
    expect(Value.Check(at, '2026-12-16T10:15:30.123Z')).toBe(true);
    expect(Value.Check(at, '2026-12-16T10:15:30+02:00')).toBe(false);
    expect(Value.Check(at, 'not-a-timestamp')).toBe(false);

    expect(Value.Check(urlSchema, 'https://github.com/arolariu/software-factory')).toBe(true);
    expect(Value.Check(urlSchema, 'http://github.com/arolariu/software-factory')).toBe(false);

    expect(Value.Check(reasonCodeSchema, 'AUTH_REQUIRED')).toBe(true);
    expect(Value.Check(reasonCodeSchema, 'lowercase_code')).toBe(false);

    const CustomSchema = strictObject({
      mode: names('fast', 'thorough'),
      note: nullable(Type.String()),
    });
    expect(Value.Check(CustomSchema, { mode: 'fast', note: null })).toBe(true);
    expect(Value.Check(CustomSchema, { mode: 'thorough', note: 'ok' })).toBe(true);
    expect(Value.Check(CustomSchema, { mode: 'fast', note: null, extra: 1 })).toBe(false);
  });

  it('keeps the values of names in the type', () => {
    const state = names('on', 'off');
    expectTypeOf<Static<typeof state>>().toEqualTypeOf<'on' | 'off'>();
  });

  it('validates pagination, page, listOf, snapshot, and availability', () => {
    expect(pagination).toHaveProperty('cursor');
    expect(pagination).toHaveProperty('limit');
    const PagingQuery = strictObject(pagination);
    expect(Value.Check(PagingQuery, {})).toBe(true);
    expect(Value.Check(PagingQuery, { cursor: 'cur_1', limit: '25' })).toBe(true);
    expect(Value.Check(PagingQuery, { limit: '0' })).toBe(false);
    expect(Value.Check(PagingQuery, { limit: '101' })).toBe(false);

    const IdPage = page(id);
    expect(Value.Check(IdPage, { items: ['item_1'], nextCursor: null })).toBe(true);
    expect(Value.Check(IdPage, { items: ['item_1'], nextCursor: 'cur_2' })).toBe(true);

    const IdList = listOf(id);
    expect(Value.Check(IdList, { items: ['item_1', 'item_2'] })).toBe(true);
    expect(Value.Check(IdList, { items: ['item_1'], extra: true })).toBe(false);

    const IdSnapshot = snapshot(id);
    expect(Value.Check(IdSnapshot, {
      freshness: 'not_synced',
      items: null,
      nextCursor: null,
      fetchedAt: null,
    })).toBe(true);
    expect(Value.Check(IdSnapshot, {
      freshness: 'current',
      items: ['issue_1'],
      nextCursor: null,
      fetchedAt: '2026-12-16T10:00:00Z',
    })).toBe(true);
    expect(Value.Check(IdSnapshot, {
      freshness: 'current',
      items: null,
      nextCursor: null,
      fetchedAt: null,
    })).toBe(false);

    expect(Value.Check(available, { available: true })).toBe(true);
    expect(Value.Check(unavailable, { available: false, reasonCode: 'NEEDS_AUTH' })).toBe(true);
    expect(Value.Check(availability, { available: true })).toBe(true);
    expect(Value.Check(availability, { available: false, reasonCode: 'NEEDS_AUTH' })).toBe(true);
    expect(Value.Check(availability, { available: false })).toBe(false);
  });

  it('validates EmptySchema, ByIdParams, ByKeyParams, HealthSchema, BuildSchema, and ApiProblemSchema', () => {
    expect(Value.Check(EmptySchema, {})).toBe(true);
    expect(Value.Check(EmptySchema, { a: 1 })).toBe(false);

    expect(Value.Check(ByIdParams, { id: 'conn_1' })).toBe(true);
    expect(Value.Check(ByKeyParams, { id: 'conn_1', key: '42' })).toBe(true);

    expect(Value.Check(HealthSchema, { status: 'ok' })).toBe(true);
    expect(Value.Check(HealthSchema, { status: 'unavailable' })).toBe(true);
    expect(Value.Check(HealthSchema, { status: 'degraded' })).toBe(false);

    expect(Value.Check(BuildSchema, {
      version: '0.4.0',
      revision: '0123456789abcdef0123456789abcdef01234567',
      builtAt: '2026-12-16T10:00:00Z',
      runUrl: 'https://github.com/arolariu/software-factory/actions/runs/1',
    })).toBe(true);
    expect(Value.Check(BuildSchema, {
      version: '0.4.0',
      revision: null,
      builtAt: null,
      runUrl: null,
    })).toBe(true);
    expect(Value.Check(BuildSchema, {
      version: '0.4.0',
      revision: 'short-sha',
      builtAt: null,
      runUrl: null,
    })).toBe(false);
    for (const version of ['v0.4.0', '0.4', '0.4.0-rc1', '01.4.0']) {
      expect(Value.Check(BuildSchema, { version, revision: null, builtAt: null, runUrl: null })).toBe(false);
    }

    const problem: ApiProblem = {
      type: 'about:blank',
      title: 'Invalid request',
      status: 400,
      code: 'INVALID_REQUEST',
      requestId: 'req-1',
      fields: [{ field: 'title', code: 'REQUIRED' }],
      existingId: 'run_1',
    };
    expect(Value.Check(ApiProblemSchema, problem)).toBe(true);
    expect(Value.Check(ApiProblemSchema, {
      ...problem,
      status: 200,
    })).toBe(false);
  });
});
