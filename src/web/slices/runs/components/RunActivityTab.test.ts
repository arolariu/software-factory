import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { RunActivityDto, RunActivityEventDto } from '../../../../shared/slices/runs/schemas.js';
import type { RunDetail } from '../control-room-client.js';
import RunActivityTab from './RunActivityTab.svelte';
import { createActivityWindow } from '../activity-window.svelte.js';
import '../../../portal.css';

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
  vi.restoreAllMocks();
  target.remove();
});

const sessions: RunDetail['sessions'] = [
  {
    id: 'sess-1',
    sessionId: 'sdk-1',
    role: 'planner',
    pieceId: null,
    model: 'claude-opus-4.6',
    state: 'in_progress',
    observedAt: '2026-12-13T10:00:00.000Z',
    url: null,
    usage: null,
    local: {
      passKind: 'planner_initial',
      status: 'running',
      startedAt: '2026-12-13T10:00:00.000Z',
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
      promptSummary: 'Plan issue #137',
      lastOutputExcerpt: null,
      agentPackage: null,
      agentName: null,
      agentSkills: [],
      agentScripts: [],
      statusHistory: [{ status: 'running', at: '2026-12-13T10:00:00.000Z' }],
    },
  },
  {
    id: 'sess-2',
    sessionId: 'sdk-2',
    role: 'implementer',
    pieceId: 'p1',
    model: 'gpt-5',
    state: 'in_progress',
    observedAt: '2026-12-13T10:02:00.000Z',
    url: null,
    usage: null,
  },
];

const pieces: RunDetail['pieces'] = [
  {
    id: 'p1',
    ordinal: 1,
    title: 'Activity normalizer',
    state: 'implementing',
    blocker: null,
    dependsOn: [],
    label: null,
    issue: null,
    pr: null,
    checks: null,
    checkCounts: null,
    round: 1,
    openFindings: null,
    review: null,
    blockerNote: null,
    note: null,
    previousPrs: [],
    actions: {
      retryPiece: { available: false, reasonCode: 'ACTION_UNAVAILABLE' },
      retryReview: { available: false, reasonCode: 'ACTION_UNAVAILABLE' },
    },
  },
];

function makeEvent(
  overrides: Partial<RunActivityEventDto> & { seq: number; eventId: string; title: string },
): RunActivityEventDto {
  return {
    parentEventId: null,
    pieceId: null,
    sessionRowId: 'sess-1',
    runtimeSource: 'factory_managed',
    sdkType: 'tool.execution_complete',
    category: 'tool',
    level: 'info',
    status: 'succeeded',
    occurredAt: `2026-12-13T10:00:${String(overrides.seq % 60).padStart(2, '0')}.000Z`,
    payload: {},
    ...overrides,
  };
}

function makeActivityResponse(
  overrides: Partial<RunActivityDto> = {},
): RunActivityDto {
  const events = overrides.events ?? [];
  return {
    runId: 'run-137',
    workMode: 'factory_managed',
    live: true,
    finalized: false,
    mirrored: false,
    sessions: [],
    levelCounts: { error: 1, warn: 2, info: 5, debug: 12, trace: 4 },
    events,
    firstSeq: events[0]?.seq ?? null,
    nextSeq: events[events.length - 1]?.seq ?? null,
    hasEarlier: false,
    hasMore: false,
    ...overrides,
  };
}

function themeColor(token: string) {
  const { style } = document.createElement('span');
  style.color = getComputedStyle(document.documentElement).getPropertyValue(token);
  return style.color;
}

it('uses the raw status and focus palette without recoloring light controls or Timeline', async () => {
  const snapshot = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', () => snapshot.promise);
  instance = mount(RunActivityTab, {
    target,
    props: { runId: 'run-137', runState: 'working', workMode: 'factory_managed', pieces, sessions, viewMode: 'raw', maxEvents: 1 },
  });
  const log = page.getByRole('log').element();
  const muted = themeColor('--log-muted');
  const tabTo = async (element: Element, ring = '--log-focus') => {
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(element);
    const style = getComputedStyle(element);
    expect(style.outlineStyle).toBe('solid');
    expect(style.outlineWidth).toBe('2px');
    expect(style.outlineOffset).toBe(element === log ? '-2px' : '2px');
    expect(style.outlineColor).toBe(themeColor(ring));
  };

  const loading = page.getByText('Loading run activity…');
  await expect.element(loading).toBeVisible();
  expect(getComputedStyle(log).backgroundColor).toBe('rgb(16, 20, 27)');
  expect(getComputedStyle(loading.element()).color).toBe(muted);
  snapshot.resolve(Response.json(makeActivityResponse({ levelCounts: { error: 0, warn: 0, info: 0, debug: 0, trace: 0 } })));
  const empty = page.getByText('Waiting for run activity…');
  await expect.element(empty).toBeVisible();
  expect(getComputedStyle(empty.element()).color).toBe(muted);
  await page.getByRole('searchbox').click();
  await tabTo(log);

  const stream = FakeEventSource.instances[0]!;
  stream.emit('activity', makeEvent({ seq: 1, eventId: 'a', title: 'First check' }));
  stream.emit('activity', makeEvent({ seq: 2, eventId: 'b', title: 'Next check', payload: { detail: 'row\n'.repeat(16) } }));
  const trimmed = page.getByText(/Earlier events trimmed/);
  await expect.element(trimmed).toBeVisible();
  expect(getComputedStyle(trimmed.element()).color).toBe(muted);
  await tabTo(page.getByRole('button', { name: 'Load earlier' }).element());
  const time = log.querySelector('time')!;
  await tabTo(time);
  expect(getComputedStyle(time).color).toBe(muted);
  const expand = page.getByRole('button', { name: 'Show full details' });
  await tabTo(expand.element());
  await expand.hover();
  const toggle = getComputedStyle(expand.element());
  expect(toggle.borderColor).toBe(toggle.color);
  expect(toggle.outlineColor).toBe(themeColor('--log-focus'));
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('button', { name: 'Collapse details' })).toBeVisible();
  const selection = getComputedStyle(log.querySelector('pre')!, '::selection');
  expect([selection.color, selection.backgroundColor]).toEqual([themeColor('--ink'), themeColor('--selection')]);
  const copy = page.getByRole('button', { name: 'Copy payload' });
  await tabTo(copy.element());
  await copy.hover();
  const button = getComputedStyle(copy.element());
  expect([button.color, button.backgroundColor]).toEqual([themeColor('--ink'), themeColor('--quiet')]);

  await page.getByRole('button', { name: 'Timeline' }).click();
  expect(getComputedStyle(log).backgroundColor).toBe(themeColor('--surface'));
  expect(getComputedStyle(trimmed.element()).color).toBe(themeColor('--muted'));
  (page.getByRole('button', { name: /^Export .* matching/ }).element() as HTMLElement).focus();
  await tabTo(log, '--link');
});

