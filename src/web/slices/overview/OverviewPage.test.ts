import { readOverview } from '../runs/control-room-client.js';
import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import AppShell from '../../routes/Portal.test-helper.svelte';
import type { RunsOverviewDto } from '../../../shared/slices/runs/schemas.js';
import { shellContext } from '../../shell/context.js';
import { createShellPulse } from '../../shell/shell-pulse.svelte.js';
import { pulseFixture } from '../../shell/shell-pulse.test-helper.js';
import OverviewPage from './OverviewPage.svelte';
import '../../portal.css';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
  target.remove();
});

const sampleOverview: RunsOverviewDto = {
  days: 7,
  repositories: [
    { id: 'repo-1', connectionId: 'c1', name: 'contoso/catalog-api', provider: 'github' },
    { id: 'repo-2', connectionId: 'c2', name: 'contoso/web-portal', provider: 'github' },
  ],
  unchecked: [],
  runs: [
    {
      runId: 'run-1', connectionId: 'c1', repoId: 'repo-1', repoName: 'contoso/catalog-api', workItemKey: '42',
      title: 'Fix pagination on large imports', issueUrl: 'https://github.com/contoso/catalog-api/issues/42',
      state: 'awaiting_approval', workMode: 'github_managed', stage: 'approve', attention: null,
      pendingItems: [{
        id: 'plan', kind: 'decision', type: 'plan_approval', label: 'Plan approval', detail: 'Plan v2 · 3 pieces',
        pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:00:00.000Z', actionLabel: 'Review plan', externalUrl: null,
      }],
      pull: { number: 84, url: 'https://github.com/contoso/catalog-api/pull/84', status: 'draft' },
      pieces: [], liveSessions: 0, plannerModel: 'claude-sonnet-5',
      usage: { measured: 3.4, unmeasuredSessions: 0, premiumRequests: 1 },
      hasFailedChecks: false, usedAllReviewRounds: false, planRevisions: 2,
      createdAt: '2026-12-02T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    },
    {
      runId: 'run-2', connectionId: 'c2', repoId: 'repo-2', repoName: 'contoso/web-portal', workItemKey: '77',
      title: 'Keyboard navigation for queue', issueUrl: 'https://github.com/contoso/web-portal/issues/77',
      state: 'working', workMode: 'github_managed', stage: 'build', attention: null, pendingItems: [],
      pull: { number: 82, url: 'https://github.com/contoso/web-portal/pull/82', status: 'draft' },
      pieces: [
        { id: 'p1', ordinal: 1, title: 'Shortcut map', state: 'ready', blocker: null, checks: 'passed', checkCounts: { passed: 4, total: 4 }, round: 1, openFindings: 0 },
        { id: 'p2', ordinal: 2, title: 'Focus ring', state: 'implementing', blocker: null, checks: 'pending', checkCounts: null, round: 0, openFindings: null },
      ],
      liveSessions: 1, plannerModel: 'claude-sonnet-5',
      usage: { measured: 6.2, unmeasuredSessions: 1, premiumRequests: 2 },
      hasFailedChecks: true, usedAllReviewRounds: true, planRevisions: 1,
      createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-03T11:00:00.000Z',
    },
  ],
  summary: {
    runsInFlight: 2, activeSessions: 1, needsYouRuns: 1, needsYouHasDecision: true, oldestWaitAt: '2026-12-03T10:00:00.000Z',
    prsOpened: 2, prsMerged: 1, prsClosedUnmerged: 0,
    credits: { measured: 9.6, unmeasuredSessions: 1, premiumRequests: 3 },
    medianCreditsPerMergedPr: { value: 6.4, sampleSize: 1 },
    dailyCredits: [
      { date: '2026-11-27', credits: 2.1, unmeasuredSessions: 0, partial: false },
      { date: '2026-11-28', credits: 4.5, unmeasuredSessions: 0, partial: false },
      { date: '2026-12-03', credits: 3.0, unmeasuredSessions: 1, partial: true },
    ],
    dailyRunsInFlight: [
      { date: '2026-11-27', count: 1 },
      { date: '2026-12-03', count: 2 },
    ],
    models: [
      { model: 'claude-sonnet-5', role: 'planner', source: 'chosen', credits: 3.4, sessions: 2, unmeasuredSessions: 0 },
      { model: 'gpt-5', role: 'implementer', source: 'provider', credits: 6.2, sessions: 1, unmeasuredSessions: 1 },
    ],
    friction: { usedAllReviewRounds: 1, failedChecks: 1, agentQuestions: 0, planRevisionsRequested: 1, strayChanges: 0, retries: 2 },
  },
};

it('fits a busy decision and its action above the laptop fold and the analytical strip on desktop', async () => {
  await page.viewport(1080, 720);
  const previous = location.href;
  history.replaceState(null, '', '/overview');
  const first = sampleOverview.runs[0]!;
  const other = sampleOverview.runs[1]!;
  const runs = Array.from({ length: 12 }, (_, index) => ({
    ...(index < 5 ? first : other), runId: `run-${index + 1}`, workItemKey: String(42 + index),
  }));
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/build') return Response.json({ revision: null, builtAt: null, runUrl: null });
    if (url.startsWith('/api/runs?')) return Response.json({ ...sampleOverview, runs, summary: {
      ...sampleOverview.summary, runsInFlight: 12, needsYouRuns: 5, prsOpened: 15, prsMerged: 9, prsClosedUnmerged: 1,
    } });
    if (url.startsWith('/api/runs/')) return Response.json({
      run: { runId: url.split('/').at(-1) }, plan: {
        revision: 2, summary: 'Track the next cursor per request and report any timeouts.',
        pieces: ['Validate the cursor', 'Count the imports', 'Test partial responses'].map((title) => ({
          id: title, title, scope: 'Cover duplicate and out-of-order results.',
        })),
      },
    });
    return new Response(null, { status: 401 });
  });
  try {
    instance = mount(AppShell, { target });
    const decision = page.getByRole('region', { name: 'Next decision' });
    await expect.element(decision.getByText('Validate the cursor')).toBeVisible();
    expect(decision.getByRole('link', { name: 'Review plan' }).element().getBoundingClientRect().bottom).toBeLessThanOrEqual(720);
    await expect.element(page.getByRole('region', { name: 'In progress' }).first()).toMatchTextContent('8 of 12');
    await page.viewport(1440, 900);
    await expect.element(page.getByRole('img', { name: 'Closed pull requests: 9 merged, 1 unmerged' })).toBeVisible();
    const usage = page.getByRole('group', { name: /^Weekly usage/ });
    expect(usage.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(900);
    const day = usage.getByRole('link', { name: /2026-12-03/ });
    (day.element() as SVGElement).focus();
    await expect.element(page.getByRole('tooltip')).toMatchTextContent(/3 AI credits.*1 unmeasured session.*partial day/s);
  } finally {
    history.replaceState(null, '', previous);
  }
});

