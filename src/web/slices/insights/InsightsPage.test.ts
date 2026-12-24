import { readInsights } from './api.js';
import { mount, unmount } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { COST_BUCKETS } from '../../../shared/slices/insights/constants.js';
import type { InsightsDto, InsightsRunsDto } from '../../../shared/slices/insights/schemas.js';
import type { BrowserIngestRecord, TelemetryConfigResponse } from '../../../shared/core/telemetry-schemas.js';
import { shellContext } from '../../shell/context.js';
import { createShellPulse } from '../../shell/shell-pulse.svelte.js';
import { pulseFixture } from '../../shell/shell-pulse.test-helper.js';
import { getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import InsightsPage from './InsightsPage.svelte';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;
beforeEach(() => { target = document.createElement('div'); document.body.append(target); });
afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  target.remove();
});

const aggregate = { runs: 2, measuredRuns: 1, sessions: 2, credits: 5.5, averageCreditsPerRun: 5.5,
  premiumRequests: 1, unmeasuredRuns: 1, unmeasuredSessions: 1 };
const summary: InsightsDto = {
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
  costBuckets: COST_BUCKETS.map((bucket) => ({ ...bucket, runs: 0, credits: 0 })) as InsightsDto['costBuckets'],
};
const run: InsightsRunsDto['items'][number] = {
  runId: 'run-1', repoId: 'r1', repoName: 'catalog', workItemKey: '42', title: 'Fix pagination',
  issueUrl: 'https://github.com/example/repo/issues/42', state: 'completed', credits: 5.5,
  premiumRequests: 1, unmeasuredSessions: 1, models: ['model-a'], stages: ['review'], updatedAt: '2026-12-03T10:00:00.000Z',
  selection: { credits: 5.5, sessions: 2, unmeasuredSessions: 1, byModelStage: [
    { model: 'model-a', stage: 'review', credits: 5.5, sessions: 2, unmeasuredSessions: 1 },
  ] },
  wholeRun: { credits: 5.5, sessions: 2, unmeasuredSessions: 1 },
};
const emptyAggregate = { ...aggregate, runs: 0, measuredRuns: 0, sessions: 0, credits: null,
  averageCreditsPerRun: null, premiumRequests: null, unmeasuredRuns: 0, unmeasuredSessions: 0 };

function render(ports = {}) { instance = mount(InsightsPage, { target, props: { read: readInsights }, context: shellContext(ports) }); }
function params(url: string) { return new URL(url, location.origin).searchParams; }

it('compares two loaded runs across pages and clears both selections on a new query', async () => {
  const measured = (runId: string, credits: number) => ({
    ...run, runId, title: runId, repoName: 'other', repoId: 'r3', credits, sessions: 1, unmeasuredSessions: 0,
    selection: { credits, sessions: 1, unmeasuredSessions: 0, byModelStage: [
      { model: 'model-a', stage: 'review', credits, sessions: 1, unmeasuredSessions: 0 },
    ] },
    wholeRun: { credits, sessions: 1, unmeasuredSessions: 0 },
  });
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.startsWith('/api/insights/runs')) return Response.json({
      ...summary, repositories: [...summary.repositories, { ...summary.repositories[0], id: 'r3', connectionId: 'c3', name: 'other' }],
    });
    const cursor = params(url).get('cursor');
    if (cursor === 'third') return Response.json({ items: [measured('Third', 4)], nextCursor: null });
    return Response.json(cursor ? { items: [measured('Second', 0)], nextCursor: 'third' } : { items: [run], nextCursor: 'next' });
  });
  render();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  const pin = (name: string) => page.getByRole('checkbox', { name: `Compare ${name}` });
  const more = page.getByRole('button', { name: 'Load more runs' });
  await pin('Fix pagination').click();
  await more.click();
  await pin('Second').click();
  const comparison = page.getByRole('region', { name: 'Run comparison' });
  expect(comparison.element().querySelectorAll('[data-compared-run]')).toHaveLength(2);
  expect(comparison.element().textContent).toMatch(/catalog.*other.*≥ 5\.5.*Not comparable/s);
  expect(comparison.element().textContent).toContain('model-a · Review');
  await more.click();
  await expect.element(pin('Third')).toBeDisabled();
  await pin('Fix pagination').click();
  await pin('Third').click();
  expect(comparison.element().textContent).toContain('+4');
  expect(comparison.element().textContent).not.toContain('Not comparable');
  await pin('Second').click();
  await pin('Second').click();
  expect(comparison.element().textContent).toContain('-4');
  await comparison.getByRole('button', { name: 'Clear comparison' }).click();
  await expect.element(pin('Second')).not.toBeChecked();
  await pin('Second').click();
  await pin('Fix pagination').click();
  await page.getByRole('button', { name: 'Exclude Unknown' }).click();
  await expect.element(comparison).not.toBeInTheDocument();
  await expect.element(pin('Fix pagination')).not.toBeChecked();
});

it('marks missing contribution coverage unavailable rather than comparing it to recorded zero', async () => {
  const { wholeRun: _whole, selection: _selection, ...withoutBreakdown } = run;
  vi.stubGlobal('fetch', async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [withoutBreakdown, { ...run, runId: 'zero', title: 'Zero', credits: 0,
      selection: { credits: 0, sessions: 1, unmeasuredSessions: 0, byModelStage: [] } }], nextCursor: null })
    : Response.json(summary));
  render();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await page.getByRole('checkbox', { name: 'Compare Fix pagination' }).click();
  await page.getByRole('checkbox', { name: 'Compare Zero' }).click();
  const comparison = page.getByRole('region', { name: 'Run comparison' });
  expect(comparison.element().textContent).toMatch(/Selected.*Unavailable.*0.*Not comparable.*Session count unavailable/s);
  await page.getByLabelText('Date range').selectOptions('30d');
  await expect.element(comparison).not.toBeInTheDocument();
});

it('retires a comparison when the next page loses access', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.startsWith('/api/insights/runs')) return Response.json(summary);
    return params(url).has('cursor') ? Response.json({ code: 'ACCESS_DENIED' }, { status: 403 })
      : Response.json({ items: [run, { ...run, runId: 'other', title: 'Other' }], nextCursor: 'next' });
  });
  render();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await page.getByRole('checkbox', { name: 'Compare Fix pagination' }).click();
  await page.getByRole('checkbox', { name: 'Compare Other' }).click();
  await expect.element(page.getByRole('region', { name: 'Run comparison' })).toBeVisible();
  await page.getByRole('button', { name: 'Load more runs' }).click();
  await expect.element(page.getByText(/Run access could not be verified/)).toBeVisible();
  expect(target.querySelectorAll('[data-compared-run]')).toHaveLength(0);
  expect(target.textContent).not.toContain('Fix pagination');
});

it('opens a paged cost band without dropping the model, and explains overlapping credit scopes', async () => {
  const queries: URLSearchParams[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.startsWith('/api/insights/runs')) return Response.json(summary);
    const query = params(url);
    queries.push(query);
    const more = query.has('cursor');
    return Response.json({ items: [more ? { ...run, runId: 'second', title: 'Another change' } : run], nextCursor: more ? null : 'next' });
  });
  render();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  const band = page.getByRole('button', { name: 'List runs: 0 to <100 credits' });
  await band.click();
  await band.click();
  await page.getByRole('button', { name: 'Load more runs' }).click();
  await expect.element(page.getByRole('link', { name: 'Another change' })).toBeVisible();
  expect(Object.fromEntries(queries.at(-1)!)).toMatchObject({ model: 'model-a', bucket: '0-100', cursor: 'next' });
  await page.getByText('How credit totals overlap').click();
  await expect.element(page.getByText(/2 selected, 5 in range, 8 whole run/)).toBeVisible();
});

