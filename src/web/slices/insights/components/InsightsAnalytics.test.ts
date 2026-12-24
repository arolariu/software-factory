import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { COST_BUCKETS } from '../../../../shared/slices/insights/constants.js';
import type { InsightsDto } from '../../../../shared/slices/insights/schemas.js';
import TooltipHost from '../../../shell/ui/TooltipHost.svelte';
import InsightsAnalytics from './InsightsAnalytics.svelte';
import type { InsightsFilter } from '../model.js';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;
let tooltip: ReturnType<typeof mount>;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
  tooltip = mount(TooltipHost, { target });
});
afterEach(async () => {
  if (instance) await unmount(instance);
  await unmount(tooltip);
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

const summary: InsightsDto = {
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
  costBuckets: COST_BUCKETS.map((bucket, index) => ({
    ...bucket,
    runs: index === 0 ? 2 : index === 1 ? 1 : 0,
    credits: index === 0 ? 5.5 : index === 1 ? 100.25 : 0,
  })) as InsightsDto['costBuckets'],
  timeline: [
    {
      id: '2026-12-11T00:00:00.000Z', label: 'Dec 11', shortLabel: 'Fri',
      startAt: '2026-12-11T00:00:00.000Z', endAt: '2026-12-11T23:59:59.999Z', partial: false,
      runs: 1, measuredRuns: 1, sessions: 1, credits: 5.5, unmeasuredSessions: 0,
      byStage: [{ stage: 'implementation', credits: 5.5, sessions: 1, runs: 1, unmeasuredSessions: 0 }],
      byModel: [{ model: 'model-a', credits: 5.5, sessions: 1, runs: 1, unmeasuredSessions: 0 }],
      byRuntime: [{ workMode: 'github_managed', credits: 5.5, sessions: 1, runs: 1, unmeasuredSessions: 0 }],
    },
    {
      id: '2026-12-12T00:00:00.000Z', label: 'Dec 12', shortLabel: 'Sat',
      startAt: '2026-12-12T00:00:00.000Z', endAt: '2026-12-12T23:59:59.999Z', partial: true,
      runs: 1, measuredRuns: 0, sessions: 2, credits: null, unmeasuredSessions: 2,
      byStage: [{ stage: 'review', credits: null, sessions: 2, runs: 1, unmeasuredSessions: 2 }],
      byModel: [{ model: 'Unknown', credits: null, sessions: 2, runs: 1, unmeasuredSessions: 2 }],
      byRuntime: [{ workMode: 'factory_managed', credits: null, sessions: 2, runs: 1, unmeasuredSessions: 2 }],
    },
  ],
  priorTotals: { ...aggregate, credits: 4, runs: 1, sessions: 2, timelineCredits: [4, 0] },
  distribution: {
    medianCredits: 5.5,
    p90Credits: 5.5,
    runPoints: [{
      runId: 'run-1', workItemKey: '42', title: 'Outlier run', repoId: 'r1', repoName: 'org/catalog',
      state: 'needs_attention', workMode: 'github_managed', credits: 5.5, sessions: 1, unmeasuredSessions: 0,
      bucketId: '0-100', updatedAt: '2026-12-11T12:00:00.000Z',
    }],
  },
  topRuns: [{
    runId: 'run-1', repoId: 'r1', repoName: 'org/catalog', workItemKey: '42', title: 'Outlier run',
    issueUrl: 'https://github.com/org/catalog/issues/42', state: 'needs_attention', workMode: 'github_managed',
    credits: 5.5, sessions: 1, unmeasuredSessions: 0, updatedAt: '2026-12-11T12:00:00.000Z',
    stageCredits: [{ stage: 'implementation', credits: 5.5, sessions: 1, unmeasuredSessions: 0 }],
  }],
  repoBreakdown: [{
    repoId: 'r1', repoName: 'org/catalog', runs: 2, measuredRuns: 1, sessions: 3, credits: 5.5, unmeasuredSessions: 2,
  }],
  runtimes: [
    { workMode: 'github_managed', runs: 1, measuredRuns: 1, sessions: 1, credits: 5.5, unmeasuredSessions: 0 },
    { workMode: 'factory_managed', runs: 1, measuredRuns: 0, sessions: 2, credits: null, unmeasuredSessions: 2 },
  ],
  outcomes: [
    { state: 'completed', runs: 1, credits: 5.5, unmeasuredSessions: 0 },
    { state: 'needs_attention', runs: 1, credits: null, unmeasuredSessions: 2 },
  ],
};

function render(
  data = summary,
  onSelect = vi.fn(),
  filter: InsightsFilter | null = null,
  extra: Partial<{
    metric: 'credits' | 'usd' | 'sessions' | 'runs';
    excludeUnknown: boolean;
    onInspectRun: (run: unknown) => void;
    onScopeRepo: (repoId: string) => void;
  }> = {},
) {
  instance = mount(InsightsAnalytics, {
    target,
    props: { summary: data, filter, onSelect, ...extra },
  });
  return onSelect;
}

it('offers a single Tab stop per sparkline with arrow-key inspection and one explicit drill', async () => {
  await page.viewport(540, 360);
  const select = render();
  const charts = target.querySelectorAll('svg.interactive-spark');
  expect(charts).toHaveLength(3);
  for (const chart of charts) expect(chart.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
  const first = page.getByRole('button', { name: /AI credits on Dec 11/ });
  const last = page.getByRole('button', { name: /AI credits on Dec 12/ });
  (first.element() as SVGElement).focus();
  await userEvent.keyboard('{End}');
  await expect.element(last).toHaveFocus();
  const tip = page.getByText('Click to filter this time bucket');
  await expect.element(tip).toBeVisible();
  expect(tip.element().closest('[role=status]')!.getBoundingClientRect().bottom).toBeLessThanOrEqual(innerHeight);
  await userEvent.keyboard('{Escape}');
  await expect.element(tip).not.toBeInTheDocument();
  await userEvent.keyboard('{Home}');
  await expect.element(first).toHaveFocus();
  await userEvent.keyboard('{ArrowRight}');
  expect(select).not.toHaveBeenCalled();
  await userEvent.keyboard('{Enter}');
  expect(select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ timeLabel: 'Dec 12' }));
  await userEvent.keyboard('{ArrowLeft}{Tab}');
  expect(charts[0]!.contains(document.activeElement)).toBe(false);
});

it('identifies the cost band sample and offers a full-size route to every matching run', async () => {
  const distribution = summary.distribution!;
  const onSelect = render({ ...summary,
    costBuckets: summary.costBuckets.map((bucket, i) => i ? bucket : { ...bucket, runs: 60 }) as InsightsDto['costBuckets'],
    distribution: { ...distribution, runPoints: Array.from({ length: 60 }, (_, i) => ({
      ...distribution.runPoints[0]!, runId: `run-${i}`,
    })) },
  });
  expect(target.textContent).toContain('24 of 60');
  const button = page.getByRole('button', { name: 'List runs: 0 to <100 credits' });
  expect(button.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(24);
  (button.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  expect(onSelect).toHaveBeenCalledWith({ bucket: '0-100' });
  await page.getByRole('button', { name: 'Expand AI credits per run' }).click();
  await expect.element(page.getByRole('dialog')).toMatchTextContent('48 of 60');
});

it('renders the timeline, sankey, distribution, provider table and measured run shares', async () => {
  const onInspectRun = vi.fn();
  const onScopeRepo = vi.fn();
  const onSelect = render(summary, vi.fn(), null, { onInspectRun, onScopeRepo });

  const overview = page.getByRole('region', { name: 'Insights overview' });
  await expect.element(overview).toBeVisible();
  await expect.element(overview.getByText('2 runs · 1 measured · ≥ 5.5 AI credits')).toBeVisible();
  await expect.element(overview.getByText('Runs', { exact: true })).toBeVisible();
  await expect.element(overview.getByText('Measured runs', { exact: true })).toBeVisible();
  await expect.element(overview.getByText('AI credits', { exact: true })).toBeVisible();
  await expect.element(overview.getByText('Sessions', { exact: true })).toBeVisible();
  await expect.element(overview.getByText('Premium requests', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('img', {
    name: '1 fully measured run, 0 partly measured runs, 1 not measured run',
  })).toBeVisible();

  await expect.element(page.getByRole('heading', { name: 'Spend & activity over time' })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Pipeline flow: Stage to Model' })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Models', exact: true })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'AI credits per run', exact: true })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Models by stage', exact: true })).toBeVisible();
  await expect.element(page.getByRole('img', { name: 'Runtime share of runs' })).toBeVisible();
  await expect.element(page.getByRole('img', { name: 'Outcome share of runs' })).toBeVisible();
  await expect.element(page.getByRole('img', { name: 'Measurement share of runs' })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Top highest-cost runs' })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Repositories, runtimes & outcomes' })).toBeVisible();

  // Timeline stack switcher, prior toggle, and table toggle
  const tl = page.getByRole('region', { name: 'Spend & activity over time' });
  await tl.getByRole('button', { name: 'By model' }).click();
  await tl.getByRole('button', { name: 'By runtime' }).click();
  await tl.getByRole('button', { name: 'Prior period' }).click();
  await tl.getByRole('button', { name: 'Cumulative line' }).click();
  await tl.getByRole('button', { name: 'Table' }).click();
  await expect.element(page.getByRole('region', { name: 'Timeline activity table' })).toBeVisible();
  await tl.getByRole('button', { name: 'Chart' }).click();

  // Sankey table toggle and node selection
  const sk = page.getByRole('region', { name: 'Pipeline flow: Stage to Model' });
  await sk.getByRole('button', { name: 'Table' }).click();
  await expect.element(page.getByRole('region', { name: 'Stage to model flow table' })).toBeVisible();
  await sk.getByRole('button', { name: 'Chart' }).click();
  await sk.getByRole('button', { name: /Filter stage Implementation/ }).click();
  expect(onSelect).toHaveBeenCalledWith({ stage: 'implementation' });

  // Outlier run dot & top run click invoke onInspectRun
  await page.getByRole('button', { name: /Inspect run Outlier run/ }).click();
  expect(onInspectRun).toHaveBeenCalledTimes(1);
  await page.getByRole('button', { name: /Inspect top run Outlier run/ }).click();
  expect(onInspectRun).toHaveBeenCalledTimes(2);

  // Scope panel clicks
  await page.getByRole('button', { name: 'Scope to repository org/catalog' }).click();
  expect(onScopeRepo).toHaveBeenCalledWith('r1');
  await page.getByRole('button', { name: /Filter runtime GitHub-managed/ }).click();
  expect(onSelect).toHaveBeenCalledWith({ workMode: 'github_managed' });
  await page.getByRole('button', { name: /Filter outcome Completed/ }).click();
  expect(onSelect).toHaveBeenCalledWith({ state: 'completed' });

  // Model table metric switcher
  const hm = page.getByRole('region', { name: 'Models by stage' });
  await hm.getByRole('button', { name: 'Avg/run' }).click();
  await hm.getByRole('button', { name: 'Sessions' }).click();
  await hm.getByRole('button', { name: 'Runs' }).click();
  await hm.getByRole('button', { name: 'Credits' }).click();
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
      ...summary.models[0]!,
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
  } satisfies InsightsDto;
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

