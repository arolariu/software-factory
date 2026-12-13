import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shellContext } from '../shell/context.js';
import type { RunsOverview } from './control-room-client.js';
import RunsPage from './RunsPage.svelte';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  history.replaceState(null, '', '/runs');
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
  target.remove();
});

const overview: RunsOverview = {
  days: 30,
  repositories: [{ id: 'r1', connectionId: 'c1', name: 'contoso/catalog-api', provider: 'github' }],
  unchecked: [],
  runs: [
    {
      runId: 'run-1', connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api', workItemKey: '42',
      title: 'Validate manifest schema', issueUrl: 'https://github.com/contoso/catalog-api/issues/42',
      state: 'awaiting_approval', workMode: 'github_managed', runtime: 'github_managed', stage: 'approve', attention: null,
      pendingItems: [{
        id: 'plan', kind: 'decision', type: 'plan_approval', label: 'Plan approval', detail: 'Plan v1',
        pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:00:00.000Z', actionLabel: 'Review plan', externalUrl: null,
      }],
      pull: { number: 71, url: 'https://github.com/contoso/catalog-api/pull/71', status: 'draft' },
      pieces: [], liveSessions: 0, plannerModel: 'claude-sonnet-5',
      usage: { measured: 2.5, unmeasuredSessions: 0, premiumRequests: 1 },
      hasFailedChecks: true, usedAllReviewRounds: false, planRevisions: 1,
      createdAt: '2026-12-02T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    },
    {
      runId: 'run-2', connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api', workItemKey: '81',
      title: 'Cache category tree', issueUrl: 'https://github.com/contoso/catalog-api/issues/81',
      state: 'completed', workMode: 'factory_managed', runtime: 'factory_managed', stage: 'done', attention: null, pendingItems: [],
      pull: { number: 88, url: 'https://github.com/contoso/catalog-api/pull/88', status: 'merged' },
      pieces: [{ id: 'p1', ordinal: 1, title: 'Cache', state: 'merged', blocker: null, checks: 'passed', checkCounts: { passed: 4, total: 4 }, round: 1, openFindings: 0 }],
      liveSessions: 0, plannerModel: 'claude-sonnet-5',
      usage: { measured: 11.7, unmeasuredSessions: 0, premiumRequests: 2 },
      hasFailedChecks: false, usedAllReviewRounds: true, planRevisions: 1,
      createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z',
    },
  ],
  summary: {
    runsInFlight: 1, activeSessions: 0, needsYouRuns: 1, needsYouHasDecision: true, oldestWaitAt: '2026-12-03T10:00:00.000Z',
    prsOpened: 2, prsMerged: 1, prsClosedUnmerged: 0,
    credits: { measured: 14.2, unmeasuredSessions: 0, premiumRequests: 3 },
    medianCreditsPerMergedPr: { value: 11.7, sampleSize: 1 },
    dailyCredits: [], dailyRunsInFlight: [], models: [],
    friction: { usedAllReviewRounds: 1, failedChecks: 1, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
  },
};

it('renders scoped Runtime columns with known and Unknown badges in active and finished tables', async () => {
  const byoc = {
    ...overview.runs[0]!,
    runId: 'run-byoc', workItemKey: '43', title: 'Run on owner compute',
    workMode: 'byoc' as const, runtime: 'byoc' as const,
  };
  const missing = {
    ...overview.runs[0]!,
    runId: 'run-missing', workItemKey: '44', title: 'Run with missing runtime',
  };
  Reflect.deleteProperty(missing, 'runtime');
  const unknown = {
    ...overview.runs[1]!,
    runId: 'run-unknown', workItemKey: '45', title: 'Run with unknown runtime',
  };
  Reflect.set(unknown, 'runtime', 'future_runtime');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...overview,
    runs: [overview.runs[0]!, byoc, missing, overview.runs[1]!, unknown],
  })));
  instance = mount(RunsPage, { target, context: shellContext({}) });

  const runtimeHeaders = page.getByRole('columnheader', { name: 'Runtime' });
  await expect.element(runtimeHeaders).toBeVisible();
  expect(runtimeHeaders.elements()).toHaveLength(1);
  await expect.element(page.getByRole('row').filter({ hasText: 'Validate manifest schema' }).getByText('GitHub', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('row').filter({ hasText: 'Run on owner compute' }).getByText('BYOC', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('row').filter({ hasText: 'Run with missing runtime' }).getByText('Unknown', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: /Recently finished/ }).click();
  expect(page.getByRole('columnheader', { name: 'Runtime' }).elements()).toHaveLength(2);
  await expect.element(page.getByRole('row').filter({ hasText: 'Cache category tree' }).getByText('software-factory', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('row').filter({ hasText: 'Run with unknown runtime' }).getByText('Unknown', { exact: true })).toBeVisible();
  for (const header of target.querySelectorAll('th')) {
    if (header.textContent?.trim() === 'Runtime') expect(header.getAttribute('scope')).toBe('col');
  }
});

it('initializes the native Runtime control, preserves URL state, supports keyboard changes, and clears back to All', async () => {
  history.replaceState(null, '', '/runs?repo=r1&runtime=github_managed&view=compact');
  const locationChanged = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(overview)));
  instance = mount(RunsPage, { target, context: shellContext({ locationChanged }) });

  const runtime = page.getByLabelText('Runtime');
  await expect.element(runtime).toHaveValue('github_managed');
  expect(runtime.getByRole('option').elements().map((option) => option.textContent)).toEqual([
    'All', 'GitHub', 'software-factory', 'BYOC',
  ]);
  expect(target.querySelector<HTMLSelectElement>('#' + runtime.element().id)?.value).toBe('github_managed');
  (runtime.element() as HTMLSelectElement).focus();
  await userEvent.keyboard('{ArrowDown}');
  await expect.element(runtime).toHaveValue('factory_managed');
  expect(location.search).toBe('?repo=r1&runtime=factory_managed&view=compact');
  await expect.element(page.getByText('Validate manifest schema')).not.toBeInTheDocument();

  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect.element(runtime).toHaveValue('');
  expect(new URLSearchParams(location.search).get('repo')).toBe('r1');
  expect(new URLSearchParams(location.search).get('view')).toBe('compact');
  expect(new URLSearchParams(location.search).has('runtime')).toBe(false);
  await expect.element(page.getByText('Validate manifest schema')).toBeVisible();
  expect(locationChanged).toHaveBeenCalledTimes(2);
});