it('traces a family and day into matching runs, retaining the intersection while resizing and folding', async () => {
  const queries: URLSearchParams[] = [];
  const from = '2026-12-11T00:00:00.000Z';
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.startsWith('/api/insights/runs')) return Response.json({
      ...summary,
      modelStages: ['claude-a', 'claude-b'].map((model) => ({ model, stage: 'review', ...aggregate })),
      timeline: [{ id: from, startAt: from, endAt: '2026-12-11T23:59:59.999Z', label: 'Dec 11', shortLabel: 'Fri',
        ...aggregate, byStage: [{ stage: 'review', ...aggregate }], byModel: [], byRuntime: [], partial: false }],
    });
    queries.push(params(url));
    return Response.json({ items: [{ ...run, workMode: 'github_managed', credits: 101, unmeasuredSessions: 0,
      selection: { credits: 1, unmeasuredSessions: 0, sessions: 1, byModelStage: [
        { model: 'claude-a', stage: 'review', credits: 1, unmeasuredSessions: 0, sessions: 1 },
      ] }, wholeRun: { credits: 108, sessions: 3, unmeasuredSessions: 0 } }], nextCursor: null });
  });
  render();
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  const ribbon = page.getByRole('button', { name: /Filter flow Review to Anthropic/ });
  (ribbon.element() as SVGElement).focus();
  await userEvent.keyboard('{Enter}');
  await page.getByRole('button', { name: /Filter timeline bucket Dec 11/ }).click();
  await page.getByRole('combobox', { name: 'Filter runtime' }).selectOptions('github_managed');
  const grid = page.getByRole('table', { name: 'Run contributions' });
  await expect.element(grid.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  for (const name of ['Selected', 'Range', 'Whole run']) await expect.element(grid.getByRole('columnheader', { name })).toBeVisible();
  for (const amount of ['1', '101', '108']) await expect.element(grid.getByRole('cell', { name: amount, exact: true })).toBeVisible();
  await grid.getByRole('button', { name: /Breakdown/ }).click();
  await expect.element(grid.getByText(/claude-a/)).toBeVisible();
  const bar = page.getByRole('separator', { name: 'Resize evidence' });
  (bar.element() as HTMLElement).focus();
  const height = bar.element().getAttribute('aria-valuenow');
  await userEvent.keyboard('{ArrowUp}');
  expect(bar.element().getAttribute('aria-valuenow')).not.toBe(height);
  await page.getByRole('button', { name: 'Fold evidence' }).click();
  await expect.element(grid).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Expand evidence' }).click();
  await expect.element(grid).toBeVisible();
  expect(queries).toHaveLength(3);
  expect(Object.fromEntries(queries.at(-1)!)).toMatchObject({ provider: 'anthropic', stage: 'review', from, workMode: 'github_managed' });
});

it('keeps provider scope explicit in the grid and replaces it when drilling into a model', async () => {
  await page.viewport(1080, 720);
  const queries: URLSearchParams[] = [];
  const models = ['gpt-5', 'gpt-5-mini', 'Unknown'];
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.startsWith('/api/insights/runs')) return Response.json({
      ...summary, models: models.map((model) => ({ model, ...aggregate })),
      modelStages: models.map((model) => ({ model, stage: 'review', ...aggregate })),
    });
    queries.push(params(url));
    return Response.json({ items: [{ ...run, selection: { ...run.selection,
      byModelStage: [{ model: 'gpt-5', stage: 'review', credits: 0, sessions: 1, unmeasuredSessions: 0 }] } }], nextCursor: null });
  });
  render();
  await page.getByRole('button', { name: 'Inspect provider OpenAI' }).click();
  const drawer = page.getByRole('complementary', { name: /Matching runs/ });
  await expect.element(drawer.getByText(/Filters: OpenAI/)).toBeVisible();
  await expect.element(drawer.getByRole('button', { name: 'Show runs for Unknown, Review' })).not.toBeInTheDocument();
  const breakdown = drawer.getByRole('button', { name: 'Breakdown', exact: true });
  await breakdown.click();
  await expect.element(drawer.getByText('gpt-5 · Review · 1 session · 0 credits')).toBeVisible();
  await breakdown.click();
  await expect.element(breakdown).toHaveAttribute('aria-expanded', 'false');
  await drawer.getByRole('button', { name: 'Show runs for gpt-5, Review' }).click();
  expect(Object.fromEntries(queries.at(-1)!)).toEqual({ range: '7d', model: 'gpt-5', stage: 'review' });
  await page.getByRole('button', { name: 'Inspect provider OpenAI' }).click();
  await page.getByLabelText('Filter model').selectOptions('gpt-5-mini');
  expect(Object.fromEntries(queries.at(-1)!)).toEqual({ range: '7d', model: 'gpt-5-mini', stage: 'review' });
  await page.getByRole('button', { name: 'Exclude Unknown' }).click();
  expect(queries.at(-1)!.get('excludeUnknown')).toBe('1');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: /Inspect runs/ }).click();
  await expect.element(page.getByLabelText('Filter model')).toHaveValue('gpt-5-mini');
  await page.getByRole('button', { name: 'Restore Unknown' }).click();
  await page.getByRole('button', { name: 'Inspect provider Unknown' }).click();
  await page.getByRole('button', { name: 'Exclude Unknown' }).click();
  expect(queries.at(-1)!.has('provider')).toBe(false);
});

it('toggles a repeated day and provider ribbon off without changing the selected range', async () => {
  const from = '2026-12-11T00:00:00.000Z';
  const queries: URLSearchParams[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.startsWith('/api/insights/runs')) return Response.json({
      ...summary, modelStages: [{ model: 'gpt-5', stage: 'review', ...aggregate }],
      timeline: [{ id: from, startAt: from, endAt: '2026-12-11T23:59:59.999Z', label: 'Dec 11', shortLabel: 'Fri',
        ...aggregate, byStage: [{ stage: 'review', ...aggregate }], byModel: [], byRuntime: [], partial: false }],
    });
    queries.push(params(url));
    return Response.json({ items: [run], nextCursor: null });
  });
  render();
  await page.getByRole('button', { name: 'Providers' }).click();
  const ribbon = page.getByRole('button', { name: /Filter flow Review to OpenAI/ });
  const day = page.getByRole('button', { name: /Filter timeline bucket Dec 11/ });
  (ribbon.element() as SVGElement).focus();
  await userEvent.keyboard('{Enter}');
  await day.click();
  expect(queries.at(-1)!.get('from')).toBe(from);
  await day.click();
  expect(Object.fromEntries(queries.at(-1)!)).toEqual({ range: '7d', provider: 'openai', stage: 'review' });
  await expect.element(page.getByRole('button', { name: 'Remove time filter Dec 11' })).not.toBeInTheDocument();
  (ribbon.element() as SVGElement).focus();
  await userEvent.keyboard('{Enter}');
  expect(Object.fromEntries(queries.at(-1)!)).toEqual({ range: '7d' });
});

