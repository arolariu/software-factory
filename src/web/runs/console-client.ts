import type { ApiDto } from '../../shared/api/schemas.js';
import { readPortal } from '../portal-read.js';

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

  const setState = (state: ConsoleConnectionState): void => {
    options.onStateChange?.(state);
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
    setState(es.readyState === closedState ? 'closed' : 'reconnecting');
  };

  es.addEventListener('console', (raw: MessageEvent) => {
    try {
      const parsed = JSON.parse(String(raw.data)) as ApiDto<'runConsoleEvent'>;
      if (typeof parsed.seq !== 'number' || parsed.seq <= lastSeq) return;
      lastSeq = parsed.seq;
      options.onEvent(parsed);
    } catch {
      // Ignore malformed SSE frames.
    }
  });

  es.addEventListener('done', (raw: MessageEvent) => {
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
