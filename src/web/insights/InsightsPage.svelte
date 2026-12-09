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

  type Summary = ApiDto<'insights'>;
  type Run = ApiDto<'insightsRuns'>['items'][number];
  type Filter = { model?: string; stage?: string; bucket?: CostBucketId };
  type Snapshot = { summary: Summary; range: TimeRange; scope: string | null };

  const shell = useShell();
  const uid = $props.id();
  const stageNames: Record<string, string> = {
    planning: 'Planning', implementation: 'Implementation', review: 'Review',
    merge_conflict_solving: 'Merge-conflict solving', unknown: 'Unknown',
  };
  // Truncate rather than round up so partial costs remain valid lower bounds.
  const format = (n: number) => new Intl.NumberFormat('en-US', {
    maximumSignificantDigits: 12, roundingMode: 'floor',
    notation: n > 0 && (n < 0.000001 || n >= 1e15) ? 'scientific' : 'standard',
  }).format(n);
  const value = (n: number | null) => {
    if (n === null) return 'Not measured';
    const formatted = format(n);
    return `${Number(formatted.replaceAll(',', '')) === n ? '' : '≈ '}${formatted}`;
  };
  const credits = (n: number | null, unmeasured: number) => n === null ? 'Not measured'
    : unmeasured > 0 ? `≥ ${format(n)}` : value(n);

  let range = $state<TimeRange>('7d');
  let filter = $state<Filter | null>(null);
  let drillScope = $state<{ range: TimeRange; scope: string | null } | null>(null);
  let items = $state<Run[]>([]);
  let nextCursor = $state<string | null>(null);
  let drillLoading = $state(false);
  let drillError = $state('');
  let stale = $state(false);
  let hasPage = $state(false);
  let staleRefresh = $state<HTMLButtonElement>();
  let loadMoreButton = $state<HTMLButtonElement>();
  let clearButton = $state<HTMLButtonElement>();
  let pageElement = $state<HTMLDivElement>();
  let deferredRefresh = $state(false);
  let startingPoll = false;
  let summaryInFlight: number | null = null;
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
          readPortal<Summary>(`/api/insights?${params}`, AbortSignal.any([signal, request.signal])),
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
          if (!isPoll) resetDrill();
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

  async function loadRuns(selected: Filter, cursor: string | null = null) {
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

  function selectFilter(next: Filter) {
    filter = next;
    drillScope = { range, scope: shell.scope };
    items = [];
    nextCursor = null;
    hasPage = false;
    stale = false;
    void loadRuns(next);
  }

  function changeDimension(dimension: keyof Filter, event: Event) {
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
</script>

<div class="insights-page" bind:this={pageElement}>
  <PageHeader title="Insights" {context}>
    {#snippet controls()}
      <label class="sr-only" for={`${uid}-range`}>Date range</label>
      <select id={`${uid}-range`} value={range} onchange={onRangeChange}>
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
    <section class="sheet section" aria-labelledby={`${uid}-summary`}>
      <h2 id={`${uid}-summary`}>Run costs</h2>
      {#if summary.totals.runs === 0}<p>No runs recorded in this period.</p>{/if}
      <p>{`${summary.totals.runs} runs · ${summary.totals.measuredRuns} measured · ${credits(summary.totals.credits, summary.totals.unmeasuredSessions)} credits`}</p>
      <p>{`${summary.totals.unmeasuredRuns} runs and ${summary.totals.unmeasuredSessions} sessions have unmeasured costs. Partly measured totals are lower bounds.`}</p>
      <p class="muted">A run can appear in multiple models or stages; their run counts need not add up.</p>
    </section>

    {#snippet metrics(row: Summary['totals'])}
      <td>{row.runs}</td><td>{row.measuredRuns}</td><td>{row.sessions}</td>
      <td>{credits(row.credits, row.unmeasuredSessions)}</td><td>{value(row.averageCreditsPerRun)}</td>
      <td>{value(row.premiumRequests)}</td><td>{row.unmeasuredRuns}</td>
    {/snippet}
    {#snippet headings()}
      <th scope="col">Runs</th><th scope="col">Measured runs</th><th scope="col">Sessions</th>
      <th scope="col">Credits</th><th scope="col">Average credits per measured run</th>
      <th scope="col">Premium requests</th><th scope="col">Unmeasured runs</th>
    {/snippet}

    <section class="sheet section" aria-labelledby={`${uid}-models`}>
      <h2 id={`${uid}-models`}>Models</h2>
      <p class="muted">Totals for all stages and cost buckets. Selecting a row starts a new drill.</p>
      {#if summary.models.length === 0}<p>No model sessions recorded in this period.</p>
      {:else}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-wrap" tabindex="0" role="region" aria-label="Models table"><table><thead><tr><th scope="col">Model</th>{@render headings()}</tr></thead><tbody>
          {#each summary.models as row (row.model)}
            <tr><th scope="row"><button type="button" aria-label={`Drill into model ${row.model}`} onclick={() => selectFilter({ model: row.model })}>{row.model}</button></th>{@render metrics(row)}</tr>
          {/each}
        </tbody></table></div>
      {/if}
    </section>
    <section class="sheet section" aria-labelledby={`${uid}-stages`}>
      <h2 id={`${uid}-stages`}>Stages</h2>
      <p class="muted">Totals for all models and cost buckets. Selecting a row starts a new drill.</p>
      {#if summary.stages.length === 0}<p>No stage sessions recorded in this period.</p>
      {:else}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-wrap" tabindex="0" role="region" aria-label="Stages table"><table><thead><tr><th scope="col">Stage</th>{@render headings()}</tr></thead><tbody>
          {#each summary.stages as row (row.stage)}
            <tr><th scope="row"><button type="button" aria-label={`Drill into stage ${stageNames[row.stage]}`} onclick={() => selectFilter({ stage: row.stage })}>{stageNames[row.stage]}</button></th>{@render metrics(row)}</tr>
          {/each}
        </tbody></table></div>
      {/if}
    </section>
    <section class="sheet section" aria-labelledby={`${uid}-matrix`}>
      <h2 id={`${uid}-matrix`}>Models by stage</h2>
      <p class="muted">Totals for all cost buckets. Selecting a row starts a new drill.</p>
      {#if summary.modelStages.length === 0}<p>No model and stage sessions recorded in this period.</p>
      {:else}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-wrap" tabindex="0" role="region" aria-label="Models by stage table"><table><thead><tr><th scope="col">Model and stage</th>{@render headings()}</tr></thead><tbody>
          {#each summary.modelStages as row (`${row.model}:${row.stage}`)}
            <tr><th scope="row"><button type="button" aria-label={`Drill into ${row.model}, ${stageNames[row.stage]}`} onclick={() => selectFilter({ model: row.model, stage: row.stage })}>{`${row.model} · ${stageNames[row.stage]}`}</button></th>{@render metrics(row)}</tr>
          {/each}
        </tbody></table></div>
      {/if}
    </section>
    <section class="sheet section" aria-labelledby={`${uid}-buckets`}>
      <h2 id={`${uid}-buckets`}>Credits per run</h2>
      <p class="muted">Totals for all models and stages. Selecting a row starts a new drill. Unmeasured runs are excluded; partly measured runs use their known lower bound.</p>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="table-wrap" tabindex="0" role="region" aria-label="Credits per run table"><table><thead><tr><th scope="col">Cost bucket</th><th scope="col">Runs</th><th scope="col">Credits</th></tr></thead><tbody>
        {#each summary.costBuckets as bucket (bucket.id)}
          <tr><th scope="row"><button type="button" aria-label={`Drill into ${bucket.label}`} onclick={() => selectFilter({ bucket: bucket.id })}>{bucket.label}</button></th><td>{bucket.runs}</td><td>{value(bucket.credits)}</td></tr>
        {/each}
      </tbody></table></div>
    </section>
    {#if activeDrill && filter}
      {@const selected = filter}
      <section class="sheet section" aria-labelledby={`${uid}-runs`}>
        <h2 id={`${uid}-runs`}>Matching runs</h2>
        <p>{`Filters: ${filter.model ?? 'All models'} · ${filter.stage ? stageNames[filter.stage] : 'All stages'} · ${summary.costBuckets.find((bucket) => bucket.id === filter?.bucket)?.label ?? 'All costs'}`}</p>
        <div class="filters">
          <div class="filter">
            <label for={`${uid}-model-filter`}>Filter model</label>
            <select id={`${uid}-model-filter`} value={filter.model ?? ''} onchange={(event) => changeDimension('model', event)}>
              <option value="">All models</option>
              {#each summary.models as row (row.model)}<option>{row.model}</option>{/each}
            </select>
          </div>
          <div class="filter">
            <label for={`${uid}-stage-filter`}>Filter stage</label>
            <select id={`${uid}-stage-filter`} value={filter.stage ?? ''} onchange={(event) => changeDimension('stage', event)}>
              <option value="">All stages</option>
              {#each summary.stages as row (row.stage)}<option value={row.stage}>{stageNames[row.stage]}</option>{/each}
            </select>
          </div>
          <div class="filter">
            <label for={`${uid}-bucket-filter`}>Filter cost bucket</label>
            <select id={`${uid}-bucket-filter`} value={filter.bucket ?? ''} onchange={(event) => changeDimension('bucket', event)}>
              <option value="">All costs</option>
              {#each summary.costBuckets as bucket (bucket.id)}<option value={bucket.id}>{bucket.label}</option>{/each}
            </select>
          </div>
        </div>
        <button type="button" bind:this={clearButton} onclick={() => selectFilter({})}>Clear filters</button>
        {#if filter.model || filter.stage}
          {#if filter.bucket}
            <p class="muted">The model-by-stage breakdown is unavailable with a cost bucket filter. Clear the cost bucket to see it.</p>
          {:else}
            {@const breakdown = summary.modelStages.filter((row) =>
              (selected.model === undefined || row.model === selected.model) &&
              (selected.stage === undefined || row.stage === selected.stage))}
            <h3>Selected model and stage breakdown</h3>
            {#if breakdown.length === 0}<p>No matching model and stage sessions.</p>
            {:else}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
              <div class="table-wrap" tabindex="0" role="region" aria-label="Selected model and stage breakdown table"><table><thead><tr><th scope="col">Model and stage</th>{@render headings()}</tr></thead><tbody>
                {#each breakdown as row (`${row.model}:${row.stage}`)}
                  <tr><th scope="row"><button type="button" aria-label={`Show runs for ${row.model}, ${stageNames[row.stage]}`} onclick={() => selectFilter({ model: row.model, stage: row.stage })}>{`${row.model} · ${stageNames[row.stage]}`}</button></th>{@render metrics(row)}</tr>
                {/each}
              </tbody></table></div>
            {/if}
          {/if}
        {/if}
        {#if drillLoading}<p role="status">Loading runs…</p>{/if}
        {#if drillError}<p role="alert">{drillError}</p>
          {#if stale}<button type="button" bind:this={staleRefresh} onclick={() => void loader.load()}>Refresh insights</button>
          {:else}<button type="button" onclick={() => { clearButton?.focus(); void loadRuns(filter!, hasPage ? nextCursor : null); }}>Retry runs</button>{/if}
        {/if}
        {#if hasPage && items.length === 0}<p>No matching runs.</p>{/if}
        {#if items.length > 0}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="table-wrap" tabindex="0" role="region" aria-label="Matching runs table"><table><thead><tr><th scope="col">Run</th><th scope="col">Repository</th><th scope="col">State</th><th scope="col">Credits</th><th scope="col">Unmeasured sessions</th></tr></thead><tbody>
            {#each items as run (run.runId)}
              <tr><th scope="row"><a href={`/runs/${encodeURIComponent(run.runId)}`}>{run.title || run.workItemKey}</a></th><td>{run.repoName}</td><td>{run.state}</td><td>{credits(run.credits, run.unmeasuredSessions)}</td><td>{run.unmeasuredSessions}</td></tr>
            {/each}
          </tbody></table></div>
        {/if}
        {#if hasPage}
          <button type="button" bind:this={loadMoreButton} aria-disabled={drillLoading || nextCursor === null} onclick={() => { if (!drillLoading && nextCursor) void loadRuns(filter!, nextCursor); }}>Load more runs</button>
          {#if nextCursor === null}<span class="muted">No more runs.</span>{/if}
        {/if}
      </section>
    {/if}
  {/if}
</div>

<style>
  .insights-page { display: grid; gap: var(--space-4); }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .section { min-inline-size: 0; padding: var(--space-4); }
  h2 { margin: 0 0 var(--space-3); font-size: var(--text-section); }
  h3 { font-size: var(--text-section); }
  .filters { display: flex; flex-wrap: wrap; gap: var(--space-3); margin-block: var(--space-3); }
  .filter { display: grid; gap: var(--space-2); }
  .table-wrap { overflow-x: auto; }
  table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  th, td { padding: 6px var(--space-3); border-block-start: 1px solid var(--line); white-space: nowrap; }
  thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); }
</style>