it('opens a chart-driven inspector with exact combined filters and stable focus', async () => {
  const fetchMock = vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [run], nextCursor: null }) : Response.json(summary));
  vi.stubGlobal('fetch', fetchMock);
  render();

  await expect.element(page.getByRole('region', { name: 'Insights overview' })).toBeVisible();
  const model = page.getByRole('button', { name: 'Drill into model model-a' });
  (model.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  expect(document.activeElement).toBe(model.element());
  expect(fetchMock.mock.calls.filter(([url]) => url.startsWith('/api/insights/runs'))).toHaveLength(1);
  await expect.element(page.getByRole('button', { name: 'Remove model filter model-a' })).toBeVisible();

  await page.getByLabelText('Filter stage').selectOptions('review');
  await page.getByLabelText('Filter cost bucket').selectOptions('100-300');
  await vi.waitFor(() => {
    const latest = params(fetchMock.mock.calls.filter(([url]) => url.startsWith('/api/insights/runs')).at(-1)![0]);
    expect([latest.get('model'), latest.get('stage'), latest.get('bucket')])
      .toEqual(['model-a', 'review', '100-300']);
  });
  await expect.element(page.getByRole('button', { name: 'Remove model filter model-a' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Remove stage filter Review' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Remove cost filter 100 to <300 credits' })).toBeVisible();
  await expect.element(page.getByText('The model-by-stage breakdown is unavailable with a cost bucket filter. Clear the cost bucket to see it.')).toBeVisible();

  const modelChip = page.getByRole('button', { name: 'Remove model filter model-a' });
  (modelChip.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  await vi.waitFor(() => expect(document.activeElement).toBe(page.getByLabelText('Filter model').element()));
  await vi.waitFor(() => {
    const latest = params(fetchMock.mock.calls.filter(([url]) => url.startsWith('/api/insights/runs')).at(-1)![0]);
    expect([latest.get('model'), latest.get('stage'), latest.get('bucket')])
      .toEqual([null, 'review', '100-300']);
  });
});

it('keeps long analytics labels and exact tables inside a 320px workspace', async () => {
  const longModel = 'claude-sonnet-5-5-with-an-intentionally-long-provider-label';
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [run], nextCursor: null })
    : Response.json({ ...summary, models: [{ ...summary.models[1]!, model: longModel }] })));
  target.style.width = '320px';
  render();
  await expect.element(page.getByRole('region', { name: 'Insights overview' })).toBeVisible();
  const root = target.firstElementChild as HTMLElement;
  expect(root.scrollWidth).toBeLessThanOrEqual(root.clientWidth);

  await page.getByRole('region', { name: 'Models' }).getByRole('button', { name: 'Table', exact: true }).click();
  const table = page.getByRole('region', { name: 'Models contribution table' }).element() as HTMLElement;
  expect(table.scrollWidth).toBeGreaterThan(table.clientWidth);
  table.focus();
  expect(document.activeElement).toBe(table);
  await userEvent.keyboard('{ArrowRight}');
  await vi.waitFor(() => expect(table.scrollLeft).toBeGreaterThan(0));
  await expect.element(page.getByRole('button', { name: `Drill into model ${longModel}` })).toHaveAttribute('title', longModel);
});

it('offers to widen scope for an action elsewhere without including it in the scoped totals', async () => {
  const pulse = createShellPulse();
  const action = { runId: 'other', repoId: 'r3', connectionId: 'c3', repoName: 'shop', title: 'Check taxes', workItemKey: '7',
    state: 'working' as const, pendingItems: [{ kind: 'action' as const, id: 'retry', label: 'Retry', since: '2026-12-01' }] };
  pulse.recordPulse(pulseFixture({ runs: [action, { ...action, repoId: 'r2', connectionId: 'c2', runId: 'hidden', title: 'Unchecked work' }] }));
  const setScope = vi.fn();
  vi.stubGlobal('fetch', async () => Response.json({ ...summary,
    repositories: [...summary.repositories, { id: 'r3', connectionId: 'c3', name: 'shop', provider: 'github' }],
  }));
  try {
    render({ pulse, scope: 'r1', scopeName: 'catalog', setScope });
    await expect.element(page.getByText(/1 run needs your action in another repository/)).toBeVisible();
    await page.getByRole('button', { name: 'Elsewhere' }).click();
    await expect.element(page.getByRole('link', { name: /shop.*#7.*Check taxes/ })).toHaveAttribute('href', '/runs/other#pending-retry');
    expect(target.textContent).not.toContain('Unchecked work');
    expect(setScope).not.toHaveBeenCalled();
    await expect.element(page.getByRole('button', { name: 'Inspect runs (2)' })).toBeVisible();
    await page.getByRole('button', { name: 'Show all repositories' }).click();
    expect(setScope).toHaveBeenCalledWith(null);
  } finally { pulse.dispose(); }
});

it('exports current attribution tables and labels incomplete run downloads without exporting the cursor', async () => {
  const makeBlob = vi.spyOn(URL, 'createObjectURL');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  async function contents() {
    const blob = makeBlob.mock.calls.at(-1)?.[0];
    if (!(blob instanceof Blob)) throw new Error('Missing export');
    return blob.text();
  }
  const model = 'Model, "small"';
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.startsWith('/api/insights/runs')
    ? { items: [run], nextCursor: 'unexported-page-cursor' }
    : { ...summary, models: [{ model, ...aggregate }] }));
  render();
  const exports = page.getByRole('group', { name: 'Export summary' });
  await exports.getByRole('button', { name: 'Export CSV' }).click();
  expect(await contents()).toContain('"Model, ""small"""');
  expect(await contents()).toContain('model-a,review');
  await exports.getByRole('button', { name: 'Export JSON' }).click();
  expect(JSON.parse(await contents())).toMatchObject({ range: '7d', models: [{ model }], totals: aggregate });
  await page.getByRole('button', { name: 'Inspect runs (2)' }).click();
  const drawer = page.getByRole('complementary', { name: /Matching runs/ });
  await expect.element(drawer.getByText('Loaded rows (1)')).toBeVisible();
  await drawer.getByRole('button', { name: 'Export CSV' }).click();
  expect(await contents()).toContain('loaded_rows_only');
  await drawer.getByRole('button', { name: 'Export JSON' }).click();
  expect(JSON.parse(await contents())).toMatchObject({ coverage: 'loaded_rows_only', runs: [run] });
  expect(await contents()).not.toContain('unexported-page-cursor');
});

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
  await expect.element(page.getByText('1 run and 1 session have unmeasured costs. Partly measured totals are lower bounds.')).toBeVisible();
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
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('region', { name: 'Models' }).getByRole('button', { name: 'Stages', exact: true }).click();
  await page.getByRole('button', { name: 'Drill into stage Review' }).click();
  await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('stage=review') && !url.includes('model='))).toBe(true));
  await page.getByRole('button', { name: 'Show runs for model-a, Review' }).click();
  for (const bucket of COST_BUCKETS) {
    await page.getByLabelText('Filter cost bucket').selectOptions(bucket.id);
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => params(url).get('bucket') === bucket.id &&
      params(url).get('model') === 'model-a' && params(url).get('stage') === 'review')).toBe(true));
  }
  await page.getByLabelText('Date range').selectOptions('30d');
  await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/insights?range=30d')).toBe(true));
  await expect.element(page.getByRole('heading', { name: /Matching runs/ })).not.toBeInTheDocument();
  expect(fetchMock.mock.calls.every(([url]) => url.startsWith('/api/insights'))).toBe(true);
  expect(target.textContent).not.toContain('NaN');
});