it('shows piece evidence for the next action and opens a waiting provider approval in a new tab', async () => {
  const [waiting, building] = sampleOverview.runs as [RunsOverviewDto['runs'][number], RunsOverviewDto['runs'][number]];
  const action = { ...waiting.pendingItems[0]!, kind: 'action' as const, pieceId: 'p1', pieceOrdinal: 1 };
  const runs = [
    { ...building, pull: null, pieces: [{ ...building.pieces[0]!, state: 'failed', checks: null }], pendingItems: [{
      ...action, id: 'retry', type: 'piece_failed' as const, label: 'Piece failed', actionLabel: 'Review piece', since: '2026-12-02T10:00:00.000Z',
    }] },
    { ...waiting, pendingItems: [{
      ...action, id: 'workflow', type: 'workflow_approval' as const, label: 'Workflow approval', actionLabel: 'Approve on GitHub',
      externalUrl: 'https://github.com/contoso/catalog-api/pull/84/checks',
    }] },
  ] as RunsOverviewDto['runs'];
  vi.stubGlobal('fetch', async () => Response.json({ ...sampleOverview, runs }));
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({}) });
  await expect.element(page.getByRole('heading', { name: 'Next action' })).toBeVisible();
  const evidence = page.getByRole('region', { name: 'Decision evidence' });
  await expect.element(evidence.getByText('failed · No check results')).toBeVisible();
  expect(target.querySelector('.evidence')?.textContent).not.toMatch(/PR #|View PR/);
  const approval = page.getByRole('link', { name: 'Approve on GitHub' });
  await expect.element(approval).toHaveAttribute('href', 'https://github.com/contoso/catalog-api/pull/84/checks');
  await expect.element(approval).toHaveAttribute('target', '_blank');
});

