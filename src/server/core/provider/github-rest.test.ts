import { context, logs, metrics, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import Type from 'typebox';
import { expect, it, vi } from 'vitest';
import { ApiFailure } from '../http/problems.js';
import { startBackendTelemetry } from '../telemetry/sdk.js';
import { createGitHubRest, lookup, payload } from './github-rest.js';
import {
  classifyProviderOperation,
  publicHttpsUrl,
  rateLimitFailure,
  record,
  sanitizeProviderOperation,
} from './http.js';

function setup(token: string, responses: Response[] = [], clock = { now: 0 }) {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  const sleep = vi.fn(async (_ms: number) => {});
  return { fetcher, sleep, rest: createGitHubRest({ token, fetcher, now: () => clock.now, sleep }) };
}

const linkedTo = (url: string) => ({ headers: { link: `<${url}>; rel="next", <${url}&last=1>; rel="last"` } });
const headers = { Authorization: 'Bearer ghu_headers', Accept: 'application/vnd.github+json', 'User-Agent': 'software-factory' };

it('validates provider payloads, converts NOT_FOUND lookups to null, and classifies provider operations safely', async () => {
  const NumberBox = Type.Object({ count: Type.Number() });
  expect(payload(NumberBox, { count: 3 })).toEqual({ count: 3 });
  expect(() => payload(NumberBox, { count: 'nope' })).toThrowError(expect.objectContaining({ code: 'PROVIDER_ERROR' }));

  await expect(lookup(Promise.resolve('found'))).resolves.toBe('found');
  await expect(lookup(Promise.reject(new ApiFailure('NOT_FOUND')))).resolves.toBeNull();
  await expect(lookup(Promise.reject(new ApiFailure('ACCESS_DENIED')))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });

  expect(sanitizeProviderOperation(' Issues.Get ')).toBe('issues.get');
  expect(sanitizeProviderOperation('123 invalid!')).toBe('other');

  expect(classifyProviderOperation('POST', '/graphql')).toBe('graphql');
  expect(classifyProviderOperation('POST', '/org/proj/_apis/wit/wiql')).toBe('wit.wiql');
  expect(classifyProviderOperation('GET', '/org/proj/_apis/wit/workitemtypes')).toBe('wit.states');
  expect(classifyProviderOperation('GET', '/org/proj/_apis/wit/workitems/1/comments')).toBe('wit.comments');
  expect(classifyProviderOperation('PATCH', '/org/proj/_apis/wit/workitems/1')).toBe('wit.patch');
  expect(classifyProviderOperation('GET', '/org/proj/_apis/git/repositories/r/pullrequests')).toBe('pulls.get');
  expect(classifyProviderOperation('POST', '/repos/o/n/issues/1/comments')).toBe('issues.comments');
  expect(classifyProviderOperation('GET', '/repos/o/n/pulls/1')).toBe('pulls.get');
  expect(classifyProviderOperation('GET', '/repos/o/n/labels')).toBe('labels.list');
  expect(classifyProviderOperation('GET', '/repos/o/n/assignees')).toBe('assignees.list');
  expect(classifyProviderOperation('GET', '/repos/o/n/git/refs/heads/main')).toBe('git_refs.get');
  expect(classifyProviderOperation('POST', '/repos/o/n/git/blobs')).toBe('git_content.post');
  expect(classifyProviderOperation('GET', '/repos/o/n/git/trees/abc')).toBe('git_trees.get');
  expect(classifyProviderOperation('GET', '/repos/o/n/compare/a...b')).toBe('git_commits.get');
  expect(classifyProviderOperation('???', 'http://[::1')).toBe('rest.other');

  expect(rateLimitFailure(new Response('', { status: 429, headers: { 'retry-after': '5' } })))
    .toMatchObject({ code: 'RATE_LIMITED', retryAfter: 5 });
  expect(rateLimitFailure(new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } })))
    .toMatchObject({ code: 'RATE_LIMITED' });
  expect(rateLimitFailure(new Response('', { status: 200 }))).toBeUndefined();

  expect(record({ ok: 1 })).toEqual({ ok: 1 });
  expect(() => record(null)).toThrowError(expect.objectContaining({ code: 'PROVIDER_ERROR' }));
  expect(() => record([1])).toThrowError(expect.objectContaining({ code: 'PROVIDER_ERROR' }));

  expect(publicHttpsUrl('https://github.com/org/repo')).toBe('https://github.com/org/repo');
  expect(publicHttpsUrl('http://github.com/org/repo')).toBeNull();
  expect(publicHttpsUrl('https://user@github.com/org/repo')).toBeNull();
  expect(publicHttpsUrl(42)).toBeNull();
});

