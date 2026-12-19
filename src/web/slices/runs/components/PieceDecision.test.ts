import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { RunActionDto } from '../../../../shared/slices/runs/schemas.js';
import '../../../portal.css';
import { shellContext, type ShellPorts } from '../../../shell/context.js';
import { createNavigation } from '../../../shell/routing/navigation.svelte.js';
import type { PieceDecisionEvidenceDto } from '../api.js';
import type { RunDetail } from '../control-room-client.js';
import type { LivePull, Piece } from '../model.js';
import RunDetailPage from '../RunDetailPage.svelte';

const at = '2026-12-18T11:00:00.000Z';
const yes = { available: true } as const;
const no = { available: false, reasonCode: 'ACTION_UNAVAILABLE' } as const;
const head = '82ef61d'.padEnd(40, 'a');
const code = '9c7d1a4'.padEnd(40, 'b');
const criterion = 'Closing Settings returns focus to the button that opened it.';
const evidence = 'Pressing Escape leaves focus on the page body.';
const finding = {
  source: 'review', path: 'src/settings/Dialog.ts', line: 84, severity: 'high',
  summary: 'Escape loses keyboard focus', criterionIndex: 2, criterion, evidence,
  suggestion: 'Restore focus on both close paths and test them with the keyboard.',
} as const;
const check = {
  source: 'check', name: 'Keyboard navigation', outcome: 'failure', attribution: 'unknown',
  url: 'https://example.test/checks/1',
} as const;

function disclosure(patch: Partial<PieceDecisionEvidenceDto> = {}): PieceDecisionEvidenceDto {
  return {
    runId: 'run-1', pieceId: 'focus', decisionId: 'choice:1', ownershipEpoch: 3,
    reviewAttempt: 3, reviewedSha: code, branchHeadSha: head, ownerCycles: 0, automaticFixesUsed: 2,
    status: 'current', reason: 'fix_limit', reasonCode: null, acceptedRisk: false,
    findings: [finding], criteriaChecks: [
      { index: 1, criterion: 'Close the dialog.', status: 'pass', evidence: 'The dialog closes.' },
      { index: 2, criterion, status: 'fail', evidence },
    ],
    nativeHeadSha: null, nativeFindingCount: null, nativeFeedback: [], failedChecks: [],
    actions: { requestFixReview: yes, acceptPieceRisk: yes, recheckPiece: yes },
    ...patch,
  };
}

function snapshot(review: PieceDecisionEvidenceDto): RunDetail {
  const { decisionId, reviewAttempt, automaticFixesUsed, ownerCycles, acceptedRisk, findings, failedChecks } = review;
  const piece: Piece = {
    id: 'focus', ordinal: 2, title: 'Restore focus on every close path', state: acceptedRisk ? 'ready' : 'in_review',
    blocker: null, label: null, dependsOn: ['opener'], issue: null, pr: null, previousPrs: [], note: null, blockerNote: null,
    checks: failedChecks.length ? 'failed' : 'passed', checkCounts: null,
    round: reviewAttempt, reviewAttempt, automaticFixesUsed, ownerCycles, acceptedRisk, decisionId,
    openFindings: findings && findings.length + (review.nativeFindingCount ?? 0), failedChecks: failedChecks.length,
    review: findings && { verdict: findings.length ? 'changes_requested' : 'approve', findings: [] },
    actions: { retryPiece: no, retryReview: no, skipPiece: no },
  };
  const other: Piece = {
    ...piece, state: 'pending', checks: null, dependsOn: ['focus'], id: 'nested', ordinal: 3,
    title: 'Apply the same behavior to nested dialogs', decisionId: null, acceptedRisk: false, review: null,
    openFindings: null, failedChecks: null, ownerCycles: 0, automaticFixesUsed: 0, reviewAttempt: 0, round: 0,
  };
  return {
    run: {
      runId: 'run-1', workItemKey: '284', title: 'Restore keyboard focus after closing Settings',
      issueUrl: 'https://example.test/issues/284', state: acceptedRisk ? 'working' : 'needs_attention',
      workMode: 'factory_managed', updatedAt: at, liveSessions: 0, pieceCounts: { ready: 1, in_review: 1 },
      usage: { measured: 12.4, unmeasuredSessions: 0 },
    },
    meta: { repoId: 'repo', repoName: 'sandbox/settings', startedBy: 'Owner', connectionId: 'local', createdAt: at },
    ownership: { syncMode: 'owned', deviceId: null, deviceName: null, epoch: 3 },
    planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-5', reasoningEffort: null, sameFamily: false },
    pull: { number: 312, url: 'https://example.test/pull/312', draft: true },
    attention: acceptedRisk ? null : { code: 'PIECE_DECISION_REQUIRED', note: null },
    pendingItems: acceptedRisk ? [] : [{
      type: 'piece_decision', kind: 'decision', id: `decision-${decisionId}`, decisionId,
      pieceId: 'focus', pieceOrdinal: 2, since: at, label: 'Review blockers', detail: 'Piece 2',
      actionLabel: 'Review evidence', externalUrl: null,
    }],
    plan: {
      revision: 1, decision: 'approve', documents: null, outsideFiles: 0, feedback: null, pieces: [],
      summary: 'Return focus to the opener after dismissing Settings.',
    },
    previousPlan: null, revisionsLeft: 2, sessions: [], activity: [], observedAt: at,
    pieces: [
      { ...other, id: 'opener', ordinal: 1, title: 'Remember the opener', state: 'ready', dependsOn: [] },
      piece, { ...other, state: acceptedRisk ? 'implementing' : 'pending' },
    ],
    actions: { approve: no, requestChanges: no, reject: no, retryPlanning: no, recheck: no, stop: yes },
  };
}

