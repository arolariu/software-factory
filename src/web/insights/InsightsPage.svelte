<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { CostBucketId } from '../../shared/analytics.js';
  import type { ApiDto } from '../../shared/api/schemas.js';
  import { accessProblem, PortalReadError, problemCode, readPortal, requestVersion } from '../portal-read.js';
  import { timeRangeLabel, timeRanges, type TimeRange } from '../runs/control-room-client.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import Coverage from '../shell/Coverage.svelte';
  import { useShell } from '../shell/context.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import SignedOutPanel from '../shell/SignedOutPanel.svelte';
  import { scopeContextLabel } from '../work/scope-sync.js';
  import InsightsAnalytics from './InsightsAnalytics.svelte';
  import {
    formatCredits,
    formatValue,
    stageNames,
    type InsightsFilter,
    type InsightsRun,
    type InsightsSummary,
  } from './insights-view.js';

  type Snapshot = { summary: InsightsSummary; range: TimeRange; scope: string | null };

  const shell = useShell();
  const uid = $props.id();

  let range = $state<TimeRange>('7d');
  let filter = $state<InsightsFilter | null>(null);
  let drillScope = $state<{ range: TimeRange; scope: string | null } | null>(null);
  let items = $state<InsightsRun[]>([]);
  let nextCursor = $state<string | null>(null);
  let drillLoading = $state(false);
  let drillError = $state('');
  let stale = $state(false);
  let hasPage = $state(false);
  let staleRefresh = $state<HTMLButtonElement>();
  let loadMoreButton = $state<HTMLButtonElement>();
  let clearButton = $state<HTMLButtonElement>();
  let rangeControl = $state<HTMLSelectElement>();
  let modelFilter = $state<HTMLSelectElement>();
  let stageFilter = $state<HTMLSelectElement>();
  let bucketFilter = $state<HTMLSelectElement>();
  let pageElement = $state<HTMLDivElement>();
  let deferredRefresh = $state(false);
  let startingPoll = false;
  let summaryInFlight: number | null = null;
  let drillRevision = 0;
  const drillReads = requestVersion();
  const summaryReads = requestVersion();
  let authEpoch = 0;

  function resetDrill() {
    drillReads.next();
    filter = null;
    drillScope = null;
    items = [];
    nextCursor = null;
    drillLoading = false;
    drillError = '';
    stale = false;
    hasPage = false;
  }

  const loader = createPageLoader<Snapshot>(
    async (signal) => {
      const ticket = summaryReads.next();
      const startedAuthEpoch = authEpoch;
      const startedDrillRevision = drillRevision;
      const selectedRange = range;
      const scope = shell.scope;
      const isPoll = startingPoll;
      if (!isPoll) deferredRefresh = false;
      const params = new URLSearchParams({ range: selectedRange });
      if (scope !== null) params.set('repoId', scope);
      summaryInFlight = ticket;
      const request = new AbortController();
      let timeout: ReturnType<typeof setTimeout>;
      try {
        const summary = await Promise.race([
          readPortal<InsightsSummary>(`/api/insights?${params}`, AbortSignal.any([signal, request.signal])),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              request.abort();
              reject(new Error('Insights request timed out'));
            }, 30_000);
          }),
        ]);
        if (startedAuthEpoch !== authEpoch) throw new PortalReadError('AUTH_REQUIRED', 401);
        if (summaryReads.current(ticket) && selectedRange === range && scope === shell.scope && !signal.aborted) {
          if (isPoll && (filter !== null || pageElement?.contains(document.activeElement))) {
            deferredRefresh = true;
            throw new Error('Refresh deferred while interacting');
          }
          deferredRefresh = false;
          if (!isPoll && drillRevision === startedDrillRevision) resetDrill();
        }
        return { data: { summary, range: selectedRange, scope } };
      } finally {
        clearTimeout(timeout!);
        if (summaryInFlight === ticket) summaryInFlight = null;
      }
    },
    'Insights could not be loaded. Try again.',
    { watchScope: true, onBeforeLoad: () => { if (!startingPoll) resetDrill(); } },
  );
  const summary = $derived(loader.data?.range === range && loader.data.scope === shell.scope ? loader.data.summary : null);
  const context = $derived(`${timeRangeLabel(range)} · ${scopeContextLabel(shell.scope, shell.scopeName,
    summary?.repositories.length ?? 0, (summary?.repositories.length ?? 0) + (summary?.unchecked.length ?? 0))}`);
  const activeDrill = $derived(filter !== null && drillScope?.range === range && drillScope.scope === shell.scope);

  onMount(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible' || loader.signedOut || summaryInFlight !== null) return;
      if (activeDrill || pageElement?.contains(document.activeElement)) {
        deferredRefresh = true;
        return;
      }
      startingPoll = true;
      void loader.load();
      startingPoll = false;
    }, 30_000);
    return () => clearInterval(timer);
  });

  async function loadRuns(selected: InsightsFilter, cursor: string | null = null) {
    const ticket = drillReads.next();
    const selectedRange = range;
    const scope = shell.scope;
    drillLoading = true;
    drillError = '';
    const params = new URLSearchParams({ range: selectedRange });
    if (scope !== null) params.set('repoId', scope);
    if (selected.model !== undefined) params.set('model', selected.model);
    if (selected.stage !== undefined) params.set('stage', selected.stage);
    if (selected.bucket !== undefined) params.set('bucket', selected.bucket);
    if (cursor !== null) params.set('cursor', cursor);
    try {
      const result = await readPortal<ApiDto<'insightsRuns'>>(`/api/insights/runs?${params}`, loader.signal);
      if (!drillReads.current(ticket) || selectedRange !== range || scope !== shell.scope) return;
      items = cursor === null ? result.items : [...items, ...result.items];
      nextCursor = result.nextCursor;
      hasPage = true;
    } catch (error) {
      if (loader.signal.aborted || !drillReads.current(ticket) || selectedRange !== range || scope !== shell.scope) return;
      if (accessProblem(error) === 'AUTH_REQUIRED') {
        authEpoch += 1;
        resetDrill();
        loader.markSignedOut();
      } else if (problemCode(error) === 'SNAPSHOT_CHANGED' || (cursor !== null && problemCode(error) === 'INVALID_REQUEST')) {
        const moveFocus = document.activeElement === loadMoreButton;
        items = [];
        nextCursor = null;
        hasPage = false;
        stale = true;
        drillError = 'The run snapshot changed. Refresh insights to start again.';
        if (moveFocus) {
          await tick();
          if (drillReads.current(ticket)) staleRefresh?.focus();
        }
      } else {
        drillError = 'Runs could not be loaded. Try again.';
      }
    } finally {
      if (drillReads.current(ticket)) drillLoading = false;
    }
  }

  function selectFilter(next: InsightsFilter) {
    drillRevision += 1;
    filter = next;
    drillScope = { range, scope: shell.scope };
    items = [];
    nextCursor = null;
    hasPage = false;
    stale = false;
    void loadRuns(next);
  }

  function changeDimension(dimension: keyof InsightsFilter, event: Event) {
    const selected = (event.currentTarget as HTMLSelectElement).value;
    const next = { ...filter };
    if (selected === '') delete next[dimension];
    else if (dimension === 'bucket') next.bucket = selected as CostBucketId;
    else next[dimension] = selected;
    selectFilter(next);
  }

  function onRangeChange(event: Event) {
    range = (event.currentTarget as HTMLSelectElement).value as TimeRange;
    void loader.load();
  }

  function stageLabel(stage: string): string {
    return stageNames[stage] ?? stage;
  }

  async function removeDimension(dimension: keyof InsightsFilter): Promise<void> {
    const next = { ...filter };
    delete next[dimension];
    selectFilter(next);
    await tick();
    const target = dimension === 'model' ? modelFilter : dimension === 'stage' ? stageFilter : bucketFilter;
    target?.focus();
  }

  async function refreshSnapshot(): Promise<void> {
    const moveFocus = document.activeElement === staleRefresh;
    void loader.load();
    if (moveFocus) {
      await tick();
      rangeControl?.focus();
    }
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

<div class="insights-page" bind:this={pageElement}>
  <PageHeader title="Insights" {context}>
    {#snippet controls()}
      <label class="sr-only" for={`${uid}-range`}>Date range</label>
      <select id={`${uid}-range`} bind:this={rangeControl} value={range} onchange={onRangeChange}>
        {#each timeRanges as option (option.id)}<option value={option.id}>{option.label}</option>{/each}
      </select>
    {/snippet}
    {#snippet actions()}
      <button type="button" onclick={() => void loader.load()} disabled={loader.loading}>Refresh</button>
    {/snippet}
  </PageHeader>

  {#if loader.signedOut}
    <SignedOutPanel heading="Sign in to view factory insights" detail="Sign in with GitHub in Settings to inspect run costs." />
  {:else if !summary && loader.errorText}
    <div class="sheet state-panel">
      <p class="state-heading">Insights are unavailable</p>
      <p class="muted">{loader.errorText}</p>
      <button type="button" class="primary" onclick={() => void loader.load()}>Retry</button>
    </div>
  {:else if !summary}
    <div class="sheet state-panel" aria-busy="true"><p class="muted">Loading insights…</p></div>
  {:else}
    <Coverage unchecked={summary.unchecked} checked={summary.repositories.length} onChecked={() => void loader.load()} />
    {#if deferredRefresh}
      <div class="notice" role="status">Insights may be out of date. Refresh insights when you are ready to start a new drill.</div>
    {/if}
    {#if loader.errorText && !deferredRefresh}
      <div class="notice" role="status">{`Showing stale insights. ${loader.errorText} `}<button type="button" onclick={() => void loader.load()}>Retry</button></div>
    {/if}
    <InsightsAnalytics {summary} {filter} onSelect={selectFilter} />
    {#if activeDrill && filter}
      {@const selected = filter}
      {@const selectedBucket = summary.costBuckets.find((bucket) => bucket.id === filter?.bucket)?.label ?? null}
      {#snippet metrics(row: InsightsSummary['totals'])}
        <td>{row.runs}</td><td>{row.measuredRuns}</td><td>{row.sessions}</td>
        <td>{formatCredits(row.credits, row.unmeasuredSessions)}</td><td>{formatCredits(row.averageCreditsPerRun, row.unmeasuredSessions)}</td>
        <td>{formatValue(row.premiumRequests)}</td><td>{row.unmeasuredRuns}</td>
      {/snippet}
      {#snippet headings()}
        <th scope="col">Runs</th><th scope="col">Measured runs</th><th scope="col">Sessions</th>
        <th scope="col">AI credits</th><th scope="col">Average AI credits per measured run</th>
        <th scope="col">Premium requests</th><th scope="col">Unmeasured runs</th>
      {/snippet}
      <section class="sheet run-inspector" aria-labelledby={`${uid}-runs`} aria-busy={drillLoading}>
        <header class="inspector-head">
          <div class="inspector-title">
            <h2 id={`${uid}-runs`}>Matching runs</h2>
            <p class="muted">
              {`Filters: ${filter.model ?? 'All models'} · ${filter.stage ? stageLabel(filter.stage) : 'All stages'} · ${selectedBucket ?? 'All costs'}`}
            </p>
          </div>
          <div class="inspector-actions">
            <div class="active-filters" role="group" aria-label="Active run filters">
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
            </div>
            <button type="button" class="quiet-action" bind:this={clearButton} onclick={() => selectFilter({})}>Clear filters</button>
          </div>
        </header>

        <div class="filter-rail">
          <div class="filter-field">
            <label for={`${uid}-model-filter`}>Filter model</label>
            <select id={`${uid}-model-filter`} bind:this={modelFilter} value={filter.model ?? ''} onchange={(event) => changeDimension('model', event)}>
              <option value="">All models</option>
              {#each summary.models as row (row.model)}<option>{row.model}</option>{/each}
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

        {#if filter.model || filter.stage}
          {#if filter.bucket}
            <p class="breakdown-note muted">The model-by-stage breakdown is unavailable with a cost bucket filter. Clear the cost bucket to see it.</p>
          {:else}
            {@const breakdown = summary.modelStages.filter((row) =>
              (selected.model === undefined || row.model === selected.model) &&
              (selected.stage === undefined || row.stage === selected.stage))}
            <section class="breakdown" aria-labelledby={`${uid}-breakdown`}>
              <div class="subsection-head">
                <h3 id={`${uid}-breakdown`}>Selected model and stage breakdown</h3>
                <span class="muted">{`${breakdown.length} ${breakdown.length === 1 ? 'combination' : 'combinations'}`}</span>
              </div>
            {#if breakdown.length === 0}<p class="empty-copy">No matching model and stage sessions.</p>
            {:else}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
              <div class="table-wrap" tabindex="0" role="region" aria-label="Selected model and stage breakdown table"
                use:keyboardScroll><table><thead><tr><th scope="col">Model and stage</th>{@render headings()}</tr></thead><tbody>
                {#each breakdown as row (`${row.model}:${row.stage}`)}
                  <tr><th scope="row"><button type="button" class="table-action" aria-label={`Show runs for ${row.model}, ${stageLabel(row.stage)}`} onclick={() => selectFilter({ model: row.model, stage: row.stage })}>{`${row.model} · ${stageLabel(row.stage)}`}</button></th>{@render metrics(row)}</tr>
                {/each}
              </tbody></table></div>
            {/if}
            </section>
          {/if}
        {/if}

        <div class="run-results">
          <div class="subsection-head">
            <h3>Run evidence</h3>
            {#if drillLoading}<span class="muted" role="status">Loading runs…</span>{/if}
          </div>
          {#if drillError}
            <div class="drill-error" role="alert">
              <p>{drillError}</p>
              {#if stale}<button type="button" bind:this={staleRefresh} onclick={() => void refreshSnapshot()}>Refresh insights</button>
              {:else}<button type="button" onclick={() => { clearButton?.focus(); void loadRuns(filter!, hasPage ? nextCursor : null); }}>Retry runs</button>{/if}
            </div>
          {/if}
          {#if hasPage && items.length === 0}<p class="empty-copy">No matching runs.</p>{/if}
          {#if items.length > 0}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <div class="table-wrap runs-table" tabindex="0" role="region" aria-label="Matching runs table"
              use:keyboardScroll><table><thead><tr><th scope="col">Run</th><th scope="col">Repository</th><th scope="col">State</th><th scope="col">AI credits</th><th scope="col">Unmeasured sessions</th></tr></thead><tbody>
              {#each items as run (run.runId)}
                <tr><th scope="row"><a href={`/runs/${encodeURIComponent(run.runId)}`}>{run.title || run.workItemKey}</a></th><td>{run.repoName}</td><td><span class="run-state">{run.state}</span></td><td>{formatCredits(run.credits, run.unmeasuredSessions)}</td><td>{run.unmeasuredSessions}</td></tr>
              {/each}
            </tbody></table></div>
          {/if}
          {#if hasPage}
            <footer class="run-footer">
              <button type="button" bind:this={loadMoreButton} aria-disabled={drillLoading || nextCursor === null}
                onclick={() => { if (!drillLoading && nextCursor) void loadRuns(filter!, nextCursor); }}>Load more runs</button>
              {#if nextCursor === null}<span class="muted">No more runs.</span>{/if}
            </footer>
          {/if}
        </div>
      </section>
    {/if}
  {/if}
</div>

<style>
  .insights-page { container-type: inline-size; display: grid; gap: var(--space-4); min-inline-size: 0; }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .run-inspector { min-inline-size: 0; overflow: hidden; }
  .inspector-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3) var(--space-5); padding: var(--space-4); border-block-end: 1px solid var(--line); }
  .inspector-title { min-inline-size: 0; }
  h2, h3 { margin: 0; font-size: var(--text-section); line-height: 1.35; }
  .inspector-title p { margin: var(--space-1) 0 0; overflow-wrap: anywhere; font-size: var(--text-label); }
  .inspector-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-2); min-inline-size: 0; }
  .active-filters { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); min-inline-size: 0; }
  .filter-chip { display: inline-flex; align-items: center; gap: var(--space-2); min-block-size: var(--target); max-inline-size: 100%; padding: 0 var(--space-2); border-color: color-mix(in srgb, var(--action) 48%, var(--line)); border-radius: 99px; background: var(--selection); color: var(--action-hover); font-size: var(--text-label); text-align: start; }
  .filter-chip span:first-child { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .filter-chip span:last-child { flex: none; font-weight: 450; text-decoration: underline; text-underline-offset: .16em; }
  .filter-rail { display: grid; gap: var(--space-3); padding: var(--space-4); border-block-end: 1px solid var(--line); background: var(--quiet); }
  .filter-field { display: grid; min-inline-size: 0; gap: var(--space-1); }
  .filter-field label { color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .filter-field select { inline-size: 100%; min-inline-size: 0; }
  .breakdown, .run-results { min-inline-size: 0; }
  .breakdown, .run-results { border-block-end: 1px solid var(--line); }
  .breakdown-note { margin: 0; padding: var(--space-4); border-block-end: 1px solid var(--line); background: var(--surface); }
  .subsection-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); padding: var(--space-3) var(--space-4); background: var(--surface); }
  .subsection-head span { font-size: var(--text-label); }
  .table-wrap { inline-size: 100%; overflow-x: auto; }
  table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .table-wrap table { min-inline-size: 720px; }
  th, td { padding: var(--space-2) var(--space-3); border-block-start: 1px solid var(--line); white-space: nowrap; vertical-align: middle; }
  thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); }
  .table-action { min-block-size: var(--target); padding: 0; border: 0; background: transparent; color: var(--link); text-align: start; text-decoration: underline; text-underline-offset: .18em; }
  .table-action:hover { color: var(--action-hover); text-decoration-thickness: 2px; }
  .run-results { border-block-end: 0; }
  .run-results > .subsection-head { border-block-start: 1px solid var(--line); }
  .drill-error { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); margin: 0; padding: var(--space-3) var(--space-4); border-block: 1px solid color-mix(in srgb, var(--red-ink) 35%, transparent); background: var(--red-fill); color: var(--red-ink); }
  .drill-error p { margin: 0; }
  .empty-copy { margin: 0; padding: var(--space-5) var(--space-4); color: var(--muted); }
  .runs-table table { min-inline-size: 660px; }
  .run-state { display: inline-flex; padding: 1px var(--space-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .run-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-3) var(--space-4); border-block-start: 1px solid var(--line); }
  .run-footer button[aria-disabled='true'] { color: var(--muted); background: var(--quiet); cursor: not-allowed; }
  @container (min-width: 680px) {
    .filter-rail { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
  @container (max-width: 520px) {
    .inspector-head, .inspector-actions { align-items: stretch; }
    .inspector-actions, .active-filters { inline-size: 100%; justify-content: flex-start; }
    .filter-chip { flex: 1 1 calc(50% - var(--space-2)); }
  }
</style>
