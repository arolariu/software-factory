<script lang="ts">
  import { tick } from 'svelte';
  import { modelProvider, type CostBucketId } from '../../../../shared/slices/insights/analytics.js';
  import type { InsightsDto, InsightsRunDto } from '../../../../shared/slices/insights/schemas.js';
  import PaneDivider from '../../../shell/layout/PaneDivider.svelte';
  import { keyboardScroll } from '../../../shell/ui/keys.js';
  import { triggerDownload } from '../../../shell/ui/download.js';
  import { exportCoverage, runsToCsv } from '../export-data.js';
  import { plural } from '../../../shell/queue/scope-sync.js';
  import { trackAction } from '../../../shell/telemetry/actions.js';
  import { INSIGHTS_DRAWER_INITIAL_HEIGHT_PX, RUNTIME_DISPLAY_NAMES, STAGE_DISPLAY_NAMES } from '../constants.js';
  import RunComparison from './RunComparison.svelte';
  import {
    formatCredits,
    formatCreditsCompact,
    formatValue,
    outcomeTone,
    withoutFilter,
    type filterChips,
    type FilterDimension,
    type InsightsFilter,
  } from '../model.js';

  let {
    queryRevision,
    open,
    summary,
    filter,
    items,
    nextCursor,
    loading,
    error,
    stale,
    hasPage,
    highlightRunId,
    remember,
    chips,
    onClose,
    onSelectFilter,
    onLoadMore,
    onRetry,
    onRefreshSnapshot,
  }: {
    queryRevision: number;
    open: boolean;
    summary: InsightsDto;
    filter: InsightsFilter;
    items: readonly InsightsRunDto[];
    nextCursor: string | null;
    loading: boolean;
    error: string;
    stale: boolean;
    hasPage: boolean;
    highlightRunId: string | null;
    remember: (link: HTMLAnchorElement) => { destroy(): void };
    chips: ReturnType<typeof filterChips>;
    onClose: () => void;
    onSelectFilter: (next: InsightsFilter) => void | Promise<void>;
    onLoadMore: () => void;
    onRetry: () => void;
    onRefreshSnapshot: () => void;
  } = $props();

  const uid = $props.id();
  let folded = $state(false);
  let height = $state<number>(INSIGHTS_DRAWER_INITIAL_HEIGHT_PX);
  let viewport = $state(720);
  let expandedRun = $state<string | null>(null);
  let compared = $state.raw<string[]>([]);
  const left = $derived(items.find((run) => run.runId === compared[0]));
  const right = $derived(items.find((run) => run.runId === compared[1]));
  $effect.pre(() => {
    void queryRevision;
    void stale;
    compared = [];
  });

  function toggleComparison(id: string) {
    if (compared.includes(id)) compared = compared.filter((other) => other !== id);
    else if (compared.length < 2) compared = [...compared, id];
  }
  let staleRefresh = $state<HTMLButtonElement>();
  let loadMoreButton = $state<HTMLButtonElement>();
  let clearButton = $state<HTMLButtonElement>();
  let modelFilter = $state<HTMLSelectElement>();
  let stageFilter = $state<HTMLSelectElement>();
  let bucketFilter = $state<HTMLSelectElement>();
  let moveFocusToStale = false;

  $effect(() => {
    if (stale && staleRefresh && moveFocusToStale) {
      moveFocusToStale = false;
      staleRefresh.focus();
    }
  });

  const breakdown = $derived(summary.modelStages.filter((row) =>
    (filter.provider === undefined || modelProvider(row.model) === filter.provider) &&
    (filter.model === undefined || row.model === filter.model) &&
    (filter.stage === undefined || row.stage === filter.stage)));
  const orderedItems = $derived.by(() => {
    if (!highlightRunId) return items;
    const hit = items.find((r) => r.runId === highlightRunId);
    if (!hit) return items;
    return [hit, ...items.filter((r) => r.runId !== highlightRunId)];
  });
  const totalLoadedCredits = $derived(
    orderedItems.reduce<number | null>((sum, r) => r.selection?.credits == null ? sum : (sum ?? 0) + r.selection.credits, null),
  );
  const totalLoadedUnmeasured = $derived(orderedItems.reduce((sum, r) => sum + (r.selection?.unmeasuredSessions ?? 0), 0));

  function stageLabel(stage: string): string {
    return STAGE_DISPLAY_NAMES[stage] ?? stage;
  }

  function changeDimension(dimension: Exclude<keyof InsightsFilter, 'provider'>, event: Event) {
    const selected = (event.currentTarget as HTMLSelectElement).value;
    const next: InsightsFilter = { ...filter };
    if (dimension === 'model' && selected) delete next.provider;
    if (selected === '') {
      delete next[dimension];
    } else if (dimension === 'bucket') {
      next.bucket = selected as CostBucketId;
    } else {
      next[dimension] = selected;
    }
    void trackAction('ui.action.insights.filter_change', {
      'ui.component': 'InsightsRunsDrawer',
      'operation.name': String(dimension),
    }, () => onSelectFilter(next));
  }

  async function removeDimension(dimension: FilterDimension): Promise<void> {
    const next = withoutFilter(filter, dimension);
    void trackAction('ui.action.insights.filter_change', {
      'ui.component': 'InsightsRunsDrawer',
      'operation.name': `remove_${String(dimension)}`,
    }, () => onSelectFilter(next));
    await tick();
    const target = dimension === 'model' ? modelFilter : dimension === 'stage' ? stageFilter : dimension === 'bucket' ? bucketFilter : clearButton;
    target?.focus();
  }

