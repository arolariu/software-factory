import type { ApiDto } from '../../shared/api/schemas.js';
import { PortalReadError, readPortal } from '../portal-read.js';

export type ActivityConnectionState = 'connecting' | 'live' | 'reconnecting' | 'polling' | 'closed';

export const DEFAULT_POLL_INTERVAL_MS = 3_000;
export const DEFAULT_MAX_POLL_BACKOFF_MS = 30_000;
export const DEFAULT_STABLE_CONNECTION_MS = 10_000;
const MAX_CONSECUTIVE_SSE_ERRORS = 3;
const NON_RETRYABLE_POLL_STATUSES = new Set([401, 403, 404]);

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

export interface ActivityLevelCountUpdate {
  seq: number;
  level: ApiDto<'runActivityLevel'>;
}

export interface OpenRunActivityStreamOptions {
  minLevel?: ApiDto<'runActivityLevel'> | undefined;
  categories?: readonly ApiDto<'runActivityCategory'>[] | undefined;
  sessionId?: string | null | undefined;
  pieceId?: string | null | undefined;
  afterSeq?: number | undefined;
  pollIntervalMs?: number | undefined;
  maxPollBackoffMs?: number | undefined;
  stableConnectionMs?: number | undefined;
  onEvent: (event: ApiDto<'runActivityEvent'>) => void;
  onLevelCount?: ((update: ActivityLevelCountUpdate) => void) | undefined;
  onLevelCounts?: ((counts: ApiDto<'runActivity'>['levelCounts'], watermarkSeq?: number) => void) | undefined;
  onDone?: ((state: string | null) => void) | undefined;
  onError?: ((error: unknown) => void) | undefined;
  onStateChange?: ((state: ActivityConnectionState) => void) | undefined;
}

function isNonRetryablePollError(error: unknown): boolean {
  if (error instanceof PortalReadError && NON_RETRYABLE_POLL_STATUSES.has(error.status)) {
    return true;
  }
  return false;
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
  const maxPollBackoffMs = Math.max(
    pollIntervalMs,
    options.maxPollBackoffMs ?? DEFAULT_MAX_POLL_BACKOFF_MS,
  );
  const stableConnectionMs = options.stableConnectionMs ?? DEFAULT_STABLE_CONNECTION_MS;

  let closed = false;
  let polling = false;
  let consecutiveErrors = 0;
  let consecutivePollErrors = 0;
  let lastSeq = options.afterSeq ?? 0;
  let lastCountSeq = options.afterSeq ?? 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let stableOpenTimer: ReturnType<typeof setTimeout> | undefined;
  let pollController: AbortController | null = null;

  const setState = (state: ActivityConnectionState): void => {
    options.onStateChange?.(state);
  };

  const clearStableOpenTimer = (): void => {
    if (stableOpenTimer !== undefined) {
      clearTimeout(stableOpenTimer);
      stableOpenTimer = undefined;
    }
  };

  const markConnectionHealthy = (): void => {
    clearStableOpenTimer();
    consecutiveErrors = 0;
  };

  const emitEvent = (event: ApiDto<'runActivityEvent'>): void => {
    if (typeof event.seq !== 'number' || event.seq <= lastSeq) return;
    lastSeq = event.seq;
    if (event.seq > lastCountSeq) lastCountSeq = event.seq;
    options.onEvent(event);
  };

  setState('connecting');
  const es = new EventSource(url);

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearStableOpenTimer();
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

  const scheduleNextPoll = (delayMs: number): void => {
    if (closed) return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      void pollOnce();
    }, delayMs);
  };

  const pollOnce = async (): Promise<void> => {
    if (closed) return;
    const controller = new AbortController();
    pollController = controller;
    let nextDelayMs = pollIntervalMs;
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
      consecutivePollErrors = 0;
      const prevSeq = lastSeq;
      for (const event of response.events) {
        emitEvent(event);
      }
      // Deliver authoritative server totals AFTER emitEvent so appendEvent never double-increments polled counts.
      options.onLevelCounts?.(response.levelCounts, response.nextSeq ?? lastSeq);
      if (response.finalized && (!response.hasMore || response.events.length === 0)) {
        options.onDone?.(null);
        close();
        return;
      }
      if (response.hasMore && lastSeq > prevSeq) {
        nextDelayMs = 0;
      }
    } catch (error) {
      if (closed) return;
      if (isNonRetryablePollError(error)) {
        close();
        options.onError?.(error);
        return;
      }
      consecutivePollErrors += 1;
      nextDelayMs = Math.min(pollIntervalMs * 2 ** consecutivePollErrors, maxPollBackoffMs);
    } finally {
      if (pollController === controller) {
        pollController = null;
      }
    }
    scheduleNextPoll(nextDelayMs);
  };

  es.onopen = () => {
    if (closed || polling) return;
    setState('live');
    clearStableOpenTimer();
    stableOpenTimer = setTimeout(() => {
      stableOpenTimer = undefined;
      if (!closed && !polling) {
        consecutiveErrors = 0;
      }
    }, stableConnectionMs);
  };

  es.onerror = () => {
    if (closed || polling) return;
    clearStableOpenTimer();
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
      if (typeof parsed.seq !== 'number') return;
      if (parsed.seq > lastSeq) {
        markConnectionHealthy();
      }
      emitEvent(parsed);
    } catch {
      // Ignore malformed SSE frames.
    }
  });

  es.addEventListener('counts', (raw: MessageEvent) => {
    if (closed || polling) return;
    try {
      const parsed = JSON.parse(String(raw.data)) as {
        seq?: unknown;
        levelCounts?: ApiDto<'runActivity'>['levelCounts'];
      };
      if (typeof parsed.seq !== 'number' || !parsed.levelCounts || typeof parsed.levelCounts !== 'object') {
        return;
      }
      // Do not mark connection healthy on replay-boundary snapshots; short-lived reconnect flaps must still fall back to polling.
      if (parsed.seq > lastCountSeq) lastCountSeq = parsed.seq;
      options.onLevelCounts?.(parsed.levelCounts, parsed.seq);
    } catch {
      // Ignore malformed SSE frames.
    }
  });

  es.addEventListener('count', (raw: MessageEvent) => {
    if (closed || polling) return;
    try {
      const parsed = JSON.parse(String(raw.data)) as Partial<ActivityLevelCountUpdate>;
      if (typeof parsed.seq !== 'number' || typeof parsed.level !== 'string') return;
      markConnectionHealthy();
      if (parsed.seq <= lastCountSeq) return;
      lastCountSeq = parsed.seq;
      options.onLevelCount?.({ seq: parsed.seq, level: parsed.level as ApiDto<'runActivityLevel'> });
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
