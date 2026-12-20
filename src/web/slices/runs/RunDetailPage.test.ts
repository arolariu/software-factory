import { pulseFixture } from '../../shell/shell-pulse.test-helper.js';
import { readDetailPage } from './page-reads.js';
import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { RunDetailDto } from '../../../shared/slices/runs/schemas.js';
import type { BrowserIngestRecord, TelemetryConfigResponse } from '../../../shared/core/telemetry-schemas.js';
import { shellContext } from '../../shell/context.js';
import { createShellPulse } from '../../shell/shell-pulse.svelte.js';
import { getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import { openRunActivityStream } from './activity-client.js';
import RunView from './components/RunView.svelte';
import type { RunDetail } from './control-room-client.js';
import RunDetailPage from './RunDetailPage.svelte';
import '../../portal.css';

import { ok, off, makeRunDetail, resetRunDetail } from './run-detail.test-helper.js';

let target: HTMLDivElement;

let instance: ReturnType<typeof mount> | undefined;

const originalUrl = location.href;
let sampleDetail: RunDetail;

beforeEach(() => {
  sampleDetail = makeRunDetail();
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  await resetRunDetail(target, originalUrl);
});

it('steps through active runs separately from decisions and wraps to the oldest decision', async () => {
  const pulse = createShellPulse();
  const item = (id: string, kind: 'decision' | 'action' | '') => ({
    runId: `run-${id}`, repoId: 'r1', repoName: 'catalog', workItemKey: id, title: `Ticket ${id}`, state: 'working' as const,
    connectionId: 'c1', stage: 'build' as const,
    pendingItems: kind ? [{ kind, id: 'plan', label: 'Review', since: `2026-12-${id === '41' ? '01' : '02'}` }] : [],
  });
  const first = item('41', 'decision');
  first.pendingItems.push({ ...first.pendingItems[0]!, id: 'question' });
  pulse.recordPulse(pulseFixture({ runs: [first, item('42', 'action'), item('43', 'decision'), item('44', '')] }));
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/pull') ? {} : sampleDetail));
  try {
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({ pulse }) });
    await expect.element(page.getByText('Run 2 of 2 with decisions')).toBeVisible();
    expect(target.textContent).toContain('3 decisions');
    await expect.element(page.getByRole('link', { name: 'Next decision: catalog #41' })).toHaveAttribute('href', '/runs/run-41#pending-plan');
    await expect.element(page.getByRole('link', { name: 'Previous run' })).toHaveAttribute('href', '/runs/run-42#pending-plan');
    await expect.element(page.getByRole('link', { name: 'Next run' })).toHaveAttribute('href', '/runs/run-44');
    pulse.recordPulse(pulseFixture({ runs: [item('43', 'decision')] }));
    await expect.element(page.getByRole('link', { name: /^Next decision/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole('link', { name: 'Previous run' })).not.toBeInTheDocument();
    pulse.recordPulse(pulseFixture({ runs: [item('43', 'action'), item('41', 'decision')] }));
    await expect.element(page.getByRole('link', { name: 'Next decision: catalog #41' })).toBeVisible();
    expect(target.textContent).not.toContain('Run 1 of 1 with decisions');
    pulse.recordPulse(pulseFixture({ runs: [{ ...first, runId: 'run-43' }] }));
    await expect.element(page.getByText('Run 1 of 1 with decisions')).toBeVisible();
    await expect.element(page.getByRole('link', { name: /^Next decision/ })).not.toBeInTheDocument();
  } finally { pulse.dispose(); }
});

it('links the current pull request beside the unchanged issue action only when a PR exists', async () => {
  let detail = sampleDetail;
  const replacementUrl = 'https://github.com/contoso/catalog-api/pull/85';
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json({});
    if (init?.method === 'POST' && url === '/api/runs/run-43/refresh') {
      detail = detail.pull === null
        ? detail
        : { ...detail, pull: { ...detail.pull, number: 85, url: replacementUrl } };
      return Response.json(detail);
    }
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });

  const issue = page.getByRole('link', { name: 'Open issue' });
  await expect.element(issue).toHaveAttribute('href', sampleDetail.run.issueUrl);
  await expect.element(issue).toHaveAttribute('target', '_blank');
  await expect.element(issue).toHaveAttribute('rel', 'noreferrer');
  await expect.element(issue).toHaveClass('control-link');

  const pull = page.getByRole('link', { name: 'Open PR' });
  await expect.element(pull).toHaveAttribute('href', sampleDetail.pull!.url);
  await expect.element(pull).toHaveAttribute('target', '_blank');
  await expect.element(pull).toHaveAttribute('rel', 'noopener noreferrer');
  await expect.element(pull).toHaveClass('control-link');

  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByRole('link', { name: 'Open PR' })).toHaveAttribute('href', replacementUrl);

  detail = { ...detail, pull: null };
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByText("Waiting for Copilot's pull request")).toBeVisible();
  expect(page.getByRole('link', { name: 'Open PR' }).query()).toBeNull();
  await expect.element(page.getByRole('link', { name: 'Open issue' })).toHaveAttribute('href', sampleDetail.run.issueUrl);
});

it('displays the durable premium total without attributing unknown stage costs', async () => {
  const detail: RunDetail = {
    ...sampleDetail,
    costs: [
      { sessionId: 's1', role: 'planner', pieceId: null, aiCredits: 1.2, premiumRequests: 1, source: 'tasks_api' },
      { sessionId: 's2', role: 'implementer', pieceId: 'p1', aiCredits: null, premiumRequests: null, source: 'tasks_api' },
    ],
    costTotals: { aiCredits: 4, premiumRequests: 3, unmeasuredSessions: 1 },
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(detail)));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({ refreshSummary: vi.fn() }) });
  await expect.element(page.getByText('Premium requests', { exact: true })).toBeVisible();
  expect(page.getByText('Premium requests', { exact: true }).element().parentElement?.textContent).toContain('3');
});

it('counts a session with a measured checkpoint and a missing checkpoint only once', async () => {
  const detail: RunDetail = {
    ...sampleDetail,
    costs: [
      { sessionId: 's1', role: 'planner', pieceId: null, aiCredits: 1.2, premiumRequests: 1, source: 'tasks_api' },
      { sessionId: 's1', role: 'planner', pieceId: null, aiCredits: null, premiumRequests: null, source: null },
      { sessionId: 's2', role: 'implementer', pieceId: 'p1', aiCredits: 0, premiumRequests: 0, source: 'sdk' },
    ],
  };
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/pull') ? {} : detail));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Cost', exact: true }).click();
  await expect.element(page.getByText('1 measured · 1 partly measured · 0 unmeasured sessions')).toBeVisible();
});

it('opens the exact ordinal in a piece deep link, not the first piece or the overview', async () => {
  const url = location.href;
  history.replaceState(null, '', '/runs/run-43#piece-2');
  try {
    vi.stubGlobal('fetch', async () => Response.json(sampleDetail));
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
    await expect.element(page.getByRole('tab', { name: /Pieces/, selected: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Timeout telemetry' })).toHaveAttribute('aria-expanded', 'true');
    await expect.element(page.getByRole('button', { name: 'Stable retry scheduling' })).toHaveAttribute('aria-expanded', 'false');
  } finally {
    history.replaceState(null, '', url);
  }
});

it('honors an explicit session destination without overwriting the selected tab on refresh', async () => {
  const url = location.href;
  history.replaceState(null, '', '/runs/run-43#session-s2');
  try {
    vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/csrf') ? { csrfToken: 'ok' } : sampleDetail));
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
    await expect.element(page.getByRole('tab', { name: /Sessions/, selected: true })).toBeVisible();
    await page.getByRole('tab', { name: /Plan/ }).click();
    const refresh = page.getByRole('button', { name: 'Check GitHub status' });
    await refresh.click();
    await expect.element(refresh).toBeEnabled();
    await expect.element(page.getByRole('tab', { name: /Plan/, selected: true })).toBeVisible();
  } finally {
    history.replaceState(null, '', url);
  }
});

it('keeps sub-cent credit measurements distinct from zero in Sessions and Cost', async () => {
  const data = structuredClone(sampleDetail);
  data.sessions[0]!.usage!.aiCredits = 0.004;
  data.run.usage = { measured: 0.004, unmeasuredSessions: 1 };
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/pull') ? {} : data));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Sessions' }).click();
  await expect.element(page.getByRole('region', { name: 'Sessions table' })).toMatchTextContent('< 0.01');
  await page.getByRole('tab', { name: 'Cost' }).click();
  await expect.element(page.getByRole('region', { name: 'Cost breakdown table' })).toMatchTextContent('< 0.01');
  await expect.element(page.getByText('Total: > 0 credits')).toBeVisible();
});

it('ignores unrelated fragments but follows run tabs and anchors after a legacy startup link', async () => {
  history.replaceState(null, '', '/runs/run-43?tab=plan');
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/pull') ? {} : sampleDetail));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByRole('tab', { name: 'Plan', selected: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Files' }).click();
  const follow = async (hash: string, tab: string) => {
    history.replaceState(history.state, '', hash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await tick();
    expect(page.getByRole('tab', { name: tab }).element()).toHaveAttribute('aria-selected', 'true');
  };
  await follow('#workspace', 'Files');
  await follow('#other-heading', 'Files');
  await follow('#cost', 'Cost');
  await follow('#piece-2', 'Pieces');
  await expect.element(page.getByRole('button', { name: 'Timeout telemetry' })).toHaveAttribute('aria-expanded', 'true');
  await follow('#session-s2', 'Sessions');
  await follow('#pending-plan', 'Plan');
  await follow('#overview', 'Overview');
});

