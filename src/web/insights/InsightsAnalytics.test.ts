import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { costBuckets } from '../../shared/analytics.js';
import InsightsAnalytics from './InsightsAnalytics.svelte';
import type { InsightsSummary } from './insights-view.js';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});
afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.restoreAllMocks();
  target.remove();
});

const aggregate = {
  runs: 2,
  measuredRuns: 1,
  sessions: 3,
  credits: 5.5,
  averageCreditsPerRun: 5.5,
  premiumRequests: 1.25,
  unmeasuredRuns: 1,
  unmeasuredSessions: 2,
};

const summary: InsightsSummary = {
  range: '7d',
  repositories: [{ id: 'r1', connectionId: 'c1', name: 'catalog', provider: 'github' }],
  unchecked: [{ id: 'r2', connectionId: 'c2', name: 'unchecked', provider: 'github' }],
  totals: aggregate,
  models: [
    { model: 'Unknown', ...aggregate, runs: 1, measuredRuns: 0, sessions: 2, credits: null,
      averageCreditsPerRun: null, premiumRequests: null },
    { model: 'model-a', ...aggregate, runs: 1, measuredRuns: 1, sessions: 1, unmeasuredRuns: 0,
      unmeasuredSessions: 0 },
  ],
  stages: [
    { stage: 'implementation', ...aggregate, runs: 2, measuredRuns: 1, unmeasuredSessions: 1 },
    { stage: 'review', ...aggregate, runs: 1, measuredRuns: 1, sessions: 1, unmeasuredRuns: 0,
      unmeasuredSessions: 0 },
  ],
  modelStages: [
    { model: 'model-a', stage: 'implementation', ...aggregate, runs: 1, measuredRuns: 1 },
    { model: 'Unknown', stage: 'review', ...aggregate, runs: 1, measuredRuns: 0, credits: null,
      averageCreditsPerRun: null, premiumRequests: null },
  ],
  costBuckets: costBuckets.map((bucket, index) => ({
    ...bucket,
    runs: index === 0 ? 2 : index === 1 ? 1 : 0,
    credits: index === 0 ? 5.5 : index === 1 ? 100.25 : 0,
  })) as InsightsSummary['costBuckets'],
};

function render(data = summary, onSelect = vi.fn()) {
  instance = mount(InsightsAnalytics, {
    target,
    props: { summary: data, filter: null, onSelect },
  });
  return onSelect;
}

