import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { RunsOverview } from '../runs/control-room-client.js';
import { shellContext } from '../shell/context.js';
import InsightsPage from './InsightsPage.svelte';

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

const sampleRuns: RunsOverview = {
  days: 7,
  repositories: [{ id: 'r1', connectionId: 'c1', name: 'contoso/catalog-api', provider: 'github' }],
  unchecked: [],
  runs: [
    {
      runId: 'run-1', connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api', workItemKey: '42',
      title: 'Fix pagination', issueUrl: 'https://github.com/contoso/catalog-api/issues/42',
      state: 'completed', workMode: 'github_managed', stage: 'done', attention: null, pendingItems: [],
      pull: { number: 84, url: 'https://github.com/contoso/catalog-api/pull/84', status: 'merged' },
      pieces: [], liveSessions: 0, plannerModel: 'claude-sonnet-5',
      usage: { measured: 5.5, unmeasuredSessions: 0, premiumRequests: 1 },
      hasFailedChecks: false, usedAllReviewRounds: false, planRevisions: 1,
      createdAt: '2026-12-02T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    },
  ],
  summary: {
    runsInFlight: 0, activeSessions: 0, needsYouRuns: 0, needsYouHasDecision: false, oldestWaitAt: null,
    prsOpened: 1, prsMerged: 1, prsClosedUnmerged: 0,
    credits: { measured: 5.5, unmeasuredSessions: 0, premiumRequests: 1 },
    medianCreditsPerMergedPr: { value: 5.5, sampleSize: 1 },
    dailyCredits: [{ date: '2026-12-03', credits: 5.5, unmeasuredSessions: 0, partial: true }],
    dailyRunsInFlight: [{ date: '2026-12-03', count: 1 }],
    models: [{ model: 'claude-sonnet-5', role: 'planner', source: 'chosen', credits: 5.5, sessions: 1, unmeasuredSessions: 0 }],
    friction: { usedAllReviewRounds: 0, failedChecks: 1, agentQuestions: 0, planRevisionsRequested: 1, strayChanges: 0, retries: 0 },
  },
};

const sampleStats = {
  activeTasks: 1, completed: 4, stopped: 1, failed: 0, draftPrs: 2,
  credits: { measured: 12.0, unmeasuredTasks: 1 },
  repositories: [{
    repoId: 'r1', name: 'contoso/catalog-api', activeTasks: 1, completed: 4, stopped: 1, failed: 0, draftPrs: 2,
    credits: { measured: 12.0, unmeasuredTasks: 1 },
  }],
  unchecked: [],
  weekly: [{ weekStart: '2026-11-30', completed: 4, credits: 12.0 }],
};

it('combines runs analytics, charts, models, friction, repository outcomes, and weekly outcomes', async () => {
  const withUnchecked: RunsOverview = {
    ...sampleRuns,
    unchecked: [{ id: 'r-u', connectionId: 'c-u', name: 'contoso/unchecked', provider: 'github' }],
    summary: {
      ...sampleRuns.summary,
      models: [
        ...sampleRuns.summary.models,
        { model: 'gpt-5', role: 'implementer', source: 'provider', credits: null, sessions: 1, unmeasuredSessions: 1 },
      ],
    },
  };
  const statsMultiWeek = {
    ...sampleStats,
    weekly: [
      { weekStart: '2026-12-07', completed: null, credits: null },
      { weekStart: '2026-11-30', completed: 4, credits: 12.0 },
    ],
  };
  const fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/runs')) return Response.json(url.includes('range=30d') ? { ...withUnchecked, days: 30, range: '30d' } : withUnchecked);
    if (url === '/api/statistics') return Response.json(statsMultiWeek);
    return new Response(null, { status: 404 });
  });
  const checkAccess = vi.fn(async () => {});
  vi.stubGlobal('fetch', fetchMock);
  instance = mount(InsightsPage, { target, context: shellContext({ checkAccess }) });

  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  await expect.element(page.getByText('claude-sonnet-5')).toBeVisible();
  await expect.element(page.getByText('contoso/catalog-api')).toBeVisible();
  await expect.element(page.getByText('2026-11-30')).toBeVisible();
  await expect.element(page.getByText('Not measured').first()).toBeVisible();

  await page.getByRole('button', { name: 'Check access to contoso/unchecked' }).click();
  await vi.waitFor(() => expect(checkAccess).toHaveBeenCalledWith('c-u'));

  await page.getByLabelText('Date range').selectOptions('30d');
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/runs?range=30d', expect.any(Object)));
  await page.getByLabelText('Date range').selectOptions('1y');
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/runs?range=1y', expect.any(Object)));
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
});

it('handles scoped insights, partial read failures, unmeasured models/weeks, and empty states cleanly', async () => {
  let statsMeasured: number | null = 7.5;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/runs')) return new Response(null, { status: 503 });
    return Response.json({
      ...sampleStats,
      repositories: [
        sampleStats.repositories[0]!,
        { ...sampleStats.repositories[0]!, repoId: 'r2', name: 'contoso/other' },
      ],
      weekly: [{ weekStart: '2026-11-23', completed: null, credits: null }],
      credits: { measured: statsMeasured, unmeasuredTasks: statsMeasured === null ? 1 : 0 },
    });
  }));
  instance = mount(InsightsPage, { target, context: shellContext({ scope: 'r1', scopeName: 'contoso/catalog-api' }) });
  await expect.element(page.getByText('contoso/catalog-api')).toBeVisible();
  await expect.element(page.getByText('7.5', { exact: true })).toBeVisible();
  expect(target.textContent).not.toContain('contoso/other');
  statsMeasured = null;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByText('7.5', { exact: true })).not.toBeInTheDocument();
  await unmount(instance);

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/runs')) {
      return Response.json({
        ...sampleRuns,
        runs: [],
        summary: {
          ...sampleRuns.summary,
          models: [],
        },
      });
    }
    return new Response(null, { status: 503 });
  }));
  instance = mount(InsightsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('No model sessions recorded in this period.')).toBeVisible();
  await expect.element(page.getByText('No repository outcomes recorded yet.')).toBeVisible();
  await unmount(instance);

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/runs')) {
      return Response.json({
        ...sampleRuns,
        runs: [
          sampleRuns.runs[0]!,
          { ...sampleRuns.runs[0]!, runId: 'run-f', repoId: 'r2', repoName: 'contoso/web-portal', state: 'failed', usage: { measured: null, unmeasuredSessions: 1, premiumRequests: null } },
          { ...sampleRuns.runs[0]!, runId: 'run-a', repoId: 'r2', repoName: 'contoso/web-portal', state: 'working' },
          { ...sampleRuns.runs[0]!, runId: 'run-s', repoId: 'r2', repoName: 'contoso/web-portal', state: 'stopped' },
        ],
        summary: {
          ...sampleRuns.summary,
          models: [{ model: 'gpt-5', role: 'implementer', source: 'provider', credits: null, sessions: 1, unmeasuredSessions: 1 }],
          credits: { measured: null, unmeasuredSessions: 2, premiumRequests: null },
          medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
        },
      });
    }
    return new Response(null, { status: 503 });
  }));
  instance = mount(InsightsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Picked by GitHub')).toBeVisible();
  await expect.element(page.getByText('contoso/web-portal')).toBeVisible();
});

it('shows signed-out panel on 401 and unavailable state when both reads fail', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
  instance = mount(InsightsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to view factory insights')).toBeVisible();
  await unmount(instance);

  const failFetch = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', failFetch);
  instance = mount(InsightsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Insights are unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await vi.waitFor(() => expect(failFetch.mock.calls.length).toBeGreaterThanOrEqual(4));
});
