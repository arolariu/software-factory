<script module lang="ts">
  import type { ControlRoomRunDto } from '../../../shared/slices/runs/schemas.js';
  import type { PullRequestRowDto } from '../../../shared/slices/pull-requests/schemas.js';
  import type { fetchScopedPullsSnapshot, PullsData, ScopedPull } from './api.js';
  import { createQueueRefresh } from '../../shell/queue/queue-refresh.svelte.js';
  import { defineQueue } from '../../shell/context.js';
  import CrossScopeNotice, { type ElsewhereBookmark } from '../../shell/ui/CrossScopeNotice.svelte';

  type PullSortKey = 'default' | 'active_run' | 'ready_first' | 'title';
  const usePullQueue = defineQueue<{
    sort: PullSortKey;
    elsewhere: ElsewhereBookmark;
    stateFilter: 'active' | 'closed'; query: string; originFilter: 'all' | PullRequestRowDto['origin']; draftOnly: boolean;
    filtersOpen: boolean; repository: string; runFilter: string; checkFilter: string; prFilter: string; expandedKey: string | null;
  }>();
</script>

<script lang="ts">
  import {
    checkBreakdown, formatCreditsCompact, isMirroredRun, isRunTerminal, mirroredDeviceLabel, pendingFamily, readRunsOverview, resolvePullRequestRun,
  } from '../runs/control-room-client.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import { useShell } from '../../shell/context.js';
  import PullPanel from './PullPanel.svelte';
  import { requestVersion } from '../../shell/http/client.js';
  import { createContinuation } from '../../shell/queue/continuation.svelte.js';
  import SignedOutPanel from '../../shell/layout/SignedOutPanel.svelte';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import Coverage from '../../shell/ui/Coverage.svelte';
  import { icons } from '../../shell/ui/icons.js';
  import { listKeys, queueKeys } from '../../shell/ui/keys.js';
  import { tooltip } from '../../shell/ui/tooltip.svelte.js';
  import CopyButton from '../../shell/ui/CopyButton.svelte';
  import MiddleTruncate from '../../shell/ui/MiddleTruncate.svelte';
  import HighlightText from '../../shell/ui/HighlightText.svelte';
  import { createFilterReset, hiddenMatch } from '../../shell/queue/queue-filters.svelte.js';
  import { createQueueInspection } from '../../shell/queue/queue-inspection.svelte.js';
  import StatusChip from '../../shell/ui/StatusChip.svelte';
  import { runStatus, type Status } from '../../shell/ui/status-families.js';
  import When from '../../shell/ui/When.svelte';
  import {
    loadMoreSnapshotPages, plural, scopeContextLabel, syncConnections, syncDetails,
    failedSyncTargets, mergeSync, type SyncConnectionsResult, type TruncatedSnapshot,
  } from '../../shell/queue/scope-sync.js';
  import {
    ACTIVE_PULL_REQUEST_STATUS_FILTERS,
    CLOSED_PULL_REQUEST_STATUS_FILTERS,
    PULL_REQUEST_CHECK_FILTERS,
    PULL_REQUEST_ORIGIN_LABELS,
    PULL_REQUEST_RUNS_OVERVIEW_RANGE,
    PULL_REQUESTS_POLL_MS,
  } from './constants.js';

  const { read }: { read: typeof fetchScopedPullsSnapshot } = $props();
  const shell = useShell();
  const uid = $props.id();
  const runReads = requestVersion();
  const origins = PULL_REQUEST_ORIGIN_LABELS;

  const { saved, remember } = usePullQueue(() => ({
    stateFilter, query, originFilter, draftOnly, filtersOpen, repository, runFilter, checkFilter, prFilter, expandedKey, sort, elsewhere,
  }));
  let stateFilter = $state<'active' | 'closed'>(saved?.stateFilter ?? 'active');
  let query = $state(saved?.query ?? '');
  let sort = $state<PullSortKey>(saved?.sort ?? 'default');
  let elsewhere = $state.raw(saved?.elsewhere ?? null);
  let originFilter = $state<'all' | PullRequestRowDto['origin']>(saved?.originFilter ?? 'all');
  let draftOnly = $state(saved?.draftOnly ?? false);
  let filtersOpen = $state(saved?.filtersOpen ?? false);
  let repository = $state(saved?.repository ?? '');
  let runFilter = $state(saved?.runFilter ?? '');
  let checkFilter = $state(saved?.checkFilter ?? '');
  let prFilter = $state(saved?.prFilter ?? '');
  let runRead = $state<'Loading' | 'Unavailable' | 'No run'>('Loading');
  const filtering = $derived(!!(repository || runFilter || checkFilter || prFilter || query || draftOnly || originFilter !== 'all'));
  let syncing = $state(false);
  let syncNote = $state('');
  const syncView = $derived({ scope: shell.scope, stateFilter, version: shell.accessVersion });
  let lastView = $state.raw<typeof syncView>();
  let lastSync = $state.raw<SyncConnectionsResult>();
  let rowsOverride = $state<ScopedPull[] | null>(null);
  let remainingTruncated = $state<TruncatedSnapshot[] | null>(null);
  let runs = $state<ControlRoomRunDto[]>([]);
  let runsRead: Promise<void> | null = null;
  let lookup: AbortController | undefined;
  const continuation = createContinuation();

  let expandedKey = $state<string | null>(saved?.expandedKey ?? null);
  let openLinkedReview = $state(true);

  function loadRuns(signal: AbortSignal) {
    if (runsRead !== null || signal.aborted) return;
    const ticket = runReads.next();
    const owner = shell.drafts, version = shell.accessVersion;
    lookup = new AbortController();
    const request = AbortSignal.any([signal, lookup.signal]);
    const current = () => runReads.current(ticket) && !request.aborted && owner === shell.drafts && version === shell.accessVersion;
    if (runRead === 'Unavailable') runRead = 'Loading';
    runsRead = readRunsOverview(PULL_REQUEST_RUNS_OVERVIEW_RANGE, request).then((overview) => {
      if (!current()) return;
      if (!Array.isArray(overview?.runs)) throw new Error('Invalid run overview');
      runs.splice(0, runs.length, ...overview.runs);
      runRead = 'No run';
    }).catch(() => {
      if (!current()) return;
      runs.length = 0;
      runRead = 'Unavailable';
    }).finally(() => {
      if (runReads.current(ticket)) runsRead = null;
    });
  }

  const loader = createPageLoader<PullsData>(
    { key: 'factory:pulls', source: () => {
      const request = read;
      return (signal) => {
        background.beginRead();
        const snapshot = request(shell.scope, stateFilter, signal, background.depth);
        loadRuns(loader.signal);
        return snapshot;
      };
    } },
    'Pull requests could not be loaded. Try again.',
    {
      watchScope: true,
      pollMs: PULL_REQUESTS_POLL_MS,
      pollWhile: (d) => !editing && !continuation.state.loading && !syncing &&
        (d.unsynced.length > 0 || d.syncing.length > 0 || d.failed.length > 0),
      onData: (data) => {
        background.accepted(data.fetched);
        rowsOverride = null;
        remainingTruncated = null;
      },
      onBeforeLoad: (cause) => {
        openLinkedReview = cause !== 'poll';
        if (cause !== 'poll') background.depth.clear();
        continuation.reset();
        if (cause === 'poll') return;
        if (cause === 'scope' || cause === 'access') {
          lookup?.abort();
          runsRead = null;
        }
        runs.length = 0;
        runRead = 'Loading';
        expandedKey = null;
        rowsOverride = null;
        remainingTruncated = null;
      },
    },
  );

  const background = createQueueRefresh({
    source: 'pull_requests', signal: loader.signal,
    readFailed: () => !!loader.errorText,
    connections: () => loader.data?.connections ?? [], scope: () => shell.scope, authorized: () => !!loader.currentAccess,
    view: () => `${shell.scope}:${stateFilter}:${shell.accessVersion}`,
    fetched: () => loader.data?.fetched,
    blocked: () => !!((editing && loader.currentAccess) || continuation.state.loading || loader.pending || syncing),
    refresh: () => loader.load(false, 'poll'),
    signedOut: loader.markSignedOut,
  });
  const scopeParts = $derived(background.scope);
  const writable = $derived(scopeParts.checked.filter(c => c.provider === 'local_git' || (c.provider === 'github' && c.host === 'github.com')));
  let creating = $state(false);
  let composer = $state<ReturnType<typeof PullPanel>>();
  let editor = $state<ReturnType<typeof PullPanel>>();
  let linkedEditor = $state<ReturnType<typeof PullPanel>>();
  const editing = $derived(composer?.dirty() || editor?.dirty() || linkedEditor?.dirty());
  const composerId = $derived(composer?.draftConnection());
  const composerTargets = $derived(background.manual.filter(c => writable.includes(c) ||
    (c.id === composerId && background.expired.has(c.id))));
  async function mayDiscard() {
    return shell.confirm?.({
      title: 'Discard pull request changes?',
      message: 'Unsaved changes will be lost. Submitted actions are not cancelled.',
      tone: 'danger', cancelLabel: 'Keep editing', confirmLabel: 'Discard changes',
    });
  }

  async function toggleComposer() {
    if (composer?.dirty() && !await mayDiscard()) return;
    creating = !creating;
    notice = '';
  }
  let notice = $state('');
  async function refreshPull(id: string, message: string) {
    const connection = writable.find(c => c.id === id);
    if (!connection || !loader.currentAccess) return;
    notice = message;
    const view = syncView;
    try {
      const result = await syncConnections([connection], loader.signal, true, { trigger: 'automatic' });
      if (view !== syncView) return;
      if (!result.successful) notice = `${message} Sync the queue again to see the change.`;
      await loader.load(false, 'poll');
    } catch {
      if (view === syncView) notice = `${message} Sync the queue again to see the change.`;
    }
  }
  const attention = $derived(loader.currentAccess && loader.data && shell.pulse?.otherScopeNeedsYou(shell.scope, loader.data));
  const context = $derived(scopeContextLabel(shell.scope, shell.scopeName, scopeParts.checked.length, scopeParts.inScope.length));
  const rowId = (connectionId: string, key: string) => `${connectionId}::${key}`;
  const rows = $derived((rowsOverride ?? loader.data?.rows ?? []).filter(r => !background.withheld.has(r.connection.id) ||
    (background.expired.has(r.connection.id) && expandedKey === rowId(r.connection.id, r.item.key) && editor?.dirty())));
  const link = new URLSearchParams(location.search);
  const linkedKey = link.get('pull');
  const linkedRepo = $derived(background.manual.find(c => c.provider === 'local_git' && c.repoId === link.get('repo') &&
    (!background.withheld.has(c.id) || (background.expired.has(c.id) && linkedEditor?.dirty()))));
  const linkedEntry = $derived(rows.find(r => r.connection.id === linkedRepo?.id &&
    r.item.key === linkedKey && r.item.url.startsWith('/pull-requests?')));
  let openedLink = false;
  $effect(() => {
    if (!openedLink && linkedEntry) {
      expandedKey = rowId(linkedEntry.connection.id, linkedEntry.item.key);
      openedLink = true;
    }
  });
  const linked = $derived(rows.map((entry) => {
    const run = resolvePullRequestRun(entry.connection.id, entry.item, runs);
    const pieces = run?.pieces ?? [];
    const checks = !run ? runRead : run.hasFailedChecks || pieces.some((p) => p.checks === 'failed') ? 'Failed'
      : pieces.some((p) => p.checks === 'pending' || p.checks === 'awaiting_approval') ? 'Pending'
      : pieces.length && pieces.every((p) => p.checks === 'passed') ? 'Passed' : 'Unknown';
    return { ...entry, run, checks, pieces };
  }));
  const matching = $derived(linked.filter(({ connection, item, checks, run }) => {
    if (expandedKey === rowId(connection.id, item.key) && editor?.dirty()) return true;
    if (repository && connection.id !== repository) return false;
    if (originFilter !== 'all' && item.origin !== originFilter) return false;
    if (draftOnly && !item.draft) return false;
    if (prFilter && prChip(item).label !== prFilter) return false;
    if (checkFilter && checks !== checkFilter) return false;
    if (runFilter === 'linked' && !run) return false;
    if (runFilter === 'none' && (run || runRead !== 'No run')) return false;
    if (runFilter === 'pending' && !run?.pendingItems?.length) return false;
    const q = query.trim().toLowerCase();
    return !q || `#${item.key} ${item.title} ${item.sourceBranch} ${item.targetBranch} ${connection.name}`.toLowerCase().includes(q);
  }));
  function priority(run: ControlRoomRunDto | null | undefined) {
    return !run || isRunTerminal(run.state) ? 0 : run.pendingItems?.length ? 2 : 1;
  }
  const ordered = $derived(sort === 'default' ? matching : matching.toSorted((a, b) => {
    if (sort === 'title') return a.item.title.localeCompare(b.item.title);
    if (sort === 'ready_first') return Number(a.item.draft) - Number(b.item.draft);
    return priority(b.run) - priority(a.run);
  }));
  const inspection = createQueueInspection(() => ordered, (r) => rowId(r.connection.id, r.item.key),
    () => JSON.stringify([shell.scope, stateFilter, query, sort, originFilter, draftOnly, repository, runFilter, checkFilter, prFilter]), {
      expanded: () => expandedKey, close: () => { expandedKey = null; },
      checked: () => background.manual.filter(c => !background.withheld.has(c.id) ||
        (background.expired.has(c.id) && editor?.draftConnection() === c.id)),
      partial: () => remainingTruncated ?? loader.data?.truncated ?? [],
      unavailable: () => loader.data ? [...loader.data.failed, ...loader.data.unsynced, ...loader.data.syncing] : [],
    });
  const filtered = $derived(inspection.rows);
  $effect(() => {
    if (loader.data && repository && !scopeParts.checked.some((connection) => connection.id === repository)) repository = '';
  });

  function loadMore(list: readonly TruncatedSnapshot[], current: readonly ScopedPull[]) {
    return continuation.load(loader, (signal) => loadMoreSnapshotPages<PullRequestRowDto>(
      list,
      (conn) => `/api/connections/${encodeURIComponent(conn.id)}/pull-requests?state=${stateFilter}`,
      signal,
      background.depth,
    ), (more) => {
      background.more(list);
      rowsOverride = [...current.filter((r) => !more.reloadedIds.has(r.connection.id)), ...more.entries];
      remainingTruncated = more.truncated;
    });
  }

  let searchInput = $state<HTMLInputElement>();
  const clearFilters = createFilterReset(() => stateFilter,
    () => ({ query, originFilter, draftOnly, repository, runFilter, checkFilter, prFilter }),
    (values) => { ({ query, originFilter, draftOnly, repository, runFilter, checkFilter, prFilter } = values); },
    { query: '', originFilter: 'all', draftOnly: false, repository: '', runFilter: '', checkFilter: '', prFilter: '' });
  const extras = $derived([
    { label: 'Origin', value: originFilter === 'other' || originFilter === 'unknown' ? origins[originFilter] : '', remove: () => { originFilter = 'all'; } },
    { label: 'Repository', value: scopeParts.checked.find((c) => c.id === repository)?.name, remove: () => { repository = ''; } },
    { label: 'PR status', value: prFilter, remove: () => { prFilter = ''; } },
    { label: 'Run', value: runFilter === 'pending' ? 'Needs you' : runFilter === 'none' ? 'No run' : runFilter ? 'Linked' : '', remove: () => { runFilter = ''; } },
    { label: 'Checks', value: checkFilter, remove: () => { checkFilter = ''; } },
  ].filter(({ value }) => value));

  function prChip(pull: PullRequestRowDto): Status {
    if (pull.state === 'merged') return { family: 'done', label: 'Merged' };
    if (pull.state === 'closed') return { family: 'stopped', label: 'Closed' };
    return pull.draft ? { family: 'waiting', label: 'Draft' } : { family: 'ready', label: 'Open' };
  }

  async function togglePull(entry: ScopedPull) {
    if (editor?.dirty() && !await mayDiscard()) return;
    const id = rowId(entry.connection.id, entry.item.key);
    expandedKey = expandedKey === id ? null : id;
  }

  const idle = $derived(background.manual.filter((c) => !loader.data?.syncing.some((s) => s.id === c.id)));
  const retryTargets = $derived(lastSync && lastView === syncView && loader.currentAccess ? failedSyncTargets(lastSync, idle) : []);
  async function syncScope(onlyFailed = false) {
    const targets = onlyFailed ? retryTargets : idle;
    if (syncing || !targets.length) return;
    const view = syncView, previous = onlyFailed ? lastSync : undefined;
    syncing = true;
    syncNote = '';
    lastSync = undefined;
    lastView = view;
    try {
      if (!loader.currentAccess) await loader.load(false, 'poll');
      const result = await trackAction('ui.action.work.repo_sync', {
        'ui.component': 'PullRequestsPage',
        count: targets.length,
        ...(targets.length === 1 ? { 'connection.id': targets[0]!.id } : {}),
      }, () => syncConnections(targets, loader.signal, true, {
        onProgress: (current, total, name) => {
          const target = targets[current - 1]!;
          if (view !== syncView || !loader.currentAccess ||
            !idle.some((c) => c.id === target.id && c.repoId === target.repoId && c.generation === target.generation)) {
            throw new DOMException('Sync view changed', 'AbortError');
          }
          syncNote = `Syncing ${current} of ${plural(total, 'repository', 'repositories')} (${name})…`;
        },
      }));
      if (view !== syncView || loader.signal.aborted) return;
      lastSync = mergeSync(previous, result);
      syncNote = lastSync.message;
      if (editor?.dirty()) await loader.load(false, 'poll');
      else await loader.load();
    } catch {
      syncNote = 'Sync could not be started. Try again.';
    } finally {
      syncing = false;
    }
  }

  async function switchState(next: 'active' | 'closed') {
    if (stateFilter === next) return;
    if (editing && !await mayDiscard()) return;
    background.depth.clear();
    prFilter = '';
    rowsOverride = null;
    stateFilter = next;
    void trackAction('ui.action.work.filter_change', {
      'ui.component': 'PullRequestsPage',
      'operation.name': next,
    }, () => loader.load(true));
  }
