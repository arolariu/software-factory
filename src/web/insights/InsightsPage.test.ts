import { mount, unmount } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { costBuckets } from '../../shared/analytics.js';
import type { ApiDto } from '../../shared/api/schemas.js';
import { shellContext } from '../shell/context.js';
import InsightsPage from './InsightsPage.svelte';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;
beforeEach(() => { target = document.createElement('div'); document.body.append(target); });
afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
  target.remove();
});

const aggregate = { runs: 2, measuredRuns: 1, sessions: 2, credits: 5.5, averageCreditsPerRun: 5.5,
  premiumRequests: 1, unmeasuredRuns: 1, unmeasuredSessions: 1 };
const summary: ApiDto<'insights'> = {
  range: '7d',
  repositories: [{ id: 'r1', connectionId: 'c1', name: 'catalog', provider: 'github' }],
  unchecked: [{ id: 'r2', connectionId: 'c2', name: 'unchecked', provider: 'github' }],
  totals: aggregate,
  models: [{ model: 'Unknown', ...aggregate }, { model: 'model-a', ...aggregate }],
  stages: [{ stage: 'unknown', ...aggregate }, { stage: 'review', ...aggregate }],
  modelStages: [
    { model: 'model-a', stage: 'review', ...aggregate },
    { model: 'Unknown', stage: 'review', ...aggregate, runs: 7 },
    { model: 'model-a', stage: 'unknown', ...aggregate, runs: 3 },
  ],
  costBuckets: costBuckets.map((bucket) => ({ ...bucket, runs: 0, credits: 0 })) as ApiDto<'insights'>['costBuckets'],
};
const run: ApiDto<'insightsRuns'>['items'][number] = {
  runId: 'run-1', repoId: 'r1', repoName: 'catalog', workItemKey: '42', title: 'Fix pagination',
  issueUrl: 'https://github.com/example/repo/issues/42', state: 'completed', credits: 5.5,
  premiumRequests: 1, unmeasuredSessions: 1, models: ['model-a'], stages: ['review'], updatedAt: '2026-12-03T10:00:00.000Z',
};
const emptyAggregate = { ...aggregate, runs: 0, measuredRuns: 0, sessions: 0, credits: null,
  averageCreditsPerRun: null, premiumRequests: null, unmeasuredRuns: 0, unmeasuredSessions: 0 };

function render(ports = {}) { instance = mount(InsightsPage, { target, context: shellContext(ports) }); }
function params(url: string) { return new URL(url, location.origin).searchParams; }

it('shows typed tables, coverage, keyboard drills, combined filters and paginated runs', async () => {
  const fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/insights/runs')) {
      return Response.json(params(url).has('cursor') ? { items: [{ ...run, runId: 'run-2', title: 'Second run' }], nextCursor: null }
        : { items: [run], nextCursor: 'next-page' });
    }
    return Response.json({ ...summary, range: params(url).get('range') });
  });
  const checkAccess = vi.fn(async () => {});
  vi.stubGlobal('fetch', fetchMock);
  render({ checkAccess });
  await expect.element(page.getByRole('heading', { name: 'Models by stage' })).toBeVisible();
  await expect.element(page.getByText('1 runs and 1 sessions have unmeasured costs. Partly measured totals are lower bounds.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Drill into model Unknown' })).toBeVisible();
  await page.getByRole('button', { name: 'Check access to unchecked' }).click();
  await vi.waitFor(() => expect(checkAccess).toHaveBeenCalledWith('c2'));

  const model = page.getByRole('button', { name: 'Drill into model model-a' });
  (model.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toHaveAttribute('href', '/runs/run-1');
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Drill into model model-a');
  const breakdown = page.getByRole('button', { name: 'Show runs for model-a, Review' });
  (breakdown.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Show runs for model-a, Review');
  await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('model=model-a') && url.includes('stage=review'))).toBe(true));
  const more = page.getByRole('button', { name: 'Load more runs' });
  (more.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('link', { name: 'Second run' })).toBeVisible();
  expect(document.activeElement?.textContent).toBe('Load more runs');
  await expect.element(more).toHaveAttribute('aria-disabled', 'true');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByRole('button', { name: 'Drill into stage Review' }).click();
  await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('stage=review') && !url.includes('model='))).toBe(true));
  await page.getByRole('button', { name: 'Show runs for model-a, Review' }).click();
  await page.getByRole('button', { name: 'Drill into model-a, Review' }).click();
  for (const bucket of costBuckets) {
    await page.getByLabelText('Filter cost bucket').selectOptions(bucket.id);
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => params(url).get('bucket') === bucket.id &&
      params(url).get('model') === 'model-a' && params(url).get('stage') === 'review')).toBe(true));
  }
  await page.getByLabelText('Date range').selectOptions('30d');
  await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/insights?range=30d')).toBe(true));
  await expect.element(page.getByRole('heading', { name: 'Matching runs' })).not.toBeInTheDocument();
  expect(fetchMock.mock.calls.every(([url]) => url.startsWith('/api/insights'))).toBe(true);
  expect(target.textContent).not.toContain('NaN');
});

