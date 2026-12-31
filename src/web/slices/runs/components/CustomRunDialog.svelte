<script lang="ts">
  import { untrack } from 'svelte';
  import { useShell } from '../../../shell/context.js';
  import DialogShell from '../../../shell/feedback/DialogShell.svelte';
  import { accessProblem } from '../../../shell/http/client.js';
  import { submitKey, submitKeyLabel } from '../../../shell/ui/keys.js';
  import { disabledReason } from '../../../shell/ui/tooltip.svelte.js';
  import type { RunOptionsDto } from '../../../../shared/slices/runs/schemas.js';
  import { WORK_MODE_LABELS } from '../constants.js';
  import { prerequisiteHref, reasonText } from '../labels.js';
  import { customRunLaunch, isWorkMode, launchFacts, readRunOptions, type RunLaunch } from '../api.js';

  type WorkMode = keyof RunOptionsDto['workModes'];

  let { open = $bindable(false), connectionId, lifetime, onConfirm }: {
    open?: boolean; connectionId: string; lifetime: AbortSignal; onConfirm: (launch: RunLaunch) => void;
  } = $props();

  const shell = useShell();
  const fieldId = $props.id();
  const modes = [
    ['github_managed', `${WORK_MODE_LABELS.github_managed} (@copilot)`],
    ['factory_managed', `${WORK_MODE_LABELS.factory_managed} (local SDK)`],
  ] as const;
  const capabilities = {
    github_managed: 'Cloud compute on GitHub.',
    factory_managed: 'Local workspace on the factory host.',
  };
  let modelSelect = $state<HTMLSelectElement>();
  let options = $state<RunOptionsDto>();
  // Undefined allows an initial default. Null waits for an explicit choice after access recovery.
  let workMode = $state<WorkMode | null>();
  let model = $state('');
  let instructions = $state('');
  $effect(() => shell.guardLeave?.(() => open && !!instructions.trim()));
  let loading = $state(false);
  let error = $state<'expired' | 'read'>();
  let loadSerial = 0;
  let request: AbortController | undefined;

  const availableModes = $derived(
    modes.filter(([mode]) => options?.workModes[mode]?.available === true),
  );
  const modeAvailable = $derived(availableModes.some(([mode]) => mode === workMode));
  const models = $derived.by(() => {
    const mode = workMode;
    return options?.defaults && mode ? options.models.items.filter((item) => item.workModes.includes(mode)) : [];
  });
  const launch = $derived(options && workMode
    ? customRunLaunch(options, model, instructions, workMode)
    : undefined);

  function pickModel(loaded: RunOptionsDto, mode: WorkMode): string {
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
    const subject = connectionId;
    if (open) untrack(() => void load(subject));
    return () => { request?.abort(); loadSerial++; };
  });
  $effect(() => {
    if (open && !loading && !error && modelSelect) modelSelect.focus();
  });

  const availableMode = (loaded: RunOptionsDto, mode: string | undefined): mode is WorkMode =>
    isWorkMode(mode) && loaded.workModes[mode]?.available === true;

  async function load(subject: string, refresh = false) {
    request?.abort();
    request = new AbortController();
    const signal = AbortSignal.any([lifetime, request.signal]);
    const serial = ++loadSerial;
    loading = true;
    const expired = refresh && error === 'expired';
    error = undefined;
    options = undefined;
    if (!refresh) workMode = undefined;
    try {
      if (expired) {
        workMode = null;
        await shell.checkAccess(subject, 'expired');
        signal.throwIfAborted();
      }
      const loaded = await readRunOptions(subject, refresh ? { refresh: '1' } : {}, signal);
      if (serial !== loadSerial || !open || signal.aborted || subject !== connectionId) return;
      options = loaded;
      if (workMode === null) return;
      // Keep an existing choice on reload. A different host needs an explicit selection.
      if (workMode) {
        if (availableMode(loaded, workMode)) selectMode(workMode);
        return;
      }
      const defaultMode = loaded.defaults?.workMode;
      workMode = availableMode(loaded, defaultMode)
        ? defaultMode
        : availableModes[0]?.[0];
      model = workMode ? pickModel(loaded, workMode) : '';
    } catch (failure) {
      if (serial === loadSerial && open && !signal.aborted) error = accessProblem(failure) === 'ACCESS_UNVERIFIED' ? 'expired' : 'read';
    } finally {
      if (serial === loadSerial) loading = false;
    }
  }

  function close() {
    request?.abort();
    loadSerial++;
    open = false;
  }

  function confirm() {
    if (!open || !launch || loading || lifetime.aborted) return;
    const confirmed = launch;
    open = false;
    onConfirm(confirmed);
  }
