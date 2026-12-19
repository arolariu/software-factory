<script module lang="ts">
  import { defineQueue } from '../../shell/context.js';
  import CrossScopeNotice, { type ElsewhereBookmark } from '../../shell/ui/CrossScopeNotice.svelte';
  import type { TimeRange } from '../runs/control-room-client.js';
  import type { InsightsFilter, InsightsMetric } from './model.js';

  const useContributions = defineQueue<{
    range: TimeRange; metric: InsightsMetric; excludeUnknown: boolean; filter: InsightsFilter | null;
    elsewhere: ElsewhereBookmark;
  }>();
</script>

<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import type { InsightsRunsDto } from '../../../shared/slices/insights/schemas.js';
  import { useShell } from '../../shell/context.js';
  import { accessProblem, PortalReadError, problemCode, readPortal, requestVersion } from '../../shell/http/client.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import SignedOutPanel from '../../shell/layout/SignedOutPanel.svelte';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import Coverage from '../../shell/ui/Coverage.svelte';
  import { triggerDownload } from '../../shell/ui/download.js';
  import ErrorBoundary from '../../shell/ui/ErrorBoundary.svelte';
  import { timeRangeLabel, timeRanges } from '../runs/control-room-client.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import { scopeContextLabel } from '../workbench/scope-sync.js';
  import InsightsAnalytics from './components/InsightsAnalytics.svelte';
  import InsightsRunsDrawer from './components/InsightsRunsDrawer.svelte';
  import { attributionTables, summaryToCsv } from './export-data.js';
  import {
    INSIGHTS_API_PATH,
    INSIGHTS_POLL_INTERVAL_MS,
    INSIGHTS_REQUEST_TIMEOUT_MS,
    INSIGHTS_RUNS_API_PATH,
  } from './constants.js';
  import {
    attributionSplit,
    filterChips,
    formatCreditsCompact,
    hasActiveFilters,
    withoutFilter,
    type FilterDimension,
    type InsightsRun,
    type InsightsRunPoint,
    type InsightsSummary,
    type InsightsTopRun,
  } from './model.js';

  type Snapshot = { summary: InsightsSummary; range: TimeRange; scope: string | null };

  const shell = useShell();
  const uid = $props.id();
  const metricOptions = [
    { id: 'credits', label: 'AI credits' },
    { id: 'usd', label: 'Est. USD' },
    { id: 'sessions', label: 'Sessions' },
    { id: 'runs', label: 'Runs' },
  ] as const satisfies readonly { id: InsightsMetric; label: string }[];

  const { saved, remember } = useContributions(() => ({
    range,
    metric,
    excludeUnknown,
    elsewhere,
    filter: $state.snapshot(filter),
  }));
  let elsewhere = $state.raw(saved?.elsewhere ?? null);
  let range = $state<TimeRange>(saved?.range ?? '7d');
  let metric = $state<InsightsMetric>(saved?.metric ?? 'credits');
  let excludeUnknown = $state(saved?.excludeUnknown ?? false);
  let filter = $state<InsightsFilter | null>(null);
  let drawerOpen = $state(false);
  let highlightRunId = $state<string | null>(null);
  let drillScope = $state<{ range: TimeRange; scope: string | null } | null>(null);
  let items = $state<InsightsRun[]>([]);
  let nextCursor = $state<string | null>(null);
  let drillLoading = $state(false);
  let drillError = $state('');
  let stale = $state(false);
  let hasPage = $state(false);
  let rangeControl = $state<HTMLSelectElement>();
  let pageElement = $state<HTMLDivElement>();
  let deferredRefresh = $state<'paused' | 'available' | null>(null);
  let refreshMode: 'poll' | 'apply' | undefined;
  let summaryInFlight: number | null = null;
  let drillRevision = $state(0);
  const drillReads = requestVersion();
  let currentDrill: AbortController | undefined;
  let lastTrigger: HTMLElement | SVGElement | null = null;
  const summaryReads = requestVersion();
  let authEpoch = 0;

  function resetDrill() {
    currentDrill?.abort();
    drillReads.next();
    filter = null;
    drawerOpen = false;
    highlightRunId = null;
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
      const startedDrillRevision = untrack(() => drillRevision);
      const selectedRange = range;
      const scope = shell.scope;
      const mode = refreshMode;
      refreshMode = undefined;
      deferredRefresh = null;
      const params = new URLSearchParams({ range: selectedRange });
      if (scope !== null) params.set('repoId', scope);
      summaryInFlight = ticket;
      const request = new AbortController();
      let timeout: ReturnType<typeof setTimeout>;
      try {
        const summary = await Promise.race([
          readPortal<InsightsSummary>(
            `${INSIGHTS_API_PATH}?${params}`,
            AbortSignal.any([signal, request.signal]),
          ),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              request.abort();
              reject(new Error('Insights request timed out'));
            }, INSIGHTS_REQUEST_TIMEOUT_MS);
          }),
        ]);
        if (startedAuthEpoch !== authEpoch) throw new PortalReadError('AUTH_REQUIRED', 401);
        if (summaryReads.current(ticket) && selectedRange === range && scope === shell.scope && !signal.aborted) {
          if (mode === 'poll' && (filter !== null || drawerOpen || pageElement?.contains(document.activeElement))) {
            deferredRefresh = 'available';
            return { deferred: true };
          }
          if (drillRevision === startedDrillRevision) {
            if (mode === 'apply' && activeDrill && filter) void applyFilter(filter, false);
            else if (!mode) resetDrill();
          }
        }
        return { data: { summary, range: selectedRange, scope } };
      } finally {
        clearTimeout(timeout!);
        if (summaryInFlight === ticket) summaryInFlight = null;
      }
    },
    'Insights could not be loaded. Try again.',
    { watchScope: true, onBeforeLoad: () => { if (!refreshMode) resetDrill(); } },
  );

  const summary = $derived(
    loader.data?.range === range && loader.data.scope === shell.scope ? loader.data.summary : null,
  );
  const context = $derived(
    `${timeRangeLabel(range)} · ${scopeContextLabel(
      shell.scope,
      shell.scopeName,
      summary?.repositories.length ?? 0,
      (summary?.repositories.length ?? 0) + (summary?.unchecked.length ?? 0),
    )}`,
  );
  const activeDrill = $derived(filter !== null && drillScope?.range === range && drillScope.scope === shell.scope);
  const attribution = $derived(summary ? attributionSplit(summary) : null);
  const anyFilterActive = $derived(activeDrill && hasActiveFilters(filter));
  const chips = $derived(filter && summary ? filterChips(filter, summary) : []);
  const attention = $derived(loader.currentAccess && summary && shell.pulse?.otherScopeNeedsYou(shell.scope, summary));

  function revealReportFocus() {
    const focused = document.activeElement;
    if (!pageElement?.contains(focused) || !focused?.closest('.workspace-main') || focused.closest('dialog')) return;
    const top = Math.max(0, pageElement.querySelector('.sticky-filter-bar')?.getBoundingClientRect().bottom ?? 0);
    const bottom = pageElement.querySelector('.drawer')?.getBoundingClientRect().top ?? innerHeight;
    const rect = focused.getBoundingClientRect();
    if (rect.top < top) window.scrollBy(0, rect.top - top - 6);
    else if (rect.bottom > bottom) window.scrollBy(0, rect.bottom - bottom + 6);
  }

  $effect(() => {
    if (drawerOpen && filter) void tick().then(revealReportFocus);
  });

  function closeEvidence() {
    drawerOpen = false;
    if (lastTrigger?.isConnected) lastTrigger.focus({ preventScroll: true });
    else rangeControl?.focus();
  }

  onMount(() => {
    if (saved?.filter) void applyFilter(saved.filter);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && drawerOpen && !pageElement?.querySelector('dialog[open]')) closeEvidence();
    };
    window.addEventListener('keydown', onKey);
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible' || loader.signedOut || summaryInFlight !== null) return;
      if (activeDrill || drawerOpen || pageElement?.contains(document.activeElement)) {
        deferredRefresh ??= 'paused';
        return;
      }
      refreshMode = 'poll';
      void loader.load();
    }, INSIGHTS_POLL_INTERVAL_MS);
    return () => {
      window.removeEventListener('keydown', onKey);
      clearInterval(timer);
    };
  });

  async function loadRuns(selected: InsightsFilter, cursor: string | null = null) {
    currentDrill?.abort();
    currentDrill = new AbortController();
    const signal = AbortSignal.any([loader.signal, currentDrill.signal]);
    const ticket = drillReads.next();
    const selectedRange = range;
    const scope = shell.scope;
    drillLoading = true;
    drillError = '';
    const params = new URLSearchParams({ range: selectedRange });
    if (scope !== null) params.set('repoId', scope);
    if (selected.provider !== undefined) params.set('provider', selected.provider);
    if (selected.model !== undefined) params.set('model', selected.model);
    if (selected.stage !== undefined) params.set('stage', selected.stage);
    if (selected.bucket !== undefined) params.set('bucket', selected.bucket);
    if (selected.from !== undefined) params.set('from', selected.from);
    if (selected.to !== undefined) params.set('to', selected.to);
    if (selected.workMode !== undefined) params.set('workMode', selected.workMode);
    if (selected.state !== undefined) params.set('state', selected.state);
    if (excludeUnknown) params.set('excludeUnknown', '1');
    if (cursor !== null) params.set('cursor', cursor);
    try {
      const result = await readPortal<InsightsRunsDto>(`${INSIGHTS_RUNS_API_PATH}?${params}`, signal);
      if (signal.aborted || !drillReads.current(ticket) || selectedRange !== range || scope !== shell.scope) return;
      items = cursor === null ? result.items : [...items, ...result.items];
      nextCursor = result.nextCursor;
      hasPage = true;
    } catch (error) {
      if (loader.signal.aborted || !drillReads.current(ticket) || selectedRange !== range || scope !== shell.scope) return;
      if (accessProblem(error) === 'AUTH_REQUIRED') {
        authEpoch += 1;
        resetDrill();
        loader.markSignedOut();
      } else if (accessProblem(error)) {
        items = [];
        nextCursor = null;
        hasPage = false;
        stale = true;
        drillError = 'Run access could not be verified. Check repository access and refresh insights.';
      } else if (
        problemCode(error) === 'SNAPSHOT_CHANGED' ||
        (cursor !== null && problemCode(error) === 'INVALID_REQUEST')
      ) {
        items = [];
        nextCursor = null;
        hasPage = false;
        stale = true;
        drillError = 'The run snapshot changed. Refresh insights to start again.';
      } else {
        drillError = 'Runs could not be loaded. Try again.';
      }
    } finally {
      if (drillReads.current(ticket)) drillLoading = false;
    }
  }

  function applyFilter(next: InsightsFilter, openDrawer = true) {
    const focused = document.activeElement;
    if (openDrawer && (focused instanceof HTMLElement || focused instanceof SVGElement) && !focused.closest('.drawer')) {
      lastTrigger = focused;
    }
    drillRevision += 1;
    filter = next;
    drillScope = { range, scope: shell.scope };
    if (openDrawer) drawerOpen = true;
    items = [];
    nextCursor = null;
    hasPage = false;
    stale = false;
    return loadRuns(next);
  }

  function handleChartSelect(patch: InsightsFilter) {
    highlightRunId = null;
    const base: InsightsFilter = activeDrill && filter ? { ...filter } : {};
    if (patch.provider) delete base.model;
    if (patch.model) delete base.provider;
    const keys = Object.keys(patch).filter((key) => key !== 'timeLabel') as Array<keyof InsightsFilter>;
    const allMatched = keys.length > 0 && keys.every((key) => base[key] === patch[key]);
    if (allMatched && !patch.bucket) {
      for (const key of keys) delete base[key];
      if (patch.from !== undefined || patch.to !== undefined) delete base.timeLabel;
    } else {
      Object.assign(base, patch);
    }
    void trackAction('ui.action.insights.filter_change', {
      'ui.component': 'InsightsPage',
      'operation.name': 'toggle',
    }, () => applyFilter(base, true));
  }

  function inspectRun(run: InsightsRunPoint | InsightsTopRun) {
    highlightRunId = run.runId;
    const next: InsightsFilter = activeDrill && filter ? { ...filter } : {};
    void trackAction('ui.action.insights.drawer_open', {
      'ui.component': 'InsightsPage',
      'run.id': run.runId,
    }, () => applyFilter(next, true));
  }

  function openInspector() {
    highlightRunId = null;
    if (activeDrill && filter) {
      void trackAction('ui.action.insights.drawer_open', { 'ui.component': 'InsightsPage' }, () => {
        drawerOpen = true;
      });
      return;
    }
    void trackAction('ui.action.insights.drawer_open', { 'ui.component': 'InsightsPage' }, () => applyFilter({}, true));
  }

  function selectMetric(next: InsightsMetric) {
    void trackAction('ui.action.insights.tab_change', {
      'ui.component': 'InsightsPage',
      'operation.name': next,
    }, () => {
      metric = next;
    });
  }

  function toggleUnknown() {
    excludeUnknown = !excludeUnknown;
    if (excludeUnknown && (filter?.model === 'Unknown' || filter?.provider === 'unknown')) {
      const next = { ...filter };
      delete next.model;
      delete next.provider;
      void trackAction('ui.action.insights.filter_change', {
        'ui.component': 'InsightsPage',
        'operation.name': 'toggle_unknown',
      }, () => applyFilter(next, drawerOpen));
      return;
    }
    if (activeDrill && filter) {
      const current = { ...filter };
      void trackAction('ui.action.insights.filter_change', {
        'ui.component': 'InsightsPage',
        'operation.name': 'toggle_unknown',
      }, () => applyFilter(current, drawerOpen));
      return;
    }
    void trackAction('ui.action.insights.filter_change', {
      'ui.component': 'InsightsPage',
      'operation.name': 'toggle_unknown',
    }, () => {});
  }

  function removeBarDimension(dimension: FilterDimension) {
    if (!filter) return;
    const next = withoutFilter(filter, dimension);
    void trackAction('ui.action.insights.filter_change', {
      'ui.component': 'InsightsPage',
      'operation.name': `remove_${String(dimension)}`,
    }, () => applyFilter(next, drawerOpen));
  }

  function onRangeChange(event: Event) {
    range = (event.currentTarget as HTMLSelectElement).value as TimeRange;
    void trackAction('ui.action.insights.range_change', {
      'ui.component': 'InsightsPage',
      'operation.name': range,
    }, () => loader.load());
  }

  async function refreshSnapshot(): Promise<void> {
    void loader.load();
    await tick();
    rangeControl?.focus();
  }
