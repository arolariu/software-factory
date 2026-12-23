import { context, SpanKind, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import type { ActivityCategory, ActivityLevelName } from '../../../shared/slices/runs/constants.js';
import type { RunActivityDto, RunActivityEventDto } from '../../../shared/slices/runs/schemas.js';
import { PortalReadError, readPortal } from '../../shell/http/client.js';
import {
  BROWSER_TRACER_NAME,
  getBrowserTelemetry,
  setSpanSafeError,
} from '../../shell/telemetry/bootstrap/bootstrap.js';
import { logUiEvent } from '../../shell/telemetry/logger.js';
import {
  DEFAULT_ACTIVITY_POLL_INTERVAL_MS,
  DEFAULT_MAX_ACTIVITY_POLL_BACKOFF_MS,
  DEFAULT_STABLE_ACTIVITY_CONNECTION_MS,
  MAX_CONSECUTIVE_SSE_ERRORS,
  NON_RETRYABLE_ACTIVITY_POLL_STATUSES,
} from './constants.js';
import type { ActivityConnectionState } from './types.js';

export type { ActivityConnectionState };

/** Default fallback polling interval (`3` seconds) re-exported for test consumers. */
export const DEFAULT_POLL_INTERVAL_MS = DEFAULT_ACTIVITY_POLL_INTERVAL_MS;
/** Maximum polling backoff ceiling (`30` seconds) re-exported for test consumers. */
export const DEFAULT_MAX_POLL_BACKOFF_MS = DEFAULT_MAX_ACTIVITY_POLL_BACKOFF_MS;
/** Healthy SSE open window (`10` seconds) re-exported for test consumers. */
export const DEFAULT_STABLE_CONNECTION_MS = DEFAULT_STABLE_ACTIVITY_CONNECTION_MS;

const NON_RETRYABLE_STATUS_SET = new Set<number>(NON_RETRYABLE_ACTIVITY_POLL_STATUSES);

/** Filter and pagination options for {@link readRunActivity}. */
export interface ReadRunActivityOptions {
  minLevel?: ActivityLevelName | undefined;
  categories?: readonly ActivityCategory[] | undefined;
  sessionId?: string | null | undefined;
  pieceId?: string | null | undefined;
  afterSeq?: number | undefined;
  beforeSeq?: number | undefined;
  tail?: boolean | undefined;
  limit?: number | undefined;
}

/** Incremental level-count update frame delivered over SSE for filtered-out events. */
export interface ActivityLevelCountUpdate {
  seq: number;
  level: ActivityLevelName;
}

/** Options and callbacks passed to {@link openRunActivityStream}. */
export interface OpenRunActivityStreamOptions {
  minLevel?: ActivityLevelName | undefined;
  categories?: readonly ActivityCategory[] | undefined;
  sessionId?: string | null | undefined;
  pieceId?: string | null | undefined;
  afterSeq?: number | undefined;
  pollIntervalMs?: number | undefined;
  maxPollBackoffMs?: number | undefined;
  stableConnectionMs?: number | undefined;
  onEvent: (event: RunActivityEventDto) => void;
  onLevelCount?: ((update: ActivityLevelCountUpdate) => void) | undefined;
  onLevelCounts?:
    | ((counts: RunActivityDto['levelCounts'], watermarkSeq?: number) => void)
    | undefined;
  onDone?: ((state: string | null) => void) | undefined;
  onError?: ((error: unknown) => void) | undefined;
  onStateChange?: ((state: ActivityConnectionState) => void) | undefined;
}

function isNonRetryablePollError(error: unknown): boolean {
  if (error instanceof PortalReadError && NON_RETRYABLE_STATUS_SET.has(error.status)) {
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

/** Fetches a paginated snapshot of run activity events (`GET /api/runs/:id/activity`). */
export function readRunActivity(
  runId: string,
  options: ReadRunActivityOptions,
  signal: AbortSignal,
): Promise<RunActivityDto> {
  const query = buildActivityQuery(options);
  return readPortal(`/api/runs/${encodeURIComponent(runId)}/activity${query}`, signal);
}

/**
 * Opens a live Server-Sent Events stream (`GET /api/runs/:id/activity/stream`) with automatic
 * HTTP polling fallback, sequence deduplication, and OpenTelemetry `ui.sse.activity` lifecycle spans.
 */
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
  let reconnects = 0;
  let doneState: string | null = null;
  let terminalError = false;
  let spanEnded = false;
  const startedAt = performance.now();
  let lastSeq = options.afterSeq ?? 0;
  let lastCountSeq = options.afterSeq ?? 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let stableOpenTimer: ReturnType<typeof setTimeout> | undefined;
  let pollController: AbortController | null = null;

  const telemetry = getBrowserTelemetry();
  const span: Span | null = telemetry?.enabled
    ? trace.getTracer(BROWSER_TRACER_NAME).startSpan(
        'ui.sse.activity',
        {
          kind: SpanKind.CLIENT,
          attributes: {
            'run.id': runId,
            'ui.sse.state': 'connecting',
            'ui.sse.reconnects': 0,
          },
        },
        context.active(),
      )
    : null;

  const endStreamSpan = (): void => {
    if (!span || spanEnded) return;
    spanEnded = true;
    const durationMs = Math.max(0, Math.round((performance.now() - startedAt) * 1_000) / 1_000);
    const outcome = terminalError ? 'error' : doneState ? 'done' : 'closed';
    const opOutcome = terminalError ? 'failure' : 'success';
    span.setAttribute('ui.sse.state', 'closed');
    span.setAttribute('ui.sse.reconnects', reconnects);
    span.setAttribute('duration_ms', durationMs);
    span.setAttribute('outcome', outcome);
    span.setAttribute('operation.outcome', opOutcome);
    if (doneState) {
      span.setAttribute('run.state', doneState);
    }
    span.addEvent('ui.sse.closed', {
      'ui.sse.state': 'closed',
      'ui.sse.reconnects': reconnects,
      duration_ms: durationMs,
      outcome,
      'operation.outcome': opOutcome,
    });
    if (terminalError) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.setAttribute('error.code', 'SSE_STREAM_ERROR');
      setSpanSafeError(span, { type: 'EventSourceError', code: 'SSE_STREAM_ERROR' });
    } else {
      span.setStatus({ code: SpanStatusCode.OK });
    }
    span.end();
    getBrowserTelemetry()?.recordMetric({
      name: 'ui.sse.activity.duration',
      kind: 'histogram',
      unit: 'ms',
      attrs: {
        'ui.sse.state': 'closed',
        outcome,
        'operation.outcome': opOutcome,
        ...(doneState ? { 'run.state': doneState } : {}),
      },
      value: durationMs,
      count: 1,
      sum: durationMs,
      min: durationMs,
      max: durationMs,
    });
  };

  const setState = (state: ActivityConnectionState): void => {
    if (state === 'reconnecting') {
      reconnects += 1;
      getBrowserTelemetry()?.recordMetric({
        name: 'ui.sse.reconnects',
        kind: 'counter',
        attrs: { 'ui.sse.state': 'reconnecting' },
        value: 1,
      });
    }
    if (span && !spanEnded) {
      span.setAttribute('ui.sse.state', state);
      span.setAttribute('ui.sse.reconnects', reconnects);
      if (state !== 'closed') {
        span.addEvent(`ui.sse.${state}`, {
          'ui.sse.state': state,
          'ui.sse.reconnects': reconnects,
        });
      }
    }
    options.onStateChange?.(state);
    if (state === 'closed') {
      endStreamSpan();
    }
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

  const emitEvent = (event: RunActivityEventDto): void => {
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
        terminalError = true;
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
      const parsed = JSON.parse(String(raw.data)) as RunActivityEventDto;
      if (typeof parsed.seq !== 'number') return;
      if (parsed.seq > lastSeq) {
        markConnectionHealthy();
      }
      emitEvent(parsed);
    } catch {
      logUiEvent('warn', 'UI_SSE_MALFORMED_FRAME', { 'run.id': runId });
    }
  });

  es.addEventListener('counts', (raw: MessageEvent) => {
    if (closed || polling) return;
    try {
      const parsed = JSON.parse(String(raw.data)) as {
        seq?: unknown;
        levelCounts?: RunActivityDto['levelCounts'];
      };
      if (typeof parsed.seq !== 'number' || !parsed.levelCounts || typeof parsed.levelCounts !== 'object') {
        return;
      }
      if (parsed.seq > lastCountSeq) lastCountSeq = parsed.seq;
      options.onLevelCounts?.(parsed.levelCounts, parsed.seq);
    } catch {
      logUiEvent('warn', 'UI_SSE_MALFORMED_FRAME', { 'run.id': runId });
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
      options.onLevelCount?.({ seq: parsed.seq, level: parsed.level as ActivityLevelName });
    } catch {
      logUiEvent('warn', 'UI_SSE_MALFORMED_FRAME', { 'run.id': runId });
    }
  });

  es.addEventListener('done', (raw: MessageEvent) => {
    if (closed || polling) return;
    let state: string | null = null;
    try {
      const parsed = JSON.parse(String(raw.data)) as { state?: unknown };
      if (typeof parsed.state === 'string') state = parsed.state;
    } catch {
      logUiEvent('warn', 'UI_SSE_MALFORMED_FRAME', { 'run.id': runId });
    }
    doneState = state;
    if (span && !spanEnded) {
      span.addEvent('ui.sse.done', state ? { 'run.state': state } : {});
    }
    options.onDone?.(state);
    close();
  });

  return { close };
}
