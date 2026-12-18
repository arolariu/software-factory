<script module lang="ts">
  import { defineQueue } from '../../shell/context.js';
  import CrossScopeNotice, { type ElsewhereBookmark } from '../../shell/ui/CrossScopeNotice.svelte';
  import type { IssueQueueState } from './types.js';

  const useIssueQueue = defineQueue<IssueQueueState & { elsewhere: ElsewhereBookmark }>();
</script>

<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount, tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import type { DraftIssueDto, IssueCreatedDto, IssueDetailDto } from '../../../shared/slices/issues/schemas.js';
  import { readRunsOverview, type RunsOverview } from '../runs/control-room-client.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import { createFilterReset } from '../workbench/queue-filters.svelte.js';
  import type { CollisionGuard } from '../runs/stop-review.js';
  import type { RunLaunch as RunLaunchInput } from '../runs/api.js';
  import { useShell } from '../../shell/context.js';
  import { accessProblem } from '../../shell/http/client.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import SignedOutPanel from '../../shell/layout/SignedOutPanel.svelte';
  import Coverage from '../../shell/ui/Coverage.svelte';
  import { queueKeys } from '../../shell/ui/keys.js';
  import { icons } from '../../shell/ui/icons.js';
  import {
    failedSyncTargets, mergeSync, scopeContextLabel, splitScopeConnections, syncConnections, syncDetails,
    type Connection, type SnapshotFailure, type TruncatedSnapshot,
  } from '../workbench/scope-sync.js';
  import {
    fetchMoreIssueSnapshotPages,
    fetchScopedIssuesSnapshot, launchPendingIssueRun, logAutoSyncStartFailed,
    logIssuesSnapshotFailures, runTracedManualSync, runTracedPendingStart, stopCollidingIssueRun,
  } from './api.js';
  import { createComposerDrafts } from './composer-drafts.svelte.js';
  import { createDiscussion } from './discussion.svelte.js';
  import IssueComposerPanel from './components/IssueComposerPanel.svelte';
  import BrainstormDialog from './components/BrainstormDialog.svelte';
  import IssuesQueueList from './components/IssuesQueueList.svelte';
  import { ISSUES_POLL_MS, OVERVIEW_RUNS_WINDOW } from './constants.js';
  import IssueEditDialog from './IssueEditDialog.svelte';
  import {
    applyReconciledEdits, applySavedIssueOverlay, collectFailedRecoveryTargets,
    composerSlotKey, computeDuplicateRunCollisions, createAutomaticSyncState, evaluateAutomaticSyncEpisode,
    filterIssueRows, formatAutomaticSyncProgressLabel, issueRowId, mergeAutomaticSyncFailures,
    mergeCreatedAndEditedRows, reconcileOpenEditedIssues, shouldPollIssuesPage,
  } from './model.js';
  import type {
    AutomaticSyncFailureEntry, ComposerDraftState, CreatedIssue, EditedIssue, IssueRow, IssuesData,
    IssueStateFilter, PendingRunStart, ScopedIssue, SyncNote, IssueSortKey,
  } from './types.js';

  const shell = useShell(), uid = $props.id();
  let composerPanel = $state<IssueComposerPanel>();
  let composerToggle = $state<HTMLButtonElement>(), discarding = $state(false);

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
  let snapshotGeneration = 0, snapshotLoad = 0;

  let composer = $state<ComposerDraftState>({
    creating: new URLSearchParams(location.search).get('new') === '1',
    targetConnectionId: '', prompt: '', title: '', body: '', labels: [],
    receipts: [], uploads: [], recoveries: [], uploadsPending: 0, batch: crypto.randomUUID(), connectionId: '', createBusy: false, createError: '',
  });
  let createdRows = $state<CreatedIssue[]>([]), editedRows = $state<EditedIssue[]>([]);
  let startingConnection = $state<string | null>(null);
  const runStartBusy = $derived(startingConnection !== null), pendingStarts = new SvelteMap<string, PendingRunStart>();

  let startedRunId = $state<string | null>(null);
  let editing = $state<ScopedIssue | null>(null);

  async function resolveCollision(kind: 'local' | 'remote', runId: string, beforeDispatch: CollisionGuard) {
    const message = await stopCollidingIssueRun(kind, runId, loader.signal, beforeDispatch);
    if (!loader.signal.aborted && !loader.signedOut) { void loader.load(); shell.refreshSummary?.(); }
    return message;
  }

  const loader = createPageLoader<IssuesData>(
    async (signal) => {
      const load = ++snapshotLoad;
      const generation = snapshotGeneration;
      const view = stateFilter;
      const { data, freshness, targets } = await fetchScopedIssuesSnapshot(shell.scope, view, signal);
      if (targets.length === 0) return { data, freshness };
      const reconciled = view === 'open'
        ? await reconcileOpenEditedIssues(editedRows, targets, {
            entries: data.rows, unsynced: data.unsynced, syncing: data.syncing, failed: data.failed, truncated: data.truncated,
          }, signal)
        : [];
      signal.throwIfAborted();
      if (load === snapshotLoad && generation === snapshotGeneration) {
        const applied = applyReconciledEdits(reconciled, editedRows, createdRows);
        editedRows = applied.editedRows; createdRows = applied.createdRows;
      }
      if (generation === snapshotGeneration) { rowsOverride = null; remainingTruncated = null; }
      return { data, freshness };
    },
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

  const discussion = createDiscussion(loader.signal, () => createdRows, (signedOut) => {
    if (signedOut) loader.markSignedOut();
    else void loader.load(true);
  });
  const expandedKey = $derived(discussion.key);
  const scopeParts = $derived(splitScopeConnections(loader.data?.connections ?? [], shell.scope));
  const loadedRows = $derived(rowsOverride ?? loader.data?.rows ?? []);
  const rows = $derived(mergeCreatedAndEditedRows(loadedRows, stateFilter, scopeParts.checked, editedRows, createdRows));
  const attention = $derived(loader.currentAccess && loader.data && shell.pulse?.otherScopeNeedsYou(shell.scope, loader.data));
  const inCheckedScope = (c: Connection) => scopeParts.checked.some((cur) => cur.id === c.id && cur.repoId === c.repoId);
  const scopedStarts = $derived([...pendingStarts.values()].filter((pending) => inCheckedScope(pending.connection)));
  const scopeSyncing = $derived(scopeParts.checked.some((connection) => syncingConnections.includes(connection.id)));
  const manualSyncTargets = $derived(scopeParts.checked.filter((connection) =>
    !syncingConnections.includes(connection.id) && !loader.data?.syncing.some((active) => active.id === connection.id)));
  const syncView = $derived({ episode: currentEpisode, version: shell.accessVersion });
  const lastSync = $derived(syncNote && 'view' in syncNote && syncNote.view === syncView ? syncNote.result : undefined);
  const retryTargets = $derived(lastSync && loader.currentAccess ? failedSyncTargets(lastSync, manualSyncTargets) : []);
  const automaticScopeSyncing = $derived(scopeParts.checked.some((c) => automaticSyncConnections.includes(c.id)));
  const automaticScopeTargets = $derived(scopeParts.checked.filter((c) => automaticSyncConnections.includes(c.id)));
  const createTargets = $derived(scopeParts.checked.filter((c) => c.provider === 'github' || c.provider === 'local_git'));
  const selectedCreateConn = $derived(createTargets.find((c) => c.id === composer.targetConnectionId) ?? createTargets[0] ?? null);
  const composerKey = $derived(composerSlotKey(selectedCreateConn));
  let brainstorm = $state.raw<{ connection: Connection; seed?: DraftIssueDto; batch?: string }>();
  const currentSeed = () => ({
    prompt: composer.prompt, title: composer.title, body: composer.body, labels: [...composer.labels],
  });
  function openBrainstorm(connection: Connection, seed?: DraftIssueDto) {
    brainstorm = { connection, ...(seed && { seed, batch: composer.batch }) };
  }
  $effect.pre(() => {
    if (brainstorm && (loader.signedOut || !inCheckedScope(brainstorm.connection))) brainstorm = undefined;
  });
  function brainstormPublished(result: IssueCreatedDto) {
    const origin = brainstorm;
    if (!origin || !inCheckedScope(origin.connection)) return;
    if (origin.seed && origin.batch === composer.batch && !unsafeToLeave && !composer.receipts.length &&
        drafts.editingKey === composerSlotKey(origin.connection) && JSON.stringify(origin.seed) === JSON.stringify(currentSeed())) {
      drafts.clear();
    }
    recordCreated({ connection: origin.connection, ...result });
    shell.refreshSummary?.();
  }
  const unsafeToLeave = $derived(Boolean(composer.uploadsPending || composer.recoveries.length || composer.createBusy || runStartBusy));
  const drafts = createComposerDrafts(shell, untrack(() => composer), () => composerPanel?.resetTransientState(), () => unsafeToLeave);
  const context = $derived(scopeContextLabel(shell.scope, shell.scopeName, scopeParts.checked.length, scopeParts.inScope.length));
  let runSnapshot = $state.raw<{ access: NonNullable<typeof loader.currentAccess>; data: RunsOverview }>();
  const overview = $derived(runSnapshot && runSnapshot.access === loader.currentAccess ? runSnapshot.data : null);
  $effect(() => {
    const access = loader.data?.episode === currentEpisode ? loader.currentAccess : undefined;
    if (!access || !loader.data?.rows.some(({ item }) => item.run)) { runSnapshot = undefined; return; }
    const read = new AbortController();
    void readRunsOverview(OVERVIEW_RUNS_WINDOW, read.signal).then(
      (next) => { if (!read.signal.aborted) runSnapshot = Array.isArray(next?.runs) ? { access, data: next } : undefined; },
      (error) => {
        if (read.signal.aborted || access !== loader.currentAccess) return;
        runSnapshot = undefined;
        if (accessProblem(error) === 'AUTH_REQUIRED') loader.markSignedOut();
      },
    );
    return () => read.abort();
  });
  const duplicateCollisions = $derived(computeDuplicateRunCollisions(overview?.runs ?? [], scopeParts.checked.filter((c) =>
    overview?.repositories?.some((repo) => repo.connectionId === c.id && repo.id === c.repoId))));

  $effect.pre(() => {
    if (editing && !inCheckedScope(editing.connection)) editing = null;
    if (discussion.connection && !inCheckedScope(discussion.connection)) discussion.clear();
    if (loader.signedOut) {
      discussion.clear();
      pendingStarts.clear(); syncNote = null; createdRows = []; editedRows = [];
      untrack(drafts.clear); return;
    }
    const key = drafts.editingKey;
    if (key && loader.data && !loader.data.connections.some((c) => c.access === 'checked' && composerSlotKey(c) === key)) {
      untrack(drafts.clear);
    }
    if (selectedCreateConn) drafts.switchTo(selectedCreateConn);
  });

  function toggleComposer() {
    composer.creating = !composer.creating;
    if (!composer.creating) {
      drafts.save();
      composerPanel?.clearAiRequest();
    }
    composer.createError = '';
  }

  async function discardComposer(trigger: HTMLButtonElement) {
    if (discarding) return;
    discarding = true;
    try { await drafts.discard(loader.signal); }
    finally {
      discarding = false;
      await tick();
      if (!loader.signal.aborted && document.activeElement === document.body) {
        (composer.creating ? trigger : composerToggle)?.focus();
      }
    }
  }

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

  async function runPendingStart(pending: PendingRunStart, traceContext: Context): Promise<void> {
    if (runStartBusy) return;
    const id = pending.connection.id;
    startingConnection = id;
    pendingStarts.set(id, pending);
    try {
      const runId = await launchPendingIssueRun(
        pending, loader.signal, () => loader.signedOut || loader.signal.aborted, traceContext,
      );
      if (!runId) return;
      createdRows = createdRows.map((row) =>
        row.connection.id === pending.connection.id && row.item.key === pending.issue.key
          ? { ...row, item: { ...row.item, run: { runId, relation: 'parent' } } } : row);
      if (expandedKey === issueRowId(id, pending.issue.key)) startedRunId = runId;
      syncNote = { connection: pending.connection, message: `Created work item #${pending.issue.key} in ${pending.connection.name} and started a run.` };
      pendingStarts.delete(id);
      shell.refreshSummary?.();
    } catch (error) {
      if (pendingStarts.has(id)) pendingStarts.set(id, {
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
    created: { connection: Connection; issue: IssueRow; description: IssueDetailDto['description']; requestId: string | null; launch: RunLaunchInput | undefined },
    ctx: Context,
  ) {
    drafts.clear();
    recordCreated(created);
    if (created.requestId) await runPendingStart({ connection: created.connection, issue: created.issue, requestId: created.requestId, launch: created.launch, error: '' }, ctx);
    else shell.refreshSummary?.();
  }

  function recordCreated(created: IssueCreatedDto & { connection: Connection }) {
    createdRows = [{ connection: created.connection, item: created.issue, description: created.description }, ...createdRows];
    syncNote = { connection: created.connection, message: `Created work item #${created.issue.key} in ${created.connection.name}.` };
    if (inCheckedScope(created.connection)) {
      switchState('open');
      // Reserve a requested start before the expanded row mounts its own launcher.
      void showIssue({ connection: created.connection, item: created.issue }, 'created');
    }
  }

  function showIssue(entry: ScopedIssue, action: 'toggle' | 'created' = 'toggle') {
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
    const generation = snapshotGeneration;
    loadingMore = true;
    try {
      const more = await fetchMoreIssueSnapshotPages(list, stateFilter, loader.signal);
      if (generation !== snapshotGeneration) return;
      rowsOverride = [...current.filter((r) => !more.reloadedIds.has(r.connection.id)), ...more.entries];
      remainingTruncated = more.truncated;
    } catch (error) { if (generation === snapshotGeneration) throw error; }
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

  onMount(() => {
    const release = shell.guardLeave?.(() => composer.recoveries.length || composer.uploadsPending
      ? 'Stay to recheck screenshots. Leaving discards local recovery and cannot undo an upload already sent to the repository.'
      : unsafeToLeave || pendingStarts.size > 0);
    return () => { release?.(); drafts.save(); composerPanel?.clearAiRequest(); };
  });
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
        {#if createTargets.length > 0}
          <button type="button" onclick={() => selectedCreateConn && openBrainstorm(selectedCreateConn)}>Brainstorms</button>
          <button type="button" class="primary" data-new-issue aria-expanded={composer.creating} bind:this={composerToggle}
            disabled={composer.createBusy || runStartBusy || scopedStarts.length > 0}
            onclick={toggleComposer}>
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
    <IssueComposerPanel bind:this={composerPanel} {uid} bind:composer {createTargets} {selectedCreateConn}
      candidates={stateFilter === 'open' && loader.currentAccess ? rows : []}
      editingKey={drafts.editingKey} {composerKey} {unsafeToLeave} {runStartBusy} {discarding}
      localCreateRequestId={drafts.localCreateRequestId}
      onBrainstorm={() => selectedCreateConn && openBrainstorm(selectedCreateConn, currentSeed())}
      hasScopedStarts={scopedStarts.length > 0} signedOut={loader.signedOut} lifetime={loader.signal}
      queueReady={Boolean(loader.data && loader.data.episode === currentEpisode)}
      onDiscard={discardComposer} onIssueCreated={handleIssueCreated} />
  {/if}

  {#if brainstorm && !loader.signedOut && inCheckedScope(brainstorm.connection)}
    {#key brainstorm}
      <BrainstormDialog connection={brainstorm.connection} seed={brainstorm.seed} targets={createTargets}
        lifetime={loader.signal} onClose={() => { brainstorm = undefined; }}
        onRepository={openBrainstorm} onPublished={brainstormPublished} />
    {/key}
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
      automaticSyncError={autoSync.automaticSyncError} automaticSyncFailures={autoSync.automaticSyncFailures}
      {automaticSyncProgressLabel} failedRepos={loader.data.failed}
      {truncatedRepos} {loadingMore} notSyncedRepos={loader.data.unsynced} syncingRepos={loader.data.syncing}
      manualSyncDisabled={manualSyncTargets.length === 0} {duplicateCollisions} onSignedOut={loader.markSignedOut}
      lifetime={loader.signal} {remember} {onLocalChange} onToggleIssue={(entry) => void showIssue(entry)} onEditIssue={(entry) => { editing = entry; }}
      onRunStarted={(runId) => { startedRunId = runId; }} onLoadMore={() => void loadMore(truncatedRepos, loadedRows)}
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
