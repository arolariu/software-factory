<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { useShell } from '../../shell/context.js';
  import { accessProblem, PortalReadError, problemCode, requestVersion } from '../../shell/http/client.js';
  import SignedOutPanel from '../../shell/layout/SignedOutPanel.svelte';
  import { tabKeys } from '../../shell/ui/keys.js';
  import { preferences } from '../../shell/ui/preferences.svelte.js';
  import { activityDefaults } from './activity-model.js';
  import { readRun, readRunPull } from './api.js';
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
  import { createRunDetailActions, type ConflictRetryPending, type HandoffResult } from './detail-actions.js';
  import { reasonText } from './labels.js';
  import {
    buildStations,
    currentHandoff,
    mergeHeadSha,
    revisionsOf,
    RunDraft,
    runDestination,
    runHashDestination,
    runTabUrl,
    runTabs,
    sortSessionsForRun,
    type LivePull,
    type TabId,
  } from './model.js';
  import { createPageLoader } from './page-loader.svelte.js';
  import type { MergeMethod } from './types.js';

  const { runId }: { runId: string } = $props();

  const shell = useShell();
  const uid = $props.id();

  let activeTab = $state<TabId>(runDestination(new URL(location.href)));
  const selectionKey = untrack(() => `run-view:${runId}`);
  const queues = shell.drafts.queues;
  const savedPath = queues.read(`${selectionKey}:path`, (value): value is string => typeof value === 'string');
  let selectedPath = $state<string | null>(savedPath ?? null);
  const activity = $state(activityDefaults());
  let expandedPieceId = $state<string | null>(null);
  let expandedSessionId = $state<string | null>(null);
  let activitySessionId = $state<string | null>(null);
  let livePull = $state<LivePull | null>(null);
  let revisionChanged = $state(false);
  let pullError = $state('');
  let activeDoc = $state<'plan' | 'adr'>(queues.read(`${selectionKey}:doc`, (value): value is 'adr' => value === 'adr') ?? 'plan');
  $effect(() => {
    if (selectedPath) queues.put(`${selectionKey}:path`, selectedPath);
    queues.put(`${selectionKey}:doc`, activeDoc);
  });
  let mergeMethod = $state<MergeMethod>('squash');

  let busy = $state(false);
  let conflictRetrySnapshot = $state<RunDetail | null>(null);
  let conflictRetryPending = $state<ConflictRetryPending | null>(null);
  let notice = $state('');
  let problem = $state('');
  let requestingChanges = $state(false);
  let feedback = $state('');
  let retryGuidanceByPiece = $state<Record<string, string>>({});
  let retryReviewGuidanceByPiece = $state<Record<string, string>>({});
  let retryPlanningGuidance = $state('');
  let retryVisualGuidance = $state('');
  let questionAnswers = $state<Record<string, string>>({});
  let confirmingSkipPieceId = $state<string | null>(null);
  let confirming = $state<'stop' | 'reject' | 'merge' | null>(null);
  let confirmMergeSha = $state('');
  let localConfirmation = $state<{ expectedBaseSha: string; expectedEpoch: number }>();
  let takeoverOpen = $state(false);
  const pullReads = requestVersion();

  function invalidatePull() {
    pullReads.next();
    livePull = null;
    if (confirming === 'merge') confirming = null;
    confirmMergeSha = '';
  }

  function fileRevisionChanged() {
    invalidatePull();
    revisionChanged = true;
    notice = '';
    problem = 'The revision changed. Refresh the run and review the pull request before merging.';
  }

  async function loadLivePull(detail: RunDetail, signal: AbortSignal) {
    if (!detail.pull) {
      invalidatePull();
      pullError = '';
      return;
    }
    const ticket = pullReads.next();
    try {
      const result = await readRunPull(runId, signal);
      if (!pullReads.current(ticket)) return;
      const candidate = 'pull' in result ? result.pull : null;
      const nextPull = candidate && 'headSha' in candidate ? candidate : null;
      if (!nextPull) invalidatePull();
      else if (confirming === 'merge') {
        const headChanged = nextPull.headSha !== confirmMergeSha;
        if (headChanged || nextPull.baseSnapshot !== livePull?.baseSnapshot || nextPull.baseRef !== livePull?.baseRef ||
          (localConfirmation && (localConfirmation.expectedBaseSha !== nextPull.baseSha ||
            localConfirmation.expectedEpoch !== detail.ownership?.epoch || !mergeHeadSha(detail, nextPull)))) {
          confirming = null;
          confirmMergeSha = '';
          problem = headChanged
            ? reasonText('PULL_HEAD_CHANGED')
            : 'The pull request base changed. Review the changes before merging.';
        }
      }
      livePull = nextPull;
      if (nextPull) revisionChanged = false;
      pullError = '';
    } catch {
      if (signal.aborted || !pullReads.current(ticket)) return;
      invalidatePull();
      pullError = 'Live pull request details are temporarily unavailable.';
    }
  }

  function lostAccess(error: unknown) {
    return !!accessProblem(error) || problemCode(error) === 'NOT_FOUND' || problemCode(error) === 'RUN_MIRRORED';
  }

  const loader = createPageLoader<RunDetail>(
    async (signal) => {
      const next = await readRun(runId, signal);
      void loadLivePull(next, signal);
      return { data: next, freshness: next.observedAt ? { kind: 'synced', at: next.observedAt } : null };
    },
    'This run could not be loaded. It may have been removed or access may have changed.',
    { clearOnError: lostAccess },
  );

  const connectionId = $derived(loader.data?.meta?.connectionId);
  const handoff = $derived(loader.data && currentHandoff(loader.data));
  const handoffKey = $derived(handoff?.key);
  let handoffResult = $state.raw<HandoffResult | null>(null);
  $effect.pre(() => {
    void handoffKey;
    handoffResult = null;
  });
  $effect.pre(() => {
    // A fresh comparison may still leave the same hold open for another correction.
    if (handoff?.kind === 'scope' && handoffResult?.state === 'submitted' && loader.data !== handoffResult.snapshot) {
      handoffResult = null;
    }
  });
  const repoId = $derived(loader.data?.meta?.repoId);
  const revision = $derived(loader.data?.plan?.revision);
  const draftKey = $derived(`run-feedback:${runId}`);
  const draft = $derived(new RunDraft(revision, {
    feedback, answers: questionAnswers, pieces: retryGuidanceByPiece, reviews: retryReviewGuidanceByPiece,
    planning: retryPlanningGuidance, visual: retryVisualGuidance,
  }));
  const dirty = $derived(!!draft.unsentText);
  const store = $derived(connectionId ? shell.drafts.forConnection(connectionId) : null);
  $effect.pre(() => {
    mergeMethod = preferences.getMergeMethod(repoId ?? null);
  });
  function restoreDraft(saved?: RunDraft['fields']) {
    requestingChanges = !!saved?.feedback;
    feedback = saved?.feedback ?? '';
    questionAnswers = saved?.answers ?? {};
    retryGuidanceByPiece = saved?.pieces ?? {};
    retryReviewGuidanceByPiece = saved?.reviews ?? {};
    retryPlanningGuidance = saved?.planning ?? '';
    retryVisualGuidance = saved?.visual ?? '';
  }
  let feedbackRevision: RunDraft['revision'];
  $effect.pre(() => {
    const current = store;
    const key = draftKey;
    // A late account read may enable persistence, but must never rehydrate over active typing.
    const saved = untrack(() => current?.read(key, (value): value is RunDraft => value instanceof RunDraft));
    feedbackRevision = saved?.revision;
    restoreDraft(saved?.fields);
  });
  $effect.pre(() => {
    const detail = loader.data;
    if (!detail) return;
    const pending = detail.pendingItems ?? [];
    untrack(() => {
      if (feedbackRevision !== revision || !pending.some((item) => item.type === 'plan_approval') ||
          !detail.actions.requestChanges.available) {
        requestingChanges = false;
        feedback = '';
      }
      feedbackRevision = revision;
      if (!pending.some((item) => item.type === 'retry_planning')) retryPlanningGuidance = '';
      if (!pending.some((item) => item.id === 'visual-evidence')) retryVisualGuidance = '';
      for (const id of Object.keys(questionAnswers)) {
        if (!detail.byocQuestions?.some((q) => q.id === id && q.state === 'open')) delete questionAnswers[id];
      }
      for (const id of Object.keys(retryGuidanceByPiece)) {
        if (!pending.some((item) => item.type === 'retry_piece' && item.pieceId === id)) delete retryGuidanceByPiece[id];
      }
      for (const id of Object.keys(retryReviewGuidanceByPiece)) {
        if (!pending.some((item) => item.type === 'retry_review' && item.pieceId === id)) delete retryReviewGuidanceByPiece[id];
      }
    });
  });
  $effect(() => {
    if (!store) return;
    if (dirty) store.put(draftKey, draft);
    else store.drop(draftKey);
  });
  onMount(() => shell.guardLeave?.(() => dirty && 'unsent run feedback or question answer', () => {
    store?.drop(draftKey);
    restoreDraft();
    shell.pulse?.dismissAuthRescue();
  }));

  async function send<T>(
    work: () => Promise<T>,
    okMessage: string | ((result: T) => string),
    describeError = reasonText,
    retryHandoff?: () => void,
  ) {
    if (busy) return;
    const key = handoffKey;
    busy = true;
    notice = '';
    problem = '';
    try {
      const result = await work();
      if (loader.signal.aborted || (retryHandoff && key !== handoffKey)) return;
      if (retryHandoff) handoffResult = { state: 'submitted', snapshot: loader.data };
      notice = typeof okMessage === 'function' ? okMessage(result) : okMessage;
      if (!dirty) shell.pulse?.dismissAuthRescue();
      confirmingSkipPieceId = null;
      confirming = null;
      confirmMergeSha = '';
      await loader.load();
      shell.refreshSummary?.();
    } catch (error) {
      if (loader.signal.aborted || (retryHandoff && key !== handoffKey)) return;
      const signedOut = accessProblem(error) === 'AUTH_REQUIRED';
      if (dirty && (signedOut || error instanceof TypeError)) shell.pulse?.reportAuthWriteBlocked(draft.unsentText);
      if (signedOut) {
        loader.markSignedOut();
        return;
      }
      const code = problemCode(error);
      if (code === 'PULL_HEAD_CHANGED') invalidatePull();
      else if (confirming === 'merge') {
        confirming = null;
        confirmMergeSha = '';
      }
      problem = code
        ? describeError(code)
        : "The request wasn't confirmed. Refresh and check the run before retrying.";
      if (retryHandoff) {
        const refused = error instanceof PortalReadError && error.status >= 400 && error.status < 500 &&
          error.status !== 408 && error.status !== 429;
        handoffResult = refused
          ? { state: code === 'INVALID_REQUEST' ? 'refused' : 'stale' }
          : { state: 'uncertain', retry: retryHandoff };
        // Even a refused command can atomically withdraw or replace the decision.
        await loader.load(lostAccess(error));
        shell.refreshSummary?.();
      } else if (code === 'GRANT_REAUTH_REQUIRED') void loader.load();
    } finally {
      busy = false;
    }
  }

  const actions = createRunDetailActions({
    get runId() { return runId; },
    get signal() { return loader.signal; },
    getCurrentDetail: () => loader.data,
    getFeedback: () => feedback,
    clearFeedback: () => { requestingChanges = false; feedback = ''; },
    getRetryPlanningGuidance: () => retryPlanningGuidance,
    clearRetryPlanningGuidance: () => { retryPlanningGuidance = ''; },
    getRetryVisualGuidance: () => retryVisualGuidance,
    clearRetryVisualGuidance: () => { retryVisualGuidance = ''; },
    getPieceGuidance: (pieceId) => retryGuidanceByPiece[pieceId] ?? '',
    clearPieceGuidance: (pieceId) => { retryGuidanceByPiece = { ...retryGuidanceByPiece, [pieceId]: '' }; },
    getReviewGuidance: (pieceId) => retryReviewGuidanceByPiece[pieceId] ?? '',
    clearReviewGuidance: (pieceId) => { retryReviewGuidanceByPiece = { ...retryReviewGuidanceByPiece, [pieceId]: '' }; },
    clearQuestionAnswer: (questionId) => { questionAnswers = { ...questionAnswers, [questionId]: '' }; },
    getConflictPending: () => conflictRetryPending,
    setConflictPending: (next) => { conflictRetryPending = next; },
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
    const detail = loader.data;
    localConfirmation = undefined;
    if (detail?.localGit) {
      if (!livePull?.baseSha || !detail.ownership || headSha !== mergeHeadSha(detail, livePull)) return;
      localConfirmation = { expectedBaseSha: livePull.baseSha, expectedEpoch: detail.ownership.epoch };
    }
    confirmMergeSha = headSha;
    confirming = 'merge';
  }

  function selectTab(tab: TabId) {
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
    const pending = loader.data.pendingItems?.find((item) => hash === `#pending-${encodeURIComponent(item.id)}`);
    const id = pending ? `pending-${pending.id}` : hash.slice(1);
    void tick().then(() => document.getElementById(id)?.scrollIntoView({ block: 'nearest' }));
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
      {livePull}
      {pullError}
      {stations}
      {busy}
      {notice}
      {problem}
      bind:confirming
      bind:takeoverOpen
      onCheckGitHubNow={actions.checkGitHubNow}
      onConfirmStop={actions.confirmStop}
      onStopCollisionLocal={actions.stopCollisionLocal}
      onStopCollisionRemote={actions.stopCollisionRemote}
    />

    <TakeoverDialog bind:open={takeoverOpen} {runId} lifetime={loader.signal} onTakenOver={handleTakenOver} />

    <ConflictRecovery
      {detail}
      busy={busy || detail === conflictRetrySnapshot}
      pending={conflictRetryPending !== null}
      readonly={mirrored}
      onretry={actions.retryConflicts}
    />

    <RunPendingStack
      {uid}
      {detail}
      {livePull}
      {mirrored}
      {busy}
      {handoff}
      {handoffResult}
      {revisionChanged}
      bind:requestingChanges
      bind:feedback
      bind:retryGuidanceByPiece
      bind:retryReviewGuidanceByPiece
      bind:retryPlanningGuidance
      bind:retryVisualGuidance
      bind:questionAnswers
      bind:confirmingSkipPieceId
      bind:confirming
      bind:confirmMergeSha
      bind:mergeMethod
      onApprovePlan={actions.approvePlan}
      onRejectPlan={actions.rejectPlan}
      onSubmitChanges={actions.submitChanges}
      onRunCommand={actions.runCommand}
      onPieceCommand={actions.pieceCommand}
      onPieceDecision={actions.pieceDecision}
      onRecheckScope={actions.recheckScope}
      onSignedOut={loader.markSignedOut}
      onSubmitQuestionAnswer={actions.submitQuestionAnswer}
      onOpenMergeConfirm={openMergeConfirm}
      onConfirmMerge={actions.confirmMerge}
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
              {handoff}
              {mirrored}
              {busy}
              onSignedOut={loader.markSignedOut}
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
          <RunPlanTab {detail} {revisions} {livePull} bind:activeDoc />
        {:else if activeTab === 'files'}
          <RunFiles
            {runId}
            local={!!detail.localGit}
            pull={livePull}
            {selectedPath}
            onSelect={(path) => { selectedPath = path; }}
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