it('distinguishes a zero-credit measurement from a day with no measurement', async () => {
  vi.stubGlobal('fetch', async () => Response.json({
    ...sampleOverview, runs: [], summary: { ...sampleOverview.summary, dailyCredits: [
      { date: '2026-12-02', credits: 0, unmeasuredSessions: 0, partial: false },
      { date: '2026-12-03', credits: null, unmeasuredSessions: 1, partial: true },
    ] },
  }));
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({}) });
  const chart = page.getByRole('group', { name: /2026-12-02 0, 2026-12-03 unmeasured/ });
  await expect.element(chart).toBeVisible();
  expect(chart.element().querySelectorAll('rect')).toHaveLength(0);
  await expect.element(page.getByText(/latest observation\. Last period is partial\./)).toBeVisible();
});

it('keeps the last usable report and retries only that range when a poll and its plan read are unavailable', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    requests.push(url);
    if (url === '/api/runs/run-1' || requests.length === 3) return new Response(null, { status: 503 });
    return Response.json(sampleOverview);
  });
  try {
    instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({ scope: 'repo-1' }) });
    await expect.element(page.getByText(/Revision unavailable/)).toBeVisible();
    await vi.advanceTimersByTimeAsync(30_000);
    const retry = page.getByRole('alert').getByRole('button', { name: 'Retry' });
    await expect.element(retry).toBeVisible();
    await expect.element(page.getByRole('link', { name: 'Review plan', exact: true })).toBeVisible();
    await retry.click();
    await expect.element(retry).not.toBeInTheDocument();
    const report = '/api/runs?range=7d&repoId=repo-1';
    expect(requests).toEqual([report, '/api/runs/run-1', report, report]);
  } finally { vi.useRealTimers(); }
});

it('rejects mismatched plan evidence and shows the actual recovery work when priorities change', async () => {
  const first = sampleOverview.runs[0]!;
  const working = sampleOverview.runs[1]!;
  const stale = Promise.withResolvers<Response>();
  let refreshes = 0;
  let readSignal: AbortSignal | null | undefined;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/runs/run-1') {
      if (++refreshes === 1) {
        readSignal = init?.signal;
        return stale.promise;
      }
      return Response.json({ run: first, plan: { revision: 4, summary: 'Mismatched revision' } });
    }
    if (url.includes('range=30d')) return Response.json({ ...sampleOverview, runs: [
      { ...working, pull: null, attention: { code: 'BUILD_FAILED', note: 'Check the recorded build failure.' },
        pieces: [{ ...working.pieces[1], checks: null }], pendingItems: [{
          ...first.pendingItems[0], kind: 'action', type: 'retry_piece', label: 'Retry', actionLabel: 'Inspect failure',
        }] },
    ] });
    return Response.json(sampleOverview);
  });
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({}) });
  await expect.element(page.getByText('Loading the plan…')).toBeVisible();
  const range = page.getByLabelText('Date range');
  await range.selectOptions('30d');
  const recovery = page.getByRole('region', { name: 'Next action' });
  await expect.element(recovery.getByText('Check the recorded build failure.')).toBeVisible();
  await expect.element(recovery.getByText(/No check results/)).toBeVisible();
  expect(readSignal?.aborted).toBe(true);
  stale.resolve(Response.json({ run: first, plan: { revision: 2, summary: 'Obsolete revision', pieces: [] } }));
  await range.selectOptions('7d');
  await expect.element(page.getByText(/Revision unavailable/)).toBeVisible();
  expect(target.textContent).not.toMatch(/Obsolete revision|Mismatched revision/);
});

