import { setTimeout as delay } from 'node:timers/promises';
import type { Static, TSchema } from 'typebox';
import Value from 'typebox/value';
import { sha256Hex } from '../../digest.js';
import { ApiFailure } from '../../http/problems.js';
import { bearerHeaders, record } from '../../provider-http.js';

export type ApiVersion = '2022-11-28' | '2026-03-10';
export type Query = Record<string, string | number | readonly (string | number)[]>;
export interface GitHubRest {
  request<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string,
    options?: { body?: unknown; query?: Query; apiVersion?: ApiVersion }): Promise<{ status: number; data: T; link: string | null }>;
  paginate<T>(path: string, options: { query?: Query; apiVersion?: ApiVersion; maxPages: number; key?: string }):
    Promise<{ items: T[]; complete: boolean }>;   // key = array property of an object page (e.g. 'check_runs')
  graphql<T>(query: string, variables: Record<string, unknown>): Promise<T>;
}

type Method = Parameters<GitHubRest['request']>[0];
const timeoutMs = 10_000;
const writeSpacingMs = 1_000;
const defaultRetryAfterSeconds = 60;
const failures = new Map<number, ApiFailure['code']>([
  [401, 'AUTH_REQUIRED'], [403, 'ACCESS_DENIED'], [404, 'NOT_FOUND'], [410, 'NOT_FOUND'], [422, 'INVALID_REQUEST'],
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

function retryAfter(headers: Headers, now: number): number {
  const reset = headers.get('x-ratelimit-remaining') === '0' ? seconds(headers.get('x-ratelimit-reset')) : undefined;
  return seconds(headers.get('retry-after')) ??
    (reset === undefined ? defaultRetryAfterSeconds : Math.max(0, Math.ceil(reset - now / 1_000)));
}

function failure({ status, headers }: Response, now: number): ApiFailure {
  if (status === 429 || (status === 403 && (headers.has('retry-after') || headers.get('x-ratelimit-remaining') === '0'))) {
    return new ApiFailure('RATE_LIMITED', retryAfter(headers, now));
  }
  // A redirect (a transferred issue, a moved repository) is never followed: the resource is gone from this address.
  if (status >= 300 && status < 400) return new ApiFailure('NOT_FOUND');
  return new ApiFailure(failures.get(status) ?? 'PROVIDER_ERROR');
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

  async function send(method: Method, url: URL, body: unknown, apiVersion: ApiVersion = '2022-11-28') {
    let response: Response;
    try {
      response = await fetcher(url.href, {
        method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
        headers: {
          ...bearerHeaders(token), Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': apiVersion,
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    } catch {
      throw invalid();
    }
    if (!response.ok) throw failure(response, now());
    try {
      const text = await response.text();
      return { status: response.status, data: text === '' ? null : JSON.parse(text) as unknown, link: response.headers.get('link') };
    } catch {
      throw invalid();
    }
  }

  return {
    async request<T>(method: Method, path: string, { body, query, apiVersion }: {
      body?: unknown; query?: Query; apiVersion?: ApiVersion;
    } = {}) {
      if (method !== 'GET') await spaceWrite();
      const response = await send(method, address(path, query), body, apiVersion);
      return { ...response, data: response.data as T };
    },
    async paginate<T>(path: string, { query, apiVersion, maxPages, key }: {
      query?: Query; apiVersion?: ApiVersion; maxPages: number; key?: string;
    }) {
      const items: T[] = [];
      let url: URL | null = address(path, { ...query, per_page: 100 });
      for (let page = 0; url !== null && page < maxPages; page += 1) {
        const { data, link } = await send('GET', url, undefined, apiVersion);
        const batch = key === undefined ? data : record(data)[key];
        if (!Array.isArray(batch)) throw invalid();
        items.push(...batch as T[]);
        url = nextPage(link);
      }
      return { items, complete: url === null };
    },
    async graphql<T>(query: string, variables: Record<string, unknown>) {
      const { data: result, errors } = record((await send('POST', address('/graphql'), { query, variables })).data);
      if (Array.isArray(errors) && errors.length > 0) {
        const missing = errors.every((error) => record(error)['type'] === 'NOT_FOUND');
        throw new ApiFailure(missing ? 'NOT_FOUND' : 'PROVIDER_ERROR');
      }
      record(result);
      return result as T;
    },
  };
}
