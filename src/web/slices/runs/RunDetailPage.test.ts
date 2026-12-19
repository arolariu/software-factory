import { readDetailPage } from './page-reads.js';
import { mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { RunDetailDto } from '../../../shared/slices/runs/schemas.js';
import type { BrowserIngestRecord, TelemetryConfigResponse } from '../../../shared/core/telemetry-schemas.js';
import { DISPLAY_KEYS } from '../../shell/constants.js';
import { createDrafts, shellContext } from '../../shell/context.js';
import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
import { createNavigation } from '../../shell/routing/navigation.test-helper.js';
import { createShellPulse } from '../../shell/shell-pulse.svelte.js';
import { pulseFixture } from '../../shell/shell-pulse.test-helper.js';
import { preferences } from '../../shell/ui/preferences.svelte.js';
import { getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import { openRunActivityStream } from './activity-client.js';
import RunView from './components/RunView.svelte';
import type { RunDetail } from './control-room-client.js';
import RunDetailPage from './RunDetailPage.svelte';
import '../../portal.css';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;
const originalUrl = location.href;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  history.replaceState(null, '', originalUrl);
  preferences.setRunFiles({ diff: true, numbers: true, wrap: false, flat: false });
  preferences.setMergeMethod('r1', 'squash');
  localStorage.removeItem(DISPLAY_KEYS.files);
  localStorage.removeItem(DISPLAY_KEYS.merge);
  target.remove();
});

const ok = { available: true as const };
const off = { available: false as const, reasonCode: 'ACTION_UNAVAILABLE' };

const sampleDetail: RunDetail = {
  run: {
    runId: 'run-43', workItemKey: '43', title: 'Retry stalled imports',
    issueUrl: 'https://github.com/contoso/catalog-api/issues/43',
    state: 'awaiting_approval', workMode: 'github_managed', pieceCounts: { ready: 1, implementing: 1 },
    liveSessions: 1, usage: { measured: 9.8, unmeasuredSessions: 1 }, updatedAt: '2026-12-03T12:00:00.000Z',
  },
  pull: { number: 84, url: 'https://github.com/contoso/catalog-api/pull/84' },
  meta: {
    connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api', startedBy: 'alice',
    createdAt: '2026-12-03T10:00:00.000Z',
  },
  planner: { model: 'claude-sonnet-5', reasoningEffort: 'medium' },
  implementer: { model: 'gpt-5', reasoningEffort: null },
  reviewer: { model: 'claude-sonnet-5', reasoningEffort: null, sameFamily: true },
  conflictStage: null,
  attention: null,
  pendingItems: [{
    id: 'plan', kind: 'decision', type: 'plan_approval', label: 'Plan approval',
    detail: 'Plan v2 · 2 pieces', pieceId: null, pieceOrdinal: null,
    since: '2026-12-03T11:30:00.000Z', actionLabel: 'Review plan', externalUrl: null,
  }],
  plan: {
    revision: 2, summary: 'Split retry scheduler and telemetry.',
    pieces: [
      { id: 'p1', title: 'Stable retry scheduling', scope: 'scheduler loop', acceptanceChecks: ['handles backoff'], dependsOn: [] },
      { id: 'p2', title: 'Timeout telemetry', scope: 'metrics export', acceptanceChecks: ['logs latency'], dependsOn: ['p1'] },
    ],
    decision: null, feedback: null,
    documents: {
      headSha: 'a41c9e2123456',
      plan: 'https://github.com/contoso/catalog-api/blob/a41c9e2/docs/plans/issue-43/plan.md',
      adr: 'https://github.com/contoso/catalog-api/blob/a41c9e2/docs/plans/issue-43/adr.md',
    },
    outsideFiles: 1,
  },
  previousPlan: null,
  revisions: [
    {
      revision: 1, summary: 'Initial plan.',
      pieces: [{ id: 'p1', title: 'Retry scheduling', scope: 'old scope', acceptanceChecks: [], dependsOn: [] }],
      decision: 'request_changes', feedback: 'Add telemetry piece', documents: null, outsideFiles: null,
      decidedAt: '2026-12-03T10:45:00.000Z', createdAt: '2026-12-03T10:15:00.000Z',
    },
    {
      revision: 2, summary: 'Split retry scheduler and telemetry.',
      pieces: [
        { id: 'p1', title: 'Stable retry scheduling', scope: 'scheduler loop', acceptanceChecks: ['handles backoff'], dependsOn: [] },
        { id: 'p2', title: 'Timeout telemetry', scope: 'metrics export', acceptanceChecks: ['logs latency'], dependsOn: ['p1'] },
      ],
      decision: null, feedback: null,
      documents: {
        headSha: 'a41c9e2123456',
        plan: 'https://github.com/contoso/catalog-api/blob/a41c9e2/docs/plans/issue-43/plan.md',
        adr: 'https://github.com/contoso/catalog-api/blob/a41c9e2/docs/plans/issue-43/adr.md',
      },
      outsideFiles: 1,
      decidedAt: null, createdAt: '2026-12-03T11:30:00.000Z',
    },
  ],
  revisionsLeft: 1,
  pieces: [
    {
      id: 'p1', ordinal: 1, title: 'Stable retry scheduling', state: 'ready', blocker: null, dependsOn: [],
      label: null, issue: null, pr: null, checks: 'passed', checkCounts: { passed: 6, total: 6 },
      round: 1, openFindings: 0,
      review: { verdict: 'approve', findings: [{ severity: 'low', path: 'src/retry.ts', line: 12, summary: 'Clean helper' }] },
      blockerNote: null, note: 'The plan documents changed after approval.', previousPrs: [],
      actions: { retryPiece: off, retryReview: off },
    },
    {
      id: 'p2', ordinal: 2, title: 'Timeout telemetry', state: 'failed', blocker: 'implementer_failed', dependsOn: ['p1'],
      label: 'The implementer failed', issue: null, pr: null, checks: 'failed', checkCounts: { passed: 3, total: 4 },
      round: 1, openFindings: 1, review: null, blockerNote: 'Session timed out', note: null, previousPrs: [],
      actions: { retryPiece: ok, retryReview: off },
    },
  ],
  sessions: [
    {
      id: 's1', role: 'planner', pieceId: null, model: 'claude-sonnet-5', state: 'completed',
      observedAt: '2026-12-03T11:30:00.000Z', url: 'https://github.com/contoso/catalog-api/tasks/1',
      usage: { source: 'tasks_api', aiCredits: 1.2, premiumRequests: 1 },
    },
    {
      id: 's2', role: 'implementer', pieceId: 'p1', model: 'gpt-5', state: 'in_progress',
      observedAt: '2026-12-03T11:55:00.000Z', url: null, usage: null,
    },
  ],
  actions: { approve: ok, requestChanges: ok, reject: ok, retryPlanning: off, recheck: off, stop: ok },
  activity: [
    { at: '2026-12-03T11:55:00.000Z', kind: 'state', label: 'Working', pieceId: 'p1' },
    { at: '2026-12-03T11:30:00.000Z', kind: 'note', label: 'Plan v2 ready', pieceId: null },
  ],
  observedAt: '2026-12-03T11:55:00.000Z',
};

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

function actionableDetail(): RunDetail {
  const plan = sampleDetail.pendingItems![0]!;
  const action = { ...plan, kind: 'action' as const };
  return {
    ...sampleDetail,
    actions: { ...sampleDetail.actions, retryPlanning: ok, recheck: ok, retryVisualEvidence: ok },
    pieces: [
      { ...sampleDetail.pieces[0]!, actions: { retryPiece: off, retryReview: ok } },
      { ...sampleDetail.pieces[1]!, actions: { retryPiece: ok, retryReview: off, skipPiece: ok } },
    ],
    pendingItems: [
      plan, { ...action, id: 'planning', type: 'retry_planning' }, { ...action, id: 'visual-evidence', type: 'recheck' },
      { ...action, id: 'retry', type: 'retry_piece', pieceId: 'p2', pieceOrdinal: 2 },
      { ...action, id: 'review', type: 'retry_review', pieceId: 'p1', pieceOrdinal: 1 },
    ],
  };
}

it.each(['scope', 'access'])('disables retained run actions during and after failed %s revalidation', async (change) => {
  const scope = fromStore(writable<string | null>(null)), access = fromStore(writable(0));
  const context = shellContext({});
  Object.defineProperties([...context.values()][0], {
    scope: { get: () => scope.current }, accessVersion: { get: () => access.current },
  });
  const refresh = Promise.withResolvers<Response>();
  let reads = 0;
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' || url.endsWith('/csrf')) writes.push(url);
    if (url.endsWith('/pull')) return Response.json({});
    return ++reads === 2 ? refresh.promise : Response.json(actionableDetail());
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await expect.element(button('Approve plan')).toBeEnabled();
  if (change === 'scope') scope.current = 'r1';
  else access.current++;
  await expect.poll(() => reads).toBe(2);
  for (const name of ['Approve plan', 'Request changes…', 'Reject plan', 'Retry planning', 'Retry review', 'Retry piece',
    'Retry with Copilot', 'Recheck', 'Skip piece', 'Stop run']) await expect.element(button(name)).toBeDisabled();
  refresh.resolve(new Response(null, { status: 503 }));
  await page.getByRole('tab', { name: 'Pieces' }).click();
  const pieces = page.getByRole('region', { name: 'Run pieces' });
  for (const name of ['Retry piece', 'Retry review', 'Skip']) {
    await expect.element(pieces.getByRole('button', { name, exact: true })).toBeDisabled();
  }
  target.querySelector<HTMLFormElement>('#pending-retry form')!.requestSubmit();
  await new Promise(requestAnimationFrame);
  expect(writes).toEqual([]);
  await button('Check GitHub status').click();
  await expect.element(button('Approve plan')).toBeEnabled();
  expect(writes).toEqual([]);
});

it.each([
  'Approve plan', 'Confirm reject', 'Send revision request', 'Retry planning', 'Retry with Copilot',
  'Recheck', 'Retry piece', 'Retry review', 'Confirm skip', 'Stop run', 'Unchanged plan',
])('rechecks the reviewed target of %s after the CSRF read', async (name) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const csrf = Promise.withResolvers<Response>(), requested = Promise.withResolvers<void>();
  const writes: string[] = [];
  let next = actionableDetail();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) { requested.resolve(); return csrf.promise; }
    if (url.endsWith('/pull')) return Response.json({});
    if (init?.method === 'POST') { writes.push(url); return Response.json({ operationId: 'accepted' }); }
    return Response.json(next);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  const button = (label: string) => page.getByRole('button', { name: label, exact: true });
  if (name === 'Confirm reject') await button('Reject plan').click();
  if (name === 'Confirm skip') await button('Skip piece').click();
  if (name === 'Send revision request') {
    await button('Request changes…').click();
    await page.getByLabelText('What should the planner change?').fill('Clarify the steps');
  }
  if (name === 'Stop run') {
    await button(name).click();
    await page.getByRole('alertdialog').getByRole('button', { name }).click();
  } else await button(name === 'Unchanged plan' ? 'Approve plan' : name).click();
  await requested.promise;
  next = { ...actionableDetail(), run: { ...sampleDetail.run, title: 'Refreshed attempt' } };
  switch (name) {
    case 'Approve plan': next.plan = { ...next.plan!, revision: 3 }; break;
    case 'Confirm reject': next.actions.reject = off; break;
    case 'Send revision request': next.actions.requestChanges = off; break;
    case 'Retry planning': next.pendingItems = next.pendingItems!.filter((item) => item.type !== 'retry_planning'); break;
    case 'Retry with Copilot': next.actions.retryVisualEvidence = off; break;
    case 'Recheck': next.actions.recheck = off; break;
    case 'Retry piece': next.pieces[1]!.round++; break;
    case 'Retry review': next.pieces[0]!.actions.retryReview = off; break;
    case 'Confirm skip': next.pieces[1]!.actions.skipPiece = off; break;
    case 'Stop run': next.ownership = { syncMode: 'mirrored', deviceId: 'other', deviceName: 'Other device', epoch: 2 }; break;
  }
  await vi.advanceTimersByTimeAsync(8_500);
  await expect.element(page.getByRole('heading', { name: /Refreshed attempt/ })).toBeVisible();
  csrf.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(button('Check GitHub status')).toBeEnabled();
  expect(writes).toEqual(name === 'Unchanged plan' ? ['/api/runs/run-43/plan-decisions'] : []);
  if (name !== 'Unchanged plan') await expect.element(page.getByRole('alert')).toMatchTextContent(/not sent/i);
});

it.each(['new scope', 'failed refresh', 'retired connection'])('does not carry approval through a %s during CSRF', async (change) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const scope = fromStore(writable<string | null>(null)), drafts = createDrafts();
  const context = shellContext({ drafts });
  Object.defineProperty([...context.values()][0], 'scope', { get: () => scope.current });
  const csrf = Promise.withResolvers<Response>(), requested = Promise.withResolvers<void>();
  const writes: string[] = [];
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) { requested.resolve(); return csrf.promise; }
    if (url.endsWith('/pull')) return Response.json({});
    if (init?.method === 'POST') writes.push(url);
    if (++reads > 1 && change === 'failed refresh') return new Response(null, { status: 503 });
    return Response.json(sampleDetail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context });
  await page.getByRole('button', { name: 'Approve plan' }).click();
  await requested.promise;
  if (change === 'retired connection') drafts.retireConnection('c1');
  else if (change === 'new scope') scope.current = 'r1';
  else await vi.advanceTimersByTimeAsync(8_000);
  if (change !== 'retired connection') await expect.poll(() => reads).toBe(2);
  csrf.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(page.getByRole('alert')).toMatchTextContent(/not sent/i);
  expect(writes).toEqual([]);
});

it('expires open reject, skip and stop confirmations when a poll replaces their targets', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const detail = actionableDetail();
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/pull') ? {} : detail));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Reject plan').click();
  await expect.element(button('Confirm reject')).toBeVisible();
  detail.plan = { ...detail.plan!, revision: 3 };
  await vi.advanceTimersByTimeAsync(8_000);
  await expect.element(button('Confirm reject')).not.toBeInTheDocument();
  await button('Skip piece').click();
  await expect.element(button('Confirm skip')).toBeVisible();
  detail.pieces[1]!.round++;
  await vi.advanceTimersByTimeAsync(8_000);
  await expect.element(button('Confirm skip')).not.toBeInTheDocument();
  await button('Stop run').click();
  await expect.element(page.getByRole('alertdialog')).toBeVisible();
  detail.ownership = { syncMode: 'owned', deviceId: 'local', deviceName: 'Local', epoch: 3 };
  await vi.advanceTimersByTimeAsync(8_000);
  await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
});