let target: HTMLDivElement;
let app: ReturnType<typeof mount>;
const original = location.href;
beforeEach(async () => {
  await page.viewport(1080, 720);
  target = document.createElement('div');
  document.body.append(target);
});
afterEach(async () => {
  await unmount(app);
  target.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  history.replaceState(null, '', original);
});

function show(review = disclosure(), ports: Partial<ShellPorts> = {}) {
  const pull: LivePull = {
    number: 312, url: 'https://example.test/pull/312', title: 'Restore dialog focus', state: 'open',
    draft: true, merged: false, mergeable: true, mergeableState: null, headRef: 'settings-focus', baseRef: 'main',
    headSha: head, additions: 26, deletions: 7, changedFiles: 1, filesComplete: true,
    files: [{ path: 'src/settings/Dialog.ts', previousPath: null }],
    checks: { items: [], total: 1, passed: 1, failed: 0, pending: 0 }, documents: { plan: null, adr: null },
  };
  const reads: { url: string; signal: AbortSignal }[] = [];
  const posts: { url: string; body: RunActionDto }[] = [];
  const server = {
    detail: snapshot(review), pull, reads, posts, review,
    read: (): Response | Promise<Response> => Response.json(server.review),
    action: (): Response | Promise<Response> => Response.json({ operationId: 'receipt' }, { status: 202 }),
    refresh: (): Response => Response.json(server.detail),
  };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url === '/api/runs/run-1/pull') return Response.json({ pull });
    if (url.startsWith('/api/runs/run-1/pull/file?')) return Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 });
    if (url.includes('/piece-decisions/')) {
      reads.push({ url, signal: init.signal! });
      return server.read();
    }
    if (url === '/api/runs/run-1/refresh') return Response.json(server.detail);
    if (init.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return server.action();
    }
    return server.refresh();
  });
  app = mount(RunDetailPage, { target, props: { runId: 'run-1' }, context: shellContext(ports) });
  return server;
}

const decision = page.getByRole('region', { name: 'Piece 2 decision' });
const button = (name: string) => page.getByRole('button', { name, exact: true });
const fix = button('Run another fix and review');
const accept = button('Continue with finding…');
const confirm = button('Accept finding and continue');
const guidance = page.getByRole('textbox', { name: /Guidance for the implementer/ });
const refresh = button('Refresh run');
const tab = (name: string) => page.getByRole('tab', { name, exact: true });
const binding = { decisionId: 'choice:1', pieceId: 'focus', expectedHeadSha: head, reviewAttempt: 3 };