it('supports composable cross-filtering, sticky filter bar, Exclude Unknown zoom, metric switcher, and drawer controls', async () => {
  const fetchMock = vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [run], nextCursor: null }) : Response.json(summary));
  vi.stubGlobal('fetch', fetchMock);
  render();
  const latest = () => params(fetchMock.mock.calls.filter(([url]) => url.startsWith('/api/insights/runs')).at(-1)![0]);
  const drawer = () => target.querySelector('aside.drawer')!;

  // Primary metric switcher
  await page.getByRole('group', { name: 'Primary metric' }).getByRole('button', { name: 'Est. USD' }).click();
  await page.getByRole('group', { name: 'Primary metric' }).getByRole('button', { name: 'AI credits' }).click();

  // Exclude Unknown toggle + callout + restore
  await page.getByRole('button', { name: 'Exclude Unknown' }).click();
  await expect.element(page.getByText(/Known models zoomed:/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Drill into model Unknown' })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Restore Unknown' }).click();
  await expect.element(page.getByRole('button', { name: 'Drill into model Unknown' })).toBeVisible();

  // Model drill -> drawer opens with contextual breakdown
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await expect.element(page.getByRole('button', { name: 'Show runs for model-a, Review' })).toBeVisible();
  expect(drawer().textContent).not.toContain('Unknown · Review');
  expect(drawer().textContent).toContain('model-a · Unknown');

  // Sticky cross-filter bar appears; Escape closes drawer while preserving filters; Open matching runs reopens it
  await expect.element(page.getByRole('region', { name: 'Active cross-filters' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  expect(target.querySelector('aside.drawer')).toBeNull();
  await page.getByRole('button', { name: 'Open matching runs' }).click();
  expect(target.querySelector('aside.drawer')).not.toBeNull();

  // Composing stage filter via breakdown row
  await page.getByRole('button', { name: 'Show runs for model-a, Review' }).click();
  await vi.waitFor(() => expect([latest().get('model'), latest().get('stage')]).toEqual(['model-a', 'review']));
  expect(drawer().textContent).not.toContain('model-a · Unknown');

  // Adding cost bucket disables model-by-stage breakdown
  await page.getByLabelText('Filter cost bucket').selectOptions('100-300');
  await vi.waitFor(() => expect(latest().get('bucket')).toBe('100-300'));
  await expect.element(page.getByText('The model-by-stage breakdown is unavailable with a cost bucket filter. Clear the cost bucket to see it.')).toBeVisible();

  // Clearing via selects and switching model
  await page.getByLabelText('Filter cost bucket').selectOptions('');
  await page.getByLabelText('Filter model').selectOptions('');
  await vi.waitFor(() => expect([latest().get('model'), latest().get('stage'), latest().get('bucket')]).toEqual([null, 'review', null]));
  expect(drawer().textContent).toContain('Unknown · Review');
  await page.getByRole('button', { name: 'Show runs for Unknown, Review' }).click();
  await vi.waitFor(() => expect([latest().get('model'), latest().get('stage')]).toEqual(['Unknown', 'review']));
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await vi.waitFor(() => expect([latest().get('model'), latest().get('stage'), latest().get('bucket')]).toEqual([null, null, null]));
});

it('distinguishes unmeasured metrics from rounded estimates', async () => {
  const model = {
    ...aggregate,
    model: 'estimated',
    averageCreditsPerRun: 1 / 3,
    premiumRequests: null,
    unmeasuredSessions: 0,
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...summary,
    models: [model],
    stages: [{ ...aggregate, stage: 'review' }],
    modelStages: [],
  })));
  render();

  await page.getByRole('region', { name: 'Models' }).getByRole('button', { name: 'Table' }).click();
  const button = page.getByRole('button', { name: 'Drill into model estimated' });
  await expect.element(button).toBeVisible();
  const row = button.element().closest('tr')!;
  expect(row.textContent).toContain('Not measured');
  expect(row.textContent).toContain('≈ 0.333333333333');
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
  await page.getByRole('region', { name: 'Models' }).getByRole('button', { name: 'Stages', exact: true }).click();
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
  await vi.waitFor(() => expect(document.activeElement)
    .toBe(page.getByLabelText('Date range').element()));
  await page.getByLabelText('Date range').selectOptions('30d');
  await page.getByLabelText('Date range').selectOptions('1y');
  await expect.element(page.getByRole('heading', { name: 'Models' })).toBeVisible();
  slowSummary.resolve(Response.json({ ...summary, models: [], range: '30d' }));
  await vi.waitFor(() => expect(target.textContent).not.toContain('No model sessions recorded'));
  expect(target.textContent).not.toContain('Stale run');
});

it('keeps a drill opened while a summary refresh was in flight', async () => {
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
  await expect.element(page.getByRole('heading', { name: /Matching runs/ })).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Remove model filter model-a' })).toBeVisible();
  expect(document.activeElement).toBe(page.getByRole('button', { name: 'Drill into model model-a' }).element());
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
  await page.getByRole('region', { name: 'Models' }).getByRole('button', { name: 'Stages', exact: true }).click();
  await page.getByRole('button', { name: 'Drill into stage Unknown' }).click();
  await expect.element(page.getByText('Runs could not be loaded. Try again.')).toBeVisible();
  await page.getByRole('button', { name: 'Retry runs' }).click();
  await expect.element(page.getByText('No matching runs.')).toBeVisible();
  failSummary = true;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByText(/Showing stale insights/)).toBeVisible();
  failSummary = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByText(/Showing stale insights/)).not.toBeInTheDocument();
});

it('toggles, removes, and clears multi-dimension filter chips across the page bar and runs drawer', async () => {
  const richSummary = {
    ...summary,
    timeline: [
      {
        id: '2026-12-11T00:00:00.000Z', label: 'Dec 11', shortLabel: 'Fri',
        startAt: '2026-12-11T00:00:00.000Z', endAt: '2026-12-11T23:59:59.999Z', partial: false,
        runs: 1, measuredRuns: 1, sessions: 1, credits: 5.5, unmeasuredSessions: 0,
        byStage: [{ stage: 'implementation' as const, credits: 5.5, sessions: 1, runs: 1, unmeasuredSessions: 0 }],
        byModel: [{ model: 'model-a', credits: 5.5, sessions: 1, runs: 1, unmeasuredSessions: 0 }],
        byRuntime: [{ workMode: 'github_managed' as const, credits: 5.5, sessions: 1, runs: 1, unmeasuredSessions: 0 }],
      },
      {
        id: '2026-12-12T00:00:00.000Z', label: 'Dec 12', shortLabel: 'Sat',
        startAt: '2026-12-12T00:00:00.000Z', endAt: '2026-12-12T23:59:59.999Z', partial: false,
        runs: 1, measuredRuns: 1, sessions: 1, credits: 8, unmeasuredSessions: 0,
        byStage: [{ stage: 'implementation' as const, credits: 8, sessions: 1, runs: 1, unmeasuredSessions: 0 }],
        byModel: [{ model: 'model-a', credits: 8, sessions: 1, runs: 1, unmeasuredSessions: 0 }],
        byRuntime: [{ workMode: 'github_managed' as const, credits: 8, sessions: 1, runs: 1, unmeasuredSessions: 0 }],
      },
    ],
    runtimes: [{ workMode: 'github_managed' as const, runs: 1, measuredRuns: 1, sessions: 1, credits: 5.5, unmeasuredSessions: 0 }],
    outcomes: [{ state: 'completed', runs: 1, credits: 5.5, unmeasuredSessions: 0 }],
  };
  const richRun = {
    ...run,
    unmeasuredSessions: 1,
    stageCredits: [
      { stage: 'implementation', credits: 5.5, sessions: 1, unmeasuredSessions: 0 },
      { stage: 'custom_stage', credits: null, sessions: 1, unmeasuredSessions: 1 },
    ],
  };

  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [richRun], nextCursor: 'next-1' })
    : Response.json(richSummary)));

  render();
  // Select time bucket via sparkline, model via contribution bar, runtime and outcome -> accumulates chips on bar and drawer
  await page.getByRole('button', { name: /AI credits on Dec 11/ }).click();
  await expect.element(page.getByRole('region', { name: 'Active cross-filters' })).toBeVisible();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  // Keyboard scroll Left/Right on drawer breakdown table while model filter is active without cost bucket
  const drawerTable = page.getByRole('region', { name: 'Selected model and stage breakdown table' }).element() as HTMLElement;
  drawerTable.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  drawerTable.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));

  await page.getByRole('button', { name: /Filter runtime GitHub-managed/i }).click();
  await page.getByRole('button', { name: /Filter outcome Completed/i }).click();
  await page.getByLabelText('Filter cost bucket').selectOptions('0-100');

  // Remove model filter from the sticky filter bar, and remove time, runtime, outcome from the drawer
  const pageBar = page.getByRole('region', { name: 'Active cross-filters' });
  await pageBar.getByRole('button', { name: /Model: model-a/ }).click();
  await page.getByRole('button', { name: 'Remove time filter Dec 11' }).click();
  await page.getByRole('button', { name: /Remove runtime filter GitHub-managed/ }).click();
  await page.getByRole('button', { name: /Remove outcome filter Completed/ }).click();

  // Close drawer, re-open via Open matching runs, then Clear all
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Open matching runs' }).click();
  await expect.element(page.getByRole('heading', { name: /Matching runs\s*\(1\+\)/ })).toBeVisible();
  await pageBar.getByRole('button', { name: 'Clear all' }).click();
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
  instance = mount(InsightsPage, { target, props: { read: readInsights }, context });
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('/runs?') && params(url).get('repoId') === 'r1')).toBe(true));
  scope = 'r2';
  updateScope();
  await expect.element(page.getByText('No model sessions recorded in this period.')).toBeVisible();
  expect(fetchMock.mock.calls.some(([url]) => url === '/api/insights?range=7d&repoId=r2')).toBe(true);
  pending.resolve(Response.json({ items: [run], nextCursor: null }));
  await expect.element(page.getByRole('heading', { name: /Matching runs/ })).not.toBeInTheDocument();
  expect(target.textContent).not.toContain('Fix pagination');
});