it.each(['new attempt', 'unverified access'])('does not send pending conflict guidance during CSRF after %s', async (change) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const csrf = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const writes: string[] = [];
  let attempt = 1;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) { started.resolve(); return csrf.promise; }
    if (url.endsWith('/pull')) return Response.json({});
    if (init?.method === 'POST') { writes.push(url); return Response.json({ operationId: 'op' }, { status: 202 }); }
    if (attempt > 1 && change === 'unverified access') return new Response(null, { status: 503 });
    return Response.json({ ...sampleDetail, run: { ...sampleDetail.run, state: 'needs_attention' },
      attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Checks failed.' }, pendingItems: [],
      actions: { ...sampleDetail.actions, retryConflicts: ok }, conflictAttempts: [
        { attempt, trigger: 'owner', mergerModel: 'test', state: 'completed', outcome: 'failed', expectedBaseSha: 'base', expectedHeadSha: 'head' },
      ] });
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Re-launch with instructions' }).click();
  const field = page.getByLabelText(/Additional context for Copilot/);
  await field.fill('For the first attempt');
  await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
  await started.promise;
  attempt++;
  await vi.advanceTimersByTimeAsync(8_500);
  if (change === 'new attempt') await expect.element(page.getByText(/Attempt 2 · Owner re-launch/)).toBeVisible();
  csrf.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(page.getByRole('button', { name: 'Check GitHub status' })).toBeEnabled();
  expect(writes).toEqual([]);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/conflict.*not sent/i);
  await expect.element(field).toHaveValue(change === 'new attempt' ? '' : 'For the first attempt');
  if (change === 'unverified access') {
    expect(target.textContent).not.toContain('The re-launch was not confirmed');
    await expect.element(page.getByRole('button', { name: 'Re-launch conflict resolution' })).toBeDisabled();
  }
});

it('does not announce a late accepted retry as belonging to a newer attempt', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const response = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let attempt = 1;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/pull')) return Response.json({});
    if (init?.method === 'POST') { started.resolve(); return response.promise; }
    return Response.json({ ...sampleDetail, run: { ...sampleDetail.run, state: 'needs_attention' },
      attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Check failed' }, actions: { ...sampleDetail.actions, retryConflicts: ok },
      conflictAttempts: [{ attempt, trigger: 'automatic', state: 'completed', outcome: 'failed', mergerModel: 'test' }] });
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Re-launch with instructions' }).click();
  await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
  await started.promise;
  attempt++;
  await vi.advanceTimersByTimeAsync(8_500);
  await expect.element(page.getByText(/Attempt 2 · Automatic/)).toBeVisible();
  response.resolve(Response.json({ operationId: 'prior' }, { status: 202 }));
  await expect.element(page.getByText(/conflict attempt changed/i)).toBeVisible();
  expect(target.textContent).not.toContain('Re-launching conflict resolution.');
});

it('submits guided conflict re-launches and disables the form while the request is pending', async () => {
  const posts: { url: string; body: unknown }[] = [];
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const detail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention' },
    attention: { code: 'CONFLICT_RESOLUTION_FAILED', note: 'Resolver failed.' },
    pendingItems: [],
    actions: { ...sampleDetail.actions, retryConflicts: ok },
    conflictAttempts: [{
      attempt: 1, trigger: 'owner', guidance: 'Earlier guidance', mergerModel: 'merger', observedModel: null,
      expectedBaseSha: 'base', expectedHeadSha: 'head', state: 'completed', outcome: 'failed',
      problemCode: 'CONFLICT_RESOLUTION_FAILED', problemNote: 'Resolver failed.',
      createdAt: '2026-12-03T11:00:00.000Z', updatedAt: '2026-12-03T11:00:00.000Z',
    }],
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      await held;
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Instructions: Earlier guidance')).toBeVisible();
  await page.getByRole('button', { name: 'Re-launch with instructions' }).click();
  await page.getByLabelText(/Additional context for Copilot/).fill('  Keep the published commits.  ');
  await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  await expect.element(page.getByRole('button', { name: 'Re-launch conflict resolution' })).toBeDisabled();
  await expect.element(page.getByLabelText(/Additional context for Copilot/)).toBeDisabled();
  expect(posts[0]).toEqual({
    url: '/api/runs/run-43/actions',
    body: { requestId: expect.any(String), action: 'retry_conflicts', guidance: 'Keep the published commits.' },
  });
  release?.();
  await expect.element(page.getByText('Re-launching conflict resolution.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Re-launch with instructions' })).toBeEnabled();
});

it('holds conflict re-launch through delayed and failed refreshes and hides conflict recheck', async () => {
  let release: (response: Response) => void = () => {};
  const delayed = new Promise<Response>((resolve) => { release = resolve; });
  let reads = 0;
  const posts: string[] = [];
  const reportFreshness = vi.fn();
  const detail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention' },
    attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Checks failed.' },
    actions: { ...sampleDetail.actions, retryConflicts: ok, recheck: ok },
    pendingItems: [{
      id: 'conflict-recheck', kind: 'action', type: 'recheck', label: 'Conflict resolution needs attention',
      detail: 'Checks failed.', pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z',
      actionLabel: 'Recheck', externalUrl: null,
    }],
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json({});
    if (init?.method === 'POST') {
      posts.push(url);
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    if (++reads === 2) return delayed;
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({ reportFreshness }) });
  await expect.element(page.getByRole('button', { name: 'Re-launch with instructions' })).toBeVisible();
  expect(target.textContent).not.toContain('Recheck');
  await page.getByRole('button', { name: 'Re-launch with instructions' }).click();
  await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
  await vi.waitFor(() => expect(reads).toBe(2));
  await expect.element(page.getByRole('button', { name: 'Re-launch with instructions' })).toBeDisabled();
  release(new Response(null, { status: 500 }));
  await vi.waitFor(() => expect(reportFreshness).toHaveBeenCalledWith(expect.objectContaining({ kind: 'stale' })));
  expect(posts).toEqual(['/api/runs/run-43/actions']);
  await expect.element(page.getByRole('button', { name: 'Re-launch with instructions' })).toBeDisabled();
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByRole('button', { name: 'Re-launch with instructions' })).toBeEnabled();
});

it('rewrites generic conflict recheck copy when conflict recovery replaces recheck', async () => {
  const detail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention' },
    attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Checks failed.' },
    actions: { ...sampleDetail.actions, retryConflicts: ok, recheck: ok },
    pendingItems: [{
      id: 'conflict-recheck', kind: 'action', type: 'recheck', label: 'Conflict resolution needs attention',
      detail: 'Check the pull request on GitHub, then recheck.', pieceId: null, pieceOrdinal: null,
      since: '2026-12-03T12:00:00.000Z', actionLabel: 'Recheck', externalUrl: null,
    }],
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/runs/run-43/pull') return Response.json({});
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Check the pull request on GitHub. ·')).toBeVisible();
  expect(target.textContent).not.toContain('then recheck');
});

it('restores unsent conflict instructions for the same attempt only and protects a lost receipt on remount', async () => {
  const detail: RunDetail = {
    ...sampleDetail, run: { ...sampleDetail.run, state: 'needs_attention' },
    attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Check failed' }, pendingItems: [],
    actions: { ...sampleDetail.actions, retryConflicts: ok },
    conflictAttempts: [{ attempt: 1, trigger: 'owner', guidance: null, mergerModel: 'test', observedModel: null,
      expectedBaseSha: 'base', expectedHeadSha: 'head', state: 'completed', outcome: 'failed',
      problemCode: null, problemNote: null, createdAt: sampleDetail.run.updatedAt, updatedAt: sampleDetail.run.updatedAt }],
  };
  const drafts = createDrafts();
  let discard: (() => void) | undefined, unsafe: () => string | boolean = () => false;
  const context = shellContext({ drafts, guardLeave(check, close) { unsafe = check; discard = close; return () => {}; } });
  const writes: { requestId: string; guidance: string }[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'test' });
    if (url.endsWith('/pull')) return Response.json({});
    if (init?.method === 'POST') {
      writes.push(JSON.parse(String(init.body)));
      throw new TypeError('No reply');
    }
    return Response.json(detail);
  });
  const show = () => mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context });
  const launch = page.getByRole('button', { name: 'Re-launch with instructions' });
  const retry = page.getByRole('button', { name: 'Re-launch conflict resolution' });
  const field = page.getByLabelText('Additional context for Copilot (optional)');
  instance = show();
  await launch.click();
  await field.fill('Keep the import');
  expect(unsafe()).toBeTruthy();
  expect(drafts.areas()).toContain('Runs');
  await unmount(instance);
  instance = show();
  await expect.element(field).toHaveValue('Keep the import');
  await retry.click();
  await expect.element(page.getByText(/request wasn't confirmed/)).toBeVisible();
  expect(unsafe()).toMatch(/unconfirmed conflict request/);
  discard!();
  await unmount(instance);
  instance = show();
  await expect.element(field).toBeDisabled();
  await expect.element(field).toHaveValue('Keep the import');
  await retry.click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]!.requestId).toBe(writes[0]!.requestId);
  expect(writes[1]!.guidance).toBe(writes[0]!.guidance);
  await unmount(instance);
  detail.conflictAttempts![0]!.attempt = 2;
  instance = show();
  await launch.click();
  await expect.element(field).toHaveValue('');
  expect(drafts.hasAny()).toBe(false);
  await field.fill('New attempt');
  await unmount(instance);
  drafts.retireConnection('c1');
  instance = show();
  await launch.click();
  await expect.element(field).toHaveValue('');
});

it('replays an unconfirmed conflict request with the same guidance and request id', async () => {
  const detail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention' },
    attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Checks failed.' },
    pendingItems: [],
    actions: { ...sampleDetail.actions, retryConflicts: ok },
  };
  const posts: unknown[] = [];
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json({});
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      if (posts.length === 1) throw new TypeError('Lost response');
      if (posts.length === 2) return Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 400 });
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    if (++reads === 2) return new Response(null, { status: 500 });
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Re-launch with instructions' }).click();
  await page.getByLabelText('Additional context for Copilot (optional)').fill('Keep both changes.');
  await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
  await expect.element(page.getByText('The re-launch was not confirmed. Retry the same request before starting another.')).toBeVisible();
  await expect.element(page.getByLabelText('Additional context for Copilot (optional)')).toBeDisabled();
  await expect.element(page.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1]).toEqual(posts[0]);
  await expect.element(page.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
  await vi.waitFor(() => expect(posts).toHaveLength(3));
  expect(posts[2]).toEqual(posts[0]);
  await expect.element(page.getByRole('button', { name: 'Re-launch with instructions' })).toBeDisabled();
});

it('offers recheck for an invalid pull head', async () => {
  const detail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention' },
    attention: { code: 'PULL_HEAD_INVALID', note: 'Invalid head.' },
    actions: { ...sampleDetail.actions, recheck: ok, retryConflicts: off },
    pendingItems: [{
      id: 'conflict-recheck', kind: 'action', type: 'recheck', label: 'Conflict resolution needs attention',
      detail: 'Invalid head.', pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z',
      actionLabel: 'Recheck', externalUrl: null,
    }],
  };
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json({});
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Recheck' }).click();
  await vi.waitFor(() => expect(posts).toEqual([{ requestId: expect.any(String), action: 'recheck' }]));
  expect(target.textContent).not.toContain('Re-launch with instructions');
});

it('shows Visual evidence needed with Recheck and Retry with Copilot buttons', async () => {
  const detail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention' },
    attention: { code: 'VISUAL_EVIDENCE_INVALID', note: 'Frontend work must include a "## Before and after" section.' },
    actions: { ...sampleDetail.actions, recheck: ok, retryVisualEvidence: ok },
    pendingItems: [{
      id: 'visual-evidence', kind: 'action', type: 'recheck', label: 'Visual evidence needed',
      detail: 'Frontend work must include a "## Before and after" section.', pieceId: null, pieceOrdinal: null,
      since: '2026-12-03T12:00:00.000Z', actionLabel: 'Recheck', externalUrl: null,
    }],
  };
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json({});
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ operationId: 'op-ve' }, { status: 202 });
    }
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Visual evidence needed')).toBeVisible();
  expect(target.textContent).not.toContain('reason not recognized');
  await expect.element(page.getByRole('button', { name: 'Recheck' })).toBeVisible();
  await page.getByRole('button', { name: 'Retry with Copilot' }).click();
  await vi.waitFor(() => expect(posts).toEqual([{ requestId: expect.any(String), action: 'retry_visual_evidence' }]));
  await expect.element(page.getByText('Requesting Copilot to add visual evidence.')).toBeVisible();
});

it('allows editing again after a confirmed conflict retry rejection', async () => {
  const detail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention' },
    attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Checks failed.' },
    pendingItems: [],
    actions: { ...sampleDetail.actions, retryConflicts: ok },
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json({});
    if (init?.method === 'POST') return Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 400 });
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Re-launch with instructions' }).click();
  await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
  await expect.element(page.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByRole('button', { name: 'Re-launch with instructions' })).toBeEnabled();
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

