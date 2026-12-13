import type { ActivityEventRecord } from './types.js';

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

export function createActivityEventBus(): ActivityEventBus {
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

  return {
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
      streams.add(closeFn);
      return () => {
        streams.delete(closeFn);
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
    },
    activeStreamCount(): number {
      return streams.size;
    },
  };
}