it('preserves exact cost values, small nonzero values and bucket boundaries', async () => {
  const amounts = { ...aggregate, credits: 5.499, averageCreditsPerRun: 0.00001, premiumRequests: 0.001 };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [{ ...run, credits: 0.000001 }], nextCursor: null })
    : Response.json({ ...summary, totals: amounts, models: [{ model: 'model-a', ...amounts }],
      costBuckets: summary.costBuckets.map((bucket) => ({ ...bucket,
        runs: bucket.id === '0-100' ? 1 : 0, credits: bucket.id === '0-100' ? 99.999 : 0 })) })));
  render();
  await expect.element(page.getByText('2 runs · 1 measured · ≥ 5.49 AI credits')).toBeVisible();
  const contrib = page.getByRole('region', { name: 'Models' });
  await contrib.getByRole('button', { name: 'Table', exact: true }).click();
  const row = page.getByRole('button', { name: 'Drill into model model-a' }).element().closest('tr')!;
  expect(row.textContent).toContain('≥ 5.499');
  expect(row.textContent).toContain('≥ 0.00001');
  expect(row.textContent).toContain('0.001');
  await contrib.getByRole('button', { name: 'Cost bands', exact: true }).click();
  const costTable = page.getByRole('region', { name: 'Cost bands contribution table' });
  expect(costTable.getByRole('button', { name: 'Drill into 0 to <100 credits' }).element().closest('tr')?.textContent)
    .toContain('≥ 99.999');
  await page.getByRole('region', { name: 'Cost bands' }).getByRole('button', { name: 'Models', exact: true }).click();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  await expect.element(page.getByRole('table', { name: 'Run contributions' }).getByRole('cell', { name: '≥ 0.000001' })).toBeVisible();
});

it('truncates floating-point artifacts without overstating lower bounds or crossing buckets', async () => {
  const amounts = { ...aggregate, credits: 0.1 + 0.2, averageCreditsPerRun: 1e-25, premiumRequests: 0 };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...summary, totals: amounts, models: [{ model: 'model-a', ...amounts }],
    costBuckets: summary.costBuckets.map((bucket) => ({ ...bucket,
      runs: bucket.id === '0-100' ? 1 : 0, credits: bucket.id === '0-100' ? 99.99999999999999 : 0 })),
  })));
  render();
  await expect.element(page.getByText('2 runs · 1 measured · ≥ 0.3 AI credits')).toBeVisible();
  const contrib = page.getByRole('region', { name: 'Models' });
  await contrib.getByRole('button', { name: 'Table', exact: true }).click();
  const row = page.getByRole('button', { name: 'Drill into model model-a' }).element().closest('tr')!;
  expect(row.textContent).toContain('≥ 1E-25');
  expect(row.textContent).not.toContain('0.30000000000000004');
  await contrib.getByRole('button', { name: 'Cost bands', exact: true }).click();
  const costTable = page.getByRole('region', { name: 'Cost bands contribution table' });
  expect(costTable.getByRole('button', { name: 'Drill into 0 to <100 credits' }).element().closest('tr')?.textContent)
    .toContain('≥ 99.999999999');
});

it('exposes every scrolling table as a named keyboard-focusable region', async () => {
  target.style.width = '160px';
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [run], nextCursor: null }) : Response.json(summary)));
  render();
  await expect.element(page.getByRole('region', { name: 'Insights overview' })).toBeVisible();
  await page.getByRole('region', { name: 'Models' }).getByRole('button', { name: 'Table', exact: true }).click();

  const verifyRegion = async (name: string) => {
    const region = page.getByRole('region', { name, exact: true }).element() as HTMLElement;
    expect(region.getAttribute('tabindex')).toBe('0');
    expect(region.scrollWidth).toBeGreaterThan(region.clientWidth);
    region.focus();
    expect(document.activeElement).toBe(region);
    await userEvent.keyboard('{ArrowRight}');
    await vi.waitFor(() => expect(region.scrollLeft).toBeGreaterThan(0));
  };
  await verifyRegion('Models contribution table');
  await page.getByRole('region', { name: 'Models' }).getByRole('button', { name: 'Stages', exact: true }).click();
  await verifyRegion('Stages contribution table');
  await page.getByRole('region', { name: 'Stages' }).getByRole('button', { name: 'Cost bands', exact: true }).click();
  await verifyRegion('Cost bands contribution table');
  await page.getByRole('region', { name: 'Cost bands' }).getByRole('button', { name: 'Models', exact: true }).click();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  await verifyRegion('Models by stage table');
  await verifyRegion('Selected model and stage breakdown table');
});