it('shows the distinct attributed run count and average in the stage chart, table and flow', async () => {
  const known = {
    ...aggregate, runs: 1, measuredRuns: 1, sessions: 2, credits: 7, averageCreditsPerRun: 7,
    unmeasuredRuns: 0, unmeasuredSessions: 0,
  };
  const models = ['model-a', 'model-b', 'Unknown'].map((model, index) => ({
    ...known, model, sessions: 1, credits: [2, 5, 100][index]!,
  }));
  render({
    ...summary, models,
    stages: [{ ...aggregate, stage: 'planning', credits: 107 }],
    attributedStages: [{ ...known, stage: 'planning' }],
    modelStages: models.map((model) => ({ ...model, stage: 'planning' })),
  }, vi.fn(), null, { metric: 'runs', excludeUnknown: true });
  await page.getByRole('region', { name: 'Models' }).getByRole('button', { name: 'Stages', exact: true }).click();
  const stages = page.getByRole('region', { name: 'Stages' });
  const planning = stages.getByRole('button', { name: 'Drill into stage Planning' });
  await expect.element(planning).toMatchTextContent(/1 run\s*·\s*avg 7/);
  await expect.element(planning).toHaveAttribute('title', 'Planning: 7 AI credits across 1 run');
  await stages.getByRole('button', { name: 'Table', exact: true }).click();
  const cells = page.getByRole('region', { name: 'Stages contribution table' }).getByRole('cell').elements();
  expect(cells.map((cell) => cell.textContent)).toEqual(['1', '1', '2', '7', '7', '1.25', '0', '0']);
  await expect.element(page.getByRole('button', { name: 'Filter stage Planning: 1', exact: true })).toBeVisible();
});