it('keeps the first decision above the fold and shows only the selected revision and scoped costs', async () => {
  await page.viewport(1080, 720);
  target.style.width = '838px';
  const first = sampleOverview.runs[0]!;
  const title = 'Coordinate pagination with ' + 'internal-service-'.repeat(8);
  vi.stubGlobal('fetch', async (url: string) => Response.json(url === '/api/runs/run-1'
    ? { run: { runId: 'run-1' }, plan: { revision: 2, summary: 'Validate token lifetime', pieces: [
      { id: 'p', title: 'Bound search', scope: 'Only reads', acceptanceChecks: [] },
    ] } }
    : { ...sampleOverview, runs: [
      { ...first, title, usage: { measured: null, unmeasuredSessions: 1, premiumRequests: null } },
      { ...first, runId: 'other', repoId: 'repo-2' },
    ] }));
  const navigate = vi.fn();
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({ scope: 'repo-1', navigate }) });
  const decision = page.getByRole('region', { name: 'Next decision', exact: true });
  await expect.element(decision.getByText('Validate token lifetime')).toBeVisible();
  await expect.element(decision.getByText('Bound search')).toBeVisible();
  await expect.element(decision.getByText(/Not yet measured/)).toBeVisible();
  await expect.element(page.getByText(/1 more run needs you/)).toBeVisible();
  expect(decision.getByRole('link', { name: 'Review plan' }).element().getBoundingClientRect().bottom).toBeLessThanOrEqual(720);
  expect(decision.getByText(title).element().scrollWidth).toBeLessThanOrEqual(decision.element().clientWidth);
  expect(target.scrollWidth).toBe(target.clientWidth);
  const bar = page.getByRole('link', { name: /2026-12-03.*Open Insights/ });
  await expect.element(bar).toHaveAttribute('href', '/insights?repo=repo-1');
  const modified = new MouseEvent('click', { bubbles: true, ctrlKey: true, cancelable: true });
  const preserveBrowser = (event: MouseEvent) => {
    expect(event.defaultPrevented).toBe(false);
    event.preventDefault();
  };
  target.addEventListener('click', preserveBrowser, { once: true });
  bar.element().dispatchEvent(modified);
  expect(navigate).not.toHaveBeenCalled();
  (bar.element() as SVGElement).focus();
  await userEvent.keyboard('{Enter}');
  expect(navigate).toHaveBeenCalledExactlyOnceWith('/insights?repo=repo-1');
});