it('moves keyboard focus to a stable control when retrying a failed page', async () => {
  const pending = Promise.withResolvers<Response>();
  let calls = 0;
  const fetchMock = vi.fn(async (url: string) => {
    if (!url.startsWith('/api/insights/runs')) return Response.json(summary);
    calls += 1;
    if (calls === 1) return Response.json({ items: [run], nextCursor: 'next-page' });
    if (calls === 2) return new Response(null, { status: 503 });
    return pending.promise;
  });
  vi.stubGlobal('fetch', fetchMock);
  render();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await page.getByRole('button', { name: 'Load more runs' }).click();
  const retry = page.getByRole('button', { name: 'Retry runs' });
  await expect.element(retry).toBeVisible();
  (retry.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  expect(document.activeElement).toBe(page.getByRole('button', { name: 'Clear filters' }).element());
  expect(params(fetchMock.mock.calls.at(-1)![0]).get('cursor')).toBe('next-page');
  pending.resolve(Response.json({ items: [{ ...run, runId: 'run-2', title: 'Second run' }], nextCursor: null }));
  await expect.element(page.getByRole('link', { name: 'Second run' })).toBeVisible();
  expect(document.activeElement).toBe(page.getByRole('button', { name: 'Clear filters' }).element());
});

it('refreshes every 30 seconds when idle, deferring during drills and focused interactions', async () => {
  let poll = () => {};
  const intervals = vi.spyOn(window, 'setInterval').mockImplementation(((callback: TimerHandler, delay?: number) => {
    if (delay === 30_000) poll = callback as () => void;
    return 12345;
  }) as typeof window.setInterval);
  let reads = 0;
  const fetchMock = vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json(params(url).has('cursor') ? { items: [{ ...run, runId: 'run-2', title: 'Second run' }], nextCursor: null }
      : { items: [run], nextCursor: 'next-page' })
    : Response.json({ ...summary, totals: { ...aggregate, runs: ++reads } }));
  vi.stubGlobal('fetch', fetchMock);
  render();
  await expect.element(page.getByText('1 run · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  expect(intervals.mock.calls.some(([, delay]) => delay === 30_000)).toBe(true);
  poll();
  await expect.element(page.getByText('2 runs · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  const model = page.getByRole('button', { name: 'Drill into model model-a' });
  (model.element() as HTMLElement).focus();
  poll();
  await expect.element(page.getByText('Refresh deferred')).toBeVisible();
  await expect.element(page.getByText('New usage data available')).not.toBeInTheDocument();
  expect(reads).toBe(2);
  expect(document.activeElement).toBe(model.element());
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  const more = page.getByRole('button', { name: 'Load more runs' });
  (more.element() as HTMLElement).focus();
  poll();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('link', { name: 'Second run' })).toBeVisible();
  expect(document.activeElement).toBe(more.element());
  expect(reads).toBe(2);
  await page.getByRole('button', { name: 'Apply refresh' }).click();
  await expect.element(page.getByText('3 runs · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  await expect.element(page.getByText('Refresh deferred')).not.toBeInTheDocument();
  await expect.element(page.getByRole('combobox', { name: 'Filter model' })).toHaveValue('model-a');
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Second run' })).not.toBeInTheDocument();
  expect(params(fetchMock.mock.calls.at(-1)![0]).get('model')).toBe('model-a');
});

it('does not replace a summary or clear a drill started during a background refresh', async () => {
  let poll = () => {};
  vi.spyOn(window, 'setInterval').mockImplementation(((callback: TimerHandler, delay?: number) => {
    if (delay === 30_000) poll = callback as () => void;
    return 12345;
  }) as typeof window.setInterval);
  const pending = Promise.withResolvers<Response>();
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [run], nextCursor: 'next-page' })
    : ++reads === 1 ? Response.json(summary) : pending.promise));
  render();
  await expect.element(page.getByRole('button', { name: 'Drill into model model-a' })).toBeVisible();
  poll();
  const model = page.getByRole('button', { name: 'Drill into model model-a' });
  await model.click();
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  pending.resolve(Response.json({ ...summary, models: [] }));
  await expect.element(page.getByText('New usage data available')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  await expect.element(model).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Load more runs' })).toHaveAttribute('aria-disabled', 'false');
});

it('preserves focused controls when a background summary arrives during keyboard interaction', async () => {
  let poll = () => {};
  vi.spyOn(window, 'setInterval').mockImplementation(((callback: TimerHandler, delay?: number) => {
    if (delay === 30_000) poll = callback as () => void;
    return 12345;
  }) as typeof window.setInterval);
  const pending = Promise.withResolvers<Response>();
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async () => ++reads === 1 ? Response.json(summary) : pending.promise));
  render();
  const model = page.getByRole('button', { name: 'Drill into model model-a' });
  await expect.element(model).toBeVisible();
  poll();
  (model.element() as HTMLElement).focus();
  pending.resolve(Response.json({ ...summary, models: [] }));
  await expect.element(page.getByText('New usage data available')).toBeVisible();
  await expect.element(model).toBeVisible();
  expect(document.activeElement).toBe(model.element());
});

it('keeps a drill and its cursor when a background refresh fails, then handles a stale cursor', async () => {
  let poll = () => {};
  vi.spyOn(window, 'setInterval').mockImplementation(((callback: TimerHandler, delay?: number) => {
    if (delay === 30_000) poll = callback as () => void;
    return 12345;
  }) as typeof window.setInterval);
  const pending = Promise.withResolvers<Response>();
  let reads = 0;
  const fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/insights/runs')) {
      return params(url).has('cursor') ? Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 })
        : Response.json({ items: [run], nextCursor: 'next-page' });
    }
    return ++reads === 1 ? Response.json(summary) : pending.promise;
  });
  vi.stubGlobal('fetch', fetchMock);
  render();
  await expect.element(page.getByRole('button', { name: 'Drill into model model-a' })).toBeVisible();
  poll();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  const more = page.getByRole('button', { name: 'Load more runs' });
  (more.element() as HTMLElement).focus();
  pending.resolve(new Response(null, { status: 503 }));
  await expect.element(page.getByText(/Showing stale insights/)).toBeVisible();
  expect(document.activeElement).toBe(more.element());
  poll();
  expect(reads).toBe(2);
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByText('The run snapshot changed. Refresh insights to start again.')).toBeVisible();
  expect(params(fetchMock.mock.calls.at(-1)![0]).get('cursor')).toBe('next-page');
  await vi.waitFor(() => expect(document.activeElement).toBe(page.getByRole('button', { name: 'Refresh insights' }).element()));
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).not.toBeInTheDocument();
});