it('sends bearer, accept and API version headers', async () => {
  const link = '<https://api.github.com/repositories/81/issues?page=2>; rel="next"';
  const { fetcher, rest } = setup('ghu_headers', [
    Response.json([{ number: 1 }], { headers: { link } }),
    Response.json({ id: 7 }, { status: 201 }),
    new Response(null, { status: 204 }),
  ]);
  expect(await rest.request('GET', '/repos/o/n/issues', { query: { state: 'all', creator_id: [7, 8] } }))
    .toEqual({ status: 200, data: [{ number: 1 }], link, etag: null });
  expect(await rest.request('POST', '/repos/o/n/issues', { body: { title: 'Piece' }, apiVersion: '2026-03-10' }))
    .toEqual({ status: 201, data: { id: 7 }, link: null, etag: null });
  expect(await rest.request('DELETE', '/repos/o/n/issues/1/assignees')).toEqual({ status: 204, data: null, link: null, etag: null });
  expect(fetcher).toHaveBeenNthCalledWith(1, 'https://api.github.com/repos/o/n/issues?state=all&creator_id=7&creator_id=8', {
    method: 'GET', redirect: 'manual', signal: expect.any(AbortSignal), headers: { ...headers, 'X-GitHub-Api-Version': '2022-11-28' },
  });
  expect(fetcher).toHaveBeenNthCalledWith(2, 'https://api.github.com/repos/o/n/issues', {
    method: 'POST', redirect: 'manual', signal: expect.any(AbortSignal), body: '{"title":"Piece"}',
    headers: { ...headers, 'X-GitHub-Api-Version': '2026-03-10', 'Content-Type': 'application/json' },
  });
});

it('requests the GitHub content object representation without changing the default or following redirects', async () => {
  const { fetcher, rest } = setup('example', [
    Response.json({ type: 'file', encoding: 'none', content: '', sha: 'a'.repeat(40) }),
    new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/image' } }),
    Response.json({ id: 7 }),
  ]);
  const accept = 'application/vnd.github.object+json' as const;
  expect((await rest.request('GET', '/repos/o/n/contents/image', { accept })).data)
    .toMatchObject({ type: 'file', encoding: 'none', content: '' });
  await expect(rest.request('GET', '/repos/o/n/contents/image', { accept }))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
  await rest.request('GET', '/repos/o/n');
  expect(fetcher.mock.calls.map(([, init]) => [new Headers(init?.headers).get('accept'), init?.redirect])).toEqual([
    [accept, 'manual'], [accept, 'manual'], ['application/vnd.github+json', 'manual'],
  ]);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('returns explicitly accepted error responses while still throwing RATE_LIMITED on quota-exhausted 403', async () => {
  const { rest } = setup('ghu_status', [
    Response.json({ failure_reason: 'RATE_LIMITED' }, { status: 429, headers: { 'retry-after': '9' } }),
    Response.json({ message: 'Forbidden by policy' }, { status: 403, headers: { 'x-ratelimit-remaining': '10' } }),
    Response.json({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'retry-after': '5' } }),
    Response.json({ message: 'Conflict' }, { status: 409 }),
  ]);
  await expect(rest.request('POST', '/repos/o/n/pulls/1/copilot-code-review', {
    acceptedStatuses: [409, 429],
  })).resolves.toEqual({ status: 429, data: { failure_reason: 'RATE_LIMITED' }, link: null, etag: null, retryAfter: 9 });
  await expect(rest.request('POST', '/repos/o/n/pulls/1/copilot-code-review', {
    acceptedStatuses: [403],
  })).resolves.toEqual({ status: 403, data: { message: 'Forbidden by policy' }, link: null, etag: null, retryAfter: 60 });
  await expect(rest.request('POST', '/repos/o/n/pulls/1/copilot-code-review', {
    acceptedStatuses: [403],
  })).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 5 });
  await expect(rest.request('POST', '/repos/o/n/pulls/1/copilot-code-review')).rejects.toMatchObject({
    code: 'INVALID_REQUEST',
  });
});

