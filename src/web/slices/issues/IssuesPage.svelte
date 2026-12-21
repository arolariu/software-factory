<script module lang="ts">
  import { defineQueue } from '../../shell/context.js';
  import CrossScopeNotice, { type ElsewhereBookmark } from '../../shell/ui/CrossScopeNotice.svelte';
  import type { IssueQueueState } from './types.js';

  const useIssueQueue = defineQueue<IssueQueueState & { elsewhere: ElsewhereBookmark }>();
</script>

<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import type { IssueCreatedDto, IssueDetailDto } from '../../../shared/slices/issues/schemas.js';
  import { readRunsOverview, type RunsOverview } from '../runs/control-room-client.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import { createFilterReset } from '../workbench/queue-filters.svelte.js';
  import type { CollisionGuard } from '../runs/stop-review.js';
  import { runStartRefusal, type RunLaunch as RunLaunchInput } from '../runs/api.js';
  import { useShell } from '../../shell/context.js';
  import { accessProblem } from '../../shell/http/client.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import SignedOutPanel from '../../shell/layout/SignedOutPanel.svelte';
  import { sameConnectionBinding } from '../../shell/routing/scope.js';
  import Coverage from '../../shell/ui/Coverage.svelte';
  import { queueKeys } from '../../shell/ui/keys.js';
  import { icons } from '../../shell/ui/icons.js';
  import {
    failedSyncTargets, mergeSync, scopeContextLabel, splitScopeConnections, syncConnections, syncDetails,
    type Connection, type SnapshotFailure, type TruncatedSnapshot,
  } from '../workbench/scope-sync.js';
  import {
    fetchMoreIssueSnapshotPages, launchPendingIssueRun, logAutoSyncStartFailed,
    logIssuesSnapshotFailures, runTracedManualSync, runTracedPendingStart, stopCollidingIssueRun, UnavailableRunOffer,
  } from './api.js';
  import { createComposerSession } from './composer-session.svelte.js';
  import { pendingPublications } from './composer-drafts.svelte.js';
  import { createDiscussion } from './discussion.svelte.js';
  import IssueComposerPanel from './components/IssueComposerPanel.svelte';
  import IssuesQueueList from './components/IssuesQueueList.svelte';
  import { ISSUES_POLL_MS, OVERVIEW_RUNS_WINDOW } from './constants.js';
  import IssueEditDialog from './IssueEditDialog.svelte';
  import {
    applyReconciledEdits, applySavedIssueOverlay, collectFailedRecoveryTargets,
    composerDraftFields, computeDuplicateRunCollisions, createAutomaticSyncState, evaluateAutomaticSyncEpisode,
    filterIssueRows, formatAutomaticSyncProgressLabel, issueRowId, mergeAutomaticSyncFailures,
    mergeCreatedAndEditedRows, type readIssueQueue, shouldPollIssuesPage,
  } from './model.js';
  import type {
    AutomaticSyncFailureEntry, ComposerDraftState, CreatedIssue, EditedIssue, IssueRow, IssuesData,
    IssueStateFilter, PendingRunStart, RefusedRunStart, ScopedIssue, SyncNote, IssueSortKey,
  } from './types.js';

  const { read }: { read: typeof readIssueQueue } = $props();
  const shell = useShell(), uid = $props.id(), owner = shell.drafts;
  let composerPanel = $state<IssueComposerPanel>();
  let composerToggle = $state<HTMLButtonElement>();

  const { saved, remember } = useIssueQueue(() => ({ stateFilter, query, sort, factoryOnly, hasRunOnly, unassignedOnly, expandedKey, elsewhere }));
  let sort = $state<IssueSortKey>(saved?.sort ?? 'newest'), elsewhere = $state.raw(saved?.elsewhere ?? null);
  const emptyFilters = { query: '', factoryOnly: false, hasRunOnly: false, unassignedOnly: false };
  const initialQueue = saved ?? { ...emptyFilters, stateFilter: 'open' as const, expandedKey: null };
  let stateFilter = $state<IssueStateFilter>(initialQueue.stateFilter);
  const currentEpisode = $derived(`${shell.scope ?? 'all'}:${stateFilter}`);
  let query = $state(initialQueue.query), factoryOnly = $state(initialQueue.factoryOnly);
  let hasRunOnly = $state(initialQueue.hasRunOnly), unassignedOnly = $state(initialQueue.unassignedOnly);
  const clearFilters = createFilterReset(() => stateFilter, () => ({ query, factoryOnly, hasRunOnly, unassignedOnly }),
    (values) => { ({ query, factoryOnly, hasRunOnly, unassignedOnly } = values); }, emptyFilters);
  let syncingConnections = $state<string[]>([]), automaticSyncConnections = $state<string[]>([]);
  let syncNote = $state.raw<SyncNote | null>(null), autoSync = $state(createAutomaticSyncState()), loadingMore = $state(false);
  let rowsOverride = $state<ScopedIssue[] | null>(null), remainingTruncated = $state<TruncatedSnapshot[] | null>(null);
  let snapshotGeneration = 0;

  let composer = $state<ComposerDraftState>({
    ...composerDraftFields(),
    creating: new URLSearchParams(location.search).get('new') === '1',
    targetConnectionId: '', recoveries: [], uploadsPending: 0, createBusy: false,
  });
  let createdRows = $state<CreatedIssue[]>([]), editedRows = $state<EditedIssue[]>([]);
  let publishedRows = $state.raw<CreatedIssue[]>([]);
  const unsyncedRows = $derived([...publishedRows, ...createdRows]);
  let startingConnection = $state<string | null>(null);
  const runStartBusy = $derived(startingConnection !== null), pendingStarts = new SvelteMap<string, PendingRunStart>();
  const refusedStarts = new SvelteMap<string, RefusedRunStart>();

  let startedRunId = $state<string | null>(null);
  let editing = $state<ScopedIssue | null>(null);
  const checkedBinding = (connections: readonly Connection[], target: Connection) =>
    connections.some((current) => current.access === 'checked' && sameConnectionBinding(current, target));

  async function resolveCollision(kind: 'local' | 'remote', runId: string, beforeDispatch: CollisionGuard) {
    const message = await stopCollidingIssueRun(kind, runId, loader.signal, beforeDispatch);
    if (!loader.signal.aborted && !loader.signedOut) { void loader.load(); shell.refreshSummary?.(); }
    return message;
  }

  const loader = createPageLoader<IssuesData>(
    { key: 'factory:issues', source: () => {
      const request = read;
      return async (signal) => {
        const { data, freshness, reconciled } = await request(shell.scope, stateFilter, editedRows, signal);
        signal.throwIfAborted();
        const applied = applyReconciledEdits(reconciled, editedRows, createdRows);
        const retained = (row: { connection: Connection }) => checkedBinding(data.connections, row.connection);
        for (const [key, row] of refusedStarts) if (!retained(row)) refusedStarts.delete(key);
        for (const [id, start] of pendingStarts) if (!retained(start)) pendingStarts.delete(id);
        publishedRows = pendingPublications(shell, splitScopeConnections(data.connections, shell.scope).checked, data.rows);
        editedRows = applied.editedRows.filter(retained);
        createdRows = applied.createdRows.filter(retained);
        rowsOverride = null; remainingTruncated = null;
        return { data, freshness };
      };
    } },
    'Issues could not be loaded. Try again.',
    {
      watchScope: true, pollMs: ISSUES_POLL_MS,
      pollWhile: (d) => shouldPollIssuesPage(d, shell.scope, editedRows, syncingConnections),
      onBeforeLoad: (cause) => {
        snapshotGeneration += 1; loadingMore = false;
        if (cause === 'poll' || (cause !== 'scope' && untrack(() => discussion.connection?.provider === 'local_git'))) return;
        discussion.clear(); startedRunId = null;
      },
    },
  );

  const discussion = createDiscussion(loader.signal, () => unsyncedRows, (signedOut) => {
    if (signedOut) loader.markSignedOut();
    else void loader.load(true);
  });
  const expandedKey = $derived(discussion.key);
  const scopeParts = $derived(splitScopeConnections(loader.data?.connections ?? [], shell.scope));
  const loadedRows = $derived(rowsOverride ?? loader.data?.rows ?? []);
  const rows = $derived(mergeCreatedAndEditedRows(loadedRows, stateFilter, scopeParts.checked, editedRows, unsyncedRows));
  const attention = $derived(loader.currentAccess && loader.data && shell.pulse?.otherScopeNeedsYou(shell.scope, loader.data));
  const inCheckedScope = (c: Connection) => checkedBinding(scopeParts.inScope, c);
  const scopedStarts = $derived([...pendingStarts.values()].filter((pending) => inCheckedScope(pending.connection)));
  const scopedRefusals = $derived(new Map([...refusedStarts].filter(([, row]) => loader.currentAccess && inCheckedScope(row.connection))));
  const scopeSyncing = $derived(scopeParts.checked.some((connection) => syncingConnections.includes(connection.id)));
  const manualSyncTargets = $derived(scopeParts.checked.filter((connection) =>
    !syncingConnections.includes(connection.id) && !loader.data?.syncing.some((active) => active.id === connection.id)));
  const syncView = $derived({ episode: currentEpisode, version: shell.accessVersion });
  const lastSync = $derived(syncNote && 'view' in syncNote && syncNote.view === syncView ? syncNote.result : undefined);
  const retryTargets = $derived(lastSync && loader.currentAccess ? failedSyncTargets(lastSync, manualSyncTargets) : []);
  const automaticScopeSyncing = $derived(scopeParts.checked.some((c) => automaticSyncConnections.includes(c.id)));
  const automaticScopeTargets = $derived(scopeParts.checked.filter((c) => automaticSyncConnections.includes(c.id)));
  const session = createComposerSession({
    get composer() { return composer; },
    get connections() { return loader.data?.connections; },
    get checked() { return scopeParts.checked; },
    get signedOut() { return loader.signedOut; },
    get runStartBusy() { return runStartBusy; },
    get hasPendingStarts() { return pendingStarts.size > 0; },
    get toggleButton() { return composerToggle; },
    signal: loader.signal, resetTransientState: () => composerPanel?.resetTransientState(),
    clearAiRequest: () => composerPanel?.clearAiRequest(),
  });
  const brainstormTargets = $derived(session.brainstormTargets);
  const context = $derived(scopeContextLabel(shell.scope, shell.scopeName, scopeParts.checked.length, scopeParts.inScope.length));
  let runSnapshot = $state.raw<{ access: NonNullable<typeof loader.currentAccess>; data: RunsOverview }>();
  const overview = $derived(runSnapshot && runSnapshot.access === loader.currentAccess ? runSnapshot.data : null);
  $effect(() => {
    const access = loader.data?.episode === currentEpisode ? loader.currentAccess : undefined;
    if (!access || !loader.data?.rows.some(({ item }) => item.run)) { runSnapshot = undefined; return; }
    const controller = new AbortController();
    void readRunsOverview(OVERVIEW_RUNS_WINDOW, controller.signal).then(
      (next) => { if (!controller.signal.aborted) runSnapshot = Array.isArray(next?.runs) ? { access, data: next } : undefined; },
      (error) => {
        if (controller.signal.aborted || access !== loader.currentAccess) return;
        runSnapshot = undefined;
        if (accessProblem(error) === 'AUTH_REQUIRED') loader.markSignedOut();
      },
    );
    return () => controller.abort();
  });
  const duplicateCollisions = $derived(computeDuplicateRunCollisions(overview?.runs ?? [], scopeParts.checked.filter((c) =>
    overview?.repositories?.some((repo) => repo.connectionId === c.id && repo.id === c.repoId))));

  $effect.pre(() => {
    if (editing && !inCheckedScope(editing.connection)) editing = null;
    if (discussion.connection && !inCheckedScope(discussion.connection)) discussion.clear();
    if (loader.signedOut || owner !== shell.drafts) {
      discussion.clear();
      pendingStarts.clear(); refusedStarts.clear(); syncNote = null; createdRows = []; editedRows = []; publishedRows = [];
    }
  });

  let reopen = initialQueue.expandedKey;
  const link = new URLSearchParams(location.search);
  let linkedIssue = !saved && link.get('repo') ? link.get('issue') : null;
  $effect(() => {
    if ((!reopen && !linkedIssue) || !loader.data) return;
    const entry = loader.data.rows.find((row) => issueRowId(row.connection.id, row.item.key) === reopen ||
      (row.connection.provider === 'local_git' && row.connection.repoId === link.get('repo') && row.item.key === linkedIssue));
    reopen = null;
    if (entry) { linkedIssue = null; untrack(() => void showIssue(entry)); }
  });

  function recordRun({ connection, item }: ScopedIssue, runId: string) {
    const key = issueRowId(connection.id, item.key);
    refusedStarts.delete(key);
    if (expandedKey === key) startedRunId = runId;
    createdRows = createdRows.map((row) =>
      sameConnectionBinding(row.connection, connection) && row.item.key === item.key
        ? { ...row, item: { ...row.item, run: { runId, relation: 'parent' } } } : row);
  }

  async function runPendingStart(pending: PendingRunStart, traceContext: Context): Promise<void> {
    if (runStartBusy) return;
    const id = pending.connection.id;
    startingConnection = id;
    pendingStarts.set(id, pending);
    try {
      const runId = await launchPendingIssueRun(
        pending, loader.signal, () => loader.signedOut || loader.signal.aborted || pendingStarts.get(id) !== pending, traceContext,
      );
      if (!runId) return;
      recordRun({ connection: pending.connection, item: pending.issue }, runId);
      syncNote = { connection: pending.connection, message: `Created work item #${pending.issue.key} in ${pending.connection.name} and started a run.` };
      pendingStarts.delete(id);
      shell.refreshSummary?.();
    } catch (error) {
      if (loader.signal.aborted || pendingStarts.get(id) !== pending) return;
      const refusal = error instanceof UnavailableRunOffer ? error.reason : runStartRefusal(error);
      pendingStarts.delete(id);
      if (accessProblem(error) === 'AUTH_REQUIRED') loader.markSignedOut();
      else if (refusal) {
        refusedStarts.set(issueRowId(id, pending.issue.key), { connection: pending.connection, item: pending.issue, reason: refusal });
        shell.refreshSummary?.();
      } else pendingStarts.set(id, {
        ...pending,
        error: `Work item #${pending.issue.key} was created, but its run could not be started. The work item will not be created again.`,
      });
      throw error;
    } finally { startingConnection = null; }
  }

  async function startPendingRun(pending: PendingRunStart) {
    if (runStartBusy || !scopedStarts.includes(pending)) return;
    await runTracedPendingStart(pending, (next, ctx) => runPendingStart(next, ctx));
  }

  async function handleIssueCreated(
    created: IssueCreatedDto & { connection: Connection; requestId: string | null; launch: RunLaunchInput | undefined },
    ctx: Context,
  ) {
    const { connection, issue, description, requestId, launch } = created;
    if (owner !== shell.drafts || (loader.data && !checkedBinding(loader.data.connections, connection))) return;
    session.clear();
    createdRows = [{ connection, item: issue, description }, ...createdRows];
    syncNote = { connection, message: `Created work item #${issue.key} in ${connection.name}.` };
    // Reserve a requested start before the expanded row mounts its own launcher.
    if (inCheckedScope(connection)) showIssue({ connection, item: issue }, 'created');
    if (requestId) await runPendingStart({ connection, issue, requestId, launch, error: '' }, ctx);
    else shell.refreshSummary?.();
  }

  function showIssue(entry: ScopedIssue, action: 'toggle' | 'created' = 'toggle') {
    if (action === 'created') switchState('open');
    startedRunId = null;
    discussion.open(entry, action);
  }

  async function syncScope(onlyFailed = false) {
    const view = syncView, targets = onlyFailed ? retryTargets : manualSyncTargets, previous = onlyFailed ? lastSync : undefined;
    if (targets.length === 0) return;
    autoSync = createAutomaticSyncState({
      recoveryEpisode: autoSync.recoveryEpisode, automaticSyncTargets: autoSync.automaticSyncTargets,
      automaticSyncAttempted: [...new Set([...autoSync.automaticSyncAttempted, ...targets.map((c) => c.id)])],
    });
    syncingConnections = [...new Set([...syncingConnections, ...targets.map((c) => c.id)])];
    syncNote = null;
    let progress: SyncNote | null = null;
    const canReport = () => view === syncView && syncNote === progress && !loader.signal.aborted;
    try {
      const result = mergeSync(previous, await runTracedManualSync(targets, loader.signal, (current, total, name) => {
        if (onlyFailed && (view !== syncView || !inCheckedScope(targets[current - 1]!))) throw new DOMException('Sync view changed', 'AbortError');
        if (!canReport()) return;
        progress = syncNote = { message: `Syncing ${current} of ${total} ${total === 1 ? 'repository' : 'repositories'} (${name})…`, view };
      }));
      if (canReport()) syncNote = { message: result.message, view, result };
      if (view.episode === autoSync.recoveryEpisode || targets.some(inCheckedScope)) await loader.load();
    } catch {
      if (canReport()) syncNote = { message: 'Sync could not be started. Try again.', view };
    } finally {
      if (syncNote === progress) syncNote = null;
      syncingConnections = syncingConnections.filter((id) => !targets.some((c) => c.id === id));
    }
  }

  function applyAutoSyncFailures(targets: readonly Connection[], failures: AutomaticSyncFailureEntry[]) {
    const merged = mergeAutomaticSyncFailures(autoSync.automaticSyncFailures, targets, failures, scopeParts.checked);
    autoSync = { ...autoSync, automaticSyncFailures: merged.failures, automaticSyncError: merged.error, automaticSyncErrorFollowedFailure: merged.followedFailure };
  }

  async function recoverIssues(targets: readonly Connection[], episode: string, failures: readonly SnapshotFailure[]) {
    const eligible = targets.filter((c) => !autoSync.automaticSyncAttempted.includes(c.id) && !syncingConnections.includes(c.id));
    if (eligible.length === 0) return;
    autoSync = {
      ...autoSync, automaticSyncTargets: [...eligible],
      automaticSyncAttempted: [...new Set([...autoSync.automaticSyncAttempted, ...eligible.map((c) => c.id)])],
      backgroundSyncObserved: autoSync.backgroundSyncObserved.filter((id) => !eligible.some((c) => c.id === id)),
    };
    automaticSyncConnections = [...new Set([...automaticSyncConnections, ...eligible.map((c) => c.id)])];
    syncNote = null; logIssuesSnapshotFailures(failures);
    syncingConnections = [...new Set([...syncingConnections, ...eligible.map((c) => c.id)])];
    try {
      const result = await syncConnections(eligible, loader.signal, true, { trigger: 'automatic' });
      const relevant = eligible.filter((c) => episode === autoSync.recoveryEpisode || scopeParts.checked.some((cur) => cur.id === c.id));
      if (relevant.length === 0) return;
      await loader.load();
      const stillRelevant = relevant.filter((c) => scopeParts.checked.some((cur) => cur.id === c.id));
      if (stillRelevant.length === 0) return;
      const { failedTargets, entries } = collectFailedRecoveryTargets(stillRelevant, result, loader.data, loader.errorText);
      if (failedTargets.length > 0) { autoSync = { ...autoSync, automaticSyncTargets: failedTargets }; applyAutoSyncFailures(eligible, entries); }
      else applyAutoSyncFailures(eligible, []);
    } catch {
      const relevant = eligible.filter((c) => episode === autoSync.recoveryEpisode || scopeParts.checked.some((cur) => cur.id === c.id));
      if (relevant.length > 0) {
        logAutoSyncStartFailed();
        applyAutoSyncFailures(relevant, relevant.map((connection) => ({ connection, message: 'Automatic Sync could not be started.', loadFailed: true })));
      }
    } finally {
      syncingConnections = syncingConnections.filter((id) => !eligible.some((c) => c.id === id));
      automaticSyncConnections = automaticSyncConnections.filter((id) => !eligible.some((c) => c.id === id));
    }
  }

  $effect(() => {
    const episode = `${shell.scope ?? 'all'}:${stateFilter}`;
    const data = loader.data;
    const loadError = loader.errorText;
    const activeSyncConnections = [...syncingConnections];
    const activeAutomaticSync = [...automaticSyncConnections];
    untrack(() => {
      const { next, recover } = evaluateAutomaticSyncEpisode({
        episode, scope: shell.scope, data, loadError, activeSyncConnections, activeAutomaticSync, state: autoSync,
      });
      autoSync = next;
      if (recover) void recoverIssues(recover.targets, episode, recover.failures);
    });
  });

  async function loadMore(list: readonly TruncatedSnapshot[], current: readonly ScopedIssue[]) {
    const generation = snapshotGeneration, snapshot = loader.data;
    const currentPage = () => !loader.signal.aborted && generation === snapshotGeneration && snapshot === loader.data;
    loadingMore = true;
    try {
      const more = await fetchMoreIssueSnapshotPages(list, stateFilter, loader.signal);
      if (!currentPage()) return;
      rowsOverride = [...current.filter((r) => !more.reloadedIds.has(r.connection.id)), ...more.entries];
      publishedRows = pendingPublications(shell, scopeParts.checked, more.entries);
      remainingTruncated = more.truncated;
    } catch (error) { if (currentPage()) throw error; }
    finally { if (generation === snapshotGeneration) loadingMore = false; }
  }

  function handleIssueSaved(issue: IssueRow, baselineRevision: string, entry = editing) {
    if (!entry) return;
    const next = applySavedIssueOverlay({ entry, issue, baselineRevision, baseRows: rowsOverride ?? loader.data?.rows ?? [], editedRows, createdRows });
    rowsOverride = next.rowsOverride; editedRows = next.editedRows; createdRows = next.createdRows;
    editing = null;
    if (expandedKey === issueRowId(entry.connection.id, entry.item.key)) discussion.clear();
    syncNote = { connection: entry.connection, message: `${issue.state === 'closed' ? 'Closed' : 'Updated'} work item #${issue.key} in ${entry.connection.name}.` };
    if (issue.state === 'closed') shell.refreshSummary?.();
    else void loader.load();
  }

  function onLocalChange(entry: ScopedIssue, updated: IssueDetailDto, revision: string) {
    if (expandedKey !== issueRowId(entry.connection.id, entry.item.key)) return;
    discussion.replace(updated);
    if (updated.issue.state === 'closed') handleIssueSaved(updated.issue, revision, entry);
  }

  function switchState(next: IssueStateFilter) {
    if (stateFilter === next) return;
    discussion.clear();
    autoSync = createAutomaticSyncState({ recoveryEpisode: autoSync.recoveryEpisode });
    stateFilter = next; rowsOverride = null; remainingTruncated = null; void loader.load();
  }