it('withholds a missing attributed aggregate without losing the keyboard route to matching runs', async () => {
  const select = render(summary, vi.fn(), null, { metric: 'runs', excludeUnknown: true });
  await page.getByRole('region', { name: 'Models' }).getByRole('button', { name: 'Stages', exact: true }).click();
  await expect.element(page.getByText(/Stage totals for known models are unavailable/)).toBeVisible();
  const flow = page.getByRole('region', { name: 'Pipeline flow: Stage to Model' });
  const stage = flow.getByRole('button', { name: 'Filter stage Implementation: Not reported' });
  await stage.hover();
  await expect.element(page.getByRole('tooltip')).not.toMatchTextContent(/Runs|Sessions/);
  (stage.element() as SVGElement).focus();
  await expect.element(page.getByRole('tooltip')).toMatchTextContent(/Not reported.*Click or press Enter to drill down/s);
  await userEvent.keyboard('{Enter}');
  expect(select).toHaveBeenCalledWith({ stage: 'implementation' });
});

it('keeps small model destinations distinct when one model takes most of the credits', async () => {
  const models = Array.from({ length: 12 }, (_, i) => ({ ...aggregate, model: `m${String(i).padStart(2, '0')}`, credits: i ? 1 : 1000 }));
  render({ ...summary, models, modelStages: models.map((item) => ({ ...item, stage: 'planning' })) });
  const chart = page.getByRole('group', { name: 'Stage to model flow chart' });
  const nodes = chart.getByRole('button', { name: /Filter model m/ }).elements();
  expect(nodes).toHaveLength(models.length);
  const boxes = nodes.map((node) => node.querySelector('.node-label')!.getBoundingClientRect());
  for (const [i, box] of boxes.slice(1).entries()) expect(box.top).toBeGreaterThan(boxes[i]!.bottom);
  expect(boxes.at(-1)!.bottom).toBeLessThanOrEqual(chart.element().getBoundingClientRect().bottom);
});

it('expresses stage percentages against unique sessions when memberships overlap', async () => {
  const overlapping = {
    ...summary,
    totals: { ...summary.totals, sessions: 2 },
    stages: [
      { ...summary.stages[0]!, sessions: 2 },
      { ...summary.stages[1]!, stage: 'unknown', sessions: 1 },
    ],
  } satisfies InsightsDto;
  render(overlapping);
  const contrib = page.getByRole('region', { name: 'Models' });
  await contrib.getByRole('button', { name: 'Stages', exact: true }).click();
  const stages = page.getByRole('region', { name: 'Stages' });
  await expect.element(stages.getByRole('button', { name: 'Drill into stage Implementation' })
    .getByText('100% (2 se)')).toBeVisible();
  await expect.element(stages.getByRole('button', { name: 'Drill into stage Unknown' })
    .getByText('50% (1 se)')).toBeVisible();
});

it('keeps a selected chart mark visibly distinct when keyboard focused', async () => {
  render(summary, vi.fn(), { model: 'model-a' });
  const contrib = page.getByRole('region', { name: 'Models' });
  const selected = contrib.getByRole('button', { name: 'Drill into model model-a' });
  const expand = contrib.getByRole('button', { name: 'Expand Models' });
  (expand.element() as HTMLElement).focus();
  await userEvent.keyboard('{Tab}{Tab}');
  expect(document.activeElement).toBe(selected.element());
  const style = getComputedStyle(selected.element());
  expect(style.outlineWidth).toBe('2px');
  expect(style.outlineOffset).toBe('2px');
  expect(style.outlineStyle).toBe('solid');
});