it('wraps long paths in plan feedback at 320 px without changing copyable whitespace', async () => {
  const feedback = `Review\n  topic/${'long-branch'.repeat(38)}`;
  const data = structuredClone(sampleDetail);
  data.revisions![0]!.feedback = feedback;
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/pull') ? {} : data));
  await page.viewport(320, 720);
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Plan' }).click();
  const panel = target.querySelector('.feedback-quote')!;
  expect(panel.textContent).toContain(feedback);
  expect(getComputedStyle(panel).whiteSpace).toBe('pre-wrap');
  expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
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

it('opens the recorded request beside the adjacent diff when a revision retires unsent feedback', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const initial = { ...sampleDetail, plan: { ...sampleDetail.plan!, revision: 1 }, revisions: [] };
  let refreshed = false, polling = false;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/pull')) return Response.json({});
    if (polling) return Response.json({ ...sampleDetail, run: { ...sampleDetail.run, title: 'Polled revision' } });
    return Response.json(refreshed ? sampleDetail : initial);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Request changes…' }).click();
  await page.getByLabelText('What should the planner change?').fill('Unsent draft');
  refreshed = true;
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByLabelText('What should the planner change?')).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Compare v1 and v2' }).click();
  const review = page.getByRole('region', { name: 'Review v1 and v2' });
  await expect.element(review).toMatchTextContent(sampleDetail.revisions![0]!.feedback!);
  await expect.element(review.getByRole('region', { name: 'Plan revision changes' })).toBeVisible();
  expect(target.textContent).not.toContain('Unsent draft');
  const hide = page.getByRole('button', { name: 'Hide detailed diff from v1' });
  await expect.element(hide).toHaveFocus();
  await hide.click();
  await page.getByRole('button', { name: 'Compare v1 and v2' }).click();
  await expect.element(hide).toHaveFocus();
  await hide.click();
  await page.getByRole('button', { name: 'Request changes…' }).click();
  const feedback = page.getByLabelText('What should the planner change?');
  await feedback.fill('Next revision');
  polling = true;
  await vi.advanceTimersByTimeAsync(8_500);
  await expect.element(page.getByRole('heading', { name: /Polled revision/ })).toBeVisible();
  await expect.element(feedback).toHaveFocus();
  await expect.element(review).not.toBeInTheDocument();
  await page.getByRole('tab', { name: 'Overview' }).click();
  const plan = page.getByRole('tab', { name: 'Plan' });
  await plan.click();
  await expect.element(plan).toHaveFocus();
  await expect.element(review).not.toBeInTheDocument();
});

it('keeps a manually expanded plan comparison open across fresh copies of the same revisions', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let polling = false;
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/pull') ? Response.json({}) :
    Response.json(polling ? { ...sampleDetail, run: { ...sampleDetail.run, title: 'Refreshed plan' } } : sampleDetail));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Plan' }).click();
  await page.getByRole('button', { name: 'Show detailed diff from v1' }).click();
  polling = true;
  await vi.advanceTimersByTimeAsync(8_500);
  await expect.element(page.getByRole('heading', { name: /Refreshed plan/ })).toBeVisible();
  await expect.element(page.getByRole('region', { name: 'Review v1 and v2' })).toBeVisible();
});

it('shows dependency-only edits in the detailed plan diff, including reordered references', async () => {
  const revision = sampleDetail.revisions![1]!;
  const last = { id: 'p3', title: 'Publish metrics', scope: 'dashboard', acceptanceChecks: [], dependsOn: ['p1', 'p2'] };
  const older = { ...revision, revision: 1, pieces: [...revision.pieces, last] };
  const current = { ...revision, pieces: [
    revision.pieces[0]!, { ...revision.pieces[1]!, dependsOn: [] }, { ...last, dependsOn: ['p2', 'p1'] },
  ] };
  const detail = { ...sampleDetail, pull: null, plan: current, revisions: [older, current] };
  vi.stubGlobal('fetch', async () => Response.json(detail));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Plan' }).click();
  await page.getByRole('button', { name: 'Show detailed diff from v1' }).click();
  const diff = page.getByRole('region', { name: 'Plan revision changes' });
  await expect.element(diff.getByText('- Depends on: p1', { exact: true })).toBeVisible();
  await expect.element(diff.getByText('- Depends on: p1, p2')).toBeVisible();
  await expect.element(diff.getByText('+ Depends on: p2, p1')).toBeVisible();
});

it('keeps feedback written before owner discovery and drops it only after a confirmed departure', async () => {
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/pull') ? {} : sampleDetail));
  const owner = fromStore(writable(false));
  const drafts = createDrafts(() => owner.current);
  const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const nav = createNavigation(confirm);
  const context = shellContext({ drafts, guardLeave: nav.guardLeave });
  const show = () => mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context });
  try {
    instance = show();
    await page.getByRole('button', { name: 'Request changes…' }).click();
    const field = page.getByLabelText('What should the planner change?');
    await field.fill('Include the acceptance checks');
    expect(drafts.hasAny()).toBe(false);
    owner.current = true;
    await vi.waitFor(() => expect(drafts.hasAny()).toBe(true));
    expect(drafts.areas()).toEqual(['Runs']);
    await expect.element(field).toHaveValue('Include the acceptance checks');
    await nav.go('/runs');
    expect(drafts.hasAny()).toBe(true);
    await nav.go('/runs');
    expect(nav.url.pathname).toBe('/runs');
    await unmount(instance);
    instance = show();
    await expect.element(page.getByRole('button', { name: 'Request changes…' })).toBeVisible();
    expect(drafts.hasAny()).toBe(false);
    expect(drafts.areas()).toEqual([]);
  } finally { nav.dispose(); }
});

it.each(['resolved', 'revised'])('releases a parked decision when a refreshed run is %s', async (change) => {
  let current = sampleDetail;
  const drafts = createDrafts();
  let unsafe: () => boolean | string = () => false;
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/pull') ? {} : current));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({
    drafts, guardLeave(guard) { unsafe = guard; return () => {}; },
  }) });
  await page.getByRole('button', { name: 'Request changes…' }).click();
  await page.getByLabelText('What should the planner change?').fill('An edit that was superseded');
  expect(unsafe()).toBeTruthy();
  current = change === 'resolved'
    ? { ...sampleDetail, pendingItems: [], actions: { ...sampleDetail.actions, requestChanges: off } }
    : { ...sampleDetail, plan: { ...sampleDetail.plan!, revision: 3 } };
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByLabelText('What should the planner change?')).not.toBeInTheDocument();
  expect(unsafe()).toBe(false);
  expect(target.textContent).toContain(change === 'resolved' ? 'no longer accepts feedback' : 'replaced by v3');
  expect(drafts.hasAny()).toBe(false);
});

it.each(['refresh', 'remount'])('keeps open answers and retries across a plan revision on %s', async (change) => {
  let detail: RunDetail = {
    ...sampleDetail, pull: null, run: { ...sampleDetail.run, workMode: 'byoc' },
    byocQuestions: [{
      id: 'q1', leaseId: 'lease-1', sessionRowId: 's2', question: 'What timeout should I use?',
      state: 'open', choices: null, answer: null, createdAt: sampleDetail.run.updatedAt, answeredAt: null,
    }],
    pendingItems: [...sampleDetail.pendingItems!, {
      id: 'retry-p2', kind: 'action', type: 'retry_piece', label: 'Retry telemetry', detail: 'Timed out',
      pieceId: 'p2', pieceOrdinal: 2, since: sampleDetail.run.updatedAt, actionLabel: 'Retry piece', externalUrl: null,
    }],
  };
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/csrf') ? { csrfToken: 'ok' } : detail));
  const drafts = createDrafts();
  const context = shellContext({ drafts });
  const show = () => mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context });
  instance = show();
  const answer = page.getByLabelText('Your answer');
  const retry = page.getByLabelText(/Additional context for Copilot/);
  const feedback = page.getByLabelText('What should the planner change?');
  const refresh = page.getByRole('button', { name: 'Refresh run' });
  await answer.fill('30 seconds');
  await retry.fill('Check the timeout');
  await page.getByRole('button', { name: 'Request changes…' }).click();
  await feedback.fill('Only for revision 2');
  detail = { ...detail, plan: { ...detail.plan!, revision: 3 } };
  if (change === 'refresh') await refresh.click();
  else {
    await unmount(instance);
    instance = show();
  }
  await expect.element(page.getByText('Plan approval · Revision 3 of 3')).toBeVisible();
  await expect.element(feedback).not.toBeInTheDocument();
  await expect.element(answer).toHaveValue('30 seconds');
  await expect.element(retry).toHaveValue('Check the timeout');
  expect(drafts.hasAny()).toBe(true);
  detail = { ...detail, byocQuestions: [], pendingItems: [] };
  await refresh.click();
  await expect.element(answer).not.toBeInTheDocument();
  expect(drafts.hasAny()).toBe(false);
});

it.each(['expired', 'offline'])('offers only the unsent run text when a revision write is %s', async (condition) => {
  const pulse = createShellPulse();
  const drafts = createDrafts();
  let writes = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (init?.method === 'POST') {
      writes++;
      if (condition === 'expired') return new Response(null, { status: 401 });
      throw new TypeError('Unavailable');
    }
    return Response.json(url.endsWith('/pull') ? {} : sampleDetail);
  });
  try {
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({ pulse, drafts }) });
    await page.getByRole('button', { name: 'Request changes…' }).click();
    const field = page.getByLabelText('What should the planner change?');
    await field.fill('Retain the current API');
    await page.getByRole('button', { name: 'Send revision request' }).click();
    if (condition === 'expired') await expect.element(page.getByText('Sign in to open this run')).toBeVisible();
    else await expect.element(field).toHaveValue('Retain the current API');
    await vi.waitFor(() => expect(pulse.authRescue?.unsavedText).toBe('Retain the current API'));
    expect(writes).toBe(1);
    expect(JSON.stringify([location.href, history.state, sessionStorage, localStorage])).not.toContain('Retain the current API');
    drafts.retire();
    pulse.clearSession();
    expect(pulse.authRescue).toBeNull();
  } finally { pulse.dispose(); }
});

it('restores only unsent feedback for the same connection and plan revision', async () => {
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/pull') ? {} : sampleDetail));
  let unsafe: () => boolean | string = () => false;
  const context = shellContext({ guardLeave(check) { unsafe = check; return () => { unsafe = () => false; }; } });
  const show = () => mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context });
  instance = show();
  await page.getByRole('button', { name: 'Request changes…' }).click();
  const feedback = page.getByLabelText('What should the planner change?');
  await feedback.fill('Revisit ');
  await page.getByRole('button', { name: 'Insert piece 1' }).click();
  expect(unsafe()).toBe('unsent run feedback or question answer');
  await unmount(instance);
  instance = show();
  await expect.element(feedback).toHaveValue('Revisit Piece #1: Stable retry scheduling');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(unsafe()).toBe(false);
  expect(JSON.stringify([history.state, localStorage, sessionStorage])).not.toContain('Revisit');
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

it('renders running and failed conflict-stage outcomes without offering merge', async () => {
  const outcomes = [
    {
      state: 'resolving_conflicts' as const,
      stage: {
        outcome: 'running' as const, attempts: 2, maxAttempts: 3, expectedBaseSha: 'base', expectedHeadSha: 'head',
        startedAt: '2026-12-03T11:30:00.000Z', deadlineAt: '2026-12-03T12:00:00.000Z', problemCode: null,
      },
      attention: null,
      fact: 'Running · attempt 2 of 3',
    },
    {
      state: 'needs_attention' as const,
      stage: {
        outcome: 'failed' as const, attempts: 3, maxAttempts: 3, expectedBaseSha: 'base', expectedHeadSha: 'head',
        startedAt: '2026-12-03T11:30:00.000Z', deadlineAt: '2026-12-03T12:00:00.000Z',
        problemCode: 'CONFLICT_CHECKS_FAILED',
      },
      attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Checks failed after conflict resolution.' },
      fact: 'Conflict resolution failed',
    },
  ];
  for (const outcome of outcomes) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
      return Response.json({
        ...sampleDetail,
        run: { ...sampleDetail.run, state: outcome.state },
        conflictStage: outcome.stage,
        attention: outcome.attention,
        pendingItems: [],
        actions: { ...sampleDetail.actions, merge: { available: false, reasonCode: 'NOT_READY_FOR_MERGE' } },
      });
    }));
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
    await expect.element(page.getByText(outcome.fact, { exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Merge pull request', exact: true })).not.toBeInTheDocument();
    await unmount(instance);
    instance = undefined;
  }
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

it('pages a long source locally, reports failed and mismatched reads, and forgets a removed selection', async () => {
  history.replaceState(null, '', '/runs/run-43');
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const headSha = 'a'.repeat(40);
  const files = ['src/long.ts', 'logo.png', 'archive', 'notes.md'].map((path, i) => ({
    path, previousPath: null, fileId: String(i + 1).repeat(64), fileProof: String(i + 5).repeat(64),
  }));
  let current = files;
  let attempts = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/pull')) return Response.json({ pull: {
      ...sampleDetail.pull, title: 'Import changes', headSha, headRef: 'change', baseRef: 'main', baseSnapshot: 'c'.repeat(64), filesComplete: true,
      files: current, checks: { items: [], passed: 0, pending: 0, failed: 0, total: 0 }, documents: { plan: null, adr: null },
    } });
    if (!url.includes('/pull/file?')) return Response.json(sampleDetail);
    const fileId = new URL(url, location.origin).searchParams.get('fileId')!;
    const index = files.findIndex((row) => row.fileId === fileId);
    if (index === 0) {
      attempts++;
      if (attempts === 1) return Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: 503 });
      if (attempts === 2) return Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 });
      if (attempts === 3) return Response.json({ headSha, fileId: files[1]!.fileId, source: { state: 'text', text: 'Wrong file' } });
      return Response.json({ headSha, fileId,
        source: { state: 'text', text: Array.from({ length: 501 }, (_, i) => `Record ${i + 1}`).join('\n') },
        diff: { state: 'text', text: '+addition\n-old' } });
    }
    return Response.json({ headSha, fileId, source: { state: ['text', 'binary', 'too_large', 'unavailable'][index] },
      diff: { state: 'text', text: '' } });
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Browse files' }).click();
  const explorer = page.getByRole('region', { name: 'Changed files' });
  const retry = explorer.getByRole('button', { name: 'Retry' });
  const check = page.getByRole('button', { name: 'Check GitHub status' });
  await expect.element(explorer.getByRole('alert')).toMatchTextContent('File preview unavailable');
  await retry.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent('revision changed');
  await expect.element(explorer.getByText(/No file list available/)).toBeVisible();
  await check.click();
  await vi.waitFor(() => expect(attempts).toBe(3));
  await expect.element(page.getByRole('alert')).toMatchTextContent('revision changed');
  await expect.element(explorer.getByText(/No file list available/)).toBeVisible();
  expect(target.textContent).not.toContain('Wrong file');
  await check.click();
  const preview = explorer.getByRole('region', { name: 'Read-only file preview' });
  await expect.element(preview.getByText('+addition')).toBeVisible();
  expect(location.hash).toBe('#files');
  await explorer.getByRole('button', { name: 'Copy patch' }).click();
  expect(write).toHaveBeenCalledWith('+addition\n-old');
  await explorer.getByRole('button', { name: 'Copy path' }).click();
  expect(write).toHaveBeenCalledWith('src/long.ts');
  const filter = explorer.getByRole('searchbox', { name: 'Filter changed files' });
  await filter.fill('nothing here');
  await expect.element(explorer.getByText('No files match.')).toBeVisible();
  await userEvent.keyboard(']');
  await expect.element(filter).toHaveValue('nothing here]');
  await expect.element(preview.getByText('+addition')).toBeVisible();
  await filter.fill('logo');
  await expect.element(explorer.getByRole('button', { name: 'src/long.ts' })).not.toBeInTheDocument();
  await filter.fill('');
  expect(JSON.stringify([location.href, history.state, localStorage, sessionStorage])).not.toContain('src/long.ts');
  await explorer.getByRole('button', { name: 'Source', exact: true }).click();
  await expect.element(preview.getByText('Record 500', { exact: true })).toBeVisible();
  await expect.element(preview.getByText('Record 501')).not.toBeInTheDocument();
  await explorer.getByRole('button', { name: 'Next lines' }).click();
  await expect.element(preview).toHaveTextContent('Record 501');
  await explorer.getByRole('button', { name: 'Previous lines' }).click();
  await explorer.getByRole('button', { name: 'Diff', exact: true }).click();
  await expect.element(preview.getByText('+addition')).toBeVisible();
  expect(attempts).toBe(4);
  await userEvent.keyboard('[[a');
  expect(attempts).toBe(4);
  await userEvent.keyboard(']');
  await expect.element(explorer.getByText('Empty patch.')).toBeVisible();
  await userEvent.keyboard('[[');
  await expect.element(preview.getByText('+addition')).toBeVisible();
  await explorer.getByRole('button', { name: 'logo.png' }).click();
  await explorer.getByRole('button', { name: 'Source', exact: true }).click();
  await expect.element(explorer.getByText(/Binary or non-UTF/)).toBeVisible();
  await explorer.getByRole('button', { name: 'archive' }).click();
  await expect.element(explorer.getByText(/256 KiB/)).toBeVisible();
  await explorer.getByRole('button', { name: 'notes.md' }).click();
  await expect.element(explorer.getByText(/Source unavailable/)).toBeVisible();
  await explorer.getByRole('button', { name: 'List' }).click();
  await explorer.getByRole('button', { name: 'Tree' }).click();
  current = files.slice(0, 1);
  await check.click();
  await expect.element(explorer.getByText(/file is no longer listed/)).toBeVisible();
  current = [];
  await check.click();
  await expect.element(explorer.getByText('No changed files.')).toBeVisible();
});

