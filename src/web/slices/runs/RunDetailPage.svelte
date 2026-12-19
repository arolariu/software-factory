<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { useShell } from '../../shell/context.js';
  import { accessProblem, problemCode } from '../../shell/http/client.js';
  import SignedOutPanel from '../../shell/layout/SignedOutPanel.svelte';
  import { tabKeys } from '../../shell/ui/keys.js';
  import { preferences } from '../../shell/ui/preferences.svelte.js';
  import { activityDefaults } from './activity-model.js';
  import { readRun } from './api.js';
  import ConflictRecovery from './components/ConflictRecovery.svelte';
  import RunActivityTab from './components/RunActivityTab.svelte';
  import RunCostTab from './components/RunCostTab.svelte';
  import RunFiles from './components/RunFiles.svelte';
  import RunHeader from './components/RunHeader.svelte';
  import RunOverview from './components/RunOverview.svelte';
  import RunOverviewCards from './components/RunOverviewCards.svelte';
  import RunPendingStack from './components/RunPendingStack.svelte';
  import RunPiecesTab from './components/RunPiecesTab.svelte';
  import RunPlanTab from './components/RunPlanTab.svelte';
  import RunSessionsTab from './components/RunSessionsTab.svelte';
  import TakeoverDialog from './components/TakeoverDialog.svelte';
  import { RUN_DETAIL_POLL_MS, TERMINAL_RUN_STATE_SET } from './constants.js';
  import { isMirroredRun, type RunDetail } from './control-room-client.js';
  import { createRunDetailActions, RunReviewError, sameRunTarget } from './detail-actions.js';
  import { createRunInputs } from './run-inputs.svelte.js';
  import { reasonText } from './labels.js';
  import {
    buildStations,
    mergeHeadSha,
    revisionsOf,
    runDestination,
    runHashDestination,
    runTabUrl,
    runTabs,
    sortSessionsForRun,
    type TabId,
  } from './model.js';
  import { createPageLoader } from './page-loader.svelte.js';
  import { createReviewedPull } from './reviewed-pull.svelte.js';
  import type { FileJump } from './file-position.js';
  import { CollisionReviewError } from './stop-review.js';
  import type { MergeMethod } from './types.js';

  const { runId }: { runId: string } = $props();

  const shell = useShell();
  const uid = $props.id();

  let activeTab = $state<TabId>(runDestination(new URL(location.href)));
  const selectionKey = untrack(() => `run-view:${runId}`);
  const queues = shell.drafts.queues;
  const savedPath = queues.read(`${selectionKey}:path`, (value): value is string => typeof value === 'string');
  let selectedPath = $state<string | null>(savedPath ?? null);
  let jump = $state.raw<FileJump>();
  const activity = $state(activityDefaults());
  let expandedPieceId = $state<string | null>(null);
  let comparison = $state<number>();
  let expandedSessionId = $state<string | null>(null);
  let activitySessionId = $state<string | null>(null);
  let activeDoc = $state<'plan' | 'adr'>(queues.read(`${selectionKey}:doc`, (value): value is 'adr' => value === 'adr') ?? 'plan');
  $effect(() => {
    if (selectedPath) queues.put(`${selectionKey}:path`, selectedPath);
    queues.put(`${selectionKey}:doc`, activeDoc);
  });
  let mergeMethod = $state<MergeMethod>('squash');

  let busy = $state(false);
  let conflictRetrySnapshot = $state<RunDetail | null>(null);
  let notice = $state('');
  let problem = $state('');
  let confirmingSkipPieceId = $state<string | null>(null);
  let confirming = $state<'stop' | 'reject' | 'merge' | null>(null);
  let confirmMergeSha = $state('');
  let localConfirmation = $state<{ expectedBaseSha: string; expectedEpoch: number }>();
  let takeoverOpen = $state(false);
  const reviewed = createReviewedPull(untrack(() => runId), (before, after, detail) => {
    const baseChanged = after?.baseSnapshot !== before?.baseSnapshot || after?.baseRef !== before?.baseRef ||
      after?.baseSha !== before?.baseSha;
    if (!after || baseChanged || after.headSha !== before?.headSha) jump = undefined;
    if (confirming === 'merge' && localConfirmation && localConfirmation.expectedEpoch !== detail.ownership?.epoch) {
      problem = 'Run ownership changed. Review the pull request again before merging.';
      return clearMerge();
    }
    if (!after) return clearMerge();
    if (confirming !== 'merge') return;
    const headChanged = after.headSha !== confirmMergeSha;
    if (headChanged || baseChanged ||
      (localConfirmation && (localConfirmation.expectedBaseSha !== after.baseSha || !mergeHeadSha(detail, after)))) {
      clearMerge();
      problem = headChanged
        ? reasonText('PULL_HEAD_CHANGED')
        : 'The pull request base changed. Review the changes before merging.';
    }
  });

  function clearMerge() {
    if (confirming === 'merge') confirming = null;
    confirmMergeSha = '';
    localConfirmation = undefined;
  }

  function fileRevisionChanged() {
    reviewed.invalidate();
    notice = '';
    problem = 'The revision changed. Refresh the run and review the pull request before merging.';
  }

  const loader = createPageLoader<RunDetail>(
    async (signal) => {
      const next = await readRun(runId, signal);
      return { data: next, freshness: next.observedAt ? { kind: 'synced', at: next.observedAt } : null };
    },
    'This run could not be loaded. It may have been removed or access may have changed.',
    { watchScope: 'retain', onReadError: reviewed.readFailed },
  );

  const inputs = createRunInputs(shell, untrack(() => runId), () => loader.data);
  const currentDetail = $derived(loader.currentAccess && loader.data?.run.runId === runId ? loader.data : null);
  const getBinding = (detail: RunDetail) => detail.meta ? shell.drafts.forConnection(detail.meta.connectionId) : shell.drafts;
  let previousDetail: RunDetail | null = null;
  const livePull = $derived(currentDetail ? reviewed.pull : null);
  const repoId = $derived(loader.data?.meta?.repoId);
  $effect.pre(() => {
    mergeMethod = preferences.getMergeMethod(repoId ?? null);
  });
  $effect.pre(() => {
    const detail = currentDetail;
    const previous = previousDetail;
    previousDetail = detail;
    if (!detail) return untrack(() => {
      if (loader.data?.run.runId === runId) reviewed.suspend();
      else reviewed.invalidate();
      confirming = confirmingSkipPieceId = null;
      clearMerge();
    });
    const pending = detail.pendingItems ?? [];
    untrack(() => {
      if (previous) {
        if (confirming === 'stop' && !sameRunTarget(previous, detail, { action: 'stop' })) confirming = null;
        if (confirming === 'reject' && (!previous.plan || !sameRunTarget(previous, detail, { action: 'reject', revision: previous.plan.revision }))) confirming = null;
        if (confirmingSkipPieceId && !sameRunTarget(previous, detail, { action: 'skipPiece', pieceId: confirmingSkipPieceId })) confirmingSkipPieceId = null;
      }
      void reviewed.read(detail, loader.signal, getBinding(detail));
      if (!detail.actions.merge?.available || !pending.some((item) => item.type === 'merge_ready') ||
        (detail.ownership ?? detail.run.ownership)?.syncMode === 'mirrored') clearMerge();
    });
  });

  async function send<T>(
    work: () => Promise<T>,
    okMessage: string | ((result: T) => string),
    describeError = reasonText,
  ) {
    busy = true;
    notice = '';
    problem = '';
    try {
      const result = await work();
      if (loader.signal.aborted || loader.signedOut) return;
      notice = typeof okMessage === 'function' ? okMessage(result) : okMessage;
      if (!inputs.dirty) shell.pulse?.dismissAuthRescue();
      confirmingSkipPieceId = null;
      confirming = null;
      clearMerge();
      await loader.load();
      shell.refreshSummary?.();
    } catch (error) {
      if (loader.signal.aborted || loader.signedOut) return;
      if (error instanceof CollisionReviewError || error instanceof RunReviewError) { problem = error.message; return; }
      const signedOut = accessProblem(error) === 'AUTH_REQUIRED';
      if (inputs.dirty && (signedOut || error instanceof TypeError)) shell.pulse?.reportAuthWriteBlocked(inputs.unsentText);
      if (signedOut) {
        loader.markSignedOut();
        return;
      }
      const code = problemCode(error);
      if (code === 'PULL_HEAD_CHANGED') reviewed.invalidate();
      else if (confirming === 'merge') clearMerge();
      problem = code
        ? describeError(code)
        : "The request wasn't confirmed. Refresh and check the run before retrying.";
      if (code === 'GRANT_REAUTH_REQUIRED') void loader.load();
    } finally {
      busy = false;
    }
  }

  const actions = createRunDetailActions({
    get runId() { return runId; },
    get signal() { return loader.signal; },
    getCurrentDetail: () => currentDetail,
    getCurrentAccess: () => loader.currentAccess,
    getBinding,
    getFeedback: () => inputs.fields.feedback,
    clearFeedback: () => { inputs.requesting = false; inputs.fields.feedback = ''; },
    getRetryPlanningGuidance: () => inputs.fields.planning,
    clearRetryPlanningGuidance: () => { inputs.fields.planning = ''; },
    getRetryVisualGuidance: () => inputs.fields.visual,
    clearRetryVisualGuidance: () => { inputs.fields.visual = ''; },
    getPieceGuidance: (id) => inputs.fields.pieces[id] ?? '',
    clearPieceGuidance: (id) => { delete inputs.fields.pieces[id]; },
    getReviewGuidance: (id) => inputs.fields.reviews[id] ?? '',
    clearReviewGuidance: (id) => { delete inputs.fields.reviews[id]; },
    clearQuestionAnswer: (id) => { delete inputs.fields.answers[id]; },
    getConflictPending: () => inputs.fields.conflict?.pending ?? null,
    setConflictPending: (next) => { if (inputs.fields.conflict) inputs.fields.conflict.pending = next; },
    setConflictSnapshot: (snapshot) => { conflictRetrySnapshot = snapshot; },
    getConfirmMerge: () => ({ method: localConfirmation ? 'merge' : mergeMethod, expectedHeadSha: confirmMergeSha,
      ...localConfirmation }),
    send,
  });

  function handleTakenOver(detail: RunDetail) {
    notice = detail.localGit ? (detail.run.state === 'stopped' ? 'Attempt retired.' : 'Run recovered. Recheck or retry to continue.')
      : 'Run taken over on this device.';
    problem = '';
    void loader.load();
    shell.refreshSummary?.();
  }

  function openMergeConfirm(headSha: string) {
    const detail = currentDetail;
    if (!detail || !headSha || headSha !== mergeHeadSha(detail, livePull)) return;
    localConfirmation = undefined;
    if (detail.localGit) {
      if (!livePull?.baseSha || !detail.ownership) return;
      localConfirmation = { expectedBaseSha: livePull.baseSha, expectedEpoch: detail.ownership.epoch };
    }
    confirmMergeSha = headSha;
    confirming = 'merge';
  }

  function confirmMerge() {
    const access = loader.currentAccess, pull = livePull, method = mergeMethod;
    actions.confirmMerge(() => {
      const detail = currentDetail;
      if (loader.signal.aborted || !detail || !pull || !livePull || loader.currentAccess !== access || confirming !== 'merge' ||
          !detail.actions.merge?.available || !detail.pendingItems?.some((item) => item.type === 'merge_ready') ||
          (detail.ownership ?? detail.run.ownership)?.syncMode === 'mirrored' || mergeMethod !== method ||
          livePull.number !== pull.number || livePull.baseRef !== pull.baseRef || livePull.baseSha !== pull.baseSha ||
          livePull.baseSnapshot !== pull.baseSnapshot || confirmMergeSha !== pull.headSha || confirmMergeSha !== mergeHeadSha(detail, livePull) ||
          (localConfirmation && localConfirmation.expectedEpoch !== detail.ownership?.epoch)) {
        clearMerge();
        throw new RunReviewError('The merge was not sent. Refresh and review the current pull request and access.');
      }
    });
  }

  function selectTab(tab: TabId) {
    if (tab !== 'files') jump = undefined;
    activeTab = tab;
    history.replaceState(history.state, '', runTabUrl(new URL(location.href), tab));
    shell.locationChanged();
  }

  function inspectSessionActivity(sessionRowId: string) {
    activitySessionId = sessionRowId;
    activity.pieceFilter = null;
    selectTab('activity');
  }

  let followed = false;
  function followAnchor(hash: string) {
    if (!loader.data) return;
    followed = true;
    if (!hash) return;
    const piece = loader.data.pieces.find(({ ordinal }) => hash === `#piece-${ordinal}`);
    if (piece) expandedPieceId = piece.id;
    if (hash.startsWith('#session-')) expandedSessionId = hash.slice(9);
    void tick().then(() => document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'nearest' }));
  }
  $effect(() => { if (!followed) followAnchor(location.hash); });

  onMount(() => {
    const follow = () => {
      const tab = runHashDestination(location.hash);
      if (tab) { activeTab = tab; followAnchor(location.hash); }
    };
    window.addEventListener('hashchange', follow);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && loader.data && !TERMINAL_RUN_STATE_SET.has(loader.data.run.state)) {
        void loader.load();
      }
    }, RUN_DETAIL_POLL_MS);
    return () => { clearInterval(timer); window.removeEventListener('hashchange', follow); };
  });
