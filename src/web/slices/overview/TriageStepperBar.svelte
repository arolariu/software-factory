<script lang="ts">
  import type { PulseRunItem } from '../../shell/shell-pulse.svelte.js';

  const { queue, currentRunId }: {
    queue: readonly Pick<PulseRunItem, 'decisionLabel' | 'runId' | 'workItemKey' | 'repoName' | 'href'>[];
    currentRunId?: string | null | undefined;
  } = $props();
  const decisions = $derived.by(() => {
    const seen = new Set<string>();
    return queue.filter((entry) => {
      if (!entry.decisionLabel || seen.has(entry.runId)) return false;
      seen.add(entry.runId);
      return true;
    });
  });
  const position = $derived(decisions.findIndex((entry) => entry.runId === currentRunId));
  const next = $derived(decisions[position + 1] ?? decisions[0]);
</script>

{#if next && next.runId !== currentRunId}
  <div class="triage" data-numeric>
    {#if position >= 0}<span>Decision {position + 1} of {decisions.length}</span>{/if}
    <a href={next.href}>Next decision: {next.repoName} #{next.workItemKey}</a>
  </div>
{/if}

<style>
  .triage { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-size: var(--text-label); overflow-wrap: anywhere; }
  span { color: var(--muted); }
</style>