it('keeps the evidence and actions together above the tabs, with a single keyboard target from Pieces', async () => {
  const server = show();
  await expect.element(fix).toBeVisible();
  const tabs = page.getByRole('tablist', { name: 'Run views' });
  const stages = page.getByRole('list', { name: 'Run stages' });
  const stageTop = (name: string) => stages.getByText(name, { exact: true }).element().getBoundingClientRect().top;
  expect(stageTop('Review')).toBeCloseTo(stageTop('Approve'), 0);
  expect(decision.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(tabs.element().getBoundingClientRect().top);
  expect(fix.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
  await expect.element(decision).toMatchTextContent(/Review 3.*2 of 2 automatic fixes used/);
  await expect.element(decision).toMatchTextContent('Piece 3 is waiting');
  await expect.element(decision).toMatchTextContent(/Reviewed code 9c7d1a4.*PR head 82ef61d/);
  expect(decision.element().textContent).toMatch(/independent review.*credits/i);
  await expect.element(button('Stop run')).toBeVisible();
  expect(decision.getByRole('button', { name: 'Stop run' }).query()).toBeNull();
  await tab('Files').click();
  await expect.element(fix).toBeVisible();
  await tab('Pieces').click();
  const link = page.getByRole('link', { name: 'Review evidence' });
  await expect.element(link).toHaveAttribute('href', '#pending-decision-choice%3A1');
  expect(fix.elements()).toHaveLength(1);
  expect(target.textContent).not.toMatch(/3\/2|3 of 2|No open findings/);
  await link.click();
  await expect.element(decision).toHaveFocus();
  await expect.element(tab('Pieces')).toHaveAttribute('aria-selected', 'true');
  await refresh.click();
  await expect.element(fix).toBeEnabled();
  expect(server.reads.map(({ url }) => url)).toEqual(['/api/runs/run-1/piece-decisions/choice%3A1']);
  expect(server.posts).toEqual([]);
});

it('shows all mixed blockers as text and only links safe check evidence on a narrow screen', async () => {
  await page.viewport(390, 844);
  const path = `src/${'section'.repeat(41)}.ts`;
  show(disclosure({
    findings: [finding, { source: 'review', severity: 'medium', path, summary: '<b>Regression</b>',
      evidence: null, criterion: null, suggestion: 'Cover the independent regression.' }],
    nativeFindingCount: 3, nativeHeadSha: '91ac900'.padEnd(40, 'c'),
    nativeFeedback: [
      { source: 'inline_comment', path, line: 35, body: '<img alt="bad">Focus on the opener.' },
      { source: 'review_body', path: 'src/close.ts', body: 'Close via keyboard.' },
      { source: 'pull_comment', body: 'The nested dialog also loses focus.' },
    ],
    failedChecks: [
      check,
      { ...check, name: 'Lint', outcome: 'timed_out', url: 'http://example.test/checks/2' },
      { ...check, name: 'Build', url: 'https://user@example.test/checks/3' },
      { ...check, name: 'Styles', url: null },
    ],
  }));
  await expect.element(button('Continue with findings and failed checks…')).toBeVisible();
  for (const text of ['5 findings', '4 failed checks', 'High', 'src/settings/Dialog.ts:84', criterion, evidence,
    finding.suggestion, '<b>Regression</b>', '91ac900', `${path}:35`, '<img alt="bad">Focus on the opener.',
    'Close via keyboard.', 'The nested dialog also loses focus.', 'Keyboard navigation', 'Lint', 'Styles']) {
    expect(decision.element().textContent).toContain(text);
  }
  expect(decision.element().querySelector('img, b')).toBeNull();
  const evidenceLink = decision.getByRole('link');
  await expect.element(evidenceLink).toHaveAttribute('href', 'https://example.test/checks/1');
  await expect.element(evidenceLink).toHaveAttribute('rel', 'noopener noreferrer');
  expect(decision.element().scrollWidth).toBeLessThanOrEqual(decision.element().clientWidth);
  expect(decision.element().getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
  await button('Continue with findings and failed checks…').click();
  await expect.element(page.getByRole('group', { name: 'Confirm acceptance' })).toMatchTextContent('5 findings and 4 failed checks');
});

it('does not use the capped detail preview as the decision disclosure', async () => {
  const server = show(disclosure({
    findings: Array.from({ length: 20 }, (_, i) => ({ ...finding, summary: `Blocker number ${i + 1}` })),
  }));
  server.detail.pieces[1]!.review = { verdict: 'changes_requested', findings: [], truncated: true };
  await expect.element(button('Continue with findings…')).toBeEnabled();
  await expect.element(decision.getByText('Blocker number 20')).toBeVisible();
  expect(decision.element().textContent).toContain('20 findings');
  expect(target.textContent).not.toContain('No open findings');
});

it('allows one checks-only recheck without guidance or a second fix, then shows the new choice', async () => {
  const server = show(disclosure({
    findings: [], reason: 'unrelated_failures', automaticFixesUsed: 0, reviewAttempt: 1,
    criteriaChecks: [{ index: 1, criterion, status: 'pass', evidence: 'Both close paths restore focus.' }],
    failedChecks: [{ ...check, attribution: 'unrelated', unrelated: { beforeRef: 'before-42', afterRef: 'after-42' } }],
  }));
  await expect.element(button('Continue with failed check…')).toBeVisible();
  await expect.element(decision).toMatchTextContent('verified at the start');
  expect(decision.element().textContent).toMatch(/before-42.*after-42/);
  await expect.element(decision).toMatchTextContent('0 of 2 automatic fixes used');
  expect(accept.query()).toBeNull();
  await page.getByText(/Guidance for the implementer/).click();
  await guidance.fill('Only for this fix');
  server.review = disclosure({ decisionId: 'new-choice', reason: 'evidence_changed' });
  server.detail = snapshot(server.review);
  await button('Recheck').click();
  await expect.element(accept).toBeEnabled();
  expect(server.posts).toEqual([{ url: '/api/runs/run-1/actions', body: {
    ...binding, action: 'recheck_piece', requestId: expect.any(String), reviewAttempt: 1,
  } }]);
  await page.getByText(/Guidance for the implementer/).click();
  await expect.element(guidance).toHaveValue('');
  expect(server.reads).toHaveLength(2);
});

it('locks a lost fix response to the same payload and suppresses duplicate clicks and post-success replay', async () => {
  const server = show();
  const first = Promise.withResolvers<Response>();
  server.action = () => first.promise;
  await expect.element(fix).toBeEnabled();
  await page.getByText(/Guidance for the implementer/).click();
  await guidance.fill('  Cover Escape.  ');
  const launch = fix.element();
  if (!(launch instanceof HTMLButtonElement)) throw new Error('No launch control');
  launch.click();
  launch.click();
  await vi.waitFor(() => expect(server.posts).toHaveLength(1));
  await expect.element(fix).toBeDisabled();
  await expect.element(guidance).toBeDisabled();
  await expect.element(accept).toBeDisabled();
  first.reject(new TypeError('Lost response'));
  const retry = button('Retry same request');
  await expect.element(retry).toBeEnabled();
  await expect.element(guidance).toHaveValue('  Cover Escape.  ');
  await expect.element(guidance).toBeDisabled();
  expect(accept.query()).toBeNull();
  expect(server.posts).toEqual([{ url: '/api/runs/run-1/actions', body: {
    ...binding, action: 'request_fix_review', requestId: expect.any(String), guidance: 'Cover Escape.',
  } }]);
  server.action = () => Response.json({ operationId: 'ok' }, { status: 202 });
  server.refresh = () => new Response(null, { status: 503 });
  await retry.click();
  await expect.element(page.getByText(/One fix and independent review requested/)).toBeVisible();
  expect(server.posts[1]!.body).toEqual(server.posts[0]!.body);
  expect(server.posts).toHaveLength(2);
  expect(retry.query()).toBeNull();
  expect(fix.query()).toBeNull();
});

it('keeps editable guidance after a confirmed refusal and submits a fresh request after correction', async () => {
  const server = show(disclosure({ reviewAttempt: 6, ownerCycles: 4, reason: 'owner_cycle' }));
  server.action = () => Response.json({ code: 'INVALID_REQUEST' }, { status: 400 });
  await expect.element(fix).toBeEnabled();
  expect(decision.element().textContent).toMatch(/Review 6.*4 owner requests/);
  await page.getByText(/Guidance for the implementer/).click();
  await guidance.fill('First try');
  await fix.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent('could not be completed');
  await expect.element(guidance).toBeEnabled();
  await expect.element(guidance).toHaveValue('First try');
  await guidance.fill('  ');
  await userEvent.keyboard('{Control>}{Enter}{/Control}');
  await vi.waitFor(() => expect(server.posts).toHaveLength(2));
  expect(server.posts[1]!.body).toEqual({
    ...binding, action: 'request_fix_review', requestId: expect.any(String), reviewAttempt: 6,
  });
  expect(server.posts[1]!.body.requestId).not.toBe(server.posts[0]!.body.requestId);
});

it('confirms only the shown revision, retaining the accepted finding after the run advances', async () => {
  const server = show();
  await expect.element(accept).toBeVisible();
  await page.getByText(/Guidance for the implementer/).click();
  await guidance.fill('Not for acceptance');
  await accept.click();
  const cancel = button('Cancel');
  await expect.element(cancel).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(accept).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  const group = page.getByRole('group', { name: 'Confirm acceptance' });
  await expect.element(group).toMatchTextContent(/piece 2.*9c7d1a4.*82ef61d/i);
  expect(group.element().textContent).toMatch(/required checks.*merge/i);
  await refresh.click();
  await expect.element(confirm).toBeEnabled();
  expect(server.posts).toEqual([]);
  expect(server.reads).toHaveLength(1);
  server.review = disclosure({
    acceptedRisk: true, status: 'accepted',
    actions: { requestFixReview: no, acceptPieceRisk: no, recheckPiece: no },
  });
  server.detail = snapshot(server.review);
  server.pull.headSha = 'e'.repeat(40);
  await confirm.click();
  await expect.element(decision).not.toBeInTheDocument();
  expect(server.posts).toEqual([{ url: '/api/runs/run-1/actions', body: {
    ...binding, action: 'accept_piece_risk', requestId: expect.any(String),
  } }]);
  await tab('Pieces').click();
  await expect.element(page.getByText('Risk accepted', { exact: true })).toBeVisible();
  expect(server.reads).toHaveLength(1);
  await button('Show accepted evidence').click();
  const history = page.getByRole('region', { name: 'Accepted risk for piece 2' });
  await expect.element(history).toMatchTextContent(finding.suggestion);
  expect(history.element().textContent).toMatch(/9c7d1a4.*82ef61d/);
  expect(history.getByRole('button').query()).toBeNull();
  expect(server.reads).toHaveLength(2);
});

it('retires confirmation and guidance when a stale command refreshes to a different decision', async () => {
  const server = show();
  await expect.element(accept).toBeEnabled();
  await page.getByText(/Guidance for the implementer/).click();
  await guidance.fill('Old guidance');
  await accept.click();
  server.action = () => Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 409 });
  server.review = disclosure({ decisionId: 'replacement', reviewAttempt: 4, ownerCycles: 1 });
  server.detail = snapshot(server.review);
  await confirm.click();
  await expect.element(decision).toMatchTextContent(/Review 4.*1 owner request/);
  expect(confirm.query()).toBeNull();
  await page.getByText(/Guidance for the implementer/).click();
  await expect.element(guidance).toHaveValue('');
  expect(server.posts).toHaveLength(1);
  expect(server.reads).toHaveLength(2);
});

it('withdraws confirmation on a changed live head and still offers a deliberate read-only recheck', async () => {
  const server = show();
  await expect.element(accept).toBeEnabled();
  await accept.click();
  server.pull.headSha = 'c'.repeat(40);
  await refresh.click();
  await expect.element(decision).toMatchTextContent('pull request changed');
  expect(confirm.query()).toBeNull();
  expect(fix.query()).toBeNull();
  await expect.element(button('Recheck')).toBeEnabled();
  expect(server.posts).toEqual([]);
});

it('aborts superseded evidence and ignores a late response after losing ownership', async () => {
  const server = show();
  const delayed = Promise.withResolvers<Response>();
  server.read = () => delayed.promise;
  await expect.element(decision).toMatchTextContent('Loading');
  expect(fix.query()).toBeNull();
  server.detail.ownership = { syncMode: 'mirrored', deviceId: 'other', deviceName: 'Other machine', epoch: 4 };
  await refresh.click();
  await expect.element(page.getByText(/read-only on this device/)).toBeVisible();
  expect(server.reads[0]!.signal.aborted).toBe(true);
  delayed.resolve(Response.json(server.review));
  await tab('Pieces').click();
  expect(decision.query()).toBeNull();
  expect(page.getByRole('link', { name: 'Review evidence' }).query()).toBeNull();
  expect(server.posts).toEqual([]);
});

it('forgets an uncertain command when authority changes, even if the same choice is shown later', async () => {
  const server = show();
  server.action = () => new Response(null, { status: 503 });
  await expect.element(fix).toBeEnabled();
  await page.getByText(/Guidance for the implementer/).click();
  await guidance.fill('Only on this device');
  await fix.click();
  const retry = button('Retry same request');
  await expect.element(retry).toBeEnabled();
  server.detail.ownership = { syncMode: 'mirrored', deviceId: 'other', deviceName: null, epoch: 4 };
  await refresh.click();
  await expect.element(decision).not.toBeInTheDocument();
  server.detail = snapshot(server.review);
  await refresh.click();
  await expect.element(fix).toBeEnabled();
  await page.getByText(/Guidance for the implementer/).click();
  await expect.element(guidance).toHaveValue('');
  expect(retry.query()).toBeNull();
  expect(server.posts).toHaveLength(1);
});

it('does not replace evidence on its own after a rate limit, failed read or changed snapshot', async () => {
  const server = show();
  server.read = () => Response.json({ code: 'RATE_LIMITED' }, { status: 429 });
  const retry = button('Retry evidence');
  await expect.element(retry).toBeEnabled();
  await expect.element(decision).toMatchTextContent('Rate limit');
  await refresh.click();
  await expect.element(refresh).toBeEnabled();
  expect(server.reads).toHaveLength(1);
  server.read = () => Promise.reject(new TypeError('Offline'));
  await retry.click();
  await expect.element(decision).toMatchTextContent('could not be loaded');
  server.read = () => Response.json(disclosure({ decisionId: 'obsolete' }));
  await retry.click();
  await expect.element(decision).toMatchTextContent('run changed');
  expect(accept.query()).toBeNull();
  server.read = () => Response.json(server.review);
  await retry.click();
  await expect.element(fix).toBeEnabled();
  expect(server.reads).toHaveLength(4);
  expect(server.posts).toEqual([]);
});

it.each([
  { status: 'unavailable', reasonCode: 'NATIVE_REVIEW_UNAVAILABLE', nativeFeedback: null, nativeFindingCount: 2 },
  { status: 'stale', reasonCode: 'EVIDENCE_CHANGED' },
] as const)('never acts blindly on $status evidence, but offers the available recheck', async (patch) => {
  const blocked = { available: false, reasonCode: patch.reasonCode } as const;
  const server = show(disclosure({ ...patch, actions: {
    requestFixReview: blocked, acceptPieceRisk: blocked, recheckPiece: yes,
  } }));
  await expect.element(button('Recheck')).toBeEnabled();
  expect(decision.element().textContent).toMatch(/unavailable|evidence changed/i);
  expect(target.textContent).not.toContain(patch.reasonCode);
  expect(fix.query()).toBeNull();
  expect(accept.query()).toBeNull();
  expect(server.posts).toEqual([]);
});

it.each([
  { reviewAttempt: 5 }, { ownershipEpoch: 1 }, { pieceId: 'another' }, { findings: null, criteriaChecks: null },
  { nativeFeedback: null }, { findings: [] },
])('does not authorize an inconsistent disclosure %j', async (patch) => {
  const server = show();
  server.review = disclosure(patch);
  await expect.element(button('Retry evidence')).toBeEnabled();
  expect(fix.query()).toBeNull();
  expect(accept.query()).toBeNull();
  expect(decision.element().textContent).not.toMatch(/0 findings/);
});

it('explains individual action preconditions while keeping a permitted acceptance', async () => {
  show(disclosure({ actions: {
    requestFixReview: { available: false, reasonCode: 'CHECK_EVIDENCE_TOO_LARGE' },
    acceptPieceRisk: yes, recheckPiece: { available: false, reasonCode: 'SESSION_ACTIVE' },
  } }));
  await expect.element(accept).toBeEnabled();
  await expect.element(decision).toMatchTextContent('failed checks is too large');
  await expect.element(decision).toMatchTextContent('active session');
  expect(fix.query()).toBeNull();
  expect(button('Recheck').query()).toBeNull();
});

it('drops the decision if the evidence read reports an expired session', async () => {
  const server = show();
  server.read = () => new Response(null, { status: 401 });
  await expect.element(page.getByText('Sign in to open this run')).toBeVisible();
  expect(decision.query()).toBeNull();
});

it('does not leave private evidence and a confirmed command on screen after a denied detail poll', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const server = show();
  await accept.click();
  await expect.element(confirm).toBeEnabled();
  server.refresh = () => Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
  await vi.advanceTimersByTimeAsync(10_000);
  await expect.element(page.getByText('Run unavailable')).toBeVisible();
  expect(confirm.query()).toBeNull();
  expect(target.textContent).not.toContain(finding.summary);
  expect(server.posts).toEqual([]);
});