it.each([
  ['detail', 503, 'same', true], ['pull', 503, 'same', true],
  ['detail', 403, 'same', false], ['pull', 403, 'same', false],
  ['detail', 503, 'head', false], ['pull', 503, 'base', false], ['pull', 503, 'file', false],
] as const)('restores viewed marks only for verified files after %s returns %i then %s', async (source, status, change, kept) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let phase: 'initial' | 'failed' | 'restored' = 'initial';
  vi.stubGlobal('fetch', async (url: string) => {
    const headSha = (phase === 'restored' && change === 'head' ? 'd' : 'a').repeat(40);
    const fileId = (phase === 'restored' && change === 'file' ? 'e' : 'b').repeat(64);
    if (url.includes('/pull/file?')) return Response.json({
      headSha, fileId, source: { state: 'text', text: 'ok' }, diff: { state: 'text', text: '+ok' },
    });
    if (phase === 'failed' && url.endsWith('/pull') === (source === 'pull')) return new Response(null, { status });
    if (!url.endsWith('/pull')) return Response.json(sampleDetail);
    return Response.json({ pull: {
      ...sampleDetail.pull, headSha, baseRef: 'main', baseSnapshot: (phase === 'restored' && change === 'base' ? 'f' : 'c').repeat(64),
      files: [{ path: 'source.ts', fileId, fileProof: 'a'.repeat(64) }], filesComplete: true, checks: { items: [], total: 0 }, documents: {},
    } });
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Files' }).click();
  const mark = page.getByRole('checkbox', { name: 'Viewed this revision' });
  await mark.click();
  await expect.element(mark).toBeChecked();
  phase = 'failed';
  await vi.advanceTimersByTimeAsync(8_000);
  await expect.element(mark).not.toBeInTheDocument();
  phase = 'restored';
  await vi.advanceTimersByTimeAsync(8_000);
  await expect.element(mark).toBeVisible();
  expect((mark.element() as HTMLInputElement).checked).toBe(kept);
  expect(target.textContent).toContain(`${kept ? 1 : 0} viewed`);
});

it('follows line 801 between views and keeps explicit marks only within the same verified revision', async () => {
  const headSha = 'a'.repeat(40), fileProof = 'b'.repeat(64);
  let baseSnapshot = 'c'.repeat(64);
  const files = ['src/a.ts', 'logo.png', 'src/b.ts'].map((path, i) => ({ path, fileProof, fileId: String(i + 1).repeat(64) }));
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') writes.push(url);
    if (url.endsWith('/pull')) return Response.json({ pull: { ...sampleDetail.pull, headSha, baseSnapshot, files, filesComplete: false,
      headRef: 'change', baseRef: 'main', checks: { items: [], total: 0 }, documents: {} } });
    if (url.includes('/pull/file?')) {
      const fileId = new URL(url, location.origin).searchParams.get('fileId');
      const patch = fileId === files[0]!.fileId ? '@@ -0,0 +801 @@\n+Located' : '@@ -1 +0,0 @@\n-Deleted';
      return Response.json({ headSha, fileId, source: { state: 'text', text: `${'row\n'.repeat(800)}Located\n${'tail\n'.repeat(100)}` },
        diff: { state: 'text', text: patch } });
    }
    return Response.json(sampleDetail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  const filesTab = page.getByRole('tab', { name: 'Files' });
  await filesTab.click();
  const panel = page.getByRole('region', { name: 'Changed files' });
  const action = (name: string) => panel.getByRole('button', { name, exact: true });
  const mark = panel.getByRole('checkbox', { name: 'Viewed this revision' });
  await expect.element(panel.getByText('+Located')).toBeVisible();
  await action('Wrap lines').click();
  await action('Source').click();
  const located = panel.getByText('Located', { exact: true });
  await expect.element(located).toHaveFocus();
  const top = located.element().closest('pre')!.getBoundingClientRect().top;
  expect(located.element().previousElementSibling!.getBoundingClientRect().bottom - top).toBeLessThanOrEqual(0);
  await action('Diff').click();
  await expect.element(panel.getByText('+Located')).toHaveFocus();
  await expect.element(mark).not.toBeChecked();
  await mark.click();
  await mark.click();
  expect(panel.element().textContent).toContain('0 viewed');
  await mark.click();
  await page.getByRole('tab', { name: 'Plan', exact: false }).click();
  await filesTab.click();
  await expect.element(mark).toBeChecked();
  await panel.getByRole('searchbox', { name: 'Filter changed files' }).fill('src/');
  await action('Next unviewed').click();
  await expect.element(panel.getByText('-Deleted')).toBeVisible();
  await action('Source').click();
  await expect.element(panel.getByText(/deleted line/i)).toBeVisible();
  await expect.element(mark).not.toBeChecked();
  expect(panel.element().textContent).toContain('1 viewed');
  expect(writes).toEqual([]);
  baseSnapshot = 'e'.repeat(64);
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(panel.getByText(/0 viewed/)).toBeVisible();
  expect(writes).toEqual(['/api/runs/run-43/refresh']);
  expect(JSON.stringify([history.state, location.href, sessionStorage, localStorage])).not.toContain('src/b.ts');
});

it('navigates patch sections and literal matches across 500-line pages without fetching again', async () => {
  const headSha = 'a'.repeat(40), fileId = 'b'.repeat(64);
  const patch = `@@ -1 +1 @@ first\n+[x]\n${' context\n'.repeat(798)}@@ -90 +92 @@ check\n+[x]`;
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/pull')) return Response.json({ pull: { ...sampleDetail.pull, headSha, baseSnapshot: 'c'.repeat(64),
      files: [{ path: 'source.ts', fileId, fileProof: 'd'.repeat(64) }], filesComplete: true,
      headRef: 'change', baseRef: 'main', checks: { items: [], total: 0 }, documents: {} } });
    if (url.includes('/pull/file?')) {
      reads++;
      return Response.json({ headSha, fileId, source: { state: 'text', text: 'Source text' }, diff: { state: 'text', text: patch } });
    }
    return Response.json(sampleDetail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Files' }).click();
  const panel = page.getByRole('region', { name: 'Changed files' });
  const action = (name: string) => panel.getByRole('button', { name, exact: true });
  const preview = panel.getByRole('region', { name: 'Read-only file preview' });
  await expect.element(preview).toBeVisible();
  expect(preview.element().children.length).toBe(500);
  expect(panel.element().textContent).toContain('File 1 of 1');
  await action('Next change').click();
  await expect.element(action('Previous change')).toBeDisabled();
  await action('Next change').click();
  await expect.element(preview.getByText('@@ -90 +92 @@ check')).toHaveFocus();
  await expect.element(action('Next change')).toBeDisabled();
  expect(panel.element().textContent).toContain('Change 2 of 2 · check');
  await action('Previous change').click();
  const find = panel.getByRole('searchbox', { name: 'Find in file' });
  await find.fill('[x]');
  await action('Next match').click();
  await expect.element(preview.getByText('[x]', { exact: true })).toBeVisible();
  expect(panel.element().textContent).toContain('Match 2 of 2');
  await action('Previous match').click();
  expect(panel.element().textContent).toContain('Match 1 of 2');
  await find.fill('not found');
  await expect.element(panel.getByText(/No matches in the loaded patch/)).toBeVisible();
  await panel.getByLabelText('Filter changed files').fill('other');
  await expect.element(panel.getByText('Current file outside filter')).toBeVisible();
  await action('Reveal').click();
  await action('Source').click();
  await expect.element(action('Next change')).not.toBeInTheDocument();
  await expect.element(preview).toMatchTextContent('Source text');
  await find.fill('text');
  await expect.element(panel.getByText('Match 1 of 1 in loaded source')).toBeVisible();
  await action('Source').click();
  await expect.element(find).toHaveValue('text');
  await find.fill('absent');
  await expect.element(panel.getByText(/No matches in the loaded source/)).toBeVisible();
  expect(reads).toBe(1);
});

it('jumps only to proven finding coordinates and retires a mark when the file loses its proof', async () => {
  const headSha = 'a'.repeat(40), fileId = 'b'.repeat(64), fileProof = 'c'.repeat(64);
  const detail = structuredClone(sampleDetail);
  const piece = detail.pieces[0]!;
  piece.pr = { number: 84, url: sampleDetail.pull!.url, headSha };
  const finding = piece.review!.findings[0]!;
  piece.review!.findings.push({ severity: 'low', path: finding.path, summary: 'Review the file' },
    { ...finding, line: 61 }, { ...finding, path: 'hidden.ts' });
  let authorized = true;
  const reads: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/pull')) return Response.json({ pull: { ...detail.pull, headSha, baseSnapshot: 'd'.repeat(64),
      files: [{ path: finding.path, fileId, fileProof: authorized ? fileProof : null }, { path: 'hidden.ts' }],
      filesComplete: false, headRef: 'change', baseRef: 'main', checks: { items: [], total: 0 }, documents: {} } });
    if (url.includes('/pull/file?')) {
      reads.push(url);
      return Response.json({ headSha, fileId, source: { state: 'binary' }, diff: { state: 'text', text: '@@ -0,0 +12 @@\n+Target' } });
    }
    return Response.json(detail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  const pieces = page.getByRole('tab', { name: 'Pieces' });
  const action = (name: string) => page.getByRole('button', { name, exact: true });
  await pieces.click();
  await action('Stable retry scheduling').click();
  await expect.element(page.getByText('A verified preview is unavailable.')).toBeVisible();
  await action('Open src/retry.ts:12').click();
  await expect.element(page.getByText('+Target')).toHaveFocus();
  await expect.element(action('Next change')).toBeDisabled();
  await expect.element(page.getByText('Change 1 of 1', { exact: true })).toBeVisible();
  await pieces.click();
  await action('Open src/retry.ts:61').click();
  await expect.element(page.getByText(/Line 61 is not available/)).toBeVisible();
  await pieces.click();
  await action('Open src/retry.ts').click();
  await expect.element(page.getByText('+Target')).toBeVisible();
  expect(target.textContent).not.toContain('Line 61');
  await page.getByLabelText('Viewed this revision').click();
  authorized = false;
  await action('Check GitHub status').click();
  await expect.element(page.getByText('Preview unavailable at this revision.')).toBeVisible();
  expect(target.textContent).toContain('0 viewed');
  expect(reads).toHaveLength(3);
});

it('offers current-file inspection instead of linking an earlier finding to a different head', async () => {
  const detail = structuredClone(sampleDetail);
  detail.pieces[0]!.pr = { number: 84, url: sampleDetail.pull!.url, headSha: 'a'.repeat(40) };
  const headSha = 'b'.repeat(40), fileId = 'c'.repeat(64);
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/pull')) return Response.json({ pull: { ...detail.pull, headSha, baseSnapshot: 'd'.repeat(64),
      files: [{ path: 'src/retry.ts', fileId, fileProof: 'e'.repeat(64) }], filesComplete: true, baseRef: 'main',
      headRef: 'change', checks: { items: [], total: 0 }, documents: {} } });
    if (url.includes('/pull/file?')) return Response.json({ headSha, fileId, source: { state: 'text', text: 'Current source' }, diff: { state: 'unavailable' } });
    return Response.json(detail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Pieces' }).click();
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await expect.element(page.getByText(/head does not match this comparison/)).toBeVisible();
  await page.getByRole('button', { name: 'Inspect current file' }).click();
  await expect.element(page.getByText('Current source')).toBeVisible();
  expect(target.textContent).not.toContain('Line 12');
});