</script>

<DialogShell {open} title="Custom agentic run" width="560px" closeLabel={null} onClose={close}
  subtitle="Choose a runtime, model, and optional guidance for this run.">
  <div class="body">
    {#if loading}
      <p class="muted" role="status">Loading run options…</p>
    {:else if error}
      <p class="notice" role="alert">{error === 'expired' ? reasonText('ACCESS_UNVERIFIED') : 'Could not load run options. Try again.'}</p>
      <button type="button" onclick={() => void load(connectionId, true)}>
        {error === 'expired' ? 'Check repository access' : 'Retry loading options'}
      </button>
    {:else if options}
      {#if !options.start.available || !options.defaults}
        <p class="notice" role="alert">Runs are not available for this repository right now.</p>
        {#if !options.start.available}
          {@const fix = prerequisiteHref(options.start.reasonCode, connectionId)}
          <p>{reasonText(options.start.reasonCode)}
            {#if fix}<a href={fix}>{options.start.reasonCode === 'ACCESS_DENIED' ? 'Open Repositories' : 'Open settings'}</a>{/if}
          </p>
        {:else}<p>Choose default models in <a href="/settings#agentic">Agentic Runs settings</a>.</p>{/if}
      {:else}
        {#if availableModes.length > 1 || !modeAvailable}
          <fieldset class="runtime-group">
            <legend>Runtime</legend>
            <div class="modes">
              {#each availableModes as [mode, label] (mode)}
                <label class="mode">
                  <input type="radio" name={`${fieldId}-mode`} checked={workMode === mode}
                    aria-label={label} aria-describedby={`${fieldId}-${mode}`} onchange={() => selectMode(mode)} />
                  <span>{label}<span class="hint" id={`${fieldId}-${mode}`}>{capabilities[mode]}</span></span>
                </label>
              {/each}
            </div>
          </fieldset>
        {:else if workMode}
          <p class="runtime-active"><span class="runtime-label">Runtime</span> <span>{availableModes[0]![1]}</span></p>
          <p class="runtime-note muted">{capabilities[workMode]}</p>
        {/if}
        {#each modes as [mode]}
          {@const availability = options.workModes[mode]}
          {#if availability && !availability.available}
            <p class="runtime-note muted">{`${WORK_MODE_LABELS[mode]} unavailable: ${reasonText(availability.reasonCode)}`}</p>
          {/if}
        {/each}
        {#if !modeAvailable}
          <p class="notice" role="alert">{workMode ? 'The previous runtime is unavailable. ' : ''}Choose a runtime to continue.</p>
        {:else if models.length === 0}
          <p class="notice" role="alert">No models are available for this run.</p>
        {:else}
          <label for={`${fieldId}-model`}>Planner model</label>
          <select bind:this={modelSelect} id={`${fieldId}-model`} bind:value={model}>
            {#each models as choice (choice.id)}
              <option value={choice.id}>{choice.name}</option>
            {/each}
          </select>
          {#if launch}
            <ul aria-label="Launch preview">
              {#each launchFacts(launch, options) as fact (fact.label)}
                <li><strong>{fact.label}:</strong> {fact.value}</li>
              {/each}
            </ul>
          {/if}
          <label for={`${fieldId}-instructions`}>Custom instructions (optional)</label>
          <textarea id={`${fieldId}-instructions`} rows="6" maxlength="4000" bind:value={instructions} onkeydown={(event) => submitKey(event, confirm)}
            placeholder="Prefer a small implementation, preserve a public API, or add focused tests…"></textarea>
        {/if}
      {/if}
      {#if availableModes.length < modes.length || !launch}
        <button type="button" onclick={() => void load(connectionId, true)}>Reload options</button>
      {/if}
    {/if}
  </div>
  {#snippet footer()}
    <kbd>{submitKeyLabel}</kbd>
    <button type="button" onclick={close}>Cancel</button>
    <button type="button" class="primary" disabled={loading}
      {@attach disabledReason(() => !launch ? 'Choose an available runtime and model.' : null)}
      onclick={confirm}>Create work item and start run</button>
  {/snippet}
</DialogShell>

<style>
  p { margin: 0; }
  ul { margin: 0; padding: 0; list-style: none; font-size: var(--text-label); }
  li { padding-block: var(--space-1); border-bottom: 1px solid var(--line); }
  .hint { display: block; color: var(--muted); font-size: var(--text-label); }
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
</style>
