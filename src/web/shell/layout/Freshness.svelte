<script lang="ts">
  import { exactUtc } from '../ui/when.js';
  import { clock } from '../ui/clock.svelte.js';
  import { freshnessLabel, type Freshness } from './freshness.js';

  const { freshness }: { freshness: Freshness | null } = $props();
</script>

{#if freshness}
  {@const shown = freshnessLabel(freshness, clock.now)}
  <p class="freshness">
    <span class="mark" class:stale={freshness.kind === 'stale'} class:unavailable={freshness.kind === 'unavailable'} aria-hidden="true"></span>
    {#if shown.time && shown.iso}
      <span class="full">{shown.lead}</span>
      <span class="compact" title={exactUtc(shown.iso)}>{shown.lead.split(' ')[0]}</span>
      <time datetime={shown.iso} title={exactUtc(shown.iso)}>{shown.time}</time>
    {:else}
      <span>{shown.lead}</span>
    {/if}
  </p>
{/if}

<style>
  .freshness { display: inline-flex; align-items: center; gap: var(--space-2); margin: 0; color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.4; white-space: nowrap; }
  .mark { flex: none; inline-size: 8px; block-size: 8px; border-radius: 50%; background: var(--green-mark); }
  .mark.stale { background: transparent; border: 1.5px solid var(--slate-mark); animation: none; }
  .mark.unavailable { background: var(--red-mark); animation: none; }
  .compact { display: none; }
  @media (max-width: 640px) {
    .full, time { display: none; }
    .compact { display: inline; }
  }
</style>