it('keeps surrounding events live until the query changes or the inspected event leaves the window', async () => {
  const events = [makeEvent({ seq: 1, eventId: 'a', title: 'Inspect step' }), makeEvent({ seq: 2, eventId: 'b', title: 'Later' })];
  vi.stubGlobal('fetch', async () => Response.json(makeActivityResponse({ events })));
  instance = mount(RunActivityTab, {
    target, props: { runId: 'run-137', runState: 'working', workMode: 'factory_managed', pieces, sessions, maxEvents: 3 },
  });
  const search = page.getByLabelText('Search loaded activity');
  const show = page.getByRole('button', { name: 'Show surrounding events' });
  const context = page.getByRole('region', { name: 'Surrounding events' });
  await search.fill('Inspect');
  await show.click();
  await expect.element(context).toMatchTextContent('Later');
  const stream = FakeEventSource.instances[0]!;
  stream.emit('activity', makeEvent({ seq: 3, eventId: 'c', title: 'New neighbor' }));
  await expect.element(context).toMatchTextContent('New neighbor');
  await search.fill('Inspect step');
  await expect.element(context).not.toBeInTheDocument();
  await show.click();
  await expect.element(context).toBeVisible();
  stream.emit('activity', makeEvent({ seq: 4, eventId: 'd', title: 'Last event' }));
  await expect.element(context).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Export 0 matching events' })).toBeDisabled();
});

it('exports only 18 matches from 200 loaded events even when the context includes a distant parent', async () => {
  const events = Array.from({ length: 200 }, (_, index) => makeEvent({
    seq: index + 1, eventId: `event:${index}`, parentEventId: index === 9 ? 'event:1' : null,
    title: index >= 9 && index < 27 ? `Match ${index}` : `Other ${index}`,
    occurredAt: new Date(Date.UTC(2026, 10, 10, 0, 0, index)).toISOString(),
  }));
  vi.stubGlobal('fetch', async () => Response.json(makeActivityResponse({ events })));
  const makeBlob = vi.spyOn(URL, 'createObjectURL');
  let filename = '';
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { filename = this.download; });
  instance = mount(RunActivityTab, { target, props: { runId: 'run-137', runState: 'working', workMode: 'factory_managed', pieces, sessions } });
  await expect.element(page.getByText('Other 1', { exact: true })).toBeVisible();
  const search = page.getByLabelText('Search loaded activity');
  await search.fill('Match');
  await page.getByRole('button', { name: 'Show surrounding events' }).first().click();
  const context = page.getByRole('region', { name: 'Surrounding events' });
  await expect.element(context).toMatchTextContent(/Other 1.*Other 7.*Other 8.*Match 9/);
  await page.getByRole('button', { name: 'Raw log' }).click();
  await expect.element(context).toBeVisible();
  await page.getByRole('button', { name: 'Export 18 matching events' }).click();
  expect(filename).toMatch(/^run-activity-\d{8}T\d{6}Z\.jsonl$/);
  const data = makeBlob.mock.calls[0]![0];
  if (!(data instanceof Blob)) throw new Error('Expected a JSONL download');
  expect((await data.text()).trim().split('\n').map((row) => JSON.parse(row).seq)).toEqual(events.slice(9, 27).map((event) => event.seq));
  await page.getByRole('button', { name: 'Hide surrounding events' }).click();
  await expect.element(context).not.toBeInTheDocument();
  await search.fill('Match 17');
  await expect.element(page.getByRole('button', { name: 'Export 1 matching event', exact: true })).toBeEnabled();
  await search.fill('unknown');
  await expect.element(context).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Export 0 matching events' })).toBeDisabled();
});

it('searches loaded titles and keys, copies one payload and exports just matching events', async () => {
  const events = [
    makeEvent({ seq: 1, eventId: 'a', title: 'Preparing files', payload: { fileCount: 2 } }),
    makeEvent({ seq: 2, eventId: 'b', title: 'Final check' }),
  ];
  vi.stubGlobal('fetch', async () => Response.json(makeActivityResponse({ events })));
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const makeBlob = vi.spyOn(URL, 'createObjectURL');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  instance = mount(RunActivityTab, { target, props: { runId: 'run-137', runState: 'working', workMode: 'factory_managed', pieces, sessions } });
  await expect.element(page.getByText('Final check')).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Search loaded activity' });
  await search.fill('fileCount');
  expect(target.querySelector('mark')?.textContent).toBe('fileCount');
  expect(target.textContent).not.toContain('Final check');
  await page.getByRole('button', { name: 'Copy payload' }).click();
  expect(JSON.parse(write.mock.calls[0]![0])).toEqual({ fileCount: 2 });
  await page.getByRole('button', { name: 'Export 1 matching event' }).click();
  const blob = makeBlob.mock.calls[0]![0];
  expect(blob instanceof Blob && JSON.parse(await blob.text())).toMatchObject({ seq: 1 });
  await search.fill('Final');
  expect(target.querySelector('mark')?.textContent).toBe('Final');
  expect(FakeEventSource.instances).toHaveLength(1);
});

