import { setTimeout as delay } from 'node:timers/promises';
import type { Static, TSchema } from 'typebox';
import Value from 'typebox/value';
import { sha256Hex } from '../../digest.js';
import { ApiFailure } from '../../http/problems.js';
import { domainOperation } from '../../telemetry/domain.js';
import {
  bearerHeaders,
  classifyProviderOperation,
  record,
  recordProviderResponse,
} from '../../provider-http.js';

export type ApiVersion = '2022-11-28' | '2026-03-10';
export type ContentMediaType = 'application/vnd.github.object+json';
export type Query = Record<string, string | number | readonly (string | number)[]>;
export interface GitHubRest {
  request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string,
    options?: { body?: unknown; query?: Query; apiVersion?: ApiVersion; acceptedStatuses?: readonly number[];
      accept?: string; ifNoneMatch?: string }):
    Promise<{ status: number; data: T; link: string | null; etag: string | null; retryAfter?: number }>;
  paginate<T>(path: string, options: { query?: Query; apiVersion?: ApiVersion; maxPages: number; key?: string }):
    Promise<{ items: T[]; complete: boolean }>;   // key = array property of an object page (e.g. 'check_runs')
  graphql<T>(query: string, variables: Record<string, unknown>): Promise<T>;
}

type Method = Parameters<GitHubRest['request']>[0];
const timeoutMs = 10_000;
const writeSpacingMs = 1_000;
const defaultRetryAfterSeconds = 60;
const minimumRetryAfterSeconds = 1;
const failures = new Map<number, ApiFailure['code']>([
  [401, 'AUTH_REQUIRED'], [403, 'ACCESS_DENIED'], [404, 'NOT_FOUND'], [405, 'INVALID_REQUEST'], [409, 'INVALID_REQUEST'],
  [410, 'NOT_FOUND'], [422, 'INVALID_REQUEST'],
]);
// The latest write slot per SHA-256 token digest, shared by every client in the process.
const lastWrites = new Map<string, number>();

const invalid = () => new ApiFailure('PROVIDER_ERROR');

export function payload<T extends TSchema>(schema: T, value: unknown): Static<T> {
  if (!Value.Check(schema, value)) throw invalid();
  return value;
}

export async function lookup<T>(pending: Promise<T>): Promise<T | null> {
  try {
    return await pending;
  } catch (error) {
    if (error instanceof ApiFailure && error.code === 'NOT_FOUND') return null;
    throw error;
  }
}

function seconds(value: string | null): number | undefined {
  return value !== null && /^\d+$/.test(value) ? Number(value) : undefined;
}

// GitHub's guidance: wait for retry-after; else, with the quota exhausted, until x-ratelimit-reset; else at least a minute.
function retryAfter(headers: Headers, now: number): number {
  const reset = headers.get('x-ratelimit-remaining') === '0' ? seconds(headers.get('x-ratelimit-reset')) : undefined;
  const wait = seconds(headers.get('retry-after')) ??
    (reset === undefined ? defaultRetryAfterSeconds : Math.ceil(reset - now / 1_000));
  return Math.max(minimumRetryAfterSeconds, wait);
}

const secondaryLimit = (message: unknown) => typeof message === 'string' && /secondary rate limit/i.test(message);

async function errorMessage(response: Response): Promise<unknown> {
  try {
    return record(JSON.parse(await response.text()))['message'];
  } catch {
    return undefined;
  }
}

async function failure(response: Response, now: number): Promise<ApiFailure> {
  const { status, headers } = response;
  // A secondary rate limit can arrive as a bare 403 that only its message identifies; the message is never surfaced.
  const message = status === 403 ? await errorMessage(response) : undefined;
  if (status === 429 || (status === 403 &&
    (headers.has('retry-after') || headers.get('x-ratelimit-remaining') === '0' || secondaryLimit(message)))) {
    return new ApiFailure('RATE_LIMITED', retryAfter(headers, now));
  }
  // A redirect (a transferred issue, a moved repository) is never followed: the resource is gone from this address.
  if (status >= 300 && status < 400) return new ApiFailure('NOT_FOUND');
  return new ApiFailure(failures.get(status) ?? 'PROVIDER_ERROR');
}

// GraphQL reports rate limits with HTTP 200, as RATE_LIMITED errors or errors sent with an exhausted quota.
function graphqlRateLimit(data: unknown, headers: Headers, now: number): ApiFailure | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const errors = (data as Record<string, unknown>)['errors'];
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const entries = errors.filter((entry): entry is Record<string, unknown> =>
    typeof entry === 'object' && entry !== null && !Array.isArray(entry));
  if (entries.length !== errors.length) return null;
  if (headers.get('x-ratelimit-remaining') === '0' ||
    entries.some(({ type, message }) => type === 'RATE_LIMITED' || secondaryLimit(message))) {
    return new ApiFailure('RATE_LIMITED', retryAfter(headers, now));
  }
  return null;
}

function graphqlFailure(errors: readonly unknown[]): ApiFailure {
  const entries = errors.map(record);
  return new ApiFailure(entries.every(({ type }) => type === 'NOT_FOUND') ? 'NOT_FOUND' : 'PROVIDER_ERROR');
}

