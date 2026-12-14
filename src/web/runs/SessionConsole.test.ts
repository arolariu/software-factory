import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { RunDetail } from './control-room-client.js';
import SessionConsole from './SessionConsole.svelte';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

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
    const ev = { data: JSON.stringify(data) } as MessageEvent;
    for (const listener of this.listeners.get(type) ?? []) {
      listener(ev);
    }
  }

  close(): void {
    this.closed = true;
  }
}

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
  target.remove();
});

const sessions: RunDetail['sessions'] = [{
  id: 'sess-1',
  sessionId: 'sdk-1',
  role: 'planner',
  pieceId: null,
  model: 'claude-opus-4.6',
  state: 'in_progress',
  observedAt: '2026-12-12T10:00:00.000Z',
  url: null,
  usage: null,
  local: {
    passKind: 'planner_initial',
    status: 'running',
    startedAt: '2026-12-12T10:00:00.000Z',
    endedAt: null,
    durationMs: null,
    failureCategory: null,
    errorCode: null,
    errorNote: null,
    errorDetail: null,
    exitCode: null,
    exitSignal: null,
    retryCount: 0,
    toolCallCount: 2,
    failedToolCount: 0,
    promptSummary: 'Create implementation plan for issue #42',
    lastOutputExcerpt: null,
    statusHistory: [{ status: 'running', at: '2026-12-12T10:00:00.000Z' }],
  },
}];

it('renders live SSE events across kinds, collapses large tool output, filters by kind/session, and handles reconnects', async () => {
  const largeOutput = Array.from({ length: 18 }, (_, i) => `line ${i + 1}: test output`).join('\n');
  const initialConsole: ApiDto<'runConsole'> = {
    runId: 'run-42',
    live: true,
    sessions: [],
    events: [
      { seq: 1, sessionRowId: 'sess-1', kind: 'prompt', occurredAt: '2026-12-12T10:00:00.000Z', payload: { summary: 'Plan issue #42' } },
      { seq: 2, sessionRowId: 'sess-1', kind: 'permission', occurredAt: '2026-12-12T10:00:01.000Z', payload: { summary: 'Denied shell: git push blocked', decision: 'reject' } },
      { seq: 3, sessionRowId: 'sess-1', kind: 'tool_result', occurredAt: '2026-12-12T10:00:02.000Z', payload: { summary: 'Tool powershell succeeded', detail: largeOutput, success: true } },
    ],
    nextSeq: 3,
    hasMore: false,
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(initialConsole)));

  instance = mount(SessionConsole, {
    target,
    props: { runId: 'run-42', runState: 'planning', workMode: 'factory_managed', sessions },
  });

  await expect.element(page.getByText('Plan issue #42')).toBeVisible();
  await expect.element(page.getByText('Denied shell: git push blocked')).toBeVisible();
  // Large tool output is collapsed with expand button
  await expect.element(page.getByRole('button', { name: /Show full output/ })).toBeVisible();
  await page.getByRole('button', { name: /Show full output/ }).click();
  await expect.element(page.getByText(/line 18: test output/)).toBeVisible();
  await page.getByRole('button', { name: /Collapse output/ }).click();
  await expect.element(page.getByRole('button', { name: /Show full output/ })).toBeVisible();

  // Live SSE opens and appends a new assistant_message and error event
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const es = FakeEventSource.instances[0]!;
  es.onopen?.();
  await expect.element(page.getByText('Live', { exact: true })).toBeVisible();

  es.emit('console', {
    seq: 4,
    sessionRowId: 'sess-1',
    kind: 'assistant_message',
    occurredAt: '2026-12-12T10:00:03.000Z',
    payload: { summary: 'Wrote plan.md and adr.md', detail: 'Wrote plan.md and adr.md' },
  });
  es.emit('console', {
    seq: 5,
    sessionRowId: 'sess-1',
    kind: 'error',
    occurredAt: '2026-12-12T10:00:04.000Z',
    payload: { summary: 'Validation check failed', detail: 'Missing section' },
  });
  await expect.element(page.getByText('Wrote plan.md and adr.md')).toBeVisible();
  await expect.element(page.getByText('Validation check failed')).toBeVisible();

  // Kind filter narrows visible rows to Errors only
  await page.getByRole('button', { name: 'Errors', exact: true }).click();
  await expect.element(page.getByText('Validation check failed')).toBeVisible();
  await expect.element(page.getByText('Wrote plan.md and adr.md')).not.toBeInTheDocument();

  // Reconnect indicator appears on SSE error
  es.onerror?.();
  await expect.element(page.getByText('Reconnecting…')).toBeVisible();

  // Log container is keyboard-focusable and suppresses live screen-reader flooding
  const logEl = target.querySelector('[role="log"]');
  expect(logEl?.getAttribute('tabindex')).toBe('0');
  expect(logEl?.getAttribute('aria-live')).toBe('off');
});

