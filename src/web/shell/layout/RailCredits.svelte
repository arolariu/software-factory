<script lang="ts">
  import { railCreditsDisplay, railCreditsResetTooltip, type CopilotCredits } from './rail-credits.js';
  import PopoverCard from '../ui/PopoverCard.svelte';
  import { tooltip } from '../ui/tooltip.svelte.js';
  import { formatAiCreditsUsdEstimate } from '../ui/units.js';

  const { balance = null, loading = false, insightsHref = '/insights' }: {
    balance?: CopilotCredits | null; loading?: boolean; insightsHref?: string;
  } = $props();
  const display = $derived(railCreditsDisplay(balance, loading));
  const resetTooltip = $derived(railCreditsResetTooltip(balance?.resetsAt ?? null));
</script>

<small class="credits" aria-live="polite">
  {#if display.kind === 'progress' || display.kind === 'text'}
    <PopoverCard label={display.text}>
      <strong>Copilot balance</strong>
      <span data-numeric>{display.text}</span>
      {#if display.kind === 'progress'}
        <span data-numeric>{Math.max(0, display.limit - display.used)} remaining</span>
      {/if}
      {#if resetTooltip}<span>{resetTooltip}</span>{/if}
      <span>Estimated value of 1 AI credit: {formatAiCreditsUsdEstimate(1)} USD</span>
      <a href={insightsHref}>Open Insights</a>
    </PopoverCard>
  {:else}
    <span class="value" class:placeholder={display.kind === 'loading'}>{display.text}</span>
  {/if}
  {#if display.kind === 'progress'}
    <span class="track-wrap">
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <span class="track" role="progressbar" aria-label="AI credits used"
        tabindex={resetTooltip ? 0 : undefined}
        {@attach tooltip(resetTooltip)}
        aria-valuemin="0" aria-valuemax="100" aria-valuenow={display.percentage}
        aria-valuetext={`${display.used} of ${display.limit} AI credits used`}>
        <span class="fill" style:inline-size={`${display.percentage}%`}></span>
      </span>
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
  .track-wrap { position: relative; display: block; padding-block: 4px; margin-block: -4px; }
  .track { display: block; overflow: hidden; inline-size: 100%; block-size: 5px; border-radius: var(--radius); background: var(--line); }
  .track:focus-visible { outline: 2px solid var(--action); outline-offset: 2px; }
  .fill { display: block; block-size: 100%; border-radius: inherit; background: var(--action); }
</style>
