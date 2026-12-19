import { setTimeout as delay } from 'node:timers/promises';
import type { Static, TSchema } from 'typebox';
import Compile from 'typebox/compile';
import { ApiFailure } from '../http/problems.js';
import { sha256Hex } from '../security/digest.js';
import { domainOperation } from '../telemetry/domain.js';
import {
  DEFAULT_GITHUB_API_ORIGIN,
  DEFAULT_GITHUB_API_VERSION,
  DEFAULT_GITHUB_RETRY_AFTER_SECONDS,
  GITHUB_JSON_ACCEPT,
  GITHUB_PAGE_SIZE,
  GITHUB_REQUEST_TIMEOUT_MS,
  GITHUB_STATUS_PROBLEM_MAP,
  GITHUB_WRITE_SPACING_MS,
  LINK_NEXT_PATTERN,
  MIN_GITHUB_RETRY_AFTER_SECONDS,
  SECONDARY_RATE_LIMIT_PATTERN,
} from './constants.js';
import {
  bearerHeaders,
  classifyProviderOperation,
  record,
  recordProviderResponse,
} from './http.js';

/** Supported `X-GitHub-Api-Version` calendar identifiers. */
export type ApiVersion = '2022-11-28' | '2026-03-10';

/** URL query-parameter dictionary supporting scalar and repeated values. */
export type Query = Record<string, string | number | readonly (string | number)[]>;

/** Low-level GitHub REST and GraphQL client enforcing write spacing, redirect refusal, and rate-limit telemetry. */
export interface GitHubRest {
  /** Sends a single GitHub REST request with a 10s timeout, spacing non-`GET` calls by 1s per token. */
  request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options?: {
      body?: unknown;
      query?: Query;
      apiVersion?: ApiVersion;
      acceptedStatuses?: readonly number[];
      accept?: string;
      ifNoneMatch?: string;
    },
  ): Promise<{ status: number; data: T; link: string | null; etag: string | null; retryAfter?: number }>;
  /** Follows same-origin `Link` headers up to `maxPages`; `expectedSha` requires that commit on every page. */
  paginate<T>(
    path: string,
    options: { query?: Query; apiVersion?: ApiVersion; maxPages: number; key?: string; verifyTotal?: boolean; expectedSha?: string },
  ): Promise<{ items: T[]; complete: boolean }>;
  /** Executes a GitHub GraphQL operation and maps HTTP-200 `RATE_LIMITED` / `NOT_FOUND` errors to {@link ApiFailure}. */
  graphql<T>(query: string, variables: Record<string, unknown>): Promise<T>;
}

/** Configuration options for {@link createGitHubRest}. */
export interface GitHubRestOptions {
  /** OAuth/App access token (hashed via SHA-256 for per-token write spacing; never logged). */
  readonly token: string;
  /** Fetch implementation used for HTTP transport. */
  readonly fetcher: typeof fetch;
  /** Base GitHub API origin (defaults to `https://api.github.com`). */
  readonly origin?: string;
  /** Monotonic/epoch millisecond clock override for deterministic tests. */
  readonly now?: () => number;
  /** Async sleep function override for write-spacing tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

type Method = Parameters<GitHubRest['request']>[0];

// Latest write slot per SHA-256 token digest, shared across all clients in the process.
const lastWrites = new Map<string, number>();

const invalid = () => new ApiFailure('PROVIDER_ERROR');
const compiledPayloads = new WeakMap<TSchema, { Check(value: unknown): boolean }>();

/** Validates an upstream JSON `value` against `schema` or throws `ApiFailure('PROVIDER_ERROR')`. */
export function payload<T extends TSchema>(schema: T, value: unknown): Static<T> {
  let validator = compiledPayloads.get(schema);
  if (validator === undefined) {
    validator = Compile(schema);
    compiledPayloads.set(schema, validator);
  }
  if (!validator.Check(value)) throw invalid();
  return value as Static<T>;
}

/** Resolves `pending`, converting `ApiFailure('NOT_FOUND')` into `null` while rethrowing all other errors. */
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

function retryAfter(headers: Headers, now: number): number {
  const reset = headers.get('x-ratelimit-remaining') === '0' ? seconds(headers.get('x-ratelimit-reset')) : undefined;
  const wait =
    seconds(headers.get('retry-after')) ??
    (reset === undefined ? DEFAULT_GITHUB_RETRY_AFTER_SECONDS : Math.ceil(reset - now / 1_000));
  return Math.max(MIN_GITHUB_RETRY_AFTER_SECONDS, wait);
}

const secondaryLimit = (message: unknown) =>
  typeof message === 'string' && SECONDARY_RATE_LIMIT_PATTERN.test(message);

async function errorMessage(response: Response): Promise<unknown> {
  try {
    return record(JSON.parse(await response.text()))['message'];
  } catch {
    return undefined;
  }
}

async function failure(response: Response, now: number): Promise<ApiFailure> {
  const { status, headers } = response;
  const message = status === 403 ? await errorMessage(response) : undefined;
  if (
    status === 429 ||
    (status === 403 &&
      (headers.has('retry-after') || headers.get('x-ratelimit-remaining') === '0' || secondaryLimit(message)))
  ) {
    return new ApiFailure('RATE_LIMITED', retryAfter(headers, now));
  }
  if (status >= 300 && status < 400) return new ApiFailure('NOT_FOUND');
  return new ApiFailure(GITHUB_STATUS_PROBLEM_MAP.get(status) ?? 'PROVIDER_ERROR');
}

function graphqlRateLimit(data: unknown, headers: Headers, now: number): ApiFailure | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const errors = (data as Record<string, unknown>)['errors'];
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const entries = errors.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === 'object' && entry !== null && !Array.isArray(entry),
  );
  if (entries.length !== errors.length) return null;
  if (
    headers.get('x-ratelimit-remaining') === '0' ||
    entries.some(({ type, message }) => type === 'RATE_LIMITED' || secondaryLimit(message))
  ) {
    return new ApiFailure('RATE_LIMITED', retryAfter(headers, now));
  }
  return null;
}

