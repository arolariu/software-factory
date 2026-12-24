import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { expect, it, vi } from 'vitest';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { startBackendTelemetry } from '../../core/telemetry/sdk.js';
import { createAccessChecks } from './access-checks.js';
import type { RepositoryAccess } from './provider.js';

type Connection = ConnectionsDto['items'][number];
const requester = { id: 'user' };
const minute = 60_000;
const listed = (id: string, access: Connection['access'], state: Connection['state'] = 'connected'): Connection => ({
  id, repoId: `repo-${id}`, name: `org/${id}`, provider: 'github', host: 'github.com',
  repositoryUrl: `https://github.com/org/${id}`, accountLabel: 'me', state, access,
});

// The requester's connections: a was checked a minute ago, b twenty minutes ago and c never. Each resolves at its own
// generation, and the connections listed after a check show what it recorded.
function world(extra: Connection[] = []) {
  const items = [listed('a', 'checked'), listed('b', 'unchecked'), listed('c', 'unchecked'), ...extra];
  const checkedAt: Record<string, number> = { a: 1_800_000 - minute, b: 1_800_000 - 20 * minute };
  const generations: Record<string, number> = { a: 1, b: 2, c: 3 };
  const record = (id: string, change: Partial<Pick<Connection, 'state' | 'access'>>) => {
    const index = items.findIndex((item) => item.id === id);
    items[index] = { ...items[index]!, ...change };
  };
  const ports = {
    connections: vi.fn(() => ({ items: [...items] })),
    resolve: vi.fn((id: string): RepositoryAccess | undefined => ({
      id, repoId: `repo-${id}`, generation: generations[id] ?? 1, grantId: `grant-${id}`, provider: 'github',
      repositoryId: id, scope: 'org', target: { host: 'github.com', scope: 'org', project: null, name: id },
    })),
    checkedAt: vi.fn((id: string) => checkedAt[id] ?? null),
    verify: vi.fn(async (_connection: RepositoryAccess, _requester: Requester) => undefined),
    deny: vi.fn((id: string) => record(id, { state: 'needs_auth', access: 'denied' })),
    recordVerification: vi.fn((id: string) => record(id, { access: 'checked' })),
    now: () => 1_800_000,
  };
  const verified = () => ports.verify.mock.calls.map(([{ id }]) => id);
  return { ports, verified, checkAccess: createAccessChecks(ports) };
}

it("checks only connections that weren't checked recently", async () => {
  const { ports, verified, checkAccess } = world();
  const answer = await checkAccess(requester, null);
  expect(verified()).toEqual(['b', 'c']);
  expect(ports.recordVerification.mock.calls).toEqual([['b', requester, 2], ['c', requester, 3]]);
  expect(answer).toEqual({ items: [listed('a', 'checked'), listed('b', 'checked'), listed('c', 'checked')] });
});

it('checks a connection whose last check lies in the future', async () => {
  const { ports, verified, checkAccess } = world();
  // The clock moved back after a was checked, so its check lies a minute ahead. b was checked at this very moment.
  const checkedAt: Record<string, number> = { a: 1_800_000 + minute, b: 1_800_000 };
  ports.checkedAt.mockImplementation((id) => checkedAt[id] ?? null);
  await checkAccess(requester, null);
  expect(verified()).toEqual(['a', 'c']);
});

it('checks a named connection whatever its age', async () => {
  const { ports, verified, checkAccess } = world();
  await checkAccess(requester, 'a');
  expect(verified()).toEqual(['a']);
  expect(ports.recordVerification).toHaveBeenCalledExactlyOnceWith('a', requester, 1);
});

it('marks a denied repository, and leaves a failed check as it was', async () => {
  const { ports, checkAccess } = world();
  ports.verify.mockImplementation(async ({ id }) => {
    throw new ApiFailure(id === 'b' ? 'ACCESS_DENIED' : 'PROVIDER_ERROR');
  });
  const answer = await checkAccess(requester, null);
  expect(ports.verify).toHaveBeenCalledTimes(2);
  expect(ports.deny).toHaveBeenCalledExactlyOnceWith('b', requester, 2);
  expect(ports.recordVerification).not.toHaveBeenCalled();
  expect(answer.items.map(({ id, access }) => [id, access])).toEqual([['a', 'checked'], ['b', 'denied'], ['c', 'unchecked']]);
});