it('marks a stalled poll stale during a drill and preserves the drill', async () => {
  let poll = () => {};
  let expire = () => {};
  vi.spyOn(window, 'setInterval').mockImplementation(((callback: TimerHandler, delay?: number) => {
    if (delay === 30_000) poll = callback as () => void;
    return 12345;
  }) as typeof window.setInterval);
  const setTimeoutOriginal = window.setTimeout.bind(window);
  vi.spyOn(window, 'setTimeout').mockImplementation(((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay === 30_000) {
      expire = callback as () => void;
      return 1234567;
    }
    return setTimeoutOriginal(callback, delay, ...args);
  }) as typeof window.setTimeout);
  const pending = Promise.withResolvers<Response>();
  let reads = 0;
  let pollSignal: AbortSignal | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/insights/runs')) return Response.json({ items: [run], nextCursor: null });
    reads += 1;
    if (reads === 2) { pollSignal = init?.signal ?? undefined; return pending.promise; }
    return Response.json({ ...summary, totals: { ...aggregate, runs: reads } });
  }));
  render();
  await expect.element(page.getByText('1 run · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  poll();
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();
  expire();
  await expect.element(page.getByText(/Showing stale insights/)).toBeVisible();
  expect(pollSignal?.aborted).toBe(true);
  poll();
  await expect.element(page.getByText('Refresh deferred')).toBeVisible();
  await expect.element(page.getByText(/Showing stale insights/)).toBeVisible();
  expect(reads).toBe(2);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByText('3 runs · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  pending.resolve(Response.json({ ...summary, totals: { ...aggregate, runs: 99 } }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await expect.element(page.getByText('3 runs · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
});

it('retries automatically after a stalled poll times out while idle', async () => {
  let poll = () => {};
  let expire = () => {};
  vi.spyOn(window, 'setInterval').mockImplementation(((callback: TimerHandler, delay?: number) => {
    if (delay === 30_000) poll = callback as () => void;
    return 12345;
  }) as typeof window.setInterval);
  const setTimeoutOriginal = window.setTimeout.bind(window);
  vi.spyOn(window, 'setTimeout').mockImplementation(((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay === 30_000) { expire = callback as () => void; return 1234567; }
    return setTimeoutOriginal(callback, delay, ...args);
  }) as typeof window.setTimeout);
  const pending = Promise.withResolvers<Response>();
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async () => ++reads === 2 ? pending.promise
    : Response.json({ ...summary, totals: { ...aggregate, runs: reads } })));
  render();
  await expect.element(page.getByText('1 run · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  poll();
  expire();
  await expect.element(page.getByText(/Showing stale insights/)).toBeVisible();
  poll();
  await expect.element(page.getByText('3 runs · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  pending.resolve(Response.json({ ...summary, totals: { ...aggregate, runs: 99 } }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await expect.element(page.getByText('3 runs · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
});

it.each(['manual', 'poll'] as const)('resumes polling after a hung %s request is superseded', async (kind) => {
  let poll = () => {};
  vi.spyOn(window, 'setInterval').mockImplementation(((callback: TimerHandler, delay?: number) => {
    if (delay === 30_000) poll = callback as () => void;
    return 12345;
  }) as typeof window.setInterval);
  const pending = Promise.withResolvers<Response>();
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    reads += 1;
    if (reads === 2) return pending.promise;
    return Response.json({ ...summary, totals: { ...aggregate, runs: reads } });
  }));
  render();
  await expect.element(page.getByText('1 run · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  if (kind === 'poll') poll();
  else await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  expect(reads).toBe(2);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByText('3 runs · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  (document.activeElement as HTMLElement).blur();
  poll();
  await expect.element(page.getByText('4 runs · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  pending.resolve(Response.json({ ...summary, totals: { ...aggregate, runs: 99 } }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await expect.element(page.getByText('4 runs · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
});

it('displays Not measured and exact measured totals, empty model-stage breakdowns, workItemKey fallbacks, and ignores hidden polls', async () => {
  let poll = () => {};
  vi.spyOn(window, 'setInterval').mockImplementation(((callback: TimerHandler, delay?: number) => {
    if (delay === 30_000) poll = callback as () => void;
    return 12345;
  }) as typeof window.setInterval);
  const measuredTotals = { ...aggregate, credits: 12, unmeasuredSessions: 0, unmeasuredRuns: 0 };
  const unmeasuredRow = { ...aggregate, model: 'model-unmeasured', credits: null, unmeasuredSessions: 0 };
  let summaryCalls = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/api/insights/runs')) {
      return Response.json({
        items: [{
          runId: 'run-fallback', repoName: 'org/repo', workItemKey: 'ISSUE-9', title: '',
          state: 'completed', credits: null, unmeasuredSessions: 0,
        }],
        nextCursor: null,
      });
    }
    summaryCalls++;
    return Response.json({
      ...summary,
      totals: measuredTotals,
      models: [unmeasuredRow],
      modelStages: [],
    });
  }));
  render();
  await expect.element(page.getByText('Not measured').first()).toBeVisible();
  await expect.element(page.getByText(/12 AI credits/)).toBeVisible();

  // Polling while document is hidden skips refresh.
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  poll();
  expect(summaryCalls).toBe(1);
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

  // Drill into model-unmeasured with empty modelStages -> shows empty breakdown and workItemKey fallback link + disabled Load more.
  await page.getByRole('button', { name: 'Drill into model model-unmeasured' }).click();
  await expect.element(page.getByText('No matching model and stage sessions.')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'ISSUE-9' })).toBeVisible();
  (page.getByRole('button', { name: 'Load more runs' }).element() as HTMLButtonElement).click();
});

it('groups models by provider, preserves zero versus missing, and handles stale refresh and filter removal', async () => {
  const matrix = [
    ['null', null],
    ['zero', 0],
    ['low', 0.2],
    ['medium', 0.5],
    ['high', 1],
  ] as const;
  const customSummary: InsightsDto = {
    ...summary,
    models: matrix.map(([model]) => ({ ...aggregate, model })),
    stages: [],
    modelStages: matrix.map(([model, credits]) => ({
      ...aggregate, model, stage: 'review', credits, unmeasuredSessions: credits === null ? 1 : 0,
    })),
  };
  let summaryReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/insights/runs')) return Response.json({ items: [run], nextCursor: null });
    summaryReads += 1;
    return summaryReads === 1 ? Response.json(customSummary) : new Response(null, { status: 503 });
  }));
  render();

  await expect.element(page.getByRole('region', { name: 'Models by stage table' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Inspect provider Other' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Drill into null, Review' })).toMatchTextContent('Not measured');
  await expect.element(page.getByRole('button', { name: 'Drill into zero, Review' })).toMatchTextContent('0');
  const region = page.getByRole('region', { name: 'Models by stage table' }).element() as HTMLElement;
  region.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  expect(region.scrollLeft).toBe(0);

  await page.getByRole('button', { name: 'Drill into high, Review' }).click();
  await page.getByLabelText('Filter cost bucket').selectOptions('0-100');
  await page.getByRole('button', { name: 'Remove stage filter Review' }).click();
  await vi.waitFor(() => expect(document.activeElement).toBe(page.getByLabelText('Filter stage').element()));
  await page.getByRole('button', { name: 'Remove cost filter 0 to <100 credits' }).click();
  await vi.waitFor(() => expect(document.activeElement).toBe(page.getByLabelText('Filter cost bucket').element()));
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect.element(page.getByText(/Showing stale insights/)).toBeVisible();
});

it('renders every empty contribution lens and ignores non-arrow scrolling keys', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [], nextCursor: null })
    : Response.json({ ...summary, totals: emptyAggregate, models: [], stages: [], costBuckets: [], modelStages: [] })));
  render();

  await expect.element(page.getByText('No model sessions recorded in this period.')).toBeVisible();
  await page.getByRole('button', { name: 'Stages', exact: true }).click();
  await expect.element(page.getByText('No stage sessions recorded in this period.').first()).toBeVisible();
  await page.getByRole('button', { name: 'Cost bands', exact: true }).click();
  await expect.element(page.getByText('No cost-band runs recorded in this period.')).toBeVisible();
  const chart = page.getByRole('group', { name: 'AI credits per run distribution' }).element() as HTMLElement;
  chart.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
  expect(chart.scrollLeft).toBe(0);
});

