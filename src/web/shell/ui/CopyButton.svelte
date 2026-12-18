<script lang="ts">
  import { onDestroy } from 'svelte';
  import { COPY_FEEDBACK_MS } from '../constants.js';
  import { useShell } from '../context.js';
  import { copyText } from './clipboard.js';
  import { icons } from './icons.js';

  const { text, label = 'Copy', copiedLabel = 'Copied', ariaLabel, quiet = false, onError }: {
    text: string | (() => string); label?: string; copiedLabel?: string; ariaLabel?: string;
    quiet?: boolean; onError?: () => void;
  } = $props();
  const shell = useShell();
  const failure = 'Could not copy to clipboard. Copy the text manually.';
  let copied = $state(false);
  let failedInDialog = $state(false);
  let timer: ReturnType<typeof setTimeout>;
  let request = 0;
  onDestroy(() => { request++; clearTimeout(timer); });

  async function copy(button: HTMLButtonElement) {
    const current = ++request;
    failedInDialog = false;
    const ok = await copyText(typeof text === 'function' ? text() : text);
    if (current !== request) return;
    clearTimeout(timer);
    copied = ok;
    if (ok) timer = setTimeout(() => { copied = false; }, COPY_FEEDBACK_MS);
    else if (onError) onError();
    else if (button.closest('dialog:modal')) failedInDialog = true;
    else shell.notifyToast({ kind: 'error', message: failure });
  }
</script>

<button type="button" class:quiet-action={quiet} class:copied onclick={(event) => copy(event.currentTarget)}
  aria-label={copied ? copiedLabel : ariaLabel}>
  <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round">
    <path d={copied ? icons.check : icons.copy} />
  </svg>
  <span aria-live="polite">{copied ? copiedLabel : label}</span>
</button>
{#if failedInDialog}<span role="alert">{failure}</span>{/if}

<style>
  button { display: inline-flex; align-items: center; gap: var(--space-1); overflow-wrap: anywhere; }
  svg { flex: none; inline-size: 15px; block-size: 15px; }
  .copied { color: var(--green-ink); }
  [role="alert"] { color: var(--danger); font-size: var(--text-label); overflow-wrap: anywhere; }
</style>
