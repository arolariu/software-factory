import { metrics, trace } from '@opentelemetry/api';
import { ApiFailure } from './http/problems.js';
import { logEvent } from './telemetry/logger.js';

export type ProviderName = 'github' | 'azure_devops' | 'mcp';

const PROVIDER_SCOPE = 'software-factory.provider';
const SAFE_PROVIDER_OPERATION = /^[a-z][a-z0-9_.-]{0,47}$/;

export const bearerHeaders = (accessToken: string) => ({
  Accept: 'application/json',
  Authorization: `Bearer ${accessToken}`,
  'User-Agent': 'software-factory',
});

export function sanitizeProviderOperation(operation: string): string {
  const normalized = operation.trim().toLowerCase();
  return SAFE_PROVIDER_OPERATION.test(normalized) ? normalized : 'other';
}

export function classifyProviderOperation(method: string, urlOrPath: string): string {
  let pathname: string;
  try {
    pathname = new URL(urlOrPath, 'https://provider.local').pathname.toLowerCase();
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

export function recordProviderRateLimit(
  provider: ProviderName,
  operation: string,
  retryAfterSeconds?: number,
): void {
  const safeOp = sanitizeProviderOperation(operation);
  const retryAfter = typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
    ? Math.round(retryAfterSeconds)
    : undefined;

  const span = trace.getActiveSpan();
  if (span) {
    span.setAttribute('provider.name', provider);
    span.setAttribute('provider.operation', safeOp);
    span.setAttribute('provider.rate_limited', true);
    if (retryAfter !== undefined) span.setAttribute('provider.retry_after_s', retryAfter);
  }

  metrics.getMeter(PROVIDER_SCOPE)
    .createCounter('factory.provider.request.rate_limited')
    .add(1, { 'provider.name': provider, 'provider.operation': safeOp });

  logEvent('warn', 'PROVIDER_RATE_LIMITED', {
    'provider.name': provider,
    'provider.operation': safeOp,
    'provider.rate_limited': true,
    ...(retryAfter !== undefined ? { 'provider.retry_after_s': retryAfter } : {}),
  });
}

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

  metrics.getMeter(PROVIDER_SCOPE)
    .createCounter('factory.provider.request.count')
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

export function rateLimitFailure(response: Response): ApiFailure | undefined {
  const limited = response.status === 429 || (response.status === 403 &&
    (response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0'));
  return limited ? new ApiFailure('RATE_LIMITED', Number(response.headers.get('retry-after') ?? NaN)) : undefined;
}

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ApiFailure('PROVIDER_ERROR');
  return value as Record<string, unknown>;
}

export function publicHttpsUrl(value: unknown): string | null {
  return typeof value === 'string' && /^https:\/\/[^\s/@\\?#]+(?:[/?#][^\s\\]*)?$/.test(value) ? value : null;
}