it('clears the accepted-risk confirmation when a file reveals a changed revision', async () => {
  const server = show();
  await accept.click();
  server.pull.baseSnapshot = 'b'.repeat(64);
  server.pull.files = [{ path: 'src/key.ts', previousPath: null, fileId: '1'.repeat(64), fileProof: '2'.repeat(64) }];
  await refresh.click();
  await expect.element(confirm).toBeEnabled();
  await tab('Files').click();
  await expect.element(decision).toMatchTextContent(/pull request changed/i);
  expect(confirm.query()).toBeNull();
  expect(fix.query()).toBeNull();
  expect(server.posts).toEqual([]);
});

it('holds an uncertain acceptance for exact replay, not a fix based on stale evidence', async () => {
  const server = show();
  server.action = () => new Response(null, { status: 408 });
  await accept.click();
  await confirm.click();
  const retry = button('Retry same request');
  await expect.element(retry).toBeEnabled();
  await retry.click();
  await vi.waitFor(() => expect(server.posts).toHaveLength(2));
  expect(server.posts[1]).toEqual(server.posts[0]);
  expect(server.posts[1]!.body.action).toBe('accept_piece_risk');
  expect(fix.query()).toBeNull();
  server.pull.headSha = 'a'.repeat(40);
  await refresh.click();
  await expect.element(decision).toMatchTextContent(/pull request changed/i);
  expect(retry.query()).toBeNull();
  expect(server.posts).toHaveLength(2);
});

