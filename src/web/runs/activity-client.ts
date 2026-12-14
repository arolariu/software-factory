import type { ApiDto } from '../../shared/api/schemas.js';
import { readPortal } from '../portal-read.js';

export type ActivityConnectionState = 'connecting' | 'live' | 'reconnecting' | 'polling' | 'closed';

export const DEFAULT_POLL_INTERVAL_MS = 3_000;
const MAX_CONSECUTIVE_SSE_ERRORS = 3;

export interface ReadRunActivityOptions {
  minLevel?: ApiDto<'runActivityLevel'> | undefined;
  categories?: readonly ApiDto<'runActivityCategory'>[] | undefined;
  sessionId?: string | null | undefined;
  pieceId?: string | null | undefined;
  afterSeq?: number | undefined;
  beforeSeq?: number | undefined;
  tail?: boolean | undefined;
  limit?: number | undefined;
}

export interface OpenRunActivityStreamOptions {
  minLevel?: ApiDto<'runActivityLevel'> | undefined;
  categories?: readonly ApiDto<'runActivityCategory'>[] | undefined;
  sessionId?: string | null | undefined;
  pieceId?: string | null | undefined;
  afterSeq?: number | undefined;
  pollIntervalMs?: number | undefined;
  onEvent: (event: ApiDto<'runActivityEvent'>) => void;
  onDone?: ((state: string | null) => void) | undefined;
  onStateChange?: ((state: ActivityConnectionState) => void) | undefined;
}

function buildActivityQuery(options: ReadRunActivityOptions): string {
  const params = new URLSearchParams();
  if (options.minLevel) params.set('minLevel', options.minLevel);
  if (options.categories && options.categories.length > 0) {
    params.set('categories', options.categories.join(','));
  }
  if (options.sessionId) params.set('sessionId', options.sessionId);
  if (options.pieceId) params.set('pieceId', options.pieceId);
  if (options.afterSeq !== undefined && options.afterSeq > 0) {
    params.set('afterSeq', String(options.afterSeq));
  }
  if (options.beforeSeq !== undefined && options.beforeSeq > 0) {
    params.set('beforeSeq', String(options.beforeSeq));
  }
  if (options.tail) params.set('tail', '1');
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export function readRunActivity(
  runId: string,
  options: ReadRunActivityOptions,
  signal: AbortSignal,
): Promise<ApiDto<'runActivity'>> {
  const query = buildActivityQuery(options);
  return readPortal(`/api/runs/${encodeURIComponent(runId)}/activity${query}`, signal);
}

export function openRunActivityStream(
  runId: string,
  options: OpenRunActivityStreamOptions,
): { close(): void } {
  const query = buildActivityQuery({
    minLevel: options.minLevel,
    categories: options.categories,
    sessionId: options.sessionId,
    pieceId: options.pieceId,
    afterSeq: options.afterSeq,
  });
  const url = `/api/runs/${encodeURIComponent(runId)}/activity/stream${query}`;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  let closed = false;
  let polling = false;
  let consecutiveErrors = 0;
  let lastSeq = options.afterSeq ?? 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pollController: AbortController | null = null;

  const setState = (state: ActivityConnectionState): void => {
    options.onStateChange?.(state);
  };

  const emitEvent = (event: ApiDto<'runActivityEvent'>): void => {
    if (typeof event.seq !== 'number' || event.seq <= lastSeq) return;
    lastSeq = event.seq;
    options.onEvent(event);
  };

  setState('connecting');
  const es = new EventSource(url);

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    if (pollController !== null) {
      pollController.abort();
      pollController = null;
    }
    es.close();
    setState('closed');
  };

  const scheduleNextPoll = (): void => {
    if (closed) return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      void pollOnce();
    }, pollIntervalMs);
  };

  const pollOnce = async (): Promise<void> => {
    if (closed) return;
    const controller = new AbortController();
    pollController = controller;
    try {
      const response = await readRunActivity(
        runId,
        {
          minLevel: options.minLevel,
          categories: options.categories,
          sessionId: options.sessionId,
          pieceId: options.pieceId,
          afterSeq: lastSeq,
        },
        controller.signal,
      );
      if (closed) return;
      for (const event of response.events) {
        emitEvent(event);
      }
      if (response.finalized && (!response.hasMore || response.events.length === 0)) {
        options.onDone?.(null);
        close();
        return;
      }
    } catch {
      if (closed) return;
    } finally {
      if (pollController === controller) {
        pollController = null;
      }
    }
    scheduleNextPoll();
  };

  es.onopen = () => {
    if (closed || polling) return;
    consecutiveErrors = 0;
    setState('live');
  };

  es.onerror = () => {
    if (closed || polling) return;
    consecutiveErrors += 1;
    const closedState =
      typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number'
        ? EventSource.CLOSED
        : 2;
    if (es.readyState === closedState || consecutiveErrors >= MAX_CONSECUTIVE_SSE_ERRORS) {
      polling = true;
      es.close();
      setState('polling');
      void pollOnce();
      return;
    }
    setState('reconnecting');
  };

  es.addEventListener('activity', (raw: MessageEvent) => {
    if (closed || polling) return;
    try {
      const parsed = JSON.parse(String(raw.data)) as ApiDto<'runActivityEvent'>;
      emitEvent(parsed);
    } catch {
      // Ignore malformed SSE frames.
    }
  });

  es.addEventListener('done', (raw: MessageEvent) => {
    if (closed || polling) return;
    let state: string | null = null;
    try {
      const parsed = JSON.parse(String(raw.data)) as { state?: unknown };
      if (typeof parsed.state === 'string') state = parsed.state;
    } catch {
      // Keep null terminal state on malformed payload.
    }
    options.onDone?.(state);
    close();
  });

  return { close };
}