it('marks a populated zero-credit bucket as lower-bound evidence', async () => {
  const zeroBucket = {
    ...summary,
    costBuckets: summary.costBuckets.map((bucket, index) =>
      index === 0 ? { ...bucket, runs: 1, credits: 0 } : bucket) as InsightsDto['costBuckets'],
  } satisfies InsightsDto;
  render(zeroBucket);
  const contrib = page.getByRole('region', { name: 'Models' });
  await contrib.getByRole('button', { name: 'Table', exact: true }).click();
  await contrib.getByRole('button', { name: 'Cost bands', exact: true }).click();
  const row = page.getByRole('region', { name: 'Cost bands contribution table' })
    .getByRole('button', { name: 'Drill into 0 to <100 credits' }).element().closest('tr')!;
  expect(row.textContent).toContain('≥ 0');
  expect(row.textContent).toContain('Not reported');
});

it('drills with the keyboard and exposes exact contribution tables for every lens', async () => {
  const onSelect = render();
  const contrib = page.getByRole('region', { name: 'Models' });
  const model = contrib.getByRole('button', { name: 'Drill into model model-a' });
  (model.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  expect(onSelect).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenCalledWith({ model: 'model-a' });
  expect(document.activeElement).toBe(model.element());

  await contrib.getByRole('button', { name: 'Stages', exact: true }).click();
  await expect.element(page.getByRole('group', { name: 'Stages contribution chart' })).toBeVisible();
  const stagesRegion = page.getByRole('region', { name: 'Stages' });
  await stagesRegion.getByRole('button', { name: 'Table', exact: true }).click();
  const stageTable = page.getByRole('region', { name: 'Stages contribution table' });
  await expect.element(stageTable).toBeVisible();
  expect(stageTable.element().getAttribute('tabindex')).toBe('0');

  await stagesRegion.getByRole('button', { name: 'Cost bands', exact: true }).click();
  const costTable = page.getByRole('region', { name: 'Cost bands contribution table' });
  await expect.element(costTable).toBeVisible();
  await expect.element(costTable.getByRole('button', { name: 'Drill into 0 to <100 credits' })).toBeVisible();
  const costRow = costTable.getByRole('button', { name: 'Drill into 0 to <100 credits' }).element().closest('tr')!;
  expect(costRow.textContent).toContain('≥ 5.5');
  expect(costRow.textContent).toContain('Not reported');

  await page.getByRole('region', { name: 'Cost bands' }).getByRole('button', { name: 'Chart', exact: true }).click();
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
    costBuckets: COST_BUCKETS.map((bucket) => ({ ...bucket, runs: 0, credits: 0 })) as InsightsDto['costBuckets'],
    timeline: [],
    distribution: { medianCredits: null, p90Credits: null, runPoints: [] },
    topRuns: [],
  } satisfies InsightsDto;
  render(unmeasured);
  await expect.element(page.getByText('2 runs · 0 measured · Not measured AI credits')).toBeVisible();
  await expect.element(page.getByText('Not measured').first()).toBeVisible();
  expect(target.textContent).not.toContain('NaN');
  expect(target.textContent).not.toContain('Infinity');
  await expect.element(page.getByRole('img', {
    name: '0 fully measured runs, 0 partly measured runs, 2 not measured runs',
  })).toBeVisible();
});

it('keeps the provider lens when expanding the flow and never adds overlapping counts to provider credits', async () => {
  const select = render({
    ...summary,
    modelStages: [
      { model: 'gpt-5', stage: 'review', ...aggregate, credits: 7 },
      { model: 'gpt-5-mini', stage: 'review', ...aggregate, credits: 3 },
      { model: 'claude-sonnet', stage: 'review', ...aggregate, credits: null },
    ],
  });
  const flow = page.getByRole('region', { name: 'Pipeline flow: Stage to Provider' });
  await expect.element(flow).toBeVisible();
  await flow.getByRole('button', { name: /Expand/ }).click();
  const expanded = page.getByRole('dialog', { name: 'Expanded analytics view' });
  await expect.element(expanded.getByRole('button', { name: 'Providers' })).toHaveAttribute('aria-pressed', 'true');
  const provider = expanded.getByRole('button', { name: /Filter provider OpenAI/ });
  (provider.element() as SVGElement).focus();
  await expect.element(page.getByRole('tooltip')).toMatchTextContent('Share of measured');
  await expect.element(page.getByRole('tooltip')).not.toMatchTextContent(/0 runs|0 sessions/);
  await userEvent.keyboard('{Enter}');
  expect(select).toHaveBeenCalledWith({ provider: 'openai' });
  await expanded.getByRole('button', { name: 'Table', exact: true }).click();
  const table = expanded.getByRole('region', { name: 'Stage to provider flow table' });
  await expect.element(table.getByRole('row', { name: /OpenAI/ })).toMatchTextContent('10');
  await expect.element(table.getByRole('columnheader', { name: 'Sessions' })).not.toBeInTheDocument();
  await expect.element(table.getByRole('row', { name: /Anthropic/ })).toMatchTextContent('Not measured');
  await expanded.getByRole('button', { name: 'Model detail' }).click();
  await expect.element(expanded.getByRole('columnheader', { name: 'Sessions' })).toBeVisible();
  await expanded.getByRole('button', { name: 'Close' }).click();
  await expect.element(page.getByRole('button', { name: 'Model detail' })).toHaveAttribute('aria-pressed', 'true');
});

