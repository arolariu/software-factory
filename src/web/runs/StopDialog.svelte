<script lang="ts">
  import type { ApiDto } from '../../shared/api/schemas.js';

  type Disposition = NonNullable<ApiDto<'stopRun'>['disposition']>;
  let { open = $bindable(false), count = 1, hasPull = true, draft = false, merged = false, closed = false, onconfirm }:
    { open?: boolean; count?: number; hasPull?: boolean; draft?: boolean; merged?: boolean; closed?: boolean; onconfirm: (disposition: Disposition | null) => void } = $props();

  const uid = $props.id();
  let dialog: HTMLDialogElement;
  let cancelButton: HTMLButtonElement;
  let previousFocus: HTMLElement | null = null;
  let selection = $state<Disposition | null>(null);
  const canConfirm = $derived(!hasPull || (selection !== null
    && (merged ? selection === 'draft' : !(selection === 'draft' && (closed || draft)))));

  $effect(() => {
    if (open) {
      void draft;
      void merged;
      void closed;
      void hasPull;
      selection = null;
    }
  });

  $effect(() => {
    if (open && !dialog.open) {
      selection = null;
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
      cancelButton.focus();
    } else if (!open && dialog.open) {
      dialog.close();
      if (previousFocus?.isConnected) previousFocus.focus();
      previousFocus = null;
    }
  });

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!canConfirm) return;
    const chosen = hasPull ? selection : null;
    open = false;
    dialog.close();
    if (previousFocus?.isConnected) previousFocus.focus();
    previousFocus = null;
    onconfirm(chosen);
  }

  function trapFocus(event: KeyboardEvent) {
    if (event.key !== 'Tab') return;
    const controls = [...dialog.querySelectorAll<HTMLElement>('input:not(:disabled), button:not(:disabled)')];
    const first = dialog.querySelector<HTMLElement>('input[type="radio"]:checked:not(:disabled)') ?? controls[0];
    const last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }
</script>

<dialog bind:this={dialog} aria-labelledby={`${uid}-title`} aria-describedby={`${uid}-description`}
  oncancel={(event) => { event.preventDefault(); open = false; }}
  onkeydown={trapFocus}
  onclick={(event) => { if (event.target === dialog) open = false; }}>
  <form onsubmit={submit}>
    <h2 id={`${uid}-title`}>{count === 1 ? 'Stop this run?' : `Stop ${count} runs?`}</h2>
    <p id={`${uid}-description`}>Software Factory posts no further requests to Copilot. Sessions already running on GitHub finish on their own.</p>
    {#if hasPull}<fieldset>
      <legend>Choose what happens to {count === 1 ? 'the pull request' : 'associated pull requests'}</legend>
      {#if merged}
        <p>This pull request is merged and will not be changed.</p>
        <label><input type="radio" name={`${uid}-disposition`} value="draft" bind:group={selection} /> Leave the merged pull request unchanged</label>
      {:else}
        <label class="destructive"><input type="radio" name={`${uid}-disposition`} value="abandon" bind:group={selection} /> Abandon: close the pull request and delete its remote branch</label>
        <label><input type="radio" name={`${uid}-disposition`} value="draft" bind:group={selection} disabled={closed || draft} /> Mark as draft: leave the branch {closed ? '(pull request is closed)' : draft ? '(already draft; no change needed)' : ''}</label>
        <label><input type="radio" name={`${uid}-disposition`} value="close" bind:group={selection} /> Close only: leave the branch</label>
      {/if}
    </fieldset>
    {#if count > 1}<p>The selection applies to every selected run with a pull request. Runs without one need no cleanup.</p>{/if}
    {:else}<p>No associated pull request needs cleanup.</p>{/if}
    <div class="actions">
      <button type="button" bind:this={cancelButton} onclick={() => { open = false; }}>Cancel</button>
      <button type="submit" class="danger-solid" disabled={!canConfirm}>Stop {count === 1 ? 'run' : 'runs'}</button>
    </div>
  </form>
</dialog>

<style>
  dialog { inline-size: min(520px, calc(100vw - 32px)); max-block-size: 85vh; padding: 0; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); color: var(--ink); }
  dialog::backdrop { background: color-mix(in srgb, var(--ink) 18%, transparent); }
  form { padding: var(--space-5); }
  h2 { margin: 0; font-size: var(--text-section); }
  fieldset { display: grid; gap: var(--space-3); border: 0; padding: 0; margin: var(--space-4) 0; }
  legend { font-weight: 700; margin-block-end: var(--space-2); }
  label { display: flex; gap: var(--space-2); align-items: baseline; }
  .destructive { font-weight: 700; }
  .actions { display: flex; justify-content: flex-end; gap: var(--space-2); }
</style>