it('sends If-None-Match, accepts 304 without JSON parse error, and surfaces ETag headers', async () => {
  const { fetcher, rest } = setup('ghu_etag', [
    Response.json({ object: { sha: 'a'.repeat(40) } }, { headers: { etag: 'W/"ref-v1"' } }),
    new Response(null, { status: 304, headers: { etag: 'W/"ref-v1"' } }),
    new Response(null, { status: 304, headers: { etag: 'W/"ref-v1"' } }),
  ]);

  const initial = await rest.request<{ object: { sha: string } }>('GET', '/repos/o/n/git/ref/heads/branch', {
    accept: 'application/vnd.github.raw+json',
  });
  expect(initial).toEqual({ status: 200, data: { object: { sha: 'a'.repeat(40) } }, link: null, etag: 'W/"ref-v1"' });

  const notModified = await rest.request<{ object: { sha: string } }>('GET', '/repos/o/n/git/ref/heads/branch', {
    ifNoneMatch: 'W/"ref-v1"',
    acceptedStatuses: [304],
  });
  expect(notModified).toEqual({ status: 304, data: undefined, link: null, etag: 'W/"ref-v1"' });

  // Without 304 in acceptedStatuses, 304 still maps to NOT_FOUND as a 3xx redirect/non-ok response.
  await expect(rest.request('GET', '/repos/o/n/git/ref/heads/branch', {
    ifNoneMatch: 'W/"ref-v1"',
  })).rejects.toMatchObject({ code: 'NOT_FOUND' });

  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('accept')).toBe('application/vnd.github.raw+json');
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('if-none-match')).toBeNull();
  expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('if-none-match')).toBe('W/"ref-v1"');
});

const limitedAt = { now: 1_800_000_000_000 };
const exhausted = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000042' };

it('maps 403 with no remaining quota to RATE_LIMITED with retry-after', async () => {
  const { rest } = setup('ghu_quota', [
    new Response('', { status: 403, headers: exhausted }),
    new Response('', { status: 403, headers: { ...exhausted, 'retry-after': '7' } }),
    new Response('', { status: 429, headers: { ...exhausted, 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' } }),
    new Response('', { status: 429 }),
  ], limitedAt);
  for (const retryAfter of [42, 7, 42, 60]) {
    await expect(rest.request('GET', '/user')).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter });
  }
});

it('maps a 403 with retry-after and quota remaining to RATE_LIMITED', async () => {
  const { rest } = setup('ghu_retry_after', [
    new Response('', { status: 403, headers: { 'retry-after': '30', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '1800000600' } }),
  ], limitedAt);
  await expect(rest.request('POST', '/repos/o/n/issues', { body: {} })).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 30 });
});

it('maps a 403 secondary rate limit without headers to RATE_LIMITED after 60 seconds', async () => {
  const { rest } = setup('ghu_secondary', [
    Response.json({ message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }, { status: 403 }),
    Response.json({ message: 'Resource not accessible by integration' }, { status: 403, headers: { 'x-ratelimit-remaining': '12' } }),
    new Response('<p>secondary rate limit</p>', { status: 403 }),
  ]);
  await expect(rest.request('POST', '/repos/o/n/issues/1/comments', { body: {} }))
    .rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 60, message: 'RATE_LIMITED' });
  await expect(rest.request('GET', '/user')).rejects.toMatchObject({ code: 'ACCESS_DENIED', retryAfter: undefined, message: 'ACCESS_DENIED' });
  await expect(rest.request('GET', '/user')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});

it('waits at least one second when the reset time has passed', async () => {
  const { rest } = setup('ghu_past_reset', [
    new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' } }),
    new Response('', { status: 429, headers: { 'retry-after': '0' } }),
  ], limitedAt);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await expect(rest.request('GET', '/user')).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 1 });
  }
});