it('intersects runtime with scope, search, stage and facets before the existing sort', async () => {
  history.replaceState(null, '', '/runs?runtime=byoc&q=manifest&tab=all');
  const base = {
    ...overview.runs[0]!,
    stage: 'approve' as const,
    state: 'awaiting_approval' as const,
    workMode: 'byoc' as const,
    runtime: 'byoc' as const,
    hasFailedChecks: true,
    usedAllReviewRounds: true,
  };
  const newer = {
    ...base, runId: 'runtime-new', workItemKey: '51', title: 'Validate manifest on new BYOC',
    createdAt: '2026-12-05T10:00:00.000Z', updatedAt: '2026-12-05T10:00:00.000Z',
    usage: { measured: 3, unmeasuredSessions: 0, premiumRequests: 1 },
  };
  const older = {
    ...base, runId: 'runtime-old', workItemKey: '52', title: 'Validate manifest on old BYOC',
    createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
    usage: { measured: 9, unmeasuredSessions: 0, premiumRequests: 1 },
  };
  const filtered: RunsOverview = {
    ...overview,
    runs: [
      newer,
      older,
      { ...newer, runId: 'other-runtime', workItemKey: '53', title: 'Validate manifest on GitHub', workMode: 'github_managed', runtime: 'github_managed' },
      { ...newer, runId: 'other-scope', workItemKey: '54', title: 'Validate manifest outside scope', repoId: 'r2' },
      { ...newer, runId: 'other-stage', workItemKey: '55', title: 'Validate manifest at another stage', stage: 'build', state: 'working', pendingItems: [] },
      { ...newer, runId: 'other-search', workItemKey: '56', title: 'Different BYOC task' },
      { ...newer, runId: 'passing-checks', workItemKey: '57', title: 'Validate manifest with passing checks', hasFailedChecks: false },
      { ...newer, runId: 'reviews-remain', workItemKey: '58', title: 'Validate manifest with review rounds left', usedAllReviewRounds: false },
      { ...newer, runId: 'unknown-runtime', workItemKey: '59', title: 'Validate manifest on unknown compute', runtime: null },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(filtered)));
  instance = mount(RunsPage, {
    target,
    context: shellContext({ scope: 'r1', scopeName: 'contoso/catalog-api' }),
  });

  await page.getByRole('button', { name: /Approve/ }).click();
  await page.getByRole('button', { name: /Needs you/ }).click();
  await page.getByRole('button', { name: /Failed checks/ }).click();
  await page.getByRole('button', { name: /All review rounds/ }).click();
  const rows = () => [...target.querySelectorAll<HTMLAnchorElement>('.title-cell a')];
  await vi.waitFor(() => expect(rows().map((link) => link.textContent?.trim())).toEqual([
    '#51 Validate manifest on new BYOC', '#52 Validate manifest on old BYOC',
  ]));

  await page.getByLabelText('Sort').selectOptions('credits');
  await vi.waitFor(() => expect(rows()[0]?.getAttribute('href')).toBe('/runs/runtime-old'));
  await page.getByLabelText('Sort').selectOptions('updated');
  await vi.waitFor(() => expect(rows()[0]?.getAttribute('href')).toBe('/runs/runtime-new'));
  expect(new URLSearchParams(location.search).get('runtime')).toBe('byoc');
  expect(target.textContent).not.toContain('Unknown');
});