it('restores Overview when Back returns from Files to the run URL without a fragment', async () => {
  history.replaceState(null, '', '/runs/run-43');
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/pull') ? {} : sampleDetail));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  const overview = page.getByRole('tab', { name: 'Overview' });
  await expect.element(overview).toHaveAttribute('aria-selected', 'true');
  history.pushState(history.state, '', '#workspace');
  await page.getByRole('tab', { name: 'Files' }).click();
  expect(location.hash).toBe('#files');
  const changed = new Promise<void>((resolve) => window.addEventListener('hashchange', () => resolve(), { once: true }));
  history.back();
  await changed;
  await tick();
  expect(location.hash).toBe('');
  expect(overview.element()).toHaveAttribute('aria-selected', 'true');
});

it('opens on Overview without overwriting a deliberate tab and preserves review and piece actions', async () => {
  class StubEventSource {
    addEventListener() {}
    close() {}
  }
  vi.stubGlobal('EventSource', StubEventSource);
  const posts: { url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.startsWith('/api/runs/run-43/activity')) {
      const pieceFiltered = url.includes('pieceId=p1');
      const categoryFiltered = url.includes('categories=error');
      return Response.json({
        runId: 'run-43',
        workMode: 'github_managed',
        live: true,
        finalized: false,
        mirrored: false,
        sessions: [],
        levelCounts: { error: 0, warn: 0, info: 2, debug: 0, trace: 0 },
        events: categoryFiltered
          ? []
          : pieceFiltered
            ? [{
                seq: 2, eventId: 'eng:2', parentEventId: null, pieceId: 'p1', sessionRowId: null,
                runtimeSource: 'engine', sdkType: 'engine.state', category: 'lifecycle', level: 'info',
                status: 'info', title: 'Working', occurredAt: '2026-12-03T11:55:00.000Z', payload: {},
              }]
            : [
                {
                  seq: 1, eventId: 'eng:1', parentEventId: null, pieceId: null, sessionRowId: null,
                  runtimeSource: 'engine', sdkType: 'engine.note', category: 'lifecycle', level: 'info',
                  status: 'info', title: 'Plan v2 ready', occurredAt: '2026-12-03T11:30:00.000Z', payload: {},
                },
                {
                  seq: 2, eventId: 'eng:2', parentEventId: null, pieceId: 'p1', sessionRowId: null,
                  runtimeSource: 'engine', sdkType: 'engine.state', category: 'lifecycle', level: 'info',
                  status: 'info', title: 'Working', occurredAt: '2026-12-03T11:55:00.000Z', payload: {},
                },
              ],
        firstSeq: categoryFiltered ? null : 1,
        nextSeq: categoryFiltered ? null : 2,
        hasEarlier: false,
        hasMore: false,
      });
    }
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    return Response.json(sampleDetail);
  }));
  const refreshSummary = vi.fn();
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({ refreshSummary }) });

  await expect.element(page.getByRole('heading', { name: /#43 Retry stalled imports/ })).toBeVisible();
  await expect.element(page.getByText('Resolve conflicts', { exact: true })).toBeVisible();
  await expect.element(page.getByText(/This pull request also changes 1 file outside the plan documents/)).toBeVisible();

  const tabs = page.getByRole('tab');
  expect(tabs.elements()).toHaveLength(7);
  for (const [i, name] of ['Overview', 'Pieces', 'Plan', 'Files', 'Sessions', 'Activity', 'Cost'].entries()) {
    await expect.element(tabs.nth(i)).toHaveAccessibleName(name);
  }
  await expect.element(tabs.first()).toHaveAttribute('aria-selected', 'true');
  for (const name of ['Measured usage', 'Files in PR', 'Progress']) {
    await expect.element(page.getByRole('region', { name, exact: true })).toBeVisible();
  }
  await expect.element(page.getByRole('heading', { name: 'Latest activity' })).toBeVisible();
  await expect.element(page.getByText('Plan v2 ready')).toBeVisible();
  await tabs.first().click();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(tabs.nth(1)).toHaveFocus();
  await expect.element(page.getByRole('region', { name: 'Measured usage', exact: true })).not.toBeInTheDocument();

  // Expand piece 1 in place, then collapse, then expand piece 2 (dependsOn)
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await expect.element(page.getByText('handles backoff')).toBeVisible();
  await expect.element(page.getByText('src/retry.ts:12')).toBeVisible();
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await page.getByRole('button', { name: 'Timeout telemetry' }).click();
  await expect.element(page.getByText('Depends on: p1')).toBeVisible();

  // Switch across the evidence views
  await page.getByRole('tab', { name: /Plan/ }).click();
  await expect.element(page.getByText(/Changes from v1:/)).toBeVisible();
  await page.getByRole('button', { name: 'Show detailed diff from v1' }).click();
  await expect.element(page.getByText(/- Initial plan\./)).toBeVisible();
  await expect.element(page.getByText(/\+ handles backoff/)).toBeVisible();
  await page.getByRole('tab', { name: /Sessions/ }).click();
  await expect.element(page.getByText('Open task')).toBeVisible();
  await page.getByRole('tab', { name: /Activity/ }).click();
  await expect.element(page.getByText('Plan v2 ready')).toBeVisible();
  await page.getByRole('tab', { name: 'Cost', exact: true }).click();
  await expect.element(page.getByText("GitHub's report")).toBeVisible();
  await expect.element(page.getByText('Piece #1 · Stable retry scheduling')).toBeVisible();
  await expect.element(page.getByText(/1 unmeasured session/)).toBeVisible();
  await page.getByRole('button', { name: 'Estimated USD' }).click();
  expect(target.querySelector('.data-table')?.textContent).toContain('$');

  // Approve plan
  await page.getByRole('button', { name: 'Approve plan' }).click();
  await vi.waitFor(() => expect(posts[0]).toMatchObject({
    url: '/api/runs/run-43/plan-decisions',
    body: { revision: 2, decision: 'approve' },
  }));

  // Stop run confirmation
  await page.getByRole('button', { name: 'Stop run' }).first().click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Stop run' }).first().click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Stop run' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-43/stop')).toBe(true));

  // Request changes form open, cancel, and submit
  await page.getByRole('button', { name: 'Request changes…' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Request changes…' }).click();
  await page.getByLabelText('What should the planner change?').fill('Add benchmarks');
  await userEvent.keyboard('{Control>}{Enter}{/Control}');
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-43/plan-decisions' && (p.body as { decision: string }).decision === 'request_changes')).toBe(true));

  // Reject plan confirmation: cancel then confirm
  await page.getByRole('button', { name: 'Reject plan' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Reject plan' }).click();
  await page.getByRole('button', { name: 'Confirm reject' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-43/plan-decisions' && (p.body as { decision: string }).decision === 'reject')).toBe(true));

  // Retry piece from Pieces tab + unified Activity tab filters
  await page.getByRole('tab', { name: /Pieces/ }).click();
  await page.getByRole('button', { name: 'Retry piece' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-43/actions' && (p.body as { action: string }).action === 'retry_piece')).toBe(true));
  await page.getByRole('button', { name: 'All activity →' }).click();
  await page.getByLabelText('Filter activity by piece').selectOptions('p1');
  await expect.element(page.getByText('Working')).toBeVisible();
  await page.getByRole('button', { name: 'Errors', exact: true }).click();
  await expect.element(page.getByText('No activity events match the active filters.')).toBeVisible();
});

it('shows read-only notice and hides mutating controls on an active mirrored run', async () => {
  const mirroredDetail: RunDetail = {
    ...sampleDetail,
    ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
    run: {
      ...sampleDetail.run,
      ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
    },
    pendingItems: [
      ...sampleDetail.pendingItems!,
      {
        id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #84',
        pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:40:00.000Z', actionLabel: 'Review & merge', externalUrl: null,
      },
      {
        id: 'retry-p2', kind: 'action', type: 'retry_piece', label: 'Retry piece', detail: 'Piece 2 · Timeout telemetry',
        pieceId: 'p2', pieceOrdinal: 2, since: '2026-12-03T11:45:00.000Z', actionLabel: 'Retry piece', externalUrl: null,
      },
    ],
    actions: {
      approve: ok, requestChanges: ok, reject: ok, retryPlanning: ok, recheck: ok, merge: ok, stop: ok,
    },
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/pull')) return Response.json({ pull: null });
    return Response.json(mirroredDetail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });

  await expect.element(page.getByText('Active on Work-Laptop', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Active on Work-Laptop — read-only on this device', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Check GitHub status' })).toBeEnabled();
  await expect.element(page.getByRole('button', { name: 'Approve plan' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Request changes…' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Reject plan' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Merge pull request' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Retry piece' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Skip piece' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Stop run' })).not.toBeInTheDocument();
});

it('handles action pending cards, fallback attention banners, empty tabs, and command errors', async () => {
  const posts: { url: string; body: unknown }[] = [];
  let failPost = true;
  const { meta: _omittedMeta, ...withoutMeta } = sampleDetail;
  const actionDetail: RunDetail = {
    ...withoutMeta,
    run: { ...sampleDetail.run, state: 'needs_attention', workMode: 'factory_managed', usage: { measured: null, unmeasuredSessions: 0 } },
    pull: null,
    plan: null,
    revisions: [],
    pieces: [
      {
        ...sampleDetail.pieces[0]!,
        id: 'p1', state: 'in_review', checks: 'awaiting_approval', checkCounts: null, review: null,
        previousPrs: [{ number: 50, url: 'https://github.com/contoso/catalog-api/pull/50' }],
        actions: { retryPiece: ok, retryReview: ok },
      },
    ],
    sessions: [],
    activity: [],
    attention: { code: 'PLAN_INVALID', note: 'Missing pieces' },
    pendingItems: [
      { id: 'q', kind: 'decision', type: 'question', label: 'Question', detail: 'Copilot · piece 1', pieceId: 'p1', pieceOrdinal: 1, since: '2026-12-03T11:00:00.000Z', actionLabel: 'Open in GitHub', externalUrl: 'https://github.com/contoso/catalog-api/pull/84' },
      { id: 'rp', kind: 'action', type: 'retry_planning', label: 'Retry planning', detail: 'Planning failed', pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:05:00.000Z', actionLabel: 'Retry planning', externalUrl: null },
      { id: 'rc', kind: 'action', type: 'recheck', label: 'Recovery', detail: 'Unconfirmed', pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:06:00.000Z', actionLabel: 'Recheck', externalUrl: null },
      { id: 'rr', kind: 'action', type: 'retry_review', label: 'Retry review', detail: 'Piece 1', pieceId: 'p1', pieceOrdinal: 1, since: '2026-12-03T11:07:00.000Z', actionLabel: 'Retry review', externalUrl: null },
      { id: 'rpi', kind: 'action', type: 'retry_piece', label: 'Retry piece', detail: 'Piece 1', pieceId: 'p1', pieceOrdinal: 1, since: '2026-12-03T11:07:30.000Z', actionLabel: 'Retry piece', externalUrl: null },
      { id: 'off', kind: 'action', type: 'runs_disabled', label: 'Team runs off', detail: 'Off', pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:08:00.000Z', actionLabel: 'Open Settings', externalUrl: null },
      { id: 'auth', kind: 'action', type: 'reconnect', label: 'Reconnect', detail: 'Expired', pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:09:00.000Z', actionLabel: 'Reconnect', externalUrl: null },
      { id: 'pc', kind: 'action', type: 'pull_closed', label: 'Pull request closed', detail: 'Closed', pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:10:00.000Z', actionLabel: 'Stop run', externalUrl: null },
      { id: 'pi', kind: 'action', type: 'plan_incompatible', label: 'Incompatible plan schema', detail: 'Stop and replan', pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:11:00.000Z', actionLabel: 'Stop run', externalUrl: null },
    ],
    actions: { approve: off, requestChanges: off, reject: off, retryPlanning: ok, recheck: ok, stop: ok },
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (init?.method === 'POST') {
      if (failPost) {
        failPost = false;
        return Response.json({ code: 'PLAN_REVISION_CHANGED' }, { status: 409 });
      }
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ operationId: 'op-2' }, { status: 202 });
    }
    return Response.json(actionDetail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('No pull request opened yet')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Open Settings' })).toHaveAttribute('href', '/settings#runtimes');
  await page.getByRole('button', { name: 'Retry planning' }).click();
  await expect.element(page.getByText('The plan changed. Review the new revision.')).toBeVisible();
  await page.getByRole('button', { name: 'Recheck' }).click();
  await vi.waitFor(() => expect(posts.some((p) => (p.body as { action: string }).action === 'recheck')).toBe(true));
  await page.getByRole('button', { name: 'Retry review' }).first().click();
  await vi.waitFor(() => expect(posts.some((p) => (p.body as { action: string }).action === 'retry_review')).toBe(true));
  await page.getByRole('button', { name: 'Retry piece' }).first().click();
  await vi.waitFor(() => expect(posts.some((p) => (p.body as { action: string }).action === 'retry_piece')).toBe(true));

  await page.getByRole('tab', { name: /Plan/ }).click();
  await expect.element(page.getByText('No plan revision recorded yet')).toBeVisible();
  await page.getByRole('tab', { name: /Sessions/ }).click();
  await expect.element(page.getByText('No Copilot sessions recorded for this run yet.')).toBeVisible();
  await unmount(instance);

  // Empty pieces + fallback attention without pendingItems + Check GitHub status button + piece with PR + empty findings + sdk usage
  let postMode: 'generic' | 'auth' = 'generic';
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (init?.method === 'POST') {
      return new Response(null, { status: postMode === 'auth' ? 401 : 500 });
    }
    return Response.json({
      ...actionDetail,
      observedAt: null,
      pieces: [
        {
          ...sampleDetail.pieces[0]!,
          id: 'p-pr', pr: { number: 99, url: 'https://github.com/contoso/catalog-api/pull/99', headSha: 'abc' },
          review: { verdict: 'changes_requested', findings: [] },
          previousPrs: [{ number: 50, url: 'https://github.com/contoso/catalog-api/pull/50' }],
        },
        { ...sampleDetail.pieces[0]!, id: 'p-none', ordinal: 2, title: 'Idle piece', state: 'pending', review: null, round: 0, pr: null, actions: { retryPiece: off, retryReview: off } },
      ],
      sessions: [{
        id: 's-sdk', role: 'planner', pieceId: null, model: 'claude-sonnet-5', state: 'idle',
        observedAt: null, url: null, usage: { source: 'sdk', aiCredits: 2, premiumRequests: null },
      }],
      revisions: [
        { ...sampleDetail.revisions![0]!, revision: 1, decision: 'approve', pieces: [{ id: 'p-old', title: 'Old piece', scope: 'old', acceptanceChecks: [], dependsOn: [] }] },
        { ...sampleDetail.revisions![1]!, revision: 2, decision: 'reject', outsideFiles: 0, documents: null, pieces: [] },
      ],
      pendingItems: [],
      attention: { code: 'PLANNER_WAITING', note: 'Paused by owner' },
      actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, stop: ok },
    });
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Paused by owner')).toBeVisible();
  await page.getByRole('tab', { name: /Pieces/ }).click();
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await expect.element(page.getByText('No open findings.')).toBeVisible();
  await expect.element(page.getByText('#50')).toBeVisible();
  await page.getByRole('tab', { name: /Plan/ }).click();
  await expect.element(page.getByText(/removed/)).toBeVisible();
  await page.getByRole('tab', { name: /Sessions/ }).click();
  await page.getByRole('tab', { name: 'Cost', exact: true }).click();
  await expect.element(page.getByText('Copilot SDK')).toBeVisible();
  await page.getByRole('button', { name: 'Refresh run' }).click();
  await page.getByRole('button', { name: 'Stop run' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Stop run' }).click();
  await expect.element(page.getByText(/The request wasn't confirmed/)).toBeVisible();
  postMode = 'auth';
  await page.getByRole('alertdialog').getByRole('button', { name: 'Stop run' }).click();
  await expect.element(page.getByText('Sign in to open this run')).toBeVisible();
  await unmount(instance);

  // Plan without documents/outsideFiles, actions disabled, finding without line, and no pendingItems key
  const { pendingItems: _noPending, ...noPendingDetail } = sampleDetail;
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...noPendingDetail,
    plan: { ...sampleDetail.plan!, documents: null, outsideFiles: 0 },
    pieces: [{
      ...sampleDetail.pieces[0]!,
      review: { verdict: 'approve', findings: [{ severity: 'low', path: 'src/a.ts', summary: 'Note without line' }] },
    }],
    attention: { code: 'RUNS_DISABLED', note: null },
    actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, stop: off },
  })));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: /Pieces/ }).click();
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await expect.element(page.getByText('Note without line')).toBeVisible();
  await unmount(instance);

  // Exercise polling tick, piece retryReview button in table, and pull_closed stop button
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    let fetches = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      fetches += 1;
      return Response.json({
        ...sampleDetail,
        run: { ...sampleDetail.run, state: 'working' },
        pieces: [{ ...sampleDetail.pieces[0]!, actions: { retryPiece: off, retryReview: ok } }],
        pendingItems: [{
          id: 'pc', kind: 'action', type: 'pull_closed', label: 'Pull request closed', detail: 'PR #84 closed',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:00:00.000Z', actionLabel: 'Stop run', externalUrl: null,
        }],
      });
    }));
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
    await page.getByRole('tab', { name: /Pieces/ }).click();
    await expect.element(page.getByRole('button', { name: 'Retry review' })).toBeVisible();
    await vi.advanceTimersByTimeAsync(8_500);
    await vi.waitFor(() => expect(fetches).toBeGreaterThanOrEqual(2));
    await page.getByRole('button', { name: 'Retry review' }).click();
    await page.getByRole('region', { name: 'What needs you' }).getByRole('button', { name: 'Stop run' }).click();
    await expect.element(page.getByRole('alertdialog')).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it('exercises Inspect activity across session variants, GitHub-managed retry/recheck actions, and local session exit details', async () => {
  const ok = { available: true as const };
  const off = { available: false as const, reasonCode: 'NOT_APPLICABLE' };
  const commands: unknown[] = [];

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/actions') && init?.method === 'POST') {
      commands.push(JSON.parse(String(init.body)));
      return Response.json({ operation: { id: 'op-1', kind: 'run_action', state: 'queued', problemCode: null } }, { status: 202 });
    }
    if (url.includes('/activity')) {
      return Response.json({
        runId: 'run-43', workMode: 'github_managed', live: false, finalized: true, mirrored: false,
        sessions: [], levelCounts: { error: 0, warn: 0, info: 0, debug: 0, trace: 0 },
        events: [], firstSeq: null, nextSeq: 0, hasEarlier: false, hasMore: false,
      });
    }
    return Response.json({
      ...sampleDetail,
      run: { ...sampleDetail.run, workMode: 'github_managed', state: 'needs_attention' },
      plan: null,
      revisions: [],
      pieces: [
        { ...sampleDetail.pieces[0]!, id: 'p1', actions: { retryPiece: off, retryReview: ok } },
      ],
      sessions: [
        {
          id: 's-url', role: 'planner', pieceId: null, model: 'gpt-5', state: 'completed',
          observedAt: null, url: 'https://github.com/contoso/catalog-api/tasks/1', usage: null,
        },
        {
          id: 's-plain', role: 'reviewer', pieceId: 'p1', model: 'gpt-5', state: 'completed',
          observedAt: null, url: null, usage: null,
        },
      ],
      pendingItems: [
        {
          id: 'pi-plan', kind: 'decision', type: 'retry_planning', label: 'Planning failed', detail: 'Retry',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:00:00.000Z', actionLabel: 'Retry planning', externalUrl: null,
        },
        {
          id: 'pi-review', kind: 'decision', type: 'retry_review', label: 'Review failed', detail: 'Retry',
          pieceId: 'p1', pieceOrdinal: 1, since: '2026-12-03T11:00:00.000Z', actionLabel: 'Retry review', externalUrl: null,
        },
        {
          id: 'visual-evidence', kind: 'action', type: 'recheck', label: 'Visual evidence needed', detail: 'Recheck',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:00:00.000Z', actionLabel: 'Recheck', externalUrl: null,
        },
        {
          id: 'pi-rec', kind: 'action', type: 'recheck', label: 'Needs recovery', detail: 'Recheck',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:00:00.000Z', actionLabel: 'Recheck', externalUrl: null,
        },
      ],
      actions: { approve: off, requestChanges: off, reject: off, retryPlanning: ok, retryVisualEvidence: ok, recheck: ok, stop: ok },
    });
  }));

  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: 'Retry planning' })).toBeVisible();
  await page.getByRole('button', { name: 'Retry planning' }).click();
  await page.getByRole('button', { name: 'Retry review' }).first().click();
  for (const btn of page.getByRole('button', { name: 'Recheck', exact: true }).elements()) {
    (btn as HTMLButtonElement).click();
  }

  // Open Sessions tab and click Inspect activity on URL session and plain session
  await page.getByRole('tab', { name: /Sessions/ }).click();
  await page.getByRole('button', { name: 'Inspect activity' }).first().click();
  await expect.element(page.getByRole('tab', { name: /Activity/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: /Sessions/ }).click();
  await page.getByRole('button', { name: 'Inspect activity' }).last().click();
  await expect.element(page.getByRole('tab', { name: /Activity/ })).toHaveAttribute('aria-selected', 'true');

  // Plan tab when plan is null shows awaiting planner message
  await page.getByRole('tab', { name: /Plan/ }).click();
  await expect.element(page.getByText(/once Copilot opens the plan documents/)).toBeVisible();
  expect(commands.length).toBeGreaterThanOrEqual(2);
});

it('shows signed-out and unavailable states cleanly', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to open this run')).toBeVisible();
  await unmount(instance);

  const failFetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', failFetch);
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('missing'), runId: 'missing' }, context: shellContext({}) });
  await expect.element(page.getByText('Run unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await vi.waitFor(() => expect(failFetch.mock.calls.length).toBeGreaterThanOrEqual(2));
});

it('handles empty pieces, disabled/minimal pending cards, whitespace revision submit, live pull edge cases, and terminal polling', async () => {
  // 1. Empty pieces still defaults to Overview, Pieces shows empty state, plan_approval hides unavailable actions & docs,
  //    identical revisions omit diff summary, and livePull without diffStats or docs renders cleanly
  const samePieces = [{ id: 'p1', title: 'Same', scope: 'same', acceptanceChecks: [], dependsOn: [] }];
  const emptyPiecesDetail: RunDetail = {
    ...sampleDetail,
    pieces: [],
    plan: { ...sampleDetail.plan!, documents: null, outsideFiles: 0, pieces: samePieces },
    revisions: [
      { ...sampleDetail.revisions![0]!, revision: 1, pieces: samePieces },
      { ...sampleDetail.revisions![1]!, revision: 2, documents: null, outsideFiles: 0, pieces: samePieces },
    ],
    actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, stop: off },
    pendingItems: [
      sampleDetail.pendingItems![0]!,
      { id: 'ext-act', kind: 'action', type: 'question', label: 'Action link', detail: 'Check PR', pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:00:00.000Z', actionLabel: 'Inspect', externalUrl: 'https://github.com/contoso/catalog-api/pull/84' },
      { id: 'pc-off', kind: 'action', type: 'pull_closed', label: 'PR closed', detail: 'Closed', pieceId: null, pieceOrdinal: null, since: '2026-12-03T11:00:00.000Z', actionLabel: 'Stop', externalUrl: null },
    ],
  };
  let pullResponse: unknown = {
    pull: {
      number: 84, url: 'https://github.com/contoso/catalog-api/pull/84', title: 'Minimal PR',
      state: 'open', draft: true, merged: false, mergeable: true, mergeableState: 'clean',
      headRef: 'copilot/min', baseRef: 'main', headSha: 'abc1234',
      additions: null, deletions: null, changedFiles: null, files: [], filesComplete: true,
      checks: { passed: 0, failed: 0, pending: 0, total: 0, items: [] },
      documents: { plan: null, adr: null, planTruncated: false, adrTruncated: false },
    },
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/runs/run-43/pull') return Response.json(pullResponse);
    return Response.json(emptyPiecesDetail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByRole('tab', { name: /Overview/ })).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByText(/Minimal PR/)).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Inspect' })).toHaveClass('control-link');
  await page.getByRole('tab', { name: /Pieces/ }).click();
  await expect.element(page.getByText('No pieces yet')).toBeVisible();
  await unmount(instance);

  // 2. Plan approval with outsideFiles + pull: null, whitespace-only feedback submit guard, disabled retry_piece/retry_review cards,
  //    piece expanded with empty acceptanceChecks, and truncated livePull without plan.documents or files
  const posts: string[] = [];
  const edgeDetail: RunDetail = {
    ...sampleDetail,
    pull: null,
    plan: { ...sampleDetail.plan!, documents: null, outsideFiles: 1, pieces: samePieces },
    pieces: [{ ...sampleDetail.pieces[0]!, id: 'p1', actions: { retryPiece: off, retryReview: off } }],
    actions: { approve: off, requestChanges: ok, reject: off, retryPlanning: off, recheck: off, stop: off },
    pendingItems: [
      sampleDetail.pendingItems![0]!,
      { id: 'rp-off', kind: 'action', type: 'retry_piece', label: 'Retry piece', detail: 'Piece 1', pieceId: 'p1', pieceOrdinal: 1, since: '2026-12-03T11:00:00.000Z', actionLabel: 'Retry piece', externalUrl: null },
      { id: 'rr-off', kind: 'action', type: 'retry_review', label: 'Retry review', detail: 'Piece 1', pieceId: 'p1', pieceOrdinal: 1, since: '2026-12-03T11:00:00.000Z', actionLabel: 'Retry review', externalUrl: null },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') { posts.push(url); return Response.json({ operationId: 'op' }, { status: 202 }); }
    return Response.json(edgeDetail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText(/changes 1 file outside the plan documents/)).toBeVisible();
  await page.getByRole('button', { name: 'Request changes…' }).click();
  await page.getByLabelText('What should the planner change?').fill('   ');
  const form = target.querySelector('form.feedback-form') as HTMLFormElement;
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  expect(posts).toEqual([]);
  await page.getByRole('tab', { name: /Pieces/ }).click();
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await expect.element(page.getByText(/Scope:\s*same/)).toBeVisible();
  await unmount(instance);

  // 3. Stale GET /pull resolve & reject ignored, non-pull payload ({}), truncated doc without detail.plan.documents, and terminal polling no-op
  const firstPull = Promise.withResolvers<Response>();
  const thirdPull = Promise.withResolvers<Response>();
  const pullSignals: AbortSignal[] = [];
  let pullCall = 0;
  let detailFetches = 0;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
      if (url === '/api/runs/run-43/refresh' && init?.method === 'POST') return Response.json({ ...sampleDetail, plan: { ...sampleDetail.plan!, documents: null } });
      if (url === '/api/runs/run-43/pull') {
        pullSignals.push(init!.signal!);
        pullCall += 1;
        if (pullCall === 1) return firstPull.promise;
        if (pullCall === 2) return Response.json({});
        if (pullCall === 3) return thirdPull.promise;
        return Response.json({
          pull: {
            ...(pullResponse as { pull: Record<string, unknown> }).pull,
            documents: { plan: 'Truncated body', adr: null, planTruncated: true, adrTruncated: false },
            files: [],
          },
        });
      }
      detailFetches += 1;
      return Response.json({
        ...sampleDetail,
        run: { ...sampleDetail.run, state: detailFetches >= 3 ? 'completed' : 'working' },
        plan: { ...sampleDetail.plan!, documents: null },
      });
    }));
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
    await vi.waitFor(() => expect(pullCall).toBe(1));
    // Trigger refresh -> starts pullCall 2 which returns {} (no 'pull' key)
    await page.getByRole('button', { name: 'Check GitHub status' }).click();
    await vi.waitFor(() => expect(pullCall).toBe(2));
    expect(pullSignals[0]!.aborted).toBe(true);
    // The response can still arrive after cancellation.
    firstPull.resolve(Response.json({ pull: (pullResponse as { pull: Record<string, unknown> }).pull }));
    await new Promise<void>((r) => setTimeout(r, 0));
    // Trigger another refresh -> pullCall 3 stays pending, then refresh again -> pullCall 4 succeeds
    await page.getByRole('button', { name: 'Check GitHub status' }).click();
    await vi.waitFor(() => expect(pullCall).toBe(3));
    await page.getByRole('button', { name: 'Check GitHub status' }).click();
    await vi.waitFor(() => expect(pullCall).toBe(4));
    // A late failure must not clear the latest evidence.
    thirdPull.reject(new Error('stale failure'));
    await new Promise<void>((r) => setTimeout(r, 0));
    await page.getByRole('tab', { name: /Plan/ }).click();
    await expect.element(page.getByText('Preview truncated at 64 KB.')).toBeVisible();
    // Terminal state ('completed') does not poll on interval tick
    const beforeTick = detailFetches;
    await vi.advanceTimersByTimeAsync(8_500);
    expect(detailFetches).toBe(beforeTick);
  } finally {
    vi.useRealTimers();
  }
});

