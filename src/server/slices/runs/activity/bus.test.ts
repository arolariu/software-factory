import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { describe, expect, it, vi } from 'vitest';
import { startBackendTelemetry } from '../../../core/telemetry/sdk.js';
import type { ActivityEventRecord } from './types.js';
import { createActivityEventBus, type ActivityStreamMessage } from './bus.js';

function makeEvent(runId: string, seq: number): ActivityEventRecord {
  return {
    seq,
    runId,
    pieceId: null,
    sessionRowId: 'sess-1',
    runtimeSource: 'factory_managed',
    eventId: `sdk:evt-${seq}`,
    sourceVersion: null,
    parentEventId: null,
    sdkType: 'tool.execution_start',
    category: 'tool',
    level: 3,
    status: 'running',
    title: `Tool start #${seq}`,
    payload: { toolName: 'view' },
    occurredAt: 1_000 + seq,
  };
}

describe('createActivityEventBus', () => {
  it('delivers published events and finalized notices strictly to subscribers of that run', () => {
    const bus = createActivityEventBus();
    const run1Messages: ActivityStreamMessage[] = [];
    const run2Messages: ActivityStreamMessage[] = [];

    const unsub1 = bus.subscribe('run-1', (msg) => run1Messages.push(msg));
    const unsub2 = bus.subscribe('run-2', (msg) => run2Messages.push(msg));

    const ev1 = makeEvent('run-1', 1);
    const ev2 = makeEvent('run-2', 2);
    bus.publish(ev1);
    bus.publish(ev2);
    bus.notifyFinalized('run-1', 'completed');

    expect(run1Messages).toEqual([
      { type: 'event', event: ev1 },
      { type: 'done', runId: 'run-1', state: 'completed', finalized: true },
    ]);
    expect(run2Messages).toEqual([{ type: 'event', event: ev2 }]);

    unsub1();
    // Double unsubscribe is a safe no-op.
    unsub1();
    bus.publish(makeEvent('run-1', 3));
    expect(run1Messages).toHaveLength(2);

    const extra: ActivityStreamMessage[] = [];
    const unsub2b = bus.subscribe('run-2', (msg) => extra.push(msg));
    unsub2();
    const ev2b = makeEvent('run-2', 4);
    bus.publish(ev2b);
    expect(extra).toEqual([{ type: 'event', event: ev2b }]);

    unsub2b();
    // Publishing or notifying with zero subscribers is a clean no-op.
    bus.publish(makeEvent('run-2', 5));
    bus.notifyFinalized('run-2', 'stopped');
  });

  it('isolates throwing listeners and handles unsubscribe during dispatch', () => {
    const bus = createActivityEventBus();
    const received: ActivityStreamMessage[] = [];

    bus.subscribe('run-1', () => {
      throw new Error('broken socket');
    });

    let unsubSelf: (() => void) | undefined;
    unsubSelf = bus.subscribe('run-1', () => {
      unsubSelf?.();
    });

    bus.subscribe('run-1', (msg) => received.push(msg));

    const ev = makeEvent('run-1', 10);
    bus.publish(ev);
    bus.notifyFinalized('run-1', 'failed');

    expect(received).toEqual([
      { type: 'event', event: ev },
      { type: 'done', runId: 'run-1', state: 'failed', finalized: true },
    ]);
  });

  it('tracks active streams and closes all cleanly on shutdown', () => {
    const bus = createActivityEventBus();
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

    // Untracking after closeAllStreams is safe and idempotent.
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

    const bus1 = createActivityEventBus();
    const bus2 = createActivityEventBus();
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