it('leaves room between neighboring timeline dates in the paired laptop charts', async () => {
  await page.viewport(1080, 720);
  target.style.width = '838px';
  const timeline = Array.from({ length: 12 }, (_, i) => ({
    ...summary.timeline![0]!, label: `Dec ${10 + i}`, shortLabel: `Day ${i + 1}`, id: `day-${i}`,
  }));
  render({ ...summary, timeline });
  const chart = page.getByRole('region', { name: 'Spend & activity over time' });
  await expect.element(chart).toBeVisible();
  const dates = [...chart.element().querySelectorAll('.axis-label')].map((el) => el.getBoundingClientRect());
  expect(dates.length).toBeGreaterThan(1);
  for (const [i, date] of dates.slice(1).entries()) expect(date.left - dates[i]!.right).toBeGreaterThanOrEqual(4);
  await chart.getByRole('button', { name: 'Table', exact: true }).click();
  expect(chart.getByRole('row').elements()).toHaveLength(13);
});

it('recalculates timeline totals from measured models when Unknown is hidden and keeps row keys available', async () => {
  const bucket = summary.timeline![0]!;
  render({ ...summary, timeline: [
    { ...bucket, credits: 45.5, sessions: 5, byModel: [
      ...bucket.byModel, { model: 'Unknown', credits: 40, sessions: 3, runs: 1, unmeasuredSessions: 0 },
      { model: 'model-b', credits: null, sessions: 1, runs: 1, unmeasuredSessions: 1 },
    ] }, summary.timeline![1]!,
  ] }, vi.fn(), null, { excludeUnknown: true });
  const timeline = page.getByRole('region', { name: 'Spend & activity over time' });
  await timeline.getByRole('button', { name: 'By model' }).click();
  await timeline.getByRole('button', { name: 'Table' }).click();
  const table = page.getByRole('region', { name: 'Timeline activity table' });
  await expect.element(table.getByRole('columnheader', { name: 'Unknown' })).not.toBeInTheDocument();
  const row = table.getByRole('row', { name: /Dec 11/ });
  await expect.element(row).toMatchTextContent('5.5');
  await expect.element(row).not.toMatchTextContent('45.5');
  const left = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowLeft' });
  row.getByRole('button').element().dispatchEvent(left);
  expect(left.defaultPrevented).toBe(false);
});

it('exercises hover tooltips, keyboard activation, and table drills across timeline, sankey, distribution and providers', async () => {
  const onInspectRun = vi.fn();
  const onSelect = render(summary, vi.fn(), null, { onInspectRun, metric: 'usd' });

  // Timeline: hover segment tooltip, keyboard activate segment & bucket, table bucket drill & keyboard scroll
  const tl = page.getByRole('region', { name: 'Spend & activity over time' });
  const seg = tl.getByRole('button', { name: /Filter timeline Dec 11, Implementation/ });
  await seg.hover();
  const tip = page.getByRole('tooltip');
  await expect.element(tip).toMatchTextContent(/5\.5 AI credits.*\$0\.055.*1 session.*1 run/s);
  await expect.element(tip).toMatchTextContent('Click or press Enter to drill down');
  seg.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ stage: 'implementation', timeLabel: 'Dec 11' }));
  seg.element().dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));

  const tick = tl.getByRole('button', { name: /Filter timeline bucket Dec 11/ });
  (tick.element() as SVGElement).focus();
  await expect.element(tip).toMatchTextContent(/Dec 11.*Fully measured/s);
  (tl.getByRole('button', { name: /Filter timeline bucket Dec 12/ }).element() as SVGElement).focus();
  await expect.element(tip).toMatchTextContent(/Dec 12.*Not measured.*2 unmeasured sessions.*Partial period/s);
  tick.element().dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ timeLabel: 'Dec 11' }));

  await tl.getByRole('button', { name: 'Table' }).click();
  const tlTable = page.getByRole('region', { name: 'Timeline activity table' });
  tlTable.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await tlTable.getByRole('button', { name: /Dec 11/ }).click();
  await tl.getByRole('button', { name: 'Chart' }).click();

  // Sankey: hover ribbon & node tooltips, keyboard activate ribbon & node, click table row
  const sk = page.getByRole('region', { name: 'Pipeline flow: Stage to Model' });
  const ribbon = sk.getByRole('button', { name: /Filter flow Implementation to model-a/ });
  (ribbon.element() as SVGElement).focus();
  await expect.element(tip).toMatchTextContent(/Implementation.*model-a.*2 unmeasured sessions/s);
  ribbon.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(onSelect).toHaveBeenCalledWith({ stage: 'implementation', model: 'model-a' });
  ribbon.element().dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));

  const node = sk.getByRole('button', { name: /Filter model model-a/ });
  node.element().dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: 40, clientY: 40 }));
  node.element().dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 45, clientY: 45 }));
  node.element().dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  expect(onSelect).toHaveBeenCalledWith({ model: 'model-a' });
  node.element().dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));

  await sk.getByRole('button', { name: 'Table' }).click();
  const skTable = page.getByRole('region', { name: 'Stage to model flow table' });
  skTable.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await skTable.getByRole('button', { name: 'Implementation' }).click();
  await sk.getByRole('button', { name: 'Chart' }).click();

  // Distribution: hover run dot tooltip, keyboard activate dot, toggle Run dots & Table, click bucket row
  const dist = page.getByRole('region', { name: 'AI credits per run' });
  const cost = dist.getByRole('button', { name: 'List runs: 0 to <100 credits' });
  (cost.element() as HTMLButtonElement).focus();
  await expect.element(tip).toMatchTextContent(/2 runs.*Measurement coverage not reported/s);
  const empty = dist.getByRole('button', { name: `List runs: ${summary.costBuckets[3].label}` });
  (empty.element() as HTMLButtonElement).focus();
  await expect.element(tip).toMatchTextContent(/0 AI credits.*0 runs/s);
  const dot = dist.getByRole('button', { name: /Inspect run Outlier run/ });
  (dot.element() as HTMLButtonElement).focus();
  await expect.element(tip).toMatchTextContent(/Outlier run.*5\.5 AI credits.*org\/catalog/s);
  dot.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(onInspectRun).toHaveBeenCalledTimes(1);
  dot.element().dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));

  await dist.getByRole('button', { name: 'Run dots' }).click();
  await dist.getByRole('button', { name: 'Table' }).click();
  await page.getByRole('region', { name: 'AI credits per run table' })
    .getByRole('button', { name: 'Drill into 0 to <100 credits' }).click();
  expect(onSelect).toHaveBeenCalledWith({ bucket: '0-100' });
  await dist.getByRole('button', { name: 'Chart' }).click();

  // Contribution and model table hover linking
  const modelBtn = page.getByRole('button', { name: 'Drill into model model-a' });
  modelBtn.element().dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
  modelBtn.element().dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
  const hmBtn = page.getByRole('button', { name: 'Drill into model-a, Implementation' });
  hmBtn.element().dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
  hmBtn.element().dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
});