it('renders the full control room Overview, stage filtering, CreditsChart table toggle, and date-range reload', async () => {
  const fetchMock = vi.fn(async (url: string) => Response.json(url.includes('range=30d') ? { ...sampleOverview, days: 30, range: '30d' } : sampleOverview));
  const checkAccess = vi.fn(async () => {});
  vi.stubGlobal('fetch', fetchMock);
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({ checkAccess }) });

  await expect.element(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  await expect.element(page.getByText('Fix pagination on large imports').first()).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Review plan' })).toHaveAttribute('href', '/runs/run-1#pending-plan');
  await expect.element(page.getByText('≥ 9.6')).toBeVisible();
  await expect.element(page.getByText('claude-sonnet-5')).toBeVisible();

  // Filter Runs in flight via interactive pipeline stage strip
  await page.getByRole('button', { name: /Build/ }).click();
  await expect.element(page.getByText('Keyboard navigation for queue')).toBeVisible();
  await page.getByRole('button', { name: /All in flight/ }).click();

  // Toggle Credits by day chart to accessible table view
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await expect.element(page.getByText('2026-11-27')).toBeVisible();
  await page.getByRole('button', { name: 'Chart', exact: true }).click();

  // Change date range to 30d
  const thirtyDays = Array.from({ length: 30 }, (_, i) => ({
    date: new Date(Date.parse('2026-11-04T00:00:00Z') + i * 86_400_000).toISOString().slice(0, 10),
    credits: i === 29 ? null : (i % 5) + 1,
    unmeasuredSessions: i === 29 ? 1 : 0,
    partial: i === 29,
  }));
  fetchMock.mockImplementationOnce(async () => Response.json({
    ...sampleOverview,
    days: 30,
    range: '30d',
    runs: [
      {
        ...sampleOverview.runs[0]!,
        pendingItems: [{
          ...sampleOverview.runs[0]!.pendingItems[0]!,
          type: 'question', actionLabel: 'Open in GitHub', externalUrl: 'https://github.com/contoso/catalog-api/pull/84',
        }],
      },
      {
        ...sampleOverview.runs[1]!,
        stage: 'held',
        pieces: [{ ...sampleOverview.runs[1]!.pieces[1]!, state: 'in_review' }],
        pull: null,
      },
      {
        ...sampleOverview.runs[1]!,
        runId: 'resolved', state: 'ready_for_review', stage: 'merge',
        pendingItems: [{
          id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #82',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:30:00.000Z',
          actionLabel: 'Review & merge', externalUrl: null,
        }],
        conflictStage: {
          outcome: 'resolved', attempts: 1, maxAttempts: 3, expectedBaseSha: 'base', expectedHeadSha: 'head',
          startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
        },
      },
    ],
    summary: { ...sampleOverview.summary, dailyCredits: thirtyDays },
  }));
  await page.getByLabelText('Date range').selectOptions('30d');
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/runs?range=30d', expect.any(Object)));
  await expect.element(page.getByRole('link', { name: 'Open in GitHub' })).toBeVisible();
  await expect.element(page.getByText('Ready to merge · Conflicts resolved', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Held/ }).click();
  await page.getByRole('button', { name: /Held/ }).click();
  await page.getByRole('button', { name: /Plan/ }).click();
  await page.getByRole('button', { name: /Plan/ }).click();
  await page.getByRole('button', { name: /Plan/ }).click();
  await expect.element(page.getByText(/No runs in planning right now/)).toBeVisible();
  await page.getByRole('button', { name: 'Show all stages' }).click();
  // Switch back to 7d with an action pending item, unchecked repo, unmeasured model, hourly buckets, and all-reported credits
  const hourlyBuckets = Array.from({ length: 12 }, (_, i) => ({
    date: `${String(i * 2).padStart(2, '0')}:00`,
    credits: i % 3 === 0 ? 1.5 : null,
    unmeasuredSessions: i === 11 ? 1 : 0,
    partial: i === 11,
  }));
  fetchMock.mockImplementationOnce(async () => Response.json({
    ...sampleOverview,
    unchecked: [{ id: 'repo-u', connectionId: 'cu', name: 'contoso/unchecked', provider: 'github' }],
    runs: [{
      ...sampleOverview.runs[0]!,
      state: 'working',
      pieces: [],
      usage: { measured: null, unmeasuredSessions: 1, premiumRequests: null },
      pendingItems: [{
        id: 'rc', kind: 'action', type: 'recheck', label: 'Recovery', detail: 'Mention unconfirmed',
        pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:00:00.000Z', actionLabel: 'Recheck', externalUrl: null,
      }],
    }],
    summary: {
      ...sampleOverview.summary,
      needsYouHasDecision: false,
      dailyCredits: hourlyBuckets,
      credits: { measured: 5.0, unmeasuredSessions: 0, premiumRequests: 1 },
      models: [{ model: 'gpt-5', role: 'implementer', source: 'provider', credits: null, sessions: 1, unmeasuredSessions: 1 }],
    },
  }));
  await page.getByLabelText('Date range').selectOptions('7d');
  await expect.element(page.getByText('all sessions reported')).toBeVisible();
  // Toggle CreditsChart table view with null-credit buckets to verify dash formatting
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await expect.element(page.getByRole('row', { name: /02:00/ })).toMatchTextContent('—');
  await page.getByRole('button', { name: 'Chart', exact: true }).click();
  await page.getByRole('button', { name: 'Check access to contoso/unchecked' }).click();
  await vi.waitFor(() => expect(checkAccess).toHaveBeenCalledWith('cu'));
  // Trigger a refresh failure while data is already on screen to exercise stale error notice and its Retry button
  fetchMock.mockImplementationOnce(async () => new Response(null, { status: 503 }));
  await page.getByLabelText('Date range').selectOptions('1h');
  await expect.element(page.getByRole('alert')).toBeVisible();
  await page.getByRole('alert').getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
});

it('distinguishes configured and unknown resolver models from provider reports', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...sampleOverview,
    summary: {
      ...sampleOverview.summary,
      models: [
        { model: 'configured-model', role: 'resolver', source: 'configured', credits: 1, sessions: 1, unmeasuredSessions: 0 },
        { model: 'unknown-model', role: 'resolver', source: 'unknown', credits: null, sessions: 1, unmeasuredSessions: 1 },
        { model: 'actual-model', role: 'resolver', source: 'provider', credits: 1, sessions: 1, unmeasuredSessions: 0 },
      ],
    },
  })));
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({}) });
  await expect.element(page.getByText('· resolver · configured')).toBeVisible();
  await expect.element(page.getByText('· resolver · source unknown')).toBeVisible();
  await expect.element(page.getByText('· resolver · picked by GitHub')).toBeVisible();
});