it('renders 5-tier Log Level selector with levelCounts badges, 13 category chips, session/piece selects, and re-queries on filter changes', async () => {
  const requestedUrls: string[] = [];
  const selectedSessions: (string | null)[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    requestedUrls.push(url);
    return Response.json(makeActivityResponse({
      events: [
        makeEvent({ seq: 1, eventId: 'sdk:1', sdkType: 'session.start', category: 'lifecycle', status: 'info', title: 'Session started' }),
      ],
    }));
  }));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'working',
      workMode: 'factory_managed',
      mirrored: false,
      pieces,
      sessions,
      onSelectSession: (id) => selectedSessions.push(id),
    },
  });

  await expect.element(page.getByText('Session started')).toBeVisible();

  // Default initial query uses minLevel=info and tail=1
  expect(requestedUrls[0]).toContain('minLevel=info');
  expect(requestedUrls[0]).toContain('tail=1');
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  expect(FakeEventSource.instances[0]!.url).toContain('minLevel=info');

  // 5-tier level buttons with levelCounts badges; Info is active by default
  const levelGroup = page.getByRole('group', { name: 'Log level' });
  await expect.element(levelGroup.getByRole('button', { name: /Error\s+1/ })).toHaveAttribute('aria-pressed', 'false');
  await expect.element(levelGroup.getByRole('button', { name: /Warn\s+2/ })).toHaveAttribute('aria-pressed', 'false');
  await expect.element(levelGroup.getByRole('button', { name: /Info\s+5/ })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(levelGroup.getByRole('button', { name: /Debug\s+12/ })).toHaveAttribute('aria-pressed', 'false');
  await expect.element(levelGroup.getByRole('button', { name: /Trace\s+4/ })).toHaveAttribute('aria-pressed', 'false');

  // All 13 category chips + All + Clear
  const catGroup = page.getByRole('group', { name: 'Filter by event category' });
  for (const label of [
    'All', 'Tools', 'Sub-agents', 'Skills', 'Messages', 'Reasoning',
    'Permissions', 'Hooks', 'MCP', 'Context', 'Usage', 'Lifecycle', 'Errors', 'Other', 'Clear',
  ]) {
    await expect.element(catGroup.getByRole('button', { name: label, exact: true })).toBeVisible();
  }
  await expect.element(catGroup.getByRole('button', { name: 'All', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // Switching level to Debug re-queries readRunActivity with minLevel=debug and re-opens SSE
  await levelGroup.getByRole('button', { name: /Debug\s+12/ }).click();
  await vi.waitFor(() => expect(requestedUrls.some((u) => u.includes('minLevel=debug') && u.includes('tail=1'))).toBe(true));
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
  expect(FakeEventSource.instances[0]!.closed).toBe(true);
  expect(FakeEventSource.instances[1]!.url).toContain('minLevel=debug');

  // Clicking Trace re-queries with minLevel=trace
  await levelGroup.getByRole('button', { name: /Trace\s+4/ }).click();
  await vi.waitFor(() => expect(requestedUrls.some((u) => u.includes('minLevel=trace'))).toBe(true));

  // Multi-select categories: Tools + Sub-agents -> toggle Tools off -> Clear
  await catGroup.getByRole('button', { name: 'Tools', exact: true }).click();
  await vi.waitFor(() => expect(requestedUrls.some((u) => u.includes('categories=tool'))).toBe(true));
  await catGroup.getByRole('button', { name: 'Sub-agents', exact: true }).click();
  await vi.waitFor(() => expect(requestedUrls.some((u) => u.includes('categories=tool%2Csubagent'))).toBe(true));
  await catGroup.getByRole('button', { name: 'Tools', exact: true }).click();
  await vi.waitFor(() => expect(requestedUrls.at(-1)).toContain('categories=subagent'));
  await catGroup.getByRole('button', { name: 'Clear', exact: true }).click();
  await vi.waitFor(() => expect(requestedUrls.at(-1)).not.toContain('categories='));

  // Select Tools then click All to reset
  await catGroup.getByRole('button', { name: 'Tools', exact: true }).click();
  await vi.waitFor(() => expect(requestedUrls.at(-1)).toContain('categories=tool'));
  await catGroup.getByRole('button', { name: 'All', exact: true }).click();
  await vi.waitFor(() => expect(requestedUrls.at(-1)).not.toContain('categories='));

  // Session and Piece dropdowns re-query with sessionId and pieceId
  await page.getByLabelText('Filter activity by session').selectOptions('sess-2');
  expect(selectedSessions).toEqual(['sess-2']);
  await vi.waitFor(() => expect(requestedUrls.at(-1)).toContain('sessionId=sess-2'));

  await page.getByLabelText('Filter activity by piece').selectOptions('p1');
  await vi.waitFor(() => expect(requestedUrls.at(-1)).toContain('pieceId=p1'));

  await page.getByLabelText('Filter activity by session').selectOptions('');
  expect(selectedSessions).toEqual(['sess-2', null]);
  await page.getByLabelText('Filter activity by piece').selectOptions('');

  // Accessibility: non-flooding log region and polite status badge
  const logEl = target.querySelector('[role="log"]');
  expect(logEl?.getAttribute('tabindex')).toBe('0');
  expect(logEl?.getAttribute('aria-live')).toBe('off');
  const statusEl = target.querySelector('[role="status"]');
  expect(statusEl?.getAttribute('aria-live')).toBe('polite');
});

it('keeps activity scope when collapsed, and resets the entire intersection without another live subscription', async () => {
  const reads: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    reads.push(url);
    return Response.json(makeActivityResponse({ events: [] }));
  });
  instance = mount(RunActivityTab, { target, props: { runId: 'run-137', runState: 'working', workMode: 'factory_managed', pieces, sessions } });
  await page.getByRole('button', { name: /Debug/ }).click();
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByLabelText('Filter activity by session').selectOptions('sess-2');
  await page.getByLabelText('Filter activity by piece').selectOptions('p1');
  await vi.waitFor(() => expect(reads.at(-1)).toContain('pieceId=p1'));
  const count = reads.length;
  const toggle = page.getByRole('button', { name: 'Filters', exact: true });
  await toggle.click();
  await expect.element(page.getByRole('group', { name: 'Log level' })).not.toBeInTheDocument();
  await toggle.click();
  expect(reads.length).toBe(count);
  for (const term of ['categories=tool', 'minLevel=debug', 'sessionId=sess-2', 'pieceId=p1']) expect(reads.at(-1)).toContain(term);
  await page.getByRole('button', { name: 'Reset filters' }).click();
  await vi.waitFor(() => expect(reads.at(-1)).toContain('minLevel=info'));
  expect(reads.at(-1)).not.toMatch(/categories=|sessionId=|pieceId=/);
  await vi.waitFor(() => expect(FakeEventSource.instances.filter((source) => !source.closed)).toHaveLength(1));
});

it('does not count replayed events or admit history after a freeze at the loaded sequence boundary', () => {
  const window = createActivityWindow(2);
  const row = (seq: number) => makeEvent({ seq, eventId: `test:${seq}`, title: `Event ${seq}` });
  window.reset([row(7), row(10)]);
  window.freeze();
  window.append(row(10), true, true);
  window.append(row(15), true, true);
  window.append(row(12), true, true);
  expect(window.prepend([row(1)])).toBe(false);
  expect(window.events.map((event) => event.seq)).toEqual([7, 10]);
  expect(window.unread).toBe(1);
});

it('freezes a reading position across deferred history and 2001 unique live events then resumes one tail', async () => {
  const earlier = Promise.withResolvers<Response>();
  let reads = 0;
  const event = (seq: number) => makeEvent({ seq, eventId: `row:${seq}`, title: `Record ${seq}` });
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('beforeSeq')) return earlier.promise;
    const events = ++reads === 1 ? [{ ...event(2), payload: { detail: 'line\n'.repeat(20) } }] : [event(2003)];
    return Response.json(makeActivityResponse({ events, hasEarlier: true }));
  });
  instance = mount(RunActivityTab, { target, props: { runId: 'run-137', runState: 'working', workMode: 'factory_managed', pieces, sessions } });
  await page.getByRole('button', { name: 'Show full details' }).click();
  const expanded = page.getByRole('button', { name: 'Collapse details' }).element();
  await page.getByRole('button', { name: 'Load earlier' }).click();
  await page.getByRole('button', { name: 'Freeze view' }).click();
  const stream = FakeEventSource.instances[0]!;
  for (let seq = 3; seq <= 2003; seq++) stream.emit('activity', event(seq));
  stream.emit('activity', event(2003));
  earlier.resolve(Response.json(makeActivityResponse({ events: [event(1)] })));
  await expect.element(page.getByText(/2001 new/)).toBeVisible();
  expect(page.getByRole('button', { name: 'Collapse details' }).element()).toBe(expanded);
  expect(target.textContent).not.toMatch(/Record 1\b|Record 2003/);
  const search = page.getByRole('searchbox', { name: 'Search loaded activity' });
  await search.fill('2003');
  expect(target.textContent).not.toContain('2001 new');
  stream.emit('activity', event(2004));
  stream.emit('activity', { ...event(2005), title: 'Another 2003' });
  await expect.element(page.getByText(/1 new/)).toBeVisible();
  await page.getByRole('button', { name: 'Resume live view' }).click();
  await expect.element(page.getByText('Record 2003')).toBeVisible();
  expect(reads).toBe(2);
  expect(stream.closed).toBe(true);
  expect(FakeEventSource.instances.filter((s) => !s.closed)).toHaveLength(1);
});

