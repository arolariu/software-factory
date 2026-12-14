import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { describe, expect, it, vi } from 'vitest';
import { startBackendTelemetry } from '../../telemetry/sdk.js';
import type { LocalSessionEventRecord } from '../types.js';
import { createConsoleEventBus, type ConsoleStreamMessage } from './console-bus.js';

function makeEvent(runId: string, seq: number): LocalSessionEventRecord {
  return {
    seq,
    runId,
    sessionRowId: 'sess-1',
    kind: 'status',
    payload: { status: 'running' },
    occurredAt: 1_000 + seq,
  };
}

describe('createConsoleEventBus', () => {
  it('delivers published events and done notices strictly to subscribers of that run', () => {
    const bus = createConsoleEventBus();
    const run1Events: ConsoleStreamMessage[] = [];
    const run2Events: ConsoleStreamMessage[] = [];

    const unsub1 = bus.subscribe('run-1', (msg) => run1Events.push(msg));
    const unsub2 = bus.subscribe('run-2', (msg) => run2Events.push(msg));

    const ev1 = makeEvent('run-1', 1);
    const ev2 = makeEvent('run-2', 2);
    bus.publish(ev1);
    bus.publish(ev2);
    bus.notifyDone('run-1', 'completed');

    expect(run1Events).toEqual([
      { type: 'event', event: ev1 },
      { type: 'done', runId: 'run-1', state: 'completed' },
    ]);
    expect(run2Events).toEqual([{ type: 'event', event: ev2 }]);

    unsub1();
    // Double unsubscribe is a safe no-op
    unsub1();
    bus.publish(makeEvent('run-1', 3));
    expect(run1Events).toHaveLength(2);

    const extra: ConsoleStreamMessage[] = [];
    const unsub2b = bus.subscribe('run-2', (msg) => extra.push(msg));
    unsub2();
    const ev2b = makeEvent('run-2', 4);
    bus.publish(ev2b);
    expect(extra).toEqual([{ type: 'event', event: ev2b }]);
    unsub2b();
    // Publishing with zero subscribers is a clean no-op
    bus.publish(makeEvent('run-2', 5));
    bus.notifyDone('run-2', 'stopped');
  });

  it('isolates throwing listeners so other subscribers still receive events', () => {
    const bus = createConsoleEventBus();
    const received: ConsoleStreamMessage[] = [];
    bus.subscribe('run-1', () => {
      throw new Error('broken socket');
    });
    bus.subscribe('run-1', (msg) => received.push(msg));

    const ev = makeEvent('run-1', 10);
    bus.publish(ev);
    expect(received).toEqual([{ type: 'event', event: ev }]);
  });

  it('tracks active streams and closes all cleanly on shutdown', () => {
    const bus = createConsoleEventBus();
    const close1 = vi.fn(() => {
      throw new Error('already closed');
    });
    const close2 = vi.fn();

    expect(bus.activeStreamCount()).toBe(0);
    const untrack1 = bus.trackStream(close1);
    const untrack2 = bus.trackStream(close2);
    expect(bus.activeStreamCount()).toBe(2);

    bus.closeAllStreams();
    expect(close1).toHaveBeenCalledOnce();
    expect(close2).toHaveBeenCalledOnce();
    expect(bus.activeStreamCount()).toBe(0);

    // Untracking after closeAllStreams is safe and idempotent
    untrack1();
    untrack2();
    expect(bus.activeStreamCount()).toBe(0);

    const close3 = vi.fn();
    const untrack3 = bus.trackStream(close3);
    expect(bus.activeStreamCount()).toBe(1);
    untrack3();
    expect(bus.activeStreamCount()).toBe(0);
    bus.closeAllStreams();
    expect(close3).not.toHaveBeenCalled();
  });

  it('observes factory.sse.streams.active across active buses without leaking after close', async () => {
    const reader = new PeriodicExportingMetricReader({
      exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
      exportIntervalMillis: 60_000,
    });
    const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
      metricReaders: [reader],
      instrumentations: [],
    });

    const bus1 = createConsoleEventBus();
    const bus2 = createConsoleEventBus();
    try {
      const u1 = bus1.trackStream(() => {});
      const u2 = bus2.trackStream(() => {});
      const readGauge = async () => {
        const collected = await reader.collect();
        return collected.resourceMetrics.scopeMetrics
          .flatMap((sm) => sm.metrics)
          .find((m) => m.descriptor.name === 'factory.sse.streams.active')
          ?.dataPoints[0]?.value;
      };
      expect(await readGauge()).toBe(2);
      u1();
      expect(await readGauge()).toBe(1);
      bus2.closeAllStreams();
      u2();
      expect(await readGauge()).toBe(0);
    } finally {
      bus1.closeAllStreams();
      bus2.closeAllStreams();
      await telemetry.shutdown();
      trace.disable();
      logs.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
    }
  });
});