export function createGitHubRest({ token, fetcher, origin = 'https://api.github.com', now = Date.now, sleep = delay }: {
  token: string; fetcher: typeof fetch; origin?: string; now?: () => number; sleep?: (ms: number) => Promise<void>;
}): GitHubRest {
  const site = new URL(origin).origin;
  const writer = sha256Hex(token);

  function address(path: string, query: Query = {}): URL {
    const url = new URL(`${origin}${path}`);
    for (const [name, value] of Object.entries(query)) {
      for (const item of typeof value === 'object' ? value : [value]) url.searchParams.append(name, String(item));
    }
    return url;
  }

  function nextPage(link: string | null): URL | null {
    const next = /<([^<>]+)>;\s*rel="next"/.exec(link ?? '')?.[1];
    if (next === undefined) return null;
    const url = URL.parse(next, origin);
    if (url === null || url.origin !== site) throw invalid();
    return url;
  }

  async function spaceWrite() {
    const current = now();
    for (const [key, slot] of lastWrites) if (slot <= current - writeSpacingMs) lastWrites.delete(key);
    const last = lastWrites.get(writer);
    const slot = last === undefined ? current : last + writeSpacingMs;
    lastWrites.set(writer, slot);
    if (slot > current) await sleep(slot - current);
  }

  async function send(
    method: Method,
    url: URL,
    body: unknown,
    {
      apiVersion = '2022-11-28',
      acceptedStatuses = [],
      accept = 'application/vnd.github+json',
      ifNoneMatch,
      inspect,
    }: {
      apiVersion?: ApiVersion | undefined;
      acceptedStatuses?: readonly number[] | undefined;
      accept?: string | undefined;
      ifNoneMatch?: string | undefined;
      inspect?: ((data: unknown) => void) | undefined;
    } = {},
  ) {
    const operation = classifyProviderOperation(method, url.pathname);
    return domainOperation('provider.github.request', {}, async () => {
      let response: Response;
      try {
        response = await fetcher(url.href, {
          method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
          headers: {
            ...bearerHeaders(token), Accept: accept, 'X-GitHub-Api-Version': apiVersion,
            ...(ifNoneMatch !== undefined && { 'If-None-Match': ifNoneMatch }),
            ...(body !== undefined && { 'Content-Type': 'application/json' }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
      } catch (error) {
        if (error instanceof ApiFailure) throw error;
        throw invalid();
      }
      if (!response.ok) {
        if (!acceptedStatuses.includes(response.status)) {
          const classified = await failure(response, now());
          recordProviderResponse('github', operation, response.status, classified.code === 'RATE_LIMITED', classified.retryAfter);
          throw classified;
        }
        if (response.status === 304) {
          recordProviderResponse('github', operation, 304, false);
          return { status: 304, headers: response.headers, data: undefined as unknown };
        }
        if (response.status === 403) {
          const classified = await failure(response.clone(), now());
          if (classified.code === 'RATE_LIMITED') {
            recordProviderResponse('github', operation, response.status, true, classified.retryAfter);
            throw classified;
          }
        }
      }
      let data: unknown;
      try {
        const text = await response.text();
        data = text === '' ? null : JSON.parse(text) as unknown;
      } catch {
        recordProviderResponse('github', operation, response.status, false);
        throw invalid();
      }
      if (response.ok && operation === 'graphql') {
        const limited = graphqlRateLimit(data, response.headers, now());
        if (limited) {
          recordProviderResponse('github', operation, response.status, true, limited.retryAfter);
          throw limited;
        }
      }
      recordProviderResponse('github', operation, response.status, false);
      inspect?.(data);
      return {
        status: response.status, headers: response.headers, data,
        ...(response.ok ? {} : { retryAfter: retryAfter(response.headers, now()) }),
      };
    });
  }

  return {
    async request<T>(method: Method, path: string, { body, query, apiVersion, acceptedStatuses, accept, ifNoneMatch }: {
      body?: unknown; query?: Query; apiVersion?: ApiVersion;
      acceptedStatuses?: readonly number[]; accept?: string; ifNoneMatch?: string;
    } = {}) {
      if (method !== 'GET') await spaceWrite();
      const { status, headers, data, retryAfter } = await send(
        method, address(path, query), body, { apiVersion, acceptedStatuses, accept, ifNoneMatch },
      );
      if (status === 304) {
        return { status: 304, data: undefined as T, link: null, etag: headers.get('etag') };
      }
      return {
        status, data: data as T, link: headers.get('link'), etag: headers.get('etag'),
        ...(retryAfter === undefined ? {} : { retryAfter }),
      };
    },
    async paginate<T>(path: string, { query, apiVersion, maxPages, key }: {
      query?: Query; apiVersion?: ApiVersion; maxPages: number; key?: string;
    }) {
      const items: T[] = [];
      let url: URL | null = address(path, { ...query, per_page: 100 });
      for (let page = 0; url !== null && page < maxPages; page += 1) {
        const { data, headers } = await send('GET', url, undefined, { apiVersion });
        const batch = key === undefined ? data : record(data)[key];
        if (!Array.isArray(batch)) throw invalid();
        items.push(...batch as T[]);
        url = nextPage(headers.get('link'));
      }
      return { items, complete: url === null };
    },
    async graphql<T>(query: string, variables: Record<string, unknown>) {
      const { data } = await send('POST', address('/graphql'), { query, variables }, {
        inspect: (parsed) => {
          const { data: result, errors } = record(parsed);
          if (Array.isArray(errors) && errors.length > 0) throw graphqlFailure(errors);
          record(result);
        },
      });
      return record(data)['data'] as T;
    },
  };
}