it('groups runs, filters by search/facets/stages, toggles recently finished, and supports bulk stop', async () => {
  const posts: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/stop') && init?.method === 'POST') {
      posts.push(url);
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    return Response.json(overview);
  }));
  const refreshSummary = vi.fn();
  instance = mount(RunsPage, { target, context: shellContext({ refreshSummary }) });

  await expect.element(page.getByText('Validate manifest schema')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Review plan' })).toHaveAttribute('href', '/runs/run-1#pending-plan');

  // Expand Recently finished
  await page.getByRole('button', { name: /Recently finished/ }).click();
  await expect.element(page.getByText('Cache category tree')).toBeVisible();

  // Filter by search, facets, stages, sort, and clear
  await page.getByPlaceholder('Filter by #issue, title, or repository…').fill('manifest');
  await expect.element(page.getByText('Validate manifest schema')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByRole('button', { name: /Needs you/ }).click();
  await page.getByRole('button', { name: /Failed checks/ }).click();
  await page.getByRole('button', { name: /All review rounds/ }).click();
  await expect.element(page.getByText('No runs match these filters')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).first().click();
  await page.getByRole('button', { name: /Approve/ }).click();
  await page.getByRole('button', { name: /All active/ }).click();
  await page.getByLabelText('Sort').selectOptions('updated');
  await page.getByLabelText('Sort').selectOptions('credits');
  await page.getByLabelText('Sort').selectOptions('newest');
  await page.getByLabelText('Sort').selectOptions('progress');

  // Select then deselect, then bulk stop with a failure
  const box = page.getByRole('checkbox', { name: 'Select run #42' });
  await box.click();
  await box.click();
  await box.click();
  await page.getByRole('button', { name: 'Clear' }).click();
  await box.click();
  await page.getByRole('button', { name: 'Stop runs' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Stop runs' }).click();
  await page.getByRole('button', { name: 'Confirm stop (1)' }).click();
  await vi.waitFor(() => expect(posts).toEqual(['/api/runs/run-1/stop']));
  await vi.waitFor(() => expect(refreshSummary).toHaveBeenCalled());
});

it('groups automatic conflict resolution with working runs', async () => {
  const resolving = {
    ...overview.runs[0]!,
    runId: 'run-resolving',
    workItemKey: '99',
    title: 'Resolve merge conflicts',
    state: 'resolving_conflicts' as const,
    stage: 'resolve_conflicts' as const,
    pendingItems: [],
    conflictStage: {
      outcome: 'running' as const, attempts: 1, maxAttempts: 3,
      expectedBaseSha: 'base', expectedHeadSha: 'head',
      startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
    },
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...overview, runs: [resolving] })));
  instance = mount(RunsPage, { target, context: shellContext({}) });

  await expect.element(page.getByText('Resolve merge conflicts')).toBeVisible();
  const section = target.querySelector<HTMLAnchorElement>('a[href="/runs/run-resolving"]')?.closest('section');
  expect(section?.querySelector('h2')?.textContent).toBe('Working');
});