it('maps 404 and 410 to NOT_FOUND and 422 to INVALID_REQUEST', async () => {
  const { rest } = setup('ghu_missing', [
    new Response('', { status: 404 }), new Response('', { status: 410 }), new Response('{"message":"invalid"}', { status: 422 }),
  ]);
  await expect(rest.request('GET', '/repos/o/n/issues/1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(rest.request('GET', '/repos/o/n/issues/1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(rest.request('POST', '/repos/o/n/issues', { body: {} })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
});

it('maps 401 to AUTH_REQUIRED and other failures to PROVIDER_ERROR without upstream detail', async () => {
  const { rest } = setup('ghu_failures', [
    new Response('private', { status: 401 }),
    new Response('private', { status: 400 }),
    new Response('private', { status: 502 }),
    new Response('{"private":', { status: 200 }),
  ]);
  for (const code of ['AUTH_REQUIRED', 'PROVIDER_ERROR', 'PROVIDER_ERROR', 'PROVIDER_ERROR']) {
    await expect(rest.request('GET', '/user')).rejects.toMatchObject({ code, message: code });
  }
});

it('times out after 10 seconds as PROVIDER_ERROR', async () => {
  const timer = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal);
  try {
    const fetcher = vi.fn<typeof fetch>((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(timer.signal.reason); });
    }));
    const pending = createGitHubRest({ token: 'ghu_timeout', fetcher }).request('GET', '/user');
    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBe(timer.signal);
    timer.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    await expect(pending).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  } finally {
    timeout.mockRestore();
  }
});

it.each([
  ['GET', 301], ['POST', 307],
] as const)('maps a redirect to NOT_FOUND without following it (%s %i)', async (method, status) => {
  const { fetcher, rest } = setup(`ghu_redirect_${status}`, [
    new Response(null, { status, headers: { location: 'https://elsewhere.example/repos/o/n/issues/1' } }),
  ]);
  await expect(rest.request(method, '/repos/o/n/issues/1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://api.github.com/repos/o/n/issues/1',
    expect.objectContaining({ method, redirect: 'manual' }));
});

it('maps a network-level TypeError to PROVIDER_ERROR', async () => {
  const { fetcher, rest } = setup('ghu_network');
  fetcher.mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND api.github.com') }));
  await expect(rest.request('GET', '/repos/o/n')).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: 'PROVIDER_ERROR' });
});

it('skips real write delays in tests without losing cancellation before or during the wait', async () => {
  const { setTimeout: delay } = await import('node:timers/promises');
  await expect(delay(5_000, 'done', { signal: AbortSignal.timeout(1_000) })).resolves.toBe('done');

  const reason = new Error('cancelled');
  const aborted = { name: 'AbortError', code: 'ABORT_ERR', cause: reason };
  await expect(delay(5_000, 'never', { signal: AbortSignal.abort(reason) })).rejects.toMatchObject(aborted);
  const controller = new AbortController();
  const waiting = delay(5_000, 'never', { signal: controller.signal });
  controller.abort(reason);
  await expect(waiting).rejects.toMatchObject(aborted);
});

it('spaces writes with the same token by one second', async () => {
  const clock = { now: 50_000 };
  const { rest, sleep } = setup('ghu_spacing', Array.from({ length: 6 }, () => Response.json({})), clock);
  await rest.request('POST', '/repos/o/n/issues', { body: {} });
  await rest.request('PATCH', '/repos/o/n/issues/1', { body: {} });
  clock.now += 1_500;
  await rest.request('DELETE', '/repos/o/n/issues/1/assignees');
  await rest.request('GET', '/repos/o/n/issues/1');
  clock.now += 5_000;
  await Promise.all([rest.request('POST', '/repos/o/n/issues'), rest.request('POST', '/repos/o/n/issues')]);
  expect(sleep.mock.calls).toEqual([[1_000], [500], [1_000]]);
  const other = setup('ghu_other_writer', [Response.json({})], clock);
  await other.rest.request('POST', '/repos/o/n/issues');
  expect(other.sleep).not.toHaveBeenCalled();
});

