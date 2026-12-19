<script module lang="ts">
  import { defineQueue } from '../../shell/context.js';
  import CrossScopeNotice, { type ElsewhereBookmark } from '../../shell/ui/CrossScopeNotice.svelte';
  import type { RunStage } from './control-room-client.js';

  type SortKey = 'progress' | 'updated' | 'credits' | 'newest' | 'waiting';
  const useRunQueue = defineQueue<{
    stageFilter: RunStage | null;
    needsOnly: boolean;
    failedChecksOnly: boolean;
    mirroredOnly: boolean;
    byocOnly: boolean;
    maxRoundsOnly: boolean;
    query: string;
    sortBy: SortKey;
    finishedOpen: boolean;
    elsewhere: ElsewhereBookmark;
    selected: string[];
  }>();
</script>

<script lang="ts">
  import { tick } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { useShell } from '../../shell/context.js';
  import { accessProblem } from '../../shell/http/client.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import SignedOutPanel from '../../shell/layout/SignedOutPanel.svelte';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import Coverage from '../../shell/ui/Coverage.svelte';
  import { icons } from '../../shell/ui/icons.js';
  import { listKeys } from '../../shell/ui/keys.js';
  import { runStatus } from '../../shell/ui/status-families.js';
  import StatusChip from '../../shell/ui/StatusChip.svelte';
  import When from '../../shell/ui/When.svelte';
  import PopoverCard from '../../shell/ui/PopoverCard.svelte';
  import HighlightText from '../../shell/ui/HighlightText.svelte';
  import CopyButton from '../../shell/ui/CopyButton.svelte';
  import { tooltip } from '../../shell/ui/tooltip.svelte.js';
  import { shortcuts } from '../../shell/ui/preferences.svelte.js';
  import { createBufferedData } from './stable-snapshot.svelte.js';
  import { sameTargets, stopFailure, stopTargets, type StopResult, type StopTarget } from './stop-review.js';
  import { workModeText } from './labels.js';
  import { plural, scopeContextLabel } from '../workbench/scope-sync.js';
  import { stopRun } from './api.js';
  import PiecesBar from './components/PiecesBar.svelte';
  import { RUNS_PAGE_POLL_MS } from './constants.js';
  import {
    activeStages,
    checkBreakdown,
    conflictStageLabel,
    formatCreditsCompact,
    isMirroredRun,
    isRunTerminal,
    oldestPendingAt,
    mirroredDeviceLabel,
    pendingFamily,
    pipelineStages,
    pullStatusChip,
    runPendingHref,
    runProgressRank,
    scopeOverview,
    stageOccupancy,
    stageLabel,
    type ControlRoomRun,
    type RunsOverview,
  } from './control-room-client.js';
  import { createPageLoader, type PageSource } from './page-loader.svelte.js';

  const { read }: { read: PageSource<RunsOverview> } = $props();
  const shell = useShell();
  const uid = $props.id();

  const initial = new URLSearchParams(location.search);
  const { saved, remember } = useRunQueue(() => ({
    stageFilter,
    needsOnly,
    failedChecksOnly,
    mirroredOnly, byocOnly,
    maxRoundsOnly,
    query,
    sortBy,
    finishedOpen,
    elsewhere,
    selected: [...selectedIds],
  }));
  let elsewhere = $state.raw(saved?.elsewhere ?? null);
  let stageFilter = $state<RunStage | null>(saved ? saved.stageFilter : activeStages.find((stage) => stage.id === initial.get('stage'))?.id ?? null);
  let needsOnly = $state(saved?.needsOnly ?? initial.get('needs') === '1');
  let failedChecksOnly = $state(saved?.failedChecksOnly ?? initial.get('checks') === 'failed');
  let mirroredOnly = $state(saved?.mirroredOnly ?? initial.get('mirrored') === '1');
  let byocOnly = $state(saved?.byocOnly ?? initial.get('runtime') === 'byoc');
  let maxRoundsOnly = $state(saved?.maxRoundsOnly ?? initial.get('rounds') === 'max');
  let query = $state(saved?.query ?? '');
  const sort = initial.get('sort');
  let sortBy = $state<SortKey>(saved?.sortBy ?? (sort === 'updated' || sort === 'credits' || sort === 'newest' || sort === 'waiting' ? sort : 'progress'));
  let finishedOpen = $state(saved?.finishedOpen ?? initial.get('finished') === '1');
  const selectedIds = new SvelteSet<string>(saved?.selected);
  type StopReview = {
    targets: readonly StopTarget[];
    sent: SvelteSet<string>;
    access: NonNullable<typeof loader.currentAccess>;
    hasAccess: () => boolean;
  };
  const changedNote = 'Stop targets or access changed. Review the selection again.';
  let review = $state.raw<StopReview>();
  let stopTrigger = $state<HTMLButtonElement>();
  let cancelStop = $state<HTMLButtonElement>();
  let refreshButton = $state<HTMLButtonElement>();
  let stopping = $state(false);
  let bulkNote = $state('');
  let batch = $state.raw<StopReview>();
  let results = $state.raw<StopResult[]>([]);
  const outcomes = { accepted: 'Accepted', refused: 'Refused', unconfirmed: 'Unconfirmed', not_sent: 'Not sent' };
  const uncertain = new SvelteSet<string>();
  let recheckAfter = $state.raw<RunsOverview | null>(null);
  let anchor: string | undefined;
  function viewLink() {
    const url = new URL('/runs', location.origin);
    const params = url.searchParams;
    if (shell.scope) params.set('repo', shell.scope);
    if (stageFilter) params.set('stage', stageFilter);
    if (needsOnly) params.set('needs', '1');
    if (failedChecksOnly) params.set('checks', 'failed');
    if (maxRoundsOnly) params.set('rounds', 'max');
    if (mirroredOnly) params.set('mirrored', '1');
    if (byocOnly) params.set('runtime', 'byoc');
    if (sortBy !== 'progress') params.set('sort', sortBy);
    if (finishedOpen) params.set('finished', '1');
    return url.href;
  }

  const loader = createPageLoader<RunsOverview>(
    { key: 'factory:runs', source: () => read },
    'Runs could not be loaded. Try again.',
    { watchScope: 'retain', pollMs: RUNS_PAGE_POLL_MS },
  );
  const buffered = createBufferedData(() => loader.data, () => !!review || stopping);
  const eligible = $derived.by(() => {
    const data = loader.data;
    const ids = new Set(data?.runs.map((run) => run.runId));
    const targets = data ? stopTargets(data, shell.scope, ids) : [];
    return new Map(targets.map((target) => [target.runId, target]));
  });
  const liveTargets = $derived(Array.from(selectedIds, (id) => eligible.get(id)).filter((target) => target !== undefined));

  function isCurrent(request: StopReview) {
    const outstanding = (target: StopTarget) => !request.sent.has(target.runId);
    return review === request && !loader.signal.aborted && request.access === loader.currentAccess && request.hasAccess() &&
      sameTargets(request.targets.filter(outstanding), liveTargets.filter(outstanding));
  }

  function clearSelection() {
    selectedIds.clear();
    anchor = undefined;
  }

  function invalidateReview(request: StopReview) {
    if (!request.hasAccess()) clearSelection();
    bulkNote = changedNote;
    if (stopping) review = undefined;
    else void closeReview();
  }

  $effect(() => {
    if (batch && (!batch.hasAccess() || batch.access.scope !== shell.scope || loader.signedOut)) {
      batch = undefined;
      results = [];
      uncertain.clear();
      recheckAfter = null;
    }
    if (recheckAfter && loader.currentAccess && loader.data !== recheckAfter) {
      uncertain.clear();
      recheckAfter = null;
    }
    if (!loader.data && !loader.signedOut) return;
    if (review && !isCurrent(review)) invalidateReview(review);
    for (const id of selectedIds) {
      if (!eligible.has(id)) {
        selectedIds.delete(id);
        if (id === anchor) anchor = undefined;
      }
    }
  });

  const context = $derived.by(() => {
    const uncheckedCount = loader.data ? loader.data.unchecked.length : 0;
    const checkedCount = loader.data ? loader.data.repositories.length : 0;
    return scopeContextLabel(shell.scope, shell.scopeName, checkedCount, checkedCount + uncheckedCount);
  });

  const hasActiveFilter = $derived(
    stageFilter !== null || needsOnly || failedChecksOnly || maxRoundsOnly || byocOnly || mirroredOnly || query.trim().length > 0,
  );

  function filterAndSort(runs: readonly ControlRoomRun[]): ControlRoomRun[] {
    const q = query.trim().toLowerCase();
    const list = runs.filter((run) => {
      if (stageFilter !== null && run.stage !== stageFilter) return false;
      if (needsOnly && run.pendingItems.length === 0) return false;
      if (mirroredOnly && !isMirroredRun(run.ownership, run.state)) return false;
      if (byocOnly && run.workMode !== 'byoc') return false;
      if (failedChecksOnly && !run.hasFailedChecks) return false;
      if (maxRoundsOnly && !run.usedAllReviewRounds) return false;
      if (q && !`#${run.workItemKey} ${run.title} ${run.repoName}`.toLowerCase().includes(q)) return false;
      return true;
    });
    if (sortBy === 'waiting') {
      const times = new Map(list.map((run) => {
        const since = oldestPendingAt(run);
        return [run.runId, since ? Date.parse(since) : Infinity];
      }));
      return list.toSorted((a, b) => times.get(a.runId)! - times.get(b.runId)! || a.runId.localeCompare(b.runId));
    }
    return list.toSorted((left, right) => {
      if (sortBy === 'updated') return right.updatedAt.localeCompare(left.updatedAt);
      if (sortBy === 'newest') return right.createdAt.localeCompare(left.createdAt);
      if (sortBy === 'credits') return (right.usage.measured ?? -1) - (left.usage.measured ?? -1);
      return runProgressRank(right) - runProgressRank(left) || right.updatedAt.localeCompare(left.updatedAt);
    });
  }

  function partitionRuns(runs: readonly ControlRoomRun[]) {
    const needs: ControlRoomRun[] = [];
    const ready: ControlRoomRun[] = [];
    const working: ControlRoomRun[] = [];
    const waiting: ControlRoomRun[] = [];
    const finished: ControlRoomRun[] = [];
    for (const run of runs) {
      if (isRunTerminal(run.state)) finished.push(run);
      else if (run.pendingItems.length > 0) needs.push(run);
      else if (run.state === 'ready_for_review' || run.state === 'waiting_for_merge') ready.push(run);
      else if (
        run.state === 'planning' ||
        run.state === 'filing' ||
        run.state === 'working' ||
        run.state === 'resolving_conflicts'
      ) {
        working.push(run);
      } else waiting.push(run);
    }
    const active = [
      { id: 'needs', title: 'Needs you', runs: needs },
      { id: 'ready', title: 'Ready for review', runs: ready },
      { id: 'working', title: 'Working', runs: working },
      { id: 'waiting', title: 'Waiting', runs: waiting },
    ].filter((group) => group.runs.length > 0);
    return { active, finished };
  }

  function clearFilters() {
    const snapshot = { stageFilter, needsOnly, failedChecksOnly, maxRoundsOnly, mirroredOnly, byocOnly, query };
    shell.pushToast?.({ message: 'Run filters cleared.', tone: 'info', action: {
      label: 'Undo', onAction: () => {
        if (!loader.signal.aborted) ({ stageFilter, needsOnly, failedChecksOnly, maxRoundsOnly, mirroredOnly, byocOnly, query } = snapshot);
      },
    } });
    stageFilter = null;
    needsOnly = false;
    failedChecksOnly = false;
    maxRoundsOnly = false;
    byocOnly = mirroredOnly = false;
    query = '';
  }

  function selectable(run: ControlRoomRun) {
    const current = eligible.get(run.runId);
    return !!current && !uncertain.has(run.runId) && run.state !== 'stopping' && (!buffered.hasBufferedUpdate || sameTargets([run], [current]));
  }

  function toggleSelect(runId: string, visible: readonly ControlRoomRun[], range = false) {
    if (stopping || review) return;
    const ids = visible.filter(selectable).map((run) => run.runId);
    const end = ids.indexOf(runId);
    if (end < 0) return;
    const from = range && anchor ? ids.indexOf(anchor) : -1;
    const remove = selectedIds.has(runId);
    for (const id of from < 0 ? [runId] : ids.slice(Math.min(from, end), Math.max(from, end) + 1)) {
      if (remove) selectedIds.delete(id);
      else selectedIds.add(id);
    }
    anchor = runId;
  }

  async function reviewStops() {
    const access = loader.currentAccess;
    if (stopping || review || !liveTargets.length || liveTargets.length !== selectedIds.size || !access) return;
    bulkNote = '';
    const { drafts } = shell;
    const connections = new Map(liveTargets.map(({ connectionId, repoId }) => [connectionId, repoId]));
    const stores = Array.from(connections, ([id, repoId]) => ({ id, repoId, store: drafts.forConnection(id) }));
    review = {
      targets: liveTargets, sent: new SvelteSet(), access,
      hasAccess: () => shell.drafts === drafts && shell.accessVersion === access.version &&
        stores.every(({ id, repoId, store }) => drafts.forConnection(id) === store &&
          loader.data?.repositories.some((repo) => repo.connectionId === id && repo.id === repoId)),
    };
    await tick();
    if (!loader.signal.aborted) cancelStop?.focus();
  }

  async function closeReview() {
    review = undefined;
    await tick();
    if (!loader.signal.aborted && document.activeElement === document.body) {
      (stopTrigger && !stopTrigger.disabled ? stopTrigger : refreshButton)?.focus();
    }
  }

  function keepVisible(visible: ReadonlySet<string>) {
    for (const id of selectedIds) if (!visible.has(id)) selectedIds.delete(id);
    anchor = undefined;
    void closeReview();
  }

  function rowKeys(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || stopping || event.repeat || !(event.target instanceof Element)) return;
    if (!event.target.closest('.runs-page') || event.target.closest('input:not([type=checkbox]),select,textarea,dialog,[contenteditable]')) return;
    if (event.key === 'Escape') {
      if (review) void closeReview();
      else clearSelection();
    }
    if (event.code !== 'KeyX' || shortcuts.mode === 'off' || event.ctrlKey || event.metaKey ||
      event.altKey !== (shortcuts.mode === 'modifier')) return;
    const checkbox = event.target.closest('tr')?.querySelector<HTMLInputElement>('input[type=checkbox]');
    if (checkbox && !checkbox.disabled) { event.preventDefault(); checkbox.click(); }
  }

  function checksSummary(run: ControlRoomRun): { text: string; failed: boolean } {
    const counts = run.pieces.map((p) => p.checkCounts).filter((c) => c !== null);
    if (counts.length === 0) {
      return { text: run.hasFailedChecks ? 'Failed' : '—', failed: run.hasFailedChecks };
    }
    const passed = counts.reduce((sum, c) => sum + c.passed, 0);
    const total = counts.reduce((sum, c) => sum + c.total, 0);
    return { text: `${passed}/${total}`, failed: run.hasFailedChecks };
  }

  function settledConflict(run: ControlRoomRun): string | null {
    const outcome = run.conflictStage?.outcome;
    return outcome === 'skipped' || outcome === 'resolved' ? conflictStageLabel(run.conflictStage) : null;
  }

  function statusFor(run: ControlRoomRun) {
    if (run.pendingItems.length > 0) {
      const first = run.pendingItems[0]!;
      const conflict = first.type === 'merge_ready' ? settledConflict(run) : null;
      return {
        family: pendingFamily(first.kind),
        label: conflict === null ? first.label : `${first.label} · ${conflict}`,
      };
    }
    const base = runStatus(run.state);
    const conflict = run.state === 'ready_for_review' || run.state === 'waiting_for_merge' ? settledConflict(run) : null;
    return conflict === null ? base : { family: base.family, label: `${base.label} · ${conflict}` };
  }

  async function stopSelected() {
    if (!review || stopping) return;
    const request = review;
    if (!isCurrent(request)) return invalidateReview(request);
    stopping = true;
    bulkNote = '';
    batch = request;
    results = [];
    await trackAction('ui.action.run.bulk_stop', { 'ui.component': 'RunsPage' }, async (ctx) => {
      for (const target of request.targets) {
        if (!isCurrent(request)) break;
        const { runId } = target;
        let state: StopResult['state'];
        try {
          const receipt = await stopRun(runId, loader.signal, ctx, () => {
            if (!isCurrent(request)) throw new DOMException('Stop review expired', 'AbortError');
            // A subsequent poll may now report this run as stopping.
            request.sent.add(runId);
          });
          state = typeof receipt?.operationId === 'string' && receipt.operationId.trim() ? 'accepted' : 'unconfirmed';
        } catch (error) {
          if (loader.signal.aborted || !request.hasAccess()) break;
          const problem = accessProblem(error);
          if (problem) {
            if (problem === 'AUTH_REQUIRED') loader.markSignedOut();
            batch = review = undefined;
            results = [];
            clearSelection();
            break;
          }
          state = request.sent.has(runId) ? stopFailure(error) : 'not_sent';
        }
        if (loader.signal.aborted || batch !== request || !request.hasAccess()) break;
        if (state === 'accepted' || state === 'unconfirmed') selectedIds.delete(runId);
        if (state === 'unconfirmed') uncertain.add(runId);
        results = [...results, { target, state }];
      }
    });
    if (loader.signal.aborted) return;
    stopping = false;
    if (loader.signedOut) return;
    if (batch !== request || !request.hasAccess()) return invalidateReview(request);
    const changed = !isCurrent(request);
    void closeReview();
    if (changed) bulkNote = changedNote;
    results = [...results, ...request.targets.slice(results.length).map((target) => ({ target, state: 'not_sent' as const }))];
    if (!request.sent.size) return;
    if (uncertain.size) recheckAfter = loader.data;
    await loader.load();
    if (!loader.signal.aborted && !loader.signedOut && request.hasAccess()) shell.refreshSummary?.();
  }