it('drops previously loaded activity and retires the subscription when a history read loses access', async () => {
  let reads = 0;
  vi.stubGlobal('fetch', async () => ++reads === 1 ? Response.json(makeActivityResponse({
    events: [makeEvent({ seq: 42, eventId: 'row:42', title: 'Visible before denial' })], hasEarlier: true,
  })) : new Response(null, { status: 403 }));
  instance = mount(RunActivityTab, { target, props: { runId: 'run-137', runState: 'working', workMode: 'factory_managed', pieces, sessions } });
  await page.getByRole('button', { name: 'Load earlier' }).click();
  await expect.element(page.getByText('Could not load run activity.')).toBeVisible();
  expect(target.textContent).not.toContain('Visible before denial');
  expect(FakeEventSource.instances.filter((stream) => !stream.closed)).toHaveLength(0);
});

it('replays earlier events within the filter intersection and ignores history from the previous selection', async () => {
  const pending = Promise.withResolvers<Response>();
  let historyReads = 0;
  const latest = makeEvent({ seq: 8, eventId: 'sdk:8', title: 'Latest check' });
  const earlier = makeEvent({ seq: 5, eventId: 'sdk:5', title: 'Earlier check' });
  const urls: URLSearchParams[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const params = new URL(url, location.origin).searchParams;
    if (params.has('beforeSeq')) {
      urls.push(params);
      historyReads++;
      if (historyReads === 2) return pending.promise;
      return Response.json(makeActivityResponse({ events: [earlier, latest], hasEarlier: true }));
    }
    return Response.json(makeActivityResponse({ events: [latest], hasEarlier: true }));
  });
  instance = mount(RunActivityTab, { target, props: { runId: 'run-137', runState: 'working', workMode: 'factory_managed', pieces, sessions } });
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByLabelText('Filter activity by session').selectOptions('sess-1');
  const more = page.getByRole('button', { name: 'Load earlier' });
  await more.click();
  await expect.element(page.getByText('Earlier check')).toBeVisible();
  expect(page.getByText('Latest check').elements()).toHaveLength(1);
  expect(Object.fromEntries(urls[0]!)).toMatchObject({ categories: 'tool', sessionId: 'sess-1', beforeSeq: '8' });
  await more.click();
  await vi.waitFor(() => expect(urls[1]?.get('beforeSeq')).toBe('5'));
  await page.getByRole('button', { name: 'Reset filters' }).click();
  await expect.element(more).toBeEnabled();
  pending.resolve(Response.json(makeActivityResponse({ events: [earlier] })));
  await page.getByRole('button', { name: 'Raw log', exact: true }).click();
  await expect.element(page.getByText('Earlier check')).not.toBeInTheDocument();
  expect(FakeEventSource.instances.filter((source) => !source.closed)).toHaveLength(1);
});

it('folds paired start/complete events, nests sub-agent trees with collapse toggle, re-parents live orphans, and switches to Raw log mode', async () => {
  const initialEvents: RunActivityEventDto[] = [
    makeEvent({
      seq: 1,
      eventId: 'subagent:sa-1',
      sdkType: 'subagent.started',
      category: 'subagent',
      status: 'running',
      title: 'Explore codebase',
      occurredAt: '2026-12-13T10:00:01.000Z',
      payload: { agentDisplayName: 'Explore codebase' },
    }),
    makeEvent({
      seq: 2,
      eventId: 'tool:tc-1',
      parentEventId: 'subagent:sa-1',
      sdkType: 'tool.execution_start',
      category: 'tool',
      status: 'running',
      title: 'glob src/**/*.ts',
      occurredAt: '2026-12-13T10:00:02.000Z',
      payload: { toolName: 'glob' },
    }),
    makeEvent({
      seq: 3,
      eventId: 'tool:tc-1',
      parentEventId: 'subagent:sa-1',
      sdkType: 'tool.execution_complete',
      category: 'tool',
      status: 'succeeded',
      title: 'glob src/**/*.ts',
      occurredAt: '2026-12-13T10:00:03.000Z',
      payload: { toolName: 'glob', durationMs: 42, resultSummary: 'Matched 14 files' },
    }),
    makeEvent({
      seq: 4,
      eventId: 'subagent:sa-1',
      sdkType: 'subagent.completed',
      category: 'subagent',
      status: 'succeeded',
      title: 'Explore codebase',
      occurredAt: '2026-12-13T10:00:05.000Z',
      payload: { durationMs: 4000, totalToolCalls: 1 },
    }),
    // Orphan child arriving before its parent (Review Focus #1)
    makeEvent({
      seq: 5,
      eventId: 'tool:tc-orphan',
      parentEventId: 'subagent:sa-late',
      sdkType: 'tool.execution_complete',
      category: 'tool',
      status: 'succeeded',
      title: 'view normalize.ts',
      occurredAt: '2026-12-13T10:00:06.000Z',
      payload: { toolName: 'view', durationMs: 9 },
    }),
  ];

  vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeActivityResponse({
    events: initialEvents,
    nextSeq: 5,
  }))));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'working',
      workMode: 'factory_managed',
      pieces,
      sessions,
    },
  });

  await expect.element(page.getByText('Explore codebase')).toBeVisible();
  // Folded paired tool event appears once in Timeline with duration and detail
  expect(page.getByText('glob src/**/*.ts').elements()).toHaveLength(1);
  await expect.element(page.getByText('Matched 14 files')).toBeVisible();
  await expect.element(page.getByText('succeeded · 42ms')).toBeVisible();

  // Collapsing the sub-agent hides its nested child, expanding shows it again
  const toggleBtn = page.getByRole('button', { name: /Collapse children for Explore codebase/ });
  await expect.element(toggleBtn).toHaveAttribute('aria-expanded', 'true');
  await toggleBtn.click();
  await expect.element(page.getByText('glob src/**/*.ts')).not.toBeInTheDocument();
  await page.getByRole('button', { name: /Expand children for Explore codebase/ }).click();
  await expect.element(page.getByText('glob src/**/*.ts')).toBeVisible();

  // Orphan renders safely at root with a parent badge
  await expect.element(page.getByText('view normalize.ts')).toBeVisible();
  await expect.element(page.getByText('Parent: subagent:sa-late')).toBeVisible();
  expect(getComputedStyle(page.getByText('Parent: subagent:sa-late').element()).backgroundColor).toBe('rgb(238, 240, 245)');

  // When late parent arrives over SSE, orphan re-parents automatically and orphan badge disappears
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const es = FakeEventSource.instances[0]!;
  es.onopen?.();
  await expect.element(page.getByText('Live', { exact: true })).toBeVisible();

  es.emit('activity', makeEvent({
    seq: 6,
    eventId: 'subagent:sa-late',
    sdkType: 'subagent.started',
    category: 'subagent',
    status: 'running',
    title: 'Late sub-agent',
    occurredAt: '2026-12-13T10:00:07.000Z',
  }));
  // Duplicate seq is ignored cleanly
  es.emit('activity', makeEvent({
    seq: 6,
    eventId: 'subagent:sa-late',
    sdkType: 'subagent.started',
    category: 'subagent',
    status: 'running',
    title: 'Late sub-agent duplicate',
    occurredAt: '2026-12-13T10:00:07.000Z',
  }));
  await expect.element(page.getByText('Late sub-agent')).toBeVisible();
  await expect.element(page.getByText('Late sub-agent duplicate')).not.toBeInTheDocument();
  await expect.element(page.getByText('Parent: subagent:sa-late')).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: /Collapse children for Late sub-agent/ })).toBeVisible();

  // SSE done event transitions status badge to Complete
  es.emit('done', { runId: 'run-137', state: 'completed', finalized: true });
  await expect.element(page.getByText('Complete', { exact: true })).toBeVisible();

  // Raw log mode shows individual unfolded events with exact sdkType badges
  await page.getByRole('button', { name: 'Raw log', exact: true }).click();
  await expect.element(page.getByText('tool.execution_start')).toBeVisible();
  await expect.element(page.getByText('tool.execution_complete').first()).toBeVisible();
  await expect.element(page.getByText('subagent.started').first()).toBeVisible();
  expect(page.getByText('glob src/**/*.ts').elements()).toHaveLength(2);

  // Switch back to Timeline
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  expect(page.getByText('glob src/**/*.ts').elements()).toHaveLength(1);
});

