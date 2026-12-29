<script module lang="ts">
  import { defineQueue } from '../../shell/context.js';
  import CrossScopeNotice, { type ElsewhereBookmark } from '../../shell/ui/CrossScopeNotice.svelte';
  import type { IssueQueueState } from './types.js';

  const useIssueQueue = defineQueue<IssueQueueState & { elsewhere: ElsewhereBookmark }>();
</script>

<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { untrack } from 'svelte';
  import type { IssueCreatedDto, IssueDetailDto, IssueRowDto } from '../../../shared/slices/issues/schemas.js';
  import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import type { CollisionGuard } from '../runs/stop-review.js';
  import type { RunLaunch as RunLaunchInput } from '../runs/api.js';
  import { useShell } from '../../shell/context.js';
  import { createContinuation } from '../../shell/queue/continuation.svelte.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import SignedOutPanel from '../../shell/layout/SignedOutPanel.svelte';
  import { createFilterReset } from '../../shell/queue/queue-filters.svelte.js';
  import {
    failedSyncTargets, mergeSync, scopeContextLabel, splitScopeConnections, syncConnections, syncDetails,
    type SnapshotFailure, type TruncatedSnapshot,
  } from '../../shell/queue/scope-sync.js';
  import { createQueueRefresh } from '../../shell/queue/queue-refresh.svelte.js';
  import { sameConnectionBinding } from '../../shell/routing/scope.js';
  import Coverage from '../../shell/ui/Coverage.svelte';
  import { queueKeys } from '../../shell/ui/keys.js';
  import { icons } from '../../shell/ui/icons.js';
  import {
    fetchMoreIssueSnapshotPages, logAutoSyncStartFailed, logIssuesSnapshotFailures, runTracedManualSync, stopCollidingIssueRun,
  } from './api.js';
  import { createComposerSession } from './composer-session.svelte.js';
  import { pendingPublications } from './composer-drafts.svelte.js';
  import { createDiscussion } from './discussion.svelte.js';
  import { checkedBinding, createIssueRunStarts } from './run-starts.svelte.js';
  import IssueComposerPanel from './components/IssueComposerPanel.svelte';
  import IssuesQueueList from './components/IssuesQueueList.svelte';
  import { ISSUES_POLL_MS } from './constants.js';
  import { watchIssueCollisions } from './collisions.svelte.js';
  import IssueEditDialog from './IssueEditDialog.svelte';
  import {
    applyReconciledEdits, applySavedIssueOverlay, collectFailedRecoveryTargets,
    composerDraftFields, createAutomaticSyncState, evaluateAutomaticSyncEpisode,
    filterIssueRows, formatAutomaticSyncProgressLabel, issueRowId, mergeAutomaticSyncFailures,
    mergeCreatedAndEditedRows, type readIssueQueue, shouldPollIssuesPage,
  } from './model.js';
  import type {
    AutomaticSyncFailureEntry, ComposerDraftState, CreatedIssue, EditedIssue, IssuesData,
    IssueStateFilter, ScopedIssue, SyncNote, IssueSortKey,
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
  let syncNote = $state.raw<SyncNote | null>(null), autoSync = $state(createAutomaticSyncState());
  let rowsOverride = $state<ScopedIssue[] | null>(null), remainingTruncated = $state<TruncatedSnapshot[] | null>(null);
  const continuation = createContinuation();

  let composer = $state<ComposerDraftState>({
    ...composerDraftFields(),
    creating: new URLSearchParams(location.search).get('new') === '1',
    targetConnectionId: '', recoveries: [], uploadsPending: 0, createBusy: false,
  });
  let createdRows = $state<CreatedIssue[]>([]), editedRows = $state<EditedIssue[]>([]);
  let publishedRows = $state.raw<CreatedIssue[]>([]);
  const unsyncedRows = $derived([...publishedRows, ...createdRows]);
  let startedRunId = $state<string | null>(null);
  let editing = $state<ScopedIssue | null>(null);
  let passive = false;

  async function resolveCollision(kind: 'local' | 'remote', runId: string, beforeDispatch: CollisionGuard) {
    const message = await stopCollidingIssueRun(kind, runId, loader.signal, beforeDispatch);
    if (!loader.signal.aborted && !loader.signedOut) { void loader.load(); shell.refreshSummary?.(); }
    return message;
  }

  const loader = createPageLoader<IssuesData>(
    { key: 'factory:issues', source: () => {
      const request = read;
      return async (signal) => {
        background.beginRead();
        const reconcile = observeIssues();
        const { data, freshness, reconciled } = await request(shell.scope, stateFilter, passive ? [] : editedRows, signal, background.depth);
        signal.throwIfAborted();
        const applied = applyReconciledEdits(reconciled, editedRows, createdRows);
        const retained = (row: { connection: ConnectionItemDto }) => checkedBinding(data.connections, row.connection);
        starts.retain(data.connections);
        publishedRows = pendingPublications(shell, splitScopeConnections(data.connections, shell.scope).checked, data.rows);
        editedRows = applied.editedRows.filter(retained);
        createdRows = applied.createdRows.filter(retained);
        reconcile(data.rows);
        rowsOverride = null; remainingTruncated = null;
        return { data, freshness };
      };
    } },
    'Issues could not be loaded. Try again.',
    {
      watchScope: true, pollMs: ISSUES_POLL_MS,
      onData: data => { background.accepted(data.fetched); if (!data.failed.length) passive = false; },
      pollWhile: (d) => !editing && !discussion.comment && !continuation.state.loading && shouldPollIssuesPage(d, shell.scope, editedRows, syncingConnections),
      onBeforeLoad: (cause) => {
        if (cause !== 'poll') { background.depth.clear(); passive = false; }
        continuation.reset();
        if (cause === 'poll' || (cause !== 'scope' && untrack(() => discussion.connection?.provider === 'local_git'))) return;
        discussion.clear(); startedRunId = null;
      },
    },
  );

  const access = $derived(loader.currentAccess);
  const rowAccess = $derived(access && new AbortController());
  // A newer choice supersedes the publication even if its own CSRF read is cancelled.
  const newerStarts = new Set<string>();
  const starts = createIssueRunStarts(loader, {
    get access() { return rowAccess?.signal; },
    rowStarted(key) { if (composer.createBusy) newerStarts.add(key); },
    recordRun,
  });
  $effect.pre(() => {
    const current = rowAccess;
    return () => current?.abort();
  });
  const runStartBusy = $derived(starts.busy);
  const discussion = createDiscussion(loader.signal, () => unsyncedRows, (signedOut) => {
    if (signedOut) loader.markSignedOut();
    else void loader.load(true);
  });
  const expandedKey = $derived(discussion.key);
  const background = createQueueRefresh({
    source: 'work_items', signal: loader.signal,
    readFailed: () => !!loader.errorText,
    connections: () => loader.data?.connections ?? [], scope: () => shell.scope, authorized: () => !!access,
    view: () => `${currentEpisode}:${shell.accessVersion}`,
    fetched: () => loader.data?.fetched,
    blocked: () => !!editing || !!discussion.comment || continuation.state.loading || loader.pending || scopeSyncing,
    refresh() { passive = true; return loader.load(false, 'poll'); },
    signedOut: loader.markSignedOut,
  });
  const scopeParts = $derived(background.scope);
  const loadedRows = $derived(rowsOverride ?? loader.data?.rows ?? []);
  const rows = $derived(mergeCreatedAndEditedRows(loadedRows, stateFilter, scopeParts.checked, editedRows, unsyncedRows)
    .filter(r => !background.withheld.has(r.connection.id)).map(starts.withReceipt));
  const attention = $derived(loader.currentAccess && loader.data && shell.pulse?.otherScopeNeedsYou(shell.scope, loader.data));
  const inCheckedScope = (c: ConnectionItemDto) => checkedBinding(scopeParts.inScope, c);
  const scopedStarts = $derived(starts.publications.filter((pending) => inCheckedScope(pending.connection)));
  const scopedRefusals = $derived(new Map([...starts.refused].filter(([, row]) => loader.currentAccess && inCheckedScope(row.connection))));
  const scopeSyncing = $derived(scopeParts.checked.some((connection) => syncingConnections.includes(connection.id)));
  const manualSyncTargets = $derived(background.manual.filter((connection) =>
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
    get hasPendingStarts() { return starts.pending; },
    get toggleButton() { return composerToggle; },
    signal: loader.signal, resetTransientState: () => composerPanel?.resetTransientState(),
    clearAiRequest: () => composerPanel?.clearAiRequest(),
  });
  const brainstormTargets = $derived(session.brainstormTargets);
  const context = $derived(scopeContextLabel(shell.scope, shell.scopeName, scopeParts.checked.length, scopeParts.inScope.length));
  const collisions = watchIssueCollisions(loader, () => currentEpisode, () => scopeParts.checked);

  $effect.pre(() => {
    if (!composer.createBusy) newerStarts.clear();
    if (editing && !checkedBinding(background.expired.has(editing.connection.id) ? background.manual : scopeParts.checked, editing.connection)) editing = null;
    if (discussion.connection && !inCheckedScope(discussion.connection)) discussion.clear(background.expired.has(discussion.connection.id));
    if (loader.signedOut || owner !== shell.drafts) {
      discussion.clear(); discussion.unsent.length = 0;
      starts.clear(); syncNote = null; createdRows = []; editedRows = []; publishedRows = [];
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

  function observeIssues() {
    const reconcile = starts.observeReceipts();
    return (entries: IssuesData['rows']) => {
      const overlays = [...editedRows, ...createdRows];
      for (const { connection, item, current } of entries) {
        if (!current) continue;
        // Saved fields can outlive a page, but must not mask its run or restore a withdrawn offer.
        for (const overlay of overlays) {
          if (overlay.item.key !== item.key || !sameConnectionBinding(overlay.connection, connection)) continue;
          if (item.run === undefined) delete overlay.item.run;
          else overlay.item.run = item.run;
        }
        reconcile(connection.id, item.key);
      }
    };
  }

  function recordRun({ connection, item }: ScopedIssue, runId: string, published: boolean) {
    if (expandedKey === issueRowId(connection.id, item.key)) startedRunId = runId;
    if (published) syncNote = { connection, message: `Created work item #${item.key} in ${connection.name} and started a run.` };
  }

  async function handleIssueCreated(
    created: IssueCreatedDto & { connection: ConnectionItemDto; requestId: string | null; launch: RunLaunchInput | undefined },
    ctx: Context,
  ) {
    const { connection, issue, description, requestId, launch } = created;
    if (owner !== shell.drafts || (loader.data && !checkedBinding(loader.data.connections, connection))) return;
    session.clear();
    syncNote = { connection, message: created.recovered
      ? `Confirmed work item #${issue.key} in ${connection.name}. No run was started.`
      : `Created work item #${issue.key} in ${connection.name}.` };
    // Sync can expose the issue while its publication reply is still in flight.
    const key = issueRowId(connection.id, issue.key);
    if (newerStarts.has(key) || starts.stateFor(key) || starts.receipts.has(key) || starts.refused.has(key) ||
        rows.some((row) => sameConnectionBinding(row.connection, connection) && row.item.key === issue.key && row.item.run)) {
      shell.refreshSummary?.();
      return;
    }
    createdRows = [{ connection, item: issue, description }, ...createdRows];
    // Reserve a requested start before the expanded row mounts its own launcher.
    if (inCheckedScope(connection)) showIssue({ connection, item: issue }, 'created');
    if (requestId) await starts.afterPublication({ connection, issue, requestId, launch, retry: false }, ctx);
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
        if (onlyFailed && (view !== syncView || !loader.currentAccess || !checkedBinding(background.manual, targets[current - 1]!))) {
          throw new DOMException('Sync view changed', 'AbortError');
        }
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

  function applyAutoSyncFailures(targets: readonly ConnectionItemDto[], failures: AutomaticSyncFailureEntry[]) {
    const merged = mergeAutomaticSyncFailures(autoSync.automaticSyncFailures, targets, failures, scopeParts.checked);
    autoSync = { ...autoSync, automaticSyncFailures: merged.failures, automaticSyncError: merged.error, automaticSyncErrorFollowedFailure: merged.followedFailure };
  }

  async function recoverIssues(targets: readonly ConnectionItemDto[], episode: string, failures: readonly SnapshotFailure[]) {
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
      if (recover && !passive) void recoverIssues(recover.targets.filter(c => !background.withheld.has(c.id)), episode, recover.failures);
    });
  });

  function loadMore(list: readonly TruncatedSnapshot[]) {
    const reconcile = observeIssues();
    return continuation.load(loader, (signal) => fetchMoreIssueSnapshotPages(list, stateFilter, signal, background.depth), (more) => {
      background.more(list);
      reconcile(more.entries);
      rowsOverride = [...loadedRows.filter((r) => !more.reloadedIds.has(r.connection.id)), ...more.entries];
      publishedRows = pendingPublications(shell, scopeParts.checked, more.entries);
      remainingTruncated = more.truncated;
    });
  }

  function handleIssueSaved(issue: IssueRowDto, baselineRevision: string, entry = editing) {
    if (!entry) return;
    const next = applySavedIssueOverlay({ entry, issue, baselineRevision, baseRows: rowsOverride ?? loader.data?.rows ?? [], editedRows, createdRows });
    rowsOverride = next.rowsOverride; editedRows = next.editedRows; createdRows = next.createdRows;
    editing = null;
    if (expandedKey === issueRowId(entry.connection.id, entry.item.key)) discussion.clear();
    syncNote = { connection: entry.connection, message: `${issue.state === 'closed' ? 'Closed' : 'Updated'} work item #${issue.key} in ${entry.connection.name}.` };
    if (issue.state !== entry.item.state) shell.refreshSummary?.();
    if (issue.state === 'open' && stateFilter !== 'open') switchState('open');
    else if (issue.state === 'open') void loader.load();
  }

  function onLocalChange(entry: ScopedIssue, updated: IssueDetailDto, revision: string) {
    if (expandedKey !== issueRowId(entry.connection.id, entry.item.key)) return;
    discussion.replace(updated);
    if (updated.issue.state !== entry.item.state) handleIssueSaved(updated.issue, revision, entry);
  }

  function switchState(next: IssueStateFilter) {
    if (stateFilter === next) return;
    discussion.clear();
    autoSync = createAutomaticSyncState({ recoveryEpisode: autoSync.recoveryEpisode });
    background.depth.clear();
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
      {#if !loader.signedOut && background.manual.length > 0}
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
  {#if background.message}<p class="notice" role="status">{background.message}</p>{/if}

  {#if attention && !loader.signedOut}<CrossScopeNotice {...attention} {remember} bind:bookmark={elsewhere} onShowAll={() => shell.setScope(null)} />{/if}
  {#if syncNote && !loader.signedOut && ('connection' in syncNote ? inCheckedScope(syncNote.connection) : syncNote.view === syncView)}
    <p class="sheet notice" role="status">{syncNote.message}</p>
    {#if lastSync && !lastSync.successful}<details class="notice"><summary>Sync details</summary>{syncDetails(scopeParts.checked, lastSync)}</details>{/if}
    {#if retryTargets.length}<button type="button" onclick={() => void syncScope(true)}>Retry failed syncs ({retryTargets.length})</button>{/if}
  {/if}
  {#each scopedStarts as pendingRun (pendingRun.requestId)}
    {@const starting = pendingRun.starting}
    <div class="sheet notice sync-banner" role="alert">
      <strong>{pendingRun.connection.name}</strong>
      <span>{starting ? 'The work item was created. Finishing the run start…'
        : pendingRun.launch ? `Work item #${pendingRun.issue.key} was created. Its run start is unconfirmed. Retrying uses the same request and will not create the work item again.`
        : `Work item #${pendingRun.issue.key} was created, but its run could not be started. The work item will not be created again.`}</span>
      {#if !starting && pendingRun.retryHint}<span>{pendingRun.retryHint}</span>{/if}
      {#if pendingRun.retry}
        <button type="button" class="quiet-action" disabled={runStartBusy || !access} onclick={() => starts.retry(pendingRun)}>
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
        expired={background.expired.has(editing.connection.id)} allowNewLabels={editing.connection.provider === 'local_git'}
        onClose={() => { editing = null; }} onSaved={handleIssueSaved} />
    {/if}
    <Coverage unchecked={scopeParts.unchecked} checked={scopeParts.checked.length} onChecked={() => void loader.load()} />
    {#if continuation.state.failed}<p class="sheet notice" role="alert">Could not load more issues. Try Load more again.</p>{/if}
    <IssuesQueueList {uid} scope={shell.scope} checked={scopeParts.checked} {stateFilter} {rows} {filtered}
      bind:query bind:sort bind:factoryOnly bind:hasRunOnly bind:unassignedOnly onClearFilters={clearFilters}
      {expandedKey} {discussion} currentAccess={!!access} {startedRunId} withReceipt={starts.withReceipt}
      launchFor={(entry) => rowAccess ? starts.forRow(entry, rowAccess.signal) : null}
      startState={starts.stateFor} refusedStarts={scopedRefusals}
      automaticSyncError={autoSync.automaticSyncError} automaticSyncFailures={autoSync.automaticSyncFailures}
      {automaticSyncProgressLabel} failedRepos={loader.data.failed}
      {truncatedRepos} loadingMore={loader.pending || continuation.state.loading} notSyncedRepos={loader.data.unsynced} syncingRepos={loader.data.syncing}
      manualSyncDisabled={manualSyncTargets.length === 0} duplicateCollisions={collisions.current} onSignedOut={loader.markSignedOut}
      lifetime={loader.signal} {remember} {onLocalChange} onToggleIssue={showIssue} onEditIssue={(entry) => { editing = entry; }}
      onLoadMore={() => void loadMore(truncatedRepos)}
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
