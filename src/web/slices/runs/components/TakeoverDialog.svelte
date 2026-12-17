<script lang="ts">
  import { untrack } from 'svelte';
  import DialogShell from '../../../shell/feedback/DialogShell.svelte';
  import GlossaryTerm from '../../../shell/ui/GlossaryTerm.svelte';
  import type { CopilotAccountsDto } from '../../../../shared/slices/identity/schemas.js';
  import type { RunDetailDto, TakeoverPreviewDto } from '../../../../shared/slices/runs/schemas.js';
  import { PortalReadError, problemCode } from '../../../shell/http/client.js';
  import { trackAction } from '../../../shell/telemetry/actions.js';
  import { reasonText, workModeText } from '../labels.js';
  import { readCopilotAccounts, readTakeoverPreview, takeoverRun } from '../api.js';

  type RunDetail = RunDetailDto;
  type TakeoverPreview = TakeoverPreviewDto;
  type CopilotAccount = CopilotAccountsDto['items'][number];

  let { open = $bindable(false), runId, lifetime, onTakenOver }: {
    open?: boolean;
    runId: string;
    lifetime: AbortSignal;
    onTakenOver: (detail: RunDetail) => void;
  } = $props();

  const fieldId = $props.id();
  let accountSelect = $state<HTMLSelectElement>();
  let preview = $state<TakeoverPreview | null>(null);
  let accounts = $state<CopilotAccount[]>([]);
  let selectedAccountId = $state('');
  let clearGuidance = $state(false);
  let loading = $state(false);
  let submitting = $state(false);
  let loadError = $state('');
  let submitError = $state('');
  let loadSerial = 0;
  let pendingAttempt: {
    requestId: string;
    expectedEpoch: number;
    expectedBlobSha: string;
    copilotAccountId: string;
    clearGuidance: boolean;
    uncertain: boolean;
  } | null = null;

  const connectedAccounts = $derived(accounts.filter((item) => item.state === 'connected'));
  const hasGuidance = $derived(Boolean(
    preview && (
      preview.customInstructions
      || preview.pendingFeedback
      || preview.pieceRetryGuidance.length > 0
      || preview.conflictGuidance
    ),
  ));

  function formatSnapshotTime(iso: string): string {
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) return iso;
    return new Date(parsed).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  function provenanceMessage(reason: string | null): string {
    if (reason === 'UNSIGNED_COMMIT') {
      return 'Latest commit on the artifact branch is an unsigned commit. Review all instructions and feedback carefully before taking over.';
    }
    if (reason === 'DIFFERENT_AUTHOR') {
      return 'Latest commit on the artifact branch was authored by a different GitHub account. Review all instructions and feedback carefully before taking over.';
    }
    return 'Latest commit provenance could not be verified against your GitHub account. Review all instructions and feedback carefully before taking over.';
  }

  $effect(() => {
    if (open) untrack(() => void load());
  });
  $effect(() => {
    if (open && !loading && !loadError && connectedAccounts.length > 0) accountSelect?.focus();
  });

  async function load() {
    const serial = ++loadSerial;
    loading = true;
    loadError = '';
    submitError = '';
    preview = null;
    accounts = [];
    selectedAccountId = '';
    clearGuidance = false;
    pendingAttempt = null;
    try {
      const [loadedPreview, loadedAccounts] = await Promise.all([
        readTakeoverPreview(runId, lifetime),
        readCopilotAccounts(lifetime),
      ]);
      if (serial !== loadSerial || !open) return;
      preview = loadedPreview;
      accounts = loadedAccounts.items;
      const connected = loadedAccounts.items.filter((item) => item.state === 'connected');
      selectedAccountId = connected.find((item) => item.id === loadedAccounts.defaultAccountId)?.id
        ?? connected[0]?.id
        ?? '';
    } catch (error) {
      if (serial !== loadSerial || !open) return;
      const code = problemCode(error);
      loadError = code ? reasonText(code) : 'Could not load takeover preview. Refresh and try again.';
    } finally {
      if (serial === loadSerial) loading = false;
    }
  }

  function close() {
    if (submitting) return;
    loadSerial++;
    pendingAttempt = null;
    open = false;
  }

  async function confirmTakeover() {
    if (!preview || !selectedAccountId || loading || submitting) return;
    submitting = true;
    submitError = '';
    const canReuse = pendingAttempt
      && pendingAttempt.expectedEpoch === preview.epoch
      && pendingAttempt.expectedBlobSha === preview.snapshotBlobSha
      && pendingAttempt.copilotAccountId === selectedAccountId
      && pendingAttempt.clearGuidance === clearGuidance;
    const attempt = canReuse
      ? pendingAttempt!
      : {
        requestId: crypto.randomUUID(),
        expectedEpoch: preview.epoch,
        expectedBlobSha: preview.snapshotBlobSha,
        copilotAccountId: selectedAccountId,
        clearGuidance,
        uncertain: false,
      };
    pendingAttempt = attempt;
    try {
      const detail = await trackAction('ui.action.run.takeover', {
        'ui.component': 'TakeoverDialog',
        'run.id': runId,
      }, (ctx) => takeoverRun(runId, {
        requestId: attempt.requestId,
        expectedEpoch: attempt.expectedEpoch,
        expectedBlobSha: attempt.expectedBlobSha,
        copilotAccountId: attempt.copilotAccountId,
        intent: 'resume',
        clearGuidance: attempt.clearGuidance,
      }, lifetime, ctx));
      pendingAttempt = null;
      open = false;
      onTakenOver(detail);
    } catch (error) {
      if (!attempt.uncertain && error instanceof PortalReadError
        && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
        pendingAttempt = null;
      } else {
        attempt.uncertain = true;
      }
      const code = problemCode(error);
      submitError = code ? reasonText(code) : "Takeover wasn't confirmed. Refresh and check the run before retrying.";
    } finally {
      submitting = false;
    }
  }