it('truncates payloads > 800 chars or > 12 lines with accessible aria-expanded button and renders untrusted text strictly as plain text', async () => {
  const longLines = Array.from({ length: 16 }, (_, i) => `output line ${i + 1}`).join('\n');
  const longChars = 'x'.repeat(850);
  const xssPayload = '<img src=x onerror=alert(1)><script>window.__xss=1</script>';

  vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeActivityResponse({
    live: false,
    finalized: true,
    events: [
      makeEvent({
        seq: 1,
        eventId: 'tool:lines',
        title: `Run ${xssPayload}`,
        payload: { detail: longLines },
      }),
      makeEvent({
        seq: 2,
        eventId: 'tool:chars',
        title: 'Long chars event',
        payload: { detail: `${longChars} ${xssPayload}` },
      }),
    ],
  }))));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'completed',
      workMode: 'factory_managed',
      pieces,
      sessions,
    },
  });

  await expect.element(page.getByText('Complete', { exact: true })).toBeVisible();
  // Plain text safety: zero injected <img> or <script> elements inside component
  expect(target.querySelector('img')).toBeNull();
  expect(target.querySelector('script')).toBeNull();
  await expect.element(page.getByText(/<img src=x onerror=alert\(1\)>/)).toBeVisible();

  // Truncated > 12 lines expands and collapses with aria-expanded
  const expandButtons = page.getByRole('button', { name: 'Show full details' });
  expect(expandButtons.elements()).toHaveLength(2);
  await expect.element(expandButtons.first()).toHaveAttribute('aria-expanded', 'false');
  await expect.element(page.getByText('output line 16')).not.toBeInTheDocument();

  await expandButtons.first().click();
  await expect.element(page.getByText(/output line 16/)).toBeVisible();
  const collapseBtn = page.getByRole('button', { name: 'Collapse details' });
  await expect.element(collapseBtn).toHaveAttribute('aria-expanded', 'true');
  await collapseBtn.click();
  await expect.element(page.getByText('output line 16')).not.toBeInTheDocument();

  // Also verify truncation & expansion in Raw log mode
  await page.getByRole('button', { name: 'Raw log', exact: true }).click();
  await page.getByRole('button', { name: 'Show full details' }).first().click();
  await expect.element(page.getByText(/output line 16/)).toBeVisible();
});

it('handles loading, empty-run, empty-filter, error+retry, Load earlier, trimmed overflow, and Jump to latest', async () => {
  // 1. Loading state then error + retry recovery
  let releaseFirst: (res: Response) => void = () => {};
  const firstPending = new Promise<Response>((resolve) => { releaseFirst = resolve; });
  let callCount = 0;

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    callCount += 1;
    if (callCount === 1) return firstPending;
    if (callCount === 2) return new Response(null, { status: 500 });
    if (url.includes('beforeSeq=3')) {
      return Response.json(makeActivityResponse({
        hasEarlier: false,
        events: [
          makeEvent({ seq: 1, eventId: 'sdk:1', title: 'Earlier event 1' }),
          makeEvent({ seq: 2, eventId: 'sdk:2', title: 'Earlier event 2' }),
        ],
      }));
    }
    return Response.json(makeActivityResponse({
      hasEarlier: true,
      events: [
        makeEvent({ seq: 3, eventId: 'sdk:3', title: 'Latest event 3' }),
        makeEvent({ seq: 4, eventId: 'sdk:4', title: 'Latest event 4' }),
      ],
      nextSeq: 4,
    }));
  }));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'working',
      workMode: 'factory_managed',
      pieces,
      sessions,
      maxEvents: 3,
    },
  });

  await expect.element(page.getByText('Loading run activity…')).toBeVisible();
  releaseFirst(new Response(null, { status: 500 }));
  await expect.element(page.getByRole('alert')).toBeVisible();

  // Retry fails once more, then succeeds on next retry
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect.element(page.getByText('Latest event 4')).toBeVisible();

  // Load earlier prepends older events and enters browsingHistory when combined > maxEvents (3)
  await page.getByRole('button', { name: 'Load earlier' }).click();
  await expect.element(page.getByText('Earlier event 1')).toBeVisible();
  await expect.element(page.getByRole('button', { name: /Jump to latest/ })).toBeVisible();

  // Live SSE event while browsingHistory is held until Jump to latest reloads tail
  await vi.waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(1));
  const es = FakeEventSource.instances.at(-1)!;
  es.emit('activity', makeEvent({ seq: 5, eventId: 'sdk:5', title: 'Held live event' }));
  es.emit('activity', makeEvent({ seq: 6, eventId: 'sdk:6', title: 'Another held event' }));
  await expect.element(page.getByRole('button', { name: /2 new events.*Jump to latest/ })).toBeVisible();
  await expect.element(page.getByText('Held live event')).not.toBeInTheDocument();

  await page.getByRole('button', { name: /Jump to latest/ }).click();
  await expect.element(page.getByText('Latest event 4')).toBeVisible();

  // Live overflow beyond maxEvents trims oldest and shows trimmed note
  const latestEs = FakeEventSource.instances.at(-1)!;
  latestEs.emit('activity', makeEvent({ seq: 5, eventId: 'sdk:5', title: 'Live event 5' }));
  latestEs.emit('activity', makeEvent({ seq: 6, eventId: 'sdk:6', title: 'Live event 6' }));
  await expect.element(page.getByText('Live event 6')).toBeVisible();
  await expect.element(page.getByText(/Earlier events trimmed/)).toBeVisible();

  await unmount(instance);
  instance = undefined;

  // 2. Empty-run vs empty-filter distinction
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('categories=skill')) {
      return Response.json(makeActivityResponse({
        live: false,
        finalized: true,
        levelCounts: { error: 0, warn: 0, info: 3, debug: 0, trace: 0 },
        events: [],
      }));
    }
    return Response.json(makeActivityResponse({
      live: false,
      finalized: true,
      levelCounts: { error: 0, warn: 0, info: 0, debug: 0, trace: 0 },
      events: [],
    }));
  }));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'completed',
      workMode: 'github_managed',
      pieces: [],
      sessions: [],
    },
  });

  await expect.element(page.getByText('No activity has been recorded for this run yet.')).toBeVisible();
  await page.getByRole('button', { name: 'Skills', exact: true }).click();
  await expect.element(page.getByText('No activity events match the active filters.')).toBeVisible();
});