function graphqlFailure(errors: readonly unknown[]): ApiFailure {
  const entries = errors.map(record);
  return new ApiFailure(entries.every(({ type }) => type === 'NOT_FOUND') ? 'NOT_FOUND' : 'PROVIDER_ERROR');
}

/** Creates a rate-limit-aware {@link GitHubRest} client bound to `token` and `origin`. */
export function createGitHubRest({
  token,
  fetcher,
  origin = DEFAULT_GITHUB_API_ORIGIN,
  now = Date.now,
  sleep = delay,
}: GitHubRestOptions): GitHubRest {
  const site = new URL(origin).origin;
  const writer = sha256Hex(token);

  function address(path: string, query: Query = {}): URL {
    const url = new URL(`${origin}${path}`);
    for (const [name, value] of Object.entries(query)) {
      for (const item of typeof value === 'object' ? value : [value]) {
        url.searchParams.append(name, String(item));
      }
    }
    return url;
  }

  function nextPage(link: string | null): URL | null {
    const next = LINK_NEXT_PATTERN.exec(link ?? '')?.[1];
    if (next === undefined) return null;
    const url = URL.parse(next, origin);
    if (url === null || url.origin !== site) throw invalid();
    return url;
  }

  async function spaceWrite() {
    const current = now();
    for (const [key, slot] of lastWrites) {
      if (slot <= current - GITHUB_WRITE_SPACING_MS) lastWrites.delete(key);
    }
    const last = lastWrites.get(writer);
    const slot = last === undefined ? current : last + GITHUB_WRITE_SPACING_MS;
    lastWrites.set(writer, slot);
    if (slot > current) await sleep(slot - current);
  }

  async function send(
    method: Method,
    url: URL,
    body: unknown,
    {
      apiVersion = DEFAULT_GITHUB_API_VERSION,
      acceptedStatuses = [],
      accept = GITHUB_JSON_ACCEPT,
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
          method,
          redirect: 'manual',
          signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
          headers: {
            ...bearerHeaders(token),
            Accept: accept,
            'X-GitHub-Api-Version': apiVersion,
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
          recordProviderResponse(
            'github',
            operation,
            response.status,
            classified.code === 'RATE_LIMITED',
            classified.retryAfter,
          );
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
        data = text === '' ? null : (JSON.parse(text) as unknown);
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
        status: response.status,
        headers: response.headers,
        data,
        ...(response.ok ? {} : { retryAfter: retryAfter(response.headers, now()) }),
      };
    });
  }

  return {
    async request<T>(
      method: Method,
      path: string,
      {
        body,
        query,
        apiVersion,
        acceptedStatuses,
        accept,
        ifNoneMatch,
      }: {
        body?: unknown;
        query?: Query;
        apiVersion?: ApiVersion;
        acceptedStatuses?: readonly number[];
        accept?: string;
        ifNoneMatch?: string;
      } = {},
    ) {
      if (method !== 'GET') await spaceWrite();
      const { status, headers, data, retryAfter } = await send(method, address(path, query), body, {
        apiVersion,
        acceptedStatuses,
        accept,
        ifNoneMatch,
      });
      if (status === 304) {
        return { status: 304, data: undefined as T, link: null, etag: headers.get('etag') };
      }
      return {
        status,
        data: data as T,
        link: headers.get('link'),
        etag: headers.get('etag'),
        ...(retryAfter === undefined ? {} : { retryAfter }),
      };
    },
    async paginate<T>(
      path: string,
      {
        query,
        apiVersion,
        maxPages,
        key,
        verifyTotal,
        expectedSha,
      }: {
        query?: Query;
        apiVersion?: ApiVersion;
        maxPages: number;
        key?: string;
        verifyTotal?: boolean;
        expectedSha?: string;
      },
    ) {
      const items: T[] = [];
      let total: number | undefined;
      let url: URL | null = address(path, { ...query, per_page: GITHUB_PAGE_SIZE });
      for (let page = 0; url !== null && page < maxPages; page += 1) {
        const { data, headers } = await send('GET', url, undefined, { apiVersion });
        if (expectedSha !== undefined && record(data)['sha'] !== expectedSha) throw invalid();
        const batch = key === undefined ? data : record(data)[key];
        if (!Array.isArray(batch)) throw invalid();
        if (verifyTotal) {
          const reported = record(data)['total_count'];
          if (reported !== undefined) {
            if (typeof reported !== 'number' || !Number.isSafeInteger(reported) || reported < 0 ||
              (total !== undefined && reported !== total)) return { items, complete: false };
            total = reported;
          }
        }
        items.push(...(batch as T[]));
        url = nextPage(headers.get('link'));
      }
      return { items, complete: url === null && (total === undefined || total === items.length) };
    },
    async graphql<T>(query: string, variables: Record<string, unknown>) {
      const { data } = await send(
        'POST',
        address('/graphql'),
        { query, variables },
        {
          inspect: (parsed) => {
            const { data: result, errors } = record(parsed);
            if (Array.isArray(errors) && errors.length > 0) throw graphqlFailure(errors);
            record(result);
          },
        },
      );
      return record(data)['data'] as T;
    },
  };
}
