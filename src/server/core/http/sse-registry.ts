/** Registry tracking live Server-Sent Events streams by portal session so logout and shutdown close them cleanly. */
export interface SseSessionRegistry {
  /**
   * Registers an open SSE stream optionally bound to `sessionId` and returns an idempotent untrack callback.
   */
  track(sessionId: string | undefined, close: () => void): () => void;
  /**
   * Closes and untracks every active stream bound to `sessionId`, leaving other sessions and anonymous streams open.
   */
  closeForSession(sessionId: string): void;
  /**
   * Closes and untracks all active streams idempotently.
   */
  closeAll(): void;
}

interface TrackedStream {
  readonly sessionId: string | undefined;
  readonly close: () => void;
}

/** Creates an in-memory {@link SseSessionRegistry} shared across Fastify `preClose` and `/api/auth/logout`. */
export function createSseSessionRegistry(): SseSessionRegistry {
  const streams = new Set<TrackedStream>();

  return {
    track(sessionId, close) {
      const entry: TrackedStream = { sessionId, close };
      streams.add(entry);
      return () => {
        streams.delete(entry);
      };
    },
    closeForSession(sessionId) {
      for (const entry of [...streams]) {
        if (entry.sessionId === sessionId) {
          streams.delete(entry);
          entry.close();
        }
      }
    },
    closeAll() {
      for (const entry of [...streams]) {
        streams.delete(entry);
        entry.close();
      }
    },
  };
}