it('displays Mirrored, Polling fallback, Reconnecting, Finalizing, and Complete connection states', async () => {
  // 1. Mirrored non-terminal run
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeActivityResponse({
    live: false,
    finalized: false,
    mirrored: true,
    events: [makeEvent({ seq: 1, eventId: 'mirror:1', runtimeSource: 'engine', category: 'lifecycle', status: 'info', title: 'Synced state' })],
  }))));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'working',
      workMode: 'github_managed',
      mirrored: true,
      pieces: [],
      sessions: [],
    },
  });

  await expect.element(page.getByText('Mirrored · synced snapshot')).toBeVisible();
  await expect.element(page.getByText('Synced state')).toBeVisible();
  await unmount(instance);
  instance = undefined;

  // 2. Terminal run still finalizing -> SSE error (Reconnecting) -> 3 errors (Polling fallback) -> poll returns finalized: true -> Complete
  FakeEventSource.instances = [];
  let fetchCalls = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return Response.json(makeActivityResponse({
        live: false,
        finalized: false,
        events: [makeEvent({ seq: 1, eventId: 'gh:1', runtimeSource: 'github_managed', category: 'lifecycle', status: 'info', title: 'Task completed' })],
        nextSeq: 1,
      }));
    }
    return Response.json(makeActivityResponse({
      live: false,
      finalized: true,
      events: [makeEvent({ seq: 2, eventId: 'gh:2', runtimeSource: 'github_managed', category: 'usage', level: 'debug', status: 'info', title: 'Usage recorded' })],
      nextSeq: 2,
    }));
  }));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'completed',
      workMode: 'github_managed',
      pieces: [],
      sessions: [],
    },
  });

  await expect.element(page.getByText('Finalizing…')).toBeVisible();
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const es = FakeEventSource.instances[0]!;
  es.onerror?.();
  es.onerror?.();
  es.onerror?.();
  // Third SSE error transitions to Polling fallback, which polls and finalizes to Complete
  await expect.element(page.getByText('Complete', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Usage recorded')).toBeVisible();

  await unmount(instance);
  instance = undefined;

  // 3. Reconnecting & Polling fallback visible while active (poll stays unfinalized)
  FakeEventSource.instances = [];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeActivityResponse({
    live: true,
    finalized: false,
    levelCounts: { error: 0, warn: 0, info: 0, debug: 0, trace: 0 },
    events: [],
  }))));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'working',
      workMode: 'factory_managed',
      pieces: [],
      sessions: [],
    },
  });

  await expect.element(page.getByText('Waiting for run activity…')).toBeVisible();
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const activeEs = FakeEventSource.instances[0]!;
  activeEs.onerror?.();
  await expect.element(page.getByText('Reconnecting…')).toBeVisible();
  expect(getComputedStyle(page.getByText('Reconnecting…').element()).backgroundColor).not.toBe('rgb(255, 240, 215)');
  activeEs.onerror?.();
  activeEs.onerror?.();
  await expect.element(page.getByText('Polling fallback')).toBeVisible();
});

