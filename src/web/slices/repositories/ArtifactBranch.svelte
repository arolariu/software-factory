<script lang="ts">
  import type { ArtifactBranchReasonCode, ArtifactBranchState } from '../../../shared/slices/artifacts/manifest.js';
  import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
  import { ARTIFACT_BRANCH_FAMILIES, ARTIFACT_BRANCH_REASON_TEXT, ARTIFACT_BRANCH_STATE_LABELS } from '../settings/constants.js';
  import type { ArtifactBranchAction } from './types.js';

  const { connection, busy, run }: {
    connection: ConnectionItemDto;
    busy: boolean;
    run: (action: ArtifactBranchAction) => void;
  } = $props();
  const branch = $derived(connection.artifactBranch);
  const state = $derived(branch?.state as ArtifactBranchState | undefined);
  const reason = $derived(branch?.reasonCode as ArtifactBranchReasonCode | undefined);
  const initialize = $derived(!branch || state === 'unavailable' || state === 'pending' ||
    (state === 'drifted' && reason === 'BRANCH_DELETED'));
  const recheck = $derived(state === 'ready' || state === 'provisioning' || state === 'needs_recovery' || state === 'drifted');
  const pending = $derived(branch?.pendingMetadataCount ?? 0);
</script>

<div class="row" role="status">
  <h2>Artifact branch</h2>
  {#if branch?.branchName}<code>{branch.branchName}</code>{/if}
  <span class="status" data-family={state ? ARTIFACT_BRANCH_FAMILIES[state] : 'waiting'}>
    {state ? ARTIFACT_BRANCH_STATE_LABELS[state] : 'Not initialized'}
  </span>
  {#if pending > 0}
    <span class="status" data-family="waiting" data-numeric>{`${pending} metadata ${pending === 1 ? 'update' : 'updates'} pending`}</span>
  {/if}
</div>
{#if reason}
  <p class="muted">{ARTIFACT_BRANCH_REASON_TEXT[reason]}</p>
{:else if !branch}
  <p class="muted">Artifact branch has not been initialized yet.</p>
{/if}
{#if connection.provider === 'github'}
  <div class="row actions">
    {#if initialize}
      <button type="button" disabled={busy} aria-label={`Initialize artifact branch for ${connection.name}`}
        onclick={() => run('initialize')}>Initialize</button>
    {/if}
    {#if state === 'drifted' && reason === 'EXTERNAL_COMMITS_DETECTED'}
      <a class="control-link" href="/jobs" aria-label={`Review drift for ${connection.name} in Jobs`}>Review drift</a>
    {/if}
    {#if recheck}
      <button type="button" disabled={busy} aria-label={`Recheck artifact branch for ${connection.name}`}
        onclick={() => run('recheck')}>Recheck</button>
    {/if}
  </div>
{/if}

<style>
  .row { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-3); }
  h2 { margin: 0; font-size: var(--text-section); }
  code { font-family: var(--mono); overflow-wrap: anywhere; }
  p { margin: var(--space-3) 0 0; max-inline-size: 72ch; }
  .actions { margin-block-start: var(--space-4); }
</style>
