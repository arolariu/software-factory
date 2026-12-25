<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import type { RunDetailDto } from '../../../../shared/slices/runs/schemas.js';
  import { icons } from '../../../shell/ui/icons.js';
  import { useShell } from '../../../shell/context.js';
  import { fileManager, revealInFiles } from '../../../shell/desktop.js';
  import { problemCode } from '../../../shell/http/client.js';
  import PageHeader from '../../../shell/layout/PageHeader.svelte';
  import { disabledReason, tooltip } from '../../../shell/ui/tooltip.svelte.js';
  import TriageStepperBar from './TriageStepperBar.svelte';
  import { runStatus } from '../../../shell/ui/status-families.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import When from '../../../shell/ui/When.svelte';
  import { TERMINAL_RUN_STATE_SET } from '../constants.js';
  import {
    isMirroredRun,
    mirroredDeviceLabel,
  } from '../control-room-client.js';
  import { reasonText, workModeText } from '../labels.js';
  import { REVIEW_DUPLICATES, collisionReview, detailCollision, type CollisionGuard } from '../stop-review.js';
  import {
    pullDiffStats,
    runMergeLabel,
    type LivePull,
    type Station,
  } from '../model.js';

  let {
    detail,
    currentDetail,
    livePull,
    pullError,
    comparisonChange,
    onReviewFiles,
    stations,
    busy,
    notice,
    problem = $bindable(),
    confirming = $bindable<'stop' | 'reject' | 'merge' | null>(null),
    takeoverOpen = $bindable(false),
    onCheckGitHubNow,
    onConfirmStop,
    onStopCollisionLocal,
    onStopCollisionRemote,
  }: {
    detail: RunDetailDto;
    currentDetail: boolean;
    livePull: LivePull | null;
    pullError: string;
    comparisonChange: string;
    onReviewFiles: () => void;
    stations: readonly Station[];
    busy: boolean;
    notice: string;
    problem: string;
    confirming?: 'stop' | 'reject' | 'merge' | null;
    takeoverOpen?: boolean;
    onCheckGitHubNow: () => void;
    onConfirmStop: () => void;
    onStopCollisionLocal: (localRunId: string, beforeDispatch: CollisionGuard) => Promise<void>;
    onStopCollisionRemote: (remoteRunId: string, beforeDispatch: CollisionGuard) => Promise<void>;
  } = $props();

  const run = $derived(detail.run);
  const shell = useShell();
  const active = $derived(shell.pulse?.activeRuns ?? []);
  const current = $derived(active.findIndex((entry) => entry.runId === run.runId));
  const ownership = $derived(detail.ownership ?? run.ownership);
  const mirrored = $derived(ownership?.syncMode === 'mirrored');
  const mirroredActive = $derived(isMirroredRun(ownership, run.state));
  const files = shell.desktop.platform && fileManager[shell.desktop.platform];
  const headerChip = $derived(
    runStatus(run.state, { attention: detail.attention, pieces: detail.pieces }),
  );

  const pair = $derived(currentDetail ? detailCollision(detail) : undefined);
  const localAvailable = $derived(mirrored || detail.actions.stop.available);
  let refreshButton = $state<HTMLButtonElement>();
  let pending = $state.raw<ReturnType<typeof collisionReview>>();
  $effect.pre(() => { if (pending && !pending.current()) pending.expire(); });
  onDestroy(() => { pending?.expire(); pending = undefined; });

  async function showWorkspace() {
    try {
      await revealInFiles({ target: 'workspace', runId: run.runId }, AbortSignal.timeout(30_000));
    } catch (error) {
      shell.notifyToast({ kind: 'error', message: reasonText(problemCode(error) ?? '', `Could not show the workspace in ${files}.`) });
    }
  }

  async function reviewCollision(stopId: string) {
    if (pending || busy) return;
    const review = collisionReview(shell, () => stopId === run.runId && !localAvailable ? undefined : pair, stopId);
    if (!review) return;
    pending = review;
    try {
      if (!await shell.confirm?.(review.prompt) || !pending) return;
      if (busy || !review.current()) problem = REVIEW_DUPLICATES;
      else await (review.remote ? onStopCollisionRemote : onStopCollisionLocal)(stopId, review.beforeDispatch);
    } finally {
      pending = undefined;
      await tick();
      if (document.activeElement === document.body) refreshButton?.focus();
    }
  }
</script>

