<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import When from '../format/When.svelte';
  import Coverage from '../shell/Coverage.svelte';
  import { useShell } from '../shell/context.js';
  import { icons } from '../shell/icons.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import SignedOutPanel from '../shell/SignedOutPanel.svelte';
  import { runStatus } from '../status/families.js';
  import StatusChip from '../status/StatusChip.svelte';
  import { normalizeRuntime, type Runtime } from '../../shared/runtimes.js';
  import {
    conflictStageLabel, formatCreditsCompact, isMirroredRun, isRunTerminal, mirroredDeviceLabel, pendingFamily,
    pipelineStages, pullStatusChip, readRunsOverview, runPendingHref, runProgressRank, scopeOverview,
    type ControlRoomRun, type RunStage, type RunsOverview,
  } from './control-room-client.js';
  import { createPageLoader } from './page-loader.svelte.js';
  import { runtimeOptions, runtimeText } from './labels.js';
  import { plural, scopeContextLabel } from '../work/scope-sync.js';
  import PiecesBar from './PiecesBar.svelte';
  import { stopRun } from './run-api.js';

  type SortKey = 'progress' | 'updated' | 'credits' | 'newest';
  const shell = useShell();
  const uid = $props.id();

  const initial = new URLSearchParams(location.search);
  let stageFilter = $state<RunStage | null>((initial.get('stage') as RunStage | null) ?? null);
  let needsOnly = $state(initial.get('needs') === '1');
  let failedChecksOnly = $state(initial.get('checks') === 'failed');
  let maxRoundsOnly = $state(initial.get('rounds') === 'max');
  let query = $state(initial.get('q') ?? '');
  let runtimeFilter = $state<Runtime | null>(normalizeRuntime(initial.get('runtime')));
  let sortBy = $state<SortKey>('progress');
  let finishedOpen = $state(initial.get('finished') === '1');

  const selectedIds = new SvelteSet<string>();
  let confirmingStop = $state(false);
  let stopping = $state(false);
  let bulkNote = $state('');

  const loader = createPageLoader<RunsOverview>(
    async (signal) => ({ data: await readRunsOverview('30d', signal) }),
    'Runs could not be loaded. Try again.',
    { pollMs: 30_000 },
  );

  function pruneSelection(overview: RunsOverview | null) {
    if (!overview || selectedIds.size === 0) return;
    const selectable = new Set(
      overview.runs
        .filter((run) => !isRunTerminal(run.state) && !isMirroredRun(run.ownership, run.state))
        .map((run) => run.runId),
    );
    for (const id of [...selectedIds]) {
      if (!selectable.has(id)) selectedIds.delete(id);
    }
    if (selectedIds.size === 0) confirmingStop = false;
  }

  $effect(() => {
    pruneSelection(loader.data);
  });

  const context = $derived.by(() => {
    const uncheckedCount = loader.data ? loader.data.unchecked.length : 0;
    const checkedCount = loader.data ? loader.data.repositories.length : 0;
    return scopeContextLabel(shell.scope, shell.scopeName, checkedCount, checkedCount + uncheckedCount);
  });

  const hasActiveFilter = $derived(
    stageFilter !== null || needsOnly || failedChecksOnly || maxRoundsOnly || query.trim().length > 0 ||
    runtimeFilter !== null,
  );

  function filterAndSort(runs: readonly ControlRoomRun[]): ControlRoomRun[] {
    const q = query.trim().toLowerCase();
    const list = runs.filter((run) => {
      if (runtimeFilter !== null && normalizeRuntime(run.runtime) !== runtimeFilter) return false;
      if (stageFilter !== null && run.stage !== stageFilter) return false;
      if (needsOnly && run.pendingItems.length === 0) return false;
      if (failedChecksOnly && !run.hasFailedChecks) return false;
      if (maxRoundsOnly && !run.usedAllReviewRounds) return false;
      if (q && !`#${run.workItemKey} ${run.title} ${run.repoName}`.toLowerCase().includes(q)) return false;
      return true;
    });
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
      else if (run.state === 'planning' || run.state === 'filing' || run.state === 'working' ||
        run.state === 'resolving_conflicts') working.push(run);
      else waiting.push(run);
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
    stageFilter = null;
    needsOnly = false;
    failedChecksOnly = false;
    maxRoundsOnly = false;
    query = '';
    setRuntimeFilter(null);
  }

  function setRuntimeFilter(runtime: Runtime | null) {
    runtimeFilter = runtime;
    const url = new URL(location.href);
    if (runtime === null) url.searchParams.delete('runtime');
    else url.searchParams.set('runtime', runtime);
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
    shell.locationChanged();
  }

  function toggleSelect(runId: string) {
    if (selectedIds.has(runId)) selectedIds.delete(runId);
    else selectedIds.add(runId);
    if (selectedIds.size === 0) confirmingStop = false;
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
    pruneSelection(loader.data);
    const targets = [...selectedIds];
    if (targets.length === 0 || stopping) return;
    stopping = true;
    bulkNote = '';
    let stoppedCount = 0;
    let failedCount = 0;
    for (const runId of targets) {
      try {
        await stopRun(runId, loader.signal);
        stoppedCount += 1;
        selectedIds.delete(runId);
      } catch {
        failedCount += 1;
      }
    }
    stopping = false;
    confirmingStop = false;
    bulkNote = failedCount === 0
      ? `Stopping ${plural(stoppedCount, 'run', 'runs')}.`
      : `Stopping ${stoppedCount} runs; ${failedCount} could not be stopped.`;
    await loader.load();
    shell.refreshSummary?.();
  }
