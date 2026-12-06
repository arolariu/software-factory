<script lang="ts">
  import type { ApiDto } from '../../shared/api/schemas.js';
  import { customRunLaunch, readRunOptions, type RunLaunch } from '../runs/run-api.js';

  let { open = $bindable(false), connectionId, lifetime, onConfirm }: {
    open?: boolean; connectionId: string; lifetime: AbortSignal; onConfirm: (launch: RunLaunch) => void;
  } = $props();

  const fieldId = $props.id();
  let dialog: HTMLDialogElement;
  let modelSelect = $state<HTMLSelectElement>();
  let options = $state<ApiDto<'runOptions'>>();
  let model = $state('');
  let instructions = $state('');
  let loading = $state(false);
  let error = $state('');
  let previousFocus: HTMLElement | null = null;
  let loadSerial = 0;

  const models = $derived.by(() => {
    const defaults = options?.defaults;
    return defaults ? options!.models.items.filter((item) => item.workModes.includes(defaults.workMode)) : [];
  });
  const launch = $derived(options ? customRunLaunch(options, model, instructions) : undefined);

  $effect(() => {
    if (open) {
      if (!dialog.open) {
        previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        dialog.showModal();
        void load();
      }
      if (!loading && !error && models.length > 0) modelSelect?.focus();
    } else if (dialog.open) {
      dialog.close();
      if (previousFocus?.isConnected) previousFocus.focus();
      previousFocus = null;
    }
  });

  async function load() {
    const serial = ++loadSerial;
    loading = true;
    error = '';
    options = undefined;
    try {
      const loaded = await readRunOptions(connectionId, null, lifetime);
      if (serial !== loadSerial || !open) return;
      options = loaded;
      const defaultModel = loaded.defaults?.planner.model;
      model = loaded.models.items.some((item) => item.id === defaultModel && loaded.defaults &&
        item.workModes.includes(loaded.defaults.workMode))
        ? defaultModel!
        : loaded.models.items.find((item) => loaded.defaults && item.workModes.includes(loaded.defaults.workMode))?.id ?? '';
    } catch {
      if (serial === loadSerial && open) error = 'Could not load run options. Try again.';
    } finally {
      if (serial === loadSerial) loading = false;
    }
  }

  function close() {
    loadSerial++;
    open = false;
  }

  function confirm() {
    if (!launch || loading) return;
    open = false;
    onConfirm(launch);
  }
</script>

<dialog bind:this={dialog} aria-labelledby={`${fieldId}-heading`}
  oncancel={(event) => { event.preventDefault(); close(); }}
  onclick={(event) => { if (event.target === dialog) close(); }}>
  <div class="head">
    <h2 id={`${fieldId}-heading`}>Custom agentic run</h2>
    <p class="muted">Choose a planner model and optional guidance for this run.</p>
  </div>
  <div class="body">
    {#if loading}
      <p class="muted" role="status">Loading run options…</p>
    {:else if error}
      <p class="notice" role="alert">{error}</p>
    {:else if options}
      {#if !options.start.available || !options.defaults}
        <p class="notice" role="alert">Runs are not available for this repository right now.</p>
      {:else if models.length === 0}
        <p class="notice" role="alert">No models are available for this run.</p>
      {:else}
        <label for={`${fieldId}-model`}>Model</label>
        <select bind:this={modelSelect} id={`${fieldId}-model`} bind:value={model}>
          {#each models as choice (choice.id)}
            <option value={choice.id}>{choice.name}</option>
          {/each}
        </select>
        <label for={`${fieldId}-instructions`}>Custom instructions (optional)</label>
        <textarea id={`${fieldId}-instructions`} rows="6" maxlength="4000" bind:value={instructions}
          placeholder="Prefer a small implementation, preserve a public API, or add focused tests…"></textarea>
      {/if}
    {/if}
  </div>
  <div class="actions">
    <button type="button" onclick={close}>Cancel</button>
    <button type="button" class="primary" disabled={!launch || loading} onclick={confirm}>Create work item and start run</button>
  </div>
</dialog>

<style>
  dialog { inline-size: min(560px, calc(100vw - 16px)); padding: 0; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); color: var(--ink); box-shadow: 0 12px 32px color-mix(in srgb, var(--ink) 20%, transparent); }
  dialog::backdrop { background: color-mix(in srgb, var(--ink) 18%, transparent); }
  .head { display: grid; gap: var(--space-1); padding: var(--space-4) var(--space-5); border-block-end: 1px solid var(--line); }
  h2, p { margin: 0; }
  h2 { font-size: var(--text-section); }
  .body { display: grid; gap: var(--space-2); padding: var(--space-4) var(--space-5); }
  label { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  textarea { resize: vertical; padding: var(--space-2) var(--space-3); border: 1px solid var(--stroke); border-radius: var(--radius); color: var(--ink); font: inherit; }
  .actions { display: flex; justify-content: flex-end; gap: var(--space-2); padding: var(--space-3) var(--space-5) var(--space-4); }
</style>