it('never attaches the outcome of an obsolete write to its replacement during a poll', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const lost = Promise.withResolvers<Response>();
  const server = show();
  server.action = () => lost.promise;
  await fix.click();
  await vi.waitFor(() => expect(server.posts).toHaveLength(1));
  server.review = disclosure({ decisionId: 'fresh', reviewAttempt: 7, ownerCycles: 5 });
  server.detail = snapshot(server.review);
  await vi.advanceTimersByTimeAsync(10_000);
  await expect.element(decision).toMatchTextContent('Review 7');
  lost.reject(new TypeError('Lost response'));
  await expect.element(fix).toBeEnabled();
  expect(button('Retry same request').query()).toBeNull();
  expect(page.getByRole('alert').query()).toBeNull();
  expect(server.reads).toHaveLength(2);
});

it('keeps the new decision active when a cancelled evidence read later reports sign-out', async () => {
  const server = show();
  const old = Promise.withResolvers<Response>();
  server.read = () => old.promise;
  await expect.element(decision).toMatchTextContent('Loading');
  server.review = disclosure({ decisionId: 'current', reviewAttempt: 5, ownerCycles: 2 });
  server.detail = snapshot(server.review);
  server.read = () => Response.json(server.review);
  await refresh.click();
  await expect.element(fix).toBeEnabled();
  expect(server.reads[0]!.signal.aborted).toBe(true);
  old.resolve(new Response(null, { status: 401 }));
  await tab('Pieces').click();
  await expect.element(decision).toMatchTextContent('Review 5');
  expect(server.reads).toHaveLength(2);
});

