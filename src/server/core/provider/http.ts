import { metrics, trace } from '@opentelemetry/api';
import { HTTPS_URL_PATTERN } from '../../../shared/core/constants.js';
import { ApiFailure } from '../http/problems.js';
import { logEvent } from '../telemetry/logger.js';
import {
  DEFAULT_GITHUB_RETRY_AFTER_SECONDS,
  FALLBACK_PROVIDER_URL_BASE,
  MIN_GITHUB_RETRY_AFTER_SECONDS,
  PROVIDER_RATE_LIMITED_METRIC,
  PROVIDER_REQUEST_COUNT_METRIC,
  PROVIDER_TELEMETRY_SCOPE,
  PROVIDER_USER_AGENT,
  SAFE_PROVIDER_OPERATION_PATTERN,
} from './constants.js';

/** Canonical upstream provider identifier recorded in telemetry attributes. */
type ProviderName = 'github' | 'azure_devops' | 'mcp';

const httpsUrlRegex = new RegExp(HTTPS_URL_PATTERN);

/** Builds standard JSON `Bearer` authorization headers for outbound provider API requests. */
export const bearerHeaders = (accessToken: string) => ({
  Accept: 'application/json',
  Authorization: `Bearer ${accessToken}`,
  'User-Agent': PROVIDER_USER_AGENT,
});

/** Normalizes `operation` into a safe, bounded lowercase metric/span label (`'other'` when invalid). */
export function sanitizeProviderOperation(operation: string): string {
  const normalized = operation.trim().toLowerCase();
  return SAFE_PROVIDER_OPERATION_PATTERN.test(normalized) ? normalized : 'other';
}

/** Classifies an outbound HTTP `method` and `urlOrPath` into a low-cardinality provider operation name. */
export function classifyProviderOperation(method: string, urlOrPath: string): string {
  let pathname: string;
  try {
    pathname = new URL(urlOrPath, FALLBACK_PROVIDER_URL_BASE).pathname.toLowerCase();
  } catch {
    pathname = '';
  }
  const verb = /^[a-z]+$/i.test(method) ? method.toLowerCase() : 'other';
  if (pathname === '/graphql' || pathname.endsWith('/graphql')) return 'graphql';
  if (pathname.includes('/wit/wiql')) return 'wit.wiql';
  if (pathname.includes('/wit/workitemtypes')) return 'wit.states';
  if (pathname.includes('/wit/workitems') && pathname.includes('/comments')) return 'wit.comments';
  if (pathname.includes('/wit/workitems')) return `wit.${verb}`;
  if (pathname.includes('/pullrequests')) return `pulls.${verb}`;
  if (pathname.includes('/issues') && pathname.includes('/comments')) return 'issues.comments';
  if (pathname.includes('/issues')) return `issues.${verb}`;
  if (pathname.includes('/pulls')) return `pulls.${verb}`;
  if (pathname.includes('/labels')) return 'labels.list';
  if (pathname.includes('/assignees')) return 'assignees.list';
  if (pathname.includes('/git/refs')) return `git_refs.${verb}`;
  if (pathname.includes('/git/blobs') || pathname.includes('/contents/')) return `git_content.${verb}`;
  if (pathname.includes('/git/trees')) return 'git_trees.get';
  if (pathname.includes('/git/commits') || pathname.includes('/commits') || pathname.includes('/compare')) {
    return `git_commits.${verb}`;
  }
  return `rest.${verb}`;
}

/** Annotates the active span, increments the rate-limit counter, and logs `PROVIDER_RATE_LIMITED`. */
export function recordProviderRateLimit(
  provider: ProviderName,
  operation: string,
  retryAfterSeconds?: number,
): void {
  const safeOp = sanitizeProviderOperation(operation);
  const retryAfter =
    typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
      ? Math.round(retryAfterSeconds)
      : undefined;

  const span = trace.getActiveSpan();
  if (span) {
    span.setAttribute('provider.name', provider);
    span.setAttribute('provider.operation', safeOp);
    span.setAttribute('provider.rate_limited', true);
    if (retryAfter !== undefined) span.setAttribute('provider.retry_after_s', retryAfter);
  }

  metrics
    .getMeter(PROVIDER_TELEMETRY_SCOPE)
    .createCounter(PROVIDER_RATE_LIMITED_METRIC)
    .add(1, { 'provider.name': provider, 'provider.operation': safeOp });

  logEvent('warn', 'PROVIDER_RATE_LIMITED', {
    'provider.name': provider,
    'provider.operation': safeOp,
    'provider.rate_limited': true,
    ...(retryAfter !== undefined ? { 'provider.retry_after_s': retryAfter } : {}),
  });
}

/** Records span attributes and request counters for an outbound provider response, delegating rate limits when hit. */
export function recordProviderResponse(
  provider: ProviderName,
  operation: string,
  statusCode: number,
  rateLimited = false,
  retryAfterSeconds?: number,
): void {
  const safeOp = sanitizeProviderOperation(operation);
  const span = trace.getActiveSpan();
  if (span) {
    span.setAttribute('provider.name', provider);
    span.setAttribute('provider.operation', safeOp);
    span.setAttribute('http.response.status_code', statusCode);
    span.setAttribute('provider.rate_limited', rateLimited);
  }

  metrics
    .getMeter(PROVIDER_TELEMETRY_SCOPE)
    .createCounter(PROVIDER_REQUEST_COUNT_METRIC)
    .add(1, {
      'provider.name': provider,
      'provider.operation': safeOp,
      'http.response.status_code': statusCode,
      'provider.rate_limited': rateLimited,
    });

  if (rateLimited) {
    recordProviderRateLimit(provider, safeOp, retryAfterSeconds);
  }
}

function seconds(value: string | null): number | undefined {
  return value !== null && /^\d+$/.test(value) ? Number(value) : undefined;
}

export function retryAfter(headers: Headers, now: number): number {
  const reset = headers.get('x-ratelimit-remaining') === '0' ? seconds(headers.get('x-ratelimit-reset')) : undefined;
  const wait =
    seconds(headers.get('retry-after')) ??
    (reset === undefined ? DEFAULT_GITHUB_RETRY_AFTER_SECONDS : Math.ceil(reset - now / 1_000));
  return Math.max(MIN_GITHUB_RETRY_AFTER_SECONDS, wait);
}

/** Returns `ApiFailure('RATE_LIMITED', retryAfter)` when `response` is HTTP `429` or quota-exhausted `403`. */
export function rateLimitFailure(response: Response, now = Date.now): ApiFailure | undefined {
  const limited =
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0'));
  if (!limited) return undefined;
  const delay = response.headers.get('x-ratelimit-remaining') === '0'
    ? retryAfter(response.headers, now()) : Number(response.headers.get('retry-after') ?? NaN);
  return new ApiFailure('RATE_LIMITED', delay);
}

/** Asserts that `value` is a non-null, non-array JSON object or throws `ApiFailure('PROVIDER_ERROR')`. */
export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApiFailure('PROVIDER_ERROR');
  }
  return value as Record<string, unknown>;
}

/** Returns `value` when it is a credential-free HTTPS URL string, or `null` otherwise. */
export function publicHttpsUrl(value: unknown): string | null {
  return typeof value === 'string' && httpsUrlRegex.test(value) ? value : null;
}
