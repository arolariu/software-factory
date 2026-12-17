<script lang="ts">
  import { railCreditsDisplay, railCreditsResetTooltip, type CopilotCredits } from './rail-credits.js';

  const { balance = null, loading = false }: { balance?: CopilotCredits | null; loading?: boolean } = $props();
  const uid = $props.id();
  const display = $derived(railCreditsDisplay(balance, loading));
  const resetTooltip = $derived(railCreditsResetTooltip(balance?.resetsAt ?? null));
  let tooltipDismissed = $state(false);
</script>

<svelte:window onkeydown={(event) => { if (event.key === 'Escape') tooltipDismissed = true; }} />

<small class="credits" aria-live="polite">
  <span class="value" class:placeholder={display.kind === 'loading'}>{display.text}</span>
  {#if display.kind === 'progress'}
    <span class="track-wrap" data-dismissed={tooltipDismissed}>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <span class="track" role="progressbar" aria-label="AI credits used"
        tabindex={resetTooltip ? 0 : undefined}
        aria-describedby={resetTooltip ? `${uid}-reset` : undefined}
        aria-valuemin="0" aria-valuemax="100" aria-valuenow={display.percentage}
        aria-valuetext={`${display.used} of ${display.limit} AI credits used`}
        onmouseenter={() => { tooltipDismissed = false; }}
        onfocus={() => { tooltipDismissed = false; }}>
        <span class="fill" style:inline-size={`${display.percentage}%`}></span>
      </span>
      {#if resetTooltip}
        <span class="reset-tooltip" id={`${uid}-reset`} role="tooltip">{resetTooltip}</span>
      {/if}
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
  .reset-tooltip {
    position: absolute;
    z-index: 4;
    inset-block-end: 100%;
    inset-inline-start: 0;
    visibility: hidden;
    inline-size: max-content;
    max-inline-size: 100%;
    padding: var(--space-1) var(--space-2);
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    background: var(--ink);
    color: var(--surface);
    font: var(--text-label)/1.3 var(--font-ui);
    opacity: 0;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .track-wrap[data-dismissed='false']:hover .reset-tooltip,
  .track-wrap[data-dismissed='false']:focus-within .reset-tooltip { visibility: visible; opacity: 1; }
</style>