it('guards an unsent decision draft across polls and discards it on confirmed leave', async () => {
  const nav = createNavigation(async () => true);
  try {
    const server = show(disclosure(), { guardLeave: nav.guardLeave });
    await page.getByText(/Guidance for the implementer/).click();
    const draft = 'Cover keyboard navigation too.';
    await guidance.fill(draft);
    await refresh.click();
    await expect.element(guidance).toHaveValue(draft);
    expect(JSON.stringify([sessionStorage, localStorage, history.state])).not.toContain(draft);
    await nav.go('/runs');
    await expect.element(guidance).toHaveValue('');
    expect(server.posts).toEqual([]);
  } finally { nav.dispose(); }
});

it('keeps an accepted checks-only history read-only when original native feedback is missing', async () => {
  const unavailable = { available: false, reasonCode: 'DECISION_CLOSED' } as const;
  const server = show(disclosure({
    acceptedRisk: true, status: 'unavailable', reasonCode: 'NATIVE_REVIEW_UNAVAILABLE',
    nativeHeadSha: head, nativeFeedback: null, nativeFindingCount: 0, findings: [], failedChecks: [check],
    actions: { requestFixReview: unavailable, acceptPieceRisk: unavailable, recheckPiece: unavailable },
  }));
  server.detail.pieces[1]!.state = 'merged';
  await tab('Pieces').click();
  await button('Show accepted evidence').click();
  const history = page.getByRole('region', { name: 'Accepted risk for piece 2' });
  await expect.element(history).toMatchTextContent(/accepted this risk/i);
  await expect.element(history).toMatchTextContent(/native review feedback is unavailable/i);
  await expect.element(history).toMatchTextContent('Keyboard navigation');
  expect(button('Recheck').query()).toBeNull();
  expect(fix.query()).toBeNull();
  expect(accept.query()).toBeNull();
  await button('Hide accepted evidence').click();
  expect(history.query()).toBeNull();
  expect(server.posts).toEqual([]);
});