</script>

<svelte:window onkeydown={rowKeys} />
<div class="runs-page">
  <PageHeader title="Runs" {context}>
    {#snippet actions()}
      {#if buffered.hasBufferedUpdate}<button type="button" onclick={buffered.flush}>Apply updates</button>{/if}
      <CopyButton text={viewLink} label="Copy view link" />
      {#if query.trim() || selectedIds.size}<span class="muted copy-note">Link excludes search and selection.</span>{/if}
      <button type="button" bind:this={refreshButton} onclick={async () => { await loader.load(); buffered.flush(); }} disabled={loader.loading}>Refresh</button>
      <a class="primary" href="/issues">Start a run</a>
    {/snippet}
  </PageHeader>

  {#if loader.signedOut}
    <SignedOutPanel
      heading="Sign in to supervise your runs"
      detail="Sign in with GitHub in Settings to track active runs, approve plans, and review piece progress across repositories."
    />
  {:else if loader.errorText && !loader.data}
    <div class="sheet state-panel">
      <p class="state-heading">Runs are unavailable</p>
      <p class="muted">{loader.errorText}</p>
      <button type="button" class="primary" onclick={() => void loader.load()}>Retry</button>
    </div>
  {:else if !buffered.current}
    <div class="sheet state-panel" aria-busy="true"><p class="muted">Loading runs…</p></div>
  {:else}
    {@const overview = buffered.current}
    {@const scoped = scopeOverview(overview, shell.scope)}
    {@const unchecked = overview.unchecked}
    {@const checkedCount = overview.repositories.length}
    {@const stageCounts = stageOccupancy(scoped.inFlight)}
    {@const filtered = filterAndSort(scoped.runs)}
    {@const grouped = partitionRuns(filtered)}
    {@const activeGroups = grouped.active}
    {@const visibleRuns = activeGroups.flatMap((group) => group.runs)}
    {@const groups = { finished: grouped.finished }}
    {#if loader.errorText}
      <p class="notice" role="alert">{loader.errorText} <button type="button" class="quiet-action" onclick={() => void loader.load()}>Retry</button></p>
    {/if}
    {#if bulkNote}
      <p class="notice" role="status">{bulkNote}</p>
    {/if}
    {#if batch && batch.hasAccess() && batch.access.scope === shell.scope}
      <section class="sheet" aria-label="Stop requests">
        <p class="notice" role="status" data-numeric>Stop requests: {results.length} of {batch.targets.length} processed.
          Acceptance does not mean the run has stopped.</p>
        {#if results.length}
          <ul class="stop-targets">
            {#each results as { target, state } (target.runId)}
              <li>
                <a href={`/runs/${encodeURIComponent(target.runId)}`} use:remember={target.runId}>
                  Inspect <bdi>{target.repoName}</bdi> #<bdi>{target.workItemKey}</bdi> · <bdi>{target.runId}</bdi>
                </a>
                <strong>{outcomes[state]}</strong>
                {#if state === 'unconfirmed'}<span>Check the run before requesting another stop.</span>{/if}
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    {/if}
    {#if scoped.otherNeedsYouRuns > 0}
      {@const attention = loader.currentAccess && loader.data ? shell.pulse?.otherScopeNeedsYou(shell.scope, loader.data) : undefined}
      <CrossScopeNotice {...attention} more count={scoped.otherNeedsYouRuns} hasDecision={scoped.otherNeedsYouHasDecision}
        {remember} bind:bookmark={elsewhere} onShowAll={() => shell.setScope(null)} />
    {/if}

    <Coverage {unchecked} checked={checkedCount} onChecked={() => void loader.load()} />

    <div class="stage-strip" role="group" aria-label="Filter by stage">
      <button type="button" class="stage-pill" aria-pressed={stageFilter === null} onclick={() => { stageFilter = null; }}>
        <span>All active</span>
        <span class="pill-count" data-numeric>{scoped.inFlight.length}</span>
      </button>
      {#each activeStages as stage (stage.id)}
        <button type="button" class="stage-pill" aria-pressed={stageFilter === stage.id}
          onclick={() => { stageFilter = stageFilter === stage.id ? null : stage.id; }}>
          <span>{stage.label}</span>
          <span class="pill-count" data-numeric>{stageCounts.get(stage.id)}</span>
        </button>
      {/each}
    </div>

    <div class="sheet controls-bar">
      <div class="search-wrap">
        <label class="sr-only" for={`${uid}-search`}>Search runs</label>
        <input id={`${uid}-search`} type="search" bind:value={query} placeholder="Filter by #issue, title, or repository…" />
      </div>
      <div class="facets" role="group" aria-label="Run filters">
        <button type="button" class="facet" aria-pressed={needsOnly} onclick={() => { needsOnly = !needsOnly; }}>
          Needs you <span data-numeric>{scoped.inFlight.filter((r) => r.pendingItems.length > 0).length}</span>
        </button>
        <button type="button" class="facet" aria-pressed={failedChecksOnly} onclick={() => { failedChecksOnly = !failedChecksOnly; }}>
          Failed checks <span data-numeric>{scoped.runs.filter((r) => r.hasFailedChecks).length}</span>
        </button>
        <button type="button" class="facet" aria-pressed={maxRoundsOnly} onclick={() => { maxRoundsOnly = !maxRoundsOnly; }}>
          All review rounds <span data-numeric>{scoped.runs.filter((r) => r.usedAllReviewRounds).length}</span>
        </button>
        <button type="button" class="facet" aria-pressed={mirroredOnly} onclick={() => { mirroredOnly = !mirroredOnly; }}>
          Mirrored <span data-numeric>{scoped.inFlight.filter((r) => isMirroredRun(r.ownership, r.state)).length}</span>
        </button>
        <button type="button" class="facet" aria-pressed={byocOnly} onclick={() => { byocOnly = !byocOnly; }}>
          BYOC <span data-numeric>{scoped.runs.filter((r) => r.workMode === 'byoc').length}</span>
        </button>
        {#if hasActiveFilter}
          <button type="button" class="quiet-action" onclick={clearFilters}>Clear filters</button>
        {/if}
      </div>
      <div class="sort-wrap">
        <label for={`${uid}-sort`} class="muted">Sort</label>
        <select id={`${uid}-sort`} bind:value={sortBy}>
          <option value="progress">Closest to done</option>
          <option value="waiting">Waiting on me longest</option>
          <option value="updated">Last updated</option>
          <option value="credits">Most credits</option>
          <option value="newest">Newest</option>
        </select>
      </div>
    </div>

    {#if selectedIds.size > 0 || stopping}
      <div class="sheet bulk-bar" role="region" aria-label="Bulk run actions">
        {#if stopping}
          <span role="status">Stopping…</span>
        {:else if review}
          {@const visible = new Set(visibleRuns.map((run) => run.runId))}
          {@const shown = review.targets.filter((target) => visible.has(target.runId)).length}
          {@const hidden = review.targets.length - shown}
          <h2 id={`${uid}-stop-title`}>Review stop targets</h2>
          <strong id={`${uid}-stop-count`} data-numeric>{`${shown} visible, ${hidden} hidden by filters`}</strong>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (Allow keyboard scrolling through every reviewed attempt.) -->
          <ul class="stop-targets" tabindex="0" aria-labelledby={`${uid}-stop-title`} data-numeric>
            {#each review.targets as target (target.runId)}
              <li>
                <strong><bdi>{target.repoName}</bdi> #<bdi>{target.workItemKey}</bdi></strong>
                <span class="attempt">Attempt <bdi>{target.runId}</bdi></span>
                <span>{visible.has(target.runId) ? 'Visible' : 'Hidden by filters'}</span>
              </li>
            {/each}
          </ul>
          <p class="confirm-copy" id={`${uid}-stop-copy`}>
            Stop {plural(review.targets.length, 'run', 'runs')}? The factory won’t request more work. Pull requests stay open and remote work may continue.
          </p>
          <div class="bulk-actions">
            <button type="button" bind:this={cancelStop} aria-describedby={`${uid}-stop-count ${uid}-stop-copy`}
              onclick={() => void closeReview()}>Cancel</button>
            {#if hidden}
              <button type="button" onclick={() => keepVisible(visible)}>Keep visible only</button>
            {/if}
            <button type="button" class="danger-solid" onclick={() => void stopSelected()}>
              {`Confirm stop (${review.targets.length})`}
            </button>
          </div>
        {:else}
          <span data-numeric><strong>{selectedIds.size}</strong> selected</span>
          <div class="bulk-actions">
            <button type="button" class="quiet-action" onclick={clearSelection}>Clear</button>
            <button type="button" class="danger-action" bind:this={stopTrigger} disabled={!loader.currentAccess} onclick={() => void reviewStops()}>Stop runs</button>
          </div>
        {/if}
      </div>
    {/if}

    {#if activeGroups.length === 0 && groups.finished.length === 0}
      <div class="sheet state-panel">
        <p class="state-heading">{hasActiveFilter ? 'No runs match these filters' : 'No runs yet'}</p>
        <p class="muted">
          {hasActiveFilter ? 'Adjust or clear the filters to see other runs.' : 'Pick an open issue to start a team run and track its plan, pieces, reviews, and pull request here.'}
        </p>
        {#if hasActiveFilter}
          <div class="facets">
            {#if query.trim()}<button type="button" onclick={() => { query = ''; }}>Remove search: {query}</button>{/if}
            {#if stageFilter}<button type="button" onclick={() => { stageFilter = null; }}>Remove stage: {stageLabel(stageFilter)}</button>{/if}
            {#if needsOnly}<button type="button" onclick={() => { needsOnly = false; }}>Remove Needs you</button>{/if}
            {#if failedChecksOnly}<button type="button" onclick={() => { failedChecksOnly = false; }}>Remove Failed checks</button>{/if}
            {#if maxRoundsOnly}<button type="button" onclick={() => { maxRoundsOnly = false; }}>Remove All review rounds</button>{/if}
            {#if mirroredOnly}<button type="button" onclick={() => { mirroredOnly = false; }}>Remove Mirrored</button>{/if}
            {#if byocOnly}<button type="button" onclick={() => { byocOnly = false; }}>Remove BYOC</button>{/if}
          </div>
          <button type="button" class="control-link" onclick={clearFilters}>Clear filters</button>
        {:else}
          <a class="primary" href="/issues">Open Issues</a>
        {/if}
      </div>
    {:else}
      {#each activeGroups as group (group.id)}
        <section class="sheet group-sheet" aria-labelledby={`${uid}-g-${group.id}`} {@attach buffered.track}>
          <div class="group-head">
            <h2 id={`${uid}-g-${group.id}`}>{group.title}</h2>
            <span class="group-count muted" data-numeric>{group.runs.length}</span>
          </div>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="table-wrap compact-list" tabindex="0" role="region" aria-labelledby={`${uid}-g-${group.id}`}>
            <table class="runs-table active" data-numeric>
              <thead>
                <tr>
                  <th scope="col" class="sel-col"><span class="sr-only">Select</span></th>
                  <th scope="col">Run</th>
                  <th scope="col" class="map-col">
                    <span class="path">{#each pipelineStages as stage (stage.id)}<span>{stage.label}</span>{/each}</span>
                  </th>
                  <th scope="col" class="state-col">State</th>
                  <th scope="col" class="cost-col">Credits</th>
                  <th scope="col" class="action-col">Action</th>
                </tr>
              </thead>
              <tbody use:listKeys>
                {#each group.runs as run (run.runId)}
                  {@const firstPending = run.pendingItems[0]}
                  {@const oldest = oldestPendingAt(run)}
                  {@const pendingTarget = firstPending ? runPendingHref(run, firstPending) : null}
                  {@const checks = checksSummary(run)}
                  {@const mirroredActive = isMirroredRun(run.ownership, run.state)}
                  {@const current = pipelineStages.findIndex((stage) => stage.id === run.stage)}
                  <tr class:selected-row={selectedIds.has(run.runId)}>
                    <td class="sel-col">
                      <input type="checkbox" aria-label={`Select run #${run.workItemKey}`}
                        disabled={!selectable(run) || !!review || stopping}
                        checked={!mirroredActive && selectedIds.has(run.runId)}
                        onclick={(event) => toggleSelect(run.runId, visibleRuns, event.shiftKey)} />
                    </td>
                    <td class="title-cell">
                      <a data-row-primary use:remember href={`/runs/${encodeURIComponent(run.runId)}`}>
                        <span class="mono"><HighlightText text={`#${run.workItemKey}`} {query} /></span>
                        <span><HighlightText text={run.title} {query} /></span>
                      </a>
                      <div class="facts muted">
                        {#if shell.scope === null}<span><HighlightText text={run.repoName} {query} /></span>{/if}
                        <span class="chip">{workModeText(run.workMode)}</span>
                        {#if run.pull}
                          <a href={run.pull.url} target="_blank" rel="noreferrer">{`#${run.pull.number}`}</a>
                          <span>{pullStatusChip(run.pull.status)}</span>
                        {/if}
                        <span>Updated <When at={run.updatedAt} ago /></span>
                        {#if oldest}<span>Waiting since <When at={oldest} /></span>{/if}
                      </div>
                    </td>
                    <td class="map-col">
                      {#if current < 0}
                        <span class="hold">Held</span>
                      {:else}
                        <span class="path track" role="img" aria-label={`Current stage: ${pipelineStages[current]!.label}`}
                          class:decision={firstPending?.kind === 'decision'}>
                          {#each pipelineStages as stage, index (stage.id)}
                            <span class="station" class:reached={index < current}
                              aria-current={index === current ? 'step' : undefined} {@attach tooltip(stage.label)}>
                              <span class="node"></span>
                              <span class="stage-text">{stage.label}</span>
                            </span>
                          {/each}
                        </span>
                      {/if}
                    </td>
                    <td>
                      <StatusChip status={statusFor(run)} explain />
                      {#if mirroredActive}
                        <span class="chip mirrored-badge">{mirroredDeviceLabel(run.ownership)}</span>
                      {/if}
                      {#if run.pendingItems.length > 1}
                        <span class="more-count muted">
                          <PopoverCard label={`+${run.pendingItems.length - 1} more`}>
                            {#each run.pendingItems.slice(1) as item (item.id)}
                              {@const link = runPendingHref(run, item)}
                              {#if link.external}
                                <a href={link.href} target="_blank" rel="noreferrer">{item.label}: {item.actionLabel}
                                  <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d={icons.external} /></svg>
                                </a>
                              {:else}
                                <a use:remember={item.id} href={link.href}>{item.label}: {item.actionLabel}</a>
                              {/if}
                            {/each}
                          </PopoverCard>
                        </span>
                      {/if}
                      <div class="facts muted">
                        {#if run.pieces.length}<PiecesBar pieces={run.pieces} />{/if}
                        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Check detail on keyboard focus.) -->
                        <span tabindex="0" {@attach tooltip(checkBreakdown(run))} class:failed-checks={checks.failed}>Checks {checks.text}</span>
                      </div>
                    </td>
                    <td class="cost-col" {@attach tooltip(run.usage.measured === null ? 'Not yet measured' : undefined)}>
                      <span class="cost-label">Credits </span>{formatCreditsCompact(run.usage)}
                    </td>
                    <td>
                      {#if firstPending && pendingTarget}
                        {@const btnClass = firstPending.kind === 'decision' ? 'primary row-btn' : 'control-link row-btn'}
                        {#if pendingTarget.external}
                          <a class={btnClass} href={pendingTarget.href} target="_blank" rel="noreferrer">
                            <span>{firstPending.actionLabel}</span>
                            <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
                          </a>
                        {:else}
                          <a class={btnClass} use:remember={'action'} href={pendingTarget.href}>{firstPending.actionLabel}</a>
                        {/if}
                      {:else}
                        <a class="quiet-action row-btn" use:remember={'action'} href={`/runs/${encodeURIComponent(run.runId)}`}>Open</a>
                      {/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </section>
      {/each}

      {#if groups.finished.length > 0}
        {@const offerMatches = !finishedOpen && query.trim() && !activeGroups.length}
        <section class="sheet group-sheet" aria-labelledby={`${uid}-g-finished`}>
          <div class="group-head">
            <button type="button" class="collapse-btn" aria-expanded={finishedOpen} onclick={() => { finishedOpen = !finishedOpen; }}>
              <svg class:rotated={finishedOpen} aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.chevron} /></svg>
              <span id={`${uid}-g-finished`}>{offerMatches
                ? `Show ${plural(groups.finished.length, 'finished match', 'finished matches')}` : 'Recently finished'}</span>
              {#if !offerMatches}<span class="group-count muted" data-numeric>{groups.finished.length}</span>{/if}
            </button>
          </div>
          {#if finishedOpen}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <div class="table-wrap compact-list" tabindex="0" role="region" aria-labelledby={`${uid}-g-finished`}>
              <table class="runs-table" data-numeric>
                <thead>
                  <tr>
                    <th scope="col">Run</th>
                    {#if shell.scope === null}<th scope="col">Repository</th>{/if}
                    <th scope="col">Outcome</th>
                    <th scope="col">Pieces</th>
                    <th scope="col">PR</th>
                    <th scope="col">Credits</th>
                    <th scope="col">Finished</th>
                  </tr>
                </thead>
                <tbody use:listKeys>
                  {#each groups.finished as run (run.runId)}
                    <tr>
                      <td class="title-cell">
                        <a data-row-primary use:remember href={`/runs/${encodeURIComponent(run.runId)}`}>
                          <span class="mono"><HighlightText text={`#${run.workItemKey}`} {query} /></span>
                          <span><HighlightText text={run.title} {query} /></span>
                        </a>
                      </td>
                      {#if shell.scope === null}<td class="muted repo-cell"><HighlightText text={run.repoName} {query} /></td>{/if}
                      <td><StatusChip status={statusFor(run)} /></td>
                      <td><PiecesBar pieces={run.pieces} /></td>
                      <td>
                        {#if run.pull}
                          <a href={run.pull.url} target="_blank" rel="noreferrer">{`#${run.pull.number}`}</a>
                          <span class="muted">{pullStatusChip(run.pull.status)}</span>
                        {:else}
                          <span class="muted">—</span>
                        {/if}
                      </td>
                      <td>{formatCreditsCompact(run.usage)}</td>
                      <td class="muted"><When at={run.updatedAt} ago /></td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}
        </section>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .runs-page { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .stage-strip { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .stage-pill {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-height: var(--target);
    padding: 0 var(--space-3);
    border: 1px solid var(--line);
    background: var(--surface);
    font-size: var(--text-label);
  }
  .stage-pill[aria-pressed='true'] { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .pill-count { color: var(--muted); font-weight: 700; }
  .stage-pill[aria-pressed='true'] .pill-count { color: var(--action-hover); }

  .controls-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
  }
  .search-wrap { flex: 1 1 220px; min-inline-size: 0; }
  .search-wrap input { inline-size: 100%; }
  .facets { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .facet {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    min-height: var(--control);
    padding: 0 var(--space-3);
    border-color: var(--line);
    font-size: var(--text-label);
  }
  .facet[aria-pressed='true'] { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .sort-wrap { display: inline-flex; align-items: center; gap: var(--space-2); margin-inline-start: auto; font-size: var(--text-label); }

  .bulk-bar {
    position: sticky; top: var(--space-1); z-index: 2;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    background: var(--selection);
    border-color: var(--action);
  }
  .stop-targets {
    flex-basis: 100%; min-inline-size: 0; max-block-size: min(14rem, 30vh); overflow: auto;
    list-style: none; padding: 0; margin: 0; background: var(--surface); overflow-wrap: anywhere;
  }
  .stop-targets li {
    display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2);
    padding: var(--space-2) var(--space-3); border-block-end: 1px solid var(--line);
  }
  .attempt { margin-inline-end: auto; font: var(--text-label)/1.4 var(--mono); color: var(--muted); }
  .confirm-copy { margin: 0; font-weight: 600; color: var(--ink); }
  .bulk-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .danger-solid { border-color: var(--red-ink); background: var(--red-ink); color: var(--surface); }
  .danger-solid:hover:not(:disabled) { opacity: 0.92; background: var(--red-ink); }

  .group-head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
    border-block-end: 1px solid var(--line);
  }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .group-count { font-size: var(--text-label); font-weight: 650; }
  .collapse-btn {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    padding: 0;
    border: 0;
    background: transparent;
    font-size: var(--text-section);
    font-weight: 700;
  }
  .collapse-btn:hover { background: transparent; color: var(--action-hover); }
  .collapse-btn svg { inline-size: 16px; block-size: 16px; transform: rotate(-90deg); transition: transform var(--motion); }
  .collapse-btn svg.rotated { transform: none; }

  .table-wrap { container-type: inline-size; }
  .runs-table { inline-size: 100%; border-collapse: collapse; text-align: left; overflow-wrap: anywhere; }
  .runs-table.active { table-layout: fixed; }
  .runs-table th, .runs-table td { padding: 6px; border-block-start: 1px solid var(--line); vertical-align: middle; }
  .runs-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .runs-table tbody tr:hover { background: var(--quiet); }
  .runs-table tbody tr.selected-row { background: var(--selection); }
  .sel-col { inline-size: 32px; }
  .sel-col input { min-height: auto; inline-size: 16px; block-size: 16px; margin: 0; }
  .title-cell > a { display: flex; align-items: baseline; gap: var(--space-2); color: var(--ink); font-weight: 600; text-decoration: none; }
  .facts { display: flex; flex-wrap: wrap; align-items: center; gap: 2px var(--space-2); font-size: var(--text-label); margin-block-start: 3px; }
  .map-col { inline-size: 38%; }
  .state-col { inline-size: 16%; }
  .cost-col { inline-size: 8%; text-align: end; }
  .action-col { inline-size: 13%; }
  .path { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); text-align: center; align-items: center; }
  .station { position: relative; display: grid; justify-items: center; color: var(--line); }
  .station::before { content: ''; position: absolute; inset: 6px 0 auto; block-size: 2px; background: currentColor; }
  .station:first-child::before { inset-inline-start: 50%; }
  .station:last-child::before { inset-inline-end: 50%; }
  .station.reached { color: var(--action); }
  .station[aria-current]::after { content: ''; position: absolute; inset: 6px 50% auto 0; block-size: 2px; background: var(--action); }
  .station:first-child::after { display: none; }
  .node { z-index: 1; margin: 3px; inline-size: 8px; block-size: 8px; border-radius: 50%; border: 1px solid var(--stroke); background: var(--surface); }
  .reached .node { border-color: var(--action); background: var(--action); }
  [aria-current] .node { margin: 0; inline-size: 14px; block-size: 14px; border: 3px solid var(--action); }
  .decision [aria-current] .node { margin: 1px; inline-size: 12px; block-size: 12px; border: 2px solid var(--amber-ink); border-radius: 2px; transform: rotate(45deg); background: var(--amber-fill); }
  .hold { display: flex; align-items: center; gap: var(--space-3); color: var(--muted); }
  .hold::before, .hold::after { content: ''; flex: 1; border-block-start: 1px dashed var(--stroke); }
  .stage-text, .cost-label { display: none; }
  .title-cell a:hover { color: var(--link); text-decoration: underline; }
  .mono { font: var(--text-label)/1.4 var(--mono); color: var(--muted); flex: none; }
  .repo-cell { max-inline-size: 150px; }
  .more-count { display: inline-block; margin-inline-start: var(--space-1); font-size: var(--text-label); }
  .copy-note { font-size: var(--text-label); }
  .failed-checks { color: var(--red-ink); font-weight: 600; }
  .row-btn { font-size: var(--text-label); padding-inline: var(--space-2); white-space: normal; text-align: center; max-inline-size: 100%; }
  .ext-icon { inline-size: 13px; block-size: 13px; }
  @container (max-width: 800px) {
    .runs-table, tbody { display: block; }
    thead { position: absolute; clip-path: inset(50%); inline-size: 1px; overflow: hidden; }
    tr { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; padding: var(--space-3); border-block-start: 1px solid var(--line); }
    .runs-table td { padding: 0; border: 0; inline-size: auto; min-inline-size: 0; }
    .runs-table .title-cell { flex: 1 1 calc(100% - 36px); }
    .runs-table .map-col { flex-basis: 100%; }
    .cost-col { margin-inline-start: auto; }
    .cost-label, [aria-current] .stage-text { display: inline; color: var(--muted); font-size: var(--text-label); }
    .path { align-items: start; }
  }
  @media (prefers-reduced-motion: reduce) { .collapse-btn svg { transition: none; } }
</style>