it('keeps timeline bars inside plot bounds when metric is runs and memberships overlap across models', async () => {
  const overlappingRuns: InsightsDto = {
    ...summary,
    timeline: [{
      id: '2026-12-06T00:00:00.000Z', label: 'Dec 6', shortLabel: 'Sun',
      startAt: '2026-12-06T00:00:00.000Z', endAt: '2026-12-06T23:59:59.999Z', partial: false,
      runs: 17, measuredRuns: 17, sessions: 120, credits: 5000, unmeasuredSessions: 2,
      byStage: [
        { stage: 'planning', credits: 200, sessions: 10, runs: 15, unmeasuredSessions: 0 },
        { stage: 'implementation', credits: 2800, sessions: 60, runs: 17, unmeasuredSessions: 1 },
        { stage: 'review', credits: 2000, sessions: 50, runs: 16, unmeasuredSessions: 1 },
      ],
      byModel: [
        { model: 'gpt-6.1-terra', credits: 300, sessions: 10, runs: 2, unmeasuredSessions: 0 },
        { model: 'mai-code-2', credits: 700, sessions: 20, runs: 7, unmeasuredSessions: 0 },
        { model: 'Unknown', credits: 4000, sessions: 90, runs: 16, unmeasuredSessions: 2 },
      ],
      byRuntime: [{ workMode: 'github_managed', credits: 5000, sessions: 120, runs: 17, unmeasuredSessions: 2 }],
    }],
  };
  render(overlappingRuns, vi.fn(), null, { metric: 'runs' });

  const tl = page.getByRole('region', { name: 'Spend & activity over time' });
  await tl.getByRole('button', { name: 'By model' }).click();
  await expect.element(tl.getByText('Grouped by non-exclusive run memberships per bucket')).toBeVisible();
  const bars = [...tl.element().querySelectorAll('rect.bar-seg')];
  expect(bars.length).toBe(3);
  for (const rect of bars) {
    expect(Number(rect.getAttribute('y'))).toBeGreaterThanOrEqual(22);
  }
  const sankey = page.getByRole('region', { name: 'Pipeline flow: Stage to Model' });
  expect(sankey.element().textContent).not.toMatch(/\d+\s*·\s*\d+r/);
  await expect.element(page.getByText('Runs & session share')).toBeVisible();
});

it('renders timeline trend line, interactive KPI sparkline tooltips, encapsulated run dots, and Expand modal for every pane', async () => {
  const onSelect = render();

  // Timeline trend line toggle
  const tl = page.getByRole('region', { name: 'Spend & activity over time' });
  const trendBtn = tl.getByRole('button', { name: 'Trend line', exact: true });
  await expect.element(trendBtn).toHaveAttribute('aria-pressed', 'true');
  expect(tl.element().querySelector('path.trend-line')).not.toBeNull();
  await trendBtn.click();
  await expect.element(trendBtn).toHaveAttribute('aria-pressed', 'false');
  expect(tl.element().querySelector('path.trend-line')).toBeNull();
  await trendBtn.click();

  // Interactive KPI sparklines show per-day tooltip on hover and filter on click
  const creditsHit = page.getByRole('button', { name: /AI credits on Dec 11/ });
  creditsHit.element().dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: 60, clientY: 60 }));
  await expect.element(page.getByText('Click to filter this time bucket')).toBeVisible();
  creditsHit.element().dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
  creditsHit.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ timeLabel: 'Dec 11' }));

  // Run dots stay encapsulated inside the bar capsule
  const capsule = target.querySelector('.dot-capsule') as HTMLElement;
  expect(capsule).not.toBeNull();
  expect(getComputedStyle(capsule).overflow).toBe('hidden');

  // Every pane has an Expand button that opens the high-res native dialog modal
  for (const label of [
    'Expand Spend & activity over time',
    'Expand Pipeline flow: Stage to Model',
    'Expand Models',
    'Expand AI credits per run',
    'Expand Models by stage',
    'Expand Top highest-cost runs',
    'Expand Repositories, runtimes & outcomes',
  ]) {
    await page.getByRole('button', { name: label }).click();
    const dialog = target.querySelector('dialog.expand-dialog') as HTMLDialogElement;
    expect(dialog.open).toBe(true);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    expect(dialog.open).toBe(false);
  }
});