it('shows Local SDK badges for factory_managed sessions without URLs and supports conflict, visual evidence, planning retry, and merge', async () => {
  const posts: { url: string; body: unknown }[] = [];
  const factoryDetail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention', workMode: 'factory_managed' },
    attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Checks failed after local conflict resolution.' },
    sessions: [
      {
        id: 'ls-1', role: 'planner', pieceId: null, model: 'claude-sonnet-5', state: 'completed',
        observedAt: '2026-12-03T11:30:00.000Z', url: null, usage: { source: 'sdk', aiCredits: 1.5, premiumRequests: 1 },
      },
      {
        id: 'ls-2', role: 'implementer', pieceId: 'p1', model: 'gpt-5', state: 'in_progress',
        observedAt: '2026-12-03T11:55:00.000Z', url: null, usage: null,
      },
    ],
    pendingItems: [
      {
        id: 'visual-evidence', kind: 'action', type: 'recheck', label: 'Visual evidence needed',
        detail: 'Missing screenshots.', pieceId: null, pieceOrdinal: null,
        since: '2026-12-03T12:00:00.000Z', actionLabel: 'Recheck', externalUrl: null,
      },
      {
        id: 'rp', kind: 'action', type: 'retry_planning', label: 'Retry planning',
        detail: 'Retry local plan.', pieceId: null, pieceOrdinal: null,
        since: '2026-12-03T12:00:00.000Z', actionLabel: 'Retry planning', externalUrl: null,
      },
      {
        id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #84',
        pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z', actionLabel: 'Review & merge', externalUrl: null,
      },
    ],
    actions: {
      approve: off, requestChanges: off, reject: off, retryPlanning: ok, recheck: ok,
      retryConflicts: ok, retryVisualEvidence: ok, merge: ok, stop: ok,
    },
  };
  const livePull = {
    pull: {
      number: 84, url: 'https://github.com/contoso/catalog-api/pull/84', title: 'Local SDK PR',
      state: 'open', draft: false, merged: false, mergeable: true, mergeableState: 'clean',
      headRef: 'factory/issue-43', baseRef: 'main', headSha: 'f00ba71234567',
      additions: 12, deletions: 3, changedFiles: 2,
      files: [], filesComplete: true,
      checks: { passed: 1, failed: 0, pending: 0, total: 1, items: [] },
      documents: { plan: null, adr: null, planTruncated: false, adrTruncated: false },
    },
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json(livePull);
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json(url.endsWith('/merge')
        ? { ...factoryDetail, run: { ...factoryDetail.run, state: 'completed' }, pendingItems: [] }
        : { operationId: 'op-local' }, { status: url.endsWith('/merge') ? 200 : 202 });
    }
    return Response.json(factoryDetail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });

  // Verify Local SDK badges in Sessions tab without broken links
  await page.getByRole('tab', { name: /Sessions/ }).click();
  const sessionsRegion = page.getByRole('region', { name: 'Sessions table' });
  await expect.element(sessionsRegion).toBeVisible();
  expect(sessionsRegion.getByText('Local SDK', { exact: true }).elements()).toHaveLength(2);
  expect(sessionsRegion.getByRole('link').elements()).toHaveLength(0);

  // Verify conflict retry, visual evidence retry, planning retry, and merge all work for factory_managed
  await page.getByRole('button', { name: 'Re-launch with instructions' }).click();
  await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
  await page.getByRole('button', { name: 'Retry with Copilot' }).click();
  await page.getByRole('button', { name: 'Retry planning' }).click();
  await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm merge', exact: true }).click();
  await vi.waitFor(() => expect(posts).toHaveLength(4));
  expect(posts.map(({ url, body }) => [url, (body as { action?: string; method?: string }).action ?? (body as { method?: string }).method])).toEqual([
    ['/api/runs/run-43/actions', 'retry_conflicts'],
    ['/api/runs/run-43/actions', 'retry_visual_evidence'],
    ['/api/runs/run-43/actions', 'retry_planning'],
    ['/api/runs/run-43/merge', 'squash'],
  ]);
});