it('keeps run decisions primary and appends settled conflict outcomes only to merge readiness', async () => {
  const resolved = {
    outcome: 'resolved' as const, attempts: 1, maxAttempts: 3,
    expectedBaseSha: 'base', expectedHeadSha: 'head',
    startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
  };
  const data: RunsOverviewDto = {
    ...sampleOverview,
    runs: [
      {
        ...sampleOverview.runs[1]!,
        runId: 'ready', state: 'ready_for_review', stage: 'merge', conflictStage: resolved,
        pendingItems: [{
          id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #82',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:30:00.000Z',
          actionLabel: 'Review & merge', externalUrl: null,
        }],
      },
      {
        ...sampleOverview.runs[1]!,
        runId: 'auth', state: 'needs_auth', stage: 'held', conflictStage: resolved,
        attention: { code: 'REAUTH_REQUIRED', note: null },
        pendingItems: [{
          id: 'reconnect', kind: 'action', type: 'reconnect', label: 'Reconnect', detail: 'Access expired',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:30:00.000Z',
          actionLabel: 'Reconnect', externalUrl: null,
        }],
      },
      {
        ...sampleOverview.runs[1]!,
        runId: 'waiting-merge', state: 'waiting_for_merge', stage: 'merge', pendingItems: [],
        conflictStage: {
          outcome: 'skipped', attempts: 0, maxAttempts: 3, expectedBaseSha: null, expectedHeadSha: 'head',
          startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
        },
      },
      {
        ...sampleOverview.runs[1]!,
        runId: 'ready-no-conflict', state: 'ready_for_review', stage: 'merge', pendingItems: [], conflictStage: null,
      },
      {
        ...sampleOverview.runs[1]!,
        runId: 'working-empty', state: 'working', stage: 'build', pendingItems: [], pieces: [],
      },
      {
        ...sampleOverview.runs[1]!,
        runId: 'working-idle', state: 'working', stage: 'build', pendingItems: [],
        pieces: [{ ...sampleOverview.runs[1]!.pieces[0]!, state: 'pending' }],
      },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)));
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({}) });

  await expect.element(page.getByText('Ready to merge · Conflicts resolved', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Reconnect', { exact: true }).first()).toBeVisible();
  await expect.element(page.getByText('Merge needed · Conflicts skipped', { exact: true })).toBeVisible();
  const authRow = [...target.querySelectorAll<HTMLAnchorElement>('a[href="/runs/auth"]')]
    .map((link) => link.closest('tr'))
    .find((row) => row !== null);
  expect(authRow?.textContent).toContain('Reconnect');
  expect(authRow?.textContent).not.toContain('Conflicts resolved');
});

it('counts three decisions on two runs without including actions or stepping to the same run', async () => {
  const first = sampleOverview.runs[0]!;
  const pending = first.pendingItems[0]!;
  const current = { ...first, pendingItems: [pending, { ...pending, id: 'other' }] };
  const next = { ...first, runId: 'next', workItemKey: '86', pendingItems: [pending, { ...pending, kind: 'action', id: 'later' }] };
  vi.stubGlobal('fetch', async () => Response.json({ ...sampleOverview, runs: [current, next] }));
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({}) });
  await expect.element(page.getByText('Run 1 of 2 with decisions')).toBeVisible();
  expect(target.textContent).toContain('3 decisions');
  await expect.element(page.getByRole('link', { name: /Next decision/ })).toHaveAttribute('href', `/runs/next#pending-${first.pendingItems[0]!.id}`);
});

