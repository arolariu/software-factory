<script module lang="ts">
  import { defineQueue } from '../../shell/context.js';
  import type { IssueQueueState } from './types.js';

  const useIssueQueue = defineQueue<IssueQueueState>();
</script>

<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import type { DraftIssueDto, IssueCreatedDto, IssueDetailDto } from '../../../shared/slices/issues/schemas.js';
  import { readRunsOverview, type ControlRoomRun } from '../runs/control-room-client.js';
  import { reasonText } from '../runs/labels.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import type { RunLaunch as RunLaunchInput } from '../runs/api.js';
  import { useShell } from '../../shell/context.js';
  import { problemCode, requestVersion } from '../../shell/http/client.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import SignedOutPanel from '../../shell/layout/SignedOutPanel.svelte';
  import Coverage from '../../shell/ui/Coverage.svelte';
  import CrossScopeNotice from '../../shell/ui/CrossScopeNotice.svelte';
  import { queueKeys } from '../../shell/ui/keys.js';
  import { icons } from '../../shell/ui/icons.js';
  import {
    scopeContextLabel, splitScopeConnections, syncConnections, syncDetails,
    type Connection, type SnapshotFailure, type TruncatedSnapshot,
  } from '../workbench/scope-sync.js';
  import {
    abandonAttachmentBatchInBackground, fetchIssueDetail, fetchMoreIssueSnapshotPages,
    fetchScopedIssuesSnapshot, launchPendingIssueRun, logAutoSyncStartFailed,
    logIssuesSnapshotFailures, runTracedManualSync, runTracedPendingStart, stopCollidingIssueRun,
  } from './api.js';
  import IssueComposerPanel from './components/IssueComposerPanel.svelte';
  import BrainstormDialog from './components/BrainstormDialog.svelte';
  import IssuesQueueList from './components/IssuesQueueList.svelte';
  import { ISSUES_POLL_MS, OVERVIEW_RUNS_WINDOW } from './constants.js';
  import IssueEditDialog from './IssueEditDialog.svelte';
  import {
    applyReconciledEdits, applySavedIssueOverlay, buildCreatedIssueDetail, collectFailedRecoveryTargets,
    composerSlotKey, computeDuplicateRunCollisions, createAutomaticSyncState, evaluateAutomaticSyncEpisode,
    filterIssueRows, formatAutomaticSyncProgressLabel, issueRowId, mergeAutomaticSyncFailures,
    mergeCreatedAndEditedRows, reconcileOpenEditedIssues, shouldPollIssuesPage,
  } from './model.js';
  import {
    IssueDraft, type AutomaticSyncFailureEntry, type ComposerDraftState, type ComposerSnapshot,
    type CreatedIssue, type EditedIssue, type IssueRow, type IssuesData, type IssueStateFilter,
    type PendingRunStart, type ScopedIssue, type SyncNote, type IssueSortKey,
  } from './types.js';

  const shell = useShell(), ownerDrafts = shell.drafts, uid = $props.id(), runReads = requestVersion();
  let drafts: ReturnType<typeof ownerDrafts.forConnection>;
  let detailController: AbortController | undefined, composerPanel = $state<IssueComposerPanel>();

  const { saved, remember } = useIssueQueue(() => ({ stateFilter, query, sort, factoryOnly, hasRunOnly, unassignedOnly, expandedKey }));
  let sort = $state<IssueSortKey>(saved?.sort ?? 'newest');
  const attention = $derived(shell.pulse?.otherScopeNeedsYou(shell.scope));
  const initialQueue = saved ?? {
    stateFilter: 'open' as const, query: '', factoryOnly: false, hasRunOnly: false, unassignedOnly: false, expandedKey: null,
  };
  let stateFilter = $state<IssueStateFilter>(initialQueue.stateFilter);
  const currentEpisode = $derived(`${shell.scope ?? 'all'}:${stateFilter}`);
  let query = $state(initialQueue.query), factoryOnly = $state(initialQueue.factoryOnly);
  let hasRunOnly = $state(initialQueue.hasRunOnly), unassignedOnly = $state(initialQueue.unassignedOnly);
  let syncingConnections = $state<string[]>([]), automaticSyncConnections = $state<string[]>([]);
  let syncNote = $state<SyncNote | null>(null), autoSync = $state(createAutomaticSyncState()), loadingMore = $state(false);
  let rowsOverride = $state<ScopedIssue[] | null>(null), remainingTruncated = $state<TruncatedSnapshot[] | null>(null);
  let snapshotGeneration = 0, snapshotLoad = 0;

  let composer = $state<ComposerDraftState>({
    creating: new URLSearchParams(location.search).get('new') === '1',
    targetConnectionId: '', prompt: '', title: '', body: '', labels: [],
    receipts: [], recoveries: [], uploadsPending: 0,
    batch: crypto.randomUUID(), connectionId: '', createBusy: false, createError: '',
  });
  let createdRows = $state<CreatedIssue[]>([]), editedRows = $state<EditedIssue[]>([]);
  let startingConnection = $state<string | null>(null);
  const runStartBusy = $derived(startingConnection !== null), pendingStarts = new SvelteMap<string, PendingRunStart>();

  let expandedKey = $state<string | null>(null), detail = $state<IssueDetailDto | null>(null);
  let localExpansion: { episode: string; access: number } | undefined;
  let detailLoading = $state(false), detailError = $state(''), startedRunId = $state<string | null>(null);
  let editing = $state<ScopedIssue | null>(null), overviewRuns = $state<ControlRoomRun[]>([]);
  let collisionBusy = $state(false), collisionNotice = $state(''), collisionError = $state('');

  function loadOverviewRuns(signal: AbortSignal) {
    const ticket = runReads.next();
    void readRunsOverview(OVERVIEW_RUNS_WINDOW, signal).then(
      (overview) => { if (runReads.current(ticket) && !signal.aborted) overviewRuns = Array.isArray(overview?.runs) ? overview.runs : []; },
      () => { if (runReads.current(ticket) && !signal.aborted) overviewRuns = []; },
    );
  }

  async function resolveCollision(kind: 'local' | 'remote', localRunId: string, remoteRunId: string) {
    collisionBusy = true; collisionNotice = ''; collisionError = '';
    try {
      collisionNotice = await stopCollidingIssueRun(kind, localRunId, remoteRunId, loader.signal);
      loadOverviewRuns(loader.signal); void loader.load(); shell.refreshSummary?.();
    } catch (error) {
      const code = problemCode(error);
      collisionError = code ? reasonText(code) : "The request wasn't confirmed. Refresh and check the run before retrying.";
    } finally { collisionBusy = false; }
  }

  const loader = createPageLoader<IssuesData>(
    async (signal) => {
      const load = ++snapshotLoad;
      const generation = snapshotGeneration;
      const view = stateFilter;
      const { data, freshness, targets } = await fetchScopedIssuesSnapshot(shell.scope, view, signal);
      if (targets.length === 0) { overviewRuns = []; return { data, freshness }; }
      if (data.rows.some((entry) => entry.item.run)) loadOverviewRuns(signal);
      else overviewRuns = [];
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
      onBeforeLoad: () => {
        snapshotGeneration += 1; loadingMore = false;
        // Sync can finish while the owner is writing or posting a local comment.
        if (untrack(() => expandedKey && localExpansion?.episode === currentEpisode && localExpansion.access === shell.accessVersion)) return;
        detailController?.abort();
        expandedKey = null; detail = null; detailError = ''; startedRunId = null;
      },
    },
  );

  const scopeParts = $derived(splitScopeConnections(loader.data?.connections ?? [], shell.scope));
  const inCheckedScope = (c: Connection) => scopeParts.checked.some((cur) => cur.id === c.id && cur.repoId === c.repoId);
  const scopedStarts = $derived([...pendingStarts.values()].filter((pending) => inCheckedScope(pending.connection)));
  const scopeSyncing = $derived(scopeParts.checked.some((connection) => syncingConnections.includes(connection.id)));
  const manualSyncTargets = $derived(scopeParts.checked.filter((connection) =>
    !syncingConnections.includes(connection.id) && !loader.data?.syncing.some((active) => active.id === connection.id)));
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
        editingKey === composerSlotKey(origin.connection) && JSON.stringify(origin.seed) === JSON.stringify(currentSeed())) {
      discardComposer();
    }
    recordCreated({ connection: origin.connection, ...result });
    shell.refreshSummary?.();
  }
  let editingKey = $state<string | null>(null);
  const unsafeToLeave = $derived(Boolean(composer.uploadsPending || composer.recoveries.length || composer.createBusy || runStartBusy));
  const context = $derived(scopeContextLabel(shell.scope, shell.scopeName, scopeParts.checked.length, scopeParts.inScope.length));
  const duplicateCollisions = $derived(computeDuplicateRunCollisions(overviewRuns, scopeParts.checked));

  function saveComposer() {
    if (!editingKey) return;
    if (unsafeToLeave || !(composer.prompt || composer.title || composer.body || composer.labels.length || composer.receipts.length)) {
      drafts.drop(editingKey); return;
    }
    drafts.put(editingKey, new IssueDraft({
      prompt: composer.prompt, title: composer.title, body: composer.body, labels: [...composer.labels], open: composer.creating,
      batch: composer.batch, receipts: $state.snapshot(composer.receipts),
    }));
  }

  function restoreComposer(snapshot?: ComposerSnapshot) {
    composerPanel?.resetTransientState();
    composer.createError = '';
    if (snapshot) {
      composer.prompt = snapshot.prompt; composer.title = snapshot.title; composer.body = snapshot.body;
      composer.labels = snapshot.labels; composer.receipts = snapshot.receipts; composer.batch = snapshot.batch;
      composer.connectionId = snapshot.receipts.length && selectedCreateConn ? selectedCreateConn.id : '';
      if (snapshot.open) composer.creating = true;
    } else {
      composer.prompt = ''; composer.title = ''; composer.body = ''; composer.labels = []; composer.receipts = [];
      composer.batch = crypto.randomUUID(); composer.connectionId = '';
    }
  }

  $effect.pre(() => {
    if (editing && !inCheckedScope(editing.connection)) editing = null;
    if (loader.signedOut) {
      pendingStarts.clear(); syncNote = null; createdRows = []; editedRows = [];
      if (editingKey) drafts.drop(editingKey);
      editingKey = null; untrack(() => restoreComposer()); return;
    }
    const key = composerKey, connection = selectedCreateConn;
    if (!connection || !key || key === editingKey || unsafeToLeave) return;
    untrack(() => {
      saveComposer(); editingKey = key;
      drafts = ownerDrafts.forConnection(connection.id);
      restoreComposer(drafts.read(key, (value): value is IssueDraft => value instanceof IssueDraft)?.data);
    });
  });

  function discardComposer() {
    if (editingKey) drafts.drop(editingKey);
    if (composer.connectionId && (composer.receipts.length > 0 || composer.recoveries.length > 0)) {
      const connId = composer.connectionId, batch = composer.batch;
      composer.receipts = []; composer.recoveries = []; composer.batch = crypto.randomUUID(); composer.connectionId = '';
      abandonAttachmentBatchInBackground(connId, batch, loader.signal, () => shell.notifyToast({
        kind: 'error', message: 'Draft discarded, but screenshot cleanup was not confirmed. Check the artifact branch for uploaded screenshots.',
      }));
    }
    restoreComposer(); composer.creating = false;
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
    let attempted = pending;
    try {
      const outcome = await launchPendingIssueRun(
        pending, loader.signal, () => loader.signedOut || loader.signal.aborted, traceContext,
      );
      if (!outcome) return;
      attempted = outcome.attempted;
      const { runId } = outcome;
      createdRows = createdRows.map((row) =>
        row.connection.id === pending.connection.id && row.item.key === pending.issue.key
          ? { ...row, item: { ...row.item, run: { runId, relation: 'parent' } } } : row);
      if (expandedKey === issueRowId(id, pending.issue.key)) startedRunId = runId;
      syncNote = { connection: pending.connection, message: `Created work item #${pending.issue.key} in ${pending.connection.name} and started a run.` };
      pendingStarts.delete(id);
      shell.refreshSummary?.();
    } catch (error) {
      if (pendingStarts.has(id)) pendingStarts.set(id, {
        ...attempted,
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
    if (editingKey) drafts.drop(editingKey);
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

  async function showIssue(entry: ScopedIssue, action: 'toggle' | 'created' = 'toggle') {
    const id = issueRowId(entry.connection.id, entry.item.key);
    detailController?.abort();
    if (action === 'toggle' && expandedKey === id) { expandedKey = null; detail = null; detailError = ''; startedRunId = null; return; }
    expandedKey = id;
    localExpansion = entry.connection.provider === 'local_git' ? { episode: currentEpisode, access: shell.accessVersion } : undefined;
    const cached = buildCreatedIssueDetail(entry, createdRows);
    detail = cached; detailError = ''; startedRunId = null; detailLoading = cached === null;
    if (action === 'created' && cached) return;
    detailController = new AbortController();
    const signal = AbortSignal.any([loader.signal, detailController.signal]);
    try {
      const loaded = await fetchIssueDetail(entry.connection.id, entry.item.key, signal);
      if (!signal.aborted) detail = loaded;
    } catch { if (!signal.aborted && cached === null) detailError = 'Issue details could not be loaded.'; }
    finally { if (!signal.aborted) detailLoading = false; }
  }

  async function syncScope() {
    const episode = currentEpisode, targets = [...manualSyncTargets];
    if (targets.length === 0) return;
    autoSync = createAutomaticSyncState({
      recoveryEpisode: autoSync.recoveryEpisode, automaticSyncTargets: autoSync.automaticSyncTargets,
      automaticSyncAttempted: [...new Set([...autoSync.automaticSyncAttempted, ...targets.map((c) => c.id)])],
    });
    syncingConnections = [...new Set([...syncingConnections, ...targets.map((c) => c.id)])];
    syncNote = null;
    let progress: SyncNote | null = null;
    const canReport = () => episode === currentEpisode && syncNote === progress;
    try {
      const result = await runTracedManualSync(targets, loader.signal, (current, total, name) => {
        if (!canReport()) return;
        syncNote = { message: `Syncing ${current} of ${total} ${total === 1 ? 'repository' : 'repositories'} (${name})…`, episode };
        progress = syncNote; // Keep the proxy exposed by $state for the ownership check.
      });
      if (canReport()) syncNote = { message: result.message, episode, details: syncDetails(targets, result) };
      if (episode === autoSync.recoveryEpisode || targets.some((c) => scopeParts.checked.some((cur) => cur.id === c.id))) await loader.load();
    } catch {
      if (canReport()) syncNote = { message: 'Sync could not be started. Try again.', episode };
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
    editing = null; localExpansion = undefined;
    syncNote = { connection: entry.connection, message: `${issue.state === 'closed' ? 'Closed' : 'Updated'} work item #${issue.key} in ${entry.connection.name}.` };
    if (issue.state === 'closed') { expandedKey = null; shell.refreshSummary?.(); }
    else void loader.load();
  }

  function onLocalChange(entry: ScopedIssue, updated: IssueDetailDto, revision: string) {
    if (expandedKey !== issueRowId(entry.connection.id, entry.item.key)) return;
    detail = updated;
    if (updated.issue.state === 'closed') handleIssueSaved(updated.issue, revision, entry);
  }

  function switchState(next: IssueStateFilter) {
    if (stateFilter === next) return;
    autoSync = createAutomaticSyncState({ recoveryEpisode: autoSync.recoveryEpisode });
    stateFilter = next; rowsOverride = null; remainingTruncated = null; void loader.load();
  }

  onMount(() => {
    const release = shell.guardLeave?.(() => unsafeToLeave || pendingStarts.size > 0);
    return () => { release?.(); saveComposer(); composerPanel?.clearAiRequest(); };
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
          <button type="button" class="primary" data-new-issue aria-expanded={composer.creating}
            disabled={composer.createBusy || runStartBusy || scopedStarts.length > 0}
            onclick={() => { if (composer.creating) composerPanel?.clearAiRequest(); composer.creating = !composer.creating; composer.createError = ''; }}>
            {#if !composer.creating}<svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d={icons.plus} /></svg>{/if}
            {composer.creating ? 'Close' : 'New work item'}
          </button>
        {/if}
      {/if}
    {/snippet}
  </PageHeader>

  {#if attention && !loader.signedOut}<CrossScopeNotice {...attention} onShowAll={() => shell.setScope(null)} />{/if}
  {#if syncNote && !loader.signedOut && ('connection' in syncNote ? inCheckedScope(syncNote.connection) : syncNote.episode === currentEpisode)}
    <p class="sheet notice" role="status">{syncNote.message}</p>
    {#if 'details' in syncNote && syncNote.details}<details class="notice"><summary>Sync details</summary>{syncNote.details}</details>{/if}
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
      onBrainstorm={() => selectedCreateConn && openBrainstorm(selectedCreateConn, currentSeed())}
      {editingKey} {composerKey} {unsafeToLeave} {runStartBusy}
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
    {@const loadedRows = rowsOverride ?? loader.data.rows}
    {@const rows = mergeCreatedAndEditedRows(loadedRows, stateFilter, scopeParts.checked, editedRows, createdRows)}
    {@const truncatedRepos = remainingTruncated ?? loader.data.truncated}
    {@const filtered = filterIssueRows(rows, { query, sort, factoryOnly, hasRunOnly, unassignedOnly })}
    {@const automaticSyncProgressLabel = formatAutomaticSyncProgressLabel({
      automaticScopeSyncing, scopeSyncing, failedRepos: loader.data.failed, syncingRepos: loader.data.syncing,
      automaticSyncAttempted: autoSync.automaticSyncAttempted, automaticSyncTargets: autoSync.automaticSyncTargets,
      automaticScopeTargets,
    })}
    {#if editing}
      <IssueEditDialog connectionId={editing.connection.id} issueKey={editing.item.key} lifetime={loader.signal}
        allowNewLabels={editing.connection.provider === 'local_git'}
        onClose={() => { editing = null; }} onSaved={handleIssueSaved} />
    {/if}
    <Coverage unchecked={scopeParts.unchecked} checked={scopeParts.checked.length} onChecked={() => void loader.load()} />
    <IssuesQueueList {uid} scope={shell.scope} {stateFilter} {rows} {filtered}
      bind:query bind:sort bind:factoryOnly bind:hasRunOnly bind:unassignedOnly
      {expandedKey} {detail} {detailLoading} {detailError} {startedRunId} {pendingStarts}
      automaticSyncError={autoSync.automaticSyncError} automaticSyncFailures={autoSync.automaticSyncFailures}
      {automaticSyncProgressLabel} failedRepos={loader.data.failed}
      {truncatedRepos} {loadingMore} notSyncedRepos={loader.data.unsynced} syncingRepos={loader.data.syncing}
      manualSyncDisabled={manualSyncTargets.length === 0} {collisionNotice} {collisionError} {collisionBusy} {duplicateCollisions}
      lifetime={loader.signal} {remember} {onLocalChange} onToggleIssue={(entry) => void showIssue(entry)} onEditIssue={(entry) => { editing = entry; }}
      onRunStarted={(runId) => { startedRunId = runId; }} onLoadMore={() => void loadMore(truncatedRepos, loadedRows)}
      onSyncScope={() => void syncScope()} onResolveCollision={(kind, localRunId, remoteRunId) => void resolveCollision(kind, localRunId, remoteRunId)} />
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
