import { readDetailPage } from './page-reads.js';
import { mount, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { createDrafts, shellContext } from '../../shell/context.js';
import { createNavigation } from '../../shell/routing/navigation.test-helper.js';
import { createShellPulse } from '../../shell/shell-pulse.svelte.js';
import { preferences } from '../../shell/ui/preferences.svelte.js';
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
