import type { IssueRowDto } from '../../../shared/slices/issues/schemas.js';
import type { PullRequestRowDto } from '../../../shared/slices/pull-requests/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { retryAfter } from '../../core/provider/github-rest.js';
import {
  bearerHeaders,
  classifyProviderOperation,
  rateLimitFailure,
  record,
  recordProviderResponse,
} from '../../core/provider/http.js';
import { domainOperation } from '../../core/telemetry/domain.js';
import { PROVIDER_MAX_PAGES, PROVIDER_REQUEST_TIMEOUT_MS } from './constants.js';

/** Untrusted JSON object decoded from a repository provider HTTP response. */
export type RecordValue = Record<string, unknown>;

/** Constructs an `ApiFailure('PROVIDER_ERROR')` for malformed or unexpected upstream payloads. */
export const invalid = (): ApiFailure => new ApiFailure('PROVIDER_ERROR');

/** Percent-encodes a single URL path or query component. */
export const encoded = encodeURIComponent;

/** Default unavailable launch capability descriptor attached to raw provider issue rows. */
export const disabled = { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' } as const;

/** Maximum paginated provider pages fetched per list call. */
export const maxPages = PROVIDER_MAX_PAGES;

/** Coerces a nullable/unknown provider string field to `''` when absent or non-string. */
export const optionalText = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Validates that `value` is a JSON array of plain objects. */
export function list(value: unknown): RecordValue[] {
  if (!Array.isArray(value)) throw invalid();
  return value.map(record);
}

/** Validates that `value` is a non-empty string. */
export function text(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw invalid();
  return value;
}

/** Validates and normalizes an opaque provider identifier string or safe integer. */
export function id(value: unknown): string {
  const result =
    typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : text(value);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(result)) throw invalid();
  return result;
}

/** Parses a positive decimal integer key, throwing `INVALID_REQUEST` (`400`) when malformed. */
export function numeric(key: string): number {
  const value = Number(key);
  if (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(value)) {
    throw new ApiFailure('INVALID_REQUEST');
  }
  return value;
}

/** Extracts a normalized `{ id, displayName }` person summary from a provider account object. */
export function account(value: RecordValue): NonNullable<IssueRowDto['author']> {
  return { id: id(value['id']), displayName: text(value['login'] ?? value['displayName']) };
}

/** Extracts a nullable `{ id, displayName }` person summary from an optional provider field. */
export function person(value: unknown): IssueRowDto['author'] {
  return value ? account(record(value)) : null;
}

/** Classifies pull request authorship relative to the connected account's `subject`. */
export function pullOrigin(
  author: PullRequestRowDto['origin'] extends string ? PullRequestRowDto['author'] : never,
  subject: string | undefined,
): PullRequestRowDto['origin'] {
  if (!author || !subject) return 'unknown';
  return author.id === subject ? 'mine' : 'other';
}

interface GetOptions {
  query?: string;
}

/**
 * Creates a bounded, redirect-refusing HTTP JSON client for GitHub or Azure DevOps REST APIs,
 * recording OpenTelemetry provider spans and rate-limit metrics when `provider` is specified.
 */
export function createProviderClient(
  origin: string,
  token: string,
  fetcher: typeof fetch,
  provider?: 'github' | 'azure_devops',
) {
  async function performRequest(
    path: string,
    {
      method = 'GET',
      body,
      headers = {},
      conflictIsChanged = false,
    }: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      conflictIsChanged?: boolean;
    } = {},
    operation?: string,
  ) {
    let response: Response;
    try {
      response = await fetcher(`${origin}${path}`, {
        method,
        headers: {
          ...bearerHeaders(token),
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
          ...headers,
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof ApiFailure) throw error;
      throw invalid();
    }
    const failure = rateLimitFailure(response);
    const limited = failure && provider === 'github'
      ? new ApiFailure('RATE_LIMITED', retryAfter(response.headers, Date.now())) : failure;
    if (provider !== undefined && operation !== undefined) {
      recordProviderResponse(
        provider,
        operation,
        response.status,
        limited !== undefined,
        limited?.retryAfter,
      );
    }
    if (limited) throw limited;
    if (response.status === 401 || response.status === 403) {
      throw new ApiFailure('ACCESS_DENIED');
    }
    if (response.status === 404) throw new ApiFailure('NOT_FOUND');
    if (conflictIsChanged && (response.status === 409 || response.status === 412)) {
      throw new ApiFailure('ISSUE_CHANGED');
    }
    if (!response.ok) throw invalid();
    try {
      return {
        data: (await response.json()) as unknown,
        next: /\brel="next"/.test(response.headers.get('link') ?? ''),
      };
    } catch {
      throw invalid();
    }
  }

  async function request(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      conflictIsChanged?: boolean;
    } = {},
  ) {
    if (provider === undefined) {
      return performRequest(path, options);
    }
    const operation = classifyProviderOperation(options.method ?? 'GET', `${origin}${path}`);
    const spanName = provider === 'github' ? 'provider.github.request' : 'provider.azure.request';
    return domainOperation(
      spanName,
      { 'provider.name': provider, 'provider.operation': operation },
      () => performRequest(path, options, operation),
    );
  }

  function get(path: string, { query }: GetOptions = {}) {
    return request(path, {
      ...(query !== undefined && { method: 'POST', body: { query } }),
    });
  }

  async function pages(
    path: (page: number) => string,
    read: (data: unknown) => RecordValue[],
    more: (length: number, next: boolean) => boolean,
  ) {
    const rows: RecordValue[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const response = await get(path(page));
      const batch = read(response.data);
      rows.push(...batch);
      if (!more(batch.length, response.next)) return rows;
    }
    throw new ApiFailure('ACCESS_UNVERIFIED');
  }

  return { get, pages, request };
}