it('handles scroll-up Jump to latest, non-overflowing/empty/failing Load earlier, initial overflow, and session labels', async () => {
  let earlierCall = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('beforeSeq=')) {
      earlierCall += 1;
      if (earlierCall === 1) {
        return Response.json(makeActivityResponse({
          hasEarlier: true,
          events: [makeEvent({ seq: 2, eventId: 'sdk:2', sessionRowId: 'sess-unknown-9999', title: 'Earlier fits in window' })],
        }));
      }
      if (earlierCall === 2) {
        return Response.json(makeActivityResponse({ hasEarlier: false, events: [] }));
      }
      return new Response(null, { status: 500 });
    }
    // Initial snapshot has 4 events while maxEvents=3 to cover initial trimming
    return Response.json(makeActivityResponse({
      hasEarlier: true,
      live: true,
      finalized: false,
      events: [
        makeEvent({ seq: 1, eventId: 'sdk:1', title: 'Omitted event 1' }),
        makeEvent({ seq: 3, eventId: 'sdk:3', sessionRowId: 'sess-2', title: 'Visible event 3', payload: { detail: 'Short detail' } }),
        makeEvent({ seq: 4, eventId: 'sdk:4', sessionRowId: 'sess-1', title: 'Visible event 4' }),
        makeEvent({ seq: 5, eventId: 'sdk:5', sessionRowId: 'sess-1', title: 'Visible event 5' }),
      ],
      nextSeq: 5,
    }));
  }));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'working',
      workMode: 'factory_managed',
      pieces,
      sessions,
      maxEvents: 4,
    },
  });

  await expect.element(page.getByText('Visible event 5')).toBeVisible();
  await expect.element(page.getByText('implementer · p1')).toBeVisible();

  // Scroll upward pauses autoScroll and shows Jump to latest (non-browsingHistory path)
  const logEl = target.querySelector<HTMLDivElement>('[role="log"]')!;
  Object.defineProperty(logEl, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(logEl, 'clientHeight', { value: 200, configurable: true });
  logEl.scrollTop = 100;
  logEl.dispatchEvent(new Event('scroll'));
  await expect.element(page.getByRole('button', { name: /Jump to latest/ })).toBeVisible();
  await page.getByRole('button', { name: /Jump to latest/ }).click();
  await expect.element(page.getByRole('button', { name: /Jump to latest/ })).not.toBeInTheDocument();

  // Load earlier fits in window (combined <= maxEvents) with unknown sessionRowId fallback
  await page.getByRole('button', { name: 'Load earlier' }).click();
  await expect.element(page.getByText('Earlier fits in window')).toBeVisible();
  await expect.element(page.getByText('sess-unk')).toBeVisible();

  // Next Load earlier returns empty page and hides button
  await page.getByRole('button', { name: 'Load earlier' }).click();
  await expect.element(page.getByRole('button', { name: 'Load earlier' })).not.toBeInTheDocument();

  await unmount(instance);
  instance = undefined;

  // Test initial overflow (5 events with maxEvents=3) and failing Load earlier preserves loaded events + inline Retry
  let earlierFailAttempts = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('beforeSeq=')) {
      earlierFailAttempts += 1;
      if (earlierFailAttempts === 1) return new Response(null, { status: 500 });
      return Response.json(makeActivityResponse({
        hasEarlier: false,
        live: false,
        finalized: true,
        events: [makeEvent({ seq: 2, eventId: 'o:2', title: 'Recovered earlier 2' })],
      }));
    }
    return Response.json(makeActivityResponse({
      hasEarlier: true,
      live: false,
      finalized: true,
      events: [
        makeEvent({ seq: 1, eventId: 'o:1', title: 'Trimmed 1' }),
        makeEvent({ seq: 2, eventId: 'o:2', title: 'Trimmed 2' }),
        makeEvent({ seq: 3, eventId: 'o:3', title: 'Kept 3' }),
        makeEvent({ seq: 4, eventId: 'o:4', title: 'Kept 4' }),
        makeEvent({ seq: 5, eventId: 'o:5', title: 'Kept 5' }),
      ],
      nextSeq: 5,
    }));
  }));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'completed',
      workMode: 'factory_managed',
      pieces,
      sessions,
      maxEvents: 3,
    },
  });

  await expect.element(page.getByText(/Earlier events trimmed \(2 omitted/)).toBeVisible();
  await page.getByRole('button', { name: 'Load earlier' }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  await expect.element(page.getByText('Could not load earlier activity.')).toBeVisible();
  // Loaded activity events MUST stay mounted and visible alongside the inline alert
  await expect.element(page.getByText('Kept 3')).toBeVisible();
  await expect.element(page.getByText('Kept 5')).toBeVisible();

  // Inline Retry recovers and clears the alert without unmounting the log
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect.element(page.getByText('Recovered earlier 2')).toBeVisible();
  await expect.element(page.getByText('Could not load earlier activity.')).not.toBeInTheDocument();
});

it('renders object-shaped payload.error, string error, and inputSummary/reason fallbacks in Timeline and Raw log modes', async () => {
  const detailEvents: RunActivityEventDto[] = [
    makeEvent({
      seq: 1,
      eventId: 'tool:tc-fail',
      sdkType: 'tool.execution_start',
      category: 'tool',
      level: 'info',
      status: 'running',
      title: 'view started',
      payload: { toolName: 'view', argumentsSummary: 'path=missing.ts' },
    }),
    makeEvent({
      seq: 2,
      eventId: 'tool:tc-fail',
      sdkType: 'tool.execution_complete',
      category: 'tool',
      level: 'error',
      status: 'failed',
      title: 'view failed',
      payload: {
        toolName: 'view',
        success: false,
        error: { code: 'ENOENT', message: 'File not found' },
      },
    }),
    makeEvent({
      seq: 3,
      eventId: 'tool:tc-msg-only',
      sdkType: 'tool.execution_complete',
      category: 'tool',
      level: 'error',
      status: 'failed',
      title: 'edit failed',
      payload: {
        toolName: 'edit',
        success: false,
        error: { message: 'Patch did not match' },
      },
    }),
    makeEvent({
      seq: 4,
      eventId: 'tool:tc-code-only',
      sdkType: 'tool.execution_complete',
      category: 'tool',
      level: 'error',
      status: 'failed',
      title: 'shell failed',
      payload: {
        toolName: 'shell',
        success: false,
        error: { code: 127 },
      },
    }),
    makeEvent({
      seq: 5,
      eventId: 'hook:h-1',
      sdkType: 'hook.start',
      category: 'hook',
      level: 'info',
      status: 'running',
      title: 'Hook started: pre-tool',
      payload: { inputSummary: 'tool=shell cmd=npm test' },
    }),
    makeEvent({
      seq: 6,
      eventId: 'perm:p-1',
      sdkType: 'permission.completed',
      category: 'permission',
      level: 'warn',
      status: 'denied',
      title: 'Permission denied',
      payload: { error: {}, reason: 'Blocked by workspace policy' },
    }),
    makeEvent({
      seq: 7,
      eventId: 'err:e-1',
      sdkType: 'session.error',
      category: 'error',
      level: 'error',
      status: 'failed',
      title: 'Session error',
      payload: { error: 'Upstream connection reset' },
    }),
  ];

  vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeActivityResponse({
    live: false,
    finalized: true,
    events: detailEvents,
    nextSeq: 7,
  }))));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'failed',
      workMode: 'factory_managed',
      pieces,
      sessions,
    },
  });

  // Timeline mode: folded failed tool surfaces formatted code + message over argumentsSummary
  await expect.element(page.getByText('ENOENT: File not found')).toBeVisible();
  await expect.element(page.getByText('Patch did not match')).toBeVisible();
  await expect.element(page.getByText('127', { exact: true })).toBeVisible();
  await expect.element(page.getByText('tool=shell cmd=npm test')).toBeVisible();
  await expect.element(page.getByText('Blocked by workspace policy')).toBeVisible();
  await expect.element(page.getByText('Upstream connection reset')).toBeVisible();
  const warning = target.querySelector('.activity-row[data-level="warn"]')!;
  expect(getComputedStyle(warning).backgroundColor).not.toBe('rgb(255, 240, 215)');
  expect(getComputedStyle(warning.querySelector('.level-tag')!).color).toBe('rgb(75, 83, 112)');

  // Raw log mode: unfolded tool.execution_complete also renders formatted object error + fallbacks
  await page.getByRole('button', { name: 'Raw log', exact: true }).click();
  await expect.element(page.getByText('ENOENT: File not found')).toBeVisible();
  await expect.element(page.getByText('path=missing.ts')).toBeVisible();
  expect(getComputedStyle(target.querySelector('.raw-row[data-level="warn"]')!).borderInlineStartColor).toBe('rgb(183, 195, 213)');
  await expect.element(page.getByText('Patch did not match')).toBeVisible();
  await expect.element(page.getByText('tool=shell cmd=npm test')).toBeVisible();
  await expect.element(page.getByText('Blocked by workspace policy')).toBeVisible();
  await expect.element(page.getByText('Upstream connection reset')).toBeVisible();
});

