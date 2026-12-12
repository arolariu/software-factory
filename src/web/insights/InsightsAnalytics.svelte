<script lang="ts">
  import { formatAiCreditsUsdEstimate } from '../format/units.js';
  import InsightsDistribution from './InsightsDistribution.svelte';
  import InsightsSankey from './InsightsSankey.svelte';
  import InsightsTimeline from './InsightsTimeline.svelte';
  import {
    attributionSplit,
    boundedRatio,
    contributionRows,
    formatCredits,
    formatCreditsCompact,
    formatMetricCompact,
    formatValue,
    formatValueCompact,
    measurementBreakdown,
    measurementRatio,
    outcomeTone,
    periodDelta,
    runtimeColors,
    runtimeNames,
    sparklinePaths,
    stageColors,
    stageNames,
    type ContributionLens,
    type HoverTarget,
    type InsightsFilter,
    type InsightsMetric,
    type InsightsRunPoint,
    type InsightsSummary,
    type InsightsTopRun,
  } from './insights-view.js';

  type HeatmapMetric = 'credits' | 'avg' | 'sessions' | 'runs';
  type ExpandPaneId = 'timeline' | 'sankey' | 'contribution' | 'distribution' | 'matrix' | 'topRuns' | 'scope';
  type SparkKind = 'credits' | 'runs' | 'sessions';

  const {
    summary,
    filter,
    onSelect,
    metric = 'credits',
    excludeUnknown = false,
    onInspectRun,
    onScopeRepo,
  }: {
    summary: InsightsSummary;
    filter: InsightsFilter | null;
    onSelect: (filter: InsightsFilter) => void;
    metric?: InsightsMetric;
    excludeUnknown?: boolean;
    onInspectRun?: (run: InsightsRunPoint | InsightsTopRun) => void;
    onScopeRepo?: (repoId: string) => void;
  } = $props();

  const uid = $props.id();
  const lensOptions = [
    { id: 'models', label: 'Models' },
    { id: 'stages', label: 'Stages' },
    { id: 'buckets', label: 'Cost bands' },
  ] as const satisfies readonly { id: ContributionLens; label: string }[];
  const heatmapMetrics = [
    { id: 'credits', label: 'Credits' },
    { id: 'avg', label: 'Avg/run' },
    { id: 'sessions', label: 'Sessions' },
    { id: 'runs', label: 'Runs' },
  ] as const satisfies readonly { id: HeatmapMetric; label: string }[];
  const stageOrder = ['planning', 'implementation', 'review', 'merge_conflict_solving', 'unknown'];

  let lens = $state<ContributionLens>('models');
  let showTable = $state(false);
  let hmMetric = $state<HeatmapMetric>('credits');
  let hover = $state<HoverTarget | null>(null);
  let expandedPane = $state<ExpandPaneId | null>(null);
  let expandDialog = $state<HTMLDialogElement>();
  let sparkTip = $state<{
    kind: SparkKind;
    index: number;
    x: number;
    y: number;
    title: string;
    rows: Array<[string, string]>;
  } | null>(null);

  $effect(() => {
    const dialog = expandDialog;
    if (!dialog) return;
    if (expandedPane && !dialog.open) {
      dialog.showModal();
    } else if (!expandedPane && dialog.open) {
      dialog.close();
    }
  });

  function closeExpand(): void {
    expandedPane = null;
  }

  function showSparkTip(kind: SparkKind, index: number, x: number, y: number): void {
    const bucket = timeline[index];
    if (!bucket) return;
    const usd = formatAiCreditsUsdEstimate(bucket.credits);
    const label = bucket.shortLabel !== bucket.label ? `${bucket.label} (${bucket.shortLabel})` : bucket.label;
    sparkTip = {
      kind,
      index,
      x,
      y,
      title: `${label}${bucket.partial ? ' · partial' : ''}`,
      rows: [
        ['AI credits', `${formatCreditsCompact(bucket.credits, bucket.unmeasuredSessions)}${usd ? ` (≈ ${usd})` : ''}`],
        ['Runs', `${bucket.runs} (${bucket.measuredRuns} measured)`],
        ['Sessions', `${bucket.sessions}${bucket.unmeasuredSessions > 0 ? ` (${bucket.unmeasuredSessions} unmeasured)` : ''}`],
      ],
    };
  }

  function selectTimelineBucket(index: number): void {
    const bucket = timeline[index];
    if (!bucket) return;
    select({ from: bucket.startAt, to: bucket.endAt, timeLabel: bucket.label });
  }

  function onSparkKey(event: KeyboardEvent, index: number): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      selectTimelineBucket(index);
    }
  }

  const lensLabel = $derived(lensOptions.find(({ id }) => id === lens)?.label ?? 'Models');
  const contributions = $derived(contributionRows(summary, lens, excludeUnknown));
  const maxContributionRuns = $derived(Math.max(1, ...contributions.map((row) => row.runs)));
  const maxContributionSessions = $derived(Math.max(1, ...contributions.map((row) => row.sessions ?? 0)));

  function primaryContributionRatio(row: (typeof contributions)[number]): number {
    if (metric === 'runs') return boundedRatio(row.runs, maxContributionRuns);
    if (metric === 'sessions') return boundedRatio(row.sessions, maxContributionSessions);
    return row.ratio;
  }

  const contributionAxisLabel = $derived(
    metric === 'runs'
      ? 'Runs & session share'
      : metric === 'sessions'
        ? 'Sessions share'
        : metric === 'usd'
          ? 'Estimated USD & session share'
          : 'Known AI credits & session share',
  );
  const measuredPercent = $derived(measurementRatio(summary.totals.measuredRuns, summary.totals.runs));
  const creditsUsdEstimate = $derived(formatAiCreditsUsdEstimate(summary.totals.credits));
  const attribution = $derived(attributionSplit(summary));
  const coverage = $derived(measurementBreakdown(
    summary.totals.runs,
    summary.totals.measuredRuns,
    summary.totals.unmeasuredRuns,
  ));
  const coverageLabel = $derived(
    `${coverage.fullyMeasured} fully measured ${coverage.fullyMeasured === 1 ? 'run' : 'runs'}, ` +
    `${coverage.partlyMeasured} partly measured ${coverage.partlyMeasured === 1 ? 'run' : 'runs'}, ` +
    `${coverage.notMeasured} not measured ${coverage.notMeasured === 1 ? 'run' : 'runs'}`,
  );

  const creditsDelta = $derived(periodDelta(summary.totals.credits, summary.priorTotals?.credits));
  const runsDelta = $derived(periodDelta(summary.totals.runs, summary.priorTotals?.runs));
  const sessionsDelta = $derived(periodDelta(summary.totals.sessions, summary.priorTotals?.sessions));

  const timeline = $derived(summary.timeline ?? []);
  const creditsSpark = $derived(sparklinePaths(timeline.map((b) => b.credits ?? 0)));
  const runsSpark = $derived(sparklinePaths(timeline.map((b) => b.runs)));
  const sessionsSpark = $derived(sparklinePaths(timeline.map((b) => b.sessions)));

  const visibleModelStages = $derived(
    summary.modelStages.filter((row) => !excludeUnknown || row.model !== 'Unknown'),
  );
  const matrixModels = $derived([...new Set(visibleModelStages.map(({ model }) => model))]);
  const matrixStages = $derived([...new Set(visibleModelStages.map(({ stage }) => stage))]
    .sort((a, b) => stageOrder.indexOf(a) - stageOrder.indexOf(b)));

  function hmValue(row: InsightsSummary['modelStages'][number]): number | null {
    if (hmMetric === 'avg') return row.averageCreditsPerRun;
    if (hmMetric === 'sessions') return row.sessions;
    if (hmMetric === 'runs') return row.runs;
    return row.credits;
  }

  const maxMatrixVal = $derived(Math.max(
    1,
    ...visibleModelStages.map((row) => hmValue(row) ?? 0),
  ));

  const topRuns = $derived(summary.topRuns ?? []);
  const maxTopRunCredits = $derived(Math.max(1, ...topRuns.map((r) => r.credits ?? 0)));
  const repoBreakdown = $derived(summary.repoBreakdown ?? []);
  const maxRepoCredits = $derived(Math.max(1, ...repoBreakdown.map((r) => r.credits ?? 0)));
  const runtimes = $derived(summary.runtimes ?? []);
  const runtimeTotalCredits = $derived(Math.max(1, runtimes.reduce((sum, r) => sum + (r.credits ?? 0), 0)));
  const runtimeTotalRuns = $derived(Math.max(1, runtimes.reduce((sum, r) => sum + r.runs, 0)));
  const outcomes = $derived(summary.outcomes ?? []);
  const outcomeTotalRuns = $derived(Math.max(1, outcomes.reduce((sum, o) => sum + o.runs, 0)));

  function isSelected(next: InsightsFilter): boolean {
    if (filter === null) return false;
    return (next.model === undefined || filter.model === next.model) &&
      (next.stage === undefined || filter.stage === next.stage) &&
      (next.bucket === undefined || filter.bucket === next.bucket) &&
      (next.workMode === undefined || filter.workMode === next.workMode) &&
      (next.state === undefined || filter.state === next.state) &&
      Boolean(next.model || next.stage || next.bucket || next.workMode || next.state);
  }

  function isRowDimmed(row: ReturnType<typeof contributionRows>[number]): boolean {
    if (!hover) return false;
    if (lens === 'models' && hover.dim === 'model') return hover.value !== row.filter.model;
    if (lens === 'stages' && hover.dim === 'stage') return hover.value !== row.filter.stage;
    return false;
  }

  function select(next: InsightsFilter): void {
    onSelect(next);
  }

  function keyboardScroll(node: HTMLElement) {
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      node.scrollLeft += (event.key === 'ArrowRight' ? 1 : -1) * Math.max(48, node.clientWidth / 4);
      event.preventDefault();
    };
    node.addEventListener('keydown', onKeydown);
    return { destroy: () => node.removeEventListener('keydown', onKeydown) };
  }

  function matrixCell(model: string, stage: string) {
    return visibleModelStages.find((row) => row.model === model && row.stage === stage);
  }

  function matrixRowTotal(model: string): string {
    const rows = visibleModelStages.filter((r) => r.model === model);
    if (hmMetric === 'runs') return String(rows.reduce((s, r) => s + r.runs, 0));
    if (hmMetric === 'sessions') return String(rows.reduce((s, r) => s + r.sessions, 0));
    const credits = rows.reduce<number | null>((s, r) => r.credits === null ? s : (s ?? 0) + r.credits, null);
    const unm = rows.reduce((s, r) => s + r.unmeasuredSessions, 0);
    if (hmMetric === 'avg') {
      const mRuns = rows.reduce((s, r) => s + r.measuredRuns, 0);
      return formatCreditsCompact(mRuns > 0 && credits !== null ? credits / mRuns : null, unm);
    }
    return formatCreditsCompact(credits, unm);
  }

  function formatMatrixCell(row: InsightsSummary['modelStages'][number]): string {
    if (hmMetric === 'runs') return String(row.runs);
    if (hmMetric === 'sessions') return String(row.sessions);
    if (hmMetric === 'avg') return formatCreditsCompact(row.averageCreditsPerRun, row.unmeasuredSessions);
    return formatCreditsCompact(row.credits, row.unmeasuredSessions);
  }

  function matrixTone(value: number | null): string {
    if (value === null) return 'unmeasured';
    const ratio = boundedRatio(value, maxMatrixVal);
    if (ratio >= 0.65) return 'high';
    if (ratio >= 0.30) return 'medium';
    if (ratio > 0) return 'low';
    return 'zero';
  }

  function emptyContributionText(): string {
    if (lens === 'models') return excludeUnknown ? 'No attributed model sessions recorded in this period.' : 'No model sessions recorded in this period.';
    if (lens === 'stages') return 'No stage sessions recorded in this period.';
    return 'No cost-band runs recorded in this period.';
  }
