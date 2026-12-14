import { context, SpanKind, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import type { ApiDto } from '../../shared/api/schemas.js';
import { readPortal } from '../portal-read.js';
import { BROWSER_TRACER_NAME, getBrowserTelemetry, setSpanSafeError } from '../telemetry/bootstrap.js';
import { logUiEvent } from '../telemetry/logger.js';

export type ConsoleConnectionState = 'connecting' | 'live' | 'reconnecting' | 'closed';

export interface ReadRunConsoleOptions {
  sessionId?: string | null | undefined;
  afterSeq?: number | undefined;
  beforeSeq?: number | undefined;
  tail?: boolean | undefined;
  limit?: number | undefined;
}

export interface OpenRunConsoleStreamOptions {
  sessionId?: string | null | undefined;
  afterSeq?: number | undefined;
  onEvent: (event: ApiDto<'runConsoleEvent'>) => void;
  onDone?: (state: string | null) => void;
  onStateChange?: (state: ConsoleConnectionState) => void;
}

function buildConsoleQuery(options: ReadRunConsoleOptions): string {
  const params = new URLSearchParams();
  if (options.sessionId) params.set('sessionId', options.sessionId);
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

export function readRunConsole(
  runId: string,
  options: ReadRunConsoleOptions,
  signal: AbortSignal,
): Promise<ApiDto<'runConsole'>> {
  const query = buildConsoleQuery(options);
  return readPortal(`/api/runs/${encodeURIComponent(runId)}/console${query}`, signal);
}

export function openRunConsoleStream(
  runId: string,
  options: OpenRunConsoleStreamOptions,
): { close(): void } {
  const query = buildConsoleQuery({
    sessionId: options.sessionId,
    afterSeq: options.afterSeq,
  });
  const url = `/api/runs/${encodeURIComponent(runId)}/console/stream${query}`;
  let closed = false;
  let lastSeq = options.afterSeq ?? 0;
  let reconnects = 0;
  let doneState: string | null = null;
  let terminalError = false;
  let spanEnded = false;
  const startedAt = performance.now();

  const telemetry = getBrowserTelemetry();
  const span: Span | null = telemetry?.enabled
    ? trace.getTracer(BROWSER_TRACER_NAME).startSpan(
        'ui.sse.console',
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
      name: 'ui.sse.console.duration',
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

  const setState = (state: ConsoleConnectionState): void => {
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

  setState('connecting');
  const es = new EventSource(url);

  const close = (): void => {
    if (closed) return;
    closed = true;
    es.close();
    setState('closed');
  };

  es.onopen = () => {
    if (!closed) setState('live');
  };
  es.onerror = () => {
    if (closed) return;
    const closedState = typeof EventSource.CLOSED === 'number' ? EventSource.CLOSED : 2;
    if (es.readyState === closedState) {
      terminalError = true;
      setState('closed');
    } else {
      setState('reconnecting');
    }
  };

  es.addEventListener('console', (raw: MessageEvent) => {
    try {
      const parsed = JSON.parse(String(raw.data)) as ApiDto<'runConsoleEvent'>;
      if (typeof parsed.seq !== 'number' || parsed.seq <= lastSeq) return;
      lastSeq = parsed.seq;
      options.onEvent(parsed);
    } catch {
      logUiEvent('warn', 'UI_SSE_MALFORMED_FRAME', { 'run.id': runId });
    }
  });

  es.addEventListener('done', (raw: MessageEvent) => {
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