it('locates a verified finding in source when the patch is partial without sending a path or saving a preference', async () => {
  const headSha = 'a'.repeat(40), fileId = 'b'.repeat(64), fileProof = 'c'.repeat(64), baseSnapshot = 'd'.repeat(64);
  const detail = structuredClone(sampleDetail);
  const piece = detail.pieces[0]!;
  piece.pr = { number: 84, url: sampleDetail.pull!.url, headSha };
  piece.review!.findings[0]!.line = 801;
  piece.review!.findings.push({ severity: 'low', path: 'old/retry.ts', line: 5, summary: 'Not the current path' });
  const files = [{ path: 'src/retry.ts', previousPath: 'old/retry.ts', fileId, fileProof }];
  const requests: URL[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/pull')) return Response.json({ pull: { ...detail.pull, headSha, baseSnapshot, files, filesComplete: true,
      headRef: 'change', baseRef: 'main', checks: { items: [], total: 0 }, documents: {} } });
    if (url.includes('/pull/file?')) {
      requests.push(new URL(url, location.origin));
      return Response.json({ headSha, fileId, source: { state: 'text', text: '\n'.repeat(800) + 'Located line' },
        diff: { state: 'text', text: '@@ -1 +1 @@\n+Partial' } });
    }
    return Response.json(detail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Pieces' }).click();
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await page.getByRole('button', { name: 'Open src/retry.ts:801' }).click();
  await expect.element(page.getByText('Located line', { exact: true })).toHaveFocus();
  expect(requests).toHaveLength(1);
  expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({ headSha, fileId, fileProof, baseSnapshot });
  expect(location.hash).toBe('#files');
  expect(preferences.runFiles.diff).toBe(true);
  await page.getByRole('tab', { name: 'Pieces' }).click();
  await expect.element(page.getByText(/not listed at its exact path/)).toBeVisible();
  expect(page.getByRole('button', { name: /Open old\/retry/ }).query()).toBeNull();
});

it('keeps the other evidence tabs usable when the pull cannot be read', async () => {
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/pull')
    ? new Response(null, { status: 503 }) : Response.json(sampleDetail));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: /Files/ }).click();
  await expect.element(page.getByText(/No file list available/)).toBeVisible();
  await page.getByRole('tab', { name: 'Overview' }).click();
  const delivery = page.getByRole('region', { name: 'Scope and delivery' });
  await delivery.getByRole('button', { name: 'Review plan' }).click();
  await expect.element(page.getByRole('region', { name: 'Plan revisions' })).toBeVisible();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await delivery.getByRole('button', { name: 'Timeout telemetry' }).click();
  await expect.element(page.getByRole('button', { name: 'Timeout telemetry' })).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('button', { name: 'View pieces' }).click();
  await expect.element(page.getByRole('tab', { name: /Pieces/, selected: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('button', { name: 'Cost details' }).click();
  await expect.element(page.getByRole('tab', { name: 'Cost', selected: true })).toBeVisible();
});

it('opens the exact file and rejects late evidence on selection and head changes', async () => {
  const old = Promise.withResolvers<Response>();
  const delayed = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  let headSha = 'a'.repeat(40);
  const fileA = '1'.repeat(64);
  const fileB = '2'.repeat(64);
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/pull')) return Response.json({ pull: {
      ...sampleDetail.pull, title: 'Import changes', headSha, headRef: 'change', baseRef: 'main', baseSnapshot: 'c'.repeat(64), filesComplete: false,
      files: [{ path: 'a/item.ts', previousPath: null, fileId: fileA, fileProof: '3'.repeat(64) },
        { path: 'b/item.ts', previousPath: 'old.ts', fileId: fileB, fileProof: '4'.repeat(64) },
        { path: 'unknown', previousPath: null }],
      checks: { items: [], passed: 0, pending: 0, failed: 0, total: 0 }, documents: { plan: null, adr: null },
    } });
    if (url.includes('/pull/file?')) {
      signals.push(init!.signal!);
      const fileId = new URL(url, location.origin).searchParams.get('fileId');
      if (signals.length === 1) { expect(fileId).toBe(fileB); return old.promise; }
      if (signals.length === 2) return delayed.promise;
      return Response.json({ headSha, fileId, source: fileId === fileA ? { state: 'text', text: '' } : { state: 'removed' },
        diff: fileId === fileA ? { state: 'unavailable' } : { state: 'text', text: '-<em>removed</em>' } });
    }
    return Response.json(sampleDetail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('b/item.ts')).toBeVisible();
  await expect.element(page.getByText('Head aaaaaaaa', { exact: true })).toBeVisible();
  expect(signals).toHaveLength(0);
  await page.getByRole('button', { name: 'b/item.ts' }).click();
  await expect.element(page.getByText(/Renamed from old.ts/)).toBeVisible();
  const divider = page.getByRole('separator', { name: 'File tree width' });
  await page.viewport(1300, 800);
  await expect.element(divider).toBeVisible();
  await page.viewport(390, 740);
  await expect.element(divider).not.toBeInTheDocument();
  await page.viewport(1280, 720);
  await expect.element(page.getByText(/Partial file list/)).toBeVisible();
  await page.getByRole('button', { name: 'Previous file' }).click();
  await vi.waitFor(() => expect(signals).toHaveLength(2));
  expect(signals[0]!.aborted).toBe(true);
  const stale = { headSha, source: { state: 'text', text: 'stale text' }, diff: { state: 'unavailable' } };
  headSha = 'f'.repeat(40);
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await vi.waitFor(() => expect(signals[1]!.aborted).toBe(true));
  old.resolve(Response.json({ ...stale, fileId: fileB }));
  delayed.resolve(Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 }));
  await expect.element(page.getByText('Empty file.')).toBeVisible();
  await expect.element(page.getByText('Head ffffffff', { exact: true })).toBeVisible();
  await expect.element(page.getByText(/revision changed/)).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Diff', exact: true }).click();
  await expect.element(page.getByText(/Patch unavailable/)).toBeVisible();
  await page.getByRole('button', { name: 'Next file' }).click();
  await expect.element(page.getByText('-<em>removed</em>')).toBeVisible();
  await page.getByRole('button', { name: 'Wrap lines' }).click();
  await page.getByRole('button', { name: 'Line numbers' }).click();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await expect.element(page.getByText(/File removed/)).toBeVisible();
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await page.getByRole('button', { name: 'unknown', exact: true }).click();
  await expect.element(page.getByText(/Preview unavailable/)).toBeVisible();
  expect(signals).toHaveLength(4);
  expect(target.textContent).not.toContain('stale text');
  expect(target.querySelector('[role="tabpanel"] textarea, [contenteditable="true"]')).toBeNull();
});

it.each(['head', 'base'])('revokes the shared merge decision when a file reports a changed %s', async (changed) => {
  const preview = Promise.withResolvers<Response>();
  const first = 'a'.repeat(40);
  const second = 'b'.repeat(40);
  let advanced = false;
  const requests: URLSearchParams[] = [];
  const detail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'ready_for_review' },
    pendingItems: [{ ...sampleDetail.pendingItems![0]!, type: 'merge_ready' }],
    pieces: [sampleDetail.pieces[0]!],
    actions: { ...sampleDetail.actions, merge: ok },
  };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    const headSha = advanced && changed === 'head' ? second : first;
    const baseSnapshot = (advanced && changed === 'base' ? 'd' : 'c').repeat(64);
    const fileId = (advanced ? '2' : '1').repeat(64);
    const fileProof = (advanced ? '4' : '3').repeat(64);
    if (url.endsWith('/pull')) return Response.json({ pull: {
      ...detail.pull, title: 'Ready pull request', headSha, headRef: 'branch', baseRef: 'main', baseSnapshot, filesComplete: true,
      files: [{ path: 'index.ts', fileId, fileProof }], checks: { items: [], total: 0 }, documents: {},
    } });
    if (url.includes('/pull/file?')) {
      requests.push(new URL(url, location.origin).searchParams);
      return !advanced ? preview.promise : Response.json({
        headSha, fileId, source: { state: 'text', text: 'Updated source' }, diff: { state: 'unavailable' },
      });
    }
    return Response.json(detail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  const merge = page.getByRole('button', { name: 'Merge pull request' });
  const confirm = page.getByRole('button', { name: 'Confirm merge' });
  await merge.click();
  const progress = page.getByRole('region', { name: 'Progress' });
  await expect.element(progress.getByText('1 ready', { exact: true })).toBeVisible();
  await expect.element(progress.getByText('Piece in progress')).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Browse files' }).click();
  await expect.element(page.getByText(/Loading preview/)).toBeVisible();
  await expect.element(confirm).toBeVisible();
  expect(requests[0]?.get('baseSnapshot')).toBe('c'.repeat(64));
  expect(requests[0]?.get('fileProof')).toBe('3'.repeat(64));
  preview.resolve(Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 }));
  await expect.element(page.getByRole('alert')).toMatchTextContent('revision changed');
  await expect.element(confirm).not.toBeInTheDocument();
  await expect.element(merge).not.toBeInTheDocument();
  expect(target.textContent).not.toContain('Ready to merge');
  expect(target.textContent).not.toContain('Changed files · 0');
  expect(target.textContent).not.toContain('Head aaaaaaaa');
  advanced = true;
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByText('Updated source')).toBeVisible();
  await page.getByRole('button', { name: 'Review updated files' }).click();
  await expect.element(page.getByRole('tab', { name: 'Files', selected: true })).toBeVisible();
  expect(requests[1]?.get('baseSnapshot')).toBe((changed === 'base' ? 'd' : 'c').repeat(64));
  await expect.element(confirm).not.toBeInTheDocument();
  await merge.click();
  await expect.element(page.getByText(changed === 'head' ? /Merge PR #84 at bbbbbbb/ : /Merge PR #84 at aaaaaaa/)).toBeVisible();
});

it.each(['base change', 'failed detail', 'unchanged'])('rechecks merge consent after CSRF across a poll: %s', async (change) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const detail: RunDetail = {
    ...sampleDetail, run: { ...sampleDetail.run, state: 'ready_for_review' },
    pendingItems: [{ ...sampleDetail.pendingItems![0]!, id: 'merge', type: 'merge_ready' }],
    actions: { ...sampleDetail.actions, merge: ok },
  };
  const csrf = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const writes: string[] = [];
  let refreshed = false;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) { started.resolve(); return csrf.promise; }
    if (url.endsWith('/pull')) return Response.json({ pull: {
      ...detail.pull, title: 'Ready', state: 'open', merged: false, headSha: 'a'.repeat(40), baseRef: 'main',
      baseSnapshot: (refreshed && change === 'base change' ? 'b' : 'c').repeat(64), filesComplete: true, files: [],
      checks: { items: [], total: 0 }, documents: {},
    } });
    if (init?.method === 'POST') { writes.push(url); return Response.json(detail); }
    if (refreshed && change === 'failed detail') return new Response(null, { status: 503 });
    return Response.json(detail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  const confirm = page.getByRole('button', { name: 'Confirm merge' });
  await page.getByRole('button', { name: 'Merge pull request' }).click();
  await confirm.click();
  await started.promise;
  refreshed = true;
  await vi.advanceTimersByTimeAsync(8_500);
  const retained = confirm.query() !== null;
  csrf.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(page.getByRole('button', { name: 'Check GitHub status' })).toBeEnabled();
  expect(retained).toBe(change === 'unchanged');
  expect(writes).toEqual(change === 'unchanged' ? ['/api/runs/run-43/merge'] : []);
  if (change !== 'unchanged') await expect.element(page.getByRole('alert')).toMatchTextContent(/merge.*not sent/i);
  if (change === 'failed detail') expect(page.getByRole('button', { name: 'Merge pull request' }).query()).toBeNull();
});