it('renders a ruled overview and named chart evidence for every analytics dimension', async () => {
  render();
  const overview = page.getByRole('region', { name: 'Insights overview' });
  await expect.element(overview).toBeVisible();
  await expect.element(overview.getByText('2 runs · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  await expect.element(overview.getByText('Runs', { exact: true })).toBeVisible();
  await expect.element(overview.getByText('Measured runs', { exact: true })).toBeVisible();
  await expect.element(overview.getByText('AI credits', { exact: true })).toBeVisible();
  await expect.element(overview.getByText('Sessions', { exact: true })).toBeVisible();
  await expect.element(overview.getByText('Premium requests', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Models', exact: true })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Stages', exact: true })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Models by stage', exact: true })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'AI credits per run', exact: true })).toBeVisible();
  await expect.element(page.getByRole('group', { name: 'Models contribution chart' })).toBeVisible();
  await expect.element(page.getByRole('group', { name: 'Stage mix chart' })).toBeVisible();
  await expect.element(page.getByRole('group', { name: 'AI credits per run distribution' })).toBeVisible();
  await expect.element(page.getByRole('img', {
    name: '1 fully measured run, 0 partly measured runs, 1 not measured run',
  })).toBeVisible();
});

it('explains large AI-credit totals without exposing raw precision in the overview', async () => {
  const large = {
    ...summary,
    totals: {
      ...summary.totals,
      runs: 33,
      measuredRuns: 33,
      sessions: 604,
      credits: 29_976.2783183,
      averageCreditsPerRun: 908.371767221,
      premiumRequests: null,
      unmeasuredRuns: 17,
      unmeasuredSessions: 17,
    },
    models: [{
      ...summary.models[0],
      model: 'mai-code-2',
      runs: 19,
      measuredRuns: 19,
      sessions: 575,
      credits: 1_225.196124,
      averageCreditsPerRun: 64.484006526,
      premiumRequests: null,
      unmeasuredRuns: 0,
      unmeasuredSessions: 0,
    }],
  } satisfies InsightsSummary;
  render(large);
  const overview = page.getByRole('region', { name: 'Insights overview' });
  await expect.element(overview.getByText('AI credits', { exact: true })).toBeVisible();
  await expect.element(overview.getByText('≥ 29,976.27', { exact: true })).toBeVisible();
  await expect.element(overview.getByText('Estimated ≈ $299.76 USD')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Drill into model mai-code-2' })
    .getByText('≈ 1,225.19', { exact: true })).toBeVisible();
  expect(target.textContent).not.toContain('29,976.2783183');
  expect(target.textContent).not.toContain('1,225.196124');
});

it('drills with the keyboard and exposes exact contribution tables for every lens', async () => {
  const onSelect = render();
  const model = page.getByRole('button', { name: 'Drill into model model-a' });
  (model.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  expect(onSelect).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenCalledWith({ model: 'model-a' });
  expect(document.activeElement).toBe(model.element());

  await page.getByRole('button', { name: 'Stages', exact: true }).click();
  await expect.element(page.getByRole('group', { name: 'Stages contribution chart' })).toBeVisible();
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  const stageTable = page.getByRole('region', { name: 'Stages contribution table' });
  await expect.element(stageTable).toBeVisible();
  expect(stageTable.element().getAttribute('tabindex')).toBe('0');

  await page.getByRole('button', { name: 'Cost bands', exact: true }).click();
  const costTable = page.getByRole('region', { name: 'Cost bands contribution table' });
  await expect.element(costTable).toBeVisible();
  await expect.element(costTable.getByRole('button', { name: 'Drill into 0 to <100 credits' })).toBeVisible();
  const costRow = costTable.getByRole('button', { name: 'Drill into 0 to <100 credits' }).element().closest('tr')!;
  expect(costRow.textContent).toContain('≥ 5.5');
  expect(costRow.textContent).toContain('Not reported');

  await page.getByRole('button', { name: 'Chart', exact: true }).click();
  await expect.element(page.getByRole('group', { name: 'Cost bands contribution chart' })).toBeVisible();
  await page.getByRole('button', { name: 'Drill into model-a, Implementation' }).click();
  expect(onSelect).toHaveBeenLastCalledWith({ model: 'model-a', stage: 'implementation' });
});

it('keeps wholly unmeasured usage explicit and chart-safe', async () => {
  const unmeasured = {
    ...summary,
    totals: { ...aggregate, measuredRuns: 0, sessions: 2, credits: null,
      averageCreditsPerRun: null, premiumRequests: null, unmeasuredRuns: 2, unmeasuredSessions: 2 },
    models: [{ model: 'Unknown', ...aggregate, measuredRuns: 0, sessions: 2, credits: null,
      averageCreditsPerRun: null, premiumRequests: null, unmeasuredRuns: 2, unmeasuredSessions: 2 }],
    stages: [{ stage: 'unknown', ...aggregate, measuredRuns: 0, sessions: 2, credits: null,
      averageCreditsPerRun: null, premiumRequests: null, unmeasuredRuns: 2, unmeasuredSessions: 2 }],
    modelStages: [{ model: 'Unknown', stage: 'unknown', ...aggregate, measuredRuns: 0, sessions: 2,
      credits: null, averageCreditsPerRun: null, premiumRequests: null, unmeasuredRuns: 2,
      unmeasuredSessions: 2 }],
    costBuckets: costBuckets.map((bucket) => ({ ...bucket, runs: 0, credits: 0 })) as InsightsSummary['costBuckets'],
  } satisfies InsightsSummary;
  render(unmeasured);
  await expect.element(page.getByText('2 runs · 0 measured · Not measured AI credits')).toBeVisible();
  await expect.element(page.getByText('Not measured').first()).toBeVisible();
  expect(target.textContent).not.toContain('NaN');
  expect(target.textContent).not.toContain('Infinity');
  expect(target.textContent).not.toContain('No measured contributions to chart');
  await expect.element(page.getByRole('img', {
    name: '0 fully measured runs, 0 partly measured runs, 2 not measured runs',
  })).toBeVisible();
});