it('supports sticky cross-filter bar removals, Inspect runs, Exclude Unknown clearing Unknown model, and repo scoping', async () => {
  const richSummary: InsightsDto = {
    ...summary,
    timeline: [{
      id: '2026-12-12T00:00:00.000Z', label: 'Dec 12', shortLabel: 'Sat',
      startAt: '2026-12-12T00:00:00.000Z', endAt: '2026-12-12T23:59:59.999Z', partial: true,
      runs: 1, measuredRuns: 1, sessions: 2, credits: 5.5, unmeasuredSessions: 1,
      byStage: [{ stage: 'review', credits: 5.5, sessions: 2, runs: 1, unmeasuredSessions: 1 }],
      byModel: [{ model: 'model-a', credits: 5.5, sessions: 2, runs: 1, unmeasuredSessions: 1 }],
      byRuntime: [{ workMode: 'github_managed', credits: 5.5, sessions: 2, runs: 1, unmeasuredSessions: 1 }],
    }],
    topRuns: [{
      runId: 'run-1', repoId: 'r1', repoName: 'catalog', workItemKey: '42', title: 'Fix pagination',
      issueUrl: 'https://github.com/example/repo/issues/42', state: 'completed', workMode: 'github_managed',
      credits: 5.5, sessions: 2, unmeasuredSessions: 1, updatedAt: '2026-12-12T10:00:00.000Z',
      stageCredits: [{ stage: 'review', credits: 5.5, sessions: 2, unmeasuredSessions: 1 }],
    }],
    repoBreakdown: [{ repoId: 'r1', repoName: 'catalog', runs: 2, measuredRuns: 1, sessions: 2, credits: 5.5, unmeasuredSessions: 1 }],
    runtimes: [{ workMode: 'github_managed', runs: 2, measuredRuns: 1, sessions: 2, credits: 5.5, unmeasuredSessions: 1 }],
    outcomes: [{ state: 'completed', runs: 2, credits: 5.5, unmeasuredSessions: 1 }],
  };
  const richRun: InsightsRunsDto['items'][number] = {
    ...run,
    workMode: 'github_managed',
    sessions: 2,
    stageCredits: [{ stage: 'review', credits: 5.5, sessions: 2, unmeasuredSessions: 1 }],
  };
  const setScope = vi.fn();
  const fetchMock = vi.fn(async (url: string) => url.startsWith('/api/insights/runs')
    ? Response.json({ items: [richRun], nextCursor: null }) : Response.json(richSummary));
  vi.stubGlobal('fetch', fetchMock);
  render({ setScope });

  // Open via Inspect runs button
  await page.getByRole('button', { name: 'Inspect runs (2)' }).click();
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();

  // Clicking a top run highlights it in the drawer
  await page.getByRole('button', { name: /Inspect top run Fix pagination/ }).click();
  await expect.element(page.getByRole('link', { name: 'Fix pagination' })).toBeVisible();

  // Compose time + runtime + outcome + cost + model + stage cross-filters and remove chips via sticky bar & drawer
  await page.getByRole('button', { name: /Filter timeline Dec 12, Review/ }).click();
  await page.getByRole('button', { name: /Filter runtime GitHub-managed/ }).click();
  await page.getByRole('button', { name: /Filter outcome Completed/ }).click();
  await page.getByRole('button', { name: 'List runs: 0 to <100 credits' }).click();
  await page.getByRole('button', { name: 'Drill into model Unknown' }).click();

  // Toggling Exclude Unknown drops active model=Unknown filter and sends excludeUnknown=1
  await page.getByRole('button', { name: 'Exclude Unknown' }).click();
  await vi.waitFor(() => {
    const last = params(fetchMock.mock.calls.filter(([u]) => u.startsWith('/api/insights/runs')).at(-1)![0]);
    expect(last.get('model')).toBeNull();
    expect(last.get('excludeUnknown')).toBe('1');
  });

  // Remove chips via sticky cross-filter bar and drawer
  const bar = page.getByRole('region', { name: 'Active cross-filters' });
  await bar.getByRole('button', { name: /Time: Dec 12/ }).click();
  await bar.getByRole('button', { name: /Runtime: GitHub-managed/ }).click();
  await bar.getByRole('button', { name: /Outcome: Completed/ }).click();
  await bar.getByRole('button', { name: /Cost: 0 to <100 credits/ }).click();
  await bar.getByRole('button', { name: /Stage: Review/ }).click();

  // Compose and clear all via sticky bar
  await page.getByRole('button', { name: 'Drill into model model-a' }).click();
  await bar.getByRole('button', { name: 'Clear all' }).click();

  // Scope to repository from Band 5
  await page.getByRole('button', { name: 'Scope to repository catalog' }).click();
  expect(setScope).toHaveBeenCalledWith('r1');
});

it('tracks InsightsPage drawer open, InsightsRunsDrawer filter reload, and range change spans without double-counting', async () => {
  const telemetryConfig: TelemetryConfigResponse = {
    enabled: true,
    serviceName: 'software-factory-web',
    serviceVersion: '0.1.0',
    deploymentEnvironment: 'test',
    samplingRatio: 1,
    ingestPath: '/api/telemetry/ingest',
    flushIntervalMs: 60_000,
  };
  const agg = {
    runs: 1, measuredRuns: 1, sessions: 1, credits: 2.5, averageCreditsPerRun: 2.5,
    premiumRequests: 1, unmeasuredRuns: 0, unmeasuredSessions: 0,
  };
  const insightsSummary = {
    range: '7d',
    repositories: [{ id: 'repo-1', connectionId: 'conn-1', name: 'org/private-repo', provider: 'github' }],
    unchecked: [],
    totals: agg,
    models: [{ model: 'gpt-5', ...agg }],
    stages: [{ stage: 'review', ...agg }],
    modelStages: [{ model: 'gpt-5', stage: 'review', ...agg }],
    costBuckets: COST_BUCKETS.map((b) => ({ ...b, runs: 0, credits: 0 })),
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') return Response.json(telemetryConfig);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-ins' });
    if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
    if (url.startsWith('/api/insights?')) return Response.json(insightsSummary);
    if (url.startsWith('/api/insights/runs?')) return Response.json({ items: [], nextCursor: null });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);

  const handle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  try {
    await handle.ready;
    instance = mount(InsightsPage, { target, props: { read: readInsights }, context: shellContext({ scope: null, scopeName: null }) });

    const inspectBtn = page.getByRole('button', { name: /Inspect runs/ });
    await expect.element(inspectBtn).toBeVisible();
    await inspectBtn.click();
    await expect.element(page.getByRole('heading', { name: /Matching runs/ })).toBeVisible();

    await page.getByLabelText('Filter model').selectOptions('gpt-5');
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/insights/runs?') && String(u).includes('model=gpt-5'))).toBe(true);
    });

    await page.getByLabelText('Date range').selectOptions('30d');
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('range=30d'))).toBe(true);
    });

    await handle.flush();
    const records = fetchMock.mock.calls
      .filter(([url, init]) => String(url) === '/api/telemetry/ingest' && (init as RequestInit | undefined)?.method === 'POST')
      .flatMap(([, init]) => (JSON.parse(String((init as RequestInit | undefined)?.body ?? '{}')) as { records?: BrowserIngestRecord[] }).records ?? []);

    const drawerSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.insights.drawer_open');
    expect(drawerSpan).toBeDefined();
    if (drawerSpan?.signal === 'trace') {
      const childRunsGet = records.find(
        (r) =>
          r.signal === 'trace' &&
          r.name === 'ui.http.request' &&
          r.attrs['http.route'] === '/api/insights/runs' &&
          r.traceId === drawerSpan.traceId &&
          r.parentSpanId === drawerSpan.spanId,
      );
      expect(childRunsGet).toBeDefined();
    }

    const filterSpans = records.filter((r) => r.signal === 'trace' && r.name === 'ui.action.insights.filter_change');
    expect(filterSpans).toHaveLength(1);
    const filterSpan = filterSpans[0]!;
    if (filterSpan.signal === 'trace') {
      const childFilteredRunsGet = records.find(
        (r) =>
          r.signal === 'trace' &&
          r.name === 'ui.http.request' &&
          r.attrs['http.route'] === '/api/insights/runs' &&
          r.traceId === filterSpan.traceId &&
          r.parentSpanId === filterSpan.spanId,
      );
      expect(childFilteredRunsGet).toBeDefined();
    }

    const rangeSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.insights.range_change');
    expect(rangeSpan).toBeDefined();
    const totalActionMetrics = records.filter((r) => r.signal === 'metric' && r.name === 'ui.actions.count');
    expect(totalActionMetrics).toHaveLength(3);
    expect(JSON.stringify(records)).not.toContain('private-repo');
  } finally {
    await handle.shutdown();
    const stray = getBrowserTelemetry();
    if (stray) await stray.shutdown();
  }
});

