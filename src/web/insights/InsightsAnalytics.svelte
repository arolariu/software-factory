<script lang="ts">
  import {
    boundedRatio,
    contributionRows,
    formatCredits,
    formatCreditsCompact,
    formatValue,
    measurementBreakdown,
    measurementRatio,
    stageNames,
    type ContributionLens,
    type InsightsFilter,
    type InsightsSummary,
  } from './insights-view.js';
  import { formatAiCreditsUsdEstimate } from '../format/units.js';

  const { summary, filter, onSelect }: {
    summary: InsightsSummary;
    filter: InsightsFilter | null;
    onSelect: (filter: InsightsFilter) => void;
  } = $props();

  const uid = $props.id();
  const lensOptions = [
    { id: 'models', label: 'Models' },
    { id: 'stages', label: 'Stages' },
    { id: 'buckets', label: 'Cost bands' },
  ] as const satisfies readonly { id: ContributionLens; label: string }[];
  const stageOrder = ['planning', 'implementation', 'review', 'merge_conflict_solving', 'unknown'];
  let lens = $state<ContributionLens>('models');
  let showTable = $state(false);

  const lensLabel = $derived(lensOptions.find(({ id }) => id === lens)?.label ?? 'Models');
  const contributions = $derived(contributionRows(summary, lens));
  const measuredPercent = $derived(measurementRatio(summary.totals.measuredRuns, summary.totals.runs));
  const creditsUsdEstimate = $derived(formatAiCreditsUsdEstimate(summary.totals.credits));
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
  const maxBucketRuns = $derived(Math.max(1, ...summary.costBuckets.map(({ runs }) => runs)));
  const matrixModels = $derived([...new Set(summary.modelStages.map(({ model }) => model))]);
  const matrixStages = $derived([...new Set(summary.modelStages.map(({ stage }) => stage))]
    .sort((a, b) => stageOrder.indexOf(a) - stageOrder.indexOf(b)));
  const maxMatrixCredits = $derived(Math.max(
    1,
    ...summary.modelStages.map(({ credits }) => credits ?? 0),
  ));

  function isSelected(next: InsightsFilter): boolean {
    if (filter === null) return false;
    return (filter.model ?? null) === (next.model ?? null) &&
      (filter.stage ?? null) === (next.stage ?? null) &&
      (filter.bucket ?? null) === (next.bucket ?? null);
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
    return summary.modelStages.find((row) => row.model === model && row.stage === stage);
  }

  function matrixTone(credits: number | null): string {
    if (credits === null) return 'unmeasured';
    const ratio = boundedRatio(credits, maxMatrixCredits);
    if (ratio >= 0.67) return 'high';
    if (ratio >= 0.34) return 'medium';
    if (ratio > 0) return 'low';
    return 'zero';
  }

  function emptyContributionText(): string {
    if (lens === 'models') return 'No model sessions recorded in this period.';
    if (lens === 'stages') return 'No stage sessions recorded in this period.';
    return 'No cost-band runs recorded in this period.';
  }
</script>