</script>

<div class="run-detail-page">
  {#if loader.signedOut}
    <SignedOutPanel heading="Sign in to open this run" />
  {:else if loader.errorText && !loader.data}
    <div class="sheet state-panel">
      <p class="state-heading">Run unavailable</p>
      <p class="muted">{loader.errorText}</p>
      <div class="inline-actions">
        <button type="button" class="primary" onclick={() => void loader.load()}>Retry</button>
        <a class="control-link" href="/runs">Back to Runs</a>
      </div>
    </div>
  {:else if !loader.data}
    <div class="sheet state-panel" aria-busy="true"><p class="muted">Loading run…</p></div>
  {:else}
    {@const detail = loader.data}
    {@const run = detail.run}
    {@const ownership = detail.ownership ?? run.ownership}
    {@const mirrored = ownership?.syncMode === 'mirrored'}
    {@const mirroredActive = isMirroredRun(ownership, run.state)}
    {@const revisions = revisionsOf(detail)}
    {@const pendingItems = detail.pendingItems ?? []}
    {@const stations = buildStations(detail, revisions, pendingItems, livePull)}
    {@const sortedSessions = sortSessionsForRun(detail.sessions)}

    <RunHeader
      {detail}
      currentDetail={!!currentDetail}
      {livePull}
      pullError={reviewed.error}
      comparisonChange={reviewed.change}
      onReviewFiles={() => { reviewed.acknowledge(); selectTab('files'); }}
      {stations}
      {busy}
      {notice}
      bind:problem
      bind:confirming
      bind:takeoverOpen
      onCheckGitHubNow={() => currentDetail ? actions.checkGitHubNow() : void loader.load()}
      onConfirmStop={actions.confirmStop}
      onStopCollisionLocal={actions.stopCollisionLocal}
      onStopCollisionRemote={actions.stopCollisionRemote}
    />

    <TakeoverDialog bind:open={takeoverOpen} {runId} lifetime={loader.signal} onTakenOver={handleTakenOver} />

    <ConflictRecovery
      {detail}
      busy={busy || !currentDetail || detail === conflictRetrySnapshot}
      pending={!!inputs.fields.conflict?.pending}
      bind:guidance={inputs.guidance}
      readonly={mirrored}
      onretry={actions.retryConflicts}
    />

    <RunPendingStack
      {uid}
      {detail}
      {livePull}
      {mirrored}
      busy={busy || !currentDetail}
      bind:requestingChanges={inputs.requesting}
      bind:feedback={inputs.fields.feedback}
      bind:retryGuidanceByPiece={inputs.fields.pieces}
      bind:retryReviewGuidanceByPiece={inputs.fields.reviews}
      bind:retryPlanningGuidance={inputs.fields.planning}
      bind:retryVisualGuidance={inputs.fields.visual}
      bind:questionAnswers={inputs.fields.answers}
      bind:confirmingSkipPieceId
      bind:confirming
      bind:confirmMergeSha
      bind:mergeMethod
      onApprovePlan={actions.approvePlan}
      onRejectPlan={actions.rejectPlan}
      onSubmitChanges={actions.submitChanges}
      onRunCommand={actions.runCommand}
      onPieceCommand={actions.pieceCommand}
      onSubmitQuestionAnswer={actions.submitQuestionAnswer}
      retiredFeedback={inputs.retiredFeedback}
      onReviewRevision={(revision) => { comparison = revision; selectTab('plan'); }}
      onSelectPiece={(id) => {
        expandedPieceId = id;
        selectTab('pieces');
        const piece = detail.pieces.find((item) => item.id === id);
        if (piece) void tick().then(() => document.getElementById(`piece-${piece.ordinal}`)?.querySelector('button')?.focus());
      }}
      onOpenMergeConfirm={openMergeConfirm}
      onConfirmMerge={confirmMerge}
    />

    <div class="proof-tabs" role="tablist" aria-label="Run views" use:tabKeys={(index) => selectTab(runTabs[index]!)}>
      {#each runTabs as tab (tab)}
        {@const count =
          tab === 'pieces'
            ? detail.pieces.length
            : tab === 'plan' && detail.plan
              ? `v${detail.plan.revision}`
              : tab === 'files' && livePull
                ? `${livePull.files.length}${livePull.filesComplete ? '' : '+'}`
                : tab === 'sessions'
                  ? detail.sessions.length
                  : null}
        <button
          type="button"
          role="tab"
          id={`${uid}-${tab}`}
          aria-controls={`${uid}-panel`}
          tabindex={tab === activeTab ? 0 : -1}
          aria-selected={tab === activeTab}
          onclick={() => selectTab(tab)}
        >
          {tab[0]!.toUpperCase() + tab.slice(1)}
          {#if count !== null}<span class="tab-count" aria-hidden="true" data-numeric>{count}</span>{/if}
        </button>
      {/each}
    </div>

    <div class="workspace-cols" class:summary={activeTab === 'overview'} role="tabpanel" id={`${uid}-panel`} aria-labelledby={`${uid}-${activeTab}`}>
      <div class="tab-main">
        {#if activeTab === 'overview' || activeTab === 'pieces'}
          {#if activeTab === 'pieces'}
            <RunPiecesTab
              {detail}
              {livePull}
              onInspect={(path, location) => { selectedPath = path; jump = location; selectTab('files'); }}
              {mirrored}
              busy={busy || !currentDetail}
              bind:expandedPieceId
              bind:confirmingSkipPieceId
              onPieceCommand={(action, piece) => actions.pieceCommand(action, piece)}
            />
          {/if}
          <RunOverviewCards
            {uid}
            {detail}
            {livePull}
            showScopeSummary={activeTab === 'overview'}
            onSelectTab={selectTab}
            onSelectPiece={(id) => { expandedPieceId = id; selectTab('pieces'); }}
          />
        {:else if activeTab === 'plan'}
          <RunPlanTab {detail} {revisions} {livePull} bind:activeDoc bind:comparison />
        {:else if activeTab === 'files'}
          <RunFiles
            {runId} viewed={reviewed.viewed}
            local={!!detail.localGit}
            pull={livePull}
            {selectedPath}
            {jump}
            onSelect={(path) => { jump = undefined; selectedPath = path; }}
            onRevisionChanged={fileRevisionChanged}
          />
        {:else if activeTab === 'sessions'}
          <RunSessionsTab
            workMode={run.workMode}
            {sortedSessions}
            bind:expandedSessionId
            onInspectSession={inspectSessionActivity}
          />
        {:else if activeTab === 'activity'}
          <RunActivityTab
            {runId}
            runState={run.state}
            workMode={run.workMode}
            mirrored={mirroredActive}
            pieces={detail.pieces}
            sessions={sortedSessions}
            selectedSessionId={activitySessionId}
            bind:minLevel={activity.minLevel}
            bind:selectedCategories={activity.selectedCategories}
            bind:pieceFilter={activity.pieceFilter}
            bind:viewMode={activity.viewMode}
            bind:collapsed={activity.collapsed}
            onSelectSession={(id) => { activitySessionId = id; }}
          />
        {:else}
          <RunCostTab {detail} />
        {/if}
      </div>

      {#if activeTab === 'overview'}
        <RunOverview
          {detail}
          pull={livePull}
          onTab={selectTab}
          onFile={(path) => { selectedPath = path; selectTab('files'); }}
        />
      {/if}
    </div>
  {/if}
</div>

<style>
  .run-detail-page { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); overflow-wrap: anywhere; }
  .inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .tab-count { margin-inline-start: 4px; font-size: var(--text-label); }
  .workspace-cols, .tab-main { display: grid; grid-template-columns: minmax(0, 1fr); align-items: start; gap: var(--space-3); }
  @media (min-width: 970px) { .workspace-cols.summary { grid-template-columns: minmax(0, 1fr) minmax(276px, 29%); } }
</style>