</script>

<div class="work-page" use:queueKeys>
  <div class="query-bar">
      <h1 {@attach tooltip(context)}>Pull requests</h1>
      {#if loader.data}<span class="muted count-meta" data-numeric>{plural(filtered.length, 'PR', 'PRs')}</span>{/if}
      <div class="seg-toggle" role="group" aria-label="Pull request state">
        <button type="button" aria-pressed={stateFilter === 'active'} onclick={() => switchState('active')}>Active</button>
        <button type="button" aria-pressed={stateFilter === 'closed'} onclick={() => switchState('closed')}>Closed</button>
      </div>
      {#if loader.data?.connections.length}
        <input class="search-input" aria-label="Search pull requests" type="search" bind:this={searchInput} bind:value={query} placeholder="Filter by #number, title, branch, or repository…" />
        <div class="facets" role="group" aria-label="Pull request filters">
          <button type="button" class="facet" aria-pressed={originFilter === 'factory'}
            onclick={() => { originFilter = originFilter === 'factory' ? 'all' : 'factory'; }}>Factory</button>
          <button type="button" class="facet" aria-pressed={originFilter === 'mine'}
            onclick={() => { originFilter = originFilter === 'mine' ? 'all' : 'mine'; }}>Mine</button>
          <button type="button" class="facet" aria-pressed={draftOnly} onclick={() => { draftOnly = !draftOnly; }}>Draft</button>
          <button type="button" class="facet" aria-expanded={filtersOpen} aria-controls={`${uid}-filters`}
            onclick={() => { filtersOpen = !filtersOpen; }}>
            Filters{!filtersOpen && extras.length ? ` (${extras.length})` : ''}
            <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d={icons.chevron}/></svg>
          </button>
        </div>
      {/if}
      {#if !loader.signedOut && background.manual.length > 0}
        {#if loader.currentAccess && writable.length}
          <button class="primary" type="button" aria-expanded={creating} onclick={toggleComposer}>New pull request</button>
        {/if}
        <button type="button" data-sync onclick={() => void syncScope()} disabled={syncing || !idle.length}>
          {syncing ? 'Syncing…' : 'Sync'}
        </button>
      {/if}
  </div>

  {#if background.message}<p class="notice" role="status">{background.message}</p>{/if}
  {#if loader.signedOut}
    <SignedOutPanel
      heading="Sign in to track pull requests"
      detail="Sign in with GitHub in Settings to inspect pull requests and factory provenance across repositories."
    />
  {:else if loader.errorText && !loader.data}
    <div class="sheet state-panel">
      <p class="state-heading">Pull requests are unavailable</p>
      <p class="muted">{loader.errorText}</p>
      <button type="button" class="primary" onclick={() => void loader.load()}>Retry</button>
    </div>
  {:else if !loader.data}
    <div class="sheet state-panel" aria-busy="true"><p class="muted">Loading pull requests…</p></div>
  {:else if loader.data.connections.length === 0}
    <div class="sheet state-panel">
      <p class="state-heading">No repositories connected</p>
      <p class="muted">Connect a repository in Settings to inspect its pull requests and runs.</p>
      <a class="primary" href="/settings/repository">Connect a repository</a>
    </div>
  {:else}
    {@const notSyncedRepos = loader.data.unsynced}
    {@const syncingRepos = loader.data.syncing}
    {@const failedRepos = loader.data.failed}
    {@const truncatedRepos = remainingTruncated ?? loader.data.truncated}
    {#if notice}<p class="notice" role="status">{notice}</p>{/if}
    {#if linkedKey && /^[1-9]\d{0,15}$/.test(linkedKey) && linkedRepo && !linkedEntry && (loader.currentAccess || linkedEditor?.dirty())}
      {#key linkedRepo.generation}
        <div hidden={!loader.currentAccess} inert={!loader.currentAccess}>
          <PullPanel bind:this={linkedEditor} connections={[linkedRepo]} pullKey={linkedKey} linked={openLinkedReview} changed={refreshPull}
            expired={background.expired.has(linkedRepo.id)} />
        </div>
      {/key}
    {/if}
    {#if creating && composerTargets.length && (loader.currentAccess || composer?.dirty())}
      {#key syncView}
        <div hidden={!loader.currentAccess} inert={!loader.currentAccess}>
          <PullPanel bind:this={composer} connections={composerTargets} expired={!!composerId && background.expired.has(composerId)} changed={(id, message) => {
            creating = false;
            return refreshPull(id, message);
          }} cancel={() => { creating = false; }} />
        </div>
      {/key}
    {/if}
    {#if attention}<CrossScopeNotice {...attention} {remember} bind:bookmark={elsewhere} onShowAll={() => shell.setScope(null)} />{/if}
    {#if syncNote && lastView === syncView}
      <p class="sheet notice" role="status">{syncNote}</p>
      {#if lastSync && !lastSync.successful}
        <details class="notice"><summary>Sync details</summary>{syncDetails(scopeParts.checked, lastSync)}</details>
        {#if retryTargets.length}<button type="button" onclick={() => void syncScope(true)}>Retry failed syncs ({retryTargets.length})</button>{/if}
      {/if}
    {/if}
    <Coverage unchecked={scopeParts.unchecked} checked={scopeParts.checked.length} onChecked={() => void loader.load()} />
    {#if runRead === 'Unavailable' && scopeParts.checked.length}
      <div class="notice sync-banner">
        Run associations are unavailable.
        <button type="button" onclick={() => loadRuns(loader.signal)}>Retry run lookup</button>
      </div>
    {/if}

    {#if failedRepos.length > 0}
      <p class="sheet notice" role="alert">
        {`Could not load pull requests for ${failedRepos.map((c) => c.name).join(', ')}.`}
      </p>
    {/if}

    {#if truncatedRepos.length > 0}
      {@const loadingMore = loader.pending || continuation.state.loading}
      {#if continuation.state.failed}<p class="sheet notice" role="alert">Could not load more pull requests. Try Load more again.</p>{/if}
      <p class="sheet notice sync-banner" role="status">
        {`Showing partial results for ${truncatedRepos.map((t) => t.connection.name).join(', ')}.`}
        <button type="button" class="quiet-action" onclick={() => void loadMore(truncatedRepos, rows)} disabled={loadingMore}>
          {loadingMore ? 'Loading…' : 'Load more'}
        </button>
      </p>
    {/if}

    {#if notSyncedRepos.length > 0}
      <p class="sheet notice sync-banner">
        {`${notSyncedRepos.map((c) => c.name).join(', ')} ${notSyncedRepos.length === 1 ? 'has' : 'have'} not synced yet.`}
        <button type="button" class="quiet-action" onclick={() => void syncScope()} disabled={syncing}>Sync now</button>
      </p>
    {/if}

    {#if syncingRepos.length > 0}
      <p class="sheet notice sync-banner" role="status">
        {`Syncing ${syncingRepos.map((c) => c.name).join(', ')} in the background…`}
      </p>
    {/if}

    <div class="controls-bar" id={`${uid}-filters`} hidden={!filtersOpen && !filtering && sort === 'default'}>
      <select aria-label="Sort pull requests" bind:value={sort}>
        <option value="default">Default order</option><option value="active_run">Needs you / Active run first</option>
        <option value="ready_first">Ready before Draft</option><option value="title">Title A–Z</option>
      </select>
      {#if filtersOpen}
        <select aria-label="Origin" bind:value={originFilter}>
          <option value="all">Any origin</option>
          {#each Object.entries(origins) as [key, name]}<option value={key}>{name}</option>{/each}
        </select>
        <select aria-label="Repository" bind:value={repository}>
          <option value="">All repositories</option>
          {#each scopeParts.checked as connection (connection.id)}<option value={connection.id}>{connection.name}</option>{/each}
        </select>
        <select aria-label="PR status" bind:value={prFilter}>
          <option value="">Any PR status</option>
          {#each stateFilter === 'active' ? ACTIVE_PULL_REQUEST_STATUS_FILTERS : CLOSED_PULL_REQUEST_STATUS_FILTERS as status}
            <option>{status}</option>
          {/each}
        </select>
        <select aria-label="Run association" bind:value={runFilter}>
          <option value="">Any run</option><option value="linked">Linked</option>
          <option value="pending">Needs you</option><option value="none">No run</option>
        </select>
        <select aria-label="Recorded checks" bind:value={checkFilter}>
          <option value="">Any checks</option>
          {#each PULL_REQUEST_CHECK_FILTERS as check}<option>{check}</option>{/each}
        </select>
      {:else}
        {#each extras as extra (extra.label)}
          <button type="button" class="quiet-action" onclick={extra.remove}>Remove {extra.label}: {extra.value}</button>
        {/each}
      {/if}
      {#if filtering && filtered.length}<button class="quiet-action" type="button" onclick={clearFilters}>Clear filters</button>{/if}
    </div>
    {#if draftOnly && prFilter && prFilter !== 'Draft'}
      <div class="notice">A draft cannot have the status {prFilter}.
        <button type="button" onclick={() => { prFilter = ''; }}>Clear PR status</button>
      </div>
    {/if}

    {#if inspection.notice}<p class="notice" role="status">{inspection.notice}</p>{/if}
    {#if filtered.length === 0}
      <div class="sheet state-panel">
        <p class="state-heading">{`No ${stateFilter} pull requests match`}</p>
        <p class="muted">{filtering ? 'Adjust or clear the filters to see more pull requests.' : `No ${stateFilter} pull requests found in the synced snapshots.`}</p>
        {#if filtering}<button type="button" onclick={() => { clearFilters(); searchInput?.focus(); }}>Clear filters</button>{/if}
      </div>
    {:else}
      <section class="sheet" aria-label="Pull requests list">
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-wrap compact-list" tabindex="0" role="region" aria-label="Pull requests table" {@attach inspection.track}>
          <table class="work-table" data-numeric>
            <thead>
              <tr>
                <th scope="col" class="number">PR</th>
                <th scope="col">Title</th>
                {#if shell.scope === null}<th scope="col" class="repo">Repository</th>{/if}
                <th scope="col" class="origin">Origin</th>
                <th scope="col" class="state">State</th>
                <th scope="col" class="run">Run</th>
                <th scope="col" class="pieces">Pieces</th>
                <th scope="col" class="checks" aria-label="Recorded checks" {@attach tooltip('Recorded piece checks, not live PR checks')}>Checks</th>
                <th scope="col" class="credits">Credits</th>
                <th scope="col" class="age" {@attach tooltip('Last run update')}>Run age</th>
              </tr>
            </thead>
            <tbody use:listKeys>
              {#each filtered as entry (rowId(entry.connection.id, entry.item.key))}
                {@const pull = entry.item}
                {@const local = entry.connection.provider === 'local_git'}
                {@const key = rowId(entry.connection.id, pull.key)}
                {@const isOpen = expandedKey === key}
                {@const expired = background.expired.has(entry.connection.id)}
                {@const reason = hiddenMatch(query, [`#${pull.key}`, pull.title, entry.connection.name],
                  { 'Source branch': pull.sourceBranch, 'Target branch': pull.targetBranch })}
                {@const { run, checks, pieces } = entry}
                {@const missing = runRead === 'No run' ? 'No Software Factory run is associated with this pull request'
                  : runRead === 'Loading' ? 'Looking for an associated run' : 'Run lookup unavailable. Use Retry run lookup above the list'}
                {@const runLabel = `Open run for PR ${entry.connection.name}#${pull.key}`}
                {#if !expired}
                <tr class:open-row={isOpen}>
                  <td class="mono"><a href={pull.url} target={local ? undefined : '_blank'} rel="noreferrer" {@attach tooltip('Review PR')}><HighlightText text={`#${pull.key}`} {query} /></a></td>
                  <td class="title-cell">
                    <button type="button" class="row-toggle" data-row-primary aria-expanded={isOpen}
                      aria-controls={isOpen ? `${uid}-pr-${key}` : undefined} onclick={() => togglePull(entry)}>
                      <svg class="disclosure" aria-hidden="true" viewBox="0 0 24 24"><path d={icons.chevron} /></svg>
                      <HighlightText text={pull.title} {query} />
                    </button>
                    {#if reason && !isOpen}<div class="muted">{reason.label}: <HighlightText text={reason.text} {query} /></div>{/if}
                  </td>
                  {#if shell.scope === null}<td class="muted repo-cell"><HighlightText text={entry.connection.name} {query} /></td>{/if}
                  <td class="muted">{origins[pull.origin]}</td>
                  <td><StatusChip status={prChip(pull)} /></td>
                  <td>
                    {#if run}
                      <a use:remember={key} href={`/runs/${encodeURIComponent(run.runId)}`} aria-label={runLabel} {@attach tooltip('Open Software Factory run')}>
                        <StatusChip status={run.pendingItems?.[0] ? { family: pendingFamily(run.pendingItems[0].kind), label: run.pendingItems[0].label } : runStatus(run.state)} />
                      </a>
                      {#if isMirroredRun(run.ownership, run.state)}
                        <span class="chip mirrored-badge">{mirroredDeviceLabel(run.ownership)}</span>
                      {/if}
                    {:else}
                      <span class="muted" {@attach tooltip(missing)}>{runRead}</span>
                    {/if}
                  </td>
                  <td data-label="Pieces">{pieces.length ? `${pieces.filter((p) => p.state === 'ready' || p.state === 'merged').length}/${pieces.length}` : '—'}</td>
                  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Expose recorded checks on keyboard focus.) -->
                  <td data-label="Checks" class:failed={checks === 'Failed'} tabindex={run ? 0 : undefined}
                    {@attach tooltip(() => run ? checkBreakdown(run) : null)}>{local ? 'No hosted checks' : run ? checks : '—'}</td>
                  <td data-label="Credits" {@attach tooltip(run?.usage?.measured === null ? 'Not yet measured' : undefined)}>{run?.usage ? formatCreditsCompact(run.usage) : '—'}</td>
                  <td data-label="Run age" class="muted">{#if run?.updatedAt}<When at={run.updatedAt} />{:else}—{/if}</td>
                </tr>
                {/if}
                {#if isOpen}
                  <tr class="detail-row">
                    <td colspan={shell.scope === null ? 10 : 9}>
                      <div class="detail-panel roomy" id={`${uid}-pr-${key}`}>
                        {#if !run && !pull.url.startsWith('/runs/') && (loader.currentAccess || editor?.dirty()) && (expired || writable.some(c => c.id === entry.connection.id))}
                          {#key entry.connection.generation}
                            <div hidden={!loader.currentAccess} inert={!loader.currentAccess}>
                              <PullPanel bind:this={editor} connections={[entry.connection]} pullKey={pull.key} changed={refreshPull} {expired} />
                            </div>
                          {/key}
                        {/if}
                        {#if !expired}
                        <div class="detail-meta">
                          <span><strong>Author:</strong>{` ${pull.author?.displayName ?? 'Unknown'}`}</span>
                          <span><strong>Branch:</strong> <span class="mono">{#if query.trim()}
                            <HighlightText text={`${pull.sourceBranch} → ${pull.targetBranch}`} {query} />
                          {:else}<MiddleTruncate text={`${pull.sourceBranch} → ${pull.targetBranch}`} maxChars={70} />{/if}</span></span>
                          {#if pull.session?.kind === 'github_cloud'}
                            <a href={pull.session.url} target="_blank" rel="noreferrer">Open Copilot session</a>
                          {/if}
                        </div>
                        <div class="detail-meta">
                          <a class="control-link" href={pull.url} target={local ? undefined : '_blank'} rel="noreferrer">{local ? 'Review local PR' : 'Review PR'}</a>
                          <CopyButton quiet text={pull.sourceBranch} label="Copy branch" />
                          <CopyButton quiet text={`#${pull.key}`} label="Copy reference" />
                          <CopyButton quiet text={pull.url} label="Copy PR link" />
                          {#if run}
                            <a class="primary" use:remember={`detail:${key}`} href={`/runs/${encodeURIComponent(run.runId)}`}>Open run</a>
                            <span>Recorded piece checks: {checks}</span>
                            {#each run.pendingItems ?? [] as item (item.id)}<span>{item.label}: {item.detail}</span>{/each}
                          {:else}<span class="muted">{missing}.</span>{/if}
                        </div>
                        {/if}
                      </div>
                    </td>
                  </tr>
                {/if}
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {/if}
  {/if}
</div>

<style>
  .work-page { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); overflow-wrap: anywhere; }
  h1 { margin: 0; font-size: var(--text-title); line-height: 1.25; letter-spacing: -.02em; }
  .seg-toggle { display: inline-flex; }
  .seg-toggle button { border-radius: 0; border-color: var(--line); }
  .seg-toggle button:first-child { border-radius: var(--radius) 0 0 var(--radius); }
  .seg-toggle button:last-child { border-radius: 0 var(--radius) var(--radius) 0; margin-inline-start: -1px; }
  .seg-toggle button[aria-pressed='true'] { position: relative; z-index: 1; border-color: var(--action); background: var(--selection); color: var(--action-hover); }

  .sync-banner { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .controls-bar:not([hidden]), .query-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .query-bar button, .controls-bar select, .search-input { padding: 3px var(--space-3); }
  .search-input { flex: 1 1 132px; min-inline-size: 0; }
  .facets { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .facet { display: inline-flex; align-items: center; gap: var(--space-1); border-color: var(--line); font-size: var(--text-label); }
  .facet:is([aria-pressed='true'], [aria-expanded='true']) { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .count-meta { font-size: var(--text-label); margin-inline-end: var(--space-2); }

  .table-wrap { container-type: inline-size; }
  .work-table { inline-size: 100%; border-collapse: collapse; table-layout: fixed; text-align: start; font-size: var(--text-label); }
  .work-table th, .work-table td { text-align: start; padding: 2px 5px; border-block-start: 1px solid var(--line); vertical-align: middle; block-size: 30px; }
  .number, .pieces { width: 50px; }
  .repo { width: 16%; }
  .origin, .state, .credits { width: 58px; }
  .checks { width: 65px; }
  .run { width: 108px; }
  .age { width: 80px; }
  .failed { color: var(--red-ink); font-weight: 650; }
  .work-table :global(.status) { padding-inline: 5px; }
  .work-table a { text-decoration: none; }
  .work-table a:hover { text-decoration: underline; }
  .work-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .work-table tbody tr:not(.open-row):hover { background: var(--quiet); }
  .open-row { background: var(--selection); }
  .work-table .detail-row td { padding: 0; background: var(--canvas); }
  .detail-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); padding: var(--space-4); }
  .detail-meta { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2) var(--space-5); font-size: var(--text-body); }
  .mono { font: var(--text-label)/1.4 var(--mono); }
  .title-cell { font-size: var(--text-body); }
  .row-toggle { border: 0; padding: 0; background: transparent; color: var(--ink); font-weight: 600; text-align: left; white-space: normal; overflow-wrap: anywhere; }
  .row-toggle:hover { background: transparent; color: var(--link); text-decoration: underline; }
  .repo-cell { overflow-wrap: anywhere; }
  .ext-icon { inline-size: 13px; block-size: 13px; }
  @container (min-width: 796px) and (max-width: 980px) {
    .work-table th, .work-table td { padding-inline: 4px; }
    .number { width: 40px; }
    .repo { width: 14%; }
    .origin, .credits { width: 49px; }
    .pieces { width: 46px; }
    .checks { width: 62px; }
    .run { width: 98px; }
    .age { width: 74px; }
    .title-cell { font-size: var(--text-label); }
  }
  @container (max-width: 795px) {
    .work-table, tbody { display: block; }
    thead { position: absolute; inline-size: 1px; overflow: hidden; clip-path: inset(50%); }
    tr { display: flex; flex-wrap: wrap; align-items: center; border-block-start: 1px solid var(--line); padding: 3px; }
    .work-table td { border: 0; block-size: auto; min-width: 0; }
    .title-cell { flex: 1 1 calc(100% - 56px); }
    td[data-label]::before { content: attr(data-label) ' '; color: var(--muted); }
    .detail-row td { width: 100%; }
  }
</style>
