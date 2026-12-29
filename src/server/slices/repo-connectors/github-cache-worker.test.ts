import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { expect, it, onTestFinished, vi } from 'vitest';
import { startBackendTelemetry } from '../../core/telemetry/sdk.js';
import { createGitHubCacheWorker } from './github-cache-worker.js';

const owner = { id: 'owner' };
const checked = { id: 'a', provider: 'github', host: 'github.com', access: 'checked', state: 'connected', generation: 1 } as const;

function fixture(prepare: (requester: typeof owner, id: string) => Promise<void>) {
  vi.useFakeTimers();
  const worker = createGitHubCacheWorker({
    owner: () => owner,
    connections: () => [
      checked, { ...checked, id: 'local', provider: 'local_git', host: 'local' },
      { ...checked, id: 'enterprise', host: 'enterprise.test' },
      { ...checked, id: 'revoked', access: 'denied' }, { ...checked, id: 'expired', access: 'unchecked' },
      { ...checked, id: 'b' },
    ],
    cache: { prepare, stop() {}, async refreshForRun() { return { kind: 'unavailable', reason: 'CACHE_FULL' }; } },
  });
  onTestFinished(() => { worker.stop(); vi.useRealTimers(); });
  return worker;
}

it('visits only eligible GitHub connections on startup and every 15 minutes despite an individual failure', async () => {
  const visits: string[] = [];
  const worker = fixture(async (_, id) => {
    visits.push(id);
    if (id === 'a') throw new Error('offline');
  });
  worker.start();
  worker.start();
  await vi.advanceTimersByTimeAsync(899_999);
  expect(visits).toEqual(['a', 'b']);
  await vi.advanceTimersByTimeAsync(1);
  expect(visits).toEqual(['a', 'b', 'a', 'b']);
  worker.stop();
  await vi.advanceTimersByTimeAsync(900_000);
  expect(visits).toHaveLength(4);
});

it('never queues missed sweeps or the rest of a stopped sweep behind a slow connection', async () => {
  const slow = Promise.withResolvers<void>();
  const visits: string[] = [];
  const worker = fixture(async (_, id) => {
    visits.push(id);
    if (id === 'a') await slow.promise;
  });
  worker.start();
  await vi.advanceTimersByTimeAsync(3 * 900_000);
  expect(visits).toEqual(['a']);
  slow.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(visits).toEqual(['a', 'b']);
  await vi.advanceTimersByTimeAsync(899_999);
  expect(visits).toEqual(['a', 'b', 'a', 'b']);
});

it('discards the outstanding sweep and refuses launches after shutdown', async () => {
  const slow = Promise.withResolvers<void>();
  const visits: string[] = [];
  const worker = fixture(async (_, id) => { visits.push(id); await slow.promise; });
  worker.start();
  await vi.advanceTimersByTimeAsync(1);
  worker.stop();
  slow.resolve();
  await vi.advanceTimersByTimeAsync(900_000);
  expect(visits).toEqual(['a']);
  await expect(worker.refreshForRun(owner, 'a', 1)).rejects.toMatchObject({ name: 'AbortError' });
});

it('runs the startup sweep of a restarted worker once the stopped sweep has unwound', async () => {
  const slow = Promise.withResolvers<void>();
  const visits: string[] = [];
  const worker = fixture(async (_, id) => { visits.push(id); if (visits.length === 1) await slow.promise; });
  worker.start();
  await vi.advanceTimersByTimeAsync(1);
  worker.stop();
  worker.start();
  await vi.advanceTimersByTimeAsync(1);
  expect(visits).toEqual(['a']);
  slow.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(visits).toEqual(['a', 'a', 'b']);
});

it('counts degraded launch refreshes as failures without sending source details to metrics', async () => {
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 60_000,
  });
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    metricReaders: [reader], instrumentations: [],
  });
  const source = { branch: 'fixture-branch', sha: 'a'.repeat(40), verifiedAt: 1 };
  const worker = createGitHubCacheWorker({
    connections: () => [], owner: () => owner,
    cache: {
      async prepare() {}, stop() {},
      async refreshForRun(_, id) {
        if (id === 'stale') return { kind: 'stale', source, reason: 'NETWORK' };
        if (id === 'unavailable') return { kind: 'unavailable', reason: 'FETCH_FAILED' };
        return { kind: 'fresh', source };
      },
    },
  });
  try {
    for (const id of ['fresh', 'stale', 'unavailable']) await worker.refreshForRun(owner, id, 1);
    const collected = await reader.collect();
    const operations = collected.resourceMetrics.scopeMetrics.flatMap(scope => scope.metrics)
      .find(metric => metric.descriptor.name === 'factory.domain.operations');
    const points = operations?.dataPoints.filter(point => point.attributes['operation.name'] === 'repo.cache.launch');
    expect(Object.fromEntries((points ?? []).map(point => [point.attributes['operation.outcome'], point.value])))
      .toEqual({ success: 1, failure: 2 });
    expect(JSON.stringify(collected)).not.toMatch(/fixture-branch|a{40}/);
  } finally {
    worker.stop();
    await telemetry.shutdown();
    trace.disable();
    logs.disable();
    metrics.disable();
    propagation.disable();
    context.disable();
  }
});