it('matches global row drills to their totals and shows contextual breakdowns in both directions', async () => {
  const fetchMock = vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [run], nextCursor: null }) : Response.json(summary));
  vi.stubGlobal('fetch', fetchMock);
  render();
  const latest = () => params(fetchMock.mock.calls.filter(([url]) => url.startsWith('/api/insights/runs')).at(-1)![0]);
  const panel = () => [...target.querySelectorAll('section')].find((section) => section.querySelector('h2')?.textContent === 'Matching runs')!;
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await expect.element(page.getByRole('button', { name: 'Show runs for model-a, Review' })).toBeVisible();
  expect(panel().textContent).not.toContain('Unknown · Review');
  expect(panel().textContent).toContain('model-a · Unknown');
  await page.getByRole('button', { name: 'Show runs for model-a, Review' }).click();
  await vi.waitFor(() => expect([latest().get('model'), latest().get('stage')]).toEqual(['model-a', 'review']));
  expect(panel().textContent).not.toContain('model-a · Unknown');

  await page.getByRole('button', { name: 'Drill into stage Review' }).click();
  await vi.waitFor(() => expect([latest().get('model'), latest().get('stage')]).toEqual([null, 'review']));
  expect(panel().textContent).toContain('Unknown · Review');
  expect(page.getByRole('button', { name: 'Show runs for Unknown, Review' }).element().closest('tr')?.textContent).toContain('7');
  expect(panel().textContent).not.toContain('model-a · Unknown');
  await page.getByRole('button', { name: 'Show runs for Unknown, Review' }).click();
  await vi.waitFor(() => expect([latest().get('model'), latest().get('stage')]).toEqual(['Unknown', 'review']));
  await page.getByLabelText('Filter cost bucket').selectOptions('100-300');
  await vi.waitFor(() => expect(latest().get('bucket')).toBe('100-300'));
  await expect.element(page.getByText('The model-by-stage breakdown is unavailable with a cost bucket filter. Clear the cost bucket to see it.')).toBeVisible();
  await page.getByLabelText('Filter cost bucket').selectOptions('');
  await page.getByLabelText('Filter model').selectOptions('');
  await vi.waitFor(() => expect([latest().get('model'), latest().get('stage'), latest().get('bucket')]).toEqual([null, 'review', null]));
  await page.getByLabelText('Filter model').selectOptions('model-a');
  await page.getByLabelText('Filter stage').selectOptions('');
  await vi.waitFor(() => expect([latest().get('model'), latest().get('stage')]).toEqual(['model-a', null]));
  await page.getByLabelText('Filter cost bucket').selectOptions('0-100');
  await page.getByRole('button', { name: 'Drill into model Unknown' }).click();
  await vi.waitFor(() => expect([latest().get('model'), latest().get('stage'), latest().get('bucket')]).toEqual(['Unknown', null, null]));
  for (const bucket of costBuckets) {
    await page.getByRole('button', { name: `Drill into ${bucket.label}` }).click();
    await vi.waitFor(() => expect([latest().get('model'), latest().get('stage'), latest().get('bucket')]).toEqual([null, null, bucket.id]));
  }
  await page.getByRole('button', { name: 'Drill into model-a, Review' }).click();
  await vi.waitFor(() => expect([latest().get('model'), latest().get('stage'), latest().get('bucket')]).toEqual(['model-a', 'review', null]));
});

