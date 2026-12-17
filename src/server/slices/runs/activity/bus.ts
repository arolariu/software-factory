import { metrics } from '@opentelemetry/api';
import { SSE_SCOPE } from './constants.js';
import type { ActivityEventRecord } from './types.js';

const activeBuses = new Set<ActivityEventBus>();
const registeredMeters = new WeakSet<object>();

function ensureSseGaugeRegistered(): void {
  const meter = metrics.getMeter(SSE_SCOPE);
  if (registeredMeters.has(meter)) return;
  registeredMeters.add(meter);
  const gauge = meter.createObservableGauge('factory.sse.streams.active', {
    description: 'Active run activity SSE streams',
  });
  gauge.addCallback((result) => {
    let total = 0;
    for (const bus of activeBuses) total += bus.activeStreamCount();
    result.observe(total);
  });
}

export type ActivityStreamMessage =
  | { type: 'event'; event: ActivityEventRecord }
  | { type: 'done'; runId: string; state: string; finalized: true };

export interface ActivityEventBus {
  publish(event: ActivityEventRecord): void;
  notifyFinalized(runId: string, state: string): void;
  subscribe(runId: string, listener: (msg: ActivityStreamMessage) => void): () => void;
  trackStream(closeFn: () => void): () => void;
  closeAllStreams(): void;
  activeStreamCount(): number;
}

/** Creates an in-process pub/sub activity event bus with OpenTelemetry SSE gauge tracking. */
export function createActivityEventBus(): ActivityEventBus {
  ensureSseGaugeRegistered();
  const listenersByRun = new Map<string, Set<(msg: ActivityStreamMessage) => void>>();
  const streams = new Set<() => void>();

  function dispatch(runId: string, message: ActivityStreamMessage): void {
    const set = listenersByRun.get(runId);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(message);
      } catch {
        // Isolate listener failures so other subscribers keep receiving events.
      }
    }
  }

  const bus: ActivityEventBus = {
    publish(event: ActivityEventRecord): void {
      dispatch(event.runId, { type: 'event', event });
    },
    notifyFinalized(runId: string, state: string): void {
      dispatch(runId, { type: 'done', runId, state, finalized: true });
    },
    subscribe(runId: string, listener: (msg: ActivityStreamMessage) => void): () => void {
      let set = listenersByRun.get(runId);
      if (!set) {
        set = new Set();
        listenersByRun.set(runId, set);
      }
      set.add(listener);
      return () => {
        const current = listenersByRun.get(runId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) listenersByRun.delete(runId);
      };
    },
    trackStream(closeFn: () => void): () => void {
      ensureSseGaugeRegistered();
      streams.add(closeFn);
      activeBuses.add(bus);
      return () => {
        streams.delete(closeFn);
        if (streams.size === 0) activeBuses.delete(bus);
      };
    },
    closeAllStreams(): void {
      for (const closeFn of [...streams]) {
        streams.delete(closeFn);
        try {
          closeFn();
        } catch {
          // Best-effort close on shutdown.
        }
      }
      activeBuses.delete(bus);
    },
    activeStreamCount(): number {
      return streams.size;
    },
  };

  return bus;
}