it('renders unified Activity tab without Console tab, expandable local Sessions diagnostics with Inspect activity deep link, and Factory-managed copy', async () => {
  class StubEventSource {
    addEventListener() {}
    close() {}
  }
  vi.stubGlobal('EventSource', StubEventSource);

  const factoryDetail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'planning', workMode: 'factory_managed' },
    pull: null,
    plan: null,
    revisions: [],
    pieces: [],
    pendingItems: [],
    sessions: [{
      id: 'sess-local-1',
      sessionId: 'sdk-local-1',
      role: 'planner',
      pieceId: null,
      model: 'claude-opus-4.6',
      state: 'failed',
      observedAt: '2026-12-12T10:05:00.000Z',
      url: null,
      usage: { source: 'sdk', aiCredits: 1.5, premiumRequests: 1 },
      local: {
        passKind: 'planner_initial',
        status: 'failed',
        startedAt: '2026-12-12T10:00:00.000Z',
        endedAt: '2026-12-12T10:05:00.000Z',
        durationMs: 300_000,
        failureCategory: 'tool_error',
        errorCode: 'LOCAL_TOOL_ERROR_LOOP',
        errorNote: 'Local Copilot session exceeded consecutive tool failures.',
        errorDetail: 'Tool view failed 5 times',
        exitCode: 137,
        exitSignal: 'SIGKILL',
        retryCount: 1,
        toolCallCount: 6,
        failedToolCount: 5,
        promptSummary: 'Create implementation plan for issue #43',
        lastOutputExcerpt: 'Attempted to write docs/plans/issue-43/plan.md',
        agentPackage: null,
        agentName: null,
        agentSkills: [],
        agentScripts: [],
        statusHistory: [
          { status: 'running', at: '2026-12-12T10:00:00.000Z' },
          { status: 'failed', at: '2026-12-12T10:05:00.000Z', note: 'LOCAL_TOOL_ERROR_LOOP' },
        ],
      },
    }],
    activity: [{ at: '2026-12-12T10:00:00.000Z', kind: 'state', label: 'Planning started', pieceId: null }],
  };

  const activityUrls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/runs/run-43/activity')) {
      activityUrls.push(url);
      return Response.json({
        runId: 'run-43',
        workMode: 'factory_managed',
        live: true,
        finalized: false,
        mirrored: false,
        sessions: [],
        levelCounts: { error: 1, warn: 0, info: 1, debug: 0, trace: 0 },
        events: [{
          seq: 1,
          eventId: 'tool:tc-err',
          parentEventId: null,
          pieceId: null,
          sessionRowId: 'sess-local-1',
          runtimeSource: 'factory_managed',
          sdkType: 'tool.execution_complete',
          category: 'tool',
          level: 'error',
          status: 'failed',
          title: 'Tool view failed 5 times',
          occurredAt: '2026-12-12T10:05:00.000Z',
          payload: { summary: 'Tool view failed 5 times' },
        }],
        firstSeq: 1,
        nextSeq: 1,
        hasEarlier: false,
        hasMore: false,
      });
    }
    return Response.json(factoryDetail);
  }));

  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });

  // Factory-managed copy in header (not GitHub-managed wording) and no Console tab
  await expect.element(page.getByText('Running local Copilot SDK planner')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Refresh run' })).toBeVisible();
  expect(page.getByRole('tab', { name: /Console/ }).query()).toBeNull();

  // Sessions tab shows rich expandable local diagnostics + "Inspect activity" deep link
  await page.getByRole('tab', { name: /Sessions/ }).click();
  await expect.element(page.getByText('Tool error')).toBeVisible();
  await page.getByRole('button', { name: /Details/ }).click();
  await expect.element(page.getByText('Tool view failed 5 times')).toBeVisible();
  await expect.element(page.getByText(/Create implementation plan for issue #43/)).toBeVisible();
  await expect.element(page.getByText('code 137 · SIGKILL')).toBeVisible();
  await page.getByRole('button', { name: /Hide details/ }).click();
  await page.getByRole('button', { name: 'Inspect activity' }).click();

  // Clicking "Inspect activity" switches to the Activity tab pre-filtered to that session
  await expect.element(page.getByRole('tab', { name: /Activity/, selected: true })).toBeVisible();
  await expect.element(page.getByText('Tool view failed 5 times')).toBeVisible();
  await expect.element(page.getByLabelText('Filter activity by session')).toHaveValue('sess-local-1');
  expect(activityUrls.some((u) => u.includes('sessionId=sess-local-1'))).toBe(true);
});

it('renders loaded agent chip and Details attribution rows (Agent, Skills, Scripts) and omits them cleanly for legacy sessions', async () => {
  const baseLocal = {
    status: 'completed' as const,
    startedAt: '2026-12-13T10:00:00.000Z',
    endedAt: '2026-12-13T10:02:00.000Z',
    durationMs: 120_000,
    failureCategory: null,
    errorCode: null,
    errorNote: null,
    errorDetail: null,
    exitCode: 0,
    exitSignal: null,
    retryCount: 0,
    toolCallCount: 4,
    failedToolCount: 0,
    promptSummary: null,
    lastOutputExcerpt: null,
    statusHistory: [{ status: 'completed', at: '2026-12-13T10:02:00.000Z' }],
  };
  const attributedDetail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'working', workMode: 'factory_managed' },
    pull: null,
    sessions: [
      {
        id: 'sess-attributed',
        sessionId: 'sdk-1',
        role: 'planner',
        pieceId: null,
        model: 'gpt-5',
        state: 'completed',
        observedAt: '2026-12-13T10:02:00.000Z',
        url: null,
        usage: null,
        local: {
          ...baseLocal,
          passKind: 'planner_initial',
          agentName: 'planner',
          agentPackage: 'factory-planner',
          agentSkills: ['factory-planner'],
          agentScripts: ['validate-plan.mjs'],
        },
      },
      {
        id: 'sess-agent-only',
        sessionId: 'sdk-2',
        role: 'implementer',
        pieceId: 'p1',
        model: 'gpt-5',
        state: 'completed',
        observedAt: '2026-12-13T10:05:00.000Z',
        url: null,
        usage: null,
        local: {
          ...baseLocal,
          passKind: 'implement_piece',
          agentName: 'implementer',
          agentPackage: null,
          agentSkills: [],
          agentScripts: [],
        },
      },
      {
        id: 'sess-legacy',
        sessionId: 'sdk-3',
        role: 'reviewer',
        pieceId: 'p1',
        model: 'claude-sonnet-5',
        state: 'completed',
        observedAt: '2026-12-13T10:08:00.000Z',
        url: null,
        usage: null,
        local: {
          ...baseLocal,
          passKind: 'review_piece',
          agentName: null,
          agentPackage: null,
          agentSkills: [],
          agentScripts: [],
        },
      },
    ],
  };

  vi.stubGlobal('fetch', vi.fn(async () => Response.json(attributedDetail)));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });

  await page.getByRole('tab', { name: /Sessions/ }).click();

  // Attributed session shows loaded-agent mono chip and full Agent/Skills/Scripts rows in Details
  const attributedRow = target.querySelector('#session-sess-attributed')!;
  expect(attributedRow.querySelector('.chip.mono')?.textContent).toBe('planner');
  (attributedRow.querySelector('button[aria-expanded]') as HTMLButtonElement).click();

  await vi.waitFor(() => {
    const kv = target.querySelector('.session-detail-row .session-kv');
    expect(kv).not.toBeNull();
    const pairs = [...kv!.querySelectorAll(':scope > div')].map((div) => [
      div.querySelector('dt')?.textContent?.trim(),
      div.querySelector('dd')?.textContent?.trim(),
    ]);
    expect(pairs).toContainEqual(['Agent', 'planner (factory-planner)']);
    expect(pairs).toContainEqual(['Skills', 'factory-planner']);
    expect(pairs).toContainEqual(['Scripts', 'validate-plan.mjs']);
  });

  // Session with agentName only (null package, empty skills/scripts) renders Agent without "(null)" and omits Skills/Scripts
  const agentOnlyRow = target.querySelector('#session-sess-agent-only')!;
  expect(agentOnlyRow.querySelector('.chip.mono')?.textContent).toBe('implementer');
  (agentOnlyRow.querySelector('button[aria-expanded]') as HTMLButtonElement).click();

  await vi.waitFor(() => {
    const kv = target.querySelector('.session-detail-row .session-kv')!;
    const pairs = [...kv.querySelectorAll(':scope > div')].map((div) => [
      div.querySelector('dt')?.textContent?.trim(),
      div.querySelector('dd')?.textContent?.trim(),
    ]);
    expect(pairs).toContainEqual(['Agent', 'implementer']);
    expect(pairs.map(([k]) => k)).not.toContain('Skills');
    expect(pairs.map(([k]) => k)).not.toContain('Scripts');
    expect(kv.textContent).not.toContain('null');
  });

  // Legacy session with null agentName renders cleanly without agent chip, attribution rows, or "null" text
  const legacyRow = target.querySelector('#session-sess-legacy')!;
  expect(legacyRow.querySelector('.chip.mono')).toBeNull();
  expect(legacyRow.textContent).not.toContain('null');
  (legacyRow.querySelector('button[aria-expanded]') as HTMLButtonElement).click();

  await vi.waitFor(() => {
    const kv = target.querySelector('.session-detail-row .session-kv')!;
    const labels = [...kv.querySelectorAll('dt')].map((dt) => dt.textContent?.trim());
    expect(labels).not.toContain('Agent');
    expect(labels).not.toContain('Skills');
    expect(labels).not.toContain('Scripts');
    expect(kv.textContent).not.toContain('null');
  });
});