it('shows waiting state for active empty run, persisted transcript for terminal run, and empty state for github_managed or unrecorded runs', async () => {
  // 1. Active run with 0 events shows waiting state
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    runId: 'run-42', live: true, sessions: [], events: [], nextSeq: null, hasMore: false,
  })));
  instance = mount(SessionConsole, {
    target,
    props: { runId: 'run-42', runState: 'planning', workMode: 'factory_managed', sessions },
  });
  await expect.element(page.getByText(/Waiting for local Copilot session output/)).toBeVisible();
  await unmount(instance);

  // 2. Completed run loads persisted transcript without opening EventSource
  FakeEventSource.instances = [];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    runId: 'run-42',
    live: false,
    sessions: [],
    events: [{ seq: 1, sessionRowId: 'sess-1', kind: 'status', occurredAt: '2026-12-12T10:00:00.000Z', payload: { summary: 'Session completed.' } }],
    nextSeq: 1,
    hasMore: false,
  })));
  instance = mount(SessionConsole, {
    target,
    props: { runId: 'run-42', runState: 'completed', workMode: 'factory_managed', sessions },
  });
  await expect.element(page.getByText('Persisted transcript')).toBeVisible();
  await expect.element(page.getByText('Session completed.')).toBeVisible();
  expect(FakeEventSource.instances).toHaveLength(0);
  await unmount(instance);

  // 3. GitHub-managed run shows explicit cloud-hosted note without fetching local console
  const fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  instance = mount(SessionConsole, {
    target,
    props: { runId: 'run-42', runState: 'working', workMode: 'github_managed', sessions: [] },
  });
  await expect.element(page.getByText(/Live console streaming is available for Factory-managed/)).toBeVisible();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('exercises all event kinds, session selector, filter chips, scroll pause/jump, done event, and load error', async () => {
  const twoSessions: RunDetail['sessions'] = [
    sessions[0]!,
    {
      ...sessions[0]!,
      id: 'sess-2',
      role: 'implementer',
      pieceId: 'p1',
      local: { ...sessions[0]!.local!, passKind: 'implement_piece' },
    },
  ];
  const allKindEvents: ApiDto<'runConsoleEvent'>[] = [
    { seq: 1, sessionRowId: 'sess-1', kind: 'status', occurredAt: '2026-12-12T10:00:00.000Z', payload: { summary: 'Starting' } },
    { seq: 2, sessionRowId: 'sess-1', kind: 'tool_start', occurredAt: '2026-12-12T10:00:01.000Z', payload: { summary: 'Tool view started', detail: 'README.md' } },
    { seq: 3, sessionRowId: 'sess-1', kind: 'tool_result', occurredAt: '2026-12-12T10:00:02.000Z', payload: { summary: 'Tool view failed', detail: 'ENOENT', success: false } },
    { seq: 4, sessionRowId: 'sess-1', kind: 'permission', occurredAt: '2026-12-12T10:00:03.000Z', payload: { summary: 'Allowed read', decision: 'approve-once' } },
    { seq: 5, sessionRowId: 'sess-1', kind: 'retry', occurredAt: '2026-12-12T10:00:04.000Z', payload: { summary: 'Retrying after startup' } },
    { seq: 6, sessionRowId: 'sess-1', kind: 'usage', occurredAt: '2026-12-12T10:00:05.000Z', payload: { summary: 'Recorded usage' } },
    { seq: 7, sessionRowId: 'sess-2', kind: 'truncated', occurredAt: '2026-12-12T10:00:06.000Z', payload: { summary: 'Event cap reached' } },
  ];
  const selectedCalls: (string | null)[] = [];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    runId: 'run-42', live: true, sessions: [], events: allKindEvents, nextSeq: 7, hasMore: false,
  })));

  instance = mount(SessionConsole, {
    target,
    props: {
      runId: 'run-42',
      runState: 'working',
      workMode: 'factory_managed',
      sessions: twoSessions,
      onSelectSession: (id) => selectedCalls.push(id),
    },
  });

  await expect.element(page.getByText('Event cap reached')).toBeVisible();
  await expect.element(page.getByText('Recorded usage')).toBeVisible();

  // Filter chips: Messages, Tools, All
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await expect.element(page.getByText('Tool view failed')).toBeVisible();
  await page.getByRole('button', { name: 'Messages', exact: true }).click();
  await expect.element(page.getByText(/Waiting for local Copilot session output/)).toBeVisible();
  await page.getByRole('button', { name: 'All', exact: true }).click();

  // Session selector switches filter and calls onSelectSession
  await page.getByLabelText('Filter console by session').selectOptions('sess-2');
  expect(selectedCalls).toEqual(['sess-2']);
  await page.getByLabelText('Filter console by session').selectOptions('');
  expect(selectedCalls).toEqual(['sess-2', null]);

  // Simulate scroll-up to pause auto-scroll, then click "Jump to latest ↓"
  const logEl = target.querySelector('[role="log"]') as HTMLDivElement;
  Object.defineProperty(logEl, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(logEl, 'clientHeight', { value: 300, configurable: true });
  logEl.scrollTop = 0;
  logEl.dispatchEvent(new Event('scroll'));
  await expect.element(page.getByRole('button', { name: /Jump to latest/ })).toBeVisible();
  await page.getByRole('button', { name: /Jump to latest/ }).click();

  // SSE done transitions badge to Persisted transcript
  await vi.waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(1));
  const latestEs = FakeEventSource.instances.at(-1)!;
  latestEs.emit('done', { runId: 'run-42', state: 'completed' });
  await expect.element(page.getByText('Persisted transcript')).toBeVisible();
  await unmount(instance);

  // Fetch failure shows explicit alert
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 500 })));
  instance = mount(SessionConsole, {
    target,
    props: { runId: 'run-42', runState: 'working', workMode: 'factory_managed', sessions },
  });
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load session console output.');
  await unmount(instance);

  // Trims oldest events past maxEvents and falls back to kind when summary is absent
  FakeEventSource.instances = [];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    runId: 'run-42',
    live: true,
    sessions: [],
    events: [
      { seq: 1, sessionRowId: 'unknown-sess', kind: 'status', occurredAt: '2026-12-12T10:00:00.000Z', payload: {} },
      { seq: 2, sessionRowId: 'sess-1', kind: 'status', occurredAt: '2026-12-12T10:00:01.000Z', payload: { summary: 'Second' } },
    ],
    nextSeq: 2,
    hasMore: false,
  })));
  instance = mount(SessionConsole, {
    target,
    props: { runId: 'run-42', runState: 'working', workMode: 'factory_managed', sessions: twoSessions, maxEvents: 2 },
  });
  await expect.element(page.getByText('Second')).toBeVisible();
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  FakeEventSource.instances[0]!.emit('console', {
    seq: 3, sessionRowId: 'sess-1', kind: 'status', occurredAt: '2026-12-12T10:00:02.000Z', payload: { summary: 'Third' },
  });
  await expect.element(page.getByText(/Earlier output trimmed \(1 lines omitted/)).toBeVisible();
  await expect.element(page.getByText('Third')).toBeVisible();
  // Thread 4: live trim past maxEvents makes "Load earlier events" available even though initial hasEarlier was false
  await expect.element(page.getByRole('button', { name: 'Load earlier events' })).toBeVisible();
  await unmount(instance);

  // Threads 5 & 6: at full maxEvents window, Load earlier events retains the historical page (not discarded),
  // Jump to latest reloads the tail, and switching session filter cancels an in-flight earlier request.
  let earlierGate: PromiseWithResolvers<Response> | null = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('beforeSeq=3')) {
      return Response.json({
        runId: 'run-42', live: false, sessions: [],
        events: [
          { seq: 1, sessionRowId: 'sess-1', kind: 'status', occurredAt: '2026-12-12T10:00:00.000Z', payload: { summary: 'Historic seq 1' } },
          { seq: 2, sessionRowId: 'sess-1', kind: 'status', occurredAt: '2026-12-12T10:00:01.000Z', payload: { summary: 'Historic seq 2' } },
        ],
        firstSeq: 1, nextSeq: 2, hasEarlier: true, hasMore: false,
      });
    }
    if (url.includes('beforeSeq=1')) {
      earlierGate = Promise.withResolvers<Response>();
      init?.signal?.addEventListener('abort', () => earlierGate?.reject(new DOMException('Aborted', 'AbortError')));
      return earlierGate.promise;
    }
    if (url.includes('sessionId=sess-2')) {
      return Response.json({
        runId: 'run-42', live: false, sessions: [],
        events: [{ seq: 9, sessionRowId: 'sess-2', kind: 'status', occurredAt: '2026-12-12T10:00:09.000Z', payload: { summary: 'Session 2 only' } }],
        firstSeq: 9, nextSeq: 9, hasEarlier: false, hasMore: false,
      });
    }
    return Response.json({
      runId: 'run-42', live: false, sessions: [],
      events: [
        { seq: 3, sessionRowId: 'sess-1', kind: 'status', occurredAt: '2026-12-12T10:00:03.000Z', payload: { summary: 'Tail seq 3' } },
        { seq: 4, sessionRowId: 'sess-1', kind: 'error', occurredAt: '2026-12-12T10:00:04.000Z', payload: { summary: 'Tail seq 4' } },
      ],
      firstSeq: 3, nextSeq: 4, hasEarlier: true, hasMore: false,
    });
  }));
  instance = mount(SessionConsole, {
    target,
    props: { runId: 'run-42', runState: 'failed', workMode: 'factory_managed', sessions: twoSessions, maxEvents: 2 },
  });
  await expect.element(page.getByText('Tail seq 4')).toBeVisible();
  await page.getByRole('button', { name: 'Load earlier events' }).click();
  // Historical page [1, 2] is retained in the bounded 2-event window (not discarded!)
  await expect.element(page.getByText('Historic seq 1')).toBeVisible();
  await expect.element(page.getByText('Historic seq 2')).toBeVisible();
  // Clicking Load earlier events again starts beforeSeq=1; changing session filter cancels it cleanly without corrupting sess-2
  await page.getByRole('button', { name: 'Load earlier events' }).click();
  await page.getByLabelText('Filter console by session').selectOptions('sess-2');
  await expect.element(page.getByText('Session 2 only')).toBeVisible();
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
});

it('streams live console events and SSE updates for BYOC runs', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    runId: 'run-byoc',
    live: true,
    sessions: [],
    events: [{ seq: 1, sessionRowId: 'sess-1', kind: 'status', occurredAt: '2026-12-14T10:00:00.000Z', payload: { summary: 'BYOC lease active' } }],
    nextSeq: 1,
    hasMore: false,
  })));

  instance = mount(SessionConsole, {
    target,
    props: { runId: 'run-byoc', runState: 'working', workMode: 'byoc', sessions },
  });

  await expect.element(page.getByText('BYOC lease active')).toBeVisible();
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const es = FakeEventSource.instances[0]!;
  es.onopen?.();
  await expect.element(page.getByText('Live', { exact: true })).toBeVisible();
  es.emit('console', {
    seq: 2,
    sessionRowId: 'sess-1',
    kind: 'assistant_message',
    occurredAt: '2026-12-14T10:00:05.000Z',
    payload: { summary: 'Running tests on paired runner' },
  });
  await expect.element(page.getByText('Running tests on paired runner')).toBeVisible();
});