it.each([['completed', 'Merged'], ['needs_attention', 'Closed']] as const)(
  'shows the recorded %s outcome in the header and station without authorizing a merge', async (state, label) => {
    const detail: RunDetail = {
      ...sampleDetail, run: { ...sampleDetail.run, state }, pendingItems: [],
      attention: state === 'needs_attention' ? { code: 'PULL_CLOSED', note: null } : null,
    };
    vi.stubGlobal('fetch', async (url: string) => url.endsWith('/pull') ? new Response(null, { status: 503 }) : Response.json(detail));
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
    await expect.element(page.getByText('Live pull request details are temporarily unavailable.')).toBeVisible();
    await expect.element(page.getByRole('banner').getByText(label, { exact: true })).toBeVisible();
    await expect.element(page.getByText(`PR #84 · ${label}`, { exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Merge pull request' })).not.toBeInTheDocument();
  },
);

it('distinguishes a pending merge decision from blocked or missing live evidence', async () => {
  const detail: RunDetail = {
    ...sampleDetail, run: { ...sampleDetail.run, state: 'ready_for_review' },
    pull: { ...sampleDetail.pull!, draft: false },
    pendingItems: [{ ...sampleDetail.pendingItems![0]!, id: 'merge', type: 'merge_ready', label: 'Ready to merge' }],
    actions: { ...sampleDetail.actions, merge: ok },
  };
  const blocked = {
    ...detail.pull, title: 'Import changes', state: 'open', merged: false, mergeable: true, mergeableState: 'blocked',
    headSha: 'a'.repeat(40), headRef: 'change', baseRef: 'main', filesComplete: true, files: [],
    additions: 2, deletions: 1, changedFiles: 1, documents: { plan: null, adr: null },
    checks: { passed: 1, failed: 0, pending: 0, total: 1, items: [] },
  };
  let missing = false;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/pull')) return Response.json({ pull: missing ? null : blocked });
    return Response.json(detail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Head aaaaaaaa', { exact: true })).toBeVisible();
  expect(target.textContent).not.toContain('Ready to merge');
  await expect.element(page.getByText('Blocked by repo rules', { exact: true })).toBeVisible();
  await expect.element(page.getByText('PR #84 · Blocked by repo rules · 1/1 checks passed')).toBeVisible();
  await expect.element(page.getByText('Blocked by repo rules · PR #84')).toBeVisible();
  await expect.element(page.getByText('Blocked by repo rules · 1/1 checks passed.', { exact: true })).toBeVisible();
  const merge = page.getByRole('button', { name: 'Merge pull request' });
  await expect.element(merge).toBeEnabled();
  missing = true;
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByText('Review required · PR #84')).toBeVisible();
  await expect.element(merge).not.toBeInTheDocument();
  await expect.element(page.getByText('PR #84 · Review required')).toBeVisible();
  await expect.element(page.getByText('Review required', { exact: true })).toBeVisible();
});

function localReview() {
  const headSha = 'a'.repeat(40), baseSha = 'b'.repeat(40);
  const detail = {
    ...sampleDetail, localGit: { targetRef: 'main', checkpointPending: false },
    run: { ...sampleDetail.run, issueUrl: '/issues?repo=r1&issue=43', workMode: 'factory_managed', state: 'ready_for_review' },
    ownership: { syncMode: 'owned', deviceId: 'device', deviceName: 'Test', epoch: 3 },
    pull: { number: 1, url: '/runs/run-43', draft: true }, plan: null, previousPlan: null,
    conflictStage: { outcome: 'skipped', expectedHeadSha: headSha, expectedBaseSha: baseSha },
    pendingItems: [{ id: 'merge', type: 'merge_ready', kind: 'decision', label: 'Ready', detail: 'PR #1',
      pieceId: null, pieceOrdinal: null, since: sampleDetail.run.updatedAt, actionLabel: 'Merge', externalUrl: null }],
    actions: { ...sampleDetail.actions, merge: ok },
  };
  const pull = { ...detail.pull, title: 'Local result', headRef: 'factory/result',
    baseRef: 'main', baseSha, headSha, mergeable: true, mergeableState: 'clean', state: 'open', merged: false,
    filesComplete: true, files: [], checks: { passed: 0, failed: 0, pending: 0, total: 0, items: [] },
    additions: null, deletions: null, documents: { plan: null, adr: null } };
  return { detail, pull, headSha, baseSha };
}

it.each(['base', 'epoch', 'checkpoint'])('revokes a Classic Git merge confirmation when a route poll changes the %s', async (change) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { detail, pull } = localReview();
  const posts: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push(url);
    return Response.json(url.endsWith('/pull') ? { pull } : detail);
  });
  try {
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
    const confirm = page.getByRole('button', { name: 'Confirm merge' });
    await page.getByRole('button', { name: 'Merge pull request' }).click();
    await expect.element(confirm).toBeEnabled();
    if (change === 'base') pull.baseSha = 'c'.repeat(40);
    else if (change === 'epoch') detail.ownership.epoch++;
    else detail.localGit.checkpointPending = true;
    await vi.advanceTimersByTimeAsync(8_000);
    await expect.element(confirm).not.toBeInTheDocument();
    await expect.element(page.getByText(change === 'epoch' ? /Run ownership changed/ : /Review the changes before merging/)).toBeVisible();
    expect(posts).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it('binds a Classic Git merge confirmation to the reviewed base, head and epoch and explains checkout refusal', async () => {
  const { detail, pull, baseSha, headSha } = localReview();
  const posts: object[] = [];
  const renewed = Promise.withResolvers<void>();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf' });
    if (url.endsWith('/pull')) {
      if (detail.ownership.epoch === 4) await renewed.promise;
      return Response.json({ pull: { ...pull, ...detail.pull } });
    }
    if (url.endsWith('/merge')) {
      posts.push(JSON.parse(String(init?.body)));
      return Response.json({ code: 'LOCAL_GIT_CHECKED_OUT' }, { status: 409 });
    }
    return Response.json(detail);
  });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
    await page.getByRole('button', { name: 'Merge pull request' }).click();
    detail.ownership.epoch = 4;
    await vi.advanceTimersByTimeAsync(8_500);
    expect(page.getByRole('button', { name: 'Confirm merge' }).query()).toBeNull();
    expect(page.getByRole('button', { name: 'Merge pull request' }).query()).toBeNull();
    await expect.element(page.getByRole('alert')).toMatchTextContent('Run ownership changed');
  } finally {
    renewed.resolve();
    vi.useRealTimers();
  }
  await page.getByRole('button', { name: 'Merge pull request' }).click();
  expect(posts).toHaveLength(0);
  expect(target.textContent).not.toContain('Open on GitHub');
  expect(target.textContent).toContain('No hosted checks');
  expect(target.querySelector('a[href="/issues?repo=r1&issue=43"]')?.hasAttribute('target')).toBe(false);
  await page.getByRole('button', { name: 'Confirm merge' }).click();
  await vi.waitFor(() => expect(posts).toEqual([{ requestId: expect.any(String), method: 'merge',
    expectedHeadSha: headSha, expectedBaseSha: baseSha, expectedEpoch: 4 }]));
  await expect.element(page.getByText(/switch away from the target branch/)).toBeVisible();
  pull.baseSha = 'd'.repeat(40);
  await page.getByRole('button', { name: 'Refresh run' }).click();
  await expect.element(page.getByText(/Base changed from bbbbbbbb to dddddddd/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Merge pull request' })).not.toBeInTheDocument();
  detail.localGit.checkpointPending = true;
  detail.pull.draft = false;
  await page.getByRole('button', { name: 'Refresh run' }).click();
  await expect.element(page.getByText(/Local history is not yet synced/)).toBeVisible();
  await expect.element(page.getByText('Review required · PR #1')).toBeVisible();
  expect(target.textContent).not.toContain('Ready to merge');
  await expect.element(page.getByRole('button', { name: 'Merge pull request' })).not.toBeInTheDocument();
  await page.getByRole('tab', { name: /Files/ }).click();
  expect(target.textContent).not.toContain('on GitHub');
  expect(posts).toHaveLength(1);
});

it('keeps an imported local run read-only and allows explicit retirement before the first plan', async () => {
  const detail = { ...sampleDetail, localGit: { targetRef: 'main', checkpointPending: false },
    run: { ...sampleDetail.run, issueUrl: '/issues?repo=r1&issue=43', state: 'planning', workMode: 'factory_managed' },
    ownership: { syncMode: 'mirrored', epoch: 1, deviceId: 'other', deviceName: 'Local factory' },
    pendingItems: [], plan: null, previousPlan: null, pull: null };
  const requests: object[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/accounts')) return Response.json({ items: [], defaultAccountId: null });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf' });
    if (url.endsWith('/takeover-preview')) return Response.json({ runId: 'run-43', state: 'planning',
      workMode: 'factory_managed', epoch: 1, snapshotBlobSha: 'a'.repeat(40), lastSnapshotAt: detail.run.updatedAt,
      ownerDeviceName: 'Local factory', liveDeviceWarning: false, pieceRetryGuidance: [],
      models: { planner: 'gpt-5', implementer: 'gpt-5', reviewer: 'gpt-5', merger: 'gpt-5' },
      local: { targetRef: 'main', runRef: 'factory/run-43', targetSha: 'b'.repeat(40), runSha: null,
        issueKey: '43', planRevision: null, pendingEffects: 0, artifactHead: 'c'.repeat(40) } });
    if (url.endsWith('/takeover')) {
      requests.push(JSON.parse(String(init?.body)));
      detail.ownership.syncMode = 'owned';
      detail.run.state = 'stopped';
    }
    return Response.json(detail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Recover or retire run' }).click();
  await expect.element(page.getByText(/No plan yet/)).toBeVisible();
  await page.getByRole('checkbox', { name: /previous factory/ }).click();
  await expect.element(page.getByRole('button', { name: 'Recover run' })).toBeDisabled();
  await page.getByRole('button', { name: 'Retire attempt' }).click();
  await expect.element(page.getByText('Attempt retired.')).toBeVisible();
  expect(requests).toMatchObject([{ intent: 'stop', local: { confirmed: true, runSha: null } }]);
  expect(requests[0]).not.toHaveProperty('copilotAccountId');
});

it('loads live draft PR details, inline plan/ADR markdown, live refresh, degraded PR warning, and in-portal merge', async () => {
  const livePull = {
    pull: {
      number: 84, url: 'https://github.com/contoso/catalog-api/pull/84', title: 'Add plan and ADR for #43',
      state: 'open', draft: true, merged: false, mergeable: true, mergeableState: 'clean',
      headRef: 'copilot/issue-43-plan', baseRef: 'main', headSha: 'a41c9e2123456',
      additions: 83, deletions: 4, changedFiles: 2,
      files: [{ path: 'docs/plans/issue-43/plan.md', previousPath: null }, { path: 'docs/plans/issue-43/adr.md', previousPath: null }],
      filesComplete: false,
      checks: {
        passed: 1, failed: 0, pending: 1, total: 2,
        items: [
          { name: 'ci / test', status: 'completed', conclusion: 'success', url: 'https://github.com/contoso/catalog-api/runs/1' },
          { name: 'ci / lint', status: 'in_progress', conclusion: null, url: null },
        ],
      },
      documents: { plan: '## Problem\n\nLive plan markdown body.', adr: '## Decision\n\nLive ADR markdown body.', planTruncated: true, adrTruncated: true },
    },
  };
  let refreshed = false;
  let merged = false;
  let staleOnce = true;
  let mergePayload: unknown = null;
  const readyDetail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'ready_for_review' },
    pendingItems: [{
      id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #84',
      pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z', actionLabel: 'Review & merge', externalUrl: null,
    }],
    actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, merge: ok, stop: ok },
  };

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json(staleOnce ? livePull : {
      pull: { ...livePull.pull, headSha: 'b'.repeat(40) },
    });
    if (url === '/api/runs/run-43/refresh' && init?.method === 'POST') {
      refreshed = true;
      return Response.json(readyDetail);
    }
    if (url === '/api/runs/run-43/merge' && init?.method === 'POST') {
      mergePayload = JSON.parse(String(init.body));
      if (staleOnce) {
        staleOnce = false;
        return Response.json({ code: 'PULL_HEAD_CHANGED' }, { status: 409 });
      }
      merged = true;
      return Response.json({
        ...readyDetail,
        run: { ...readyDetail.run, state: 'completed' },
        pendingItems: [],
        actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, merge: off, stop: off },
      });
    }
    return Response.json(merged ? { ...readyDetail, run: { ...readyDetail.run, state: 'completed' }, pendingItems: [] } : readyDetail);
  }));

  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Add plan and ADR for #43')).toBeVisible();
  await expect.element(page.getByText('copilot/issue-43-plan → main')).toBeVisible();
  await expect.element(page.getByText('ci / test')).toBeVisible();
  expect(target.textContent).not.toContain('Ready to merge');
  await expect.element(page.getByText('Checks pending · PR #84')).toBeVisible();
  await expect.element(page.getByText(/Checks pending · 1\/2 checks passed\. A merge attempt marks the draft ready/)).toBeVisible();

  // Check GitHub status triggers POST /refresh
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await vi.waitFor(() => expect(refreshed).toBe(true));

  // Plan tab renders inline plan.md (with truncation warning) and switches to adr.md and back
  await page.getByRole('tab', { name: /Plan/ }).click();
  await expect.element(page.getByText('Live plan markdown body.')).toBeVisible();
  await expect.element(page.getByText(/Preview truncated at 64 KB\./)).toBeVisible();
  await page.getByRole('button', { name: 'adr.md', exact: true }).click();
  await expect.element(page.getByText('Live ADR markdown body.')).toBeVisible();
  await expect.element(page.getByText(/Preview truncated at 64 KB\./)).toBeVisible();
  await page.getByRole('button', { name: 'plan.md', exact: true }).click();
  await expect.element(page.getByText('Live plan markdown body.')).toBeVisible();

  // Merge card supports Cancel, handles stale head error, then merges cleanly with selected method
  await page.getByLabelText('Merge method').selectOptions('rebase');
  expect(preferences.getMergeMethod('r1')).toBe('rebase');
  await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Copy reviewed head' })).toBeVisible();
  await expect.element(page.getByText(/Mark the draft ready/)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(mergePayload).toBeNull();
  await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm merge', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('New commits landed on the pull request. Refresh and review before merging.');
  expect(mergePayload).toMatchObject({ method: 'rebase', expectedHeadSha: 'a41c9e2123456' });
  await expect.element(page.getByRole('button', { name: 'Merge pull request', exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText('Live plan markdown body.')).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByText('Head bbbbbbbb')).toBeVisible();
  await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm merge', exact: true }).click();
  await vi.waitFor(() => expect(merged).toBe(true));
  expect(mergePayload).toMatchObject({ method: 'rebase', expectedHeadSha: 'b'.repeat(40) });
  await unmount(instance);

  // Uncertain 202 merge response does NOT announce "Pull request merged.", and 409 GRANT_REAUTH_REQUIRED stays signed in
  let grantReauthOnce = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json(livePull);
    if (url === '/api/runs/run-43/merge' && init?.method === 'POST') {
      if (grantReauthOnce) {
        grantReauthOnce = false;
        return Response.json({ code: 'GRANT_REAUTH_REQUIRED' }, { status: 409 });
      }
      return Response.json({
        ...readyDetail,
        run: { ...readyDetail.run, state: 'needs_recovery' },
        attention: { code: 'EFFECT_UNCERTAIN', note: "Couldn't confirm: merge the pull request" },
        pendingItems: [{
          id: 'rc', kind: 'action', type: 'recheck', label: 'Recovery', detail: 'Unconfirmed',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z', actionLabel: 'Recheck', externalUrl: null,
        }],
        actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: ok, merge: off, stop: ok },
      }, { status: 202 });
    }
    return Response.json(readyDetail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: 'Merge pull request', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm merge', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Reconnect your GitHub or Copilot authorization in Settings to continue.');
  await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm merge', exact: true }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('Merge outcome could not be confirmed yet. Use Recheck to verify on GitHub.');
  await unmount(instance);

  // Polling can observe a new base even when the reviewed head is unchanged.
  let currentSha = 'a41c9e2123456';
  let baseSnapshot = 'c'.repeat(64);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/runs/run-43/pull') return Response.json({ pull: { ...livePull.pull, headSha: currentSha, baseSnapshot } });
      return Response.json(readyDetail);
    }));
    instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
    await expect.element(page.getByRole('button', { name: 'Merge pull request', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
    await expect.element(page.getByRole('button', { name: 'Confirm merge', exact: true })).toBeVisible();
    baseSnapshot = 'd'.repeat(64);
    await vi.advanceTimersByTimeAsync(8_500);
    await expect.element(page.getByRole('alert')).toMatchTextContent('base changed');
    await expect.element(page.getByRole('button', { name: 'Review updated files' })).toBeVisible();
    expect(target.textContent).not.toContain(baseSnapshot);
    await expect.element(page.getByRole('button', { name: 'Confirm merge', exact: true })).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
    currentSha = 'new-commit-sha';
    await vi.advanceTimersByTimeAsync(8_500);
    await expect.element(page.getByRole('alert')).toHaveTextContent('New commits landed on the pull request. Refresh and review before merging.');
    await expect.element(page.getByRole('button', { name: 'Confirm merge', exact: true })).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
    await unmount(instance!);
    instance = undefined;
  }

  // Degraded GET /pull (503) shows inline PR warning + fallback merge card (without stale-SHA merge button) while tabs remain usable
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/runs/run-43/pull') return new Response(null, { status: 503 });
    return Response.json(readyDetail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Live pull request details are temporarily unavailable.')).toBeVisible();
  expect(getComputedStyle(target.querySelector('.pr-warn')!).color).toBe('rgb(75, 83, 112)');
  await expect.element(page.getByText(/Check the current revision on GitHub or refresh the run/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Merge pull request', exact: true })).not.toBeInTheDocument();
  await page.getByRole('tab', { name: /Plan/ }).click();
  await expect.element(page.getByRole('region', { name: 'Plan revisions' }).getByText('Split retry scheduler and telemetry.')).toBeVisible();
});

it('supports retrying a failed piece with additional context, skipping a failed piece, grouping checks, and rendering Mermaid diagrams', async () => {
  const posts: { url: string; body: unknown }[] = [];
  const failedDetail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention' },
    pieces: [
      {
        ...sampleDetail.pieces[0]!,
        id: 'p1', ordinal: 1, title: 'Publish verified installer', state: 'implementing', blocker: 'implementer_failed',
        label: 'The implementer failed', blockerNote: 'Copilot made no changes',
        actions: { retryPiece: ok, retryReview: off, skipPiece: ok },
      },
      {
        ...sampleDetail.pieces[1]!,
        id: 'p2', ordinal: 2, title: 'Skipped piece', state: 'skipped', blocker: null, label: null,
        actions: { retryPiece: off, retryReview: off, skipPiece: off },
      },
    ],
    pendingItems: [{
      id: 'rp-1', kind: 'action', type: 'retry_piece', label: 'Retry piece',
      detail: 'Piece 1 · Publish verified installer', pieceId: 'p1', pieceOrdinal: 1,
      since: '2026-12-03T12:00:00.000Z', actionLabel: 'Retry piece', externalUrl: null,
    }],
    attention: { code: 'PIECES_BLOCKED', note: null },
  };
  const livePullWithMermaid = {
    pull: {
      number: 84, url: 'https://github.com/contoso/catalog-api/pull/84', title: 'Add desktop installer',
      state: 'open', draft: true, merged: false, mergeable: true, mergeableState: 'clean',
      headRef: 'copilot/issue-43', baseRef: 'main', headSha: 'a41c9e2123456',
      additions: 120, deletions: 8, changedFiles: 3,
      files: [{ path: 'docs/plans/issue-43/plan.md', previousPath: null }],
      filesComplete: true,
      checks: {
        passed: 2, failed: 1, pending: 1, total: 6,
        items: [
          { name: 'copilot', status: 'completed', conclusion: 'success', url: 'https://github.com/contoso/catalog-api/runs/1' },
          { name: 'copilot', status: 'completed', conclusion: 'success', url: 'https://github.com/contoso/catalog-api/runs/2' },
          { name: 'ci / docs', status: 'completed', conclusion: 'skipped', url: null },
          { name: 'ci / analysis', status: 'completed', conclusion: 'neutral', url: null },
          { name: 'ci / lint', status: 'queued', conclusion: null, url: null },
          { name: 'ci / build', status: 'completed', conclusion: 'failure', url: 'https://github.com/contoso/catalog-api/runs/3' },
        ],
      },
      documents: {
        plan: '## Architecture\n\n```mermaid\nflowchart LR\n  A[Owner] --> B[Factory]\n```',
        adr: null, planTruncated: false, adrTruncated: false,
      },
    },
  };

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json(livePullWithMermaid);
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ operationId: 'op-act' }, { status: 202 });
    }
    return Response.json(failedDetail);
  }));

  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Copilot made no changes').first()).toBeVisible();
  await expect.element(page.getByText('×2')).toBeVisible();
  await expect.element(page.getByText('ci / build')).toBeVisible();
  await expect.element(page.getByRole('heading', { name: /Pull request checks/ }))
    .toHaveTextContent('Pull request checks (2/6 passed · 2 skipped or neutral)');

  // Retry piece with additional guidance
  const guidance = page.getByLabelText(/Additional context for Copilot/);
  await guidance.fill('x'.repeat(3999));
  await page.getByRole('button', { name: 'Insert piece 1' }).first().click();
  expect((guidance.element() as HTMLTextAreaElement).validationMessage).toMatch(/Shorten/);
  await userEvent.keyboard('{Control>}{Enter}{/Control}');
  expect(posts).toHaveLength(0);
  await page.getByLabelText(/Additional context for Copilot/).fill('Skip code signing and only update docs/desktop.md');
  expect((guidance.element() as HTMLTextAreaElement).validationMessage).toBe('');
  await page.getByRole('button', { name: 'Retry piece', exact: true }).first().click();
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.body).toMatchObject({
    action: 'retry_piece', pieceId: 'p1', guidance: 'Skip code signing and only update docs/desktop.md',
  });
  await expect.element(page.getByRole('status')).toHaveTextContent('Retrying piece 1 with your guidance.');

  // Skip button in the Pieces table opens confirmation in the recovery card and supports cancel
  await page.getByRole('tab', { name: /Pieces/ }).click();
  await page.getByRole('button', { name: 'Skip', exact: true }).click();
  await expect.element(page.getByText(/Skip piece 1\?/)).toBeVisible();
  const impact = page.getByRole('group', { name: 'Skip Publish verified installer' });
  await expect.element(impact).toMatchTextContent('Direct dependents');
  await impact.getByRole('button', { name: 'Piece 2: Skipped piece' }).click();
  await expect.element(page.getByText('Depends on: p1')).toBeVisible();
  expect(posts).toHaveLength(1);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  // Skip piece from recovery card confirms and posts skip_piece
  await guidance.fill('Only needed for a retry');
  await page.getByRole('button', { name: 'Skip piece', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm skip', exact: true }).click();
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1]?.body).toMatchObject({ action: 'skip_piece', pieceId: 'p1' });
  await expect.element(guidance).toHaveValue('');

  // Plan tab renders the Mermaid diagram as an SVG
  await page.getByRole('tab', { name: /Plan/ }).click();
  await expect.element(page.getByRole('img', { name: 'Rendered Mermaid diagram' })).toBeVisible();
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