it('covers sessions/usd/runs metrics, multi-segment timelines, sankey overflow, distribution failed dots, empty states, and expanded interactions', async () => {
  const longTimeline = Array.from({ length: 16 }, (_, idx) => ({
    id: `2026-12-${String(idx + 1).padStart(2, '0')}T00:00:00.000Z`,
    label: `Dec ${idx + 1}`,
    shortLabel: idx === 0 ? 'Dec 1' : `D${idx + 1}`,
    startAt: `2026-12-${String(idx + 1).padStart(2, '0')}T00:00:00.000Z`,
    endAt: `2026-12-${String(idx + 1).padStart(2, '0')}T23:59:59.999Z`,
    partial: idx === 15,
    runs: 2,
    measuredRuns: 2,
    sessions: 3,
    credits: idx === 15 ? null : 10 + idx,
    unmeasuredSessions: idx === 15 ? 1 : 0,
    byStage: [
      { stage: 'implementation' as const, credits: idx === 15 ? null : 6, sessions: 2, runs: 1, unmeasuredSessions: idx === 15 ? 1 : 0 },
      { stage: 'custom_stage' as never, credits: idx === 15 ? null : 4 + idx, sessions: 1, runs: 1, unmeasuredSessions: 0 },
    ],
    byModel: [
      { model: 'very-long-model-name-that-truncates-in-sankey-labels', credits: 6, sessions: 2, runs: 1, unmeasuredSessions: 0 },
      { model: 'Unknown', credits: null, sessions: 1, runs: 1, unmeasuredSessions: 1 },
    ],
    byRuntime: [
      { workMode: 'github_managed' as const, credits: 6, sessions: 2, runs: 1, unmeasuredSessions: 0 },
      { workMode: 'factory_managed' as const, credits: 4, sessions: 1, runs: 1, unmeasuredSessions: 0 },
    ],
  }));

  const richSummary: InsightsDto = {
    ...summary,
    models: [
      ...summary.models,
      { model: 'very-long-model-name-that-truncates-in-sankey-labels', ...aggregate, runs: 1, sessions: 2, credits: 12 },
      { model: 'model-b', ...aggregate, runs: 1, sessions: 1, credits: 4 },
      { model: 'model-c', ...aggregate, runs: 1, sessions: 1, credits: 3 },
      { model: 'model-d', ...aggregate, runs: 1, sessions: 1, credits: 2 },
      { model: 'model-e', ...aggregate, runs: 1, sessions: 1, credits: 1 },
    ],
    stages: [
      ...summary.stages,
      { stage: 'custom_stage' as never, ...aggregate, runs: 1, sessions: 1, credits: 4 },
    ],
    modelStages: [
      { model: 'very-long-model-name-that-truncates-in-sankey-labels', stage: 'implementation', ...aggregate, runs: 1, sessions: 2, credits: 12 },
      { model: 'model-a', stage: 'custom_stage' as never, ...aggregate, runs: 1, sessions: 1, credits: 5.5 },
      { model: 'model-b', stage: 'review', ...aggregate, runs: 1, sessions: 1, credits: 4 },
      { model: 'model-c', stage: 'planning', ...aggregate, runs: 1, sessions: 1, credits: 3 },
      { model: 'model-d', stage: 'merge_conflict_solving', ...aggregate, runs: 1, sessions: 1, credits: 2 },
      { model: 'model-e', stage: 'review', ...aggregate, runs: 1, sessions: 1, credits: 1 },
      { model: 'Unknown', stage: 'review', ...aggregate, runs: 1, sessions: 1, credits: 1 },
    ],
    timeline: longTimeline,
    priorTotals: { ...aggregate, credits: 40, runs: 8, sessions: 12, timelineCredits: longTimeline.map((_, i) => i + 2) },
    distribution: {
      medianCredits: 10,
      p90Credits: 25,
      runPoints: [
        {
          runId: 'run-fail', workItemKey: '99', title: '', repoId: 'r1', repoName: 'standalone-repo',
          state: 'failed', workMode: 'github_managed', credits: 12, sessions: 2, unmeasuredSessions: 0,
          bucketId: '0-100', updatedAt: '2026-12-11T12:00:00.000Z',
        },
        ...summary.distribution!.runPoints,
      ],
    },
    topRuns: [
      {
        runId: 'run-fail', repoId: 'r1', repoName: 'standalone-repo', workItemKey: '99', title: '',
        issueUrl: 'https://github.com/org/standalone-repo/issues/99', state: 'failed', workMode: 'github_managed',
        credits: null, sessions: 2, unmeasuredSessions: 2, updatedAt: '2026-12-11T12:00:00.000Z',
        stageCredits: [],
      },
      {
        runId: 'run-custom', repoId: 'r1', repoName: 'org/catalog', workItemKey: '100', title: 'Custom stage run',
        issueUrl: 'https://github.com/org/catalog/issues/100', state: 'completed', workMode: 'factory_managed',
        credits: 10, sessions: 2, unmeasuredSessions: 0, updatedAt: '2026-12-11T12:00:00.000Z',
        stageCredits: [{ stage: 'custom_stage' as never, credits: 10, sessions: 2, unmeasuredSessions: 0 }],
      },
    ],
    repoBreakdown: [
      { repoId: 'r1', repoName: 'standalone-repo', runs: 2, measuredRuns: 0, sessions: 2, credits: null, unmeasuredSessions: 2 },
    ],
  };

  const onInspectRun = vi.fn();
  const onSelect = render(richSummary, vi.fn(), { bucket: '0-100' }, { metric: 'usd', onInspectRun });

  // Timeline: toggle By model -> click bar -> By runtime -> click bar -> By stage -> keyboard scroll Left/Right
  const tl = page.getByRole('region', { name: 'Spend & activity over time' });
  await tl.getByRole('button', { name: 'Prior period' }).click();
  await tl.getByRole('button', { name: 'By model' }).click();
  const modelBar = tl.element().querySelector<SVGRectElement>('rect.bar-seg')!;
  modelBar.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: 80, clientY: 80 }));
  modelBar.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await tl.getByRole('button', { name: 'By runtime' }).click();
  const runtimeBar = tl.element().querySelector<SVGRectElement>('rect.bar-seg')!;
  runtimeBar.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await tl.getByRole('button', { name: 'By stage' }).click();
  const tlScroll = tl.element().querySelector<HTMLElement>('[tabindex="0"]');
  tlScroll?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  tlScroll?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));

  // Sankey keyboard scroll Left/Right
  const sankeyScroll = page.getByRole('region', { name: 'Pipeline flow: Stage to Model' }).element().querySelector<HTMLElement>('[tabindex="0"]');
  sankeyScroll?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  sankeyScroll?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));

  // Sparkline partial bucket & Space key
  const partialHit = page.getByRole('button', { name: /AI credits on Dec 16/ });
  partialHit.element().dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: 60, clientY: 60 }));
  partialHit.element().dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  expect(onSelect).toHaveBeenCalled();

  // Distribution failed red dot hover & Space activation
  const failedDot = page.getByRole('button', { name: /Inspect run 99/ });
  failedDot.element().dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: 90, clientY: 90 }));
  failedDot.element().dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  expect(onInspectRun).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-fail' }));

  // Expand Timeline & Sankey & Distribution -> trigger hover inside expanded panes, inspect run inside expanded Distribution, and backdrop-click close
  await page.getByRole('button', { name: 'Expand Spend & activity over time' }).click();
  const dialog = target.querySelector<HTMLDialogElement>('dialog.expand-dialog')!;
  dialog.querySelector<SVGRectElement>('rect.bar-seg')?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: 50, clientY: 50 }));
  dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await vi.waitFor(() => expect(dialog.open).toBe(false));

  await page.getByRole('button', { name: 'Expand Pipeline flow: Stage to Model' }).click();
  dialog.querySelector<SVGPathElement>('path.sankey-link')?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: 50, clientY: 50 }));
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  await page.getByRole('button', { name: 'Expand AI credits per run' }).click();
  dialog.querySelector<HTMLButtonElement>('button[aria-label*="Inspect run"]')?.click();
  await vi.waitFor(() => expect(dialog.open).toBe(false));

  // Re-render in sessions metric + excludeUnknown with empty timeline/models to cover empty states & sessions share
  await unmount(instance!);
  instance = undefined;
  render(richSummary, vi.fn(), null, { metric: 'sessions' });
  await expect.element(page.getByText('Sessions share')).toBeVisible();

  await unmount(instance!);
  instance = undefined;
  render(
    { ...summary, models: [{ ...summary.models[0]! }], timeline: [], modelStages: [] },
    vi.fn(),
    null,
    { metric: 'runs', excludeUnknown: true },
  );
  await expect.element(page.getByText('No attributed model sessions recorded in this period.')).toBeVisible();
});

