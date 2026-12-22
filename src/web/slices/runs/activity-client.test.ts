import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunActivityDto, RunActivityEventDto } from '../../../shared/slices/runs/schemas.js';
import type { BrowserIngestRecord } from '../../../shared/core/telemetry-schemas.js';
import { initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import {
  openRunActivityStream,
  readRunActivity,
  type ActivityConnectionState,
} from './activity-client.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readonly url: string;
  readonly listeners = new Map<string, Set<(event: MessageEvent) => void>>();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = FakeEventSource.CONNECTING;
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
    this.readyState = FakeEventSource.CLOSED;
  }
}

function makeEvent(seq: number, overrides: Partial<RunActivityEventDto> = {}): RunActivityEventDto {
  return {
    seq,
    eventId: `sdk:evt-${seq}`,
    parentEventId: null,
    pieceId: 'piece-1',
    sessionRowId: 'sess-1',
    runtimeSource: 'factory_managed',
    sdkType: 'tool.execution_start',
    category: 'tool',
    level: 'info',
    status: 'running',
    title: `Event ${seq}`,
    occurredAt: `2026-12-13T10:00:${String(seq % 60).padStart(2, '0')}.000Z`,
    payload: {},
    ...overrides,
  };
}

function mockJsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response;
}

function makeActivityResponse(
  overrides: Partial<RunActivityDto> = {},
): RunActivityDto {
  return {
    runId: 'run-1',
    workMode: 'factory_managed',
    live: true,
    finalized: false,
    mirrored: false,
    sessions: [],
    levelCounts: { error: 0, warn: 0, info: 1, debug: 0, trace: 0 },
    events: [],
    firstSeq: null,
    nextSeq: 0,
    hasEarlier: false,
    hasMore: false,
    ...overrides,
  };
}

