<script lang="ts">
  import { tick } from 'svelte';
  import type { CostBucketId } from '../../shared/analytics.js';
  import { trackAction } from '../telemetry/actions.js';
  import {
    formatCredits,
    formatCreditsCompact,
    formatValue,
    outcomeTone,
    runtimeNames,
    stageColors,
    stageNames,
    type InsightsFilter,
    type InsightsRun,
    type InsightsSummary,
  } from './insights-view.js';

  let {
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
    onClose,
    onSelectFilter,
    onLoadMore,
    onRetry,
    onRefreshSnapshot,
  }: {
    open: boolean;
    summary: InsightsSummary;
    filter: InsightsFilter;
    items: readonly InsightsRun[];
    nextCursor: string | null;
    loading: boolean;
    error: string;
    stale: boolean;
    hasPage: boolean;
    highlightRunId: string | null;
    onClose: () => void;
    onSelectFilter: (next: InsightsFilter) => void | Promise<void>;
    onLoadMore: () => void;
    onRetry: () => void;
    onRefreshSnapshot: () => void;
  } = $props();

  const uid = $props.id();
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

  const selectedBucket = $derived(summary.costBuckets.find((b) => b.id === filter.bucket)?.label ?? null);
  const breakdown = $derived(
    filter.bucket
      ? []
      : summary.modelStages.filter((row) =>
        (filter.model === undefined || row.model === filter.model) &&
        (filter.stage === undefined || row.stage === filter.stage)),
  );
  const orderedItems = $derived.by(() => {
    if (!highlightRunId) return items;
    const hit = items.find((r) => r.runId === highlightRunId);
    if (!hit) return items;
    return [hit, ...items.filter((r) => r.runId !== highlightRunId)];
  });
  const maxItemCredits = $derived(Math.max(1, ...orderedItems.map((r) => r.credits ?? 0)));
  const totalLoadedCredits = $derived(
    orderedItems.reduce<number | null>((sum, r) => r.credits === null ? sum : (sum ?? 0) + r.credits, null),
  );
  const totalLoadedUnmeasured = $derived(orderedItems.reduce((sum, r) => sum + r.unmeasuredSessions, 0));

  function stageLabel(stage: string): string {
    return stageNames[stage] ?? stage;
  }

  function changeDimension(dimension: keyof InsightsFilter, event: Event) {
    const selected = (event.currentTarget as HTMLSelectElement).value;
    const next: InsightsFilter = { ...filter };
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

  async function removeDimension(dimension: keyof InsightsFilter | 'time'): Promise<void> {
    const next: InsightsFilter = { ...filter };
    if (dimension === 'time') {
      delete next.from;
      delete next.to;
      delete next.timeLabel;
    } else {
      delete next[dimension];
    }
    void trackAction('ui.action.insights.filter_change', {
      'ui.component': 'InsightsRunsDrawer',
      'operation.name': `remove_${String(dimension)}`,
    }, () => onSelectFilter(next));
    await tick();
    const target = dimension === 'model' ? modelFilter : dimension === 'stage' ? stageFilter : dimension === 'bucket' ? bucketFilter : clearButton;
    target?.focus();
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
</script>

{#if open}
  <aside class="drawer" aria-labelledby={`${uid}-runs`} aria-busy={loading}>
    <header class="drawer-head">
      <div class="drawer-title">
        <h2 id={`${uid}-runs`}>Matching runs{#if hasPage} ({orderedItems.length}{nextCursor ? '+' : ''}){/if}</h2>
        <p class="muted" data-numeric>
          {`Filters: ${filter.model ?? 'All models'} · ${filter.stage ? stageLabel(filter.stage) : 'All stages'} · ${selectedBucket ?? 'All costs'}`}
          {#if filter.timeLabel} · {filter.timeLabel}{/if}
          {#if filter.workMode} · {runtimeNames[filter.workMode]}{/if}
          {#if filter.state} · {outcomeTone(filter.state).label}{/if}
        </p>
      </div>
      <div class="head-right">
        {#if hasPage && totalLoadedCredits !== null}
          <span class="loaded-total" data-numeric>{formatCreditsCompact(totalLoadedCredits, totalLoadedUnmeasured)} cr</span>
        {/if}
        <button type="button" class="quiet-action" onclick={onClose}>Close</button>
      </div>
    </header>

    <div class="drawer-controls">
      <div class="chips-bar">
        <div class="active-filters" role="group" aria-label="Active run filters">
          {#if filter.timeLabel}
            <button type="button" class="filter-chip" aria-label={`Remove time filter ${filter.timeLabel}`}
              onclick={() => void removeDimension('time')}><span>Time: {filter.timeLabel}</span><span aria-hidden="true">Remove</span></button>
          {/if}
          {#if filter.model}
            <button type="button" class="filter-chip" aria-label={`Remove model filter ${filter.model}`}
              onclick={() => void removeDimension('model')}><span>Model: {filter.model}</span><span aria-hidden="true">Remove</span></button>
          {/if}
          {#if filter.stage}
            <button type="button" class="filter-chip" aria-label={`Remove stage filter ${stageLabel(filter.stage)}`}
              onclick={() => void removeDimension('stage')}><span>Stage: {stageLabel(filter.stage)}</span><span aria-hidden="true">Remove</span></button>
          {/if}
          {#if filter.bucket && selectedBucket}
            <button type="button" class="filter-chip" aria-label={`Remove cost filter ${selectedBucket}`}
              onclick={() => void removeDimension('bucket')}><span>Cost: {selectedBucket}</span><span aria-hidden="true">Remove</span></button>
          {/if}
          {#if filter.workMode}
            <button type="button" class="filter-chip" aria-label={`Remove runtime filter ${runtimeNames[filter.workMode]}`}
              onclick={() => void removeDimension('workMode')}><span>Runtime: {runtimeNames[filter.workMode]}</span><span aria-hidden="true">Remove</span></button>
          {/if}
          {#if filter.state}
            <button type="button" class="filter-chip" aria-label={`Remove outcome filter ${outcomeTone(filter.state).label}`}
              onclick={() => void removeDimension('state')}><span>Outcome: {outcomeTone(filter.state).label}</span><span aria-hidden="true">Remove</span></button>
          {/if}
        </div>
        <button type="button" class="quiet-action" bind:this={clearButton}
          onclick={() => void trackAction('ui.action.insights.filter_change', { 'ui.component': 'InsightsRunsDrawer', 'operation.name': 'clear' }, () => onSelectFilter({}))}>Clear filters</button>
      </div>

      <div class="filter-rail">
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

    <div class="drawer-scroll">
      {#if filter.model || filter.stage}
        {#if filter.bucket}
          <p class="breakdown-note muted">The model-by-stage breakdown is unavailable with a cost bucket filter. Clear the cost bucket to see it.</p>
        {:else}
          <section class="breakdown" aria-labelledby={`${uid}-breakdown`}>
            <div class="subsection-head">
              <h3 id={`${uid}-breakdown`}>Selected model and stage breakdown</h3>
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
                            onclick={() => void trackAction('ui.action.insights.filter_change', { 'ui.component': 'InsightsRunsDrawer', 'operation.name': 'breakdown' }, () => onSelectFilter({ model: row.model, stage: row.stage }))}>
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
          <ul class="run-list">
            {#each orderedItems as run (run.runId)}
              {@const tone = outcomeTone(run.state)}
              {@const highlighted = highlightRunId === run.runId}
              <li class="run-row" class:highlighted>
                <div class="run-row-top">
                  <a class="run-link" href={`/runs/${encodeURIComponent(run.runId)}`}>{run.title || run.workItemKey}</a>
                  <strong class="run-credits" data-numeric>{formatCredits(run.credits, run.unmeasuredSessions)}</strong>
                </div>
                <div class="run-row-meta">
                  <span class={`state-pill pill-${tone.pill}`}>{run.state}</span>
                  <span>{run.repoName}</span>
                  {#if run.workMode}<span>{runtimeNames[run.workMode]}</span>{/if}
                  <span data-numeric>{run.unmeasuredSessions} unmeasured</span>
                </div>
                {#if run.stageCredits && run.stageCredits.length > 0 && (run.credits ?? 0) > 0}
                  <div class="stage-bar" aria-hidden="true">
                    {#each run.stageCredits as seg (seg.stage)}
                      {@const pct = ((seg.credits ?? 0) / maxItemCredits) * 100}
                      {#if pct > 0}
                        <span style:width={`${pct}%`} style:background={stageColors[seg.stage] ?? '#5a6a8a'}
                          title={`${stageLabel(seg.stage)}: ${formatCredits(seg.credits, seg.unmeasuredSessions)} AI credits`}></span>
                      {/if}
                    {/each}
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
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
      </footer>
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
    box-shadow: -4px 4px 18px rgba(36, 41, 73, 0.08);
    overflow: hidden;
  }
  @media (min-width: 860px) {
    .drawer {
      position: sticky;
      inset-block-start: var(--space-3);
      max-block-size: calc(100vh - 76px);
    }
  }
  .drawer-head {
    display: flex;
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
  .head-right { display: flex; align-items: center; gap: var(--space-2); flex: none; }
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
    border-radius: 99px;
    background: var(--selection);
    color: var(--action-hover);
    font-size: var(--text-label);
  }
  .filter-chip span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .filter-chip span:last-child { font-weight: 450; text-decoration: underline; text-underline-offset: .16em; }
  .filter-rail { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-2); }
  .filter-field { display: grid; gap: 3px; min-inline-size: 0; }
  .filter-field label { color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .filter-field select { inline-size: 100%; min-inline-size: 0; }
  .drawer-scroll { flex: 1; overflow-y: auto; min-block-size: 0; }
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
  .run-list { list-style: none; margin: 0; padding: 0; }
  .run-row { display: grid; gap: 5px; padding: var(--space-3) var(--space-4); border-block-end: 1px solid var(--line); }
  .run-row:hover { background: var(--quiet); }
  .run-row.highlighted { background: var(--selection); }
  .run-row-top { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-3); }
  .run-link { font-weight: 700; color: var(--link); text-decoration: none; overflow-wrap: anywhere; }
  .run-link:hover { text-decoration: underline; }
  .run-credits { white-space: nowrap; font-size: var(--text-body); }
  .run-row-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; font-size: var(--text-label); color: var(--muted); }
  .state-pill { display: inline-flex; padding: 1px 6px; border-radius: var(--radius); font-size: var(--text-label); font-weight: 650; }
  .pill-green { background: var(--green-fill); color: var(--green-ink); }
  .pill-blue { background: var(--blue-fill); color: var(--blue-ink); }
  .pill-slate { background: var(--slate-fill); color: var(--slate-ink); }
  .pill-amber { background: var(--amber-fill); color: var(--amber-ink); }
  .pill-red { background: var(--red-fill); color: var(--red-ink); }
  .stage-bar { display: flex; block-size: 6px; border-radius: 2px; overflow: hidden; background: var(--quiet); gap: 1px; }
  .drawer-foot { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-3) var(--space-4); border-block-start: 1px solid var(--line); background: var(--surface); }
  .drawer-foot button[aria-disabled='true'] { color: var(--muted); background: var(--quiet); cursor: not-allowed; }
  @media (max-width: 520px) {
    .filter-rail { grid-template-columns: 1fr; }
  }
</style>