it('renders empty state, external pending actions, action buttons, +N more, ready/working/waiting groups, and cross-scope notices', async () => {
  const multi: RunsOverview = {
    ...overview,
    unchecked: [{ id: 'ru', connectionId: 'cu', name: 'contoso/unchecked', provider: 'github' }],
    repositories: [
      { id: 'r1', connectionId: 'c1', name: 'contoso/catalog-api', provider: 'github' },
      { id: 'r2', connectionId: 'c2', name: 'contoso/web-portal', provider: 'github' },
    ],
    runs: [
      {
        ...overview.runs[0]!,
        usage: { measured: null, unmeasuredSessions: 1, premiumRequests: null },
        pendingItems: [
          {
            id: 'q1', kind: 'decision', type: 'question', label: 'Question', detail: 'Copilot · piece 1',
            pieceId: 'p1', pieceOrdinal: 1, since: '2026-12-03T09:00:00.000Z', actionLabel: 'Open in GitHub',
            externalUrl: 'https://github.com/contoso/catalog-api/pull/71',
          },
          overview.runs[0]!.pendingItems[0]!,
        ],
      },
      {
        ...overview.runs[0]!, runId: 'run-act', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '80',
        hasFailedChecks: false,
        pendingItems: [{
          id: 'rc', kind: 'action', type: 'recheck', label: 'Recovery', detail: 'Unconfirmed',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T09:30:00.000Z', actionLabel: 'Recheck', externalUrl: null,
        }],
      },
      { ...overview.runs[1]!, runId: 'run-ready', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '82', state: 'ready_for_review', stage: 'merge' },
      {
        ...overview.runs[1]!, runId: 'run-resolved', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '86',
        state: 'ready_for_review', stage: 'merge', conflictStage: {
          outcome: 'resolved', attempts: 1, maxAttempts: 3, expectedBaseSha: 'base', expectedHeadSha: 'head',
          startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
        },
        pendingItems: [{
          id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #88',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:30:00.000Z',
          actionLabel: 'Review & merge', externalUrl: null,
        }],
      },
      { ...overview.runs[1]!, runId: 'run-work', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '83', state: 'working', stage: 'build', pull: null },
      { ...overview.runs[1]!, runId: 'run-wait', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '84', state: 'stopping', stage: 'held', pieces: [], usage: { measured: null, unmeasuredSessions: 1, premiumRequests: null } },
      { ...overview.runs[1]!, runId: 'run-done2', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '85', state: 'stopped', stage: 'done', pull: null },
    ],
  };
  const setScope = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/stop') && init?.method === 'POST') return new Response(null, { status: 503 });
    return Response.json(multi);
  }));
  // First render unscoped to verify external pending link + "+1 more" + failedChecks filtering + null credits sort + coverage check
  const checkAccess = vi.fn(async () => {});
  instance = mount(RunsPage, { target, context: shellContext({ checkAccess }) });
  await expect.element(page.getByText('+1 more')).toBeVisible();
  await expect.element(page.getByText('Ready to merge · Conflicts resolved', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Open in GitHub' })).toBeVisible();
  await page.getByRole('button', { name: 'Check access to contoso/unchecked' }).click();
  await vi.waitFor(() => expect(checkAccess).toHaveBeenCalledWith('cu'));
  await page.getByLabelText('Sort').selectOptions('credits');
  await page.getByLabelText('Sort').selectOptions('progress');
  await page.getByRole('button', { name: /Approve/ }).click();
  await page.getByRole('button', { name: /Approve/ }).click();
  await page.getByRole('button', { name: /Failed checks/ }).click();
  await page.getByRole('button', { name: /Failed checks/ }).click();
  await page.getByRole('button', { name: /Recently finished/ }).click();
  // Test bulk stop failure message
  await page.getByRole('checkbox', { name: 'Select run #42' }).click();
  await page.getByRole('button', { name: 'Stop runs' }).click();
  await page.getByRole('button', { name: 'Confirm stop (1)' }).click();
  await expect.element(page.getByText(/could not be stopped/)).toBeVisible();
  await unmount(instance);

  instance = mount(RunsPage, { target, context: shellContext({ scope: 'r2', scopeName: 'contoso/web-portal', setScope }) });
  await expect.element(page.getByText(/1 more run needs you in other repositories/)).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Ready for review' })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Working' })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Waiting' })).toBeVisible();
  await page.getByRole('button', { name: /Recently finished/ }).click();
  await expect.element(page.getByText('#85')).toBeVisible();
  await page.getByRole('button', { name: 'Show all repositories' }).click();
  expect(setScope).toHaveBeenCalledWith(null);
  await unmount(instance);

  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...overview, runs: [] })));
  instance = mount(RunsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('No runs yet')).toBeVisible();
  // Trigger refresh failure while data is already rendered to verify stale alert and its Retry button
  let failOnce = true;
  vi.stubGlobal('fetch', vi.fn(async () => failOnce ? (failOnce = false, new Response(null, { status: 503 })) : Response.json({ ...overview, runs: [] })));
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  await page.getByRole('alert').getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
});