</script>

<div class="runs-page">
  <PageHeader title="Runs" {context}>
    {#snippet actions()}
      <button type="button" onclick={() => void loader.load()} disabled={loader.loading}>Refresh</button>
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
  {:else if !loader.data}
    <div class="sheet state-panel" aria-busy="true"><p class="muted">Loading runs…</p></div>
  {:else}
    {@const overview = loader.data}
    {@const scoped = scopeOverview(overview, shell.scope)}
    {@const unchecked = overview.unchecked}
    {@const checkedCount = overview.repositories.length}
    {@const stageCounts = [
      ...pipelineStages.map((stage) => ({ id: stage.id as RunStage, label: stage.label, count: scoped.inFlight.filter((r) => r.stage === stage.id).length })),
      { id: 'held' as RunStage, label: 'Held', count: scoped.inFlight.filter((r) => r.stage === 'held').length },
    ]}
    {@const filtered = filterAndSort(scoped.runs)}
    {@const grouped = partitionRuns(filtered)}
    {@const activeGroups = grouped.active}
    {@const groups = { finished: grouped.finished }}
    {#if loader.errorText}
      <p class="notice" role="alert">{loader.errorText} <button type="button" class="quiet-action" onclick={() => void loader.load()}>Retry</button></p>
    {/if}
    {#if bulkNote}
      <p class="notice" role="status">{bulkNote}</p>
    {/if}
          {#if scoped.otherNeedsYouRuns > 0}
            <p class="notice cross-scope">
              {`${plural(scoped.otherNeedsYouRuns, 'more run needs', 'more runs need')} you in other repositories.`}
              <button type="button" class="quiet-action" onclick={() => shell.setScope(null)}>Show all repositories</button>
            </p>
          {/if}

    <Coverage {unchecked} checked={checkedCount} onChecked={() => void loader.load()} />

    <div class="stage-strip" role="group" aria-label="Filter by stage">
      <button type="button" class="stage-pill" aria-pressed={stageFilter === null} onclick={() => { stageFilter = null; }}>
        <span>All active</span>
        <span class="pill-count" data-numeric>{scoped.inFlight.length}</span>
      </button>
      {#each stageCounts as stage (stage.id)}
        <button type="button" class="stage-pill" aria-pressed={stageFilter === stage.id}
          onclick={() => { stageFilter = stageFilter === stage.id ? null : stage.id; }}>
          <span>{stage.label}</span>
          <span class="pill-count" data-numeric>{stage.count}</span>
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
        {#if hasActiveFilter}
          <button type="button" class="quiet-action" onclick={clearFilters}>Clear filters</button>
        {/if}
      </div>
      <div class="runtime-wrap">
        <label for={`${uid}-runtime`} class="muted">Runtime</label>
        <select id={`${uid}-runtime`} value={runtimeFilter ?? ''}
          onchange={(event) => setRuntimeFilter(normalizeRuntime(event.currentTarget.value))}>
          <option value="">All</option>
          {#each runtimeOptions as runtime (runtime.value)}
            <option value={runtime.value}>{runtime.label}</option>
          {/each}
        </select>
      </div>
      <div class="sort-wrap">
        <label for={`${uid}-sort`} class="muted">Sort</label>
        <select id={`${uid}-sort`} bind:value={sortBy}>
          <option value="progress">Closest to done</option>
          <option value="updated">Last updated</option>
          <option value="credits">Most credits</option>
          <option value="newest">Newest</option>
        </select>
      </div>
    </div>

    {#if selectedIds.size > 0}
      <div class="sheet bulk-bar" role="region" aria-label="Bulk run actions">
        {#if confirmingStop}
          <p class="confirm-copy">
            {`Stop ${plural(selectedIds.size, 'run', 'runs')}? Software Factory will post no further requests to Copilot and leave existing pull requests open.`}
          </p>
          <div class="bulk-actions">
            <button type="button" onclick={() => { confirmingStop = false; }} disabled={stopping}>Cancel</button>
            <button type="button" class="danger-solid" onclick={() => void stopSelected()} disabled={stopping}>
              {stopping ? 'Stopping…' : `Confirm stop (${selectedIds.size})`}
            </button>
          </div>
        {:else}
          <span data-numeric><strong>{selectedIds.size}</strong> selected</span>
          <div class="bulk-actions">
            <button type="button" class="quiet-action" onclick={() => selectedIds.clear()}>Clear</button>
            <button type="button" class="danger-action" onclick={() => { confirmingStop = true; }}>Stop runs</button>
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
          <button type="button" class="control-link" onclick={clearFilters}>Clear filters</button>
        {:else}
          <a class="primary" href="/issues">Open Issues</a>
        {/if}
      </div>
    {:else}
      {#each activeGroups as group (group.id)}
        <section class="sheet group-sheet" aria-labelledby={`${uid}-g-${group.id}`}>
          <div class="group-head">
            <h2 id={`${uid}-g-${group.id}`}>{group.title}</h2>
            <span class="group-count muted" data-numeric>{group.runs.length}</span>
          </div>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="table-wrap compact-list" tabindex="0" role="region" aria-labelledby={`${uid}-g-${group.id}`}>
            <table class="runs-table" data-numeric>
              <thead>
                <tr>
                  <th scope="col" class="sel-col"><span class="sr-only">Select</span></th>
                  <th scope="col">Run</th>
                  {#if shell.scope === null}<th scope="col">Repository</th>{/if}
                  <th scope="col">Runtime</th>
                  <th scope="col">State</th>
                  <th scope="col">Pieces</th>
                  <th scope="col">PR</th>
                  <th scope="col">Checks</th>
                  <th scope="col">Credits</th>
                  <th scope="col">Age</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {#each group.runs as run (run.runId)}
                  {@const firstPending = run.pendingItems[0]}
                  {@const pendingTarget = firstPending ? runPendingHref(run, firstPending) : null}
                  {@const checks = checksSummary(run)}
                  {@const mirroredActive = isMirroredRun(run.ownership, run.state)}
                  <tr class:selected-row={selectedIds.has(run.runId)}>
                    <td class="sel-col">
                      <input type="checkbox" aria-label={`Select run #${run.workItemKey}`}
                        disabled={mirroredActive}
                        checked={!mirroredActive && selectedIds.has(run.runId)} onchange={() => toggleSelect(run.runId)} />
                    </td>
                    <td class="title-cell">
                      <a href={`/runs/${encodeURIComponent(run.runId)}`}>
                        <span class="mono">{`#${run.workItemKey}`}</span>
                        <span>{run.title}</span>
                      </a>
                    </td>
                    {#if shell.scope === null}<td class="muted repo-cell">{run.repoName}</td>{/if}
                    <td><span class="chip runtime-badge" class:unknown={runtimeText(run.runtime) === 'Unknown'}>{runtimeText(run.runtime)}</span></td>
                    <td>
                      <StatusChip status={statusFor(run)} />
                      {#if mirroredActive}
                        <span class="chip mirrored-badge">{mirroredDeviceLabel(run.ownership)}</span>
                      {/if}
                      {#if run.pendingItems.length > 1}
                        <span class="more-count muted">{`+${run.pendingItems.length - 1} more`}</span>
                      {/if}
                    </td>
                    <td><PiecesBar pieces={run.pieces} /></td>
                    <td>
                      {#if run.pull}
                        <a href={run.pull.url} target="_blank" rel="noreferrer">{`#${run.pull.number}`}</a>
                        <span class="muted">{pullStatusChip(run.pull.status)}</span>
                      {:else}
                        <span class="muted">—</span>
                      {/if}
                    </td>
                    <td class:failed-checks={checks.failed}>{checks.text}</td>
                    <td title={run.usage.measured === null ? 'Not yet measured' : undefined}>{formatCreditsCompact(run.usage)}</td>
                    <td class="muted"><When at={run.updatedAt} /></td>
                    <td>
                      {#if firstPending && pendingTarget}
                        {@const btnClass = firstPending.kind === 'decision' ? 'primary row-btn' : 'control-link row-btn'}
                        {#if pendingTarget.external}
                          <a class={btnClass} href={pendingTarget.href} target="_blank" rel="noreferrer">
                            <span>{firstPending.actionLabel}</span>
                            <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
                          </a>
                        {:else}
                          <a class={btnClass} href={pendingTarget.href}>{firstPending.actionLabel}</a>
                        {/if}
                      {:else}
                        <a class="quiet-action row-btn" href={`/runs/${encodeURIComponent(run.runId)}`}>Open</a>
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
        <section class="sheet group-sheet" aria-labelledby={`${uid}-g-finished`}>
          <div class="group-head">
            <button type="button" class="collapse-btn" aria-expanded={finishedOpen} onclick={() => { finishedOpen = !finishedOpen; }}>
              <svg class:rotated={finishedOpen} aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.chevron} /></svg>
              <span id={`${uid}-g-finished`}>Recently finished</span>
              <span class="group-count muted" data-numeric>{groups.finished.length}</span>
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
                    <th scope="col">Runtime</th>
                    <th scope="col">Outcome</th>
                    <th scope="col">Pieces</th>
                    <th scope="col">PR</th>
                    <th scope="col">Credits</th>
                    <th scope="col">Finished</th>
                  </tr>
                </thead>
                <tbody>
                  {#each groups.finished as run (run.runId)}
                    <tr>
                      <td class="title-cell">
                        <a href={`/runs/${encodeURIComponent(run.runId)}`}>
                          <span class="mono">{`#${run.workItemKey}`}</span>
                          <span>{run.title}</span>
                        </a>
                      </td>
                      {#if shell.scope === null}<td class="muted repo-cell">{run.repoName}</td>{/if}
                      <td><span class="chip runtime-badge" class:unknown={runtimeText(run.runtime) === 'Unknown'}>{runtimeText(run.runtime)}</span></td>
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
  .runs-page { display: grid; gap: var(--space-4); }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .cross-scope { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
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
  .runtime-wrap, .sort-wrap { display: inline-flex; align-items: center; gap: var(--space-2); font-size: var(--text-label); }
  .sort-wrap { margin-inline-start: auto; }

  .bulk-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    background: var(--selection);
    border-color: var(--action);
  }
  .confirm-copy { margin: 0; font-weight: 600; color: var(--ink); }
  .bulk-actions { display: flex; align-items: center; gap: var(--space-2); }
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

  .table-wrap { overflow-x: auto; }
  .runs-table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .runs-table th, .runs-table td { padding: 6px var(--space-3); border-block-start: 1px solid var(--line); vertical-align: middle; white-space: nowrap; }
  .runs-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .runs-table tbody tr:hover { background: var(--quiet); }
  .runs-table tbody tr.selected-row { background: var(--selection); }
  .sel-col { inline-size: 32px; }
  .sel-col input { min-height: auto; inline-size: 16px; block-size: 16px; margin: 0; }
  .title-cell { min-inline-size: 200px; max-inline-size: 340px; }
  .title-cell a { display: flex; align-items: baseline; gap: var(--space-2); color: var(--ink); font-weight: 600; text-decoration: none; }
  .title-cell a span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .title-cell a:hover { color: var(--link); text-decoration: underline; }
  .mono { font: var(--text-label)/1.4 var(--mono); color: var(--muted); flex: none; }
  .repo-cell { max-inline-size: 150px; overflow: hidden; text-overflow: ellipsis; }
  .runtime-badge { color: var(--ink); background: var(--quiet); border-color: var(--line); }
  .runtime-badge.unknown { color: var(--muted); }
  .more-count { margin-inline-start: var(--space-1); font-size: var(--text-label); }
  .failed-checks { color: var(--red-ink); font-weight: 600; }
  .row-btn { font-size: var(--text-label); padding-inline: var(--space-3); white-space: nowrap; }
  .ext-icon { inline-size: 13px; block-size: 13px; }
  @media (prefers-reduced-motion: reduce) { .collapse-btn svg { transition: none; } }
</style>
