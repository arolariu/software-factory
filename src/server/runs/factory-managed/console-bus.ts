import { metrics } from '@opentelemetry/api';
import type { LocalSessionEventRecord } from '../types.js';

const SSE_SCOPE = 'software-factory.sse';
const activeBuses = new Set<ConsoleEventBus>();
const registeredMeters = new WeakSet<object>();

function ensureSseGaugeRegistered(): void {
  const meter = metrics.getMeter(SSE_SCOPE);
  if (registeredMeters.has(meter)) return;
  registeredMeters.add(meter);
  const gauge = meter.createObservableGauge('factory.sse.streams.active', {
    description: 'Active run console SSE streams',
  });
  gauge.addCallback((result) => {
    let total = 0;
    for (const bus of activeBuses) total += bus.activeStreamCount();
    result.observe(total);
  });
}

export type ConsoleStreamMessage =
  | { type: 'event'; event: LocalSessionEventRecord }
  | { type: 'done'; runId: string; state: string };

export interface ConsoleEventBus {
  publish(event: LocalSessionEventRecord): void;
  notifyDone(runId: string, state: string): void;
  subscribe(runId: string, listener: (msg: ConsoleStreamMessage) => void): () => void;
  trackStream(closeFn: () => void): () => void;
  closeAllStreams(): void;
  activeStreamCount(): number;
}

export function createConsoleEventBus(): ConsoleEventBus {
  ensureSseGaugeRegistered();
  const listenersByRun = new Map<string, Set<(msg: ConsoleStreamMessage) => void>>();
  const streams = new Set<() => void>();

  function dispatch(runId: string, message: ConsoleStreamMessage): void {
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

  const bus: ConsoleEventBus = {
    publish(event: LocalSessionEventRecord): void {
      dispatch(event.runId, { type: 'event', event });
    },
    notifyDone(runId: string, state: string): void {
      dispatch(runId, { type: 'done', runId, state });
    },
    subscribe(runId: string, listener: (msg: ConsoleStreamMessage) => void): () => void {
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