it('skips denied and removing connections', async () => {
  const { verified, checkAccess } = world([listed('d', 'denied', 'needs_auth'), listed('e', 'unchecked', 'removing')]);
  await checkAccess(requester, null);
  expect(verified()).toEqual(['b', 'c']);
});

it("refuses a connection that isn't the requester's", async () => {
  const { ports, checkAccess } = world();
  await expect(checkAccess(requester, 'missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(ports.resolve).not.toHaveBeenCalled();
  expect(ports.verify).not.toHaveBeenCalled();
});

it('checks connections concurrently', async () => {
  const { ports, checkAccess } = world();
  const release: (() => void)[] = [];
  ports.verify.mockImplementation(() => new Promise((resolve) => { release.push(() => resolve(undefined)); }));
  const checking = checkAccess(requester, null);
  await vi.waitFor(() => expect(ports.verify).toHaveBeenCalledTimes(2));
  release.forEach((done) => done());
  await checking;
  expect(ports.recordVerification).toHaveBeenCalledTimes(2);
});

it("keeps checking the others when a connection can't be resolved", async () => {
  const { ports, verified, checkAccess } = world([listed('d', 'unchecked')]);
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  try {
    const resolve = ports.resolve.getMockImplementation()!;
    ports.resolve.mockImplementation((id) => {
      if (id === 'b') throw new Error('Unreadable connection');
      return id === 'c' ? undefined : resolve(id);
    });
    const answer = await checkAccess(requester, null);
    expect(verified()).toEqual(['d']);
    expect(ports.recordVerification).toHaveBeenCalledExactlyOnceWith('d', requester, 1);
    expect(ports.deny).not.toHaveBeenCalled();
    const errorLogs = exporter.getFinishedLogRecords().filter(
      (r) => r.severityText === 'ERROR' && r.body === 'OPERATION_FAILED' && r.attributes['error.code'] === 'REPOSITORY_ACCESS_CHECK_FAILED',
    );
    expect(errorLogs).toHaveLength(1);
    expect(answer.items.map(({ access }) => access)).toEqual(['checked', 'unchecked', 'unchecked', 'checked']);
  } finally {
    logs.disable();
  }
});

it('logs unexpected verification failures and skips logging ApiFailure errors', async () => {
  const { ports, checkAccess } = world();
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  try {
    ports.verify.mockImplementation(async ({ id }) => {
      if (id === 'b') throw 'string failure';
      throw new ApiFailure('PROVIDER_ERROR');
    });
    await checkAccess(requester, null);
    const errorLogs = exporter.getFinishedLogRecords().filter(
      (r) => r.severityText === 'ERROR' && r.body === 'OPERATION_FAILED' && r.attributes['error.code'] === 'REPOSITORY_ACCESS_CHECK_FAILED',
    );
    expect(errorLogs).toHaveLength(1);
  } finally {
    logs.disable();
  }
});

it('shares an in-flight check when two calls overlap on the same connection', async () => {
  const { ports, checkAccess } = world();
  let finish!: () => void;
  ports.verify.mockImplementation(() => new Promise((resolve) => { finish = () => resolve(undefined); }));
  const first = checkAccess(requester, 'b');
  const second = checkAccess(requester, 'b');
  await vi.waitFor(() => expect(ports.verify).toHaveBeenCalledTimes(1));
  finish();
  const [one, two] = await Promise.all([first, second]);
  expect(ports.verify).toHaveBeenCalledTimes(1);
  expect(ports.recordVerification).toHaveBeenCalledTimes(1);
  expect(one.items.find(({ id }) => id === 'b')?.access).toBe('checked');
  expect(two.items.find(({ id }) => id === 'b')?.access).toBe('checked');
});

it('treats checks at exactly 4 minutes as due and under 4 minutes as recent', async () => {
  const { ports, verified, checkAccess } = world();
  const checkedAt: Record<string, number> = { a: 1_800_000 - (4 * minute - 1), b: 1_800_000 - 4 * minute, c: 1_800_000 - 2 * minute };
  ports.checkedAt.mockImplementation((id) => checkedAt[id] ?? null);
  await checkAccess(requester, null);
  expect(verified()).toEqual(['b']);
});

it('records failure outcome on repo.access_check spans and metrics for unexpected and ApiFailure errors', async () => {
  const spans = new InMemorySpanExporter();
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 60_000,
  });
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    metricReaders: [reader],
    instrumentations: [],
  });
  try {
    const { ports, checkAccess } = world();
    ports.verify.mockImplementation(async ({ id }) => {
      if (id === 'b') throw new Error('unexpected network failure');
      throw new ApiFailure('PROVIDER_ERROR');
    });
    await checkAccess(requester, null);

    const checkSpans = spans.getFinishedSpans().filter((s) => s.name === 'repo.access_check');
    expect(checkSpans).toHaveLength(2);
    const unexpectedSpan = checkSpans.find((s) => s.attributes['connection.id'] === 'b');
    const apiFailureSpan = checkSpans.find((s) => s.attributes['connection.id'] === 'c');
    expect(unexpectedSpan?.attributes['operation.outcome']).toBe('failure');
    expect(unexpectedSpan?.status).toMatchObject({ code: 2, message: 'REPOSITORY_ACCESS_CHECK_FAILED' });
    expect(apiFailureSpan?.attributes['operation.outcome']).toBe('failure');
    expect(apiFailureSpan?.status.code).toBe(2);

    const collected = await reader.collect();
    const domainOps = collected.resourceMetrics.scopeMetrics
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'factory.domain.operations');
    const accessCheckPoints = domainOps?.dataPoints.filter((dp) => dp.attributes['operation.name'] === 'repo.access_check') ?? [];
    expect(accessCheckPoints).toHaveLength(1);
    expect(accessCheckPoints[0]?.attributes['operation.outcome']).toBe('failure');
    expect(accessCheckPoints[0]?.value).toBe(2);
  } finally {
    await telemetry.shutdown();
    trace.disable();
    logs.disable();
    metrics.disable();
    propagation.disable();
    context.disable();
  }
});