</script>

<div class="work-page" use:queueKeys>
  <PageHeader title="Issues" {context}>
    {#snippet controls()}
      <div class="seg-toggle" role="group" aria-label="Issue state">
        <button type="button" aria-pressed={stateFilter === 'open'} onclick={() => switchState('open')}>Open</button>
        <button type="button" aria-pressed={stateFilter === 'closed'} onclick={() => switchState('closed')}>Closed</button>
        <button type="button" aria-pressed={stateFilter === 'archived'} onclick={() => switchState('archived')}>Archived</button>
      </div>
    {/snippet}
    {#snippet actions()}
      {#if !loader.signedOut && scopeParts.checked.length > 0}
        <button type="button" data-sync onclick={() => void syncScope()} disabled={manualSyncTargets.length === 0}>
          {scopeSyncing ? 'Syncing…' : 'Sync'}
        </button>
        <button type="button" disabled={!brainstormTargets.length} aria-describedby={brainstormTargets.length ? undefined : `${uid}-brainstorms-reason`}
          onclick={() => session.browseBrainstorms()}>Brainstorms</button>
        {#if !brainstormTargets.length}
          <span class="muted" id={`${uid}-brainstorms-reason`}>Connect or select a GitHub.com or Classic Git repository to view brainstorms.</span>
        {/if}
        {#if session.createTargets.length > 0}
          <button type="button" class="primary" data-new-issue aria-expanded={composer.creating} bind:this={composerToggle}
            disabled={composer.createBusy || runStartBusy || scopedStarts.length > 0}
            onclick={session.toggle}>
            {#if !composer.creating}<svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d={icons.plus} /></svg>{/if}
            {composer.creating ? 'Minimize draft' : 'New work item'}
          </button>
        {/if}
      {/if}
    {/snippet}
  </PageHeader>

  {#if attention && !loader.signedOut}<CrossScopeNotice {...attention} {remember} bind:bookmark={elsewhere} onShowAll={() => shell.setScope(null)} />{/if}
  {#if syncNote && !loader.signedOut && ('connection' in syncNote ? inCheckedScope(syncNote.connection) : syncNote.view === syncView)}
    <p class="sheet notice" role="status">{syncNote.message}</p>
    {#if lastSync && !lastSync.successful}<details class="notice"><summary>Sync details</summary>{syncDetails(scopeParts.checked, lastSync)}</details>{/if}
    {#if retryTargets.length}<button type="button" onclick={() => void syncScope(true)}>Retry failed syncs ({retryTargets.length})</button>{/if}
  {/if}
  {#each scopedStarts as pendingRun (pendingRun.requestId)}
    {@const starting = startingConnection === pendingRun.connection.id}
    <div class="sheet notice sync-banner" role="alert">
      <strong>{pendingRun.connection.name}</strong>
      <span>{starting ? 'The work item was created. Finishing the run start…' : pendingRun.error}</span>
      {#if pendingRun.error}
        <button type="button" class="quiet-action" disabled={runStartBusy} onclick={() => void startPendingRun(pendingRun)}>
          {starting ? 'Starting…' : 'Retry starting run'}
        </button>
      {/if}
    </div>
  {/each}

  {#if !loader.signedOut && (loader.data?.connections.length ?? 0) > 0}
    <IssueComposerPanel bind:this={composerPanel} {uid} bind:composer createTargets={session.createTargets}
      selectedCreateConn={session.connection} onBrainstorm={session.brainstormFromDraft}
      candidates={stateFilter === 'open' && loader.currentAccess ? rows : []}
      editingKey={session.editingKey} composerKey={session.composerKey} unsafeToLeave={session.unsafeToLeave} {runStartBusy}
      discarding={session.discarding} localCreateRequestId={session.localCreateRequestId}
      hasScopedStarts={scopedStarts.length > 0} signedOut={loader.signedOut} lifetime={loader.signal}
      queueReady={Boolean(loader.data && loader.data.episode === currentEpisode)}
      onDiscard={session.discard} onIssueCreated={handleIssueCreated} />
  {/if}

  {#if loader.signedOut}
    <SignedOutPanel heading="Sign in to browse issues and start runs" detail="Connect a repository in Settings to triage open issues and start Copilot runs." />
  {:else if loader.errorText && (!loader.data || loader.data.episode !== currentEpisode)}
    <div class="sheet state-panel">
      <p class="state-heading">Issues are unavailable</p>
      <p class="muted">{loader.errorText}</p>
      <button type="button" class="primary" onclick={() => void loader.load()}>Retry</button>
    </div>
  {:else if !loader.data || loader.data.episode !== currentEpisode}
    <div class="sheet state-panel" aria-busy="true"><p class="muted">Loading issues…</p></div>
  {:else if loader.data.connections.length === 0}
    <div class="sheet state-panel">
      <p class="state-heading">No repositories connected</p>
      <p class="muted">Connect a repository in Settings to sync issues and start runs.</p>
      <a class="primary" href="/settings/repository">Connect a repository</a>
    </div>
  {:else}
    {@const truncatedRepos = remainingTruncated ?? loader.data.truncated}
    {@const filtered = filterIssueRows(rows, { query, sort, factoryOnly, hasRunOnly, unassignedOnly })}
    {@const automaticSyncProgressLabel = formatAutomaticSyncProgressLabel({
      automaticScopeSyncing, scopeSyncing, failedRepos: loader.data.failed, syncingRepos: loader.data.syncing,
      automaticSyncAttempted: autoSync.automaticSyncAttempted, automaticSyncTargets: autoSync.automaticSyncTargets, automaticScopeTargets,
    })}
    {#if editing}
      <IssueEditDialog connectionId={editing.connection.id} issueKey={editing.item.key} lifetime={loader.signal}
        allowNewLabels={editing.connection.provider === 'local_git'}
        onClose={() => { editing = null; }} onSaved={handleIssueSaved} />
    {/if}
    <Coverage unchecked={scopeParts.unchecked} checked={scopeParts.checked.length} onChecked={() => void loader.load()} />
    <IssuesQueueList {uid} scope={shell.scope} checked={scopeParts.checked} {stateFilter} {rows} {filtered}
      bind:query bind:sort bind:factoryOnly bind:hasRunOnly bind:unassignedOnly onClearFilters={clearFilters}
      {expandedKey} {discussion} currentAccess={!!loader.currentAccess} {startedRunId} {pendingStarts}
      refusedStarts={scopedRefusals}
      automaticSyncError={autoSync.automaticSyncError} automaticSyncFailures={autoSync.automaticSyncFailures}
      {automaticSyncProgressLabel} failedRepos={loader.data.failed}
      {truncatedRepos} {loadingMore} notSyncedRepos={loader.data.unsynced} syncingRepos={loader.data.syncing}
      manualSyncDisabled={manualSyncTargets.length === 0} {duplicateCollisions} onSignedOut={loader.markSignedOut}
      lifetime={loader.signal} {remember} {onLocalChange} onToggleIssue={showIssue} onEditIssue={(entry) => { editing = entry; }}
      onRunStarted={recordRun} onLoadMore={() => void loadMore(truncatedRepos, loadedRows)}
      onSyncScope={() => void syncScope()} onResolveCollision={resolveCollision} />
  {/if}
</div>

<style>
  .work-page { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); overflow-wrap: anywhere; }
  .seg-toggle { display: inline-flex; }
  .seg-toggle button { border-radius: 0; border-color: var(--line); }
  .seg-toggle button:first-child { border-radius: var(--radius) 0 0 var(--radius); }
  .seg-toggle button:last-child { border-radius: 0 var(--radius) var(--radius) 0; margin-inline-start: -1px; }
  .seg-toggle button[aria-pressed='true'] { position: relative; z-index: 1; border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .sync-banner { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .ext-icon { inline-size: 13px; block-size: 13px; }
</style>