it('offers Take over on this device on an active mirrored run and collision resolution buttons when duplicateCollisionRunId is present', async () => {
  const ask = vi.fn<(request: ConfirmRequest) => Promise<boolean>>().mockResolvedValue(false);
  const posts: { url: string; body: unknown }[] = [];
  let ownedAfterTakeover = false;
  const mirroredCollisionDetail: RunDetail = {
    ...sampleDetail,
    ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
    duplicateCollisionRunId: 'run-local-2',
    duplicateCollisionSyncMode: 'owned',
    run: {
      ...sampleDetail.run,
      state: 'working',
      ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
    },
  };
  const ownedDetail: RunDetail = {
    ...sampleDetail,
    ownership: { syncMode: 'owned', deviceId: 'dev-a', deviceName: 'Home-PC', epoch: 3 },
    duplicateCollisionRunId: null,
    duplicateCollisionSyncMode: null,
    run: {
      ...sampleDetail.run,
      state: 'working',
      ownership: { syncMode: 'owned', deviceId: 'dev-a', deviceName: 'Home-PC', epoch: 3 },
    },
  };

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/pull')) return Response.json({ pull: null });
    if (url === '/api/copilot/accounts') {
      return Response.json({
        defaultAccountId: 'acc-1',
        items: [{ id: 'acc-1', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
      });
    }
    if (url === '/api/runs/run-43/takeover-preview') {
      return Response.json({
        runId: 'run-43', state: 'working', workMode: 'github_managed', ownerDeviceName: 'Work-Laptop',
        epoch: 2, snapshotBlobSha: 'a'.repeat(40), lastSnapshotAt: '2026-12-10T11:30:00.000Z',
        liveDeviceWarning: false, provenanceVerified: true, provenanceReason: null,
        models: { planner: 'claude-sonnet-5', implementer: 'gpt-5', reviewer: 'claude-sonnet-5', merger: 'gpt-5' },
        customInstructions: null, pendingFeedback: null, pieceRetryGuidance: [], conflictGuidance: null,
      });
    }
    if (init?.method === 'POST') {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      posts.push({ url, body });
      if (url === '/api/runs/run-43/takeover') {
        ownedAfterTakeover = true;
        return Response.json(ownedDetail);
      }
      return Response.json({ operationId: 'op-stop' }, { status: 202 });
    }
    return Response.json(ownedAfterTakeover ? ownedDetail : mirroredCollisionDetail);
  }));

  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({ confirm: ask }) });

  // Collision banner offers both Stop local run and Stop remote run
  await expect.element(page.getByRole('button', { name: 'Stop local run' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Stop remote run' })).toBeVisible();
  for (const [action, selected, untouched] of [
    ['Stop local run', 'run-local-2', 'Work-Laptop'],
    ['Stop remote run', 'Work-Laptop', 'run-local-2'],
  ] as const) {
    await page.getByRole('button', { name: action }).click();
    expect(posts.map(({ url }) => url)).toEqual([]);
    const prompt = ask.mock.lastCall?.[0];
    expect(prompt).toMatchObject({ tone: 'danger', confirmLabel: action });
    expect(prompt?.message).toContain('contoso/catalog-api #43');
    expect(prompt?.message).toContain(selected);
    expect(prompt?.detail).toContain(untouched);
  }
  ask.mockResolvedValueOnce(true);
  await page.getByRole('button', { name: 'Stop local run' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-local-2/stop')).toBe(true));

  // Take over on this device opens TakeoverDialog and posts takeover
  await page.getByRole('button', { name: 'Take over on this device' }).click();
  await page.getByRole('button', { name: 'Take over run' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-43/takeover' && (p.body as { intent?: string; expectedBlobSha?: string }).intent === 'resume' && (p.body as { expectedBlobSha?: string }).expectedBlobSha === 'a'.repeat(40))).toBe(true));
});

function detailCollision() {
  const detail: RunDetail = {
    ...sampleDetail,
    ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
    duplicateCollisionRunId: 'run-remote-1',
    duplicateCollisionSyncMode: 'mirrored',
    run: { ...sampleDetail.run, state: 'working' },
    actions: { ...sampleDetail.actions, stop: off },
    pendingItems: [],
    pull: null,
  };
  const writes: string[] = [];
  const csrf = vi.fn(async () => Response.json({ csrfToken: 'fixture' }));
  const read = vi.fn(async () => Response.json(detail));
  const preview = {
    runId: 'run-43', state: 'working', workMode: 'github_managed', ownerDeviceName: 'Work-Laptop',
    epoch: 2, snapshotBlobSha: 'b'.repeat(40), lastSnapshotAt: '2026-12-10T11:30:00.000Z',
    liveDeviceWarning: false, provenanceVerified: true, provenanceReason: null,
    models: { planner: 'claude-sonnet-5', implementer: 'gpt-5', reviewer: 'claude-sonnet-5', merger: 'gpt-5' },
    customInstructions: null, pendingFeedback: null, pieceRetryGuidance: [], conflictGuidance: null,
  };
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (path === '/api/connections' || path === '/api/access-checks') return Response.json({ items: [{
      id: 'c1', repoId: 'r1', name: 'contoso/catalog-api', repositoryUrl: 'https://github.com/contoso/catalog-api',
      provider: 'github', accountLabel: 'owner', state: 'connected', access: 'checked', host: 'github.com',
    }] });
    if (path === '/api/auth/csrf') return csrf();
    if (path === '/api/copilot/accounts/acc-1/catalog') return Response.json({ credits: null });
    if (path === '/api/copilot/accounts') return Response.json({
      defaultAccountId: 'acc-1', items: [{ id: 'acc-1', state: 'connected' }],
    });
    if (path === '/api/runs/run-43/takeover-preview') return Response.json(preview);
    if (path.endsWith('/takeover-preview')) return Response.json({
      ...preview, runId: path.split('/')[3], ownerDeviceName: 'Linux-Box', epoch: 4,
    });
    if (init?.method === 'POST') {
      writes.push(`${init.method} ${path}`);
      if (path.endsWith('/takeover')) {
        const { intent, expectedEpoch } = JSON.parse(String(init.body));
        if (intent !== 'stop' || expectedEpoch !== (path === '/api/runs/run-43/takeover' ? 2 : 4)) {
          return new Response(null, { status: 400 });
        }
      }
      return Response.json(detail);
    }
    return path === '/api/runs/run-43' ? read() : new Response(null, { status: 404 });
  });
  return { detail, writes, csrf, read, preview };
}

it('offers remote-stop controls for both runs when two mirrored runs collide instead of calling /stop', async () => {
  const { writes } = detailCollision();
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({ confirm: async () => true }) });
  await expect.element(page.getByRole('button', { name: 'Stop this remote run' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Stop other remote run' })).toBeVisible();
  expect(page.getByRole('button', { name: 'Stop local run' }).query()).toBeNull();

  await page.getByRole('button', { name: 'Stop this remote run' }).click();
  await expect.element(page.getByText('Stopping remote run.')).toBeVisible();
  await page.getByRole('button', { name: 'Stop other remote run' }).click();
  await expect.poll(() => writes).toEqual(['POST /api/runs/run-43/takeover', 'POST /api/runs/run-remote-1/takeover']);
  await expect.element(page.getByText('Stopping remote run.')).toBeVisible();
});

it('stop only the reviewed duplicate', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { detail, writes, csrf } = detailCollision();
  detail.duplicateCollisionRunId = 'run-remote-0';
  const pending = Promise.withResolvers<boolean>();
  const ask = vi.fn<(request: ConfirmRequest) => Promise<boolean>>()
    .mockResolvedValueOnce(false).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(true);
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({ confirm: ask }) });
  const stop = page.getByRole('button', { name: 'Stop other remote run' });
  await page.getByRole('button', { name: 'Stop this remote run' }).click();
  expect(ask.mock.lastCall?.[0].message).toContain('Work-Laptop');
  expect(ask.mock.lastCall?.[0].detail).toContain('run-remote-0');
  await stop.click();
  detail.duplicateCollisionRunId = 'run-remote-1';
  await vi.advanceTimersByTimeAsync(8_000);
  await expect.element(page.getByRole('link', { name: 'run-remote-1' })).toBeVisible();
  pending.resolve(true);
  await expect.element(page.getByText(/Review both attempts/)).toBeVisible();
  expect(csrf).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  await stop.click();
  await expect.element(page.getByText('Stopping remote run.')).toBeVisible();
  expect(ask.mock.lastCall?.[0].message).toContain('run-remote-1');
  expect(ask.mock.lastCall?.[0].detail).toContain('Work-Laptop');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain('run-remote-1');
  expect(writes[0]).toBe('POST /api/runs/run-remote-1/takeover');
});

it.each(['access change', 'scope change', 'failed read'])('requires a successful detail read to review a duplicate: %s', async (change) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { detail, read, writes, csrf } = detailCollision();
  const access = fromStore(writable(0));
  const scope = fromStore(writable<string | null>(null));
  const context = shellContext({ confirm: async () => true });
  Object.defineProperty([...context.values()][0], 'accessVersion', { get: () => access.current });
  Object.defineProperty([...context.values()][0], 'scope', { get: () => scope.current });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context });
  const stop = page.getByRole('button', { name: 'Stop other remote run' });
  await expect.element(stop).toBeEnabled();
  if (change === 'failed read') {
    read.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await vi.advanceTimersByTimeAsync(8_000);
    await expect.element(stop).not.toBeInTheDocument();
  }
  const refresh = Promise.withResolvers<Response>();
  read.mockReturnValueOnce(refresh.promise);
  if (change === 'access change') access.current++;
  else if (change === 'scope change') scope.current = 'r1';
  else await vi.advanceTimersByTimeAsync(8_000);
  await new Promise(requestAnimationFrame);
  if (stop.query()) await stop.click();
  await new Promise(requestAnimationFrame);
  expect(writes).toEqual([]);
  expect(csrf).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(change === 'failed read' ? 3 : 2);
  await expect.element(stop).not.toBeInTheDocument();
  await expect.element(page.getByText(/Refresh the run to verify/)).toBeVisible();

  refresh.resolve(Response.json(detail));
  await stop.click();
  await expect.poll(() => writes).toEqual(['POST /api/runs/run-remote-1/takeover']);
});