</script>

<div class="insights-page" bind:this={pageElement}>
  <PageHeader title="Insights" {context}>
    {#snippet controls()}
      <label class="sr-only" for={`${uid}-range`}>Date range</label>
      <select id={`${uid}-range`} bind:this={rangeControl} value={range} onchange={onRangeChange}>
        {#each timeRanges as option (option.id)}<option value={option.id}>{option.label}</option>{/each}
      </select>
      <div class="segmented" role="group" aria-label="Primary metric">
        {#each metricOptions as option (option.id)}
          <button type="button" aria-pressed={metric === option.id}
            onclick={() => selectMetric(option.id)}>{option.label}</button>
        {/each}
      </div>
      {#if attribution?.hasUnknown}
        <button type="button" class="quiet-action toggle-unknown" aria-pressed={excludeUnknown}
          onclick={toggleUnknown}>Exclude Unknown</button>
      {/if}
    {/snippet}
    {#snippet actions()}
      {#if summary}
        {@const current = summary}
        <div class="exports" role="group" aria-label="Export summary">
          <button type="button" onclick={() => triggerDownload('insights.csv', 'text/csv;charset=utf-8', summaryToCsv(current))}>Export CSV</button>
          <button type="button" onclick={() => triggerDownload('insights.json', 'application/json', JSON.stringify(attributionTables(current), null, 2))}>Export JSON</button>
        </div>
        <button type="button" class="primary" onclick={openInspector}>
          {`Inspect runs (${summary.totals.runs})`}
        </button>
      {/if}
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
    {#if attention}<CrossScopeNotice {...attention} {remember} bind:bookmark={elsewhere} onShowAll={() => shell.setScope(null)} />{/if}
    {#if deferredRefresh}
      <div class="deferred">
        <span role="status">{deferredRefresh === 'available' ? 'New usage data available' : 'Refresh deferred'}</span>
        <button type="button" class="quiet-action" onclick={() => { refreshMode = 'apply'; void loader.load(); }}>Apply refresh</button>
      </div>
    {/if}
    {#if loader.errorText}
      <div class="notice" role="status">{`Showing stale insights. ${loader.errorText} `}<button type="button" onclick={() => void loader.load()}>Retry</button></div>
    {/if}

    {#if excludeUnknown && attribution?.hasUnknown}
      <div class="unknown-callout" role="status">
        <span data-numeric>
          <strong>Known models zoomed:</strong>
          {` Hiding ${formatCreditsCompact(attribution.unknownCredits, attribution.unknownUnmeasured)} AI credits of unattributed usage so attributed models compare at full scale.`}
        </span>
        <button type="button" class="quiet-action" onclick={toggleUnknown}>Restore Unknown</button>
      </div>
    {/if}

    {#if anyFilterActive && filter}
      <div class="sticky-filter-bar" role="region" aria-label="Active cross-filters">
        <div class="bar-chips">
          {#each chips as chip (chip.dimension)}
            <button type="button" class="filter-chip" title="Remove filter" onclick={() => removeBarDimension(chip.dimension)}>
              <span>{`${chip.label}: ${chip.value}`}</span><span aria-hidden="true">×</span>
            </button>
          {/each}
        </div>
        <div class="bar-actions">
          {#if hasPage}
            <span class="muted" data-numeric>{`${items.length}${nextCursor ? '+' : ''} matching runs`}</span>
          {/if}
          {#if !drawerOpen}
            <button type="button" class="primary compact" onclick={() => { drawerOpen = true; }}>Open matching runs</button>
          {/if}
          <button type="button" class="quiet-action"
            onclick={() => void trackAction('ui.action.insights.filter_change', { 'ui.component': 'InsightsPage', 'operation.name': 'clear' }, () => applyFilter({}, drawerOpen))}>Clear all</button>
        </div>
      </div>
    {/if}

    <div class="workspace">
      <div class="workspace-main" onfocusin={revealReportFocus}>
        <ErrorBoundary label="Usage charts">
          <InsightsAnalytics
            {summary}
            filter={activeDrill ? filter : null}
            {metric}
            {excludeUnknown}
            onSelect={handleChartSelect}
            onInspectRun={inspectRun}
            onScopeRepo={(repoId) => shell.setScope(repoId)}
          />
        </ErrorBoundary>
      </div>

      {#if activeDrill && filter}
        <InsightsRunsDrawer
          queryRevision={drillRevision}
          {remember}
          {chips}
          open={drawerOpen}
          {summary}
          {filter}
          {items}
          {nextCursor}
          loading={drillLoading}
          error={drillError}
          {stale}
          {hasPage}
          {highlightRunId}
          onClose={closeEvidence}
          onSelectFilter={(next) => applyFilter(next, true)}
          onLoadMore={() => { if (!drillLoading && nextCursor) void loadRuns(filter!, nextCursor); }}
          onRetry={() => { void loadRuns(filter!, hasPage ? nextCursor : null); }}
          onRefreshSnapshot={() => void refreshSnapshot()}
        />
      {/if}
    </div>
  {/if}
</div>

<style>
  .insights-page { container-type: inline-size; display: grid; gap: var(--space-4); min-inline-size: 0; }
  .workspace { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); min-inline-size: 0; align-items: start; }
  .workspace-main { min-inline-size: 0; }
  .exports, .deferred { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .deferred { justify-self: start; padding-inline: var(--space-3) var(--space-1); border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .segmented { display: inline-flex; padding: 2px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); }
  .segmented button { min-block-size: var(--target); padding: 0 var(--space-2); border: 1px solid transparent; background: transparent; color: var(--muted); font-size: var(--text-label); }
  .segmented button[aria-pressed='true'] { border-color: var(--line); background: var(--surface); color: var(--action-hover); }
  .toggle-unknown[aria-pressed='true'] { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .unknown-callout {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-4);
    padding: var(--space-2) var(--space-4);
    border: 1px solid color-mix(in srgb, var(--action) 42%, var(--line));
    border-radius: var(--radius);
    background: var(--selection);
    color: var(--ink);
    font-size: var(--text-label);
  }
  .sticky-filter-bar {
    position: sticky;
    inset-block-start: 0;
    z-index: 15;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-4);
    padding: var(--space-2) var(--space-4);
    border: 1px solid var(--action);
    border-radius: var(--radius);
    background: var(--surface);
    box-shadow: 0 4px 14px rgba(36, 41, 73, 0.08);
  }
  .bar-chips, .bar-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-inline-size: 0; }
  .filter-chip {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-block-size: var(--target);
    padding: 0 var(--space-2);
    border-color: color-mix(in srgb, var(--action) 48%, var(--line));
    border-radius: var(--radius);
    background: var(--selection);
    color: var(--action-hover);
    font-size: var(--text-label);
    overflow-wrap: anywhere;
  }
  @media (max-height: 510px), (max-width: 680px) {
    .sticky-filter-bar { position: static; box-shadow: none; }
  }
  .compact { min-block-size: var(--target); padding: 2px var(--space-3); font-size: var(--text-label); }
</style>
