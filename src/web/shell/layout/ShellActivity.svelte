<script lang="ts">
  import type { RunPulseDto } from '../../../shared/slices/runs/schemas.js';
  import PopoverCard from '../ui/PopoverCard.svelte';
  import { tooltip } from '../ui/tooltip.svelte.js';
  import { formatAiCreditsUsdEstimate } from '../ui/units.js';

  const { summary, unchecked, insights, creditsLabel, onAttention }: {
    summary: RunPulseDto['summary']; unchecked: number; insights: string;
    creditsLabel: string; onAttention: () => void;
  } = $props();
  const estimate = $derived(formatAiCreditsUsdEstimate(summary.credits.measured));
  const conversion = $derived(estimate === null ? null : `Estimated ≈ ${estimate} USD (1 AI credit = ${formatAiCreditsUsdEstimate(1)})`);
</script>

{#if summary.needsYouRuns > 0}
  <button type="button" class="needs-pill" data-decision={summary.needsYouHasDecision ? 'true' : 'false'} data-numeric onclick={onAttention}>
    {`${unchecked > 0 ? '≥ ' : ''}${summary.needsYouRuns} ${summary.needsYouRuns === 1 ? 'needs you' : 'need you'}`}
  </button>
{/if}
{#if summary.credits.measured !== null || summary.credits.unmeasuredSessions > 0}
  <div class="credits-wrap">
    <a class="credits-pill" href={insights} data-numeric {@attach tooltip(conversion)}>{creditsLabel}<span class="period">{' this week'}</span></a>
    <PopoverCard label="Weekly credit details" iconOnly>
      <strong>{creditsLabel} this week</strong>
      {#if conversion}<span>{conversion}</span>{/if}
      {#if summary.credits.unmeasuredSessions}<span>Unmeasured sessions: {summary.credits.unmeasuredSessions}</span>{/if}
      <a href={insights}>Open Insights</a>
    </PopoverCard>
  </div>
{/if}

<style>
  .needs-pill { min-height: var(--target); padding: 0 var(--space-3); font-size: var(--text-label); font-weight: 650; white-space: nowrap; }
  .needs-pill[data-decision='true'] { border-color: transparent; background: var(--amber-fill); color: var(--amber-ink); }
  .needs-pill[data-decision='true']:hover { background: color-mix(in srgb, var(--amber-fill) 82%, var(--amber-mark) 18%); }
  .credits-wrap { display: inline-flex; align-items: center; color: var(--muted); min-inline-size: 0; }
  .credits-pill { color: inherit; font-size: var(--text-label); font-weight: 600; text-decoration: none; }
  .credits-pill:hover { color: var(--link); text-decoration: underline; }
  @media (max-width: 640px) {
    .period { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  }
</style>
