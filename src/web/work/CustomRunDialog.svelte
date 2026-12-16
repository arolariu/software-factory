<script lang="ts">
  import type { ApiDto } from '../../shared/api/schemas.js';
  import { reasonText, workModeLabel } from '../runs/labels.js';
  import { byocRunnerOptionLabel, customRunLaunch, defaultByocRunnerId, readRunOptions, type RunLaunch } from '../runs/run-api.js';

  type WorkMode = keyof ApiDto<'runOptions'>['workModes'];

  let { open = $bindable(false), connectionId, lifetime, onConfirm }: {
    open?: boolean; connectionId: string; lifetime: AbortSignal; onConfirm: (launch: RunLaunch) => void;
  } = $props();

  const fieldId = $props.id();
  const modes = [
    ['github_managed', `${workModeLabel.github_managed} (@copilot)`],
    ['factory_managed', `${workModeLabel.factory_managed} (local SDK)`],
    ['byoc', `${workModeLabel.byoc} (paired runner)`],
  ] as const;
  let dialog: HTMLDialogElement;
  let modelSelect = $state<HTMLSelectElement>();
  let options = $state<ApiDto<'runOptions'>>();
  let workMode = $state<WorkMode>('github_managed');
  let runnerId = $state('');
  let model = $state('');
  let instructions = $state('');
  let loading = $state(false);
  let error = $state('');
  let previousFocus: HTMLElement | null = null;
  let loadSerial = 0;

  const availableModes = $derived(
    modes.filter(([mode]) => options?.workModes[mode]?.available === true),
  );
  const byocRunners = $derived(options?.byocRunners ?? []);
  const byocUnavailableReason = $derived(
    options?.workModes.byoc && !options.workModes.byoc.available
      ? reasonText(options.workModes.byoc.reasonCode)
      : '',
  );
  const models = $derived.by(() =>
    options?.defaults ? options.models.items.filter((item) => item.workModes.includes(workMode)) : [],
  );
  const launch = $derived(options
    ? customRunLaunch(options, model, instructions, workMode, workMode === 'byoc' ? runnerId : undefined)
    : undefined);

  function pickModel(loaded: ApiDto<'runOptions'>, mode: WorkMode): string {
    const defaultModel = loaded.defaults?.planner.model;
    return loaded.models.items.some((item) => item.id === defaultModel && item.workModes.includes(mode))
      ? defaultModel!
      : loaded.models.items.find((item) => item.workModes.includes(mode))?.id ?? '';
  }

  function selectMode(next: WorkMode) {
    workMode = next;
    if (options && !options.models.items.some((item) => item.id === model && item.workModes.includes(next))) {
      model = pickModel(options, next);
    }
  }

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

  const availableMode = (loaded: ApiDto<'runOptions'>, mode: string | undefined): mode is WorkMode =>
    (mode === 'github_managed' || mode === 'factory_managed' || mode === 'byoc')
    && loaded.workModes[mode]?.available === true;

  async function load() {
    const serial = ++loadSerial;
    loading = true;
    error = '';
    options = undefined;
    try {
      const loaded = await readRunOptions(connectionId, null, lifetime);
      if (serial !== loadSerial || !open) return;
      options = loaded;
      const defaultMode = loaded.defaults?.workMode;
      const initialMode: WorkMode = availableMode(loaded, defaultMode)
        ? defaultMode
        : modes.find(([mode]) => availableMode(loaded, mode))?.[0] ?? 'github_managed';
      workMode = initialMode;
      runnerId = defaultByocRunnerId(loaded.byocRunners) ?? '';
      model = pickModel(loaded, initialMode);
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
    const confirmed = launch;
    open = false;
    onConfirm(confirmed);
  }
</script>

<dialog bind:this={dialog} aria-labelledby={`${fieldId}-heading`}
  oncancel={(event) => { event.preventDefault(); close(); }}
  onclick={(event) => { if (event.target === dialog) close(); }}>
  <div class="head">
    <h2 id={`${fieldId}-heading`}>Custom agentic run</h2>
    <p class="muted">Choose a runtime, model, and optional guidance for this run.</p>
  </div>
  <div class="body">
    {#if loading}
      <p class="muted" role="status">Loading run options…</p>
    {:else if error}
      <p class="notice" role="alert">{error}</p>
    {:else if options}
      {#if !options.start.available || !options.defaults}
        <p class="notice" role="alert">Runs are not available for this repository right now.</p>
      {:else}
        {#if availableModes.length > 1}
          <fieldset class="runtime-group">
            <legend>Runtime</legend>
            <div class="modes">
              {#each availableModes as [mode, label] (mode)}
                <label class="mode">
                  <input type="radio" name={`${fieldId}-mode`} checked={workMode === mode}
                    onchange={() => selectMode(mode)} />
                  <span>{label}</span>
                </label>
              {/each}
            </div>
          </fieldset>
        {:else if availableModes.length === 1}
          <p class="runtime-active"><span class="runtime-label">Runtime</span> <span>{availableModes[0]![1]}</span></p>
        {/if}
        {#if byocUnavailableReason}
          <p class="runtime-note muted">{`BYOC unavailable: ${byocUnavailableReason}`}</p>
        {/if}
        {#if workMode === 'byoc'}
          <label for={`${fieldId}-runner`}>BYOC runner</label>
          <select id={`${fieldId}-runner`} bind:value={runnerId}>
            {#each byocRunners as runner (runner.id)}
              <option value={runner.id} disabled={!runner.online || !runner.engineAvailable}>
                {byocRunnerOptionLabel(runner)}
              </option>
            {/each}
          </select>
        {/if}
        {#if models.length === 0}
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
  .body { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); padding: var(--space-4) var(--space-5); overflow-wrap: anywhere; }
  label, legend, .runtime-label { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .runtime-group { min-inline-size: 0; margin: 0; padding: 0; border: 0; }
  legend { padding: 0; margin-block-end: var(--space-1); }
  .modes { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); }
  .mode { display: inline-flex; align-items: center; gap: var(--space-1); color: var(--ink); font-weight: 500; }
  .mode input { min-height: 0; margin: 0; padding: 0; accent-color: var(--action); }
  .runtime-active { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2); font-size: var(--text-label); }
  .runtime-note { font-size: var(--text-label); }
  textarea { resize: vertical; padding: var(--space-2) var(--space-3); border: 1px solid var(--stroke); border-radius: var(--radius); color: var(--ink); font: inherit; }
  .actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); padding: var(--space-3) var(--space-5); border-top: 1px solid var(--line); background: var(--canvas); }
</style>