it('does not invent a count, recheck or approval when no original verdict is available', async () => {
  const blocked = { available: false, reasonCode: 'VERDICT_UNAVAILABLE' } as const;
  show(disclosure({
    findings: null, criteriaChecks: null, status: 'unavailable', reasonCode: null,
    actions: { requestFixReview: blocked, acceptPieceRisk: blocked, recheckPiece: blocked },
  }));
  await expect.element(button('Retry evidence')).toBeVisible();
  await expect.element(decision).toMatchTextContent(/Review evidence unavailable/);
  expect(decision.element().textContent).not.toMatch(/0 findings|approved|VERDICT_UNAVAILABLE/i);
  expect(page.getByRole('region', { name: 'Review evidence' }).query()).toBeNull();
  expect(button('Recheck').query()).toBeNull();
});

it('does not offer an obsolete decision from a stale queue entry for the same piece', async () => {
  const server = show();
  await expect.element(fix).toBeEnabled();
  server.detail.pieces[1]!.decisionId = 'new-decision';
  await refresh.click();
  await expect.element(decision).not.toBeInTheDocument();
  await tab('Pieces').click();
  expect(page.getByRole('link', { name: 'Review evidence' }).query()).toBeNull();
  expect(server.reads).toHaveLength(1);
});

it('requires fresh evidence and confirmation after a refusal with the same decision id', async () => {
  const server = show();
  server.action = () => Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 409 });
  await accept.click();
  await confirm.click();
  const retry = button('Retry evidence');
  await expect.element(retry).toBeEnabled();
  expect(confirm.query()).toBeNull();
  expect(fix.query()).toBeNull();
  await retry.click();
  await expect.element(accept).toBeEnabled();
  expect(server.posts).toHaveLength(1);
  await accept.click();
  await expect.element(confirm).toBeEnabled();
  expect(server.reads).toHaveLength(2);
});