it('refuses to send a queued quick reply to a replaced runner lease', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const csrf = Promise.withResolvers<Response>();
  const writes: string[] = [];
  let lease = 'first';
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return csrf.promise;
    if (init?.method === 'POST') writes.push(url);
    return Response.json({ ...sampleDetail, pull: null, run: { ...sampleDetail.run, workMode: 'byoc' },
      byocQuestions: [{ id: 'q', leaseId: lease, sessionRowId: 's2', question: `Question from ${lease}`, choices: ['Proceed'],
        state: 'open', answer: null, createdAt: sampleDetail.run.updatedAt, answeredAt: null }] });
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Send: Proceed' }).click();
  lease = 'second';
  await vi.advanceTimersByTimeAsync(8_500);
  await expect.element(page.getByText('Question from second')).toBeVisible();
  csrf.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(page.getByRole('button', { name: 'Send: Proceed' })).toBeEnabled();
  expect(writes).toEqual([]);
  await expect.element(page.getByRole('alert')).toBeVisible();
});

it('sends only an explicitly named quick reply and retires a pending choice when the question expires', async () => {
  const question = { id: 'q', leaseId: 'test', sessionRowId: 's2', question: 'Which option?',
    choices: ['First'], state: 'open', answer: null, createdAt: sampleDetail.run.updatedAt, answeredAt: null };
  let open = true;
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'test' });
    if (url.endsWith('/answer') && init?.method === 'POST') writes.push(url);
    return Response.json({ ...sampleDetail, pull: null, run: { ...sampleDetail.run, workMode: 'byoc' }, byocQuestions: open ? [question] : [] });
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  const answer = page.getByLabelText('Your answer');
  await expect.element(answer).toBeVisible();
  await answer.fill('x'.repeat((answer.element() as HTMLTextAreaElement).maxLength));
  await page.getByRole('button', { name: 'First', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Insert', exact: true })).toBeDisabled();
  await expect.element(page.getByText(/Inserting would exceed/)).toBeVisible();
  await page.getByRole('group', { name: 'Use suggested answer' }).getByRole('button', { name: 'Cancel' }).click();
  await answer.fill('Existing');
  await page.getByRole('button', { name: 'First', exact: true }).click();
  const group = page.getByRole('group', { name: 'Use suggested answer' });
  await expect.element(group).toBeVisible();
  open = false;
  await page.getByRole('button', { name: 'Refresh run' }).click();
  await expect.element(group).not.toBeInTheDocument();
  expect(writes).toEqual([]);
  open = true;
  await page.getByRole('button', { name: 'Refresh run' }).click();
  await page.getByRole('button', { name: 'Send: First' }).click();
  await expect.poll(() => writes.length).toBe(1);
});