it('follows Link pages and reports an incomplete listing at the cap', async () => {
  const { fetcher, rest } = setup('ghu_pages', [
    Response.json([1, 2], linkedTo('https://api.github.com/repositories/81/issues?state=all&per_page=100&page=2')),
    Response.json([3], linkedTo('https://api.github.com/repositories/81/issues?state=all&per_page=100&page=3')),
    Response.json({ check_runs: [4], total_count: 1 }),
  ]);
  expect(await rest.paginate('/repos/o/n/issues', { query: { state: 'all' }, maxPages: 2 }))
    .toEqual({ items: [1, 2, 3], complete: false });
  expect(await rest.paginate('/repos/o/n/commits/abc/check-runs', { key: 'check_runs', maxPages: 3, apiVersion: '2026-03-10' }))
    .toEqual({ items: [4], complete: true });
  expect(fetcher.mock.calls.map(([url, init]) => [url, init?.headers])).toEqual([
    ['https://api.github.com/repos/o/n/issues?state=all&per_page=100', expect.objectContaining({ 'X-GitHub-Api-Version': '2022-11-28' })],
    ['https://api.github.com/repositories/81/issues?state=all&per_page=100&page=2', expect.anything()],
    ['https://api.github.com/repos/o/n/commits/abc/check-runs?per_page=100', expect.objectContaining({ 'X-GitHub-Api-Version': '2026-03-10' })],
  ]);
});