it('keeps completed status primary and labels a waiting merge after a skipped conflict stage', async () => {
  const completed: RunsOverview = {
    ...overview,
    runs: [
      {
        ...overview.runs[1]!,
        conflictStage: {
          outcome: 'resolved', attempts: 1, maxAttempts: 3, expectedBaseSha: 'base', expectedHeadSha: 'head',
          startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
        },
      },
      {
        ...overview.runs[1]!,
        runId: 'waiting-merge', state: 'waiting_for_merge', stage: 'merge', pendingItems: [],
        conflictStage: {
          outcome: 'skipped', attempts: 0, maxAttempts: 3, expectedBaseSha: null, expectedHeadSha: 'head',
          startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
        },
      },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(completed)));
  instance = mount(RunsPage, { target, context: shellContext({}) });

  await expect.element(page.getByText('Merge needed · Conflicts skipped', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Recently finished/ }).click();

  await expect.element(page.getByText('Completed', { exact: true })).toBeVisible();
  expect(target.textContent).not.toContain('Conflicts resolved');
});

it('renders Active on <deviceName> badge and disables bulk selection for active mirrored runs', async () => {
  const mirroredOverview: RunsOverview = {
    ...overview,
    runs: [
      {
        ...overview.runs[0]!,
        runId: 'run-mirrored-named',
        workItemKey: '101',
        title: 'Named remote run',
        ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
      },
      {
        ...overview.runs[0]!,
        runId: 'run-mirrored-anon',
        workItemKey: '102',
        title: 'Unnamed remote run',
        ownership: { syncMode: 'mirrored', deviceId: 'dev-c', deviceName: null, epoch: 1 },
      },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(mirroredOverview)));
  instance = mount(RunsPage, { target, context: shellContext({}) });

  await expect.element(page.getByText('Active on Work-Laptop', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Active on another device', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('checkbox', { name: 'Select run #101' })).toBeDisabled();
  await expect.element(page.getByRole('checkbox', { name: 'Select run #102' })).toBeDisabled();
});

it('prunes selectedIds when a selected run becomes mirrored or terminal on reload', async () => {
  const twoOwned: RunsOverview = {
    ...overview,
    runs: [
      overview.runs[0]!,
      {
        ...overview.runs[0]!,
        runId: 'run-3',
        workItemKey: '99',
        title: 'Second active run',
      },
    ],
  };
  const afterRefresh: RunsOverview = {
    ...overview,
    runs: [
      {
        ...overview.runs[0]!,
        ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
      },
      {
        ...overview.runs[0]!,
        runId: 'run-3',
        workItemKey: '99',
        title: 'Second active run',
        state: 'stopped',
        stage: 'done',
        pendingItems: [],
      },
    ],
  };
  let refreshed = false;
  const stops: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/stop') && init?.method === 'POST') {
      stops.push(url);
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    return Response.json(refreshed ? afterRefresh : twoOwned);
  }));
  instance = mount(RunsPage, { target, context: shellContext({}) });

  await expect.element(page.getByText('Validate manifest schema')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Select run #42' }).click();
  await page.getByRole('checkbox', { name: 'Select run #99' }).click();
  await page.getByRole('button', { name: 'Stop runs' }).click();
  await expect.element(page.getByRole('button', { name: 'Confirm stop (2)' })).toBeVisible();

  refreshed = true;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByText('Active on Work-Laptop', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('region', { name: 'Bulk run actions' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('checkbox', { name: 'Select run #42' })).toBeDisabled();
  expect(target.querySelector('tr.selected-row')).toBeNull();
  expect(stops).toEqual([]);
});

it('shows signed-out panel on 401 and retry panel on load error', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
  instance = mount(RunsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to supervise your runs')).toBeVisible();
  await unmount(instance);

  const failFetch = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', failFetch);
  instance = mount(RunsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Runs are unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await vi.waitFor(() => expect(failFetch.mock.calls.length).toBeGreaterThanOrEqual(2));
});