it('renders BYOC bound runner badge, live RunActivityTab, and interactive byocQuestions answer cards', async () => {
  class StubEventSource {
    addEventListener() {}
    close() {}
  }
  vi.stubGlobal('EventSource', StubEventSource);

  const runnerId = '11111111-1111-4111-8111-111111111111';
  const posts: { url: string; body: unknown; csrf: string | null }[] = [];
  let questions: NonNullable<RunDetail['byocQuestions']> = [
    {
      id: 'q-choice',
      leaseId: 'lease-1',
      sessionRowId: 'sess-byoc-1',
      question: 'Which migration strategy should I apply?',
      choices: ['Expand and contract', 'In-place alter'],
      state: 'open',
      answer: null,
      createdAt: '2026-12-14T10:02:00.000Z',
      answeredAt: null,
    },
    {
      id: 'q-free',
      leaseId: 'lease-1',
      sessionRowId: 'sess-byoc-1',
      question: 'What timeout budget should the retry loop use?',
      choices: null,
      state: 'open',
      answer: null,
      createdAt: '2026-12-14T10:03:00.000Z',
      answeredAt: null,
    },
    {
      id: 'q-done',
      leaseId: 'lease-1',
      sessionRowId: 'sess-byoc-1',
      question: 'Already answered question',
      choices: null,
      state: 'answered',
      answer: 'Done',
      createdAt: '2026-12-14T10:00:00.000Z',
      answeredAt: '2026-12-14T10:01:00.000Z',
    },
  ];

  const makeByocDetail = (): RunDetail => ({
    ...sampleDetail,
    runnerId,
    byocQuestions: questions,
    run: { ...sampleDetail.run, state: 'working', workMode: 'byoc' },
    pull: null,
    plan: null,
    revisions: [],
    pieces: [],
    pendingItems: [],
    sessions: [{
      id: 'sess-byoc-1',
      sessionId: 'byoc-sdk-1',
      role: 'planner',
      pieceId: null,
      model: 'claude-opus-4.6',
      state: 'waiting_for_user',
      observedAt: '2026-12-14T10:02:00.000Z',
      url: null,
      usage: null,
    }],
  });

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-byoc' });
    if (url.startsWith('/api/runs/run-43/activity')) {
      return Response.json({
        runId: 'run-43',
        workMode: 'byoc',
        live: true,
        finalized: false,
        mirrored: false,
        sessions: [],
        levelCounts: { error: 0, warn: 0, info: 1, debug: 0, trace: 0 },
        events: [{
          seq: 1,
          eventId: 'byoc:1',
          parentEventId: null,
          pieceId: null,
          sessionRowId: 'sess-byoc-1',
          runtimeSource: 'byoc',
          sdkType: 'assistant.message',
          category: 'message',
          level: 'info',
          status: 'info',
          title: 'Waiting on owner answer from BYOC runner',
          occurredAt: '2026-12-14T10:02:00.000Z',
          payload: {},
        }],
        firstSeq: 1,
        nextSeq: 1,
        hasEarlier: false,
        hasMore: false,
      });
    }
    const qMatch = /^\/api\/runs\/run-43\/questions\/([^/]+)\/answer$/.exec(url);
    if (qMatch && init?.method === 'POST') {
      const qId = decodeURIComponent(qMatch[1]!);
      const body = JSON.parse(String(init.body)) as { answer: string };
      posts.push({ url, body, csrf: new Headers(init.headers).get('X-CSRF-Token') });
      questions = questions.map((q) => q.id === qId
        ? { ...q, state: 'answered', answer: body.answer, answeredAt: '2026-12-14T10:04:00.000Z' }
        : q);
      return Response.json(questions.find((q) => q.id === qId)!);
    }
    return Response.json(makeByocDetail());
  }));

  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });

  // Bound runner badge & BYOC mode text
  await expect.element(page.getByText('BYOC', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Runner 11111111', { exact: true })).toBeVisible();

  // Only open questions render as answer cards
  await expect.element(page.getByText('Which migration strategy should I apply?')).toBeVisible();
  await expect.element(page.getByText('What timeout budget should the retry loop use?')).toBeVisible();
  await expect.element(page.getByText('Already answered question')).not.toBeInTheDocument();

  const reply = page.getByLabelText('Your answer').first();
  await expect.element(page.getByRole('button', { name: 'Send: Expand and contract' })).toBeVisible();
  await reply.fill('Start  end');
  const choice = page.getByRole('button', { name: 'Expand and contract', exact: true });
  await choice.click();
  const review = page.getByRole('group', { name: 'Use suggested answer' });
  await review.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(reply).toHaveValue('Start  end');
  (reply.element() as HTMLTextAreaElement).setSelectionRange(6, 6);
  await choice.click();
  await review.getByRole('button', { name: 'Insert' }).click();
  await expect.element(reply).toHaveValue('Start Expand and contract end');
  await reply.fill('a'.repeat(4000));
  await choice.click();
  await expect.element(review.getByRole('button', { name: 'Insert' })).toBeDisabled();
  await review.getByRole('button', { name: 'Replace' }).click();
  await expect.element(reply).toHaveValue('Expand and contract');
  expect(posts).toEqual([]);
  await page.getByRole('button', { name: 'Send answer' }).first().click();
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]).toEqual({
    url: '/api/runs/run-43/questions/q-choice/answer',
    body: { answer: 'Expand and contract' },
    csrf: 'tok-byoc',
  });
  await expect.element(page.getByText('Answer sent to BYOC runner.')).toBeVisible();
  await expect.element(page.getByText('Which migration strategy should I apply?')).not.toBeInTheDocument();

  // Free-text answer form ignores whitespace-only submit, then submits trimmed reply
  await page.getByLabelText('Your answer').fill('   ');
  const qForm = target.querySelector('form.feedback-form') as HTMLFormElement;
  qForm.dispatchEvent(new Event('submit', { cancelable: true }));
  expect(posts).toHaveLength(1);
  await page.getByLabelText('Your answer').fill('  30 seconds max  ');
  await page.getByRole('button', { name: 'Send answer', exact: true }).click();
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1]).toEqual({
    url: '/api/runs/run-43/questions/q-free/answer',
    body: { answer: '30 seconds max' },
    csrf: 'tok-byoc',
  });
  await expect.element(page.getByText('What timeout budget should the retry loop use?')).not.toBeInTheDocument();

  // Activity tab streams live BYOC output
  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  await expect.element(page.getByText('Waiting on owner answer from BYOC runner')).toBeVisible();

  // Sessions tab displays BYOC runner badge and Inspect activity button when session has no local detail
  await page.getByRole('tab', { name: /Sessions/ }).click();
  await expect.element(page.getByText('BYOC runner', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Inspect activity', exact: true })).toBeVisible();

  // Plan tab and Stop confirmation display BYOC-specific copy
  await page.getByRole('tab', { name: /Plan/ }).click();
  await expect.element(page.getByText(/BYOC runner planner writes plan\.md and adr\.md/)).toBeVisible();
  await page.getByRole('button', { name: 'Stop run' }).click();
  await expect.element(page.getByText(/cancels any active BYOC runner lease/)).toBeVisible();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await unmount(instance);

  // BYOC planning copy (no PR yet) + BYOC plan_approval consequence copy
  const byocPlanningDetail: RunDetail = {
    ...sampleDetail,
    runnerId,
    run: { ...sampleDetail.run, state: 'planning', workMode: 'byoc' },
    pull: null,
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(byocPlanningDetail)));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Running BYOC runner planner')).toBeVisible();
  await expect.element(page.getByText('Approve starts a BYOC runner session to implement piece 1 of 2.')).toBeVisible();
  await unmount(instance);

  // Factory-managed plan_approval consequence copy
  const factoryApprovalDetail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'awaiting_approval', workMode: 'factory_managed' },
    pull: null,
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(factoryApprovalDetail)));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Approve starts a local Copilot SDK session to implement piece 1 of 2.')).toBeVisible();
});