it('never follows a next page to another origin and rejects pages that are not lists', async () => {
  const { fetcher, rest } = setup('ghu_foreign_pages', [
    Response.json([1], linkedTo('https://elsewhere.example/repositories/81/issues?page=2')),
    Response.json({ items: [] }),
    Response.json({ check_runs: null }),
  ]);
  await expect(rest.paginate('/repos/o/n/issues', { maxPages: 3 })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(fetcher).toHaveBeenCalledOnce();
  await expect(rest.paginate('/repos/o/n/issues', { maxPages: 3 })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(rest.paginate('/repos/o/n/commits/abc/check-runs', { key: 'check_runs', maxPages: 3 }))
    .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('can require a consistent reported collection size across all fetched pages', async () => {
  const next = linkedTo('https://api.github.com/repositories/81/actions/runs?page=2');
  const { rest } = setup('paged-runs', [
    Response.json({ workflow_runs: [1], total_count: 2 }),
    Response.json({ workflow_runs: [1], total_count: 3 }, next),
    Response.json({ workflow_runs: [2], total_count: 2 }),
    Response.json({ workflow_runs: [1], total_count: '1' }),
    Response.json({ workflow_runs: [1], total_count: 2 }, next),
    Response.json({ workflow_runs: [2], total_count: 2 }),
  ]);
  const list = () => rest.paginate('/repos/o/n/actions/runs', { key: 'workflow_runs', maxPages: 2, verifyTotal: true });
  expect((await list()).complete).toBe(false);
  expect((await list()).complete).toBe(false);
  expect((await list()).complete).toBe(false);
  expect(await list()).toEqual({ items: [1, 2], complete: true });
});

it('maps GraphQL errors', async () => {
  const { fetcher, rest, sleep } = setup('ghu_graphql', [
    Response.json({ data: { viewer: { login: 'requester' } } }),
    Response.json({ data: { node: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a node' }] }),
    Response.json({ data: null, errors: [{ type: 'NOT_FOUND' }, { type: 'FORBIDDEN' }] }),
    Response.json({ errors: [{ message: 'Something went wrong' }] }),
    Response.json({ data: null }),
    new Response('', { status: 401 }),
  ]);
  expect(await rest.graphql('query { viewer { login } }', { first: 1 })).toEqual({ viewer: { login: 'requester' } });
  for (const code of ['NOT_FOUND', 'PROVIDER_ERROR', 'PROVIDER_ERROR', 'PROVIDER_ERROR', 'AUTH_REQUIRED']) {
    await expect(rest.graphql('query { viewer { login } }', {})).rejects.toMatchObject({ code });
  }
  expect(fetcher).toHaveBeenNthCalledWith(1, 'https://api.github.com/graphql', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ query: 'query { viewer { login } }', variables: { first: 1 } }),
  }));
  expect(sleep).not.toHaveBeenCalled();
});

it('maps a GraphQL 200 rate-limit error to RATE_LIMITED with the right retry time', async () => {
  const { rest } = setup('ghu_graphql_limited', [
    Response.json({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded for user ID 42.' }] },
      { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000120' } }),
    Response.json({ data: null, errors: [{ type: 'RATE_LIMITED' }] }, { headers: { 'retry-after': '30', 'x-ratelimit-remaining': '4000' } }),
    Response.json({ errors: [{ message: 'You have exceeded a secondary rate limit. Please wait a few minutes.' }] }),
  ], limitedAt);
  for (const retryAfter of [120, 30, 60]) {
    await expect(rest.graphql('query { viewer { login } }', {}))
      .rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter, message: 'RATE_LIMITED' });
  }
});

it('maps GraphQL errors sent with an exhausted quota to RATE_LIMITED', async () => {
  const { rest } = setup('ghu_graphql_exhausted', [
    Response.json({ errors: [{ message: 'API rate limit exceeded for user ID 42.' }] }, { headers: exhausted }),
    Response.json({ data: { viewer: { login: 'requester' } } }, { headers: exhausted }),
  ], limitedAt);
  await expect(rest.graphql('query { viewer { login } }', {})).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 42 });
  expect(await rest.graphql('query { viewer { login } }', {})).toEqual({ viewer: { login: 'requester' } });
});

it('attributes HTTP-200 GraphQL rate limits to provider.github.request without mutating outer spans', async () => {
  const spans = new InMemorySpanExporter();
  const logExporter = new InMemoryLogRecordExporter();
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 60_000,
  });
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
    metricReaders: [reader],
    instrumentations: [],
  });
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { rest } = setup('ghu_graphql_otel_canary', [
    Response.json(
      { data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] },
      { headers: { 'retry-after': '30', 'x-ratelimit-remaining': '4000' } },
    ),
  ], limitedAt);

  try {
    await trace.getTracer('test').startActiveSpan(
      'run.phase',
      { attributes: { 'provider.operation': 'outer_op' } },
      async (outer) => {
        try {
          await expect(rest.graphql('query { viewer { login } }', {}))
            .rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 30 });
        } finally {
          outer.end();
        }
      },
    );

    const exported = spans.getFinishedSpans();
    const requestSpan = exported.find((span) => span.name === 'provider.github.request');
    const outerSpan = exported.find((span) => span.name === 'run.phase');
    expect(requestSpan).toBeDefined();
    expect(outerSpan).toBeDefined();
    expect(requestSpan?.parentSpanContext?.spanId).toBe(outerSpan?.spanContext().spanId);
    expect(requestSpan?.status.code).toBe(SpanStatusCode.ERROR);
    expect(requestSpan?.attributes).toMatchObject({
      'provider.name': 'github',
      'provider.operation': 'graphql',
      'http.response.status_code': 200,
      'provider.rate_limited': true,
      'provider.retry_after_s': 30,
      'operation.outcome': 'failure',
    });
    expect(outerSpan?.attributes['provider.operation']).toBe('outer_op');
    expect(outerSpan?.attributes['provider.rate_limited']).toBeUndefined();

    const rateLimitLog = logExporter.getFinishedLogRecords().find((entry) => entry.body === 'PROVIDER_RATE_LIMITED');
    expect(rateLimitLog?.attributes).toMatchObject({
      'provider.name': 'github',
      'provider.operation': 'graphql',
      'provider.rate_limited': true,
      'provider.retry_after_s': 30,
      span_id: requestSpan?.spanContext().spanId,
    });

    const collected = JSON.stringify(await reader.collect());
    expect(collected).toContain('factory.provider.request.rate_limited');
    expect(collected).toContain('factory.provider.request.count');
    expect(JSON.stringify([exported, logExporter.getFinishedLogRecords()])).not.toContain('ghu_graphql_otel_canary');
  } finally {
    errorSpy.mockRestore();
    await telemetry.shutdown();
    trace.disable();
    logs.disable();
    metrics.disable();
    propagation.disable();
    context.disable();
  }
});
