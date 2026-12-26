<script lang="ts">
  import type { Snippet } from 'svelte';
  import { icons } from './icons.js';

  const { variant = 'neutral', title, message, children, details, actionLabel, onAction, dismissLabel = 'Dismiss', onDismiss }: {
    variant?: 'neutral' | 'status' | 'alert' | 'decision'; title?: string; message?: string;
    children?: Snippet; details?: string; actionLabel?: string; onAction?: () => void; dismissLabel?: string; onDismiss?: () => void;
  } = $props();
</script>

<div class="notice" data-variant={variant} role={variant === 'alert' ? 'alert' : 'status'}>
  <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
    <path d={variant === 'alert' ? icons.alert : icons.information} />
  </svg>
  <div class="copy">
    {#if title}<strong>{title}</strong>{/if}
    {#if message}<p>{message}</p>{/if}
    {@render children?.()}
    {#if details}<details><summary>Details</summary>{details}</details>{/if}
  </div>
  {#if actionLabel && onAction}<button type="button" onclick={onAction}>{actionLabel}</button>{/if}
  {#if onDismiss}<button class="quiet-action" type="button" onclick={onDismiss}>{dismissLabel}</button>{/if}
</div>

<style>
  .notice { display: flex; flex-wrap: wrap; gap: var(--space-3); align-items: center; }
  .notice[data-variant='neutral'] { color: var(--ink); background: var(--quiet); border-color: var(--line); }
  .notice[data-variant='decision'] { color: var(--amber-ink); background: var(--amber-fill); border-color: var(--amber-mark); }
  svg { inline-size: 16px; block-size: 16px; }
  .copy { flex: 1 1 25ch; overflow-wrap: anywhere; min-inline-size: 0; }
  p { margin: 0; text-wrap: pretty; }
  details { white-space: pre-line; }
  summary { cursor: pointer; }
</style>