it('emits ui.sse.activity lifecycle spans, malformed frame warning log, and ConflictRecovery action child span across await', async () => {
  const telemetryConfig: TelemetryConfigResponse = {
    enabled: true,
    serviceName: 'software-factory-web',
    serviceVersion: '0.1.0',
    deploymentEnvironment: 'test',
    samplingRatio: 1,
    ingestPath: '/api/telemetry/ingest',
    flushIntervalMs: 60_000,
  };

  class FakeEventSource {
    static CLOSED = 2;
    static latest: FakeEventSource | null = null;
    readonly url: string;
    readonly listeners = new Map<string, Set<(ev: MessageEvent) => void>>();
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readyState = 1;
    constructor(url: string) {
      this.url = url;
      FakeEventSource.latest = this;
    }
    addEventListener(type: string, listener: (ev: MessageEvent) => void) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(listener);
      this.listeners.set(type, set);
    }
    emit(type: string, data: unknown) {
      const ev = { data: typeof data === 'string' ? data : JSON.stringify(data) } as MessageEvent;
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
    close() {
      this.readyState = 2;
    }
  }

  const ok = { available: true as const };
  const off = { available: false as const, reasonCode: 'ACTION_UNAVAILABLE' };
  const conflictDetail: RunDetailDto = {
    run: {
      runId: 'run-99', workItemKey: '42', title: 'Resolve merge conflicts',
      issueUrl: 'https://github.com/contoso/repo/issues/42',
      state: 'needs_attention', workMode: 'github_managed', pieceCounts: {},
      liveSessions: 0, usage: { measured: 1, unmeasuredSessions: 0 },
      updatedAt: '2026-12-03T12:00:00.000Z',
    },
    pull: { number: 84, url: 'https://github.com/contoso/repo/pull/84' },
    planner: { model: 'claude-sonnet-5', reasoningEffort: null },
    implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-5', reasoningEffort: null, sameFamily: true },
    attention: { code: 'CONFLICT_RESOLUTION_FAILED', note: null },
    plan: null, previousPlan: null, revisionsLeft: 1, pieces: [], sessions: [],
    actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, stop: ok, retryConflicts: ok },
    activity: [], observedAt: '2026-12-03T12:00:00.000Z',
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') return Response.json(telemetryConfig);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-conflict' });
    if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
    if (url === '/api/runs/run-99') return Response.json(conflictDetail);
    if (url === '/api/runs/run-99/actions' && init?.method === 'POST') {
      return Response.json({ accepted: true }, { status: 202 });
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('EventSource', FakeEventSource);

  const handle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  try {
    await handle.ready;

    const sseHandle = openRunActivityStream('run-sse-1', {
      onEvent: () => {},
      onDone: () => {},
    });
    const es = FakeEventSource.latest!;
    es.onopen?.();
    es.onerror?.();
    es.onopen?.();
    es.emit('activity', '{bad-json');
    es.emit('done', { state: 'completed' });
    sseHandle.close();

    instance = mount(RunView, {
      target,
      props: {
        runId: 'run-99',
        lifetime: new AbortController().signal,
        onAccessLost: () => false,
      },
    });

    const openBtn = page.getByRole('button', { name: 'Re-launch with instructions' });
    await expect.element(openBtn).toBeVisible();
    await openBtn.click();
    await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(([u, init]) => String(u) === '/api/runs/run-99/actions' && init?.method === 'POST')).toBe(true);
    });
    await expect.element(page.getByText('Re-launching conflict resolution.')).toBeVisible();

    await handle.flush();
    const records = fetchMock.mock.calls
      .filter(([url, init]) => String(url) === '/api/telemetry/ingest' && (init as RequestInit | undefined)?.method === 'POST')
      .flatMap(([, init]) => (JSON.parse(String((init as RequestInit | undefined)?.body ?? '{}')) as { records?: BrowserIngestRecord[] }).records ?? []);

    const sseSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.sse.activity');
    expect(sseSpan).toBeDefined();
    if (sseSpan?.signal === 'trace') {
      expect(sseSpan.attrs['run.id']).toBe('run-sse-1');
      expect(sseSpan.attrs['ui.sse.state']).toBe('closed');
      expect(sseSpan.attrs['ui.sse.reconnects']).toBe(1);
      expect(sseSpan.attrs['run.state']).toBe('completed');
    }
    const malformedLog = records.find((r) => r.signal === 'log' && r.event === 'UI_SSE_MALFORMED_FRAME');
    expect(malformedLog).toBeDefined();

    const actionSpans = records.filter(
      (r): r is Extract<BrowserIngestRecord, { signal: 'trace' }> =>
        r.signal === 'trace' && r.name.startsWith('ui.action.'),
    );
    expect(actionSpans).toHaveLength(1);
    const actionSpan = actionSpans[0]!;
    expect(actionSpan.name).toBe('ui.action.run.conflict_recovery');
    const childActionPost = records.find(
      (r) =>
        r.signal === 'trace' &&
        r.name === 'ui.http.request' &&
        r.attrs['http.request.method'] === 'POST' &&
        r.attrs['http.route'] === '/api/runs/:id/actions' &&
        r.traceId === actionSpan.traceId &&
        r.parentSpanId === actionSpan.spanId,
    );
    expect(childActionPost).toBeDefined();
  } finally {
    await handle.shutdown();
    const stray = getBrowserTelemetry();
    if (stray) await stray.shutdown();
  }
});

it('does not start a second detail poll while a read is still pending', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const delayed = Promise.withResolvers<Response>();
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/pull')) return Response.json({});
    return ++reads === 1 ? Response.json(sampleDetail) : delayed.promise;
  });
  try {
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
    await expect.element(page.getByRole('tab', { name: 'Files' })).toBeVisible();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(reads).toBe(2);
  } finally {
    delayed.resolve(Response.json(sampleDetail));
    vi.useRealTimers();
  }
});