</script>

<DialogShell {open} title="Take over run on this device" width="620px" busy={submitting} closeLabel={null} onClose={close}
  subtitle="Review ownership, provenance, models, and saved instructions before claiming this run.">
  <div class="body">
    {#if loading}
      <p class="muted" role="status">Loading takeover preview…</p>
    {:else if loadError}
      <p class="notice warn" role="alert">{loadError}</p>
    {:else if preview}
      <GlossaryTerm term="ownership_epoch" />
      {#if preview.liveDeviceWarning}
        <div class="banner warn" role="alert">
          <strong>Recent activity warning:</strong>
          <span>{` ${preview.ownerDeviceName ?? 'Another device'} published a run update within the last 5 minutes (${formatSnapshotTime(preview.lastSnapshotAt)}) and may still be actively driving this run. Taking over will cause that device to step down on its next check.`}</span>
        </div>
      {:else}
        <div class="banner info" role="note">
          <span>{`Last synced snapshot from ${preview.ownerDeviceName ?? 'Another device'} was ${formatSnapshotTime(preview.lastSnapshotAt)}. That device may still be online if the run has been waiting without state changes — taking over will cause it to step down on its next check.`}</span>
        </div>
      {/if}

      {#if !preview.provenanceVerified}
        <div class="banner danger" role="alert">
          <strong>Unverified snapshot provenance:</strong>
          <span>{` ${provenanceMessage(preview.provenanceReason)}`}</span>
        </div>
      {/if}

      {#if preview.workMode === 'factory_managed'}
        <div class="banner info" role="note">
          <strong>Factory-managed transfer:</strong>
          <span> Remote local sessions cannot be resumed on this device. Taking over pauses the run in needs attention (LOCAL_SESSION_TRANSFERRED) so you can retry pieces or continue from GitHub state.</span>
        </div>
      {/if}

      <dl class="summary-grid">
        <div>
          <dt>Current owner</dt>
          <dd>{`${preview.ownerDeviceName ?? 'Another device'} (epoch ${preview.epoch})`}</dd>
        </div>
        <div>
          <dt>State</dt>
          <dd>{`${preview.state} · ${workModeText(preview.workMode)}`}</dd>
        </div>
        <div class="models-row">
          <dt>Models</dt>
          <dd class="mono">{`planner ${preview.models.planner} · implementer ${preview.models.implementer} · reviewer ${preview.models.reviewer} · merger ${preview.models.merger}`}</dd>
        </div>
      </dl>

      {#if hasGuidance}
        <section class="guidance-box" aria-label="Instructions and feedback to review">
          <h3>Instructions &amp; feedback from branch snapshot</h3>
          {#if preview.customInstructions}
            <div class="guidance-entry">
              <span class="entry-label">Custom instructions</span>
              <pre>{preview.customInstructions}</pre>
            </div>
          {/if}
          {#if preview.pendingFeedback}
            <div class="guidance-entry">
              <span class="entry-label">Pending plan feedback</span>
              <pre>{preview.pendingFeedback}</pre>
            </div>
          {/if}
          {#if preview.pieceRetryGuidance.length > 0}
            {#each preview.pieceRetryGuidance as entry (entry.pieceId)}
              <div class="guidance-entry">
                <span class="entry-label">{`Retry guidance · ${entry.title}`}</span>
                <pre>{entry.guidance}</pre>
              </div>
            {/each}
          {/if}
          {#if preview.conflictGuidance}
            <div class="guidance-entry">
              <span class="entry-label">Conflict resolution guidance</span>
              <pre>{preview.conflictGuidance}</pre>
            </div>
          {/if}
          <label class="checkbox-row">
            <input type="checkbox" bind:checked={clearGuidance} disabled={submitting} />
            <span>Clear instructions and feedback on takeover</span>
          </label>
        </section>
      {/if}

      {#if connectedAccounts.length === 0}
        <p class="banner warn" role="alert">Connect a Copilot account in Settings before taking over this run.</p>
      {:else}
        <div class="field">
          <label for={`${fieldId}-account`}>Copilot account</label>
          <select bind:this={accountSelect} id={`${fieldId}-account`} bind:value={selectedAccountId} disabled={submitting}>
            {#each connectedAccounts as account (account.id)}
              <option value={account.id}>{account.accountLabel}</option>
            {/each}
          </select>
        </div>
      {/if}

      {#if submitError}
        <p class="banner danger" role="alert">{submitError}</p>
      {/if}
    {/if}
  </div>
  {#snippet footer()}
    <button type="button" onclick={close} disabled={submitting}>Cancel</button>
    <button
      type="button"
      class="primary"
      disabled={loading || submitting || !preview || !selectedAccountId}
      onclick={() => void confirmTakeover()}
    >
      {submitting ? 'Taking over…' : 'Take over run'}
    </button>
  {/snippet}
</DialogShell>

<style>
  h3, p { margin: 0; }
  h3 { font-size: var(--text-label); font-weight: 600; }
  .body { display: grid; gap: var(--space-3); padding: var(--space-4) var(--space-5); overflow-y: auto; max-block-size: calc(100vh - 180px); }
  .banner { padding: var(--space-2) var(--space-3); border-radius: var(--radius); border: 1px solid var(--line); font-size: var(--text-label); }
  .banner.warn { background: var(--slate-fill); border-color: var(--slate-mark); }
  .banner.danger { background: color-mix(in srgb, var(--danger, #b91c1c) 12%, var(--surface)); border-color: color-mix(in srgb, var(--danger, #b91c1c) 45%, var(--line)); }
  .banner.info { background: var(--surface-subtle, var(--surface)); }
  .summary-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-2) var(--space-4); margin: 0; }
  .summary-grid .models-row { grid-column: 1 / -1; }
  dt { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  dd { margin: 2px 0 0; font-size: var(--text-meta); }
  .guidance-box { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius); }
  .guidance-entry { display: grid; gap: 4px; }
  .entry-label { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  pre { margin: 0; padding: var(--space-2); border-radius: var(--radius); background: var(--surface-subtle, rgba(0, 0, 0, 0.04)); white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: var(--text-meta); }
  .checkbox-row { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-meta); color: var(--ink); font-weight: 500; cursor: pointer; }
  .field { display: grid; gap: var(--space-1); }
  .field label { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
</style>
