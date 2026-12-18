<script module lang="ts">
  /** The ticket lives only in the open pairing panel, never in navigation or preferences. */
  export interface ActivePairing {
    pairingId: string;
    ticket: string;
    expiresAt: number;
    expired: boolean;
  }
</script>

<script lang="ts">
  import CopyButton from '../../shell/ui/CopyButton.svelte';
  import { tabKeys } from '../../shell/ui/keys.js';

  const { pairing, nowMs, ready, busy, onCancel, onRenew }: {
    pairing: ActivePairing; nowMs: number; ready: boolean; busy: boolean; onCancel: () => void; onRenew: () => void;
  } = $props();
  const uid = $props.id();
  const modes = ['POSIX (Linux / macOS)', 'PowerShell (Windows)', 'Local UI'] as const;
  let mode = $state(0);
  let copyError = $state(false);
  const command = $derived(mode === 0
    ? `printf '%s\\n' '${pairing.ticket.replaceAll("'", "'\\''")}' | factory-runner pair --ticket-stdin`
    : mode === 1 ? `'${pairing.ticket.replaceAll("'", "''")}' | factory-runner pair --ticket-stdin`
      : 'factory-runner ui');

  function countdown(ms: number) {
    const seconds = Math.ceil(Math.max(0, ms) / 1000);
    return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  }
</script>

<section class="pairing-panel" aria-labelledby={`${uid}-title`}>
  <div class="panel-head">
    <h2 id={`${uid}-title`}>Pair a new runner</h2>
    <span class="chip" data-numeric>{pairing.expired ? 'Expired' : `expires in ${countdown(pairing.expiresAt - nowMs)}`}</span>
    <button type="button" disabled={busy} onclick={onCancel}>Cancel</button>
  </div>
  {#if pairing.expired}
    <p role="alert">This pairing ticket expired.{ready ? '' : ' Wait for a ready gateway before starting again.'}</p>
    <div><button class="primary" type="button" disabled={!ready || busy} onclick={onRenew}>Generate new pairing ticket</button></div>
  {:else}
    <h3>Step 1: Pair factory-runner</h3>
    <div class="proof-tabs" role="tablist" aria-label="Pairing method" use:tabKeys={(index) => (mode = index)}>
      {#each modes as label, index}
        <button role="tab" type="button" id={`${uid}-${index}`} aria-selected={mode === index}
          aria-controls={`${uid}-instructions`} tabindex={mode === index ? 0 : -1}
          onclick={() => (mode = index)}>{label}</button>
      {/each}
    </div>
    <div class="instructions" role="tabpanel" id={`${uid}-instructions`} aria-labelledby={`${uid}-${mode}`}>
      <p>Shown once. Keep the ticket private and use it only on your compute host.</p>
      <div class="copy-row">
        <code>{pairing.ticket}</code>
        <CopyButton label="Copy ticket" copiedLabel="Copied ticket" text={() => { copyError = false; return pairing.ticket; }}
          onError={() => (copyError = true)} />
      </div>
      <p class="muted">{mode === 2 ? 'Start the local UI and paste the ticket into the pairing form.'
        : 'Run this command on the host. It uses standard input, but shell history can retain the ticket. Use Local UI to avoid this.'}</p>
      <div class="copy-row">
        <code>{command}</code>
        {#key mode}
          <CopyButton label="Copy command" copiedLabel="Copied command" text={() => { copyError = false; return command; }}
            onError={() => (copyError = true)} />
        {/key}
      </div>
      {#if copyError}<p role="alert">Could not copy to clipboard. Copy the text manually.</p>{/if}
    </div>
    <p class="muted" role="status">Waiting for runner to connect…</p>
    <h3>Step 2: Authorize Runner Copilot grant</h3>
    <p class="muted">Once the runner connects, approve its separate device code on GitHub.</p>
  {/if}
</section>

<style>
  .pairing-panel, .instructions { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); }
  .pairing-panel { padding: var(--space-4); background: var(--quiet); border-block: 1px solid var(--line); }
  .panel-head, .copy-row { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-3); align-items: center; }
  .panel-head button { margin-inline-start: auto; }
  h2, h3, p { margin: 0; }
  h2 { font-size: var(--text-section); }
  h3 { margin-block-start: var(--space-2); font-size: var(--text-roomy); }
  code {
    flex: 1 1 20rem; min-inline-size: 0; padding: var(--space-2) var(--space-3); overflow-wrap: anywhere;
    border: 1px solid var(--stroke); border-radius: var(--radius); background: var(--surface);
    font: var(--text-label)/1.5 var(--mono); user-select: all; white-space: pre-wrap;
  }
</style>