it('keeps original check failures visible when the stored review is incomplete', async () => {
  const denied = { available: false, reasonCode: 'VERDICT_UNAVAILABLE' } as const;
  show(disclosure({
    findings: null, criteriaChecks: null, failedChecks: [check], status: 'unavailable', reasonCode: denied.reasonCode,
    actions: { requestFixReview: denied, acceptPieceRisk: denied, recheckPiece: denied },
  }));
  await expect.element(button('Retry evidence')).toBeVisible();
  await expect.element(decision).toMatchTextContent('Keyboard navigation');
  expect(decision.element().textContent).not.toContain('0 findings');
  expect(button('Recheck').query()).toBeNull();
});

it('offers a credit-free recheck but not acceptance when only a fix is authorized', async () => {
  const server = show(disclosure({
    reason: 'unchanged_fix', automaticFixesUsed: 1, actions: {
      requestFixReview: yes, acceptPieceRisk: { available: false, reasonCode: 'CHECK_EVIDENCE_TOO_LARGE' }, recheckPiece: yes,
    },
  }));
  await expect.element(fix).toBeEnabled();
  expect(accept.query()).toBeNull();
  await expect.element(decision).toMatchTextContent(/fix made no changes/i);
  await expect.element(decision).toMatchTextContent(/Cannot accept risk.*too large/);
  await expect.element(decision).toMatchTextContent(/Recheck.*without starting an agent/);
  expect(server.posts).toEqual([]);
});

it('keeps the decision controls reachable without horizontal scrolling in the production shell', async () => {
  const { default: AppShell } = await import('../../../shell/AppShell.svelte');
  const server = show();
  await expect.element(fix).toBeEnabled();
  await unmount(app);
  const run = server.detail.run;
  const runWire = fetch;
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => {
    if (url.startsWith('/api/runs/run-1')) return runWire(url, options);
    if (url === '/api/build') return Promise.resolve(Response.json({ revision: null, builtAt: null, runUrl: null }));
    if (url === '/api/me') return Promise.resolve(Response.json({ user: { id: 'demo', displayName: 'Owner' }, accounts: [] }));
    if (url === '/api/connections' || url === '/api/access-checks') return Promise.resolve(Response.json({ items: [{
      id: 'local', repoId: 'repo', name: 'settings', provider: 'github', host: 'github.com',
      repositoryUrl: 'https://github.com/sandbox/settings', accountLabel: 'Owner', state: 'connected', access: 'checked',
    }] }));
    if (url.startsWith('/api/runs?')) return Promise.resolve(Response.json({
      runs: [{ ...run, repoName: 'sandbox/settings', repoId: 'repo', pendingItems: server.detail.pendingItems }], unchecked: [],
      summary: { runsInFlight: 1, activeSessions: 0, needsYouRuns: 1, needsYouHasDecision: true, credits: run.usage },
    }));
    return Promise.resolve(Response.json({ items: [], runners: [], nextCursor: null }));
  });
  history.replaceState(null, '', '/runs/run-1');
  app = mount(AppShell, { target });
  await expect.element(fix).toBeEnabled();
  for (const [width, height] of [[1080, 720], [390, 844]] as const) {
    await page.viewport(width, height);
    await document.fonts.ready;
    window.scrollTo(0, 0);
    await expect.poll(() => window.innerWidth).toBe(width);
    const region = decision.element().getBoundingClientRect();
    const primary = fix.element().getBoundingClientRect();
    const tabs = page.getByRole('tablist', { name: 'Run views' }).element().getBoundingClientRect();
    expect(primary.bottom).toBeLessThanOrEqual(region.bottom);
    if (width === 1080) expect(tabs.bottom).toBeLessThanOrEqual(height);
    if (width === 390) {
      decision.element().scrollIntoView({ block: 'start' });
      expect(fix.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
    }
    expect(document.body.scrollWidth).toBeLessThanOrEqual(width);
  }
});
