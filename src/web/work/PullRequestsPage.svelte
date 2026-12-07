<script lang="ts">
  import type { ApiDto } from '../../shared/api/schemas.js';
  import { readPortal, requestVersion } from '../portal-read.js';
  import { readRunsOverview, type ControlRoomRun } from '../runs/control-room-client.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import Coverage from '../shell/Coverage.svelte';
  import { useShell } from '../shell/context.js';
  import { icons } from '../shell/icons.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import SignedOutPanel from '../shell/SignedOutPanel.svelte';
  import StatusChip from '../status/StatusChip.svelte';
  import type { Status } from '../status/families.js';
  import {
    loadMoreSnapshotPages, loadScopedSnapshots, plural, scopeContextLabel, splitScopeConnections, syncConnections,
    type Connection, type TruncatedSnapshot,
  } from './scope-sync.js';

  type PullRow = NonNullable<ApiDto<'pullRequests'>['items']>[number];
  interface ScopedPull { connection: Connection; item: PullRow }
  interface PullsData {
    connections: Connection[];
    rows: ScopedPull[];
    runs: ControlRoomRun[];
    unsynced: Connection[];
    syncing: Connection[];
    failed: Connection[];
    truncated: TruncatedSnapshot[];
  }

  const shell = useShell();
  const uid = $props.id();
  const checksReads = requestVersion();
  const runReads = requestVersion();
  const origins: Record<PullRow['origin'], string> = { factory: 'Factory', mine: 'Mine', other: 'Others', unknown: 'Unknown' };
  const checkChips: Record<string, Status> = {
    passed: { family: 'ready', label: 'Passed' },
    failed: { family: 'failed', label: 'Failed' },
    pending: { family: 'working', label: 'Pending' },
    not_run: { family: 'waiting', label: 'Not run' },
  };
  const checkRunChip = (state: string): Status => checkChips[state] ?? { family: 'unknown', label: 'Unknown' };

  let stateFilter = $state<'active' | 'closed'>('active');
  let query = $state('');
  let originFilter = $state<'all' | 'factory' | 'mine'>('all');
  let draftOnly = $state(false);
  let failingOnly = $state(false);
  let syncing = $state(false);
  let syncNote = $state('');
  let loadingMore = $state(false);
  let rowsOverride = $state<ScopedPull[] | null>(null);
  let remainingTruncated = $state<TruncatedSnapshot[] | null>(null);
  let runs = $state<ControlRoomRun[]>([]);
  let runsRead: Promise<void> | null = null;

  let expandedKey = $state<string | null>(null);
  let checksDetail = $state<ApiDto<'checks'> | null>(null);
  let checksLoading = $state(false);

  function loadRuns(signal: AbortSignal) {
    if (runsRead !== null) return;
    const ticket = runReads.next();
    runs.length = 0;
    runsRead = readRunsOverview('10y', signal).then((overview) => {
      if (runReads.current(ticket) && !signal.aborted) runs.splice(0, runs.length, ...overview.runs);
    }).catch(() => {
      if (runReads.current(ticket) && !signal.aborted) runs.length = 0;
    }).finally(() => {
      runsRead = null;
    });
  }

  const loader = createPageLoader<PullsData>(
    async (signal) => {
      const connections = readPortal<ApiDto<'connections'>>('/api/connections', signal);
      loadRuns(signal);
      const { items } = await connections;
      const targets = splitScopeConnections(items, shell.scope).checked;
      if (targets.length === 0) return { data: { connections: items, rows: [], runs, unsynced: [], syncing: [], failed: [], truncated: [] }, freshness: null };
      const loaded = await loadScopedSnapshots<PullRow>(
        targets,
        (conn) => `/api/connections/${encodeURIComponent(conn.id)}/pull-requests?state=${stateFilter}`,
        signal,
      );
      rowsOverride = null;
      remainingTruncated = null;
      return {
        data: { connections: items, rows: loaded.entries, runs, unsynced: loaded.unsynced, syncing: loaded.syncing, failed: loaded.failed, truncated: loaded.truncated },
        freshness: loaded.freshness,
      };
    },
    'Pull requests could not be loaded. Try again.',
    {
      watchScope: true,
      pollMs: 4_000,
      pollWhile: (d) => (d.unsynced.length > 0 || d.syncing.length > 0 || d.failed.length > 0) && !syncing,
      onBeforeLoad: () => { expandedKey = null; checksDetail = null; },
    },
  );

  const scopeParts = $derived(splitScopeConnections(loader.data?.connections ?? [], shell.scope));
  const context = $derived(scopeContextLabel(shell.scope, shell.scopeName, scopeParts.checked.length, scopeParts.inScope.length));
  const rowId = (connectionId: string, key: string) => `${connectionId}::${key}`;

  async function loadMore(list: readonly TruncatedSnapshot[], current: readonly ScopedPull[]) {
    loadingMore = true;
    try {
      const more = await loadMoreSnapshotPages<PullRow>(
        list,
        (conn) => `/api/connections/${encodeURIComponent(conn.id)}/pull-requests?state=${stateFilter}`,
        loader.signal,
      );
      rowsOverride = [...current.filter((r) => !more.reloadedIds.has(r.connection.id)), ...more.entries];
      remainingTruncated = more.truncated;
    } finally {
      loadingMore = false;
    }
  }

  function hasFailing(pull: PullRow): boolean {
    const c = pull.checks;
    return Boolean(c && c.availability.available && c.total !== null && c.passed !== null && c.total > 0 && c.passed < c.total);
  }

  function filterRows(rows: readonly ScopedPull[]): ScopedPull[] {
    const q = query.trim().toLowerCase();
    return rows.filter(({ connection, item: pull }) => {
      if (originFilter !== 'all' && pull.origin !== originFilter) return false;
      if (draftOnly && !pull.draft) return false;
      if (failingOnly && !hasFailing(pull)) return false;
      if (q && !`#${pull.key} ${pull.title} ${pull.sourceBranch} ${pull.targetBranch} ${connection.name}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function prChip(pull: PullRow): Status {
    if (pull.state === 'merged') return { family: 'done', label: 'Merged' };
    if (pull.state === 'closed') return { family: 'stopped', label: 'Closed' };
    return pull.draft ? { family: 'waiting', label: 'Draft' } : { family: 'ready', label: 'Ready for review' };
  }

  async function togglePull(entry: ScopedPull) {
    const id = rowId(entry.connection.id, entry.item.key);
    if (expandedKey === id) {
      expandedKey = null;
      checksDetail = null;
      return;
    }
    expandedKey = id;
    checksDetail = null;
    const head = entry.item.checks?.headRevision;
    if (!head) return;
    checksLoading = true;
    const ticket = checksReads.next();
    try {
      const loaded = await readPortal<ApiDto<'checks'>>(
        `/api/connections/${encodeURIComponent(entry.connection.id)}/pull-requests/${encodeURIComponent(entry.item.key)}/checks?headRevision=${encodeURIComponent(head)}`,
        loader.signal,
      );
      if (checksReads.current(ticket)) checksDetail = loaded;
    } catch {
      if (checksReads.current(ticket)) checksDetail = null;
    } finally {
      if (checksReads.current(ticket)) checksLoading = false;
    }
  }

  async function syncScope() {
    if (syncing || scopeParts.checked.length === 0) return;
    syncing = true;
    syncNote = '';
    try {
      syncNote = await syncConnections(scopeParts.checked, loader.signal);
      await loader.load();
    } catch {
      syncNote = 'Sync could not be started. Try again.';
    } finally {
      syncing = false;
    }
  }

  function switchState(next: 'active' | 'closed') {
    if (stateFilter === next) return;
    stateFilter = next;
    void loader.load();
  }
</script>

<div class="work-page">
  <PageHeader title="Pull requests" {context}>
    {#snippet controls()}
      <div class="seg-toggle" role="group" aria-label="Pull request state">
        <button type="button" aria-pressed={stateFilter === 'active'} onclick={() => switchState('active')}>Active</button>
        <button type="button" aria-pressed={stateFilter === 'closed'} onclick={() => switchState('closed')}>Closed</button>
      </div>
    {/snippet}
    {#snippet actions()}
      {#if !loader.signedOut && scopeParts.checked.length > 0}
        <button type="button" onclick={() => void syncScope()} disabled={syncing}>
          {syncing ? 'Syncing…' : 'Sync'}
        </button>
      {/if}
    {/snippet}
  </PageHeader>

  {#if loader.signedOut}
    <SignedOutPanel
      heading="Sign in to track pull requests and checks"
      detail="Sign in with GitHub in Settings to inspect pull requests, CI check results, and factory provenance across repositories."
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
      <p class="muted">Connect a repository in Settings to inspect its pull requests and check statuses.</p>
      <a class="primary" href="/settings/repository">Connect a repository</a>
    </div>
  {:else}
    {@const rows = rowsOverride ?? loader.data.rows}
    {@const notSyncedRepos = loader.data.unsynced}
    {@const syncingRepos = loader.data.syncing}
    {@const failedRepos = loader.data.failed}
    {@const truncatedRepos = remainingTruncated ?? loader.data.truncated}
    {@const filtered = filterRows(rows)}
    {#if syncNote}<p class="sheet notice" role="status">{syncNote}</p>{/if}
    <Coverage unchecked={scopeParts.unchecked} checked={scopeParts.checked.length} onChecked={() => void loader.load()} />

    {#if failedRepos.length > 0}
      <p class="sheet notice" role="alert">
        {`Could not load pull requests for ${failedRepos.map((c) => c.name).join(', ')}.`}
      </p>
    {/if}

    {#if truncatedRepos.length > 0}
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

    <div class="sheet controls-bar">
      <label class="sr-only" for={`${uid}-search`}>Search pull requests</label>
      <input id={`${uid}-search`} class="search-input" type="search" bind:value={query} placeholder="Filter by #number, title, branch, or repository…" />
      <div class="facets" role="group" aria-label="Pull request filters">
        <button type="button" class="facet" aria-pressed={originFilter === 'factory'}
          onclick={() => { originFilter = originFilter === 'factory' ? 'all' : 'factory'; }}>
          Factory <span data-numeric>{rows.filter((r) => r.item.origin === 'factory').length}</span>
        </button>
        <button type="button" class="facet" aria-pressed={originFilter === 'mine'}
          onclick={() => { originFilter = originFilter === 'mine' ? 'all' : 'mine'; }}>
          Mine <span data-numeric>{rows.filter((r) => r.item.origin === 'mine').length}</span>
        </button>
        <button type="button" class="facet" aria-pressed={draftOnly} onclick={() => { draftOnly = !draftOnly; }}>
          Draft <span data-numeric>{rows.filter((r) => r.item.draft).length}</span>
        </button>
        <button type="button" class="facet" aria-pressed={failingOnly} onclick={() => { failingOnly = !failingOnly; }}>
          Failing checks <span data-numeric>{rows.filter((r) => hasFailing(r.item)).length}</span>
        </button>
      </div>
      <span class="muted count-meta" data-numeric>{plural(filtered.length, 'PR', 'PRs')}</span>
    </div>

    {#if filtered.length === 0}
      <div class="sheet state-panel">
        <p class="state-heading">{`No ${stateFilter} pull requests match`}</p>
        <p class="muted">{query || originFilter !== 'all' || draftOnly || failingOnly ? 'Adjust or clear the filters to see more pull requests.' : `No ${stateFilter} pull requests found in the synced snapshots.`}</p>
      </div>
    {:else}
      <section class="sheet" aria-label="Pull requests list">
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-wrap compact-list" tabindex="0" role="region" aria-label="Pull requests table">
          <table class="work-table" data-numeric>
            <thead>
              <tr>
                <th scope="col">PR</th>
                <th scope="col">Title</th>
                {#if shell.scope === null}<th scope="col">Repository</th>{/if}
                <th scope="col">Origin</th>
                <th scope="col">State</th>
                <th scope="col">Checks</th>
                <th scope="col">Link</th>
              </tr>
            </thead>
            <tbody>
              {#each filtered as entry (rowId(entry.connection.id, entry.item.key))}
                {@const pull = entry.item}
                {@const key = rowId(entry.connection.id, pull.key)}
                {@const isOpen = expandedKey === key}
                {@const checks = pull.checks}
                <tr class:open-row={isOpen}>
                  <td class="mono">{`#${pull.key}`}</td>
                  <td class="title-cell">
                    <button type="button" class="row-toggle" aria-expanded={isOpen} onclick={() => void togglePull(entry)}>
                      {pull.title}
                    </button>
                    <div class="branch-line mono muted">{`${pull.sourceBranch} → ${pull.targetBranch}`}</div>
                  </td>
                  {#if shell.scope === null}<td class="muted repo-cell">{entry.connection.name}</td>{/if}
                  <td><span class="chip">{origins[pull.origin]}</span></td>
                  <td><StatusChip status={prChip(pull)} /></td>
                  <td class:failed-text={hasFailing(pull)}>
                    {#if checks?.availability.available}
                      {`${checks.passed}/${checks.total} passed`}
                    {:else}
                      <span class="muted">—</span>
                    {/if}
                  </td>
                  <td>
                    <a class="control-link" href={pull.url} target="_blank" rel="noreferrer">
                      <span>Review PR</span>
                      <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
                    </a>
                  </td>
                </tr>
                {#if isOpen}
                  <tr class="detail-row">
                    <td colspan={shell.scope === null ? 7 : 6}>
                      <div class="detail-panel roomy">
                        <div class="detail-meta">
                          <span><strong>Author:</strong>{` ${pull.author?.displayName ?? 'Unknown'}`}</span>
                          <span><strong>Branch:</strong> <span class="mono">{`${pull.sourceBranch} → ${pull.targetBranch}`}</span></span>
                          {#if pull.session?.kind === 'github_cloud'}
                            <a href={pull.session.url} target="_blank" rel="noreferrer">Open Copilot session</a>
                          {/if}
                        </div>
                        {#if checksLoading}
                          <p class="muted">Loading check runs…</p>
                        {:else if checksDetail?.availability.available && checksDetail.items}
                          <div class="checks-block">
                            <strong>{`Checks on ${checksDetail.headRevision.slice(0, 7)} (${checksDetail.passed}/${checksDetail.total} passed)`}</strong>
                            {#if checksDetail.items.items.length === 0}
                              <p class="muted">No individual check runs reported.</p>
                            {:else}
                              <ul class="checks-list">
                                {#each checksDetail.items.items as run (run.id)}
                                  <li>
                                    <StatusChip status={checkRunChip(run.state)} />
                                    {#if run.url}
                                      <a href={run.url} target="_blank" rel="noreferrer">{run.name}</a>
                                    {:else}
                                      <span>{run.name}</span>
                                    {/if}
                                  </li>
                                {/each}
                              </ul>
                            {/if}
                          </div>
                        {:else}
                          <p class="muted">Detailed check runs are unavailable for this head revision.</p>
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
  .work-page { display: grid; gap: var(--space-4); }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .seg-toggle { display: inline-flex; }
  .seg-toggle button { border-radius: 0; border-color: var(--line); }
  .seg-toggle button:first-child { border-radius: var(--radius) 0 0 var(--radius); }
  .seg-toggle button:last-child { border-radius: 0 var(--radius) var(--radius) 0; margin-inline-start: -1px; }
  .seg-toggle button[aria-pressed='true'] { position: relative; z-index: 1; border-color: var(--action); background: var(--selection); color: var(--action-hover); }

  .sync-banner { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .controls-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); padding: var(--space-3) var(--space-4); }
  .search-input { flex: 1 1 240px; min-inline-size: 0; }
  .facets { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .facet { display: inline-flex; align-items: center; gap: var(--space-1); border-color: var(--line); font-size: var(--text-label); }
  .facet[aria-pressed='true'] { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .count-meta { margin-inline-start: auto; font-size: var(--text-label); }

  .table-wrap { overflow-x: auto; }
  .work-table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .work-table th, .work-table td { padding: 6px var(--space-3); border-block-start: 1px solid var(--line); vertical-align: middle; white-space: nowrap; }
  .work-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .work-table tbody tr:hover { background: var(--quiet); }
  .open-row { background: var(--selection); }
  .detail-row td { padding: 0; white-space: normal; background: var(--selection); }
  .detail-panel { display: grid; gap: var(--space-3); padding: var(--space-4); border-block-start: 1px solid var(--line); background: var(--surface); }
  .detail-meta { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-5); font-size: var(--text-body); }
  .mono { font: var(--text-label)/1.4 var(--mono); }
  .title-cell { white-space: normal; min-inline-size: 240px; }
  .row-toggle { border: 0; padding: 0; background: transparent; color: var(--ink); font-weight: 600; text-align: left; }
  .row-toggle:hover { background: transparent; color: var(--link); text-decoration: underline; }
  .branch-line { margin-block-start: 2px; }
  .repo-cell { max-inline-size: 160px; overflow: hidden; text-overflow: ellipsis; }
  .failed-text { color: var(--red-ink); font-weight: 600; }
  .ext-icon { inline-size: 13px; block-size: 13px; }
  .checks-block { display: grid; gap: var(--space-2); }
  .checks-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  .checks-list li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
</style>