it('renders Factory-managed-only buckets in the "By runtime" timeline series with runs, sessions, and credits', async () => {
  const localBucket = {
    id: '2026-12-12',
    label: 'Dec 12',
    shortLabel: 'Dec 12',
    startAt: '2026-12-12T00:00:00.000Z',
    endAt: '2026-12-13T00:00:00.000Z',
    partial: false,
    credits: 9.5,
    sessions: 3,
    runs: 2,
    measuredRuns: 2,
    unmeasuredSessions: 0,
    byStage: [{ stage: 'implementation' as const, credits: 9.5, sessions: 3, runs: 2, unmeasuredSessions: 0 }],
    byModel: [{ model: 'gpt-5', credits: 9.5, sessions: 3, runs: 2, unmeasuredSessions: 0 }],
    byRuntime: [{ workMode: 'factory_managed' as const, credits: 9.5, sessions: 3, runs: 2, unmeasuredSessions: 0 }],
  };
  const localOnlySummary: InsightsDto = {
    ...summary,
    runtimes: [{ workMode: 'factory_managed', runs: 2, measuredRuns: 2, sessions: 3, credits: 9.5, unmeasuredSessions: 0 }],
    timeline: [localBucket],
  };

  render(localOnlySummary, vi.fn(), null, { metric: 'credits' });
  const tl = page.getByRole('region', { name: 'Spend & activity over time' });
  await tl.getByRole('button', { name: 'By runtime' }).click();
  await expect.element(tl.getByText('Factory-managed')).toBeVisible();
  const segments = tl.element().querySelectorAll('rect.bar-seg');
  expect(segments.length).toBeGreaterThan(0);

  await unmount(instance!);
  instance = undefined;
  render(localOnlySummary, vi.fn(), null, { metric: 'runs' });
  const tlRuns = page.getByRole('region', { name: 'Spend & activity over time' });
  await tlRuns.getByRole('button', { name: 'By runtime' }).click();
  await expect.element(tlRuns.getByText('Factory-managed')).toBeVisible();
  expect(tlRuns.element().querySelectorAll('rect.bar-seg').length).toBeGreaterThan(0);
});
