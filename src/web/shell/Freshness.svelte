<script lang="ts">
  import { exactUtc } from '../format/when.js';
  import { freshnessLabel, type Freshness } from './freshness.js';

  const { freshness }: { freshness: Freshness | null } = $props();
  const shown = $derived(freshness ? freshnessLabel(freshness, Date.now()) : null);
</script>

{#if freshness && shown}
  <p class="freshness">
    <span class="mark" class:stale={freshness.kind === 'stale'} class:unavailable={freshness.kind === 'unavailable'} aria-hidden="true"></span>
    <span>{shown.lead}</span>
    {#if shown.time && shown.iso}
      <time datetime={shown.iso} title={exactUtc(shown.iso)}>{shown.time}</time>
    {/if}
  </p>
{/if}

<style>
  .freshness { display: inline-flex; align-items: center; gap: var(--space-2); margin: 0; color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.4; white-space: nowrap; }
  .mark { flex: none; inline-size: 8px; block-size: 8px; border-radius: 50%; background: var(--green-mark); color: var(--green-mark); animation: sf-pulse 2.4s ease-in-out infinite; }
  .mark.stale { background: transparent; border: 1.5px solid var(--slate-mark); animation: none; }
  .mark.unavailable { background: var(--red-mark); animation: none; }
  @media (prefers-reduced-motion: reduce) { .mark { animation: none; } }
</style>
