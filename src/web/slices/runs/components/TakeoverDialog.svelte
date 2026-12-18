<script lang="ts">
  import type { CopilotAccountsDto } from '../../../../shared/slices/identity/schemas.js';
  import type { RunDetailDto, TakeoverPreviewDto, TakeoverRunDto } from '../../../../shared/slices/runs/schemas.js';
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
  let dialog: HTMLDialogElement;
  let accountSelect = $state<HTMLSelectElement>();
  let preview = $state<TakeoverPreview | null>(null);
  let accounts = $state<CopilotAccount[]>([]);
  let selectedAccountId = $state('');
  let clearGuidance = $state(false);
  let previousStopped = $state(false);
  let loading = $state(false);
  let submitting = $state(false);
  let loadError = $state('');
  let submitError = $state('');
  let previousFocus: HTMLElement | null = null;
  let loadSerial = 0;
  let pendingAttempt: {
    requestId: string;
    expectedEpoch: number;
    expectedBlobSha: string;
    copilotAccountId: string;
    clearGuidance: boolean;
    intent: 'resume' | 'stop';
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
    if (open) {
      if (!dialog.open) {
        previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        dialog.showModal();
        void load();
      }
      if (!loading && !loadError && connectedAccounts.length > 0) accountSelect?.focus();
    } else if (dialog.open) {
      dialog.close();
      if (previousFocus?.isConnected) previousFocus.focus();
      previousFocus = null;
    }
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
    previousStopped = false;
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

  async function confirmTakeover(intent: 'resume' | 'stop') {
    if (!preview || loading || submitting || (preview.local && !previousStopped) ||
      (intent === 'resume' ? !selectedAccountId : !preview.local)) return;
    const local = preview.local && { confirmed: true as const, artifactHead: preview.local.artifactHead,
      targetSha: preview.local.targetSha, runSha: preview.local.runSha };
    submitting = true;
    submitError = '';
    const canReuse = pendingAttempt
      && pendingAttempt.intent === intent
      && pendingAttempt.expectedEpoch === preview.epoch
      && pendingAttempt.expectedBlobSha === preview.snapshotBlobSha
      && pendingAttempt.copilotAccountId === selectedAccountId
      && pendingAttempt.clearGuidance === clearGuidance;
    const attempt = canReuse
      ? pendingAttempt!
      : {
        requestId: crypto.randomUUID(),
        intent,
        expectedEpoch: preview.epoch,
        expectedBlobSha: preview.snapshotBlobSha,
        copilotAccountId: selectedAccountId,
        clearGuidance,
        uncertain: false,
      };
    pendingAttempt = attempt;
    const fields = { requestId: attempt.requestId, expectedEpoch: attempt.expectedEpoch,
      expectedBlobSha: attempt.expectedBlobSha, clearGuidance: attempt.clearGuidance };
    const input: TakeoverRunDto = intent === 'stop' && local
      ? { ...fields, intent, local }
      : { ...fields, intent, copilotAccountId: attempt.copilotAccountId, ...(local && { local }) };
    try {
      const detail = await trackAction('ui.action.run.takeover', {
        'ui.component': 'TakeoverDialog',
        'run.id': runId,
      }, (ctx) => takeoverRun(runId, input, lifetime, ctx));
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

<dialog bind:this={dialog} aria-labelledby={`${fieldId}-heading`}
  oncancel={(event) => { event.preventDefault(); close(); }}
  onclick={(event) => { if (event.target === dialog) close(); }}>
  <div class="head">
    <h2 id={`${fieldId}-heading`}>{preview?.local ? 'Recover or retire a local run' : 'Take over run on this device'}</h2>
    <p class="muted">Review ownership, provenance, models, and saved instructions before claiming this run.</p>
  </div>
  <div class="body">
    {#if loading}
      <p class="muted" role="status">Loading takeover preview…</p>
    {:else if loadError}
      <p class="notice warn" role="alert">{loadError}</p>
    {:else if preview}
      {#if preview.local}
        {@const local = preview.local}
        <div class="banner info">
          <strong>Issue #{local.issueKey} · {local.planRevision ? `Plan v${local.planRevision}` : 'No plan yet'}</strong>
          <p>Last checkpoint: {formatSnapshotTime(preview.lastSnapshotAt)}. This Git history is unsigned.
            {preview.liveDeviceWarning ? 'The previous factory recently published an update.' : ''}</p>
          <p>Target <code>{local.targetRef}</code> at <code>{local.targetSha.slice(0, 8)}</code>.
            Run <code>{local.runRef}</code> {local.runSha ? `at ${local.runSha.slice(0, 8)}` : 'not checked out from a published ref'}.</p>
          <p>Tracker <code>{local.artifactHead.slice(0, 8)}</code> · Checkpoint <code>{preview.snapshotBlobSha.slice(0, 8)}</code></p>
          {#if local.pendingEffects}<p>Previously uncertain writes verified in Git: {local.pendingEffects}.</p>{/if}
        </div>
      {:else if preview.liveDeviceWarning}
        <div class="banner warn" role="alert">
          <strong>Recent activity warning:</strong>
          <span>{` ${preview.ownerDeviceName ?? 'Another device'} published a run update within the last 5 minutes (${formatSnapshotTime(preview.lastSnapshotAt)}) and may still be actively driving this run. Taking over will cause that device to step down on its next check.`}</span>
        </div>
      {:else}
        <div class="banner info" role="note">
          <span>{`Last synced snapshot from ${preview.ownerDeviceName ?? 'Another device'} was ${formatSnapshotTime(preview.lastSnapshotAt)}. That device may still be online if the run has been waiting without state changes — taking over will cause it to step down on its next check.`}</span>
        </div>
      {/if}

      {#if !preview.local && !preview.provenanceVerified}
        <div class="banner danger" role="alert">
          <strong>Unverified snapshot provenance:</strong>
          <span>{` ${provenanceMessage(preview.provenanceReason)}`}</span>
        </div>
      {/if}

      {#if preview.local}
        <p>Recover pauses at the verified checkpoint for your next action. Retire stops this attempt and keeps the branches.
          Neither action stops another copy or reuses an old session.</p>
      {:else if preview.workMode === 'factory_managed'}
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
        <p class="banner warn" role="alert">{preview.local ? 'Link Copilot to recover this run. You can retire it without Copilot.'
          : 'Connect a Copilot account in Settings before taking over this run.'}</p>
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

      {#if preview.local}
        <label class="checkbox-row">
          <input type="checkbox" bind:checked={previousStopped} disabled={submitting} />
          <span>I have stopped the previous factory and reviewed these refs and instructions.</span>
        </label>
      {/if}
      {#if submitError}
        <p class="banner danger" role="alert">{submitError}</p>
      {/if}
    {/if}
  </div>
  <div class="actions">
    <button type="button" onclick={close} disabled={submitting}>Cancel</button>
    {#if preview?.local}
      <button type="button" class="danger-action" disabled={submitting || !previousStopped}
        onclick={() => void confirmTakeover('stop')}>Retire attempt</button>
    {/if}
    <button
      type="button"
      class="primary"
      disabled={loading || submitting || !preview || !selectedAccountId || (!!preview.local && !previousStopped)}
      onclick={() => void confirmTakeover('resume')}
    >
      {submitting ? 'Taking over…' : preview?.local ? 'Recover run' : 'Take over run'}
    </button>
  </div>
</dialog>

<style>
  dialog { inline-size: min(620px, calc(100vw - 16px)); max-block-size: calc(100vh - 24px); padding: 0; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); color: var(--ink); box-shadow: 0 12px 32px color-mix(in srgb, var(--ink) 20%, transparent); }
  dialog::backdrop { background: color-mix(in srgb, var(--ink) 18%, transparent); }
  .head { display: grid; gap: var(--space-1); padding: var(--space-4) var(--space-5); border-block-end: 1px solid var(--line); }
  h2, h3, p { margin: 0; }
  h2 { font-size: var(--text-section); }
  h3 { font-size: var(--text-label); font-weight: 600; }
  .body { display: grid; gap: var(--space-3); padding: var(--space-4) var(--space-5); overflow-y: auto; max-block-size: calc(100vh - 180px); }
  .banner { padding: var(--space-2) var(--space-3); border-radius: var(--radius); border: 1px solid var(--line); font-size: var(--text-meta); }
  .banner.warn { background: color-mix(in srgb, var(--warning, #b45309) 12%, var(--surface)); border-color: color-mix(in srgb, var(--warning, #b45309) 40%, var(--line)); }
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
  .actions { display: flex; justify-content: flex-end; gap: var(--space-2); padding: var(--space-3) var(--space-5) var(--space-4); border-block-start: 1px solid var(--line); }
</style>
