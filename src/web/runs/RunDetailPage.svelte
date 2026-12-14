<script lang="ts">
  import { onMount, tick } from 'svelte';
  import MarkdownPreview from '../format/MarkdownPreview.svelte';
  import When from '../format/When.svelte';
  import { accessProblem, PortalReadError, problemCode, requestVersion } from '../portal-read.js';
  import { useShell } from '../shell/context.js';
  import { icons } from '../shell/icons.js';
  import SignedOutPanel from '../shell/SignedOutPanel.svelte';
  import { agentStatus, pieceStatus, reasonStatus, runStatus } from '../status/families.js';
  import StatusChip from '../status/StatusChip.svelte';
  import { trackAction } from '../telemetry/actions.js';
  import { plural } from '../work/scope-sync.js';
  import ConflictRecovery from './ConflictRecovery.svelte';
  import {
    formatCreditsCompact, isMirroredRun, mirroredDeviceLabel, pendingFamily, type RunDetail,
  } from './control-room-client.js';
  import {
    failureCategoryText, formatDurationMs, mergeReasonText, passKindText, pullStatus, reasonText, workModeText,
  } from './labels.js';
  import RunActivityTab from './RunActivityTab.svelte';
  import { createPageLoader } from './page-loader.svelte.js';
  import { answerRunQuestion, decidePlan, mergeRun, readRun, readRunPull, refreshRun, runAction, stopRemoteRun, stopRun } from './run-api.js';
  import TakeoverDialog from './TakeoverDialog.svelte';
  import {
    activePieceProgress, availableDocs, buildStations, checkBadgeFamily, costTableRows, groupPullChecks, livePullDocText,
    mergeabilityText, mergeHeadSha, mergeSummaryText, pendingCopy, pieceChecksText, pieceCreditsText, pullDiffStats,
    revisionDiff, revisionsOf, roleCostBreakdown, sortSessionsForRun, type LivePull, type Piece,
  } from './run-detail-model.js';

  const { runId }: { runId: string } = $props();

  type TabId = 'pieces' | 'plan' | 'sessions' | 'activity' | 'cost';
  type MergeMethod = 'squash' | 'merge' | 'rebase';

  const shell = useShell();
  const uid = $props.id();
  const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
  const terminal = new Set(['completed', 'rejected', 'stopped', 'failed']);
  const pollMs = 8_000;

  let activeTab = $state<TabId>('pieces');
  let tabChosen = $state(false);
  let expandedPieceId = $state<string | null>(null);
  let expandedSessionId = $state<string | null>(null);
  let activitySessionId = $state<string | null>(null);
  let livePull = $state<LivePull | null>(null);
  let pullError = $state('');
  let activeDoc = $state<'plan' | 'adr'>('plan');
  let mergeMethod = $state<MergeMethod>('squash');

  let busy = $state(false);
  let conflictRetrySnapshot = $state<RunDetail | null>(null);
  let conflictRetryPending = $state<{ requestId: string; guidance: string; uncertain: boolean } | null>(null);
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
  let takeoverOpen = $state(false);
  const pullReads = requestVersion();

  async function loadLivePull(detail: RunDetail, signal: AbortSignal) {
    const ticket = pullReads.next();
    if (!detail.pull) {
      livePull = null;
      pullError = '';
      return;
    }
    try {
      const result = await readRunPull(runId, signal);
      if (!pullReads.current(ticket)) return;
      const candidate = 'pull' in result ? result.pull : null;
      const nextPull = candidate && 'headSha' in candidate ? candidate : null;
      if (confirming === 'merge' && confirmMergeSha && nextPull && nextPull.headSha !== confirmMergeSha) {
        confirming = null;
        confirmMergeSha = '';
        problem = reasonText('PULL_HEAD_CHANGED');
      }
      livePull = nextPull;
      pullError = '';
    } catch {
      if (signal.aborted || !pullReads.current(ticket)) return;
      livePull = null;
      pullError = 'Live pull request details are temporarily unavailable.';
    }
  }

  const loader = createPageLoader<RunDetail>(
    async (signal) => {
      const next = await readRun(runId, signal);
      if (!tabChosen) activeTab = next.pieces.length > 0 ? 'pieces' : 'plan';
      void loadLivePull(next, signal);
      return { data: next, freshness: next.observedAt ? { kind: 'synced', at: next.observedAt } : null };
    },
    'This run could not be loaded. It may have been removed or access may have changed.',
  );

  async function send<T>(work: () => Promise<T>, okMessage: string | ((result: T) => string), describeError = reasonText) {
    busy = true;
    notice = '';
    problem = '';
    try {
      const result = await work();
      notice = typeof okMessage === 'function' ? okMessage(result) : okMessage;
      requestingChanges = false;
      feedback = '';
      confirmingSkipPieceId = null;
      confirming = null;
      confirmMergeSha = '';
      await loader.load();
      shell.refreshSummary?.();
    } catch (error) {
      if (accessProblem(error) === 'AUTH_REQUIRED') { loader.markSignedOut(); return; }
      const code = problemCode(error);
      if (confirming === 'merge') { confirming = null; confirmMergeSha = ''; }
      problem = code ? describeError(code) : "The request wasn't confirmed. Refresh and check the run before retrying.";
      if (code === 'GRANT_REAUTH_REQUIRED') void loader.load();
    } finally {
      busy = false;
    }
  }

  function approvePlan(revision: number) {
    void send(
      () => trackAction('ui.action.run.plan_decision', {
        'ui.component': 'RunDetailPage', 'run.id': runId, 'operation.name': 'approve',
      }, () => decidePlan(runId, { requestId: crypto.randomUUID(), revision, decision: 'approve' }, loader.signal)),
      'Plan approved. Software Factory will start piece 1.',
    );
  }

  function rejectPlan(revision: number) {
    void send(
      () => trackAction('ui.action.run.plan_decision', {
        'ui.component': 'RunDetailPage', 'run.id': runId, 'operation.name': 'reject',
      }, () => decidePlan(runId, { requestId: crypto.randomUUID(), revision, decision: 'reject' }, loader.signal)),
      'Plan rejected. The pull request was left untouched.',
    );
  }

  function submitChanges(event: SubmitEvent, revision: number) {
    event.preventDefault();
    const trimmed = feedback.trim();
    if (!trimmed) return;
    void send(
      () => trackAction('ui.action.run.plan_decision', {
        'ui.component': 'RunDetailPage', 'run.id': runId, 'operation.name': 'request_changes',
      }, () => decidePlan(runId, { requestId: crypto.randomUUID(), revision, decision: 'request_changes', feedback: trimmed }, loader.signal)),
      'Changes requested. Copilot will revise the plan in the pull request.',
    );
  }

  const runCommandNotice = {
    retry_planning: 'Retrying planning.',
    recheck: 'Rechecking GitHub status.',
    retry_visual_evidence: 'Requesting Copilot to add visual evidence.',
  } as const;

  function runCommand(action: keyof typeof runCommandNotice, rawGuidance?: string) {
    const attrs = { 'ui.component': 'RunDetailPage', 'run.id': runId, 'operation.name': action };
    if (action === 'retry_planning' || action === 'retry_visual_evidence') {
      const fallback = action === 'retry_planning' ? retryPlanningGuidance : retryVisualGuidance;
      const guidance = (rawGuidance ?? fallback).trim();
      const body = guidance
        ? { requestId: crypto.randomUUID(), action, guidance }
        : { requestId: crypto.randomUUID(), action };
      void send(() => trackAction('ui.action.run.action', attrs, () => runAction(runId, body, loader.signal)), () => {
        if (action === 'retry_planning') retryPlanningGuidance = '';
        else retryVisualGuidance = '';
        return guidance
          ? (action === 'retry_planning'
            ? 'Retrying planning with your guidance.'
            : 'Requesting Copilot to add visual evidence with your guidance.')
          : runCommandNotice[action];
      });
      return;
    }
    void send(
      () => trackAction('ui.action.run.action', attrs, () => runAction(runId, { requestId: crypto.randomUUID(), action }, loader.signal)),
      runCommandNotice[action],
    );
  }

  function retryConflicts(guidance: string, accepted: () => void) {
    const request = conflictRetryPending ?? { requestId: crypto.randomUUID(), guidance, uncertain: false };
    conflictRetryPending = request;
    void send(() => trackAction('ui.action.run.conflict_recovery', {
      'ui.component': 'RunDetailPage', 'run.id': runId,
    }, async () => {
      try {
        return await runAction(runId, {
          requestId: request.requestId, action: 'retry_conflicts', ...(request.guidance ? { guidance: request.guidance } : {}),
        }, loader.signal);
      } catch (error) {
        if (!request.uncertain && error instanceof PortalReadError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
          conflictRetryPending = null;
        } else {
          request.uncertain = true;
        }
        throw error;
      }
    }), () => {
      conflictRetryPending = null;
      conflictRetrySnapshot = loader.data;
      accepted();
      return 'Re-launching conflict resolution.';
    });
  }

  function pieceCommand(action: 'retry_piece' | 'retry_review' | 'skip_piece', piece: Piece, rawGuidance?: string) {
    const attrs = { 'ui.component': 'RunDetailPage', 'run.id': runId, 'piece.id': piece.id, 'operation.name': action };
    if (action === 'retry_piece') {
      const guidance = (rawGuidance ?? retryGuidanceByPiece[piece.id] ?? '').trim();
      const body = guidance
        ? { requestId: crypto.randomUUID(), action, pieceId: piece.id, guidance }
        : { requestId: crypto.randomUUID(), action, pieceId: piece.id };
      void send(() => trackAction('ui.action.run.action', attrs, () => runAction(runId, body, loader.signal)), () => {
        retryGuidanceByPiece = { ...retryGuidanceByPiece, [piece.id]: '' };
        return guidance
          ? `Retrying piece ${piece.ordinal} with your guidance.`
          : `Retrying piece ${piece.ordinal}.`;
      });
      return;
    }
    if (action === 'skip_piece') {
      void send(
        () => trackAction('ui.action.run.action', attrs, () => runAction(runId, { requestId: crypto.randomUUID(), action, pieceId: piece.id }, loader.signal)),
        `Skipped piece ${piece.ordinal}. Software Factory will move the run forward.`,
      );
      return;
    }
    const guidance = (rawGuidance ?? retryReviewGuidanceByPiece[piece.id] ?? '').trim();
    const body = guidance
      ? { requestId: crypto.randomUUID(), action, pieceId: piece.id, guidance }
      : { requestId: crypto.randomUUID(), action, pieceId: piece.id };
    void send(() => trackAction('ui.action.run.action', attrs, () => runAction(runId, body, loader.signal)), () => {
      retryReviewGuidanceByPiece = { ...retryReviewGuidanceByPiece, [piece.id]: '' };
      return guidance
        ? `Retrying review of piece ${piece.ordinal} with your guidance.`
        : `Retrying review of piece ${piece.ordinal}.`;
    });
  }

  function confirmStop() {
    void send(
      () => trackAction('ui.action.run.stop', { 'ui.component': 'RunDetailPage', 'run.id': runId }, () => stopRun(runId, loader.signal)),
      'Stopping the run.',
    );
  }

  function submitQuestionAnswer(questionId: string, rawAnswer: string) {
    const trimmed = rawAnswer.trim();
    if (!trimmed) return;
    void send(
      () => trackAction('ui.action.run.answer_question', {
        'ui.component': 'RunDetailPage', 'run.id': runId, 'question.id': questionId,
      }, (ctx) => answerRunQuestion(runId, questionId, trimmed, loader.signal, ctx)),
      () => {
        questionAnswers = { ...questionAnswers, [questionId]: '' };
        return 'Answer sent to BYOC runner.';
      },
    );
  }

  function stopCollisionLocal(localRunId: string) {
    void send(
      () => trackAction('ui.action.run.stop', { 'ui.component': 'RunDetailPage', 'run.id': localRunId, 'operation.name': 'stop_local' }, () => stopRun(localRunId, loader.signal)),
      'Stopping local run.',
    );
  }

  function stopCollisionRemote(remoteRunId: string) {
    void send(
      () => trackAction('ui.action.run.stop', { 'ui.component': 'RunDetailPage', 'run.id': remoteRunId, 'operation.name': 'stop_remote' }, () => stopRemoteRun(remoteRunId, loader.signal)),
      'Stopping remote run.',
    );
  }

  function handleTakenOver() {
    notice = 'Run taken over on this device.';
    problem = '';
    void loader.load();
    shell.refreshSummary?.();
  }

  function checkGitHubNow() {
    void send(
      () => trackAction('ui.action.run.refresh', { 'ui.component': 'RunDetailPage', 'run.id': runId }, () => refreshRun(runId, loader.signal)),
      'Checked GitHub status.',
    );
  }

  function openMergeConfirm(headSha: string) {
    confirmMergeSha = headSha;
    confirming = 'merge';
  }

  function confirmMerge() {
    const expectedHeadSha = confirmMergeSha;
    void send(
      () => trackAction('ui.action.run.merge', {
        'ui.component': 'RunDetailPage', 'run.id': runId, 'operation.name': mergeMethod,
      }, () => mergeRun(runId, { requestId: crypto.randomUUID(), method: mergeMethod, expectedHeadSha }, loader.signal)),
      (detail) => detail.run.state === 'completed'
        ? 'Pull request merged.'
        : 'Merge outcome could not be confirmed yet. Use Recheck to verify on GitHub.',
      mergeReasonText,
    );
  }

  async function openRequestChanges() {
    requestingChanges = true;
    await tick();
    document.getElementById(`${uid}-feedback`)?.focus();
  }

  function selectTab(tab: TabId) {
    tabChosen = true;
    activeTab = tab;
  }

  function inspectSessionActivity(sessionRowId: string) {
    activitySessionId = sessionRowId;
    selectTab('activity');
  }

  onMount(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && loader.data && !terminal.has(loader.data.run.state)) {
        void loader.load();
      }
    }, pollMs);
    return () => clearInterval(timer);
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
    {@const openQuestions = (detail.byocQuestions ?? []).filter((q) => q.state === 'open')}
    {@const headerChip = runStatus(run.state, { attention: detail.attention, pieces: detail.pieces })}
    {@const prState = pullStatus(run.state, detail.attention?.code ?? null, livePull?.draft ?? detail.pull?.draft)}
    {@const stations = buildStations(detail, revisions, pendingItems, livePull)}
    {@const roleCosts = roleCostBreakdown(detail.sessions, detail.costs, detail.costTotals)}
    {@const sortedSessions = sortSessionsForRun(detail.sessions)}
    {@const activePieceSummary = activePieceProgress(detail.pieces)}
    <nav class="breadcrumb" aria-label="Breadcrumb">
      <a href="/runs">Runs</a>
      <span aria-hidden="true">/</span>
      <span class="mono" data-numeric>{`#${run.workItemKey}`}</span>
    </nav>

    <header class="run-header">
      <div class="title-block">
        <div class="title-row">
          <h1><span class="mono-num" data-numeric>{`#${run.workItemKey}`}</span><span>{` ${run.title}`}</span></h1>
          <StatusChip status={headerChip} />
          {#if detail.runnerId}
            <span class="chip mono" title={`Bound runner ${detail.runnerId}`}>{`Runner ${detail.runnerId.slice(0, 8)}`}</span>
          {/if}
          {#if mirroredActive}
            <span class="chip mirrored-badge">{mirroredDeviceLabel(ownership)}</span>
          {/if}
        </div>
        <p class="meta-line muted">
          {#if detail.meta}<span>{`${detail.meta.repoName} · `}</span>{/if}
          <span>{workModeText(run.workMode)}</span>
          {#if detail.meta}<span>{` · started by ${detail.meta.startedBy} `}</span><When at={detail.meta.createdAt} ago />{/if}
          <span>{` · planner ${detail.planner.model}`}</span>
          {#if run.workMode === 'github_managed'}<span> · Copilot's other sessions use the model GitHub picks</span>{/if}
        </p>
        <p class="pr-line">
          {#if detail.pull}
            <a href={detail.pull.url} target="_blank" rel="noreferrer">
              <span>{livePull ? `#${detail.pull.number} ${livePull.title}` : `Pull request #${detail.pull.number}`}</span>
              <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
            </a>
            <span class="chip">{livePull ? mergeabilityText(livePull) : prState}</span>
            {#if livePull}
              {@const diffStats = pullDiffStats(livePull)}
              <span class="mono">{`${livePull.headRef} → ${livePull.baseRef}`}</span>
              {#if diffStats}
                <span class="muted" data-numeric>{diffStats}</span>
              {/if}
            {/if}
          {:else if run.workMode === 'factory_managed'}
            <span class="muted">{run.state === 'planning' ? 'Running local Copilot SDK planner' : 'No pull request opened yet'}</span>
          {:else if run.workMode === 'byoc'}
            <span class="muted">{run.state === 'planning' ? 'Running BYOC runner planner' : 'No pull request opened yet'}</span>
          {:else}
            <span class="muted">Waiting for Copilot's pull request</span>
          {/if}
          {#if detail.plan?.documents}
            <span class="muted">{`· Plan v${detail.plan.revision} at `}</span>
            <span class="mono">{detail.plan.documents.headSha.slice(0, 7)}</span>
            <a href={detail.plan.documents.plan} target="_blank" rel="noreferrer">plan.md</a>
            <a href={detail.plan.documents.adr} target="_blank" rel="noreferrer">adr.md</a>
          {/if}
        </p>
        {#if pullError}<p class="muted pr-warn">{pullError}</p>{/if}
      </div>
      <div class="header-actions">
        <a class="control-link" href={run.issueUrl} target="_blank" rel="noreferrer">
          Open issue
          <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
        </a>
        {#if detail.pull}
          <a class="control-link" href={detail.pull.url} target="_blank" rel="noopener noreferrer">
            Open PR
            <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
          </a>
        {/if}
        <button type="button" onclick={checkGitHubNow} disabled={busy}>
          {run.workMode === 'factory_managed' || run.workMode === 'byoc' ? 'Refresh run' : 'Check GitHub status'}
        </button>
        {#if !mirrored && detail.actions.stop.available}
          <button type="button" class="danger-action" onclick={() => { confirming = 'stop'; }} disabled={busy}>Stop run</button>
        {/if}
      </div>
    </header>

    {#if mirroredActive}
      <div class="sheet notice mirrored-notice" role="status">
        <p>{`${mirroredDeviceLabel(ownership)} — read-only on this device`}</p>
        <div class="inline-actions">
          <button type="button" class="primary" onclick={() => { takeoverOpen = true; }} disabled={busy}>
            Take over on this device
          </button>
        </div>
      </div>
    {/if}

    {#if detail.duplicateCollisionRunId && !terminal.has(run.state) && run.state !== 'stopping'}
      {@const collisionId = detail.duplicateCollisionRunId}
      {@const bothMirrored = mirrored && detail.duplicateCollisionSyncMode !== 'owned'}
      <div class="sheet confirm-banner collision-banner" role="alert">
        <p>
          <strong>Duplicate active run detected on this issue.</strong>
          {` Another active run (`}
          <a href={`/runs/${encodeURIComponent(collisionId)}`}>{collisionId}</a>
          {`) is running for #${run.workItemKey}. Stop one to resolve the collision.`}
        </p>
        <div class="inline-actions">
          {#if bothMirrored}
            <button type="button" class="danger-action" onclick={() => stopCollisionRemote(run.runId)} disabled={busy}>
              Stop this remote run
            </button>
            <button type="button" class="danger-action" onclick={() => stopCollisionRemote(collisionId)} disabled={busy}>
              Stop other remote run
            </button>
          {:else}
            {@const localRunId = mirrored ? collisionId : run.runId}
            {@const remoteRunId = mirrored ? run.runId : collisionId}
            <button type="button" class="danger-action" onclick={() => stopCollisionLocal(localRunId)} disabled={busy}>
              Stop local run
            </button>
            <button type="button" class="danger-action" onclick={() => stopCollisionRemote(remoteRunId)} disabled={busy}>
              Stop remote run
            </button>
          {/if}
        </div>
      </div>
    {/if}

    <TakeoverDialog bind:open={takeoverOpen} {runId} lifetime={loader.signal} onTakenOver={handleTakenOver} />

    {#if !mirrored && confirming === 'stop'}
      <div class="sheet confirm-banner" role="alertdialog" aria-label="Confirm stopping run">
        <p>
          <strong>Stop this run?</strong>
          {run.workMode === 'factory_managed'
            ? ' Software Factory aborts any active local Copilot SDK session, stops scheduling further passes, and leaves any opened pull request untouched.'
            : run.workMode === 'byoc'
              ? ' Software Factory cancels any active BYOC runner lease, stops scheduling further passes, and leaves any opened pull request untouched.'
              : ' Software Factory posts no further requests to Copilot, waits for any active session to finish, and leaves the pull request open.'}
        </p>
        <div class="inline-actions">
          <button type="button" onclick={() => { confirming = null; }} disabled={busy}>Cancel</button>
          <button type="button" class="danger-solid" onclick={confirmStop} disabled={busy}>Stop run</button>
        </div>
      </div>
    {/if}

    {#if notice}<p class="sheet notice" role="status">{notice}</p>{/if}
    {#if problem}<p class="sheet notice" role="alert">{problem}</p>{/if}

    <ol class="sheet station-strip" aria-label="Run stages">
      {#each stations as station (station.id)}
        <li class="station" data-state={station.state}>
          <div class="station-head">
            <span class="dot" aria-hidden="true"></span>
            <span class="station-name">{station.label}</span>
          </div>
          <span class="station-fact muted">{station.fact}</span>
        </li>
      {/each}
    </ol>

    <ConflictRecovery {detail} busy={busy || detail === conflictRetrySnapshot} pending={conflictRetryPending !== null} readonly={mirrored} onretry={retryConflicts} />

    {#if openQuestions.length > 0}
      <section class="pending-stack" aria-label="Runner questions">
        {#each openQuestions as q (q.id)}
          {@const draft = questionAnswers[q.id] ?? ''}
          <article id={`question-${q.id}`} class="sheet pending-card roomy" data-kind="decision">
            <div class="pending-top">
              <div>
                <StatusChip status={{ family: 'decision', label: 'Question · reply needed' }} />
                <p class="plan-summary">{q.question}</p>
              </div>
              <span class="muted"><When at={q.createdAt} ago /></span>
            </div>
            {#if !mirrored}
              {#if q.choices && q.choices.length > 0}
                <div class="inline-actions" role="group" aria-label="Quick replies">
                  {#each q.choices as option, i (`${i}:${option}`)}
                    <button type="button" onclick={() => submitQuestionAnswer(q.id, option)} disabled={busy}>{option}</button>
                  {/each}
                </div>
              {/if}
              <form class="feedback-form" onsubmit={(e) => { e.preventDefault(); submitQuestionAnswer(q.id, draft); }}>
                <label class="guidance-label" for={`${uid}-question-${q.id}`}>Your answer</label>
                <textarea
                  id={`${uid}-question-${q.id}`}
                  rows="2"
                  maxlength="4000"
                  value={draft}
                  oninput={(e) => { questionAnswers = { ...questionAnswers, [q.id]: e.currentTarget.value }; }}
                  placeholder="Type a reply for the BYOC runner…"
                  disabled={busy}
                ></textarea>
                <div class="inline-actions">
                  <button type="submit" class="primary" disabled={busy || !draft.trim()}>Send answer</button>
                </div>
              </form>
            {/if}
          </article>
        {/each}
      </section>
    {/if}

    {#if pendingItems.length > 0}
      <section class="pending-stack" aria-label="What needs you">
        {#each pendingItems as item (item.id)}
          {#if item.type === 'plan_approval' && detail.plan}
            {@const currentPlan = detail.plan}
            <article id={`pending-${item.id}`} class="sheet pending-card roomy" data-kind="decision">
              <div class="pending-top">
                <div>
                  <StatusChip status={{ family: 'decision', label: `Plan approval · Revision ${currentPlan.revision} of 3` }} />
                  <p class="plan-summary">{currentPlan.summary}</p>
                </div>
                {#if currentPlan.documents}
                  <div class="doc-links">
                    <a class="control-link" href={currentPlan.documents.plan} target="_blank" rel="noreferrer">plan.md</a>
                    <a class="control-link" href={currentPlan.documents.adr} target="_blank" rel="noreferrer">adr.md</a>
                  </div>
                {/if}
              </div>
              {#if currentPlan.outsideFiles}
                <p class="outside-warn">
                  {`This pull request also changes ${plural(currentPlan.outsideFiles, 'file', 'files')} outside the plan documents.`}
                  {#if detail.pull}<a href={`${detail.pull.url}/files`} target="_blank" rel="noreferrer">Inspect PR files</a>{/if}
                </p>
              {/if}
              <p class="consequence muted">
                {run.workMode === 'factory_managed'
                  ? `Approve starts a local Copilot SDK session to implement piece 1 of ${currentPlan.pieces.length}.`
                  : run.workMode === 'byoc'
                    ? `Approve starts a BYOC runner session to implement piece 1 of ${currentPlan.pieces.length}.`
                    : `Approve notes your approval on the pull request and asks Copilot to implement piece 1 of ${currentPlan.pieces.length}.`}
              </p>
              {#if !mirrored}
                {#if requestingChanges}
                  <form class="feedback-form" onsubmit={(e) => submitChanges(e, currentPlan.revision)}>
                    <label for={`${uid}-feedback`}>What should the planner change?</label>
                    <textarea id={`${uid}-feedback`} rows="3" bind:value={feedback} required placeholder="Describe the revision needed before implementation starts…"></textarea>
                    <div class="inline-actions">
                      <button type="submit" class="primary" disabled={busy || !feedback.trim()}>Send revision request</button>
                      <button type="button" onclick={() => { requestingChanges = false; feedback = ''; }} disabled={busy}>Cancel</button>
                    </div>
                  </form>
                {:else if confirming === 'reject'}
                  <div class="inline-confirm">
                    <p>Rejecting ends this run and leaves the pull request as it is.</p>
                    <div class="inline-actions">
                      <button type="button" class="danger-solid" onclick={() => rejectPlan(currentPlan.revision)} disabled={busy}>Confirm reject</button>
                      <button type="button" onclick={() => { confirming = null; }} disabled={busy}>Cancel</button>
                    </div>
                  </div>
                {:else}
                  <div class="inline-actions">
                    {#if detail.actions.approve.available}
                      <button type="button" class="primary" onclick={() => approvePlan(currentPlan.revision)} disabled={busy}>Approve plan</button>
                    {/if}
                    {#if detail.actions.requestChanges.available}
                      <button type="button" onclick={openRequestChanges} disabled={busy}>Request changes…</button>
                    {/if}
                    {#if detail.actions.reject.available}
                      <button type="button" class="danger-action" onclick={() => { confirming = 'reject'; }} disabled={busy}>Reject plan</button>
                    {/if}
                  </div>
                {/if}
              {/if}
            </article>
          {:else if item.type === 'merge_ready' && detail.pull}
            {@const mergeSha = mergeHeadSha(detail, livePull)}
            <article id={`pending-${item.id}`} class="sheet pending-card roomy" data-kind="decision">
              <div class="pending-top">
                <div>
                  <StatusChip status={{ family: 'decision', label: `Ready to merge · PR #${detail.pull.number}` }} />
                  <p class="plan-summary">{livePull ? livePull.title : `Pull request #${detail.pull.number}`}</p>
                </div>
                <a class="control-link" href={detail.pull.url} target="_blank" rel="noreferrer">
                  <span>Open on GitHub</span>
                  <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
                </a>
              </div>
              <p class="consequence muted">
                {livePull ? mergeSummaryText(livePull) : pendingCopy(item, detail.attention?.note ?? null)}
              </p>
              {#if !mirrored && detail.actions.merge?.available && mergeSha}
                {#if confirming === 'merge' && confirmMergeSha}
                  <div class="inline-confirm">
                    <p>{`Merge PR #${detail.pull.number} at ${confirmMergeSha.slice(0, 7)} using ${mergeMethod}?`}</p>
                    <div class="inline-actions">
                      <button type="button" class="primary" onclick={confirmMerge} disabled={busy}>Confirm merge</button>
                      <button type="button" onclick={() => { confirming = null; confirmMergeSha = ''; }} disabled={busy}>Cancel</button>
                    </div>
                  </div>
                {:else}
                  <div class="inline-actions">
                    <label class="sr-only" for={`${uid}-merge-method`}>Merge method</label>
                    <select id={`${uid}-merge-method`} bind:value={mergeMethod} disabled={busy}>
                      <option value="squash">Squash and merge</option>
                      <option value="merge">Create a merge commit</option>
                      <option value="rebase">Rebase and merge</option>
                    </select>
                    <button type="button" class="primary" onclick={() => openMergeConfirm(mergeSha)} disabled={busy}>Merge pull request</button>
                  </div>
                {/if}
              {/if}
            </article>
          {:else if item.type === 'retry_piece' && item.pieceId}
            {@const targetPiece = detail.pieces.find((p) => p.id === item.pieceId)}
            <article id={`pending-${item.id}`} class="sheet pending-card roomy recovery-card" data-kind={item.kind}>
              <div class="pending-top">
                <div class="pending-body">
                  <div class="pending-meta">
                    <StatusChip status={{ family: 'failed', label: targetPiece?.label ?? item.label }} />
                    <strong class="recovery-title">{item.detail}</strong>
                    <span class="muted">·</span>
                    <span class="muted"><When at={item.since} ago /></span>
                  </div>
                  {#if targetPiece?.blockerNote}
                    <p class="recovery-reason">{targetPiece.blockerNote}</p>
                  {/if}
                </div>
              </div>
              {#if !mirrored && targetPiece && targetPiece.actions.retryPiece.available}
                {#if confirmingSkipPieceId === targetPiece.id}
                  <div class="inline-confirm">
                    <p>{`Skip piece ${targetPiece.ordinal}? Software Factory marks this piece skipped and moves the run forward without implementing it.`}</p>
                    <div class="inline-actions">
                      <button type="button" class="danger-solid" onclick={() => pieceCommand('skip_piece', targetPiece)} disabled={busy}>Confirm skip</button>
                      <button type="button" onclick={() => { confirmingSkipPieceId = null; }} disabled={busy}>Cancel</button>
                    </div>
                  </div>
                {:else}
                  <form class="feedback-form" onsubmit={(e) => { e.preventDefault(); pieceCommand('retry_piece', targetPiece); }}>
                    <label class="guidance-label" for={`${uid}-guidance-${targetPiece.id}`}>
                      Additional context for Copilot <span class="muted">(optional)</span>
                    </label>
                    <textarea
                      id={`${uid}-guidance-${targetPiece.id}`}
                      rows="2"
                      maxlength="4000"
                      value={retryGuidanceByPiece[targetPiece.id] ?? ''}
                      oninput={(e) => { retryGuidanceByPiece = { ...retryGuidanceByPiece, [targetPiece.id]: e.currentTarget.value }; }}
                      placeholder="Tell Copilot what to fix, focus on, or do differently on this retry…"
                      disabled={busy}
                    ></textarea>
                    <div class="inline-actions">
                      <button type="submit" class="primary" disabled={busy}>Retry piece</button>
                      {#if targetPiece.actions.skipPiece?.available}
                        <button type="button" class="danger-action" onclick={() => { confirmingSkipPieceId = targetPiece.id; }} disabled={busy}>Skip piece</button>
                      {/if}
                    </div>
                  </form>
                {/if}
              {/if}
            </article>
          {:else}
            <article id={`pending-${item.id}`} class="sheet pending-card" data-kind={item.kind}>
              <div class="pending-body">
                <div class="pending-meta">
                  <StatusChip status={{ family: pendingFamily(item.kind), label: item.label }} />
                  <span class="muted">{`${item.id === 'conflict-recheck' && detail.attention?.code !== 'PULL_HEAD_INVALID' && item.detail === 'Check the pull request on GitHub, then recheck.' ? 'Check the pull request on GitHub.' : item.detail} · `}</span><When at={item.since} ago />
                </div>
                {#if pendingCopy(item, detail.attention?.note ?? null) !== item.detail}
                  <p class="pending-copy">{pendingCopy(item, detail.attention?.note ?? null)}</p>
                {/if}
              </div>
              <div class="pending-action">
                {#if item.externalUrl}
                  <a class={item.kind === 'decision' ? 'primary' : 'control-link'} href={item.externalUrl} target="_blank" rel="noreferrer">
                    <span>{item.actionLabel}</span>
                    <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
                  </a>
                {:else if !mirrored && item.type === 'retry_planning' && detail.actions.retryPlanning.available}
                  {#if detail.run.workMode === 'factory_managed'}
                    <form class="feedback-form" onsubmit={(e) => { e.preventDefault(); runCommand('retry_planning'); }}>
                      <label class="guidance-label" for={`${uid}-planning-guidance`}>
                        Answer or additional context for Copilot <span class="muted">(optional)</span>
                      </label>
                      <textarea
                        id={`${uid}-planning-guidance`}
                        rows="2"
                        maxlength="4000"
                        bind:value={retryPlanningGuidance}
                        placeholder="Answer the planner's question or add guidance for this retry…"
                        disabled={busy}
                      ></textarea>
                      <div class="inline-actions">
                        <button type="submit" disabled={busy}>Retry planning</button>
                      </div>
                    </form>
                  {:else}
                    <button type="button" onclick={() => runCommand('retry_planning', '')} disabled={busy}>Retry planning</button>
                  {/if}
                {:else if !mirrored && item.type === 'recheck' && (item.id !== 'conflict-recheck' || detail.attention?.code === 'PULL_HEAD_INVALID') && detail.actions.recheck.available}
                  {#if item.id === 'visual-evidence' && detail.actions.retryVisualEvidence?.available}
                    {#if detail.run.workMode === 'factory_managed'}
                      <form class="feedback-form" onsubmit={(e) => { e.preventDefault(); runCommand('retry_visual_evidence'); }}>
                        <label class="guidance-label" for={`${uid}-visual-guidance`}>
                          Answer or additional context for Copilot <span class="muted">(optional)</span>
                        </label>
                        <textarea
                          id={`${uid}-visual-guidance`}
                          rows="2"
                          maxlength="4000"
                          bind:value={retryVisualGuidance}
                          placeholder="Answer Copilot's question or describe how to capture the screenshots…"
                          disabled={busy}
                        ></textarea>
                        <div class="inline-actions">
                          <button type="submit" class="primary" disabled={busy}>Retry with Copilot</button>
                          <button type="button" onclick={() => runCommand('recheck')} disabled={busy}>Recheck</button>
                        </div>
                      </form>
                    {:else}
                      <button type="button" class="primary" onclick={() => runCommand('retry_visual_evidence', '')} disabled={busy}>Retry with Copilot</button>
                      <button type="button" onclick={() => runCommand('recheck')} disabled={busy}>Recheck</button>
                    {/if}
                  {:else}
                    <button type="button" onclick={() => runCommand('recheck')} disabled={busy}>Recheck</button>
                  {/if}
                {:else if !mirrored && item.type === 'retry_review' && item.pieceId}
                  {@const targetPiece = detail.pieces.find((p) => p.id === item.pieceId)}
                  {#if targetPiece?.actions.retryReview.available}
                    {#if detail.run.workMode === 'factory_managed'}
                      <form class="feedback-form" onsubmit={(e) => { e.preventDefault(); pieceCommand('retry_review', targetPiece); }}>
                        {#if targetPiece.blockerNote}
                          <p class="recovery-reason">{targetPiece.blockerNote}</p>
                        {/if}
                        <label class="guidance-label" for={`${uid}-review-guidance-${targetPiece.id}`}>
                          Answer or additional context for Copilot <span class="muted">(optional)</span>
                        </label>
                        <textarea
                          id={`${uid}-review-guidance-${targetPiece.id}`}
                          rows="2"
                          maxlength="4000"
                          value={retryReviewGuidanceByPiece[targetPiece.id] ?? ''}
                          oninput={(e) => { retryReviewGuidanceByPiece = { ...retryReviewGuidanceByPiece, [targetPiece.id]: e.currentTarget.value }; }}
                          placeholder="Answer the reviewer's question or add guidance for this retry…"
                          disabled={busy}
                        ></textarea>
                        <div class="inline-actions">
                          <button type="submit" disabled={busy}>Retry review</button>
                        </div>
                      </form>
                    {:else}
                      <button type="button" onclick={() => pieceCommand('retry_review', targetPiece, '')} disabled={busy}>Retry review</button>
                    {/if}
                  {/if}
                {:else if item.type === 'runs_disabled'}
                  <a class="control-link" href="/settings/factory">Open Settings</a>
                {:else if item.type === 'reconnect'}
                  <a class="control-link" href="/settings/repository">Reconnect</a>
                {:else if !mirrored && (item.type === 'pull_closed' || item.type === 'plan_incompatible') && detail.actions.stop.available}
                  <button type="button" class="danger-action" onclick={() => { confirming = 'stop'; }} disabled={busy}>Stop run</button>
                {/if}
              </div>
            </article>
          {/if}
        {/each}
      </section>
    {:else if detail.attention}
      {@const attentionChip = reasonStatus(detail.attention.code, detail.pieces)}
      <div class="sheet pending-card" data-kind={attentionChip.family === 'decision' ? 'decision' : 'action'}>
        <div class="pending-body">
          <StatusChip status={attentionChip} />
          {#if detail.attention.note}<p class="pending-copy">{detail.attention.note}</p>{/if}
        </div>
      </div>
    {/if}

    <div class="tabs-bar" role="tablist" aria-label="Run views">
      <button type="button" role="tab" aria-selected={activeTab === 'pieces'} onclick={() => selectTab('pieces')}>
        Pieces <span class="tab-count" data-numeric>{detail.pieces.length}</span>
      </button>
      <button type="button" role="tab" aria-selected={activeTab === 'plan'} onclick={() => selectTab('plan')}>
        Plan {#if detail.plan}<span class="tab-count" data-numeric>{`v${detail.plan.revision}`}</span>{/if}
      </button>
      <button type="button" role="tab" aria-selected={activeTab === 'sessions'} onclick={() => selectTab('sessions')}>
        Sessions <span class="tab-count" data-numeric>{detail.sessions.length}</span>
      </button>
      <button type="button" role="tab" aria-selected={activeTab === 'activity'} onclick={() => selectTab('activity')}>
        Activity
      </button>
      <button type="button" role="tab" aria-selected={activeTab === 'cost'} onclick={() => selectTab('cost')}>
        Cost
      </button>
    </div>

    <div class="workspace-cols">
      <div class="tab-main">
        {#if activeTab === 'pieces'}
          <section class="sheet" aria-label="Run pieces">
            {#if detail.pieces.length === 0}
              <div class="state-panel">
                <p class="state-heading">No pieces yet</p>
                <p class="muted">Pieces appear once a plan revision is approved.</p>
              </div>
            {:else}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
              <div class="table-wrap compact-list" tabindex="0" role="region" aria-label="Pieces table">
                <table class="data-table" data-numeric>
                  <thead>
                    <tr>
                      <th scope="col">#</th>
                      <th scope="col">Piece</th>
                      <th scope="col">State</th>
                      <th scope="col">Checks</th>
                      <th scope="col">Review</th>
                      <th scope="col">Credits</th>
                      <th scope="col">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each detail.pieces as piece (piece.id)}
                      {@const checks = pieceChecksText(piece)}
                      {@const isOpen = expandedPieceId === piece.id}
                      <tr id={`piece-${piece.ordinal}`} class:open-row={isOpen}>
                        <td class="mono">{piece.ordinal}</td>
                        <td class="piece-title-cell">
                          <button type="button" class="row-toggle" aria-expanded={isOpen}
                            onclick={() => { expandedPieceId = isOpen ? null : piece.id; }}>
                            {piece.title}
                          </button>
                          {#if piece.note}<p class="piece-note muted">{piece.note}</p>{/if}
                          {#if piece.blockerNote}<p class="piece-note muted">{piece.blockerNote}</p>{/if}
                        </td>
                        <td><StatusChip status={pieceStatus(piece)} /></td>
                        <td class:failed-text={checks.failed} class="nowrap">{checks.text}</td>
                        <td class="nowrap">
                          {#if piece.review}
                            {`${piece.review.verdict === 'approve' ? 'Approved' : 'Changes'} · r${Math.max(1, piece.round)}/2`}
                          {:else if piece.round > 0}
                            {`Round ${piece.round} of 2`}
                          {:else}
                            <span class="muted">—</span>
                          {/if}
                        </td>
                        <td class="nowrap">{pieceCreditsText(detail.sessions, piece.id, detail.costs)}</td>
                        <td class="nowrap">
                          {#if !mirrored && piece.actions.retryPiece.available}
                            <div class="inline-actions">
                              <button type="button" onclick={() => pieceCommand('retry_piece', piece)} disabled={busy}>Retry piece</button>
                              {#if piece.actions.skipPiece?.available}
                                <button type="button" class="danger-action" onclick={() => { confirmingSkipPieceId = piece.id; }} disabled={busy}>Skip</button>
                              {/if}
                            </div>
                          {:else if !mirrored && piece.actions.retryReview.available}
                            <button type="button" onclick={() => pieceCommand('retry_review', piece)} disabled={busy}>Retry review</button>
                          {:else if piece.pr}
                            <a class="control-link" href={piece.pr.url} target="_blank" rel="noreferrer">Open PR</a>
                          {:else if detail.pull && (piece.state === 'ready' || piece.state === 'merged' || piece.blocker === 'agent_waiting')}
                            <a class="control-link" href={detail.pull.url} target="_blank" rel="noreferrer">Open in GitHub</a>
                          {:else}
                            <span class="muted">—</span>
                          {/if}
                        </td>
                      </tr>
                      {#if isOpen}
                        {@const planPiece = detail.plan?.pieces.find((p) => p.id === piece.id)}
                        <tr class="evidence-row">
                          <td colspan="7">
                            <div class="evidence-panel roomy">
                              {#if planPiece}
                                <p><strong>Scope:</strong>{` ${planPiece.scope}`}</p>
                                {#if planPiece.acceptanceChecks.length > 0}
                                  <div>
                                    <strong>Acceptance checks</strong>
                                    <ul class="plain-list">
                                      {#each planPiece.acceptanceChecks as check (check)}<li>{check}</li>{/each}
                                    </ul>
                                  </div>
                                {/if}
                              {/if}
                              {#if piece.dependsOn.length > 0}
                                <p class="muted">{`Depends on: ${piece.dependsOn.join(', ')}`}</p>
                              {/if}
                              {#if piece.review}
                                <div class="findings-block">
                                  <strong>{`Reviewer findings (${piece.review.verdict === 'approve' ? 'approved' : 'changes requested'})`}</strong>
                                  {#if piece.review.findings.length === 0}
                                    <p class="muted">No open findings.</p>
                                  {:else}
                                    <ul class="findings-list">
                                      {#each piece.review.findings as finding, idx (`${finding.path}:${idx}`)}
                                        <li>
                                          <span class="chip">{finding.severity}</span>
                                          <span class="mono">{finding.line ? `${finding.path}:${finding.line}` : finding.path}</span>
                                          <span>{finding.summary}</span>
                                        </li>
                                      {/each}
                                    </ul>
                                  {/if}
                                </div>
                              {/if}
                              {#if piece.previousPrs.length > 0}
                                <p class="muted">
                                  <span>Previous closed PRs: </span>
                                  {#each piece.previousPrs as old (old.number)}
                                    <a href={old.url} target="_blank" rel="noreferrer">{`#${old.number}`}</a>
                                  {/each}
                                </p>
                              {/if}
                            </div>
                          </td>
                        </tr>
                      {/if}
                    {/each}
                  </tbody>
                </table>
              </div>
            {/if}
          </section>

          {#if livePull && livePull.checks.items.length > 0}
            {@const groupedChecks = groupPullChecks(livePull.checks.items)}
            <section class="sheet" aria-label="Pull request checks">
              <div class="card-head">
                <h2>{`Pull request checks (${livePull.checks.passed}/${livePull.checks.total})`}</h2>
                <span class="mono muted">{`${livePull.headRef} · ${livePull.headSha.slice(0, 7)}`}</span>
              </div>
              <ul class="checks-list" data-numeric>
                {#each groupedChecks as check, idx (`${check.name}:${idx}`)}
                  <li>
                    <span class="check-name">
                      {check.name}
                      {#if check.count > 1}<span class="check-repeat muted">{`×${check.count}`}</span>{/if}
                    </span>
                    <StatusChip status={{ family: checkBadgeFamily(check.status, check.conclusion), label: check.conclusion ?? check.status }} />
                    {#if check.url}
                      <a href={check.url} target="_blank" rel="noreferrer">Details</a>
                    {/if}
                  </li>
                {/each}
              </ul>
            </section>
          {/if}

          {#if detail.activity.length > 0}
            <section class="sheet latest-activity" aria-labelledby={`${uid}-latest`}>
              <div class="card-head">
                <h2 id={`${uid}-latest`}>Latest activity</h2>
                <button type="button" class="quiet-action" onclick={() => selectTab('activity')}>All activity →</button>
              </div>
              <ul class="activity-list" data-numeric>
                {#each detail.activity.slice(0, 5) as entry, idx (`${entry.at}:${idx}`)}
                  <li>
                    <span class="mono time-col"><When at={entry.at} /></span>
                    <span class="kind-col muted">{entry.pieceId ? `${entry.kind} · ${entry.pieceId}` : entry.kind}</span>
                    <span>{entry.label}</span>
                  </li>
                {/each}
              </ul>
            </section>
          {/if}
        {:else if activeTab === 'plan'}
          <section class="sheet roomy plan-panel" aria-label="Plan revisions">
            {#if revisions.length === 0}
              <div class="state-panel">
                <p class="state-heading">No plan revision recorded yet</p>
                <p class="muted">
                  {run.workMode === 'factory_managed'
                    ? "The planner's proposal will appear here once the local Copilot SDK planner writes plan.md and adr.md."
                    : run.workMode === 'byoc'
                      ? "The planner's proposal will appear here once the BYOC runner planner writes plan.md and adr.md."
                      : "The planner's proposal will appear here once Copilot opens the plan documents."}
                </p>
              </div>
            {:else}
              {#each revisions.toReversed() as rev, revIdx (rev.revision)}
                {@const older = revisions.find((r) => r.revision === rev.revision - 1)}
                <article class="revision-block">
                  <div class="rev-head">
                    <div>
                      <h2>{`Plan v${rev.revision}`} <span class="muted">· Planner's proposal</span></h2>
                      <p class="muted rev-meta">
                        <When at={rev.createdAt} ago />
                        {#if rev.documents}
                          <span> · </span>
                          <span class="mono">{rev.documents.headSha.slice(0, 7)}</span>
                          <a href={rev.documents.plan} target="_blank" rel="noreferrer">plan.md</a>
                          <a href={rev.documents.adr} target="_blank" rel="noreferrer">adr.md</a>
                        {/if}
                      </p>
                    </div>
                    {#if rev.decision}
                      <StatusChip status={{ family: rev.decision === 'approve' ? 'ready' : rev.decision === 'reject' ? 'stopped' : 'waiting', label: rev.decision.replace('_', ' ') }} />
                    {/if}
                  </div>
                  <p>{rev.summary}</p>
                  {#if rev.feedback}
                    <p class="feedback-quote"><strong>Your feedback:</strong>{` ${rev.feedback}`}</p>
                  {/if}
                  {#if older && revIdx === 0}
                    {@const diff = revisionDiff(older, rev)}
                    {@const parts = [
                      ...(diff.added.length ? [`+${diff.added.length} added (${diff.added.map((p) => p.title).join(', ')})`] : []),
                      ...(diff.changed.length ? [`~${diff.changed.length} updated (${diff.changed.map((p) => p.title).join(', ')})`] : []),
                      ...(diff.removed.length ? [`−${diff.removed.length} removed (${diff.removed.map((p) => p.title).join(', ')})`] : []),
                    ]}
                    {#if parts.length > 0}
                      <div class="diff-summary">
                        <strong>{`Changes from v${older.revision}:`}</strong>
                        <span>{parts.join(' · ')}</span>
                      </div>
                    {/if}
                  {/if}
                  <ol class="plan-pieces">
                    {#each rev.pieces as piece (piece.id)}
                      <li>
                        <strong>{piece.title}</strong>
                        <p class="muted">{piece.scope}</p>
                        {#if piece.acceptanceChecks.length > 0}
                          <ul class="plain-list">
                            {#each piece.acceptanceChecks as check (check)}<li>{check}</li>{/each}
                          </ul>
                        {/if}
                      </li>
                    {/each}
                  </ol>
                </article>
              {/each}
            {/if}
          </section>

          {#if livePull}
            {@const docTabs = availableDocs(livePull)}
            {#if docTabs.length > 0}
              <section class="sheet roomy plan-docs" aria-label="Plan documents preview">
                <div class="docs-head">
                  <h2>Plan documents</h2>
                  <div class="inline-actions" role="group" aria-label="Choose document">
                    {#each docTabs as doc (doc)}
                      <button type="button" aria-pressed={activeDoc === doc} onclick={() => { activeDoc = doc; }}>{`${doc}.md`}</button>
                    {/each}
                  </div>
                </div>
                <div class="md-preview"><MarkdownPreview markdown={livePullDocText(livePull, activeDoc)} /></div>
                {#if (activeDoc === 'plan' && livePull.documents.planTruncated) || (activeDoc === 'adr' && livePull.documents.adrTruncated)}
                  <p class="pr-warn">
                    Preview truncated at 64 KB.
                    {#if detail.plan?.documents}
                      <a href={activeDoc === 'adr' ? detail.plan.documents.adr : detail.plan.documents.plan} target="_blank" rel="noreferrer">Open full document on GitHub</a>
                    {/if}
                  </p>
                {/if}
                {#if livePull.files.length > 0}
                  <div class="pr-files">
                    <strong>{`Files in PR #${livePull.number} (${livePull.files.length}${livePull.filesComplete ? '' : '+'})`}</strong>
                    <ul class="plain-list mono">
                      {#each livePull.files.slice(0, 20) as file (file.path)}
                        <li>{file.path}</li>
                      {/each}
                    </ul>
                  </div>
                {/if}
              </section>
            {/if}
          {/if}
        {:else if activeTab === 'sessions'}
          <section class="sheet" aria-label="Copilot sessions">
            {#if sortedSessions.length === 0}
              <div class="state-panel"><p class="muted">No Copilot sessions recorded for this run yet.</p></div>
            {:else}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
              <div class="table-wrap compact-list" tabindex="0" role="region" aria-label="Sessions table">
                <table class="data-table" data-numeric>
                  <thead>
                    <tr>
                      <th scope="col">Role</th>
                      <th scope="col">Piece</th>
                      <th scope="col">Model</th>
                      <th scope="col">State</th>
                      <th scope="col">Observed</th>
                      <th scope="col">Credits</th>
                      <th scope="col">Session</th>
                    </tr>
                  </thead>
                  <tbody>
                    {#each sortedSessions as s (s.id)}
                      {@const local = s.local}
                      {@const isExpanded = expandedSessionId === s.id}
                      <tr id={`session-${s.id}`}>
                        <td>
                          <span class="cap">{s.role}</span>
                          {#if local}
                            <div class="muted session-sub session-sub-row">
                              <span>{passKindText(local.passKind)}</span>
                              {#if local.agentName}
                                <span class="chip mono">{local.agentName}</span>
                              {/if}
                            </div>
                          {/if}
                        </td>
                        <td class="mono">{s.pieceId ?? '—'}</td>
                        <td>{s.model}</td>
                        <td>
                          <StatusChip status={agentStatus(s.state)} />
                          {#if local?.failureCategory}
                            <div class="session-fail-tag">{failureCategoryText(local.failureCategory)}</div>
                          {/if}
                        </td>
                        <td class="muted">
                          {#if s.observedAt}<When at={s.observedAt} ago />{:else}—{/if}
                          {#if local && local.durationMs !== null}
                            <div class="mono session-sub">{formatDurationMs(local.durationMs)}</div>
                          {/if}
                        </td>
                        <td>{s.usage?.aiCredits !== undefined && s.usage.aiCredits !== null ? fmt.format(s.usage.aiCredits) : '—'}</td>
                        <td>
                          {#if s.url}
                            <div class="session-actions">
                              <a href={s.url} target="_blank" rel="noreferrer">Open task</a>
                              <button
                                type="button"
                                class="text-btn"
                                onclick={() => inspectSessionActivity(s.id)}
                              >
                                Inspect activity
                              </button>
                            </div>
                          {:else if local}
                            <div class="session-actions">
                              <button
                                type="button"
                                class="text-btn"
                                aria-expanded={isExpanded}
                                onclick={() => { expandedSessionId = isExpanded ? null : s.id; }}
                              >
                                {isExpanded ? 'Hide details' : 'Details'}
                              </button>
                              <button
                                type="button"
                                class="text-btn"
                                onclick={() => inspectSessionActivity(s.id)}
                              >
                                Inspect activity
                              </button>
                            </div>
                          {:else if run.workMode === 'factory_managed'}
                            <div class="session-actions">
                              <span class="chip">Local SDK</span>
                              <button
                                type="button"
                                class="text-btn"
                                onclick={() => inspectSessionActivity(s.id)}
                              >
                                Inspect activity
                              </button>
                            </div>
                          {:else if run.workMode === 'byoc'}
                            <div class="session-actions">
                              <span class="chip">BYOC runner</span>
                              <button
                                type="button"
                                class="text-btn"
                                onclick={() => inspectSessionActivity(s.id)}
                              >
                                Inspect activity
                              </button>
                            </div>
                          {:else}
                            <button
                              type="button"
                              class="text-btn"
                              onclick={() => inspectSessionActivity(s.id)}
                            >
                              Inspect activity
                            </button>
                          {/if}
                        </td>
                      </tr>
                      {#if local && isExpanded}
                        <tr class="session-detail-row">
                          <td colspan="7">
                            <div class="session-detail-card">
                              <dl class="session-kv">
                                <div><dt>Pass</dt><dd>{passKindText(local.passKind)}</dd></div>
                                {#if local.agentName}
                                  <div>
                                    <dt>Agent</dt>
                                    <dd class="mono">{local.agentPackage ? `${local.agentName} (${local.agentPackage})` : local.agentName}</dd>
                                  </div>
                                {/if}
                                {#if local.agentSkills.length > 0}
                                  <div>
                                    <dt>Skills</dt>
                                    <dd class="mono">{local.agentSkills.join(', ')}</dd>
                                  </div>
                                {/if}
                                {#if local.agentScripts.length > 0}
                                  <div>
                                    <dt>Scripts</dt>
                                    <dd class="mono">{local.agentScripts.join(', ')}</dd>
                                  </div>
                                {/if}
                                <div><dt>Duration</dt><dd class="mono">{formatDurationMs(local.durationMs)}</dd></div>
                                <div>
                                  <dt>Tools</dt>
                                  <dd class="mono">{`${local.toolCallCount} calls · ${local.failedToolCount} failed`}</dd>
                                </div>
                                <div><dt>Retries</dt><dd class="mono">{local.retryCount}</dd></div>
                                {#if local.exitCode !== null || local.exitSignal !== null}
                                  <div>
                                    <dt>Process exit</dt>
                                    <dd class="mono">{[local.exitCode !== null ? `code ${local.exitCode}` : null, local.exitSignal].filter(Boolean).join(' · ')}</dd>
                                  </div>
                                {/if}
                              </dl>
                              {#if local.promptSummary}
                                <p class="session-block"><strong>Prompt:</strong> {local.promptSummary}</p>
                              {/if}
                              {#if local.errorNote || local.errorDetail}
                                <div class="session-error-box">
                                  {#if local.errorNote}
                                    <p class="session-error-title">
                                      {local.failureCategory ? `${failureCategoryText(local.failureCategory)}: ` : ''}{local.errorNote}
                                    </p>
                                  {/if}
                                  {#if local.errorDetail}
                                    <pre class="session-error-detail">{local.errorDetail}</pre>
                                  {/if}
                                </div>
                              {/if}
                              {#if local.lastOutputExcerpt}
                                <p class="session-block muted"><strong>Last output:</strong> {local.lastOutputExcerpt}</p>
                              {/if}
                              {#if local.statusHistory.length > 0}
                                <ol class="status-timeline">
                                  {#each local.statusHistory as step, idx (`${step.at}:${idx}`)}
                                    <li>
                                      <span class="mono"><When at={step.at} /></span>
                                      <strong>{step.status}</strong>
                                      {#if step.note}<span class="muted">{step.note}</span>{/if}
                                    </li>
                                  {/each}
                                </ol>
                              {/if}
                            </div>
                          </td>
                        </tr>
                      {/if}
                    {/each}
                  </tbody>
                </table>
              </div>
            {/if}
          </section>
        {:else if activeTab === 'activity'}
          <RunActivityTab
            {runId}
            runState={run.state}
            workMode={run.workMode}
            mirrored={mirroredActive}
            pieces={detail.pieces}
            sessions={sortedSessions}
            selectedSessionId={activitySessionId}
            onSelectSession={(id) => { activitySessionId = id; }}
          />
        {:else}
          <section class="sheet" aria-label="Run cost breakdown">
            <div class="card-head">
              <h2>Measured usage by session</h2>
              <span class="muted" data-numeric>{`Total: ${formatCreditsCompact(run.usage)} credits`}</span>
            </div>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <div class="table-wrap compact-list" tabindex="0" role="region" aria-label="Cost breakdown table">
              <table class="data-table" data-numeric>
                <thead>
                  <tr>
                    <th scope="col">Role</th>
                    <th scope="col">Piece</th>
                    <th scope="col">Model</th>
                    <th scope="col">AI credits</th>
                    <th scope="col">Premium requests</th>
                    <th scope="col">Source</th>
                  </tr>
                </thead>
                <tbody>
                  {#each costTableRows(detail.sessions, detail.costs) as row}
                    <tr>
                      <td class="cap">{row.session.role}</td>
                      <td class="mono">{row.session.pieceId ?? '—'}</td>
                      <td>{row.session.model}</td>
                      <td>{row.aiCredits !== null ? fmt.format(row.aiCredits) : '—'}</td>
                      <td>{row.premiumRequests !== null ? fmt.format(row.premiumRequests) : '—'}</td>
                      <td class="muted">{row.source ? (row.source === 'tasks_api' ? "GitHub's report" : 'Copilot SDK') : 'Not reported'}</td>
                    </tr>
                  {/each}
                  <tr><td>Merge</td><td>—</td><td>—</td><td>—</td><td>—</td><td class="muted">Not reported</td></tr>
                </tbody>
              </table>
            </div>
          </section>
        {/if}
      </div>

      <aside class="side-column" aria-label="Run cost and progress">
        <section class="sheet side-card" aria-labelledby={`${uid}-cost`}>
          <div class="card-head">
            <h2 id={`${uid}-cost`}>Cost</h2>
            <span class="muted" data-numeric>{`${formatCreditsCompact(run.usage)} credits`}</span>
          </div>
          <div class="side-body" data-numeric>
            {#each roleCosts.rows as row (row.role)}
              <div class="role-row">
                <div class="role-head">
                  <span>{row.label} <span class="muted">{`· ${plural(row.sessions, 'session', 'sessions')}`}</span></span>
                  <strong>{row.credits === null ? '—' : fmt.format(row.credits)}</strong>
                </div>
                <div class="role-track" aria-hidden="true">
                  {#if row.credits !== null && row.credits > 0}
                    <div class="role-fill" style:width={`${Math.max(4, Math.round((row.credits / roleCosts.max) * 100))}%`}></div>
                  {/if}
                </div>
              </div>
            {/each}
            {#if run.usage.unmeasuredSessions > 0}
              <div class="side-foot muted">
                <span>{`${plural(run.usage.unmeasuredSessions, 'session', 'sessions')} not reporting yet`}</span>
                <span>—</span>
              </div>
            {/if}
            {#if roleCosts.premiumTotal !== null}
              <div class="side-foot">
                <span class="muted">Premium requests</span>
                <strong>{fmt.format(roleCosts.premiumTotal)}</strong>
              </div>
            {/if}
          </div>
        </section>

        <section class="sheet side-card" aria-labelledby={`${uid}-progress`}>
          <div class="card-head">
            <h2 id={`${uid}-progress`}>Progress</h2>
          </div>
          <dl class="progress-list" data-numeric>
            <div><dt>Piece in progress</dt><dd>{activePieceSummary.label}</dd></div>
            <div><dt>Review rounds</dt><dd>{activePieceSummary.round}</dd></div>
            <div><dt>Plan revisions</dt><dd>{`${revisions.length} of 3 used`}</dd></div>
            <div><dt>Planner model</dt><dd>{detail.planner.model}</dd></div>
          </dl>
        </section>
      </aside>
    </div>
  {/if}
</div>

<style>
  .run-detail-page { display: grid; gap: var(--space-4); }
  .breadcrumb { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-label); color: var(--muted); }
  .breadcrumb a { color: var(--muted); text-decoration: none; }
  .breadcrumb a:hover { color: var(--link); text-decoration: underline; }
  .run-header { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-3) var(--space-5); }
  .title-block { display: grid; gap: var(--space-1); min-inline-size: 0; }
  .title-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
  h1 { margin: 0; font-size: var(--text-title); font-weight: 680; line-height: 1.25; letter-spacing: -0.02em; }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .mono-num { color: var(--muted); font-weight: 600; }
  .meta-line, .pr-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; font-size: var(--text-label); }
  .header-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .ext-icon { inline-size: 13px; block-size: 13px; }
  .mono { font: var(--text-label)/1.4 var(--mono); }
  .cap { text-transform: capitalize; }
  .inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }

  .confirm-banner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    background: var(--red-fill);
    border-color: var(--red-ink);
  }
  .confirm-banner p { margin: 0; max-inline-size: 68ch; }
  .danger-solid { border-color: var(--red-ink); background: var(--red-ink); color: var(--surface); }

  .station-strip {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .station {
    display: grid;
    gap: 2px;
    padding: var(--space-3) var(--space-4);
    border-inline-start: 1px solid var(--line);
  }
  .station:first-child { border-inline-start: 0; }
  .station[data-state='decision'] { background: var(--amber-fill); }
  .station[data-state='active'] { background: var(--blue-fill); }
  .station-head { display: flex; align-items: center; gap: var(--space-2); font-weight: 650; }
  .dot { inline-size: 8px; block-size: 8px; border-radius: 99px; border: 1.5px solid var(--slate-mark); flex: none; }
  .station[data-state='done'] .dot { border-color: var(--green-mark); background: var(--green-mark); }
  .station[data-state='active'] .dot { border-color: var(--blue-mark); background: var(--blue-mark); }
  .station[data-state='decision'] .dot { border-color: var(--amber-mark); background: var(--amber-mark); }
  .station[data-state='decision'] .station-name { color: var(--amber-ink); }
  .station[data-state='active'] .station-name { color: var(--blue-ink); }
  .station-fact { font-size: var(--text-label); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .pending-stack { display: grid; gap: var(--space-3); }
  .pending-card {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3) var(--space-4);
    padding: var(--space-3) var(--space-4);
  }
  .pending-card[data-kind='decision'] { background: var(--amber-fill); border-color: var(--amber-mark); }
  .pending-card[data-kind='action'] { border-color: var(--stroke); }
  .recovery-card { background: color-mix(in srgb, var(--red-fill) 32%, var(--surface)); border-color: color-mix(in srgb, var(--red-ink) 45%, var(--line)); }
  .recovery-title { color: var(--ink); font-weight: 650; }
  .recovery-reason { margin: 2px 0 0; color: var(--red-ink); font-size: var(--text-body); font-weight: 500; white-space: pre-line; }
  .guidance-label { font-size: var(--text-label); font-weight: 650; color: var(--ink); }
  .check-repeat { margin-inline-start: 6px; font-weight: 500; font-size: var(--text-label); }
  .pending-card.roomy { display: grid; justify-content: stretch; }
  .pending-top { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-3); }
  .doc-links { display: flex; gap: var(--space-2); }
  .plan-summary { margin: var(--space-2) 0 0; font-weight: 600; color: var(--ink); }
  .outside-warn { margin: 0; color: var(--amber-ink); font-weight: 600; }
  .consequence { margin: 0; font-size: var(--text-label); }
  .feedback-form { display: grid; gap: var(--space-2); }
  .feedback-form textarea { inline-size: 100%; padding: var(--space-2) var(--space-3); border: 1px solid var(--stroke); border-radius: var(--radius); font: inherit; }
  .inline-confirm { display: grid; gap: var(--space-2); }
  .inline-confirm p { margin: 0; color: var(--red-ink); font-weight: 600; }
  .pending-body { display: grid; gap: var(--space-1); min-inline-size: 0; flex: 1 1 300px; }
  .pending-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-size: var(--text-label); }
  .pending-copy { margin: 0; color: var(--ink); }
  .pending-action { display: flex; flex: none; flex-wrap: wrap; gap: var(--space-2); }

  .tabs-bar { display: flex; flex-wrap: wrap; gap: var(--space-1); border-block-end: 1px solid var(--line); }
  .tabs-bar button {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    border: 0;
    border-block-end: 2px solid transparent;
    border-radius: 0;
    background: transparent;
    color: var(--muted);
    padding: var(--space-2) var(--space-3);
  }
  .tabs-bar button:hover { background: var(--quiet); color: var(--ink); }
  .tabs-bar button[aria-selected='true'] { border-block-end-color: var(--action); color: var(--action-hover); }
  .tab-count { font-size: var(--text-label); }

  .workspace-cols { display: grid; grid-template-columns: minmax(0, 1fr) 300px; align-items: start; gap: var(--space-4); }
  .tab-main, .side-column { display: grid; gap: var(--space-4); min-inline-size: 0; }
  .card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-block-end: 1px solid var(--line);
  }

  .table-wrap { overflow-x: auto; }
  .data-table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .data-table th, .data-table td { padding: 7px var(--space-2); border-block-start: 1px solid var(--line); vertical-align: middle; }
  .data-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; white-space: nowrap; }
  .nowrap { white-space: nowrap; }
  .nowrap :where(a, button) { white-space: nowrap; }
  .open-row { background: var(--selection); }
  .evidence-row td { padding: 0; background: var(--selection); }
  .evidence-panel { display: grid; gap: var(--space-3); padding: var(--space-4); border-block-start: 1px solid var(--line); background: var(--surface); }
  .evidence-panel p { margin: 0; }
  .row-toggle { border: 0; padding: 0; background: transparent; color: var(--ink); font-weight: 600; text-align: left; }
  .row-toggle:hover { background: transparent; color: var(--link); text-decoration: underline; }
  .piece-note { margin: 2px 0 0; font-size: var(--text-label); }
  .failed-text { color: var(--red-ink); font-weight: 600; }
  .plain-list { margin: var(--space-1) 0 0; padding-inline-start: 1.25rem; }
  .findings-block { display: grid; gap: var(--space-2); }
  .findings-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  .findings-list li { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2); }
  .pr-warn { margin: 0; font-size: var(--text-label); color: var(--amber-ink); }
  .checks-list { margin: 0; padding: 0; list-style: none; }
  .checks-list li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: 7px var(--space-4);
    border-block-start: 1px solid var(--line);
    font-size: var(--text-label);
  }
  .checks-list li:first-child { border-block-start: 0; }
  .check-name { font-weight: 600; color: var(--ink); flex: 1 1 180px; }
  .plan-docs { display: grid; grid-template-columns: minmax(0, 1fr); min-inline-size: 0; gap: var(--space-3); }
  .docs-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .md-preview { min-inline-size: 0; font-size: var(--text-body); line-height: 1.55; color: var(--ink); }
  .md-preview :global(h1), .md-preview :global(h2), .md-preview :global(h3) { margin: var(--space-3) 0 var(--space-1); font-size: var(--text-section); }
  .md-preview :global(pre) { padding: var(--space-3); border-radius: var(--radius); background: var(--quiet); overflow-x: auto; font-size: var(--text-label); }
  .pr-files { display: grid; gap: var(--space-1); padding-block-start: var(--space-3); border-block-start: 1px solid var(--line); }

  .activity-list { margin: 0; padding: 0; list-style: none; }
  .activity-list li {
    display: grid;
    grid-template-columns: 74px 140px minmax(0, 1fr);
    gap: var(--space-3);
    padding: 7px var(--space-4);
    border-block-start: 1px solid var(--line);
    font-size: var(--text-body);
  }
  .activity-list li:first-child { border-block-start: 0; }
  .time-col { color: var(--muted); }
  .kind-col { font-size: var(--text-label); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .session-sub { font-size: var(--text-label); margin-block-start: 2px; }
  .session-sub-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
  .session-fail-tag { font-size: var(--text-label); color: var(--red-ink); font-weight: 600; margin-block-start: 2px; }
  .session-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
  .text-btn { padding: 2px 6px; font-size: var(--text-label); border: 1px solid var(--stroke); border-radius: var(--radius); background: var(--surface); color: var(--ink); cursor: pointer; }
  .session-detail-row td { padding: 0; background: var(--quiet); }
  .session-detail-card { display: grid; gap: var(--space-3); padding: var(--space-3) var(--space-4); }
  .session-kv { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); margin: 0; }
  .session-kv > div { display: grid; gap: 2px; }
  .session-kv dt { font-size: var(--text-label); color: var(--muted); }
  .session-kv dd { margin: 0; font-weight: 600; }
  .session-block { margin: 0; font-size: var(--text-body); }
  .session-error-box { display: grid; gap: var(--space-1); padding: var(--space-2) var(--space-3); border-radius: var(--radius); background: color-mix(in srgb, var(--red-fill) 40%, var(--surface)); border: 1px solid color-mix(in srgb, var(--red-ink) 35%, var(--line)); }
  .session-error-title { margin: 0; color: var(--red-ink); font-weight: 600; }
  .session-error-detail { margin: 0; padding: var(--space-2); background: var(--surface); border-radius: var(--radius); white-space: pre-wrap; word-break: break-word; font-size: var(--text-label); }
  .status-timeline { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; font-size: var(--text-label); }
  .status-timeline li { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: baseline; }

  .plan-panel { display: grid; }
  .revision-block { display: grid; gap: var(--space-3); padding: var(--space-4); border-block-start: 1px solid var(--line); }
  .revision-block:first-child { border-block-start: 0; }
  .rev-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-2); }
  .rev-meta { margin: 2px 0 0; font-size: var(--text-label); }
  .feedback-quote { margin: 0; padding: var(--space-2) var(--space-3); background: var(--quiet); border: 1px solid var(--line); border-radius: var(--radius); }
  .diff-summary { display: flex; flex-wrap: wrap; gap: var(--space-2); padding: var(--space-2) var(--space-3); background: var(--selection); border-radius: var(--radius); font-size: var(--text-label); }
  .plan-pieces { display: grid; gap: var(--space-3); margin: 0; padding-inline-start: 1.35rem; }
  .plan-pieces p { margin: 2px 0 0; }

  .side-body { display: grid; gap: var(--space-3); padding: var(--space-4); }
  .role-row { display: grid; gap: var(--space-1); }
  .role-head { display: flex; justify-content: space-between; gap: var(--space-2); font-size: var(--text-label); }
  .role-track { block-size: 6px; border-radius: 2px; background: var(--quiet); overflow: hidden; }
  .role-fill { block-size: 100%; background: var(--chart-1); border-radius: 2px; }
  .side-foot { display: flex; justify-content: space-between; gap: var(--space-2); padding-block-start: var(--space-2); border-block-start: 1px solid var(--line); font-size: var(--text-label); }

  .progress-list { margin: 0; padding: 0; }
  .progress-list > div {
    display: flex;
    justify-content: space-between;
    gap: var(--space-3);
    padding: 7px var(--space-4);
    border-block-start: 1px solid var(--line);
    font-size: var(--text-body);
  }
  .progress-list > div:first-child { border-block-start: 0; }
  .progress-list dt { color: var(--muted); }
  .progress-list dd { margin: 0; font-weight: 650; }

  @media (max-width: 1279.98px) {
    .workspace-cols { grid-template-columns: minmax(0, 1fr); }
    .side-column { grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); }
  }
  @media (max-width: 900px) {
    .station-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .station:nth-child(odd) { border-inline-start: 0; }
    .station:nth-child(n + 3) { border-block-start: 1px solid var(--line); }
    .activity-list li { grid-template-columns: 74px minmax(0, 1fr); }
    .kind-col { grid-column: 2; }
  }
</style>
