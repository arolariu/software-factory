<script lang="ts">
  import { railCreditsDisplay, type CopilotCredits } from './rail-credits.js';

  const { balance = null, loading = false }: { balance?: CopilotCredits | null; loading?: boolean } = $props();
  const display = $derived(railCreditsDisplay(balance, loading));
</script>

<small class="credits" aria-live="polite">
  <span class="value" class:placeholder={display.kind === 'loading'}>{display.text}</span>
  {#if display.kind === 'progress'}
    <span class="track" role="progressbar" aria-label="AI credits used"
      aria-valuemin="0" aria-valuemax="100" aria-valuenow={display.percentage}
      aria-valuetext={`${display.used} of ${display.limit} AI credits used`}>
      <span class="fill" style:inline-size={`${display.percentage}%`}></span>
    </span>
  {/if}
</small>

<style>
  .credits {
    display: grid;
    align-content: center;
    gap: var(--space-1);
    min-block-size: 32px;
    min-inline-size: 0;
    color: var(--muted);
    font: var(--text-label)/1.3 var(--mono);
  }
  .value { min-inline-size: 0; overflow-wrap: anywhere; }
  .placeholder { color: color-mix(in srgb, var(--muted) 72%, var(--rail)); }
  .track { display: block; overflow: hidden; inline-size: 100%; block-size: 5px; border-radius: var(--radius); background: var(--line); }
  .fill { display: block; block-size: 100%; border-radius: inherit; background: var(--action); }
</style>