<div class="analytics">
  <section class="summary-sheet sheet" aria-label="Insights overview">
    <dl class="metrics" data-numeric>
      <div>
        <dt>Runs</dt>
        <dd>{summary.totals.runs}</dd>
        <span>{summary.totals.unmeasuredRuns > 0 ? `${summary.totals.unmeasuredRuns} with unmeasured usage` : 'All measured'}</span>
      </div>
      <div>
        <dt>Measured runs</dt>
        <dd>{`${summary.totals.measuredRuns}/${summary.totals.runs}`}</dd>
        <div class="metric-meter" aria-hidden="true"><span style:width={`${measuredPercent * 100}%`}></span></div>
        <span>{`${Math.round(measuredPercent * 100)}% coverage`}</span>
      </div>
      <div>
        <dt>AI credits</dt>
        <dd>{formatCreditsCompact(summary.totals.credits, summary.totals.unmeasuredSessions)}</dd>
        <span>{creditsUsdEstimate ? `Estimated ≈ ${creditsUsdEstimate} USD` : 'Not estimated'}</span>
      </div>
      <div>
        <dt>Sessions</dt>
        <dd>{summary.totals.sessions}</dd>
        <span>{summary.totals.unmeasuredSessions > 0 ? `${summary.totals.unmeasuredSessions} unmeasured` : 'All measured'}</span>
      </div>
      <div>
        <dt>Premium requests</dt>
        <dd>{formatValue(summary.totals.premiumRequests)}</dd>
        <span>Across all stages</span>
      </div>
    </dl>
    <div class="summary-copy">
      <p class="summary-line">{`${summary.totals.runs} runs · ${summary.totals.measuredRuns} measured · ${formatCreditsCompact(summary.totals.credits, summary.totals.unmeasuredSessions)} AI credits`}</p>
      <p class="muted">
        {`${summary.totals.unmeasuredRuns} runs and ${summary.totals.unmeasuredSessions} sessions have unmeasured costs. Partly measured totals are lower bounds.`}
      </p>
      <p class="muted note">A run can appear in multiple models or stages; their run counts need not add up.</p>
      {#if summary.totals.runs === 0}<p class="empty-inline">No runs recorded in this period.</p>{/if}
    </div>
  </section>

  <div class="analytics-grid">
    <section class="sheet contribution" aria-labelledby={`${uid}-contribution`}>
      <header class="panel-head">
        <div>
          <h2 id={`${uid}-contribution`}>{lensLabel}</h2>
          <p class="muted">Select a mark to open its matching runs.</p>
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
          <div class="axis-note"><span>Known AI credits</span><span>Share of visible total</span></div>
          {#each contributions as row (row.id)}
            <button
              type="button"
              class="contribution-row"
              class:selected={isSelected(row.filter)}
              aria-label={row.ariaLabel}
              aria-pressed={isSelected(row.filter)}
              title={`${row.label}: ${formatCredits(row.credits, row.unmeasuredSessions)} AI credits across ${row.runs} runs`}
              onclick={() => select(row.filter)}
            >
              <span class="contribution-label" title={row.label}>{row.label}</span>
              <span class="contribution-track" aria-hidden="true">
                <span
                  class="contribution-fill"
                  class:partial={row.unmeasuredSessions === null || row.unmeasuredSessions > 0}
                  style:width={`${row.ratio * 100}%`}
                ></span>
              </span>
              <span class="contribution-value" data-numeric>
                <span>{formatCreditsCompact(row.credits, row.unmeasuredSessions)}</span>
                <small>{`${row.runs} ${row.runs === 1 ? 'run' : 'runs'}`}</small>
              </span>
            </button>
          {/each}
        </div>
      {/if}
      <footer class="panel-foot muted">
        <span>1 AI credit ≈ $0.01 USD · exact values are available in Table</span>
        <span>{`${contributions.length} ${contributions.length === 1 ? 'group' : 'groups'}`}</span>
      </footer>
    </section>

    <div class="side-column">
      <section class="sheet coverage" aria-labelledby={`${uid}-coverage`}>
        <header class="panel-head">
          <div>
            <h2 id={`${uid}-coverage`}>Measured coverage</h2>
            <p class="muted">Runs with reported usage</p>
          </div>
          <strong class="coverage-ratio" data-numeric>{`${summary.totals.measuredRuns}/${summary.totals.runs}`}</strong>
        </header>
        <div class="coverage-body">
          <div
            class="coverage-bar"
            role="img"
            aria-label={coverageLabel}
          >
            <span class="coverage-measured" style:width={`${measurementRatio(coverage.fullyMeasured, summary.totals.runs) * 100}%`}></span>
            <span class="coverage-partial" style:width={`${measurementRatio(coverage.partlyMeasured, summary.totals.runs) * 100}%`}></span>
            <span class="coverage-unmeasured" style:width={`${measurementRatio(coverage.notMeasured, summary.totals.runs) * 100}%`}></span>
          </div>
          <dl class="coverage-legend">
            <div><dt>Fully measured</dt><dd>{coverage.fullyMeasured}</dd></div>
            <div><dt>Partly measured</dt><dd>{coverage.partlyMeasured}</dd></div>
            <div><dt>Not measured</dt><dd>{coverage.notMeasured}</dd></div>
          </dl>
        </div>
      </section>

      <section class="sheet stages" aria-labelledby={`${uid}-stages`}>
        <header class="panel-head">
          <div>
            <h2 id={`${uid}-stages`}>Stages</h2>
            <p class="muted">Memberships can overlap</p>
          </div>
          <span class="muted panel-total" data-numeric>{`${summary.totals.sessions} unique ${summary.totals.sessions === 1 ? 'session' : 'sessions'}`}</span>
        </header>
        {#if summary.stages.length === 0}
          <p class="empty compact-empty">No stage sessions recorded in this period.</p>
        {:else}
          <div class="stage-chart" role="group" aria-label="Stage mix chart">
            {#each summary.stages as stage (stage.stage)}
              {@const label = stageNames[stage.stage] ?? stage.stage}
              {@const ratio = boundedRatio(stage.sessions, summary.totals.sessions)}
              <button
                type="button"
                class="stage-row"
                class:selected={isSelected({ stage: stage.stage })}
                aria-label={`Drill into stage ${label}`}
                aria-pressed={isSelected({ stage: stage.stage })}
                onclick={() => select({ stage: stage.stage })}
              >
                <span class="stage-label">{label}</span>
                <span class="stage-track" aria-hidden="true"><span style:width={`${ratio * 100}%`}></span></span>
                <span class="stage-count" data-numeric>{stage.sessions}<small>{`${Math.round(ratio * 100)}%`}</small></span>
              </button>
            {/each}
          </div>
        {/if}
      </section>
    </div>
  </div>

  <div class="breakdown-grid">
    <section class="sheet cost-distribution" aria-labelledby={`${uid}-buckets`}>
      <header class="panel-head">
        <div>
          <h2 id={`${uid}-buckets`}>AI credits per run</h2>
          <p class="muted">Runs grouped by known lower bound</p>
        </div>
      </header>
      <div class="cost-chart" role="group" aria-label="AI credits per run distribution">
        {#each summary.costBuckets as bucket (bucket.id)}
          {@const filterValue = { bucket: bucket.id }}
          <button
            type="button"
            class="cost-column"
            class:selected={isSelected(filterValue)}
            aria-label={`Drill into ${bucket.label}`}
            aria-pressed={isSelected(filterValue)}
            title={`${bucket.label}: ${bucket.runs} runs, ${formatCredits(bucket.credits, bucket.runs > 0 ? null : 0)} AI credits`}
            onclick={() => select(filterValue)}
          >
            <span class="cost-value" data-numeric>{bucket.runs}</span>
            <span class="cost-column-track" aria-hidden="true">
              <span style:height={`${boundedRatio(bucket.runs, maxBucketRuns) * 100}%`}></span>
            </span>
            <span class="cost-label">{bucket.label}</span>
            <small data-numeric>{formatCreditsCompact(bucket.credits, bucket.runs > 0 ? null : 0)}</small>
          </button>
        {/each}
      </div>
      <footer class="panel-foot muted"><span>Unmeasured runs are excluded; partly measured runs use their known lower bound.</span></footer>
    </section>

    <section class="sheet matrix-sheet" aria-labelledby={`${uid}-matrix`}>
      <header class="panel-head">
        <div>
          <h2 id={`${uid}-matrix`}>Models by stage</h2>
          <p class="muted">Select a cell to combine both filters.</p>
        </div>
      </header>
      {#if summary.modelStages.length === 0}
        <p class="empty compact-empty">No model and stage sessions recorded in this period.</p>
      {:else}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-wrap matrix-wrap" tabindex="0" role="region" aria-label="Models by stage table"
          use:keyboardScroll>
          <table class="matrix" data-numeric>
            <thead>
              <tr><th scope="col">Model</th>{#each matrixStages as stage (stage)}<th scope="col">{stageNames[stage] ?? stage}</th>{/each}</tr>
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
                          class={`matrix-cell ${matrixTone(row.credits)}`}
                          class:selected={isSelected({ model, stage })}
                          aria-label={`Drill into ${model}, ${label}`}
                          aria-pressed={isSelected({ model, stage })}
                          title={`${model}, ${label}: ${formatCredits(row.credits, row.unmeasuredSessions)} AI credits across ${row.runs} runs`}
                          onclick={() => select({ model, stage })}
                        >{formatCreditsCompact(row.credits, row.unmeasuredSessions)}</button>
                      {:else}
                        <span class="matrix-empty" aria-label={`No ${label} sessions for ${model}`}>—</span>
                      {/if}
                    </td>
                  {/each}
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>
  </div>
</div>

<style>
  .analytics { container-type: inline-size; display: grid; gap: var(--space-4); min-inline-size: 0; }
  .summary-sheet { overflow: hidden; }
  .metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); margin: 0; }
  .metrics > div { min-inline-size: 0; padding: var(--space-4); border-block-end: 1px solid var(--line); border-inline-end: 1px solid var(--line); }
  .metrics > div:last-child { grid-column: 1 / -1; border-inline-end: 0; }
  .metrics dt { color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .metrics dd { margin: var(--space-1) 0 0; color: var(--ink); font-size: var(--text-figure); font-weight: 720; letter-spacing: -.025em; line-height: 1.1; overflow-wrap: anywhere; }
  .metrics dd + span, .metrics dd + .metric-meter + span { display: block; margin-block-start: var(--space-1); color: var(--muted); font-size: var(--text-label); }
  .metric-meter { block-size: 3px; margin-block-start: var(--space-2); overflow: hidden; background: var(--quiet); }
  .metric-meter span { display: block; block-size: 100%; background: var(--action); }
  .summary-copy { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-5); padding: var(--space-3) var(--space-4); }
  .summary-copy p { margin: 0; }
  .summary-line { color: var(--ink); font-weight: 650; }
  .summary-copy .note { flex-basis: 100%; font-size: var(--text-label); }
  .empty-inline { color: var(--muted); }

  .analytics-grid, .breakdown-grid, .side-column { display: grid; gap: var(--space-4); min-inline-size: 0; }
  .sheet { overflow: hidden; }
  .contribution, .coverage, .stages, .cost-distribution, .matrix-sheet { min-inline-size: 0; }
  .panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); min-block-size: 42px; padding: var(--space-3) var(--space-4); border-block-end: 1px solid var(--line); }
  .panel-head h2 { margin: 0; font-size: var(--text-section); line-height: 1.35; }
  .panel-head p { margin: 1px 0 0; font-size: var(--text-label); }
  .panel-controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .segmented { display: inline-flex; padding: 2px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); }
  .segmented button { min-block-size: var(--target); padding: 0 var(--space-2); border: 0; background: transparent; color: var(--muted); font-size: var(--text-label); }
  .segmented button[aria-pressed='true'] { border: 1px solid var(--line); background: var(--surface); color: var(--action-hover); }
  .view-toggle { min-block-size: var(--target); padding: 0 var(--space-2); font-size: var(--text-label); }
  .axis-note, .panel-foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--space-2) var(--space-4); font-size: var(--text-label); }
  .axis-note { padding: var(--space-3) var(--space-4) var(--space-2); color: var(--muted); }
  .contribution-chart { padding: 0 var(--space-4) var(--space-3); }
  .contribution-row {
    display: grid;
    grid-template-columns: minmax(72px, 8rem) minmax(72px, 1fr) minmax(74px, auto);
    align-items: center;
    gap: var(--space-3);
    inline-size: 100%;
    min-block-size: 44px;
    padding: var(--space-2) 0;
    border: 0;
    border-block-end: 1px solid color-mix(in srgb, var(--line) 58%, transparent);
    border-radius: 0;
    background: transparent;
    text-align: start;
  }
  .contribution-row:last-child { border-block-end: 0; }
  .contribution-row:hover { background: var(--quiet); }
  .contribution-row.selected, .stage-row.selected, .cost-column.selected, .matrix-cell.selected { outline: 1px solid var(--action); outline-offset: -1px; background-color: var(--selection); }
  .contribution-row.selected:focus-visible,
  .stage-row.selected:focus-visible,
  .cost-column.selected:focus-visible,
  .matrix-cell.selected:focus-visible {
    position: relative;
    z-index: 1;
    outline: 2px solid var(--link, #2456a5);
    outline-offset: 2px;
  }
  .contribution-label { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 650; }
  .contribution-track, .stage-track { display: block; block-size: 18px; overflow: hidden; background: var(--quiet); }
  .contribution-fill, .stage-track > span { display: block; block-size: 100%; min-inline-size: 0; background: var(--chart-1); transform-origin: left; animation: sf-insights-grow 420ms cubic-bezier(.22, 1, .36, 1) both; }
  .contribution-fill.partial { background: repeating-linear-gradient(135deg, var(--chart-3), var(--chart-3) 5px, color-mix(in srgb, var(--chart-3) 55%, var(--surface)) 5px, color-mix(in srgb, var(--chart-3) 55%, var(--surface)) 8px); }
  .contribution-value { text-align: end; font-weight: 650; white-space: nowrap; }
  .contribution-value small, .stage-count small { display: block; color: var(--muted); font-size: var(--text-label); font-weight: 450; }
  .panel-foot { padding: var(--space-3) var(--space-4); border-block-start: 1px solid var(--line); }

  .coverage-ratio { font-size: var(--text-title); font-variant-numeric: tabular-nums; }
  .coverage-body { padding: var(--space-4); }
  .coverage-bar { display: flex; block-size: 20px; overflow: hidden; background: var(--quiet); }
  .coverage-measured { background: var(--chart-1); }
  .coverage-partial { background: repeating-linear-gradient(135deg, var(--chart-3), var(--chart-3) 5px, color-mix(in srgb, var(--chart-3) 55%, var(--surface)) 5px, color-mix(in srgb, var(--chart-3) 55%, var(--surface)) 8px); }
  .coverage-unmeasured { background: var(--line); }
  .coverage-legend { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-3); margin: var(--space-3) 0 0; }
  .coverage-legend div { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-2); }
  .coverage-legend dt { color: var(--muted); font-size: var(--text-label); }
  .coverage-legend dd { margin: 0; font-weight: 650; font-variant-numeric: tabular-nums; }
  .panel-total { font-size: var(--text-label); }
  .stage-chart { padding: var(--space-2) var(--space-4); }
  .stage-row { display: grid; grid-template-columns: minmax(90px, 7rem) minmax(64px, 1fr) 42px; align-items: center; gap: var(--space-3); inline-size: 100%; min-block-size: 38px; padding: var(--space-2) 0; border: 0; border-block-end: 1px solid color-mix(in srgb, var(--line) 58%, transparent); border-radius: 0; background: transparent; text-align: start; }
  .stage-row:last-child { border-block-end: 0; }
  .stage-row:hover { background: var(--quiet); }
  .stage-label { overflow-wrap: anywhere; font-weight: 600; }
  .stage-track { block-size: 14px; }
  .stage-track > span { background: var(--chart-2); }
  .stage-count { text-align: end; font-weight: 650; }

  .cost-chart { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-2); min-block-size: 190px; padding: var(--space-4); }
  .cost-column { display: grid; grid-template-rows: 18px 82px auto auto; justify-items: center; gap: var(--space-1); min-inline-size: 0; min-block-size: 150px; padding: var(--space-2) var(--space-1); border: 1px solid transparent; background: transparent; }
  .cost-column:hover { border-color: var(--line); background: var(--quiet); }
  .cost-value { font-weight: 650; }
  .cost-column-track { display: flex; align-items: end; justify-content: center; inline-size: 100%; block-size: 82px; border-block-end: 1px solid var(--line); }
  .cost-column-track > span { inline-size: min(42px, 72%); min-block-size: 3px; background: var(--chart-1); }
  .cost-label { color: var(--ink); font-size: var(--text-label); line-height: 1.3; text-align: center; overflow-wrap: anywhere; }
  .cost-column small { color: var(--muted); font-size: var(--text-label); }

  .table-wrap { inline-size: 100%; overflow-x: auto; }
  .matrix-wrap { overflow: auto; }
  table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .table-wrap table { min-inline-size: 580px; }
  th, td { padding: var(--space-2) var(--space-3); border-block-start: 1px solid var(--line); }
  thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .row-action { min-block-size: var(--target); padding: 0; border: 0; background: transparent; color: var(--link); text-align: start; text-decoration: underline; text-underline-offset: .18em; }
  .row-action:hover { color: var(--action-hover); text-decoration-thickness: 2px; }
  .matrix { min-inline-size: 650px; table-layout: fixed; font-size: var(--text-label); }
  .matrix th:first-child { inline-size: 9rem; text-align: start; overflow-wrap: anywhere; }
  .matrix th, .matrix td { padding: var(--space-2); text-align: center; }
  .matrix thead th:first-child, .matrix tbody th { text-align: start; }
  .matrix-cell { inline-size: 100%; min-block-size: 32px; padding: var(--space-1); border-color: transparent; font-size: var(--text-label); font-variant-numeric: tabular-nums; }
  .matrix-cell.high { background: var(--chart-1); color: var(--surface); }
  .matrix-cell.medium { background: color-mix(in srgb, var(--chart-1) 52%, var(--surface)); color: var(--ink); }
  .matrix-cell.low { background: color-mix(in srgb, var(--chart-1) 24%, var(--surface)); color: var(--ink); }
  .matrix-cell.zero { background: var(--quiet); color: var(--muted); }
  .matrix-cell.unmeasured { border-color: var(--stroke); border-style: dashed; background: var(--surface); color: var(--muted); }
  .matrix-empty { color: var(--muted); }
  .empty { margin: 0; padding: var(--space-5); color: var(--muted); }
  .compact-empty { padding-block: var(--space-4); }

  @container (min-width: 700px) {
    .metrics { grid-template-columns: repeat(5, minmax(0, 1fr)); }
    .metrics > div { border-block-end: 0; }
    .metrics > div:last-child { grid-column: auto; border-inline-end: 0; }
  }
  @container (min-width: 760px) {
    .analytics-grid { grid-template-columns: minmax(0, 1.6fr) minmax(250px, .8fr); align-items: stretch; }
    .breakdown-grid { grid-template-columns: minmax(0, .85fr) minmax(0, 1.15fr); align-items: stretch; }
    .side-column { grid-template-rows: auto 1fr; }
  }
  @container (max-width: 420px) {
    .metrics { grid-template-columns: 1fr 1fr; }
    .panel-head { align-items: flex-start; }
    .panel-controls { inline-size: 100%; justify-content: space-between; }
    .segmented { flex: 1 1 auto; }
    .segmented button { flex: 0 1 auto; white-space: nowrap; }
    .contribution-row { grid-template-columns: minmax(74px, 7rem) minmax(48px, 1fr) 70px; gap: var(--space-2); }
    .stage-row { grid-template-columns: minmax(80px, 1fr) minmax(40px, .8fr) 40px; gap: var(--space-2); }
    .cost-chart { gap: 0; padding-inline: var(--space-2); }
    .cost-column { padding-inline: 2px; }
  }
  @keyframes sf-insights-grow {
    from { opacity: .55; transform: scaleX(.08); }
    to { opacity: 1; transform: scaleX(1); }
  }
  @media (prefers-reduced-motion: reduce) {
    .contribution-fill, .stage-track > span { animation: none; }
  }
</style>
