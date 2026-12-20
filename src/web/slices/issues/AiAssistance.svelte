<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import { clock } from '../../shell/ui/clock.svelte.js';
  import { AI_SLOW_SECONDS, COMPOSER_PROMPT_MAX_LENGTH } from './constants.js';
  import CharacterCount from './components/CharacterCount.svelte';

  interface Props {
    mode: 'whole' | 'field';
    prompt?: string;
    context?: { title?: string; body?: string; labels?: string[]; assignees?: string[]; issueKey?: string };
    options?: readonly string[];
    field?: string;
    busy?: boolean;
    disabled?: boolean;
    canGenerate?: boolean;
    error?: string;
    note?: string;
    canUndo?: boolean;
    onGenerate: (signal?: AbortSignal, context?: Props['context']) => unknown | Promise<unknown>;
    onResult?: (result: unknown) => void;
    onUndo?: () => void;
    onBusyChange?: (busy: boolean) => void;
  }

  let {
    mode, prompt = $bindable(''), context, options, field = '', busy = false, disabled = false, canGenerate = true,
    error = '', note = '', canUndo = false, onGenerate, onResult, onUndo, onBusyChange,
  }: Props = $props();
  const uid = $props.id();
  let localBusy = $state(false);
  let started = $state(0), resultNote = $state('');
  let trigger = $state<HTMLButtonElement>();
  const elapsed = $derived(mode === 'whole' && localBusy ? Math.max(0, Math.floor((clock.now - started) / 1000)) : 0);
  let localError = $state('');
  let controller: AbortController | undefined;
  let generation = 0;

  function abortGeneration() {
    generation++;
    controller?.abort();
    controller = undefined;
    localBusy = false;
    onBusyChange?.(false);
  }

  function cancel() {
    void trackAction('ui.action.draft.abort', {
      'ui.component': 'AiAssistance',
      'operation.name': field || mode,
    }, () => {
      abortGeneration();
      if (mode === 'whole') {
        resultNote = 'Canceled in this editor. Late results will be ignored.';
        void tick().then(() => trigger?.focus());
      }
    });
  }

  async function generate() {
    if (mode === 'whole') {
      if (localBusy || busy || disabled) return;
      const ticket = ++generation;
      controller = new AbortController();
      started = Date.now();
      resultNote = '';
      localBusy = true;
      try {
        const result = await onGenerate(controller.signal, context);
        if (ticket === generation && !controller.signal.aborted && result !== undefined) {
          resultNote = 'Draft ready for review.';
          onResult?.(result);
        }
      } finally {
        if (ticket === generation) {
          controller = undefined;
          localBusy = false;
        }
      }
      return;
    }
    if (localBusy || disabled) return;
    const ticket = ++generation;
    controller = new AbortController();
    localBusy = true;
    localError = '';
    onBusyChange?.(true);
    try {
      const result = await onGenerate(controller.signal, context);
      if (options && (!Array.isArray(result) || result.some((value) => typeof value !== 'string' || !options.includes(value)))) {
        throw new Error('Invalid choice');
      }
      if (ticket === generation && !controller.signal.aborted) onResult?.(result);
    } catch {
      if (ticket === generation) localError = `Could not generate ${field}. Try again.`;
    } finally {
      if (ticket === generation) {
        localBusy = false;
        controller = undefined;
        onBusyChange?.(false);
      }
    }
  }

  onMount(() => () => { if (controller) abortGeneration(); });
</script>

{#if mode === 'whole'}
  {#if error}<p class="notice" role="alert">{error}</p>{/if}
  {#if note}<p class="notice" role="status">{note}</p>{/if}
  <div class="ai-assist">
    <label for={`${uid}-prompt`}>
      Idea or enhancement prompt <span class="muted">(optional — used by Copilot to generate or refine the work item)</span>
    </label>
    <textarea id={`${uid}-prompt`} rows="2" maxlength={COMPOSER_PROMPT_MAX_LENGTH} bind:value={prompt}
      placeholder="e.g. Add webhook retry backoff with dead-letter visibility and clear acceptance checks…"
      disabled={busy || disabled}></textarea>
    <CharacterCount value={prompt} limit={COMPOSER_PROMPT_MAX_LENGTH} />
    <div class="ai-assist-bar">
      <button type="button" bind:this={trigger} class="ai-btn" onclick={() => void generate()} disabled={busy || disabled || !canGenerate} aria-busy={busy}>
        {#if busy}
          {field === 'generate' ? 'Generating draft…' : 'Enhancing with AI…'}
        {:else}
          {field === 'generate' ? 'Generate with AI' : 'Enhance with AI'}
        {/if}
      </button>
      {#if localBusy}<button type="button" onclick={cancel}>Cancel generation</button>{/if}
      {#if canUndo}<button type="button" class="quiet-action" onclick={onUndo} disabled={busy || disabled}>Undo AI edit</button>{/if}
      <span class="ai-hint muted">Structured into Summary, Context, Requirements, and Acceptance criteria.</span>
    </div>
  </div>
  <div class="draft-progress">
    <span role="status" aria-live="polite">{localBusy
      ? elapsed >= AI_SLOW_SECONDS ? 'Drafting is taking longer than usual.' : 'Generating draft…'
      : note || error ? '' : resultNote}</span>
    {#if localBusy}
      <span data-numeric>{elapsed}s elapsed</span>
      <progress aria-label="AI drafting"></progress>
    {/if}
  </div>
{:else}
  <div class="field-assist">
    <button type="button" onclick={() => void generate()} disabled={disabled || localBusy} aria-busy={localBusy}>
      {localBusy ? `Generating ${field}…` : localError ? `Retry ${field}` : `Generate ${field} with AI`}
    </button>
    {#if localBusy}<button type="button" onclick={cancel}>{`Cancel ${field} generation`}</button>{/if}
    {#if canUndo}<button type="button" onclick={onUndo} disabled={disabled || localBusy}>{`Undo ${field} AI edit`}</button>{/if}
    {#if localError}<span role="alert">{localError}</span>{/if}
  </div>
{/if}

<style>
  .ai-assist { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid color-mix(in srgb, var(--action) 30%, var(--line)); border-radius: var(--radius); background: color-mix(in srgb, var(--selection) 45%, var(--surface)); }
  label { display: grid; gap: var(--space-1); font-size: var(--text-label); font-weight: 600; color: var(--muted); }
  textarea { inline-size: 100%; padding: var(--space-2) var(--space-3); border: 1px solid var(--stroke); border-radius: var(--radius); font: inherit; color: var(--ink); }
  .ai-assist-bar, .field-assist { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .ai-btn { border-color: var(--action); background: var(--surface); color: var(--action-hover); transition: background-color var(--motion), border-color var(--motion); }
  .ai-btn:hover:not(:disabled) { background: var(--selection); border-color: var(--action-hover); }
  .ai-hint, .field-assist { font-size: var(--text-label); font-weight: 400; }
  .draft-progress { display: grid; gap: var(--space-1); font-weight: 400; }
  .draft-progress progress { inline-size: 100%; accent-color: var(--action); }
  @media (prefers-reduced-motion: reduce) {
    .draft-progress progress { position: absolute; clip-path: inset(50%); inline-size: 1px; }
  }
</style>