it('handles loading, retry, empty, signed-out, and scoped requests', async () => {
  const pending = Promise.withResolvers<Response>();
  const fetchMock = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ...summary, totals: emptyAggregate, models: [], stages: [], modelStages: [] }));
  vi.stubGlobal('fetch', fetchMock);
  render({ scope: 'r1', scopeName: 'catalog' });
  await expect.element(page.getByText('Loading insights…')).toBeVisible();
  pending.resolve(new Response(null, { status: 503 }));
  await expect.element(page.getByText('Insights are unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect.element(page.getByText('Insights are unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect.element(page.getByText('No runs recorded in this period.')).toBeVisible();
  await expect.element(page.getByText('No model sessions recorded in this period.')).toBeVisible();
  await expect.element(page.getByText('No stage sessions recorded in this period.')).toBeVisible();
  expect(fetchMock.mock.calls[0]![0]).toBe('/api/insights?range=7d&repoId=r1');
  expect(target.textContent).not.toContain('NaN');
  await unmount(instance!);
  instance = undefined;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
  render();
  await expect.element(page.getByText('Sign in to view factory insights')).toBeVisible();
});

it('discards late summary and drill responses and handles changed snapshots', async () => {
  const slowSummary = Promise.withResolvers<Response>();
  const slowDrill = Promise.withResolvers<Response>();
  const fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/insights/runs')) {
      if (params(url).get('model') === 'Unknown') return slowDrill.promise;
      if (params(url).has('cursor')) return Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 });
      return Response.json({ items: [run], nextCursor: 'old' });
    }
    if (params(url).get('range') === '30d') return slowSummary.promise;
    return Response.json({ ...summary, range: params(url).get('range') });
  });
  vi.stubGlobal('fetch', fetchMock);
  render();
  await expect.element(page.getByRole('button', { name: 'Drill into model Unknown' })).toBeVisible();
  await page.getByRole('button', { name: 'Drill into model Unknown' }).click();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  slowDrill.resolve(Response.json({ items: [{ ...run, title: 'Stale run' }], nextCursor: null }));
  await page.getByRole('button', { name: 'Load more runs' }).click();
  await expect.element(page.getByText('The run snapshot changed. Refresh insights to start again.')).toBeVisible();
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('Refresh insights'));
  expect(target.textContent).not.toContain('Stale run');
  expect(target.textContent).not.toContain('Fix pagination');
  await page.getByRole('button', { name: 'Refresh insights' }).click();
  await page.getByLabelText('Date range').selectOptions('30d');
  await page.getByLabelText('Date range').selectOptions('1y');
  await expect.element(page.getByRole('heading', { name: 'Models' })).toBeVisible();
  slowSummary.resolve(Response.json({ ...summary, models: [], range: '30d' }));
  await vi.waitFor(() => expect(target.textContent).not.toContain('No model sessions recorded'));
  expect(target.textContent).not.toContain('Stale run');
});

it('clears a drill opened while a summary refresh was in flight', async () => {
  const pending = Promise.withResolvers<Response>();
  let summaryReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/insights/runs')) return Response.json({ items: [run], nextCursor: null });
    if (++summaryReads === 2) return pending.promise;
    return Response.json(summary);
  }));
  render();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  pending.resolve(Response.json(summary));
  await expect.element(page.getByRole('heading', { name: 'Matching runs' })).not.toBeInTheDocument();
});