it('preserves safe error type, code/fallback, stack frames, and connection.id for unexpected access-check failures', async () => {
  const { ports, checkAccess } = world();
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  try {
    ports.verify.mockImplementation(async ({ id }) => {
      if (id === 'b') {
        throw Object.assign(new TypeError('secret-canary-with-code'), { code: 'ECONNRESET' });
      }
      throw new RangeError('secret-canary-without-code');
    });
    await checkAccess(requester, null);

    const errorLogs = exporter.getFinishedLogRecords().filter(
      (r) => r.severityText === 'ERROR' && r.body === 'OPERATION_FAILED',
    );
    expect(errorLogs).toHaveLength(2);

    const coded = errorLogs.find((r) => r.attributes['connection.id'] === 'b');
    expect(coded?.attributes).toMatchObject({
      'connection.id': 'b',
      'error.type': 'TypeError',
      'error.code': 'ECONNRESET',
      'reason.code': 'REPOSITORY_ACCESS_CHECK_FAILED',
    });
    expect(Array.isArray(coded?.attributes['error.frames'])).toBe(true);
    expect((coded?.attributes['error.frames'] as string[]).length).toBeGreaterThan(0);

    const fallback = errorLogs.find((r) => r.attributes['connection.id'] === 'c');
    expect(fallback?.attributes).toMatchObject({
      'connection.id': 'c',
      'error.type': 'RangeError',
      'error.code': 'REPOSITORY_ACCESS_CHECK_FAILED',
      'reason.code': 'REPOSITORY_ACCESS_CHECK_FAILED',
    });
    expect(Array.isArray(fallback?.attributes['error.frames'])).toBe(true);
    expect((fallback?.attributes['error.frames'] as string[]).length).toBeGreaterThan(0);

    const serialized = JSON.stringify(errorLogs);
    expect(serialized).not.toContain('secret-canary-with-code');
    expect(serialized).not.toContain('secret-canary-without-code');
  } finally {
    logs.disable();
  }
});