it.each([
  ['Stop local run', 'other ID'],
  ['Stop remote run', 'current ID'],
  ['Stop this remote run', 'other sync mode'],
  ['Stop other remote run', 'current ownership epoch'],
  ['Stop other remote run', 'connection retirement'],
] as const)('rechecks %s after CSRF: %s', async (action, change) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { detail, writes, csrf } = detailCollision();
  if (action === 'Stop local run' || action === 'Stop remote run') {
    detail.ownership!.syncMode = 'owned';
    detail.actions.stop = ok;
  }
  const token = Promise.withResolvers<Response>();
  csrf.mockReturnValueOnce(token.promise);
  const drafts = createDrafts();
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({ drafts, confirm: async () => true }) });
  await page.getByRole('button', { name: action }).click();
  await expect.poll(() => csrf.mock.calls.length).toBe(1);
  if (change === 'other ID') detail.duplicateCollisionRunId = 'run-new-peer';
  if (change === 'current ID') detail.run.runId = 'run-new-owner';
  if (change === 'other sync mode') detail.duplicateCollisionSyncMode = 'owned';
  if (change === 'current ownership epoch') detail.ownership!.epoch++;
  if (change === 'connection retirement') drafts.retireConnection('c1');
  detail.run.title = 'Refreshed pair';
  await vi.advanceTimersByTimeAsync(8_000);
  await expect.element(page.getByRole('heading', { name: /Refreshed pair/ })).toBeVisible();
  token.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(page.getByRole('button', { name: 'Check GitHub status' })).toBeEnabled();
  expect(writes).toEqual([]);
  await expect.element(page.getByText(/Review both attempts/)).toBeVisible();
});

it.each(['sign-out', 'remount', 'access denied', 'lost ownership'] as const)(
  'expires the run detail duplicate prompt on %s', async (change) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { detail, writes, csrf, read } = detailCollision();
    const answer = Promise.withResolvers<boolean>();
    const context = shellContext({ confirm: () => answer.promise });
    const props = { read: readDetailPage('run-43'), runId: 'run-43' };
    instance = mount(RunDetailPage, { target, props, context });
    const stop = page.getByRole('button', { name: 'Stop other remote run' });
    await stop.click();
    if (change === 'remount') {
      await unmount(instance);
      instance = mount(RunDetailPage, { target, props, context });
      await expect.element(stop).toBeEnabled();
    } else {
      if (change === 'lost ownership') detail.duplicateCollisionSyncMode = null;
      else read.mockResolvedValueOnce(new Response(null, { status: change === 'sign-out' ? 401 : 403 }));
      await vi.advanceTimersByTimeAsync(8_000);
      await expect.element(stop).not.toBeInTheDocument();
      if (change === 'lost ownership') {
        detail.duplicateCollisionSyncMode = 'mirrored';
        await vi.advanceTimersByTimeAsync(8_000);
        await expect.element(stop).toBeEnabled();
      }
    }
    answer.resolve(true);
    await new Promise(requestAnimationFrame);
    expect(csrf).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  },
);

it.each(['conflicting', 'incomplete'])('does not reclassify an ambiguous owner as a local target: %s', async (owner) => {
  const { detail, writes } = detailCollision();
  detail.duplicateCollisionSyncMode = 'owned';
  if (owner === 'conflicting') detail.run.ownership = { ...detail.ownership!, syncMode: 'owned' };
  else Reflect.deleteProperty(detail.ownership!, 'syncMode');
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({ confirm: async () => true }) });
  await expect.element(page.getByText(/Duplicate active run detected/)).toBeVisible();
  expect(page.getByRole('button', { name: /Stop .* run/ }).elements()).toHaveLength(0);
  await expect.element(page.getByText(/Refresh the run to verify/)).toBeVisible();
  expect(writes).toEqual([]);
});

it('never substitutes acceptance for an absent duplicate confirmation host', async () => {
  const { writes, csrf } = detailCollision();
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Stop this remote run' }).click();
  await new Promise(requestAnimationFrame);
  expect(csrf).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});

it('keeps the run detail stop dialog cancel-first and focuses the surviving action after resolution', async () => {
  const { default: AppShell } = await import('../../routes/Portal.test-helper.svelte');
  history.replaceState(null, '', '/runs/run-43');
  const { detail, writes } = detailCollision();
  detail.ownership!.syncMode = 'owned';
  detail.actions.stop = ok;
  instance = mount(AppShell, { target });
  const local = page.getByRole('button', { name: 'Stop local run', exact: true });
  const remote = page.getByRole('button', { name: 'Stop remote run', exact: true });
  await remote.click();
  await expect.element(page.getByRole('dialog').getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(remote).toHaveFocus();
  await local.click();
  const dialog = page.getByRole('dialog', { name: 'Stop local run?' });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(local).toHaveFocus();
  expect(writes).toEqual([]);
  const competing = remote.element() as HTMLButtonElement;
  await local.click();
  competing.click();
  await expect.element(dialog).toMatchTextContent(/contoso\/catalog-api #43.*Work-Laptop.*run-remote-1/);
  detail.duplicateCollisionRunId = null;
  detail.duplicateCollisionSyncMode = null;
  await dialog.getByRole('button', { name: 'Stop local run' }).click();
  await expect.element(page.getByText('Stopping local run.')).toBeVisible();
  await expect.element(local).not.toBeInTheDocument();
  expect(writes).toEqual(['POST /api/runs/run-43/stop']);
  await expect.element(page.getByRole('button', { name: 'Check GitHub status' })).toHaveFocus();
});

it('drops local duplicate consent if the current stop action becomes unavailable', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { detail, writes, csrf } = detailCollision();
  detail.ownership!.syncMode = 'owned';
  detail.actions.stop = ok;
  const answer = Promise.withResolvers<boolean>();
  const context = shellContext({ confirm: () => answer.promise });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context });
  await page.getByRole('button', { name: 'Stop local run' }).click();
  detail.actions.stop = off;
  await vi.advanceTimersByTimeAsync(8_000);
  await expect.element(page.getByRole('button', { name: 'Stop run', exact: true })).not.toBeInTheDocument();
  answer.resolve(true);
  await new Promise(requestAnimationFrame);
  expect(csrf).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  await expect.element(page.getByText(/Review both attempts/)).toBeVisible();
});

it('renders actionable Retry planning and Recheck buttons for LOCAL_SESSION_TRANSFERRED pending items', async () => {
  const posts: unknown[] = [];
  const planningDetail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention', workMode: 'factory_managed' },
    attention: { code: 'LOCAL_SESSION_TRANSFERRED', note: null },
    actions: { ...sampleDetail.actions, retryPlanning: ok, recheck: off },
    pendingItems: [{
      id: 'local-session-transferred', kind: 'action', type: 'retry_planning', label: 'Local session transferred',
      detail: 'The local planner session transferred from another device. Restart planning to continue.',
      pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z', actionLabel: 'Retry planning', externalUrl: null,
    }],
  };
  let activeDetail = planningDetail;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json({ pull: null });
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    return Response.json(activeDetail);
  }));

  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Retry planning' }).click();
  await vi.waitFor(() => expect(posts).toEqual([{ requestId: expect.any(String), action: 'retry_planning' }]));
  await unmount(instance);

  posts.length = 0;
  activeDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention', workMode: 'factory_managed' },
    attention: { code: 'LOCAL_SESSION_TRANSFERRED', note: null },
    actions: { ...sampleDetail.actions, retryPlanning: off, recheck: ok },
    pendingItems: [{
      id: 'local-session-transferred', kind: 'action', type: 'recheck', label: 'Local session transferred',
      detail: 'Remote local sessions were transferred from another device. Recheck to resume from GitHub state.',
      pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z', actionLabel: 'Recheck', externalUrl: null,
    }],
  };
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Recheck' }).click();
  await vi.waitFor(() => expect(posts).toEqual([{ requestId: expect.any(String), action: 'recheck' }]));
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

it('submits optional owner guidance on retry_planning, retry_review, and retry_visual_evidence for factory_managed runs and omits those inputs for github_managed runs', async () => {
  const sentBodies: Array<Record<string, unknown>> = [];
  const currentDetail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention', workMode: 'factory_managed' },
    pull: null,
    attention: { code: 'PLANNING_FAILED', note: 'Keep SQLite?' },
    actions: {
      ...sampleDetail.actions,
      retryPlanning: { available: true },
      retryVisualEvidence: { available: true },
      recheck: { available: true },
    },
    pieces: [
      {
        ...sampleDetail.pieces[0]!,
        id: 'p1',
        state: 'in_review',
        blocker: 'reviewer_failed',
        blockerNote: 'Allow empty CSV?',
        actions: { retryPiece: off, retryReview: { available: true } },
      },
    ],
    pendingItems: [
      {
        id: 'planning-retry',
        kind: 'action',
        type: 'retry_planning',
        label: 'Planning',
        detail: 'Planning needs your answer.',
        since: '2026-12-13T10:00:00.000Z',
        pieceId: null,
        pieceOrdinal: null,
        externalUrl: null,
        actionLabel: 'Retry planning',
      },
      {
        id: 'visual-evidence',
        kind: 'action',
        type: 'recheck',
        label: 'Visual evidence',
        detail: 'Screenshots need attention.',
        since: '2026-12-13T10:01:00.000Z',
        pieceId: null,
        pieceOrdinal: null,
        externalUrl: null,
        actionLabel: 'Recheck',
      },
      {
        id: 'review-p1',
        kind: 'action',
        type: 'retry_review',
        label: 'Piece 1 review',
        detail: 'Review needs your answer.',
        since: '2026-12-13T10:02:00.000Z',
        pieceId: 'p1',
        pieceOrdinal: 1,
        externalUrl: null,
        actionLabel: 'Retry review',
      },
    ],
  };

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/actions') && init?.method === 'POST') {
      sentBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    return Response.json(currentDetail);
  }));

  instance = mount(RunDetailPage, { target, props: { read: readDetailPage(currentDetail.run.runId), runId: currentDetail.run.runId }, context: shellContext({}) });

  await vi.waitFor(() => {
    expect(target.querySelector('#pending-planning-retry textarea')).not.toBeNull();
  });

  // 1. retry_planning with guidance
  const planArea = target.querySelector('#pending-planning-retry textarea') as HTMLTextAreaElement;
  planArea.value = 'Yes, keep SQLite.';
  planArea.dispatchEvent(new Event('input', { bubbles: true }));
  (target.querySelector('#pending-planning-retry button[type="submit"]') as HTMLButtonElement).click();

  await vi.waitFor(() => {
    expect(sentBodies).toContainEqual(expect.objectContaining({
      action: 'retry_planning',
      guidance: 'Yes, keep SQLite.',
    }));
  });

  // 2. retry_visual_evidence with guidance
  const visualArea = target.querySelector('#pending-visual-evidence textarea') as HTMLTextAreaElement;
  visualArea.value = 'Capture /settings/agents in light mode.';
  visualArea.dispatchEvent(new Event('input', { bubbles: true }));
  (target.querySelector('#pending-visual-evidence button[type="submit"]') as HTMLButtonElement).click();

  await vi.waitFor(() => {
    expect(sentBodies).toContainEqual(expect.objectContaining({
      action: 'retry_visual_evidence',
      guidance: 'Capture /settings/agents in light mode.',
    }));
  });

  // 3. retry_review with guidance
  const reviewArea = target.querySelector('#pending-review-p1 textarea') as HTMLTextAreaElement;
  reviewArea.value = 'Reject empty CSV with 400.';
  reviewArea.dispatchEvent(new Event('input', { bubbles: true }));
  (target.querySelector('#pending-review-p1 button[type="submit"]') as HTMLButtonElement).click();

  await vi.waitFor(() => {
    expect(sentBodies).toContainEqual(expect.objectContaining({
      action: 'retry_review',
      pieceId: 'p1',
      guidance: 'Reject empty CSV with 400.',
    }));
  });

  // GitHub-managed runs must NOT render unsupported guidance textareas for retry_planning/retry_visual_evidence/retry_review
  await unmount(instance);
  const ghDetail: RunDetail = {
    ...currentDetail,
    run: { ...currentDetail.run, workMode: 'github_managed' },
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    return Response.json(ghDetail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage(ghDetail.run.runId), runId: ghDetail.run.runId }, context: shellContext({}) });
  await vi.waitFor(() => {
    expect(target.querySelector('#pending-planning-retry button')).not.toBeNull();
  });
  expect(target.querySelector('#pending-planning-retry textarea')).toBeNull();
  expect(target.querySelector('#pending-visual-evidence textarea')).toBeNull();
  expect(target.querySelector('#pending-review-p1 textarea')).toBeNull();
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

