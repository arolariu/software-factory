import { afterEach, expect, it, vi } from 'vitest';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { BrowserIngestRecord } from '../../shared/api/telemetry-schemas.js';
import { getBrowserTelemetry, initBrowserTelemetry } from '../telemetry/bootstrap.js';
import { openRunConsoleStream, readRunConsole, type ConsoleConnectionState } from './console-client.js';

afterEach(async () => {
  await getBrowserTelemetry()?.shutdown();
  vi.unstubAllGlobals();
});

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  readonly listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  emit(type: string, data: unknown): void {
    const ev = { data: typeof data === 'string' ? data : JSON.stringify(data) } as MessageEvent;
    for (const listener of this.listeners.get(type) ?? []) {
      listener(ev);
    }
  }

  close(): void {
    this.closed = true;
  }
}

it('reads paginated run console snapshots with optional sessionId, afterSeq, and limit query parameters', async () => {
  const payload: ApiDto<'runConsole'> = {
    runId: 'run-1',
    live: true,
    sessions: [],
    events: [{
      seq: 2,
      sessionRowId: 's-1',
      kind: 'status',
      occurredAt: '2026-12-12T10:00:00.000Z',
      payload: { summary: 'Running' },
    }],
    nextSeq: 2,
    hasMore: false,
  };
  const fetchMock = vi.fn(async () => Response.json(payload));
  vi.stubGlobal('fetch', fetchMock);

  const result = await readRunConsole(
    'run-1',
    { sessionId: 's-1', afterSeq: 1, limit: 100 },
    new AbortController().signal,
  );
  expect(result).toEqual(payload);
  expect(fetchMock).toHaveBeenCalledWith(
    '/api/runs/run-1/console?sessionId=s-1&afterSeq=1&limit=100',
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it('streams SSE events, deduplicates by seq, tracks connection state transitions, and closes cleanly', () => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);

  const events: ApiDto<'runConsoleEvent'>[] = [];
  const states: ConsoleConnectionState[] = [];
  const doneStates: (string | null)[] = [];

  const handle = openRunConsoleStream('run-1', {
    sessionId: 's-1',
    afterSeq: 5,
    onEvent: (ev) => events.push(ev),
    onDone: (state) => doneStates.push(state),
    onStateChange: (state) => states.push(state),
  });

  expect(FakeEventSource.instances).toHaveLength(1);
  const es = FakeEventSource.instances[0]!;
  expect(es.url).toBe('/api/runs/run-1/console/stream?sessionId=s-1&afterSeq=5');
  expect(states).toEqual(['connecting']);

  es.onopen?.();
  expect(states).toEqual(['connecting', 'live']);

  // seq <= afterSeq and duplicate seq are ignored; strictly higher seq passes through
  es.emit('console', { seq: 5, sessionRowId: 's-1', kind: 'status', occurredAt: '2026-12-12T10:00:00.000Z', payload: { summary: 'Old' } });
  es.emit('console', { seq: 6, sessionRowId: 's-1', kind: 'tool_start', occurredAt: '2026-12-12T10:00:01.000Z', payload: { summary: 'Start' } });
  es.emit('console', { seq: 6, sessionRowId: 's-1', kind: 'tool_start', occurredAt: '2026-12-12T10:00:01.000Z', payload: { summary: 'Dup' } });
  es.emit('console', 'not-valid-json');
  expect(events).toHaveLength(1);
  expect(events[0]?.seq).toBe(6);

  // Error transitions to reconnecting; reopen restores live
  es.onerror?.();
  expect(states).toEqual(['connecting', 'live', 'reconnecting']);
  es.onopen?.();
  expect(states).toEqual(['connecting', 'live', 'reconnecting', 'live']);

  // Done event notifies onDone and closes EventSource
  es.emit('done', { runId: 'run-1', state: 'completed' });
  expect(doneStates).toEqual(['completed']);
  expect(es.closed).toBe(true);
  expect(states.at(-1)).toBe('closed');

  // Calling close() after done is idempotent
  handle.close();
  expect(es.closed).toBe(true);

  // Default query options (no sessionId/afterSeq) and malformed done payload + permanent CLOSED onerror
  const done2: (string | null)[] = [];
  const states2: ConsoleConnectionState[] = [];
  const handle2 = openRunConsoleStream('run-2', {
    onEvent: () => {},
    onDone: (s) => done2.push(s),
    onStateChange: (s) => states2.push(s),
  });
  const es2 = FakeEventSource.instances[1]!;
  expect(es2.url).toBe('/api/runs/run-2/console/stream');
  Object.assign(FakeEventSource, { CLOSED: 2 });
  Object.assign(es2, { readyState: 2 });
  es2.onerror?.();
  expect(states2.at(-1)).toBe('closed');
  es2.emit('done', 'invalid-json');
  expect(done2).toEqual([null]);
  handle2.close();
});

it('records SSE lifecycle metrics and malformed frame warnings when browser telemetry is active', async () => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);

  const telemetry = initBrowserTelemetry({
    flushIntervalMs: 60_000,
    fetchFn: vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/telemetry/config') {
        return Response.json({
          enabled: true,
          serviceName: 'software-factory-web',
          serviceVersion: '0.1.0',
          deploymentEnvironment: 'test',
          samplingRatio: 1,
          ingestPath: '/api/telemetry/ingest',
          flushIntervalMs: 60_000,
        });
      }
      if (String(input) === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
      return new Response(null, { status: 204 });
    }),
  });
  await telemetry.ready;
  const logSpy = vi.spyOn(telemetry, 'recordLog');
  const metricSpy = vi.spyOn(telemetry, 'recordMetric');

  const handle = openRunConsoleStream('run-tel', { onEvent: () => {}, onDone: () => {} });
  const es = FakeEventSource.instances[0]!;
  es.onopen?.();
  es.onerror?.();
  es.emit('console', 'bad-frame');
  es.emit('done', 'bad-done');
  handle.close();

  expect(logSpy).toHaveBeenCalledWith(expect.objectContaining({
    level: 'warn',
    event: 'UI_SSE_MALFORMED_FRAME',
    attrs: { 'run.id': 'run-tel' },
  }));
  expect(metricSpy).toHaveBeenCalledWith(expect.objectContaining({ name: 'ui.sse.reconnects' }));
  expect(metricSpy).toHaveBeenCalledWith(expect.objectContaining({ name: 'ui.sse.console.duration' }));
});

