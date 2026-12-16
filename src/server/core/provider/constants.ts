import type { ProblemCode } from '../http/problems.js';

/** OpenTelemetry meter scope used for outbound provider request and rate-limit counters. */
export const PROVIDER_TELEMETRY_SCOPE = 'software-factory.provider';

/** Outbound `User-Agent` header sent on GitHub and Azure DevOps REST/GraphQL requests. */
export const PROVIDER_USER_AGENT = 'software-factory';

/** Counter instrument tracking total outbound provider HTTP/GraphQL responses. */
export const PROVIDER_REQUEST_COUNT_METRIC = 'factory.provider.request.count';

/** Counter instrument tracking rate-limited outbound provider HTTP/GraphQL responses. */
export const PROVIDER_RATE_LIMITED_METRIC = 'factory.provider.request.rate_limited';

/** Anchored pattern matching low-cardinality provider operation labels (`1..48` lowercase chars). */
export const SAFE_PROVIDER_OPERATION_PATTERN = /^[a-z][a-z0-9_.-]{0,47}$/;

/** Synthetic base URL used when normalizing relative provider request paths with `new URL(...)`. */
export const FALLBACK_PROVIDER_URL_BASE = 'https://provider.local';

/** Default base origin for GitHub.com REST and GraphQL API requests. */
export const DEFAULT_GITHUB_API_ORIGIN = 'https://api.github.com';

/** Default `X-GitHub-Api-Version` header sent when callers do not request a newer version. */
export const DEFAULT_GITHUB_API_VERSION = '2022-11-28';

/** Default `Accept` media type for GitHub REST JSON responses. */
export const GITHUB_JSON_ACCEPT = 'application/vnd.github+json';

/** Per-request timeout in milliseconds enforced on GitHub REST and GraphQL calls. */
export const GITHUB_REQUEST_TIMEOUT_MS = 10_000;

/** Minimum spacing in milliseconds between mutating GitHub REST requests sharing the same token digest. */
export const GITHUB_WRITE_SPACING_MS = 1_000;

/** Page size (`per_page`) requested when paginating GitHub REST collections. */
export const GITHUB_PAGE_SIZE = 100;

/** Fallback `Retry-After` wait in seconds when GitHub omits reset/retry headers on a rate-limited response. */
export const DEFAULT_GITHUB_RETRY_AFTER_SECONDS = 60;

/** Floor in seconds applied to computed GitHub `Retry-After` intervals when `x-ratelimit-reset` is in the past. */
export const MIN_GITHUB_RETRY_AFTER_SECONDS = 1;

/** Case-insensitive substring identifying GitHub secondary rate-limit `403` error payloads. */
export const SECONDARY_RATE_LIMIT_PATTERN = /secondary rate limit/i;

/** RFC 8288 `Link` header pattern extracting the `rel="next"` pagination URL. */
export const LINK_NEXT_PATTERN = /<([^<>]+)>;\s*rel="next"/;

/** Mapping from upstream GitHub HTTP status codes to normalized {@link ProblemCode} values. */
export const GITHUB_STATUS_PROBLEM_MAP: ReadonlyMap<number, ProblemCode> = new Map<number, ProblemCode>([
  [401, 'AUTH_REQUIRED'],
  [403, 'ACCESS_DENIED'],
  [404, 'NOT_FOUND'],
  [405, 'INVALID_REQUEST'],
  [409, 'INVALID_REQUEST'],
  [410, 'NOT_FOUND'],
  [422, 'INVALID_REQUEST'],
]);