it('qualifies empty headlines and separates live work from period totals with incomplete coverage', async () => {
  const unchecked = ['2', '3'].map((id) => ({ ...sampleOverview.repositories[0]!, id, connectionId: `c${id}`, name: `scope/${id}` }));
  const data = { ...sampleOverview, runs: [], unchecked, repositories: sampleOverview.repositories.slice(0, 1),
    summary: { ...sampleOverview.summary, activeSessions: 0, runsInFlight: 0, needsYouRuns: 0, oldestWaitAt: null } };
  vi.stubGlobal('fetch', async () => Response.json(data));
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({}) });
  const summary = page.getByRole('region', { name: 'Factory summary' });
  await expect.element(summary).toMatchTextContent('Right now');
  expect(target.textContent).not.toMatch(/nothing waiting|nothing needs you|no other requests in this scope|no runs in flight right now/i);
  for (const name of ['Next decision', 'Also needs you', 'In progress']) {
    await expect.element(page.getByRole('region', { name }).first()).toMatchTextContent(/in checked repositories/i);
  }
  data.repositories = [];
  await page.getByLabelText('Date range').selectOptions('30d');
  await expect.element(summary).toMatchTextContent(/Unknown/i);
  expect(summary.element().textContent).toMatch(/Right now.*30 days/i);
  expect([...target.querySelectorAll('.metric-value, .stage-count')].some((el) => el.textContent?.trim() === '0')).toBe(false);
});

it('never substitutes checked global totals when the selected repository is unchecked', async () => {
  const [checked, withheld] = sampleOverview.repositories;
  vi.stubGlobal('fetch', async () => Response.json({ ...sampleOverview, repositories: [checked], unchecked: [withheld] }));
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({ scope: 'repo-2', scopeName: 'web-portal' }) });
  await expect.element(page.getByRole('region', { name: 'Factory summary' })).toMatchTextContent(/Unknown until access is checked/);
  expect(target.querySelector('.stage-count')).toBeNull();
  expect(target.textContent).not.toContain('Fix pagination on large imports');
});

it('shows signed-out panel on 401 and onboarding checklist across partial setup states', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to open your control room')).toBeVisible();
  await unmount(instance);

  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...sampleOverview, runs: [],
    summary: {
      ...sampleOverview.summary, runsInFlight: 0, needsYouRuns: 0, oldestWaitAt: null,
      credits: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
      medianCreditsPerMergedPr: { value: null, sampleSize: 0 }, dailyCredits: [], models: [],
    },
  })));
  instance = mount(OverviewPage, { target, props: { read: readOverview, connectionsCount: 1, copilotCount: 0 }, context: shellContext({}) });
  await expect.element(page.getByText('Connected')).toBeVisible();
  await page.getByRole('button', { name: 'Collapse setup steps' }).click();
  await expect.element(page.getByText('Connected')).not.toBeInTheDocument();
  await page.getByRole('button', { name: /Expand setup steps.*1\/3/ }).click();
  await expect.element(page.getByText('Connected')).toBeVisible();
  await expect.element(page.getByText('nothing waiting')).toBeVisible();
  await expect.element(page.getByText('not measured yet').first()).toBeVisible();
  await expect.element(page.getByText(/Nothing needs you right now/)).toBeVisible();
  await unmount(instance);

  instance = mount(OverviewPage, { target, props: { read: readOverview, connectionsCount: null, copilotCount: 0 }, context: shellContext({}) });
  await expect.element(page.getByText('Connect', { exact: true })).toBeVisible();
  await unmount(instance);

  instance = mount(OverviewPage, { target, props: { read: readOverview, connectionsCount: 0, copilotCount: null }, context: shellContext({}) });
  const setup = page.getByRole('region', { name: 'Finish setting up your factory' });
  await expect.element(setup.getByRole('link', { name: 'Link Copilot' })).toBeVisible();
  await expect.element(setup.getByRole('link', { name: 'Link Copilot' })).toHaveAttribute('href', '/settings/copilot');
  await expect.element(setup.getByRole('link', { name: 'Connect', exact: true })).toHaveAttribute('href', '/settings/repository');
  const root = setup.element();
  expect(root.textContent).toContain('Classic Git');
  expect(root.textContent).toMatch(/Settings › Connections.*GitHub\.com/i);
  expect(root.textContent).toMatch(/trusted repository on the factory host/i);
  expect(root.textContent).toMatch(/Factory-managed only.*separate clone/i);
  expect(root.textContent).toMatch(/local pull request.*no hosted checks/i);
  expect(root.textContent).toMatch(/authorize Copilot separately/i);
  await unmount(instance);

  instance = mount(OverviewPage, { target, props: { read: readOverview, connectionsCount: 0, copilotCount: 1 }, context: shellContext({}) });
  await expect.element(page.getByText('Linked')).toBeVisible();
});