it('marks terminal EventSource onerror spans as ERROR with outcome=error while done and explicit close mark OK', async () => {
  FakeEventSource.instances = [];
  Object.assign(FakeEventSource, { CLOSED: 2 });
  vi.stubGlobal('EventSource', FakeEventSource);

  const ingested: BrowserIngestRecord[] = [];
  const telemetry = initBrowserTelemetry({
    flushIntervalMs: 60_000,
    fetchFn: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') {
        return Response.json({
          enabled: true,
          serviceName: 'software-factory-web',
          serviceVersion: '0.1.0',
          deploymentEnvironment: 'test',
          samplingRatio: 1,
          ingestPath: '/api/telemetry/ingest',
          flushIntervalMs: 60_000,
        });
      }
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-sse-outcomes' });
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { records?: BrowserIngestRecord[] };
        ingested.push(...(body.records ?? []));
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 204 });
    }),
  });
  await telemetry.ready;

  // 1. Terminal EventSource error (readyState === EventSource.CLOSED)
  openRunConsoleStream('run-err', { onEvent: () => {} });
  const esErr = FakeEventSource.instances[0]!;
  Object.assign(esErr, { readyState: 2 });
  esErr.onerror?.();

  // 2. Normal done event
  openRunConsoleStream('run-done', { onEvent: () => {}, onDone: () => {} });
  const esDone = FakeEventSource.instances[1]!;
  esDone.onopen?.();
  esDone.emit('done', { state: 'completed' });

  // 3. Explicit close() without done or terminal error
  const handleClosed = openRunConsoleStream('run-closed', { onEvent: () => {} });
  const esClosed = FakeEventSource.instances[2]!;
  esClosed.onopen?.();
  handleClosed.close();

  await telemetry.flush();

  const sseSpans = ingested.filter(
    (r): r is Extract<BrowserIngestRecord, { signal: 'trace' }> =>
      r.signal === 'trace' && r.name === 'ui.sse.console',
  );
  const sseMetrics = ingested.filter(
    (r): r is Extract<BrowserIngestRecord, { signal: 'metric' }> =>
      r.signal === 'metric' && r.name === 'ui.sse.console.duration',
  );

  const errSpan = sseSpans.find((s) => s.attrs['run.id'] === 'run-err');
  expect(errSpan).toBeDefined();
  expect(errSpan?.status).toBe('error');
  expect(errSpan?.attrs['outcome']).toBe('error');
  expect(errSpan?.attrs['operation.outcome']).toBe('failure');
  expect(errSpan?.attrs['error.code']).toBe('SSE_STREAM_ERROR');
  expect(errSpan?.error).toEqual({ type: 'EventSourceError', code: 'SSE_STREAM_ERROR' });
  const errClosedEvent = errSpan?.events?.find((e) => e.name === 'ui.sse.closed');
  expect(errClosedEvent?.attrs?.['outcome']).toBe('error');
  expect(errClosedEvent?.attrs?.['operation.outcome']).toBe('failure');

  const doneSpan = sseSpans.find((s) => s.attrs['run.id'] === 'run-done');
  expect(doneSpan).toBeDefined();
  expect(doneSpan?.status).toBe('ok');
  expect(doneSpan?.attrs['outcome']).toBe('done');
  expect(doneSpan?.attrs['operation.outcome']).toBe('success');
  expect(doneSpan?.attrs['run.state']).toBe('completed');
  expect(doneSpan?.error).toBeUndefined();
  const doneClosedEvent = doneSpan?.events?.find((e) => e.name === 'ui.sse.closed');
  expect(doneClosedEvent?.attrs?.['outcome']).toBe('done');
  expect(doneClosedEvent?.attrs?.['operation.outcome']).toBe('success');

  const closedSpan = sseSpans.find((s) => s.attrs['run.id'] === 'run-closed');
  expect(closedSpan).toBeDefined();
  expect(closedSpan?.status).toBe('ok');
  expect(closedSpan?.attrs['outcome']).toBe('closed');
  expect(closedSpan?.attrs['operation.outcome']).toBe('success');
  expect(closedSpan?.error).toBeUndefined();
  const closedEvent = closedSpan?.events?.find((e) => e.name === 'ui.sse.closed');
  expect(closedEvent?.attrs?.['outcome']).toBe('closed');
  expect(closedEvent?.attrs?.['operation.outcome']).toBe('success');

  expect(sseMetrics).toEqual(expect.arrayContaining([
    expect.objectContaining({
      attrs: expect.objectContaining({ 'ui.sse.state': 'closed', outcome: 'error', 'operation.outcome': 'failure' }),
    }),
    expect.objectContaining({
      attrs: expect.objectContaining({ 'ui.sse.state': 'closed', outcome: 'done', 'operation.outcome': 'success', 'run.state': 'completed' }),
    }),
    expect.objectContaining({
      attrs: expect.objectContaining({ 'ui.sse.state': 'closed', outcome: 'closed', 'operation.outcome': 'success' }),
    }),
  ]));
});