</script>

<svelte:window bind:innerHeight={viewport} />

{#if open}
  <aside class="drawer" class:folded aria-labelledby={`${uid}-runs`} aria-busy={loading}
    style:block-size={folded ? 'auto' : `${height}px`}>
    {#if !folded}
      <PaneDivider storageKey="insights.drawer" label="Resize evidence" axis="y" value={height} initial={INSIGHTS_DRAWER_INITIAL_HEIGHT_PX} min={Math.min(196, viewport / 2)}
        max={Math.floor(viewport * .68)} endPane={`${uid}-grid`} onResize={(size) => { height = size; }} />
    {/if}
    <header class="drawer-head">
      <div class="drawer-title">
        <h2 id={`${uid}-runs`}>Matching runs{#if hasPage}{` (${orderedItems.length}${nextCursor ? '+' : ''})`}{/if}</h2>
        {#if !folded}<p class="muted" data-numeric>
          {chips.length ? `Filters: ${chips.map((chip) => chip.value).join(' · ')}` : 'All runs in range'}
        </p>{/if}
      </div>
      <div class="head-right">
        {#if hasPage && totalLoadedCredits !== null}
          <span class="loaded-total" data-numeric>Selected · loaded rows: {formatCreditsCompact(totalLoadedCredits, totalLoadedUnmeasured)} cr</span>
        {/if}
        <button type="button" aria-expanded={!folded} onclick={() => { folded = !folded; }}>{folded ? 'Expand evidence' : 'Fold evidence'}</button>
        <button type="button" class="quiet-action" onclick={onClose}>Close</button>
      </div>
    </header>

    {#if !folded}
    <div class="drawer-scroll" id={`${uid}-grid`}>
    <div class="drawer-controls">
      <div class="chips-bar">
        <div class="active-filters" role="group" aria-label="Active run filters">
          {#each chips as chip (chip.dimension)}
            <button type="button" class="filter-chip" aria-label={`Remove ${chip.label.toLowerCase()} filter ${chip.value}`}
              onclick={() => void removeDimension(chip.dimension)}>
              <span>{`${chip.label}: ${chip.value}`}</span><span aria-hidden="true">Remove</span>
            </button>
          {/each}
        </div>
        <button type="button" class="quiet-action" bind:this={clearButton}
          onclick={() => void trackAction('ui.action.insights.filter_change', { 'ui.component': 'InsightsRunsDrawer', 'operation.name': 'clear' }, () => onSelectFilter({}))}>Clear filters</button>
      </div>

      <div class="filter-rail">
        <div class="filter-field">
          <label for={`${uid}-runtime`}>Filter runtime</label>
          <select id={`${uid}-runtime`} value={filter.workMode ?? ''} onchange={(event) => changeDimension('workMode', event)}>
            <option value="">All runtimes</option>
            {#each Object.entries(RUNTIME_DISPLAY_NAMES) as [mode, name]}<option value={mode}>{name}</option>{/each}
          </select>
        </div>
        <div class="filter-field">
          <label for={`${uid}-model-filter`}>Filter model</label>
          <select id={`${uid}-model-filter`} bind:this={modelFilter} value={filter.model ?? ''} onchange={(event) => changeDimension('model', event)}>
            <option value="">All models</option>
            {#each summary.models as row (row.model)}<option value={row.model}>{row.model}</option>{/each}
          </select>
        </div>
        <div class="filter-field">
          <label for={`${uid}-stage-filter`}>Filter stage</label>
          <select id={`${uid}-stage-filter`} bind:this={stageFilter} value={filter.stage ?? ''} onchange={(event) => changeDimension('stage', event)}>
            <option value="">All stages</option>
            {#each summary.stages as row (row.stage)}<option value={row.stage}>{stageLabel(row.stage)}</option>{/each}
          </select>
        </div>
        <div class="filter-field">
          <label for={`${uid}-bucket-filter`}>Filter cost bucket</label>
          <select id={`${uid}-bucket-filter`} bind:this={bucketFilter} value={filter.bucket ?? ''} onchange={(event) => changeDimension('bucket', event)}>
            <option value="">All costs</option>
            {#each summary.costBuckets as bucket (bucket.id)}<option value={bucket.id}>{bucket.label}</option>{/each}
          </select>
        </div>
      </div>
    </div>

      {#if filter.model || filter.stage || filter.provider}
        {#if filter.bucket}
          <p class="breakdown-note muted">The model-by-stage breakdown is unavailable with a cost bucket filter. Clear the cost bucket to see it.</p>
        {:else}
          <section class="breakdown" aria-labelledby={`${uid}-breakdown`}>
            <div class="subsection-head">
              <h3 id={`${uid}-breakdown`}>Model and stage reference · entire range</h3>
              <span class="muted">{`${breakdown.length} ${breakdown.length === 1 ? 'combination' : 'combinations'}`}</span>
            </div>
            {#if breakdown.length === 0}
              <p class="empty-copy">No matching model and stage sessions.</p>
            {:else}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
              <div class="table-wrap" tabindex="0" role="region" aria-label="Selected model and stage breakdown table" use:keyboardScroll>
                <table data-numeric>
                  <thead>
                    <tr>
                      <th scope="col">Model and stage</th>
                      <th scope="col">Runs</th>
                      <th scope="col">Measured runs</th>
                      <th scope="col">Sessions</th>
                      <th scope="col">AI credits</th>
                      <th scope="col">Average AI credits per measured run</th>
                      <th scope="col">Premium requests</th>
                      <th scope="col">Unmeasured runs</th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each breakdown as row (`${row.model}:${row.stage}`)}
                      <tr>
                        <th scope="row">
                          <button type="button" class="table-action"
                            aria-label={`Show runs for ${row.model}, ${stageLabel(row.stage)}`}
                            onclick={() => void trackAction('ui.action.insights.filter_change', { 'ui.component': 'InsightsRunsDrawer', 'operation.name': 'breakdown' }, () => onSelectFilter({ ...withoutFilter(filter, 'provider'), model: row.model, stage: row.stage }))}>
                            {`${row.model} · ${stageLabel(row.stage)}`}
                          </button>
                        </th>
                        <td>{row.runs}</td>
                        <td>{row.measuredRuns}</td>
                        <td>{row.sessions}</td>
                        <td>{formatCredits(row.credits, row.unmeasuredSessions)}</td>
                        <td>{formatCredits(row.averageCreditsPerRun, row.unmeasuredSessions)}</td>
                        <td>{formatValue(row.premiumRequests)}</td>
                        <td>{row.unmeasuredRuns}</td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
            {/if}
          </section>
        {/if}
      {/if}

      <section class="run-results" aria-label="Run evidence">
        <div class="subsection-head">
          <h3>Run evidence</h3>
          {#if loading}<span class="muted" role="status">Loading runs…</span>{/if}
        </div>
        {#if error}
          <div class="drill-error" role="alert">
            <p>{error}</p>
            {#if stale}
              <button type="button" bind:this={staleRefresh} onclick={onRefreshSnapshot}>Refresh insights</button>
            {:else}
              <button type="button" onclick={() => { clearButton?.focus(); onRetry(); }}>Retry runs</button>
            {/if}
          </div>
        {/if}
        {#if hasPage && orderedItems.length === 0}<p class="empty-copy">No matching runs.</p>{/if}
        {#if orderedItems.length > 0}
          {#if left && right}
            <RunComparison {left} {right} onClear={() => compared = []} />
          {:else}
            <p class="muted" data-numeric>Choose two loaded runs to compare ({compared.length} of 2).</p>
          {/if}
          <details class="credit-scopes">
            <summary>How credit totals overlap</summary>
            <p>Selected uses the current filters. Range includes all work in the reporting period. Whole run includes work outside it.
              For example: 2 selected, 5 in range, 8 whole run. These amounts overlap. Do not add them.</p>
          </details>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard access to scrollable evidence.) -->
          <div class="table-wrap" tabindex="0" role="region" aria-label="Contribution grid" use:keyboardScroll>
          <table class="run-list" data-numeric aria-label="Run contributions">
            <thead><tr>
              <th scope="col">Run</th><th scope="col">Repository</th><th scope="col">Outcome</th>
              <th scope="col">Selected</th><th scope="col">Range</th><th scope="col">Whole run</th><th scope="col">Evidence</th>
            </tr></thead>
            <tbody>
            {#each orderedItems as run (run.runId)}
              {@const tone = outcomeTone(run.state)}
              {@const highlighted = highlightRunId === run.runId}
              <tr class="run-row" class:highlighted>
                <th scope="row"><a class="run-link" use:remember href={`/runs/${encodeURIComponent(run.runId)}`}>{run.title || run.workItemKey}</a></th>
                <td>{run.repoName}</td>
                <td><span class={`state-pill pill-${tone.pill}`}>{tone.label}</span></td>
                <td><strong>{run.selection ? formatCredits(run.selection.credits, run.selection.unmeasuredSessions) : 'Unavailable'}</strong></td>
                <td>{formatCredits(run.credits, run.unmeasuredSessions)}</td>
                <td>{run.wholeRun ? formatCredits(run.wholeRun.credits, run.wholeRun.unmeasuredSessions) : 'Unavailable'}</td>
                <td>
                  <label class="compare">
                    <input type="checkbox" aria-label={`Compare ${run.title || run.workItemKey}`} checked={compared.includes(run.runId)}
                      disabled={compared.length === 2 && !compared.includes(run.runId)} onchange={() => toggleComparison(run.runId)} /> Compare
                  </label>
                  <button type="button" class="quiet-action" aria-expanded={expandedRun === run.runId}
                    onclick={() => { expandedRun = expandedRun === run.runId ? null : run.runId; }}>Breakdown</button>
                </td>
              </tr>
              {#if expandedRun === run.runId}
                <tr><td colspan="7">
                  <div class="run-row-meta">
                    {#if run.workMode}<strong>{RUNTIME_DISPLAY_NAMES[run.workMode]}</strong>{/if}
                    <span>{`${run.unmeasuredSessions} unmeasured in range`}</span>
                    {#each run.selection?.byModelStage ?? [] as seg}
                      <span>{`${seg.model} · ${stageLabel(seg.stage)} · ${plural(seg.sessions, 'session', 'sessions')} · ${formatCredits(seg.credits, seg.unmeasuredSessions)} credits`}</span>
                    {/each}
                  </div>
                </td></tr>
                {/if}
            {/each}
            </tbody>
          </table>
          </div>
        {/if}
      </section>
    </div>

    {#if hasPage}
      <footer class="drawer-foot">
        <button type="button" bind:this={loadMoreButton} aria-disabled={loading || nextCursor === null}
          onclick={() => {
            if (!loading && nextCursor) {
              moveFocusToStale = document.activeElement === loadMoreButton;
              onLoadMore();
            }
          }}>Load more runs</button>
        {#if nextCursor === null}<span class="muted">No more runs.</span>{/if}
        {#if orderedItems.length}
          <div class="exports" role="group" aria-label="Export matching runs">
            {#if nextCursor !== null}<span class="muted" data-numeric>Loaded rows ({orderedItems.length})</span>{/if}
            <button type="button" disabled={loading} onclick={() =>
              triggerDownload('matching-runs.csv', 'text/csv;charset=utf-8', runsToCsv(orderedItems, nextCursor !== null))}>Export CSV</button>
            <button type="button" disabled={loading} onclick={() =>
              triggerDownload('matching-runs.json', 'application/json', JSON.stringify({
                coverage: exportCoverage(nextCursor !== null), range: summary.range, filter, runs: orderedItems,
              }, null, 2))}>Export JSON</button>
          </div>
        {/if}
      </footer>
    {/if}
    {/if}
  </aside>
{/if}

<style>
  .drawer {
    display: flex;
    flex-direction: column;
    min-inline-size: 0;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    box-shadow: 0 -4px 16px rgba(36, 41, 73, 0.1);
    overflow: hidden;
    position: sticky;
    bottom: 0;
    z-index: 2;
  }
  .drawer > :global([role='separator']) { flex: none; }
  .folded .drawer-head { border: none; }
  .drawer-head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-block-end: 1px solid var(--line);
    background: var(--chrome);
  }
  .drawer-title { min-inline-size: 0; }
  .drawer-head h2 { margin: 0; font-size: var(--text-section); line-height: 1.3; }
  .drawer-head p { margin: 2px 0 0; font-size: var(--text-label); overflow-wrap: anywhere; }
  .head-right { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .loaded-total { font-size: var(--text-label); font-weight: 700; color: var(--ink); white-space: nowrap; }
  .drawer-controls {
    display: grid;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
  }
  .chips-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .active-filters { display: flex; flex-wrap: wrap; gap: var(--space-2); min-inline-size: 0; }
  .filter-chip {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-block-size: var(--target);
    max-inline-size: 100%;
    padding: 0 var(--space-2);
    border-color: color-mix(in srgb, var(--action) 48%, var(--line));
    border-radius: var(--radius);
    background: var(--selection);
    color: var(--action-hover);
    font-size: var(--text-label);
  }
  .filter-chip span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .filter-chip span:last-child { font-weight: 450; text-decoration: underline; text-underline-offset: .16em; }
  .filter-rail { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-2); }
  .filter-field { display: grid; gap: 3px; min-inline-size: 0; }
  .filter-field label { color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .filter-field select { inline-size: 100%; min-inline-size: 0; }
  .drawer-scroll { display: flex; flex-direction: column; flex: 1; overflow-y: auto; min-block-size: 0; }
  .drawer-scroll > * { flex: none; }
  .run-results { order: -1; }
  .compare { display: inline-flex; align-items: center; gap: var(--space-1); min-block-size: var(--target); }
  .breakdown { border-block-end: 1px solid var(--line); }
  .breakdown-note { margin: 0; padding: var(--space-3) var(--space-4); border-block-end: 1px solid var(--line); font-size: var(--text-label); }
  .subsection-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); padding: var(--space-2) var(--space-4); background: var(--surface); border-block-end: 1px solid var(--line); }
  .subsection-head h3 { margin: 0; font-size: var(--text-body); font-weight: 700; }
  .table-wrap { inline-size: 100%; overflow-x: auto; }
  table { inline-size: 100%; min-inline-size: 620px; border-collapse: collapse; text-align: left; font-size: var(--text-label); }
  th, td { padding: var(--space-2) var(--space-3); border-block-start: 1px solid var(--line); white-space: nowrap; }
  thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-weight: 650; }
  .table-action { min-block-size: var(--target); padding: 0; border: 0; background: transparent; color: var(--link); text-align: start; text-decoration: underline; text-underline-offset: .18em; }
  .drill-error { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-3) var(--space-4); border-block-end: 1px solid color-mix(in srgb, var(--red-ink) 35%, transparent); background: var(--red-fill); color: var(--red-ink); }
  .drill-error p { margin: 0; }
  .empty-copy { margin: 0; padding: var(--space-4); color: var(--muted); }
  .credit-scopes { padding: var(--space-1) var(--space-4); font-size: var(--text-label); }
  .credit-scopes summary { cursor: pointer; color: var(--link); min-block-size: var(--target); }
  .credit-scopes p { max-inline-size: 70ch; margin: var(--space-2) 0; }
  .run-list :is(td, th) { white-space: normal; overflow-wrap: anywhere; padding-block: 3px; }
  .run-list :is(td, th):nth-child(n+4) { text-align: end; white-space: nowrap; }
  .run-list td[colspan] { background: var(--canvas); }
  .run-row { border-block-end: 1px solid var(--line); }
  .run-row:hover { background: var(--quiet); }
  .run-row.highlighted { background: var(--selection); }
  .run-link { font-weight: 700; color: var(--link); text-decoration: none; overflow-wrap: anywhere; }
  .run-link:hover { text-decoration: underline; }
  .run-row-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; font-size: var(--text-label); color: var(--muted); }
  .state-pill { display: inline-flex; white-space: nowrap; padding: 1px 6px; border-radius: var(--radius); font-size: var(--text-label); font-weight: 650; }
  .pill-green { background: var(--green-fill); color: var(--green-ink); }
  .pill-blue { background: var(--blue-fill); color: var(--blue-ink); }
  .pill-slate { background: var(--slate-fill); color: var(--slate-ink); }
  .pill-amber { background: var(--amber-fill); color: var(--amber-ink); }
  .pill-red { background: var(--red-fill); color: var(--red-ink); }
  .drawer-foot, .exports { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .drawer-foot { padding: var(--space-2) var(--space-4); border-block-start: 1px solid var(--line); background: var(--surface); }
  .exports { margin-inline-start: auto; font-size: var(--text-label); }
  .drawer-foot button[aria-disabled='true'] { color: var(--muted); background: var(--quiet); cursor: not-allowed; }
  @media (max-width: 680px), (max-height: 510px) {
    .filter-rail { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .drawer-head p, .loaded-total { display: none; }
    .drawer:not(.folded) { overflow: auto; }
    .drawer-scroll { overflow: visible; flex: none; }
    .head-right { gap: 0; }
  }
</style>