it('keeps the signed-out state when an older summary succeeds after a drill 401', async () => {
  const pending = Promise.withResolvers<Response>();
  const consumed = Promise.withResolvers<void>();
  let summaryReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/insights/runs')) return new Response(null, { status: 401 });
    if (++summaryReads === 2) return pending.promise;
    return Response.json(summary);
  }));
  render();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await expect.element(page.getByText('Sign in to view factory insights')).toBeVisible();
  const response = Response.json(summary);
  const json = response.json.bind(response);
  response.json = async () => { const data: unknown = await json(); consumed.resolve(); return data; };
  pending.resolve(response);
  await consumed.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await expect.element(page.getByText('Sign in to view factory insights')).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Models' })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Models' })).toBeVisible();
});

it('clears every drill dimension without losing keyboard focus', async () => {
  const fetchMock = vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [run], nextCursor: null }) : Response.json(summary));
  vi.stubGlobal('fetch', fetchMock);
  render();
  await page.getByRole('button', { name: 'Drill into model-a, Review' }).click();
  await page.getByLabelText('Filter cost bucket').selectOptions('100-300');
  const clear = page.getByRole('button', { name: 'Clear filters' });
  (clear.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  await vi.waitFor(() => {
    const url = fetchMock.mock.calls.filter(([path]) => path.startsWith('/api/insights/runs')).at(-1)![0];
    expect([...params(url).keys()]).toEqual(['range']);
  });
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  expect(document.activeElement).toBe(clear.element());
  await expect.element(page.getByLabelText('Filter model')).toHaveValue('');
  await expect.element(page.getByLabelText('Filter stage')).toHaveValue('');
  await expect.element(page.getByLabelText('Filter cost bucket')).toHaveValue('');
});

it('retries a failed drill and marks a failed refresh stale', async () => {
  let failSummary = false;
  let failDrill = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/insights/runs')) {
      if (failDrill) { failDrill = false; return new Response(null, { status: 503 }); }
      return Response.json({ items: [], nextCursor: null });
    }
    return failSummary ? new Response(null, { status: 503 }) : Response.json(summary);
  }));
  render({ scope: 'r1' });
  await page.getByRole('button', { name: 'Drill into stage Unknown' }).click();
  await expect.element(page.getByText('Runs could not be loaded. Try again.')).toBeVisible();
  await page.getByRole('button', { name: 'Retry runs' }).click();
  await expect.element(page.getByText('No matching runs.')).toBeVisible();
  failSummary = true;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByText(/Showing stale insights/)).toBeVisible();
});

it('clears the old scope and ignores its pending drill when repository scope changes', async () => {
  let updateScope = () => {};
  const subscribe = createSubscriber((update) => { updateScope = update; });
  let scope = 'r1';
  const context = shellContext({});
  Object.defineProperty([...context.values()][0] as object, 'scope', { get() { subscribe(); return scope; } });
  const pending = Promise.withResolvers<Response>();
  const fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/insights/runs')) return pending.promise;
    return Response.json({ ...summary, models: params(url).get('repoId') === 'r2' ? [] : summary.models });
  });
  vi.stubGlobal('fetch', fetchMock);
  instance = mount(InsightsPage, { target, context });
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/runs?') && params(url).get('repoId') === 'r1')).toBe(true));
  scope = 'r2';
  updateScope();
  await expect.element(page.getByText('No model sessions recorded in this period.')).toBeVisible();
  expect(fetchMock.mock.calls.some(([url]) => url === '/api/insights?range=7d&repoId=r2')).toBe(true);
  pending.resolve(Response.json({ items: [run], nextCursor: null }));
  await expect.element(page.getByRole('heading', { name: 'Matching runs' })).not.toBeInTheDocument();
  expect(target.textContent).not.toContain('Fix pagination');
});