it('hides trivial lifecycle label-only payloads, deduplicates live SSE events, surfaces stream 401 errors, and renders session piece labels', async () => {
  FakeEventSource.instances = [];
  let pollCalls = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    pollCalls += 1;
    if (pollCalls === 1) {
      return Response.json(makeActivityResponse({
        live: true,
        finalized: false,
        events: [
          makeEvent({
            seq: 1,
            eventId: 'life:1',
            sdkType: 'session.info',
            category: 'lifecycle',
            title: 'Session started',
            payload: { kind: 'lifecycle', label: 'Session started', pieceId: 'p1', mirrored: false },
          }),
        ],
        nextSeq: 1,
      }));
    }
    return new Response(null, { status: 401 });
  }));

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'working',
      workMode: 'factory_managed',
      pieces,
      sessions: [
        { ...sessions[0]!, pieceId: 'p1', agentName: 'security-auditor' },
      ],
    },
  });

  await expect.element(page.getByText('Session started')).toBeVisible();
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const es = FakeEventSource.instances[0]!;
  // Duplicate seq 1 ignored cleanly
  es.emit('activity', makeEvent({ seq: 1, eventId: 'life:1', title: 'Duplicate ignored' }));
  await expect.element(page.getByText('Duplicate ignored')).not.toBeInTheDocument();

  // Trigger 3 SSE errors -> fallback poll hits 401 -> onError sets streamError notice
  await page.getByRole('button', { name: 'Freeze view' }).click();
  es.onerror?.();
  es.onerror?.();
  es.onerror?.();
  await expect.element(page.getByText(/Live activity updates stopped/)).toBeVisible();
  await expect.element(page.getByText('Session started')).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Raw log', exact: true }).click();
  expect(getComputedStyle(page.getByText(/Live activity updates stopped/).element()).color).toBe(themeColor('--log-muted'));
  const retry = getComputedStyle(page.getByRole('button', { name: 'Retry' }).element());
  expect([retry.color, retry.backgroundColor]).toEqual([themeColor('--ink'), themeColor('--surface')]);
});

it('updates live scoped levelCounts via SSE count events and renders structured-only payload JSON details', async () => {
  const skillsEvent = makeEvent({
    seq: 1,
    eventId: 'sdk:skills-1',
    sdkType: 'session.skills_loaded',
    category: 'skill',
    level: 'info',
    status: 'info',
    title: 'Skills loaded (2)',
    payload: { skills: [{ name: 'tdd', source: 'repo' }, { name: 'review', source: 'plugin' }] },
  });
  const usageEvent = makeEvent({
    seq: 2,
    eventId: 'sdk:usage-1',
    sdkType: 'assistant.usage',
    category: 'usage',
    level: 'info',
    status: 'info',
    title: 'Usage metrics',
    payload: { inputTokens: 4200, outputTokens: 850, aiCredits: 0.75 },
  });

  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        makeActivityResponse({
          events: [skillsEvent, usageEvent],
          live: true,
          finalized: false,
          levelCounts: { error: 0, warn: 0, info: 2, debug: 0, trace: 0 },
          nextSeq: 2,
        }),
      ),
    ),
  );

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-137',
      runState: 'working',
      workMode: 'factory_managed',
      pieces,
      sessions,
    },
  });

  // Structured-only payloads render serialized JSON details in Timeline mode
  await expect.element(page.getByText(/"name": "tdd"/)).toBeVisible();
  await expect.element(page.getByText(/"inputTokens": 4200/)).toBeVisible();

  // Filtered-out debug/trace events arrive as SSE `count` events and increment badges live
  const es = FakeEventSource.instances.at(-1)!;
  es.onopen?.();
  // Replay-boundary `counts` event reconciles missed events committed during disconnect (covering up to seq 5)
  es.emit('counts', { seq: 5, levelCounts: { error: 0, warn: 0, info: 3, debug: 3, trace: 1 } });
  await expect.element(page.getByRole('button', { name: /Info\s+3/ })).toBeVisible();
  await expect.element(page.getByRole('button', { name: /Debug\s+3/ })).toBeVisible();
  await expect.element(page.getByRole('button', { name: /Trace\s+1/ })).toBeVisible();
  // Buffered live event already covered by the watermark (seq 5 <= 5) still renders without double-incrementing Info
  es.emit(
    'activity',
    makeEvent({
      seq: 5,
      eventId: 'sdk:overlap-5',
      sdkType: 'assistant.message',
      category: 'message',
      level: 'info',
      status: 'info',
      title: 'Overlap buffered event',
    }),
  );
  await expect.element(page.getByText('Overlap buffered event')).toBeVisible();
  await expect.element(page.getByRole('button', { name: /Info\s+3/ })).toBeVisible();
  // Duplicate seq <= 5 count frame is ignored; seq 6 increments cleanly
  es.emit('count', { seq: 5, level: 'debug' });
  es.emit('count', { seq: 6, level: 'trace' });
  es.emit('counts', { seq: 4, levelCounts: { error: 0, warn: 0, info: 0, debug: 0, trace: 0 } });
  await expect.element(page.getByRole('button', { name: /Debug\s+3/ })).toBeVisible();
  await expect.element(page.getByRole('button', { name: /Trace\s+2/ })).toBeVisible();

  // Raw log mode also renders structured JSON details
  await page.getByRole('button', { name: 'Raw log', exact: true }).click();
  await expect.element(page.getByText(/"aiCredits": 0.75/)).toBeVisible();
});

it('displays loaded agentName in the session filter options and omits separator for legacy sessions', async () => {
  const attributedSessions: RunDetail['sessions'] = [
    {
      ...sessions[0]!,
      id: 'sess-attributed',
      model: 'gpt-5',
      local: {
        ...sessions[0]!.local!,
        agentPackage: 'factory-planner',
        agentName: 'planner',
        agentSkills: ['factory-planner'],
        agentScripts: ['validate-plan.mjs'],
      },
    },
    {
      ...sessions[0]!,
      id: 'sess-legacy',
      model: 'gpt-5-mini',
      local: {
        ...sessions[0]!.local!,
        passKind: 'implement_piece',
        agentPackage: null,
        agentName: null,
        agentSkills: [],
        agentScripts: [],
      },
    },
  ];

  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        makeActivityResponse({
          events: [],
          live: false,
          finalized: true,
        }),
      ),
    ),
  );

  instance = mount(RunActivityTab, {
    target,
    props: {
      runId: 'run-agent-labels',
      runState: 'completed',
      workMode: 'factory_managed',
      pieces,
      sessions: attributedSessions,
    },
  });

  await vi.waitFor(() => {
    const select = target.querySelector('select[aria-label="Filter activity by session"]') as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    const labels = [...select!.options].map((o) => o.textContent?.trim());
    expect(labels).toContain('Initial plan · planner (gpt-5)');
    expect(labels).toContain('Implement piece (gpt-5-mini)');
    expect(labels.join(' ')).not.toContain('null');
  });
});