</script>

{#snippet interactiveSparkline(
  kind: SparkKind,
  label: string,
  geom: NonNullable<ReturnType<typeof sparklinePaths>>,
  color: string,
)}
  {@const count = geom.points.length}
  {@const sliceW = 140 / Math.max(1, count)}
  <svg class="spark interactive-spark" viewBox="0 0 140 26" role="group" aria-label={`${label} trend by time bucket`}>
    <path d={geom.area} fill={color} opacity="0.13" />
    <path d={geom.line} fill="none" stroke={color} stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" />
    {#if sparkTip && sparkTip.kind === kind}
      {@const active = geom.points[sparkTip.index]}
      {#if active}
        <line x1={active.x} y1="1" x2={active.x} y2="25" stroke={color} stroke-width="1" stroke-dasharray="2 2" opacity="0.7" />
        <circle cx={active.x} cy={active.y} r="2.8" fill="var(--surface)" stroke={color} stroke-width="1.8" />
      {/if}
    {/if}
    {#each geom.points as pt (pt.index)}
      {@const bucket = timeline[pt.index]}
      {#if bucket}
        <rect
          role="button"
          tabindex="0"
          class="spark-hit"
          x={pt.index * sliceW}
          y="0"
          width={sliceW}
          height="26"
          aria-label={`${label} on ${bucket.label}: ${kind === 'credits' ? formatCreditsCompact(bucket.credits, bucket.unmeasuredSessions) : kind === 'runs' ? `${bucket.runs} runs` : `${bucket.sessions} sessions`}`}
          onclick={() => selectTimelineBucket(pt.index)}
          onkeydown={(event) => onSparkKey(event, pt.index)}
          onmouseenter={(event) => showSparkTip(kind, pt.index, event.clientX, event.clientY)}
          onmousemove={(event) => showSparkTip(kind, pt.index, event.clientX, event.clientY)}
          onfocus={(event) => {
            const box = (event.currentTarget as SVGRectElement).getBoundingClientRect();
            showSparkTip(kind, pt.index, box.left + box.width / 2, box.bottom);
          }}
          onmouseleave={() => { sparkTip = null; }}
          onblur={() => { sparkTip = null; }}
        />
      {/if}
    {/each}
  </svg>
{/snippet}

{#snippet contributionPane(isExpanded: boolean)}
  <section class="sheet contribution" class:span-full={!isExpanded && visibleModelStages.length === 0} aria-labelledby={`${uid}-contribution${isExpanded ? '-exp' : ''}`}>
    <header class="panel-head">
      <div>
        <h2 id={`${uid}-contribution${isExpanded ? '-exp' : ''}`}>{lensLabel}</h2>
        <p class="muted">Credit share (indigo) vs. session share (blue). Select a row to filter.</p>
      </div>
      <div class="panel-controls">
        <div class="segmented" aria-label="Contribution dimension">
          {#each lensOptions as option (option.id)}
            <button
              type="button"
              aria-pressed={lens === option.id}
              onclick={() => { lens = option.id; }}
            >{option.label}</button>
          {/each}
        </div>
        <button type="button" class="quiet-action view-toggle" aria-pressed={showTable}
          onclick={() => { showTable = !showTable; }}>{showTable ? 'Chart' : 'Table'}</button>
        {#if !isExpanded}
          <button type="button" class="quiet-action view-toggle" aria-label={`Expand ${lensLabel}`}
            onclick={() => { expandedPane = 'contribution'; }}>Expand</button>
        {/if}
      </div>
    </header>

    {#if contributions.length === 0}
      <p class="empty">{emptyContributionText()}</p>
    {:else if showTable}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="table-wrap" tabindex="0" role="region" aria-label={`${lensLabel} contribution table`}
        use:keyboardScroll>
        <table data-numeric>
          <thead>
            <tr>
              <th scope="col">{lens === 'buckets' ? 'Cost band' : lens.slice(0, -1)}</th>
              <th scope="col">Runs</th>
              {#if lens !== 'buckets'}<th scope="col">Measured runs</th><th scope="col">Sessions</th>{/if}
              <th scope="col">AI credits</th>
              {#if lens !== 'buckets'}
                <th scope="col">Average AI credits per measured run</th>
                <th scope="col">Premium requests</th>
                <th scope="col">Unmeasured runs</th>
              {/if}
              <th scope="col">Unmeasured sessions</th>
            </tr>
          </thead>
          <tbody>
            {#each contributions as row (row.id)}
              <tr>
                <th scope="row">
                  <button type="button" class="row-action" class:selected={isSelected(row.filter)}
                    aria-label={row.ariaLabel} aria-pressed={isSelected(row.filter)}
                    title={row.label}
                    onclick={() => select(row.filter)}>{row.label}</button>
                </th>
                <td>{row.runs}</td>
                {#if lens !== 'buckets'}<td>{row.measuredRuns}</td><td>{row.sessions}</td>{/if}
                <td>{formatCredits(row.credits, row.unmeasuredSessions)}</td>
                {#if lens !== 'buckets'}
                  <td>{formatCredits(row.averageCreditsPerRun, row.unmeasuredSessions)}</td>
                  <td>{formatValue(row.premiumRequests)}</td>
                  <td>{row.unmeasuredRuns}</td>
                {/if}
                <td>{row.unmeasuredSessions ?? 'Not reported'}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else}
      <div class="contribution-chart" role="group" aria-label={`${lensLabel} contribution chart`}>
        <div class="axis-note"><span>{contributionAxisLabel}</span><span>Visible share</span></div>
        {#each contributions as row (row.id)}
          <button
            type="button"
            class="contribution-row"
            class:selected={isSelected(row.filter)}
            class:dim={isRowDimmed(row)}
            aria-label={row.ariaLabel}
            aria-pressed={isSelected(row.filter)}
            title={`${row.label}: ${formatCredits(row.credits, row.unmeasuredSessions)} AI credits across ${row.runs} runs`}
            onclick={() => select(row.filter)}
            onmouseenter={() => {
              if (lens === 'models' && row.filter.model) hover = { dim: 'model', value: row.filter.model };
              else if (lens === 'stages' && row.filter.stage) hover = { dim: 'stage', value: row.filter.stage };
            }}
            onmouseleave={() => { hover = null; }}
          >
            <span class="contribution-label" title={row.label}>
              <span class="label-main">{row.label}</span>
              <small class="label-sub" data-numeric>
                {`${row.runs} ${row.runs === 1 ? 'run' : 'runs'}`}
                {#if row.averageCreditsPerRun !== null} · {`avg ${formatValueCompact(row.averageCreditsPerRun)}`}{/if}
              </small>
            </span>
            <span class="paired-tracks" aria-hidden="true">
              <span class="contribution-track">
                <span
                  class="contribution-fill"
                  class:partial={(metric === 'credits' || metric === 'usd') && (row.unmeasuredSessions === null || row.unmeasuredSessions > 0 || row.isUnknown)}
                  style:width={`${primaryContributionRatio(row) * 100}%`}
                ></span>
              </span>
              {#if lens !== 'buckets' && metric !== 'sessions'}
                <span class="session-track">
                  <span class="session-fill" style:width={`${row.sessionRatio * 100}%`}></span>
                </span>
              {/if}
            </span>
            <span class="contribution-value" data-numeric>
              <span>{formatMetricCompact(metric, { credits: row.credits, sessions: row.sessions ?? 0, runs: row.runs, unmeasuredSessions: row.unmeasuredSessions })}</span>
              <small>
                {#if lens !== 'buckets' && row.sessions !== null}
                  {`${Math.round(row.sessionRatio * 100)}% (${row.sessions} se)`}
                {:else}
                  {`${Math.round(row.ratio * 100)}%`}
                {/if}
              </small>
            </span>
          </button>
        {/each}
      </div>
    {/if}
    <footer class="panel-foot muted">
      <span>1 AI credit ≈ $0.01 USD · exact values in Table</span>
      <span>{`${contributions.length} ${contributions.length === 1 ? 'group' : 'groups'}`}</span>
    </footer>
  </section>
{/snippet}

{#snippet matrixPane(isExpanded: boolean)}
  <section class="sheet matrix-sheet" aria-labelledby={`${uid}-matrix${isExpanded ? '-exp' : ''}`}>
    <header class="panel-head">
      <div>
        <h2 id={`${uid}-matrix${isExpanded ? '-exp' : ''}`}>Models by stage</h2>
        <p class="muted">Select a cell to combine both filters.</p>
      </div>
      <div class="panel-controls">
        <div class="segmented" role="group" aria-label="Heatmap metric">
          {#each heatmapMetrics as option (option.id)}
            <button type="button" aria-pressed={hmMetric === option.id}
              onclick={() => { hmMetric = option.id; }}>{option.label}</button>
          {/each}
        </div>
        {#if !isExpanded}
          <button type="button" class="quiet-action view-toggle" aria-label="Expand Models by stage"
            onclick={() => { expandedPane = 'matrix'; }}>Expand</button>
        {/if}
      </div>
    </header>
    {#if visibleModelStages.length === 0}
      <p class="empty compact-empty">No model and stage sessions recorded in this period.</p>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="table-wrap matrix-wrap" tabindex="0" role="region" aria-label="Models by stage table"
        use:keyboardScroll>
        <table class="matrix" data-numeric>
          <thead>
            <tr>
              <th scope="col">Model</th>
              {#each matrixStages as stage (stage)}<th scope="col">{stageNames[stage] ?? stage}</th>{/each}
              <th scope="col" class="marginal">Total</th>
            </tr>
          </thead>
          <tbody>
            {#each matrixModels as model (model)}
              <tr>
                <th scope="row">{model}</th>
                {#each matrixStages as stage (stage)}
                  {@const row = matrixCell(model, stage)}
                  {@const label = stageNames[stage] ?? stage}
                  <td>
                    {#if row}
                      <button
                        type="button"
                        class={`matrix-cell ${matrixTone(hmValue(row))}`}
                        class:partial-cell={row.unmeasuredSessions > 0 && hmMetric !== 'runs' && hmMetric !== 'sessions'}
                        class:selected={isSelected({ model, stage })}
                        class:dim={hover !== null && ((hover.dim === 'model' && hover.value !== model) || (hover.dim === 'stage' && hover.value !== stage))}
                        aria-label={`Drill into ${model}, ${label}`}
                        aria-pressed={isSelected({ model, stage })}
                        title={`${model}, ${label}: ${formatCredits(row.credits, row.unmeasuredSessions)} AI credits across ${row.runs} runs`}
                        onclick={() => select({ model, stage })}
                        onmouseenter={() => { hover = { dim: 'stage', value: stage }; }}
                        onmouseleave={() => { hover = null; }}
                      >
                        <span>{formatMatrixCell(row)}</span>
                        <small>{`${row.runs}r`}</small>
                      </button>
                    {:else}
                      <span class="matrix-empty" aria-label={`No ${label} sessions for ${model}`}>—</span>
                    {/if}
                  </td>
                {/each}
                <td class="marginal">{matrixRowTotal(model)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
    <footer class="panel-foot muted">
      <span>Diagonal stripe = lower bound</span>
      <span>Marginal column = visible row total</span>
    </footer>
  </section>
{/snippet}

{#snippet topRunsPane(isExpanded: boolean)}
  <section class="sheet top-runs-sheet" aria-labelledby={`${uid}-top-runs${isExpanded ? '-exp' : ''}`}>
    <header class="panel-head">
      <div>
        <h2 id={`${uid}-top-runs${isExpanded ? '-exp' : ''}`}>Top highest-cost runs</h2>
        <p class="muted">Stacked by stage to show where spend concentrated.</p>
      </div>
      <div class="panel-controls">
        <span class="stage-legend">
          {#each ['planning', 'implementation', 'review', 'merge_conflict_solving'] as st (st)}
            <span class="legend-item"><span class="swatch" style:background={stageColors[st]}></span>{stageNames[st]?.split('-')[0]}</span>
          {/each}
        </span>
        {#if !isExpanded}
          <button type="button" class="quiet-action view-toggle" aria-label="Expand Top highest-cost runs"
            onclick={() => { expandedPane = 'topRuns'; }}>Expand</button>
        {/if}
      </div>
    </header>
    {#if topRuns.length === 0}
      <p class="empty compact-empty">No runs recorded in this period.</p>
    {:else}
      <div class="top-runs-list">
        {#each topRuns as run (run.runId)}
          {@const barPct = boundedRatio(run.credits, maxTopRunCredits) * 100}
          <button
            type="button"
            class="top-run-row"
            aria-label={`Inspect top run ${run.title || run.workItemKey}: ${formatCreditsCompact(run.credits, run.unmeasuredSessions)} AI credits`}
            onclick={() => { closeExpand(); onInspectRun?.(run); }}
          >
            <span class="top-run-info">
              <strong title={run.title || run.workItemKey}>
                <span class="mono-key">#{run.workItemKey}</span> {run.title || run.workItemKey}
              </strong>
              <small class="muted">{run.repoName} · {runtimeNames[run.workMode]}</small>
            </span>
            <span class="top-run-stack" aria-hidden="true">
              {#if (run.credits ?? 0) > 0 && run.stageCredits.length > 0}
                {#each run.stageCredits as seg (seg.stage)}
                  {@const segPct = run.credits ? ((seg.credits ?? 0) / run.credits) * barPct : 0}
                  {#if segPct > 0}
                    <span style:width={`${segPct}%`} style:background={stageColors[seg.stage] ?? '#5a6a8a'}
                      title={`${stageNames[seg.stage] ?? seg.stage}: ${formatCredits(seg.credits, seg.unmeasuredSessions)} AI credits`}></span>
                  {/if}
                {/each}
              {:else}
                <span class="unmeasured-bar"></span>
              {/if}
            </span>
            <span class="top-run-val" data-numeric>
              <span>{formatCreditsCompact(run.credits, run.unmeasuredSessions)}</span>
              <small>{`${run.sessions} se`}</small>
            </span>
          </button>
        {/each}
      </div>
    {/if}
  </section>
{/snippet}

{#snippet scopePane(isExpanded: boolean)}
  <section class="sheet scope-sheet" aria-labelledby={`${uid}-scope${isExpanded ? '-exp' : ''}`}>
    <header class="panel-head">
      <div>
        <h2 id={`${uid}-scope${isExpanded ? '-exp' : ''}`}>Repositories, runtimes &amp; outcomes</h2>
        <p class="muted">Select a repository, runtime, or outcome to filter.</p>
      </div>
      {#if !isExpanded}
        <div class="panel-controls">
          <button type="button" class="quiet-action view-toggle" aria-label="Expand Repositories, runtimes & outcomes"
            onclick={() => { expandedPane = 'scope'; }}>Expand</button>
        </div>
      {/if}
    </header>
    <div class="scope-body">
      {#if repoBreakdown.length > 0}
        <div class="scope-block">
          <div class="scope-head"><h3>By repository</h3><span class="muted">{`${repoBreakdown.length} active`}</span></div>
          {#each repoBreakdown as repo (repo.repoId)}
            <button
              type="button"
              class="repo-row"
              aria-label={`Scope to repository ${repo.repoName}`}
              onclick={() => { closeExpand(); onScopeRepo?.(repo.repoId); }}
            >
              <span class="repo-name" title={repo.repoName}>{repo.repoName.split('/').at(-1) ?? repo.repoName}</span>
              <span class="repo-track" aria-hidden="true">
                <span style:width={`${boundedRatio(repo.credits, maxRepoCredits) * 100}%`}></span>
              </span>
              <span class="repo-val" data-numeric>{formatCreditsCompact(repo.credits, repo.unmeasuredSessions)} <small>({repo.runs}r)</small></span>
            </button>
          {/each}
        </div>
      {/if}

      {#if runtimes.length > 0}
        <div class="scope-block">
          <div class="scope-head">
            <h3>By runtime</h3>
            <span class="muted" data-numeric>{runtimes.map((r) => `${r.runs} ${runtimeNames[r.workMode]}`).join(' · ')}</span>
          </div>
          <div class="stacked-bar" role="group" aria-label="Runtime breakdown">
            {#each runtimes as rt (rt.workMode)}
              {@const pct = (rt.credits ?? 0) > 0
                ? ((rt.credits ?? 0) / runtimeTotalCredits) * 100
                : (rt.runs / runtimeTotalRuns) * 100}
              <button
                type="button"
                class="bar-btn"
                class:selected={isSelected({ workMode: rt.workMode })}
                style:width={`${Math.max(4, pct)}%`}
                style:background={runtimeColors[rt.workMode]}
                aria-label={`Filter runtime ${runtimeNames[rt.workMode]}: ${rt.runs} runs`}
                aria-pressed={isSelected({ workMode: rt.workMode })}
                title={`${runtimeNames[rt.workMode]}: ${formatCredits(rt.credits, rt.unmeasuredSessions)} AI credits (${rt.runs} runs)`}
                onclick={() => select({ workMode: rt.workMode })}
              ></button>
            {/each}
          </div>
          <div class="inline-legend muted" data-numeric>
            {#each runtimes as rt (rt.workMode)}
              <span class="legend-item">
                <span class="swatch" style:background={runtimeColors[rt.workMode]}></span>
                {`${runtimeNames[rt.workMode]}: ${rt.runs}r (${formatCreditsCompact(rt.credits, rt.unmeasuredSessions)})`}
              </span>
            {/each}
          </div>
        </div>
      {/if}

      {#if outcomes.length > 0}
        <div class="scope-block">
          <div class="scope-head">
            <h3>Run outcomes</h3>
            <span class="muted" data-numeric>{`${summary.totals.runs} runs`}</span>
          </div>
          <div class="stacked-bar" role="group" aria-label="Run outcomes breakdown">
            {#each outcomes as item (item.state)}
              {@const tone = outcomeTone(item.state)}
              {@const pct = (item.runs / outcomeTotalRuns) * 100}
              <button
                type="button"
                class="bar-btn"
                class:selected={isSelected({ state: item.state })}
                style:width={`${Math.max(4, pct)}%`}
                style:background={tone.color}
                aria-label={`Filter outcome ${tone.label}: ${item.runs} runs`}
                aria-pressed={isSelected({ state: item.state })}
                title={`${tone.label}: ${item.runs} runs`}
                onclick={() => select({ state: item.state })}
              ></button>
            {/each}
          </div>
          <div class="inline-legend muted" data-numeric>
            {#each outcomes as item (item.state)}
              {@const tone = outcomeTone(item.state)}
              <span class="legend-item">
                <span class="swatch" style:background={tone.color}></span>
                {`${tone.label}: ${item.runs}`}
              </span>
            {/each}
          </div>
        </div>
      {/if}
    </div>
  </section>
{/snippet}

<div class="analytics">
  <!-- BAND 1: Hero Telemetry Strip + Attribution & Measurement Ribbon -->
  <section class="summary-sheet sheet" aria-label="Insights overview">
    <dl class="metrics" data-numeric>
      <div>
        <div class="kpi-top">
          <dt>AI credits</dt>
          {#if creditsDelta}<span class={`delta delta-${creditsDelta.tone}`}>{creditsDelta.label}</span>{/if}
        </div>
        <dd>{formatCreditsCompact(summary.totals.credits, summary.totals.unmeasuredSessions)}</dd>
        <span>{creditsUsdEstimate ? `Estimated ≈ ${creditsUsdEstimate} USD` : 'Not estimated'}</span>
        {#if creditsSpark}
          {@render interactiveSparkline('credits', 'AI credits', creditsSpark, 'var(--chart-1)')}
        {/if}
      </div>

      <div>
        <div class="kpi-top">
          <dt>Runs</dt>
          {#if runsDelta}<span class={`delta delta-${runsDelta.tone}`}>{runsDelta.label}</span>{/if}
        </div>
        <dd>{summary.totals.runs}</dd>
        <span>{summary.totals.unmeasuredRuns > 0 ? `${summary.totals.unmeasuredRuns} with unmeasured usage` : 'All measured'}</span>
        {#if runsSpark}
          {@render interactiveSparkline('runs', 'Runs', runsSpark, 'var(--chart-2)')}
        {/if}
      </div>

      <div>
        <div class="kpi-top">
          <dt>Measured runs</dt>
          <span class="delta delta-good">{`${Math.round(measuredPercent * 100)}%`}</span>
        </div>
        <dd>{`${summary.totals.measuredRuns}/${summary.totals.runs}`}</dd>
        <div class="metric-meter" aria-hidden="true"><span style:width={`${measuredPercent * 100}%`}></span></div>
        <span>{`${coverage.fullyMeasured} full · ${coverage.partlyMeasured} partial · ${coverage.notMeasured} none`}</span>
      </div>

      <div>
        <div class="kpi-top">
          <dt>Sessions</dt>
          {#if sessionsDelta}<span class={`delta delta-${sessionsDelta.tone}`}>{sessionsDelta.label}</span>{/if}
        </div>
        <dd>{summary.totals.sessions}</dd>
        <span>{summary.totals.unmeasuredSessions > 0 ? `${summary.totals.unmeasuredSessions} unmeasured` : 'All measured'}</span>
        {#if sessionsSpark}
          {@render interactiveSparkline('sessions', 'Sessions', sessionsSpark, 'var(--chart-3)')}
        {/if}
      </div>

      <div>
        <div class="kpi-top">
          <dt>Premium requests</dt>
          {#if summary.distribution?.p90Credits !== null && summary.distribution?.p90Credits !== undefined}
            <span class="delta delta-flat">{`p90 ${formatValueCompact(summary.distribution.p90Credits)}`}</span>
          {/if}
        </div>
        <dd>{formatValue(summary.totals.premiumRequests)}</dd>
        <span>
          {#if summary.distribution?.medianCredits !== null && summary.distribution?.medianCredits !== undefined}
            {`Median ${formatValueCompact(summary.distribution.medianCredits)} cr/run`}
          {:else}
            Across all stages
          {/if}
        </span>
      </div>
    </dl>

    <div class="ribbon-grid">
      <div class="ribbon-block">
        <div class="ribbon-head">
          <strong>Model attribution split</strong>
          <span class="muted" data-numeric>
            {`${Math.round(attribution.knownPercent)}% attributed · ${Math.round(attribution.unknownPercent)}% Unknown`}
          </span>
        </div>
        <div class="coverage-bar" aria-hidden="true">
          <span class="coverage-measured" style:width={`${attribution.knownPercent}%`}></span>
          <span class="coverage-partial" style:width={`${attribution.unknownPercent}%`}></span>
        </div>
        <div class="ribbon-meta muted" data-numeric>
          <span>{`Attributed: ${formatValueCompact(attribution.knownCredits)} cr`}</span>
          <span>{`Unknown: ${formatCreditsCompact(attribution.hasUnknown ? attribution.unknownCredits : 0, attribution.unknownUnmeasured)} cr`}</span>
        </div>
      </div>

      <div class="ribbon-block">
        <div class="ribbon-head">
          <strong>Measured coverage</strong>
          <span class="muted" data-numeric>{`${summary.totals.measuredRuns}/${summary.totals.runs} runs`}</span>
        </div>
        <div class="coverage-bar" role="img" aria-label={coverageLabel}>
          <span class="coverage-measured" style:width={`${measurementRatio(coverage.fullyMeasured, summary.totals.runs) * 100}%`}></span>
          <span class="coverage-partial" style:width={`${measurementRatio(coverage.partlyMeasured, summary.totals.runs) * 100}%`}></span>
          <span class="coverage-unmeasured" style:width={`${measurementRatio(coverage.notMeasured, summary.totals.runs) * 100}%`}></span>
        </div>
        <div class="ribbon-meta muted" data-numeric>
          <span>{`Full ${coverage.fullyMeasured} · Partial ${coverage.partlyMeasured} · None ${coverage.notMeasured}`}</span>
        </div>
      </div>
    </div>

    <div class="summary-copy">
      <p class="summary-line">{`${summary.totals.runs} runs · ${summary.totals.measuredRuns} measured · ${formatCreditsCompact(summary.totals.credits, summary.totals.unmeasuredSessions)} AI credits`}</p>
      <p class="muted">
        {`${summary.totals.unmeasuredRuns} runs and ${summary.totals.unmeasuredSessions} sessions have unmeasured costs. Partly measured totals are lower bounds.`}
      </p>
      {#if summary.totals.runs === 0}<p class="empty-inline">No runs recorded in this period.</p>{/if}
    </div>
  </section>

  <!-- BAND 2: Flagship Timeline -->
  {#if timeline.length > 0}
    <InsightsTimeline {summary} {metric} {excludeUnknown} {filter} {hover}
      onHover={(target) => { hover = target; }} {onSelect}
      onExpand={() => { expandedPane = 'timeline'; }} />
  {/if}

  <!-- BAND 3: Pipeline Flow (Sankey) & Paired Contribution / Efficiency -->
  <div class="band-2col">
    {#if visibleModelStages.length > 0}
      <InsightsSankey {summary} {metric} {excludeUnknown} {filter} {hover}
        onHover={(target) => { hover = target; }} {onSelect}
        onExpand={() => { expandedPane = 'sankey'; }} />
    {/if}

    {@render contributionPane(false)}
  </div>

  <!-- BAND 4: Distribution + Outlier Dots & Upgraded Heatmap -->
  <div class="breakdown-grid">
    <InsightsDistribution {summary} {filter} {onSelect}
      onInspectRun={(point) => onInspectRun?.(point)}
      onExpand={() => { expandedPane = 'distribution'; }} />

    {@render matrixPane(false)}
  </div>

  <!-- BAND 5: Top Highest-Cost Runs & Repositories / Runtimes / Outcomes -->
  {#if topRuns.length > 0 || repoBreakdown.length > 0 || runtimes.length > 0 || outcomes.length > 0}
    <div class="band-2col">
      {@render topRunsPane(false)}
      {@render scopePane(false)}
    </div>
  {/if}
</div>

{#if sparkTip}
  <div class="viz-tip" style:left={`${Math.min(sparkTip.x + 12, (typeof window !== 'undefined' ? window.innerWidth - 260 : sparkTip.x))}px`}
    style:top={`${Math.max(8, sparkTip.y + 12)}px`} role="status">
    <strong>{sparkTip.title}</strong>
    {#each sparkTip.rows as [k, v] (k)}
      <div class="tip-row"><span>{k}</span><span data-numeric>{v}</span></div>
    {/each}
    <small>Click to filter this time bucket</small>
  </div>
{/if}

<dialog
  class="expand-dialog"
  bind:this={expandDialog}
  aria-label="Expanded analytics view"
  onclose={() => { expandedPane = null; }}
  onclick={(event) => { if (event.target === expandDialog) closeExpand(); }}
>
  {#if expandedPane}
    <div class="expand-shell">
      <div class="expand-bar">
        <span class="muted">Expanded view · Press Esc or click outside to close</span>
        <button type="button" class="quiet-action" onclick={closeExpand}>Close</button>
      </div>
      <div class="expand-body">
        {#if expandedPane === 'timeline'}
          <InsightsTimeline {summary} {metric} {excludeUnknown} {filter} {hover}
            onHover={(target) => { hover = target; }} {onSelect} expanded />
        {:else if expandedPane === 'sankey'}
          <InsightsSankey {summary} {metric} {excludeUnknown} {filter} {hover}
            onHover={(target) => { hover = target; }} {onSelect} expanded />
        {:else if expandedPane === 'contribution'}
          {@render contributionPane(true)}
        {:else if expandedPane === 'distribution'}
          <InsightsDistribution {summary} {filter} {onSelect}
            onInspectRun={(point) => { closeExpand(); onInspectRun?.(point); }} expanded />
        {:else if expandedPane === 'matrix'}
          {@render matrixPane(true)}
        {:else if expandedPane === 'topRuns'}
          {@render topRunsPane(true)}
        {:else if expandedPane === 'scope'}
          {@render scopePane(true)}
        {/if}
      </div>
    </div>
  {/if}
</dialog>

<style>
  .analytics { container-type: inline-size; display: grid; gap: var(--space-4); min-inline-size: 0; }
  .summary-sheet { overflow: hidden; }
  .metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); margin: 0; }
  .metrics > div { min-inline-size: 0; padding: var(--space-4); border-block-end: 1px solid var(--line); border-inline-end: 1px solid var(--line); display: grid; gap: 3px; align-content: start; }
  .metrics > div:last-child { grid-column: 1 / -1; border-inline-end: 0; }
  .kpi-top { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .metrics dt { color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .metrics dd { margin: 2px 0 0; color: var(--ink); font-size: var(--text-figure); font-weight: 720; letter-spacing: -.025em; line-height: 1.1; overflow-wrap: anywhere; }
  .metrics dd + span, .metrics dd + .metric-meter + span { display: block; color: var(--muted); font-size: var(--text-label); }
  .delta { display: inline-flex; padding: 1px 5px; border-radius: 3px; font-size: var(--text-label); font-weight: 700; white-space: nowrap; }
  .delta-up { background: var(--blue-fill); color: var(--blue-ink); }
  .delta-good { background: var(--green-fill); color: var(--green-ink); }
  .delta-flat { background: var(--slate-fill); color: var(--slate-ink); }
  .spark { display: block; inline-size: 100%; block-size: 26px; margin-block-start: 2px; overflow: visible; }
  .spark-hit { fill: transparent; cursor: pointer; }
  .spark-hit:focus-visible { outline: 2px solid var(--link); }
  .viz-tip { position: fixed; z-index: 80; pointer-events: none; min-inline-size: 200px; max-inline-size: 280px; padding: 8px 10px; border-radius: var(--radius); background: var(--ink); color: var(--surface); font-size: var(--text-label); box-shadow: 0 8px 24px rgba(36, 41, 73, 0.24); display: grid; gap: 3px; }
  .tip-row { display: flex; justify-content: space-between; gap: 12px; }
  .viz-tip small { color: #c7cbe3; font-size: var(--text-label); margin-top: 2px; }
  .expand-dialog {
    inline-size: min(1180px, 94vw);
    max-inline-size: 94vw;
    max-block-size: 90vh;
    padding: 0;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    color: var(--ink);
    box-shadow: 0 18px 48px rgba(36, 41, 73, 0.24);
    overflow: hidden;
  }
  .expand-dialog::backdrop { background: rgba(36, 41, 73, 0.42); }
  .expand-shell { display: flex; flex-direction: column; max-block-size: 90vh; }
  .expand-bar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-2) var(--space-4); border-block-end: 1px solid var(--line); background: var(--chrome); font-size: var(--text-label); }
  .expand-body { padding: var(--space-4); overflow: auto; }
  .metric-meter { block-size: 4px; margin-block-start: var(--space-1); overflow: hidden; background: var(--quiet); border-radius: 2px; }
  .metric-meter span { display: block; block-size: 100%; background: var(--action); }

  .ribbon-grid { display: grid; border-block-start: 1px solid var(--line); background: var(--quiet); }
  .ribbon-block { padding: var(--space-3) var(--space-4); display: grid; gap: 5px; border-block-end: 1px solid var(--line); }
  .ribbon-block:last-child { border-block-end: 0; }
  .ribbon-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--space-2); font-size: var(--text-label); }
  .ribbon-meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--space-2); font-size: var(--text-label); }
  .coverage-bar { display: flex; block-size: 10px; border-radius: 2px; overflow: hidden; background: var(--line); gap: 1px; }
  .coverage-measured { background: var(--chart-1); }
  .coverage-partial { background: repeating-linear-gradient(135deg, var(--chart-3), var(--chart-3) 5px, color-mix(in srgb, var(--chart-3) 55%, var(--surface)) 5px, color-mix(in srgb, var(--chart-3) 55%, var(--surface)) 8px); }
  .coverage-unmeasured { background: var(--line); }

  .summary-copy { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-5); padding: var(--space-3) var(--space-4); border-block-start: 1px solid var(--line); }
  .summary-copy p { margin: 0; font-size: var(--text-label); }
  .summary-line { color: var(--ink); font-weight: 650; }
  .empty-inline { color: var(--muted); }

  .band-2col, .breakdown-grid { display: grid; gap: var(--space-4); min-inline-size: 0; }
  .span-full { grid-column: 1 / -1; }
  .sheet { overflow: hidden; }
  .contribution, .matrix-sheet, .top-runs-sheet, .scope-sheet { min-inline-size: 0; display: flex; flex-direction: column; }
  .panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); min-block-size: 42px; padding: var(--space-3) var(--space-4); border-block-end: 1px solid var(--line); }
  .panel-head h2 { margin: 0; font-size: var(--text-section); line-height: 1.35; }
  .panel-head p { margin: 1px 0 0; font-size: var(--text-label); }
  .panel-controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .segmented { display: inline-flex; padding: 2px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); }
  .segmented button { min-block-size: var(--target); padding: 0 var(--space-2); border: 1px solid transparent; background: transparent; color: var(--muted); font-size: var(--text-label); }
  .segmented button[aria-pressed='true'] { border-color: var(--line); background: var(--surface); color: var(--action-hover); }
  .view-toggle { min-block-size: var(--target); padding: 0 var(--space-2); font-size: var(--text-label); }
  .axis-note, .panel-foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--space-2) var(--space-4); font-size: var(--text-label); }
  .axis-note { padding: var(--space-3) var(--space-4) var(--space-1); color: var(--muted); }
  .contribution-chart { padding: 0 var(--space-4) var(--space-3); flex: 1; }
  .contribution-row {
    display: grid;
    grid-template-columns: minmax(96px, 10.5rem) minmax(72px, 1fr) minmax(84px, auto);
    align-items: center;
    gap: var(--space-3);
    inline-size: 100%;
    min-block-size: 48px;
    padding: var(--space-2) 4px;
    border: 0;
    border-block-end: 1px solid color-mix(in srgb, var(--line) 58%, transparent);
    border-radius: 0;
    background: transparent;
    text-align: start;
    transition: opacity var(--motion), background var(--motion);
  }
  .contribution-row:last-child { border-block-end: 0; }
  .contribution-row:hover { background: var(--quiet); }
  .contribution-row.dim, .matrix-cell.dim { opacity: 0.28; }
  .contribution-row.selected, .matrix-cell.selected { outline: 1px solid var(--action); outline-offset: -1px; background-color: var(--selection); }
  .contribution-row.selected:focus-visible, .matrix-cell.selected:focus-visible { position: relative; z-index: 1; outline: 2px solid var(--link, #2456a5); outline-offset: 2px; }
  .contribution-label { min-inline-size: 0; display: grid; gap: 1px; }
  .label-main { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 650; }
  .label-sub { color: var(--muted); font-size: var(--text-label); font-weight: 450; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .paired-tracks { display: grid; gap: 4px; }
  .contribution-track, .session-track { display: block; block-size: 9px; border-radius: 2px; overflow: hidden; background: var(--quiet); }
  .contribution-fill { display: block; block-size: 100%; background: var(--chart-1); border-radius: 2px; }
  .contribution-fill.partial { background: repeating-linear-gradient(135deg, var(--chart-3), var(--chart-3) 5px, color-mix(in srgb, var(--chart-3) 55%, var(--surface)) 5px, color-mix(in srgb, var(--chart-3) 55%, var(--surface)) 8px); }
  .session-fill { display: block; block-size: 100%; background: var(--chart-2); border-radius: 2px; }
  .contribution-value { text-align: end; font-weight: 650; white-space: nowrap; }
  .contribution-value small { display: block; color: var(--muted); font-size: var(--text-label); font-weight: 450; }
  .panel-foot { padding: var(--space-2) var(--space-4); border-block-start: 1px solid var(--line); background: var(--quiet); margin-top: auto; }

  .table-wrap { inline-size: 100%; overflow-x: auto; }
  .matrix-wrap { overflow: auto; flex: 1; }
  table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .table-wrap table { min-inline-size: 580px; }
  th, td { padding: var(--space-2) var(--space-3); border-block-start: 1px solid var(--line); }
  thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .row-action { min-block-size: var(--target); padding: 0; border: 0; background: transparent; color: var(--link); text-align: start; text-decoration: underline; text-underline-offset: .18em; }
  .row-action:hover { color: var(--action-hover); text-decoration-thickness: 2px; }
  .matrix { min-inline-size: 560px; table-layout: fixed; font-size: var(--text-label); }
  .matrix th:first-child { inline-size: 8.5rem; text-align: start; overflow-wrap: anywhere; }
  .matrix th, .matrix td { padding: 6px; text-align: center; }
  .matrix thead th:first-child, .matrix tbody th { text-align: start; }
  .matrix .marginal { background: var(--quiet); font-weight: 700; border-inline-start: 1px solid var(--line); }
  .matrix-cell { inline-size: 100%; min-block-size: 36px; padding: 3px 4px; border-color: transparent; font-size: var(--text-label); font-variant-numeric: tabular-nums; display: grid; place-items: center; line-height: 1.15; }
  .matrix-cell small { font-size: var(--text-label); font-weight: 500; opacity: 0.85; }
  .matrix-cell.high { background: var(--chart-1); color: var(--surface); }
  .matrix-cell.medium { background: color-mix(in srgb, var(--chart-1) 52%, var(--surface)); color: var(--ink); }
  .matrix-cell.low { background: color-mix(in srgb, var(--chart-1) 24%, var(--surface)); color: var(--ink); }
  .matrix-cell.zero { background: var(--quiet); color: var(--muted); }
  .matrix-cell.unmeasured { border-color: var(--stroke); border-style: dashed; background: var(--surface); color: var(--muted); }
  .matrix-cell.partial-cell { background-image: repeating-linear-gradient(135deg, transparent, transparent 6px, rgba(255, 255, 255, 0.22) 6px, rgba(255, 255, 255, 0.22) 9px); }
  .matrix-empty { color: var(--muted); }

  .stage-legend, .inline-legend { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: var(--text-label); color: var(--muted); }
  .legend-item { display: inline-flex; align-items: center; gap: 4px; }
  .swatch { display: inline-block; inline-size: 8px; block-size: 8px; border-radius: 2px; }
  .top-runs-list { display: grid; }
  .top-run-row { display: grid; grid-template-columns: minmax(140px, 1.15fr) minmax(90px, 1.15fr) 82px; align-items: center; gap: var(--space-3); inline-size: 100%; padding: var(--space-2) var(--space-4); border: 0; border-block-end: 1px solid color-mix(in srgb, var(--line) 55%, transparent); border-radius: 0; background: transparent; text-align: start; }
  .top-run-row:last-child { border-block-end: 0; }
  .top-run-row:hover { background: var(--quiet); }
  .top-run-info { min-inline-size: 0; display: grid; gap: 1px; }
  .top-run-info strong { font-size: var(--text-body); font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mono-key { font-family: var(--mono); font-size: var(--text-label); color: var(--muted); font-weight: 400; }
  .top-run-info small { font-size: var(--text-label); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .top-run-stack { display: flex; block-size: 12px; border-radius: 2px; overflow: hidden; background: var(--quiet); gap: 1px; }
  .unmeasured-bar { inline-size: 100%; background: var(--line); }
  .top-run-val { text-align: end; font-weight: 700; font-size: var(--text-label); white-space: nowrap; }
  .top-run-val small { display: block; color: var(--muted); font-size: var(--text-label); font-weight: 450; }

  .scope-body { display: grid; gap: var(--space-4); padding: var(--space-3) var(--space-4); }
  .scope-block { display: grid; gap: var(--space-2); }
  .scope-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-2); }
  .scope-head h3 { margin: 0; font-size: var(--text-body); font-weight: 700; }
  .scope-head span { font-size: var(--text-label); }
  .repo-row { display: grid; grid-template-columns: minmax(90px, 9.5rem) minmax(50px, 1fr) 92px; align-items: center; gap: var(--space-2); inline-size: 100%; padding: 5px 4px; border: 0; border-block-end: 1px solid color-mix(in srgb, var(--line) 48%, transparent); border-radius: 0; background: transparent; text-align: start; }
  .repo-row:last-child { border-block-end: 0; }
  .repo-row:hover { background: var(--quiet); }
  .repo-name { font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .repo-track { display: block; block-size: 10px; border-radius: 2px; overflow: hidden; background: var(--quiet); }
  .repo-track > span { display: block; block-size: 100%; background: var(--chart-1); }
  .repo-val { text-align: end; font-weight: 650; font-size: var(--text-label); white-space: nowrap; }
  .repo-val small { color: var(--muted); font-weight: 450; }
  .stacked-bar { display: flex; block-size: 14px; border-radius: 3px; overflow: hidden; gap: 1px; background: var(--quiet); }
  .bar-btn { min-height: 0; padding: 0; border: 0; border-radius: 0; block-size: 100%; cursor: pointer; }
  .bar-btn.selected { outline: 2px solid var(--ink); outline-offset: -2px; }

  .empty { margin: 0; padding: var(--space-5); color: var(--muted); }
  .compact-empty { padding-block: var(--space-4); }

  @container (min-width: 720px) {
    .metrics { grid-template-columns: repeat(5, minmax(0, 1fr)); }
    .metrics > div { border-block-end: 0; }
    .metrics > div:last-child { grid-column: auto; border-inline-end: 0; }
    .ribbon-grid { grid-template-columns: 1.25fr 1fr; }
    .ribbon-block { border-block-end: 0; border-inline-end: 1px solid var(--line); }
    .ribbon-block:last-child { border-inline-end: 0; }
  }
  @container (min-width: 820px) {
    .band-2col { grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); align-items: stretch; }
    .breakdown-grid { grid-template-columns: minmax(0, .9fr) minmax(0, 1.1fr); align-items: stretch; }
  }
  @container (max-width: 440px) {
    .contribution-row { grid-template-columns: minmax(76px, 7.2rem) minmax(44px, 1fr) 74px; gap: var(--space-2); }
    .top-run-row { grid-template-columns: minmax(110px, 1fr) minmax(56px, .8fr) 64px; gap: var(--space-2); padding-inline: var(--space-3); }
    .repo-row { grid-template-columns: minmax(74px, 7rem) minmax(40px, 1fr) 76px; }
  }
</style>

