import { readDetailPage } from './page-reads.js';
import { mount, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { createDrafts, shellContext } from '../../shell/context.js';
import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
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
