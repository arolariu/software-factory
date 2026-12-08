import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { shellContext } from '../shell/context.js';
import type { RunDetail } from './control-room-client.js';
import RunDetailPage from './RunDetailPage.svelte';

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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });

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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({ reportFreshness }) });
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Check the pull request on GitHub. ·')).toBeVisible();
  expect(target.textContent).not.toContain('then recheck');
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({ refreshSummary: vi.fn() }) });
  await expect.element(page.getByText('Premium requests', { exact: true })).toBeVisible();
  expect(page.getByText('Premium requests', { exact: true }).element().parentElement?.textContent).toContain('3');
});

it('renders the 6-station strip, pinned plan approval, all 5 tabs, in-place piece evidence, and actions', async () => {
  const posts: { url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    return Response.json(sampleDetail);
  }));
  const refreshSummary = vi.fn();
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({ refreshSummary }) });

  await expect.element(page.getByRole('heading', { name: /#43 Retry stalled imports/ })).toBeVisible();
  await expect.element(page.getByText('Resolve conflicts', { exact: true })).toBeVisible();
  await expect.element(page.getByText(/This pull request also changes 1 file outside the plan documents/)).toBeVisible();

  // Expand piece 1 in place, then collapse, then expand piece 2 (dependsOn)
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await expect.element(page.getByText('handles backoff')).toBeVisible();
  await expect.element(page.getByText('src/retry.ts:12')).toBeVisible();
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await page.getByRole('button', { name: 'Timeout telemetry' }).click();
  await expect.element(page.getByText('Depends on: p1')).toBeVisible();

  // Switch across all 5 tabs
  await page.getByRole('tab', { name: /Plan/ }).click();
  await expect.element(page.getByText(/Changes from v1:/)).toBeVisible();
  await page.getByRole('tab', { name: /Sessions/ }).click();
  await expect.element(page.getByText('Open task')).toBeVisible();
  await page.getByRole('tab', { name: /Activity/ }).click();
  await expect.element(page.getByText('Plan v2 ready')).toBeVisible();
  await page.getByRole('tab', { name: 'Cost', exact: true }).click();
  await expect.element(page.getByText("GitHub's report")).toBeVisible();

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
  await page.getByRole('button', { name: 'Send revision request' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-43/plan-decisions' && (p.body as { decision: string }).decision === 'request_changes')).toBe(true));

  // Reject plan confirmation: cancel then confirm
  await page.getByRole('button', { name: 'Reject plan' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Reject plan' }).click();
  await page.getByRole('button', { name: 'Confirm reject' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-43/plan-decisions' && (p.body as { decision: string }).decision === 'reject')).toBe(true));

  // Retry piece from Pieces tab + Activity filters
  await page.getByRole('tab', { name: /Pieces/ }).click();
  await page.getByRole('button', { name: 'Retry piece' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-43/actions' && (p.body as { action: string }).action === 'retry_piece')).toBe(true));
  await page.getByRole('button', { name: 'All activity →' }).click();
  await page.getByLabelText('Filter activity by piece').selectOptions('p1');
  await page.getByLabelText('Filter activity by kind').selectOptions('state');
  await expect.element(page.getByText('Working')).toBeVisible();
  await page.getByLabelText('Filter activity by kind').selectOptions('effect');
  await expect.element(page.getByText('No activity entries match this filter.')).toBeVisible();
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
      fact: 'Failed · CONFLICT_CHECKS_FAILED',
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
    instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText("Waiting for Copilot's pull request")).toBeVisible();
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Paused by owner')).toBeVisible();
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await expect.element(page.getByText('No open findings.')).toBeVisible();
  await expect.element(page.getByText('#50')).toBeVisible();
  await page.getByRole('tab', { name: /Plan/ }).click();
  await expect.element(page.getByText(/removed/)).toBeVisible();
  await page.getByRole('tab', { name: /Sessions/ }).click();
  await page.getByRole('tab', { name: 'Cost', exact: true }).click();
  await expect.element(page.getByText('Copilot SDK')).toBeVisible();
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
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
    instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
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

it('shows signed-out and unavailable states cleanly', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to open this run')).toBeVisible();
  await unmount(instance);

  const failFetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', failFetch);
  instance = mount(RunDetailPage, { target, props: { runId: 'missing' }, context: shellContext({}) });
  await expect.element(page.getByText('Run unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await vi.waitFor(() => expect(failFetch.mock.calls.length).toBeGreaterThanOrEqual(2));
});

it('enhances and submits additional instructions without disturbing the merge action', async () => {
  const pull = {
    number: 84, url: 'https://github.com/contoso/catalog-api/pull/84', title: 'Ready PR',
    state: 'open', draft: false, merged: false, mergeable: true, mergeableState: 'clean',
    headRef: 'branch', baseRef: 'main', headSha: 'head-1', additions: 1, deletions: 0, changedFiles: 1,
    files: [], filesComplete: true, checks: { passed: 0, failed: 0, pending: 0, total: 0, items: [] },
    documents: { plan: null, adr: null, planTruncated: false, adrTruncated: false },
  };
  let detail: RunDetail = {
    ...sampleDetail, run: { ...sampleDetail.run, state: 'ready_for_review' },
    pendingItems: [{
      id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #84',
      pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z', actionLabel: 'Review & merge', externalUrl: null,
    }],
    actions: { ...sampleDetail.actions, merge: ok, additionalPass: ok },
  };
  const posts: { url: string; body: Record<string, string> }[] = [];
  let resolveEnhancement: ((response: Response) => void) | undefined;
  let delayEnhancement = false;
  let failEnhancement = false;
  let enhancementSignal: AbortSignal | undefined;
  let failPass = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/pull')) return Response.json({ pull });
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      if (url.endsWith('/enhance')) {
        enhancementSignal = init.signal ?? undefined;
        if (failEnhancement) return Response.json({ code: 'DRAFT_TIMEOUT' }, { status: 504 });
        if (delayEnhancement) return new Promise<Response>((resolve) => { resolveEnhancement = resolve; });
        return Response.json({ prompt: 'Improved instructions' });
      }
      if (url.endsWith('/actions')) {
        detail = {
          ...detail, actions: { ...detail.actions, merge: off, additionalPass: off },
          additionalPasses: [{
            number: 1, pullNumber: 84, expectedHeadSha: 'head-1', state: 'running', sessionId: 's3',
            outcome: null, headChanged: null, createdAt: '2026-12-03T12:00:00.000Z', updatedAt: '2026-12-03T12:00:00.000Z',
          }],
          sessions: [...detail.sessions, { id: 's3', role: 'additional_pass', pieceId: null, model: 'auto',
            state: 'in_progress', observedAt: null, url: 'https://github.com/contoso/catalog-api/tasks/3', usage: null }],
        };
        if (failPass) { failPass = false; return Response.json({ code: 'SERVER_ERROR' }, { status: 503 }); }
        return Response.json({ operationId: 'op-1' }, { status: 202 });
      }
    }
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  const input = page.getByLabelText('Additional instructions for Copilot (optional)');
  const enhance = page.getByRole('button', { name: 'Enhance with AI' });
  const submit = page.getByRole('button', { name: 'Run additional pass' });
  await expect.element(submit).toBeDisabled();
  await expect.element(enhance).toBeDisabled();
  await expect.element(page.getByRole('button', { name: 'Merge pull request' })).toBeEnabled();
  await page.getByRole('button', { name: 'Merge pull request' }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(posts).toHaveLength(0);

  await input.fill(' '.repeat(2));
  await expect.element(submit).toBeDisabled();
  await input.fill('x'.repeat(4001));
  await expect.element(enhance).toBeDisabled();
  await expect.element(submit).toBeDisabled();
  await input.fill('  Exact original 😀  ');
  await enhance.click();
  await expect.element(input).toHaveValue('Improved instructions');
  await input.fill('Edited rewrite');
  await page.getByRole('button', { name: 'Undo enhancement' }).click();
  await expect.element(input).toHaveValue('  Exact original 😀  ');

  failEnhancement = true;
  await enhance.click();
  await expect.element(page.getByText('Enhancement could not be completed. Your instructions are unchanged. Try again.')).toBeVisible();
  await expect.element(input).toHaveValue('  Exact original 😀  ');
  failEnhancement = false;
  delayEnhancement = true;
  const enhancementCount = posts.filter(({ url }) => url.endsWith('/enhance')).length;
  const button = enhance.element() as HTMLButtonElement;
  button.click();
  button.click();
  await vi.waitFor(() => expect(resolveEnhancement).toBeDefined());
  expect(posts.filter(({ url }) => url.endsWith('/enhance'))).toHaveLength(enhancementCount + 1);
  await expect.element(page.getByRole('button', { name: 'Enhancing…' })).toBeDisabled();
  await input.fill('Keep this edit');
  resolveEnhancement!(Response.json({ prompt: 'Stale rewrite' }));
  await expect.element(enhance).toBeEnabled();
  await expect.element(input).toHaveValue('Keep this edit');

  await submit.click();
  await expect.element(page.getByText('The request was not confirmed. Retry to check the same request.')).toBeVisible();
  await expect.element(input).toBeDisabled();
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByText(/Additional pass #1 · Running/)).toBeVisible();
  await submit.click();
  await expect.element(page.getByText(/Additional pass #1 · Running/)).toBeVisible();
  const requests = posts.filter(({ url }) => url.endsWith('/actions'));
  expect(requests).toHaveLength(2);
  expect(requests[0]!.body).toEqual(requests[1]!.body);
  expect(requests[0]!.body).toMatchObject({ action: 'additional_pass', prompt: 'Keep this edit', expectedHeadSha: 'head-1' });
  await expect.element(page.getByRole('link', { name: 'Open Copilot session' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Merge pull request' })).toBeDisabled();
  await expect.element(submit).toBeDisabled();

  detail = {
    ...detail, actions: { ...detail.actions, merge: ok, additionalPass: ok },
    additionalPasses: [{ ...detail.additionalPasses![0]!, state: 'failed', outcome: 'failed' }],
  };
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByText(/Additional pass #1 · Failed/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Merge pull request' })).toBeEnabled();
  await expect.element(input).toBeEnabled();

  detail = {
    ...detail, additionalPasses: [{ ...detail.additionalPasses![0]!, state: 'completed', outcome: 'unchanged', headChanged: false }],
  };
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByText(/No changes to the pull request/)).toBeVisible();
  resolveEnhancement = undefined;
  await enhance.click();
  await vi.waitFor(() => expect(resolveEnhancement).toBeDefined());
  await unmount(instance);
  instance = undefined;
  expect(enhancementSignal?.aborted).toBe(true);
  resolveEnhancement!(Response.json({ prompt: 'Too late' }));
});

it('keeps pass admission and enhancement safe across uncertain reads and stage changes', async () => {
  const pull = {
    number: 84, url: 'https://github.com/contoso/catalog-api/pull/84', title: 'Ready PR',
    state: 'open', draft: false, merged: false, mergeable: true, mergeableState: 'clean',
    headRef: 'branch', baseRef: 'main', headSha: 'head-1', additions: 1, deletions: 0, changedFiles: 1,
    files: [], filesComplete: true, checks: { passed: 0, failed: 0, pending: 0, total: 0, items: [] },
    documents: { plan: null, adr: null, planTruncated: false, adrTruncated: false },
  };
  const ready: RunDetail = {
    ...sampleDetail, run: { ...sampleDetail.run, state: 'ready_for_review' },
    pendingItems: [{
      id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #84',
      pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z', actionLabel: 'Review & merge', externalUrl: null,
    }],
    actions: { ...sampleDetail.actions, merge: ok, additionalPass: ok },
  };
  let detail = ready;
  let resolveEnhancement: ((response: Response) => void) | undefined;
  let signal: AbortSignal | undefined;
  let attempts = 0;
  let failRead = false;
  const requests: Record<string, string>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/pull')) return Response.json({ pull });
    if (url.endsWith('/enhance')) {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => { resolveEnhancement = resolve; });
    }
    if (url.endsWith('/actions')) {
      requests.push(JSON.parse(String(init?.body)));
      attempts++;
      if (attempts === 1) return Response.json({ code: 'SERVER_ERROR' }, { status: 503 });
      if (attempts === 2) return Response.json({ code: 'PULL_HEAD_CHANGED' }, { status: 409 });
      detail = {
        ...ready, actions: { ...ready.actions, merge: off, additionalPass: off },
        additionalPasses: [{
          number: 1, pullNumber: 84, expectedHeadSha: 'head-1', state: 'running', sessionId: null,
          outcome: null, headChanged: null, createdAt: '2026-12-03T12:00:00.000Z', updatedAt: '2026-12-03T12:00:00.000Z',
        }],
      };
      failRead = true;
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    if (url.endsWith('/refresh')) return Response.json(detail);
    if (failRead) return new Response(null, { status: 503 });
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  const input = page.getByLabelText('Additional instructions for Copilot (optional)');
  await input.fill('Original instructions');
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await vi.waitFor(() => expect(resolveEnhancement).toBeDefined());
  detail = { ...ready, run: { ...ready.run, state: 'resolving_conflicts' }, pendingItems: [] };
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(input).not.toBeInTheDocument();
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  resolveEnhancement!(Response.json({ prompt: 'Stale rewrite' }));
  detail = ready;
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(input).toHaveValue('Original instructions');

  const submit = page.getByRole('button', { name: 'Run additional pass' });
  await submit.click();
  await expect.element(page.getByText('The request was not confirmed. Retry to check the same request.')).toBeVisible();
  await submit.click();
  await expect.element(input).toBeEnabled();
  expect(requests[0]).toEqual(requests[1]);
  await expect.element(page.getByRole('button', { name: 'Merge pull request' })).toBeEnabled();
  await submit.click();
  await expect.element(page.getByText('Additional pass requested. Waiting for run status.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Merge pull request' })).toBeDisabled();
  await expect.element(submit).toBeDisabled();
  failRead = false;
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByText(/Additional pass #1 · Running/)).toBeVisible();
  detail = {
    ...detail, run: { ...detail.run, state: 'resolving_conflicts' }, pendingItems: [],
    additionalPasses: [{ ...detail.additionalPasses![0]!, state: 'completed', outcome: 'changed', headChanged: true }],
  };
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(page.getByText(/Additional pass #1 · Completed/)).toBeVisible();
  await expect.element(page.getByText(/Pull request changed; checks must be verified again/)).toBeVisible();
});

const passTestPull = {
  number: 84, url: 'https://github.com/contoso/catalog-api/pull/84', title: 'Ready PR',
  state: 'open', draft: false, merged: false, mergeable: true, mergeableState: 'clean',
  headRef: 'branch', baseRef: 'main', headSha: 'head-1', additions: 1, deletions: 0, changedFiles: 1,
  files: [], filesComplete: true, checks: { passed: 0, failed: 0, pending: 0, total: 0, items: [] },
  documents: { plan: null, adr: null, planTruncated: false, adrTruncated: false },
};

it('releases a pass after a pre-dispatch CSRF failure but retains an earlier uncertain submission', async () => {
  const ready: RunDetail = {
    ...sampleDetail, run: { ...sampleDetail.run, state: 'ready_for_review' },
    pendingItems: [{ id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #84',
      pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z', actionLabel: 'Review & merge', externalUrl: null }],
    actions: { ...sampleDetail.actions, merge: ok, additionalPass: ok },
  };
  let detail = ready;
  let csrfFailure = true;
  const requests: Record<string, string>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return csrfFailure ? new Response(null, { status: 503 }) : Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/pull')) return Response.json({ pull: passTestPull });
    if (url.endsWith('/actions')) {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ code: 'SERVER_ERROR' }, { status: 503 });
    }
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  const input = page.getByLabelText('Additional instructions for Copilot (optional)');
  const submit = page.getByRole('button', { name: 'Run additional pass' });
  const merge = page.getByRole('button', { name: 'Merge pull request' });
  await input.fill('Instructions');
  await submit.click();
  await expect.element(input).toBeEnabled();
  expect(requests).toHaveLength(0);
  detail = { ...ready, actions: { ...ready.actions, additionalPass: off } };
  csrfFailure = false;
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(submit).toBeDisabled();
  await expect.element(merge).toBeEnabled();

  detail = ready;
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(submit).toBeEnabled();
  await submit.click();
  await expect.element(input).toBeDisabled();
  csrfFailure = true;
  await submit.click();
  await expect.element(page.getByText('The request was not confirmed. Retry to check the same request.')).toBeVisible();
  await expect.element(input).toBeDisabled();
  await expect.element(merge).toBeDisabled();
  csrfFailure = false;
  await submit.click();
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0]).toEqual(requests[1]);
});

it('waits for a post-receipt detail read rather than another tab’s pass', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const ready: RunDetail = {
      ...sampleDetail, run: { ...sampleDetail.run, state: 'ready_for_review' },
      pendingItems: [{ id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #84',
        pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z', actionLabel: 'Review & merge', externalUrl: null }],
      actions: { ...sampleDetail.actions, merge: ok, additionalPass: ok },
    };
    const otherPass = {
      number: 1, pullNumber: 84, expectedHeadSha: 'head-1', state: 'completed' as const, sessionId: null,
      outcome: 'unchanged' as const, headChanged: false, createdAt: '2026-12-03T12:00:00.000Z', updatedAt: '2026-12-03T12:00:00.000Z',
    };
    let detail = ready;
    let resolveAction: ((response: Response) => void) | undefined;
    let failRead = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
      if (url.endsWith('/pull')) return Response.json({ pull: passTestPull });
      if (url.endsWith('/actions')) return new Promise<Response>((resolve) => { resolveAction = resolve; });
      return failRead ? new Response(null, { status: 503 }) : Response.json(detail);
    }));
    instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
    const input = page.getByLabelText('Additional instructions for Copilot (optional)');
    const submit = page.getByRole('button', { name: 'Run additional pass' });
    const merge = page.getByRole('button', { name: 'Merge pull request' });
    await input.fill('Instructions');
    await submit.click();
    await vi.waitFor(() => expect(resolveAction).toBeDefined());
    detail = { ...ready, additionalPasses: [otherPass] };
    await vi.advanceTimersByTimeAsync(8_500);
    await expect.element(page.getByText(/Additional pass #1 · Completed/)).toBeVisible();
    detail = { ...ready, actions: { ...ready.actions, merge: off, additionalPass: off },
      additionalPasses: [otherPass, { ...otherPass, number: 2, state: 'running', outcome: null, headChanged: null }] };
    failRead = true;
    resolveAction!(Response.json({ operationId: 'op-2' }, { status: 202 }));
    await expect.element(page.getByText('Additional pass requested. Waiting for run status.')).toBeVisible();
    await expect.element(merge).toBeDisabled();
    await expect.element(input).toBeDisabled();
    failRead = false;
    await page.getByRole('button', { name: 'Check GitHub status' }).click();
    await expect.element(page.getByText(/Additional pass #2 · Running/)).toBeVisible();
    await expect.element(merge).toBeDisabled();
    detail = { ...ready, additionalPasses: [otherPass, { ...otherPass, number: 2 }] };
    await page.getByRole('button', { name: 'Check GitHub status' }).click();
    await expect.element(merge).toBeEnabled();
    await expect.element(input).toBeEnabled();
  } finally {
    vi.useRealTimers();
  }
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
    if (url === '/api/runs/run-43/pull') return Response.json(livePull);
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

  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Add plan and ADR for #43')).toBeVisible();
  await expect.element(page.getByText('copilot/issue-43-plan → main')).toBeVisible();
  await expect.element(page.getByText('ci / test')).toBeVisible();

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
  await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm merge', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('New commits landed on the pull request. Refresh and review before merging.');
  await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm merge', exact: true }).click();
  await vi.waitFor(() => expect(merged).toBe(true));
  expect(mergePayload).toMatchObject({ method: 'rebase', expectedHeadSha: 'a41c9e2123456' });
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: 'Merge pull request', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm merge', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Reconnect your GitHub or Copilot authorization in Settings to continue.');
  await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm merge', exact: true }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('Merge outcome could not be confirmed yet. Use Recheck to verify on GitHub.');
  await unmount(instance);

  // Confirm merge invalidates cleanly if polling observes a newer PR head SHA while confirmation is open
  let currentSha = 'a41c9e2123456';
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/runs/run-43/pull') return Response.json({ pull: { ...livePull.pull, headSha: currentSha } });
      return Response.json(readyDetail);
    }));
    instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
    await expect.element(page.getByRole('button', { name: 'Merge pull request', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Merge pull request', exact: true }).click();
    await expect.element(page.getByRole('button', { name: 'Confirm merge', exact: true })).toBeVisible();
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Live pull request details are temporarily unavailable.')).toBeVisible();
  await expect.element(page.getByText('All planned pieces are ready. Review the live pull request checks and merge when ready.')).toBeVisible();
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
        passed: 3, failed: 1, pending: 1, total: 5,
        items: [
          { name: 'copilot', status: 'completed', conclusion: 'success', url: 'https://github.com/contoso/catalog-api/runs/1' },
          { name: 'copilot', status: 'completed', conclusion: 'success', url: 'https://github.com/contoso/catalog-api/runs/2' },
          { name: 'ci / docs', status: 'completed', conclusion: 'skipped', url: null },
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

  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Copilot made no changes').first()).toBeVisible();
  await expect.element(page.getByText('×2')).toBeVisible();
  await expect.element(page.getByText('ci / build')).toBeVisible();

  // Retry piece with additional guidance
  await page.getByLabelText(/Additional context for Copilot/).fill('Skip code signing and only update docs/desktop.md');
  await page.getByRole('button', { name: 'Retry piece', exact: true }).first().click();
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.body).toMatchObject({
    action: 'retry_piece', pieceId: 'p1', guidance: 'Skip code signing and only update docs/desktop.md',
  });
  await expect.element(page.getByRole('status')).toHaveTextContent('Retrying piece 1 with your guidance.');

  // Skip button in the Pieces table opens confirmation in the recovery card and supports cancel
  await page.getByRole('button', { name: 'Skip', exact: true }).click();
  await expect.element(page.getByText(/Skip piece 1\?/)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  // Skip piece from recovery card confirms and posts skip_piece
  await page.getByRole('button', { name: 'Skip piece', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm skip', exact: true }).click();
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1]?.body).toMatchObject({ action: 'skip_piece', pieceId: 'p1' });

  // Plan tab renders the Mermaid diagram as an SVG
  await page.getByRole('tab', { name: /Plan/ }).click();
  await expect.element(page.getByRole('img', { name: 'Rendered Mermaid diagram' })).toBeVisible();
});

it('handles empty pieces, disabled/minimal pending cards, whitespace revision submit, live pull edge cases, and terminal polling', async () => {
  // 1. Empty pieces defaults to Plan tab, Pieces tab shows empty state, plan_approval hides unavailable actions & docs,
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByRole('tab', { name: /Plan/ })).toHaveAttribute('aria-selected', 'true');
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
  instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText(/changes 1 file outside the plan documents/)).toBeVisible();
  await page.getByRole('button', { name: 'Request changes…' }).click();
  await page.getByLabelText('What should the planner change?').fill('   ');
  const form = target.querySelector('form.feedback-form') as HTMLFormElement;
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  expect(posts).toEqual([]);
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await expect.element(page.getByText(/Scope:\s*same/)).toBeVisible();
  await unmount(instance);

  // 3. Stale GET /pull resolve & reject ignored, non-pull payload ({}), truncated doc without detail.plan.documents, and terminal polling no-op
  const firstPull = Promise.withResolvers<Response>();
  const thirdPull = Promise.withResolvers<Response>();
  let pullCall = 0;
  let detailFetches = 0;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
      if (url === '/api/runs/run-43/refresh' && init?.method === 'POST') return Response.json({ ...sampleDetail, plan: { ...sampleDetail.plan!, documents: null } });
      if (url === '/api/runs/run-43/pull') {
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
    instance = mount(RunDetailPage, { target, props: { runId: 'run-43' }, context: shellContext({}) });
    await vi.waitFor(() => expect(pullCall).toBe(1));
    // Trigger refresh -> starts pullCall 2 which returns {} (no 'pull' key)
    await page.getByRole('button', { name: 'Check GitHub status' }).click();
    await vi.waitFor(() => expect(pullCall).toBe(2));
    // Resolve stale pullCall 1 -> ignored by !pullReads.current(ticket)
    firstPull.resolve(Response.json({ pull: (pullResponse as { pull: Record<string, unknown> }).pull }));
    await new Promise<void>((r) => setTimeout(r, 0));
    // Trigger another refresh -> pullCall 3 stays pending, then refresh again -> pullCall 4 succeeds
    await page.getByRole('button', { name: 'Check GitHub status' }).click();
    await vi.waitFor(() => expect(pullCall).toBe(3));
    await page.getByRole('button', { name: 'Check GitHub status' }).click();
    await vi.waitFor(() => expect(pullCall).toBe(4));
    // Reject stale pullCall 3 -> ignored by !pullReads.current(ticket)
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