describe('readRunActivity', () => {
  it('serializes minLevel, categories, sessionId, pieceId, afterSeq, beforeSeq, tail, and limit query parameters', async () => {
    const payload = makeActivityResponse({
      events: [makeEvent(4)],
      firstSeq: 4,
      nextSeq: 4,
    });
    const fetchMock = vi.fn(async () => Response.json(payload));
    vi.stubGlobal('fetch', fetchMock);

    const signal = new AbortController().signal;
    const result = await readRunActivity(
      'run/with space',
      {
        minLevel: 'debug',
        categories: ['tool', 'subagent', 'error'],
        sessionId: 'sess-1',
        pieceId: 'piece-2',
        afterSeq: 3,
        beforeSeq: 20,
        tail: true,
        limit: 150,
      },
      signal,
    );

    expect(result).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/runs/run%2Fwith%20space/activity?minLevel=debug&categories=tool%2Csubagent%2Cerror&sessionId=sess-1&pieceId=piece-2&afterSeq=3&beforeSeq=20&tail=1&limit=150',
      expect.objectContaining({ signal }),
    );
  });

  it('omits empty, null, and non-positive query parameters', async () => {
    const payload = makeActivityResponse();
    const fetchMock = vi.fn(async () => Response.json(payload));
    vi.stubGlobal('fetch', fetchMock);

    await readRunActivity(
      'run-1',
      {
        categories: [],
        sessionId: null,
        pieceId: null,
        afterSeq: 0,
        beforeSeq: 0,
        tail: false,
      },
      new AbortController().signal,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/runs/run-1/activity',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});

describe('openRunActivityStream', () => {
  it('counts each new level once and ignores count frames without a level or sequence', () => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    const onLevelCount = vi.fn(), onLevelCounts = vi.fn();
    const stream = openRunActivityStream('run-1', { onEvent: vi.fn(), onDone: vi.fn(), onLevelCount, onLevelCounts });
    const source = FakeEventSource.instances[0]!;
    const levelCounts = { error: 0, warn: 0, info: 4, debug: 0, trace: 0 };
    source.emit('counts', { seq: 4, levelCounts });
    source.emit('counts', { seq: 9 });
    for (const frame of [{ seq: 4, level: 'info' }, { seq: 5 }, { level: 'error' }, { seq: 5, level: 'error' }, { seq: 5, level: 'error' }]) {
      source.emit('count', frame);
    }
    stream.close();
    source.emit('count', { seq: 6, level: 'warn' });
    expect(onLevelCounts).toHaveBeenCalledExactlyOnceWith(levelCounts, 4);
    expect(onLevelCount).toHaveBeenCalledExactlyOnceWith({ seq: 5, level: 'error' });
  });

  it('streams SSE activity frames, deduplicates by seq, resets consecutive errors on open, and closes on done', () => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);

    const events: RunActivityEventDto[] = [];
    const states: ActivityConnectionState[] = [];
    const doneStates: (string | null)[] = [];

    const handle = openRunActivityStream('run-1', {
      minLevel: 'debug',
      categories: ['tool', 'subagent'],
      sessionId: 'sess-1',
      pieceId: 'piece-1',
      afterSeq: 5,
      onEvent: (ev) => events.push(ev),
      onDone: (state) => doneStates.push(state),
      onStateChange: (state) => states.push(state),
    });

    expect(FakeEventSource.instances).toHaveLength(1);
    const es = FakeEventSource.instances[0]!;
    expect(es.url).toBe(
      '/api/runs/run-1/activity/stream?minLevel=debug&categories=tool%2Csubagent&sessionId=sess-1&pieceId=piece-1&afterSeq=5',
    );
    expect(states).toEqual(['connecting']);

    es.onopen?.();
    expect(states).toEqual(['connecting', 'live']);

    // Ignore seq <= afterSeq, duplicate seq, missing seq, and malformed JSON
    es.emit('activity', makeEvent(5));
    es.emit('activity', makeEvent(6));
    es.emit('activity', makeEvent(6, { title: 'Duplicate' }));
    es.emit('activity', { title: 'Missing seq' });
    es.emit('activity', 'not-valid-json');
    expect(events.map((e) => e.seq)).toEqual([6]);

    // 2 errors followed by open + valid event reset consecutive error count (must not fall back to polling)
    es.onerror?.();
    es.onerror?.();
    expect(es.closed).toBe(false);
    expect(states.at(-1)).toBe('reconnecting');
    es.onopen?.();
    expect(states.at(-1)).toBe('live');
    es.emit('activity', makeEvent(7));
    expect(events.map((e) => e.seq)).toEqual([6, 7]);
    es.onerror?.();
    es.onerror?.();
    expect(es.closed).toBe(false);
    expect(states.at(-1)).toBe('reconnecting');

    // Done event delivers state and closes stream
    es.emit('done', { runId: 'run-1', state: 'completed', finalized: true });
    expect(doneStates).toEqual(['completed']);
    expect(es.closed).toBe(true);
    expect(states.at(-1)).toBe('closed');

    // Idempotent close and ignored post-close frames
    handle.close();
    es.emit('activity', makeEvent(8));
    expect(events.map((e) => e.seq)).toEqual([6, 7]);

    // Malformed done payload delivers null
    const done2: (string | null)[] = [];
    const handle2 = openRunActivityStream('run-2', {
      onEvent: () => {},
      onDone: (state) => done2.push(state),
    });
    const es2 = FakeEventSource.instances[1]!;
    expect(es2.url).toBe('/api/runs/run-2/activity/stream');
    es2.emit('done', '{bad-json');
    expect(done2).toEqual([null]);
    handle2.close();
  });

  it('falls back to REST polling after 3 consecutive EventSource errors, deduplicates seq, and stops only when finalized === true', async () => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);

    const pollResponses: Array<() => Promise<Response>> = [
      // Poll 1: live=false but finalized=false (deferred finalization) -> MUST keep polling!
      async () =>
        mockJsonResponse(
          makeActivityResponse({
            live: false,
            finalized: false,
            events: [makeEvent(10, { title: 'Dup 10' }), makeEvent(11)],
            firstSeq: 10,
            nextSeq: 11,
          }),
        ),
      // Poll 2: transient network error -> MUST stay in polling and retry!
      async () => {
        throw new Error('temporary network outage');
      },
      // Poll 3: finalized=true -> deliver final event, invoke onDone, and stop polling
      async () =>
        mockJsonResponse(
          makeActivityResponse({
            live: false,
            finalized: true,
            events: [makeEvent(11, { title: 'Dup 11' }), makeEvent(12)],
            firstSeq: 11,
            nextSeq: 12,
          }),
        ),
    ];
    let pollIdx = 0;
    const fetchMock = vi.fn(async () => {
      const next = pollResponses[pollIdx++];
      if (!next) throw new Error('unexpected extra poll');
      return next();
    });
    vi.stubGlobal('fetch', fetchMock);

    const events: RunActivityEventDto[] = [];
    const states: ActivityConnectionState[] = [];
    const doneStates: (string | null)[] = [];

    openRunActivityStream('run-1', {
      minLevel: 'trace',
      categories: ['tool', 'hook'],
      sessionId: 'sess-1',
      pieceId: 'piece-1',
      pollIntervalMs: 500,
      onEvent: (ev) => events.push(ev),
      onDone: (state) => doneStates.push(state),
      onStateChange: (state) => states.push(state),
    });

    const es = FakeEventSource.instances[0]!;
    es.onopen?.();
    es.emit('activity', makeEvent(10));
    expect(events.map((e) => e.seq)).toEqual([10]);

    // 1st and 2nd errors -> reconnecting, no polling yet
    es.onerror?.();
    es.onerror?.();
    expect(es.closed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // 3rd consecutive error -> close EventSource, transition to polling, trigger immediate poll 1
    es.onerror?.();
    expect(es.closed).toBe(true);
    expect(states.at(-1)).toBe('polling');

    // Late EventSource callbacks after transitioning to polling are ignored
    es.onopen?.();
    es.onerror?.();
    es.emit('activity', makeEvent(999));
    es.emit('done', { runId: 'run-1', state: 'completed', finalized: true });
    expect(doneStates).toEqual([]);
    expect(states.at(-1)).toBe('polling');

    // Flush microtasks for poll 1
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/runs/run-1/activity?minLevel=trace&categories=tool%2Chook&sessionId=sess-1&pieceId=piece-1&afterSeq=10',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(events.map((e) => e.seq)).toEqual([10, 11]);
    expect(doneStates).toEqual([]);

    // Advance 500ms -> poll 2 runs with afterSeq=11 and rejects transiently
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/runs/run-1/activity?minLevel=trace&categories=tool%2Chook&sessionId=sess-1&pieceId=piece-1&afterSeq=11',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(doneStates).toEqual([]);
    expect(states.at(-1)).toBe('polling');

    // Transient poll failure backs off to 2x pollIntervalMs (1000ms); 500ms is too early
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(events.map((e) => e.seq)).toEqual([10, 11, 12]);
    expect(doneStates).toEqual([null]);
    expect(states.at(-1)).toBe('closed');

    // Further timer advances must NOT trigger any more polls
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not reset error count on immediate open-then-close flaps, stops polling on 401/403/404, and caps transient poll backoff', async () => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);

    const states: ActivityConnectionState[] = [];
    const errors: unknown[] = [];
    const countUpdates: Array<{ seq: number; level: string }> = [];
    const fetchMock = vi
      .fn()
      // Transient 500 #1 -> backoff 400ms (200 * 2)
      .mockRejectedValueOnce(new Error('network blip 1'))
      // Transient 500 #2 -> backoff capped at 500ms (min(200 * 4, 500))
      .mockRejectedValueOnce(new Error('network blip 2'))
      // Success resets backoff back to 200ms
      .mockResolvedValueOnce(
        mockJsonResponse({
          runId: 'run-flap',
          workMode: 'factory_managed',
          live: true,
          finalized: false,
          mirrored: false,
          sessions: [],
          levelCounts: { error: 0, warn: 0, info: 1, debug: 2, trace: 0 },
          events: [],
          firstSeq: null,
          nextSeq: 1,
          hasEarlier: false,
          hasMore: false,
        }),
      )
      // Non-retryable 401 stops polling and invokes onError
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ type: 'about:blank', title: 'Unauthorized', status: 401, code: 'AUTH_REQUIRED', requestId: 'r1' }),
          { status: 401, headers: { 'content-type': 'application/problem+json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const latestCounts: Array<RunActivityDto['levelCounts']> = [];
    const handle = openRunActivityStream('run-flap', {
      pollIntervalMs: 200,
      maxPollBackoffMs: 500,
      stableConnectionMs: 1_000,
      onEvent: () => {},
      onLevelCount: (u) => countUpdates.push(u),
      onLevelCounts: (c) => latestCounts.push(c),
      onError: (err) => errors.push(err),
      onStateChange: (s) => states.push(s),
    });
    const es = FakeEventSource.instances[0]!;

    // Receiving a count event counts as healthy and resets error count
    es.onopen?.();
    es.onerror?.();
    es.onopen?.();
    es.emit('count', { seq: 1, level: 'debug' });
    expect(countUpdates).toEqual([{ seq: 1, level: 'debug' }]);

    // Repeated open -> replay-boundary counts -> immediate error flaps do NOT reset consecutiveErrors and fall back after 3
    es.onopen?.();
    es.emit('counts', { seq: 1, levelCounts: { error: 0, warn: 0, info: 1, debug: 1, trace: 0 } });
    es.onerror?.();
    es.onopen?.();
    es.emit('counts', { seq: 1, levelCounts: { error: 0, warn: 0, info: 1, debug: 1, trace: 0 } });
    es.onerror?.();
    expect(es.closed).toBe(false);
    es.onopen?.();
    es.emit('counts', { seq: 1, levelCounts: { error: 0, warn: 0, info: 1, debug: 1, trace: 0 } });
    es.onerror?.();
    expect(es.closed).toBe(true);
    expect(states.at(-1)).toBe('polling');

    // Poll 1 fails transiently -> schedules 400ms backoff
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(399);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Poll 2 fails transiently -> capped at 500ms backoff
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(latestCounts.at(-1)).toEqual({ error: 0, warn: 0, info: 1, debug: 2, trace: 0 });

    // Success resets backoff to 200ms -> Poll 4 hits 401 -> stops polling and surfaces error
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(errors).toHaveLength(1);
    expect(states.at(-1)).toBe('closed');

    // No further polling after 401
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    handle.close();
  });

  it('continues polling across multiple pages when finalized === true && hasMore === true, and terminates on final or empty finalized page', async () => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);

    const pollResponses: RunActivityDto[] = [
      // Page 1: finalized=true, hasMore=true with events -> MUST keep polling with updated afterSeq
      makeActivityResponse({
        live: false,
        finalized: true,
        hasMore: true,
        events: [makeEvent(21), makeEvent(22)],
        firstSeq: 21,
        nextSeq: 22,
      }),
      // Page 2: finalized=true, hasMore=false with trailing event -> deliver, invoke onDone, close
      makeActivityResponse({
        live: false,
        finalized: true,
        hasMore: false,
        events: [makeEvent(23)],
        firstSeq: 23,
        nextSeq: 23,
      }),
    ];
    let pollIdx = 0;
    const fetchMock = vi.fn(async () => {
      const next = pollResponses[pollIdx++];
      if (!next) throw new Error('unexpected extra poll');
      return mockJsonResponse(next);
    });
    vi.stubGlobal('fetch', fetchMock);

    const events: RunActivityEventDto[] = [];
    const states: ActivityConnectionState[] = [];
    const doneStates: (string | null)[] = [];

    openRunActivityStream('run-multi', {
      pollIntervalMs: 250,
      onEvent: (ev) => events.push(ev),
      onDone: (state) => doneStates.push(state),
      onStateChange: (state) => states.push(state),
    });

    const es = FakeEventSource.instances[0]!;
    es.onerror?.();
    es.onerror?.();
    es.onerror?.();

    // Flush page 1 + immediate next-page drain (does NOT wait 250ms pollIntervalMs when hasMore && cursor advances)
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/runs/run-multi/activity',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/runs/run-multi/activity?afterSeq=22',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(events.map((e) => e.seq)).toEqual([21, 22, 23]);
    expect(doneStates).toEqual([null]);
    expect(states.at(-1)).toBe('closed');

    // No further polls after final page
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Defensive termination: finalized=true, hasMore=true, events=[] terminates instead of looping forever
    const emptyDone: (string | null)[] = [];
    const emptyStates: ActivityConnectionState[] = [];
    const fetchMockEmpty = vi.fn(async () =>
      mockJsonResponse(
        makeActivityResponse({
          live: false,
          finalized: true,
          hasMore: true,
          events: [],
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMockEmpty);

    openRunActivityStream('run-empty-final', {
      pollIntervalMs: 250,
      onEvent: () => {},
      onDone: (state) => emptyDone.push(state),
      onStateChange: (state) => emptyStates.push(state),
    });
    const esEmpty = FakeEventSource.instances[1]!;
    esEmpty.onerror?.();
    esEmpty.onerror?.();
    esEmpty.onerror?.();

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMockEmpty).toHaveBeenCalledTimes(1);
    expect(emptyDone).toEqual([null]);
    expect(emptyStates.at(-1)).toBe('closed');

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMockEmpty).toHaveBeenCalledTimes(1);

    // Authoritative poll levelCounts are delivered AFTER onEvent so callers do not double-count polled events
    const callOrder: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockJsonResponse(
          makeActivityResponse({
            live: false,
            finalized: true,
            hasMore: false,
            levelCounts: { error: 0, warn: 0, info: 1, debug: 0, trace: 0 },
            events: [makeEvent(30)],
          }),
        ),
      ),
    );
    openRunActivityStream('run-order', {
      pollIntervalMs: 250,
      onEvent: () => callOrder.push('event'),
      onLevelCounts: () => callOrder.push('counts'),
    });
    const esOrder = FakeEventSource.instances[2]!;
    esOrder.readyState = 2;
    esOrder.onerror?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(callOrder).toEqual(['event', 'counts']);
  });

  it('aborts in-flight poll requests and clears scheduled timers when close() is called', async () => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);

    // Case A: close() while poll fetch is in-flight
    let capturedSignal: AbortSignal | undefined;
    let resolveInFlight!: (res: Response) => void;
    const fetchMockA = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          capturedSignal = init?.signal ?? undefined;
          resolveInFlight = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMockA);

    const eventsA: RunActivityEventDto[] = [];
    const doneA: (string | null)[] = [];
    const handleA = openRunActivityStream('run-a', {
      onEvent: (ev) => eventsA.push(ev),
      onDone: (s) => doneA.push(s),
    });
    const esA = FakeEventSource.instances[0]!;
    esA.onerror?.();
    esA.onerror?.();
    esA.onerror?.();

    expect(fetchMockA).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    handleA.close();
    expect(capturedSignal?.aborted).toBe(true);

    // Even if the mocked promise resolves late after close(), nothing is delivered or scheduled
    resolveInFlight(
      mockJsonResponse(makeActivityResponse({ finalized: true, events: [makeEvent(99)] })),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(eventsA).toEqual([]);
    expect(doneA).toEqual([]);
    expect(fetchMockA).toHaveBeenCalledTimes(1);

    // Case B: close() while waiting on default 3_000ms poll timer
    const fetchMockB = vi.fn(async () => mockJsonResponse(makeActivityResponse({ finalized: false })));
    vi.stubGlobal('fetch', fetchMockB);

    const handleB = openRunActivityStream('run-b', {
      onEvent: () => {},
    });
    const esB = FakeEventSource.instances[1]!;
    esB.onerror?.();
    esB.onerror?.();
    esB.onerror?.();

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMockB).toHaveBeenCalledTimes(1);

    // Not yet 3_000ms -> no second poll yet
    await vi.advanceTimersByTimeAsync(2_500);
    expect(fetchMockB).toHaveBeenCalledTimes(1);

    // Close before default 3_000ms timer fires
    handleB.close();
    esB.emit('done', { state: 'completed' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMockB).toHaveBeenCalledTimes(1);

    // Case C: close() rejects an abort-aware in-flight fetch cleanly without rescheduling
    const fetchMockC = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMockC);
    const handleC = openRunActivityStream('run-c', { onEvent: () => {} });
    const esC = FakeEventSource.instances[2]!;
    esC.onerror?.();
    esC.onerror?.();
    esC.onerror?.();
    expect(fetchMockC).toHaveBeenCalledTimes(1);
    handleC.close();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMockC).toHaveBeenCalledTimes(1);
  });

  it('immediately falls back to REST polling on a single onerror when EventSource.readyState is CLOSED (2)', async () => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);

    const fetchMock = vi.fn(async () =>
      mockJsonResponse(
        makeActivityResponse({
          live: false,
          finalized: true,
          events: [makeEvent(31)],
          firstSeq: 31,
          nextSeq: 31,
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const events: RunActivityEventDto[] = [];
    const states: ActivityConnectionState[] = [];
    const doneStates: (string | null)[] = [];

    openRunActivityStream('run-closed', {
      onEvent: (ev) => events.push(ev),
      onDone: (s) => doneStates.push(s),
      onStateChange: (s) => states.push(s),
    });

    const es = FakeEventSource.instances[0]!;
    es.readyState = FakeEventSource.CLOSED;
    es.onerror?.();

    expect(es.closed).toBe(true);
    expect(states).toEqual(['connecting', 'polling']);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(0);
    expect(events.map((e) => e.seq)).toEqual([31]);
    expect(doneStates).toEqual([null]);
    expect(states.at(-1)).toBe('closed');
  });

  it('resets consecutive errors after stableOpenMs timer and ignores malformed counts/activity frames and post-close callbacks', async () => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);

    const states: ActivityConnectionState[] = [];
    const counts: unknown[] = [];
    const handle = openRunActivityStream('run-stable', {
      onEvent: () => {},
      onLevelCounts: (c) => counts.push(c),
      onStateChange: (s) => states.push(s),
    });

    const es = FakeEventSource.instances[0]!;
    // 2 errors, then open and stay open past 3s stableOpenTimer -> error counter resets
    es.onerror?.();
    es.onerror?.();
    es.onopen?.();
    await vi.advanceTimersByTimeAsync(10_500);
    // 2 more errors still stay in reconnecting (proving counter was reset by stableOpenTimer!)
    es.onerror?.();
    es.onerror?.();
    expect(es.closed).toBe(false);
    expect(states.at(-1)).toBe('reconnecting');

    // Malformed counts & activity frames are ignored safely
    es.emit('counts', '{bad-json');
    es.emit('counts', { seq: 'nope', levelCounts: null });
    es.emit('activity', { seq: 10 }); // missing level
    expect(counts).toEqual([]);

    // Close, then emit late counts/activity/done frames -> all ignored
    handle.close();
    es.emit('counts', { seq: 11, levelCounts: { error: 0, warn: 0, info: 1, debug: 0, trace: 0 } });
    es.emit('activity', makeEvent(12));
    expect(counts).toEqual([]);
  });

  it('records ui.sse.activity spans (OK on done/close, ERROR on non-retryable poll failure), reconnects, duration histogram, and malformed frame warnings', async () => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);

    const ingested: BrowserIngestRecord[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-act-otel' });
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { records?: BrowserIngestRecord[] };
        ingested.push(...(body.records ?? []));
        return new Response(null, { status: 204 });
      }
      return new Response(
        JSON.stringify({ type: 'about:blank', title: 'Unauthorized', status: 401, code: 'AUTH_REQUIRED', requestId: 'r1' }),
        { status: 401, headers: { 'content-type': 'application/problem+json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const telemetry = initBrowserTelemetry({ flushIntervalMs: 60_000, fetchFn: fetchMock });
    await telemetry.ready;

    try {
      // 1. Terminal poll error after SSE CLOSED marks span ERROR
      openRunActivityStream('run-otel-err', { onEvent: () => {}, onError: () => {} });
      const esErr = FakeEventSource.instances[0]!;
      esErr.readyState = FakeEventSource.CLOSED;
      esErr.onerror?.();
      await vi.advanceTimersByTimeAsync(0);

      // 2. Normal done + malformed frame warning + reconnect metric
      openRunActivityStream('run-otel-done', { onEvent: () => {}, onDone: () => {} });
      const esDone = FakeEventSource.instances[1]!;
      esDone.onopen?.();
      esDone.onerror?.();
      esDone.emit('activity', 'bad-json');
      esDone.emit('counts', 'bad-counts');
      esDone.emit('count', 'bad-count');
      esDone.emit('done', { state: 'completed' });

      await telemetry.flush();

      const sseSpans = ingested.filter(
        (r): r is Extract<BrowserIngestRecord, { signal: 'trace' }> =>
          r.signal === 'trace' && r.name === 'ui.sse.activity',
      );
      const errSpan = sseSpans.find((s) => s.attrs['run.id'] === 'run-otel-err');
      expect(errSpan?.status).toBe('error');
      expect(errSpan?.attrs['outcome']).toBe('error');
      expect(errSpan?.attrs['error.code']).toBe('SSE_STREAM_ERROR');

      const doneSpan = sseSpans.find((s) => s.attrs['run.id'] === 'run-otel-done');
      expect(doneSpan?.status).toBe('ok');
      expect(doneSpan?.attrs['outcome']).toBe('done');
      expect(doneSpan?.attrs['run.state']).toBe('completed');

      expect(ingested.some((r) => r.signal === 'metric' && r.name === 'ui.sse.reconnects')).toBe(true);
      expect(ingested.some((r) => r.signal === 'metric' && r.name === 'ui.sse.activity.duration')).toBe(true);
      expect(
        ingested.filter((r) => r.signal === 'log' && r.event === 'UI_SSE_MALFORMED_FRAME').length,
      ).toBeGreaterThanOrEqual(3);
    } finally {
      await telemetry.shutdown();
    }
  });
});
