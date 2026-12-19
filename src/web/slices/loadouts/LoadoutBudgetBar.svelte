<script module lang="ts">
  export interface ToolBudget {
    required: number;
    optional: number;
    unresolved: number;
    servers: { name: string; count: number }[];
  }
</script>

<script lang="ts">
  import { TOOL_WARNING_THRESHOLD as threshold } from '../../../shared/slices/loadouts/constants.js';
  import GlossaryTerm from '../../shell/ui/GlossaryTerm.svelte';

  const { budget, unsaved }: { budget: ToolBudget; unsaved: boolean } = $props();
  const count = $derived(budget.required + budget.optional + budget.unresolved);
  const segments = Array.from({ length: threshold }, (_, i) => i);
  const over = $derived(count > threshold);
</script>

<div class="meter" class:over>
  <strong>Tool budget</strong>
  <div class="segments" role="meter" aria-label="Selected tools" aria-valuemin="0" aria-valuemax={threshold}
    aria-valuenow={Math.min(count, threshold)} aria-valuetext={`${count} / ${threshold} tools`}>
    {#each segments as segment (segment)}
      <span class="segment" class:filled={segment < count}></span>
    {/each}
  </div>
  <span class="count" data-numeric><strong>{count === 1 ? '1 tool' : `${count} tools`}</strong> / {threshold}</span>
  <div class="breakdown" data-numeric>
    {unsaved ? 'Draft' : 'Saved'}: {budget.required} required · {budget.optional} optional · {budget.unresolved} unresolved
    {#if budget.servers.length}
      <div>Top servers: {budget.servers.map(({ name, count }) => `${name}: ${count}`).join(' · ')}</div>
    {/if}
  </div>
  {#if over}
    <p>Consider reducing this role to {threshold} tools or fewer, including required tools.</p>
  {/if}
</div>
<p class="muted"><GlossaryTerm term="loadout" /> files mount read-only at <code>/loadout/plugin</code> and
  <code>/loadout/skills</code> on BYOC runs only.</p>

<style>
  .meter {
    display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3);
    padding: 6px 10px; background: var(--canvas); border-block: 1px solid var(--line); font-size: var(--text-label);
  }
  .segments { display: grid; flex: 1 1 12rem; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 2px; block-size: 8px; }
  .segment { background: var(--line); }
  .segment.filled { background: var(--action); }
  .count { font-family: var(--mono); }
  .breakdown { flex-basis: 100%; overflow-wrap: anywhere; }
  .over { border-color: var(--stroke); }
  p { margin: 0; padding: 6px 10px; font-size: var(--text-label); overflow-wrap: anywhere; }
  .over p { flex-basis: 100%; padding: 0; font-weight: 600; }
</style>
