<script lang="ts">
  import type { PulseRunItem } from '../../../shell/shell-pulse.svelte.js';

  const { queue, currentRunId }: {
    queue: readonly Pick<PulseRunItem, 'decisionLabel' | 'decisionCount' | 'runId' | 'workItemKey' | 'repoName' | 'href'>[];
    currentRunId?: string | null | undefined;
  } = $props();
  const count = $derived(queue.reduce((sum, entry) => sum + (entry.decisionCount ?? Number(!!entry.decisionLabel)), 0));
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

{#if next && (count > 1 || next.runId !== currentRunId)}
  <div class="triage" data-numeric>
    {#if count > 1}<span>{count} decisions</span>{/if}
    {#if position >= 0}<span>Run {position + 1} of {decisions.length} with decisions</span>{/if}
    {#if next.runId !== currentRunId}<a href={next.href}>Next decision: {next.repoName} #{next.workItemKey}</a>{/if}
  </div>
{/if}

<style>
  .triage { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-size: var(--text-label); overflow-wrap: anywhere; }
  span { color: var(--muted); }
</style>