<PageHeader breadcrumbs={[{ label: 'Runs', href: '/runs' }, ...(detail.meta ? [{ label: detail.meta.repoName }] : []), { label: `#${run.workItemKey}` }]}>
  {#snippet stepper()}
    <TriageStepperBar queue={shell.pulse?.needsYouQueue ?? []} currentRunId={run.runId} />
    {#if current > 0}<a class="control-link" href={active[current - 1]!.href}>Previous run</a>{/if}
    {#if current >= 0 && active[current + 1]}<a class="control-link" href={active[current + 1]!.href}>Next run</a>{/if}
  {/snippet}
</PageHeader>

<header class="run-header">
  <div class="title-block">
    <div class="title-row">
      <h1><span class="mono-num" data-numeric>{`#${run.workItemKey}`}</span><span>{` ${run.title}`}</span></h1>
      <StatusChip status={headerChip} />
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
        {#if detail.localGit}
          <span>{`Local PR #${detail.pull.number}`}</span>
        {:else}
        <a href={detail.pull.url} target="_blank" rel="noreferrer">
          <span>{livePull ? `#${detail.pull.number} ${livePull.title}` : `Pull request #${detail.pull.number}`}</span>
          <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
        </a>
        {/if}
        <span class="chip">{runMergeLabel(detail, livePull)}</span>
        {#if livePull}
          {@const diffStats = pullDiffStats(livePull)}
          <span class="mono">{`${livePull.headRef} → ${livePull.baseRef}`}</span>
          <span class="mono" {@attach tooltip(livePull.headSha)}>Head {livePull.headSha.slice(0, 8)}</span>
          {#if diffStats}
            <span class="muted" data-numeric>{diffStats}</span>
          {/if}
        {/if}
      {:else if run.workMode === 'factory_managed'}
        <span class="muted">{run.state === 'planning' ? 'Running local Copilot SDK planner' : 'No pull request opened yet'}</span>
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
    {#if detail.localGit?.checkpointPending}
      <p class="muted pr-warn" role="status">Local history is not yet synced. Keep the factory running and refresh before copying the repository.</p>
    {/if}
  </div>
  <div class="header-actions">
    {#if detail.localGit}
      <a class="control-link" href={run.issueUrl}>Open issue</a>
    {:else}
    <a class="control-link" href={run.issueUrl} target="_blank" rel="noreferrer">
      Open issue
      <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
    </a>
    {/if}
    {#if detail.pull && !detail.localGit}
      <a class="control-link" href={detail.pull.url} target="_blank" rel="noopener noreferrer">
        Open PR
        <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
      </a>
    {/if}
    {#if files && detail.workspace}
      {@const { workspace } = detail}
      <button type="button" onclick={() => void showWorkspace()}
        {@attach disabledReason(() => workspace.available ? null : reasonText(workspace.reasonCode))}>Show workspace in {files}</button>
    {/if}
    <button type="button" bind:this={refreshButton} onclick={onCheckGitHubNow} disabled={busy}>
      {run.workMode === 'factory_managed' ? 'Refresh run' : 'Check GitHub status'}
    </button>
    {#if !mirrored && detail.actions.stop.available}
      <button type="button" class="danger-action" onclick={() => { confirming = 'stop'; }} disabled={busy || !currentDetail}>Stop run</button>
    {/if}
  </div>
</header>

{#if !currentDetail}
  <p class="sheet notice" role="status">Actions paused. Refresh this run to check access and the latest state.</p>
{/if}

{#if mirroredActive}
  <div class="sheet notice mirrored-notice" role="status">
    <p>{`${mirroredDeviceLabel(ownership)} — read-only on this device`}</p>
    <div class="inline-actions">
      <button type="button" class="primary" onclick={() => { takeoverOpen = true; }} disabled={busy || !currentDetail}>
        {detail.localGit ? 'Recover or retire run' : 'Take over on this device'}
      </button>
    </div>
  </div>
{/if}

{#if detail.duplicateCollisionRunId && !TERMINAL_RUN_STATE_SET.has(run.state) && run.state !== 'stopping'}
  {@const collisionId = detail.duplicateCollisionRunId}
  {@const bothMirrored = mirrored && detail.duplicateCollisionSyncMode === 'mirrored'}
  <div class="sheet confirm-banner collision-banner" role="alert">
    <p>
      <strong>Duplicate active run detected on this issue.</strong>
      {` Another active run (`}
      <a href={`/runs/${encodeURIComponent(collisionId)}`}>{collisionId}</a>
      {`) is running for #${run.workItemKey}. Stop one to resolve the collision.`}
    </p>
    <div class="inline-actions">
      {#if !pair}
        Refresh the run to verify both attempts before stopping one.
      {:else if bothMirrored}
        <button type="button" class="danger-action" onclick={() => void reviewCollision(run.runId)} disabled={busy}>
          Stop this remote run
        </button>
        <button type="button" class="danger-action" onclick={() => void reviewCollision(collisionId)} disabled={busy}>
          Stop other remote run
        </button>
      {:else}
        {@const localRunId = mirrored ? collisionId : run.runId}
        {@const remoteRunId = mirrored ? run.runId : collisionId}
        <button type="button" class="danger-action" onclick={() => void reviewCollision(localRunId)} disabled={busy || !localAvailable}>
          Stop local run
        </button>
        <button type="button" class="danger-action" onclick={() => void reviewCollision(remoteRunId)} disabled={busy}>
          Stop remote run
        </button>
      {/if}
    </div>
  </div>
{/if}

{#if !mirrored && confirming === 'stop'}
  <div class="sheet confirm-banner" role="alertdialog" aria-label="Confirm stopping run">
    <p>
      <strong>Stop this run?</strong>
      {run.workMode === 'factory_managed'
        ? ' Software Factory aborts any active local Copilot SDK session, stops scheduling further passes, and leaves any opened pull request untouched.'
        : ' Software Factory posts no further requests to Copilot, waits for any active session to finish, and leaves the pull request open.'}
    </p>
    <div class="inline-actions">
      <button type="button" onclick={() => { confirming = null; }} disabled={busy}>Cancel</button>
      <button type="button" class="danger-solid" onclick={onConfirmStop} disabled={busy || !currentDetail || !detail.actions.stop.available}>Stop run</button>
    </div>
  </div>
{/if}

{#if notice}<p class="sheet notice" role="status">{notice}</p>{/if}
{#if problem}<p class="sheet notice" role="alert">{problem}</p>{/if}
{#if comparisonChange && currentDetail && detail.pull}
  <div class="sheet notice">
    {comparisonChange}
    {#if livePull}<button type="button" onclick={onReviewFiles}>Review updated files</button>
    {:else}Refresh the run before reviewing files.{/if}
  </div>
{/if}

<ol class="sheet station-strip" aria-label="Run stages">
  {#each stations as station (station.id)}
    <li class="station" data-state={station.state}>
      <div class="station-head">
        <span class="dot" aria-hidden="true"></span>
        <span class="station-name">{station.label}</span>
      </div>
      <span class="station-fact muted" data-numeric>{station.fact}</span>
    </li>
  {/each}
</ol>

<style>
  .run-header { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-3) var(--space-5); }
  .title-block { display: grid; gap: var(--space-1); min-inline-size: 0; flex: 1 1 490px; }
  .title-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
  h1 { margin: 0; font-size: var(--text-title); font-weight: 680; line-height: 1.25; letter-spacing: -0.02em; }
  .mono-num { color: var(--muted); font-weight: 600; }
  .meta-line, .pr-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; font-size: var(--text-label); }
  .header-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .ext-icon { inline-size: 13px; block-size: 13px; }
  .mono { font: var(--text-label)/1.4 var(--mono); }
  .inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .pr-warn { margin: 0; font-size: var(--text-label); color: var(--slate-ink); }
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
    padding: var(--space-2) var(--space-3);
    border-inline-start: 1px solid var(--line);
  }
  .station:first-child { border-inline-start: 0; }
  .station[data-state='decision'] { background: var(--amber-fill); }
  .station[data-state='active'] { background: var(--blue-fill); }
  .station-head { display: flex; align-items: center; gap: var(--space-2); font-weight: 650; }
  .dot { inline-size: 8px; block-size: 8px; border-radius: 99px; border: 1.5px solid var(--slate-mark); flex: none; }
  .station[data-state='done'] .dot { border-color: var(--green-mark); background: var(--green-mark); }
  .station[data-state='active'] .dot { border-color: var(--blue-mark); background: var(--blue-mark); }
  .station[data-state='failed'] .dot { border-color: var(--red-mark); background: var(--red-mark); }
  .station[data-state='failed'] .station-name { color: var(--red-ink); }
  .station[data-state='decision'] .dot { border-color: var(--amber-mark); background: var(--amber-mark); }
  .station[data-state='decision'] .station-name { color: var(--amber-ink); }
  .station[data-state='active'] .station-name { color: var(--blue-ink); }
  .station-fact { font-size: var(--text-label); }
  @media (max-width: 900px) {
    .station-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .station:nth-child(odd) { border-inline-start: 0; }
    .station:nth-child(n + 3) { border-block-start: 1px solid var(--line); }
  }
</style>