it('surfaces cross-repository needs-you notice when narrowed and retries on server failure', async () => {
  let calls = 0;
  vi.stubGlobal('fetch', vi.fn(async () => ++calls === 1 ? new Response(null, { status: 503 }) : Response.json(sampleOverview)));
  const setScope = vi.fn();
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({ scope: 'repo-2', scopeName: 'contoso/web-portal', setScope }) });
  await expect.element(page.getByText('Overview is unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByText(/1 more run needs you in other repositories/)).toBeVisible();
  await expect.element(page.getByText('Run links unavailable.')).toBeVisible();
  await page.getByRole('button', { name: 'Show all repositories', exact: true }).click();
  expect(setScope).toHaveBeenCalledWith(null);
});

it('inspects waiting work elsewhere without adding it to the Overview stage totals', async () => {
  const pulse = createShellPulse();
  pulse.recordPulse(pulseFixture(sampleOverview));
  const setScope = vi.fn();
  vi.stubGlobal('fetch', async () => Response.json({ ...sampleOverview,
    summary: { ...sampleOverview.summary, runsInFlight: 1, needsYouRuns: 0, needsYouHasDecision: false, oldestWaitAt: null },
  }));
  try {
    instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({ scope: 'repo-2', scopeName: 'web-portal', pulse, setScope }) });
    await page.getByRole('button', { name: 'Elsewhere' }).click();
    await expect.element(page.getByRole('link', { name: /#42.*Fix pagination/ })).toHaveAttribute('href', '/runs/run-1#pending-plan');
    await expect.element(page.getByRole('button', { name: /^All in flight 1/ })).toBeVisible();
    await expect.element(page.getByText('No outstanding requests in this scope.')).toBeVisible();
    expect(setScope).not.toHaveBeenCalled();
    pulse.clearSession();
    await expect.element(page.getByRole('link', { name: /#42.*Fix pagination/ })).not.toBeInTheDocument();
  } finally { pulse.dispose(); }
});

it('renders Active on <deviceName> badges for active mirrored runs in Needs you and Runs in flight', async () => {
  const mirroredOverview: RunsOverviewDto = {
    ...sampleOverview,
    runs: [
      {
        ...sampleOverview.runs[0]!,
        runId: 'run-mirrored-named',
        workItemKey: '101',
        title: 'Mirrored plan awaiting approval',
        ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
      },
      {
        ...sampleOverview.runs[1]!,
        runId: 'run-mirrored-anon',
        workItemKey: '102',
        title: 'Mirrored run working',
        ownership: { syncMode: 'mirrored', deviceId: 'dev-c', deviceName: null, epoch: 1 },
      },
      {
        ...sampleOverview.runs[1]!,
        runId: 'run-owned-local',
        workItemKey: '103',
        title: 'Owned run working',
        ownership: { syncMode: 'owned', deviceId: 'dev-a', deviceName: 'Desktop-A', epoch: 1 },
      },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(mirroredOverview)));
  instance = mount(OverviewPage, { target, props: { read: readOverview }, context: shellContext({}) });

  await expect.element(page.getByText('Active on Work-Laptop', { exact: true }).first()).toBeVisible();
  await expect.element(page.getByText('Active on another device', { exact: true })).toBeVisible();

  const needsRow = target.querySelector('.queue-row');
  expect(needsRow?.textContent).toContain('Active on Work-Laptop');

  const inFlightRows = [...target.querySelectorAll('.runs-table tbody tr')];
  expect(inFlightRows.find((row) => row.textContent?.includes('Mirrored plan awaiting approval'))?.textContent)
    .toContain('Active on Work-Laptop');
  expect(inFlightRows.find((row) => row.textContent?.includes('Mirrored run working'))?.textContent)
    .toContain('Active on another device');
  expect(inFlightRows.find((row) => row.textContent?.includes('Owned run working'))?.textContent)
    .not.toContain('Active on');
});
