<script lang="ts">
  import { DEFAULT_DIFF_MAX_CHARS, DEFAULT_DIFF_MAX_LINES } from '../../../../shared/core/constants.js';
  import type { JobExecutionDto } from '../../../../shared/slices/jobs/schemas.js';
  import LineChanges from '../../../shell/ui/LineChanges.svelte';
  import { formatDuration, formatRunCredits, outcomeLabel } from '../model.js';

  const { pinned, latest }: { pinned: JobExecutionDto; latest: JobExecutionDto } = $props();
  const output = (run: JobExecutionDto) => [run.summary, run.output?.reportMarkdown].filter(Boolean).join('\n\n');
  const before = $derived(output(pinned)), after = $derived(output(latest));
  const tooLong = (text: string) => text.length > DEFAULT_DIFF_MAX_CHARS || text.split('\n').length > DEFAULT_DIFF_MAX_LINES;
</script>

<section aria-label="Execution comparison">
  <div class="readings">
    {#each [pinned, latest] as run, index}
      <div>
        <strong>{index ? 'Compared' : 'Pinned'} · Execution #{run.number}</strong>
        <p>Instructions v{run.version} · {outcomeLabel(run.outcome)} · {formatDuration(run.durationSec)} · {formatRunCredits(run)}</p>
        {#if run.inputSnapshot}
          <p>Input: {run.inputSnapshot.targetBranch} · <code>{run.inputSnapshot.instructionsDigest.slice(0, 8)}</code></p>
          <p>{run.inputSnapshot.contextSummary}</p>
        {:else}
          <p class="muted">Input snapshot unavailable.</p>
        {/if}
        {#if run.output?.truncated}<p>Report truncated. Only the saved portion is compared.</p>
        {:else if !run.output?.reportMarkdown}<p class="muted">No saved report.</p>{/if}
      </div>
    {/each}
  </div>
  <strong>Output changes</strong>
  {#if !before || !after}
    <p>Output unavailable for one or both executions.</p>
  {:else if tooLong(before) || tooLong(after)}
    <p>Output too large to compare here. Inspect the executions separately.</p>
  {:else}
    <LineChanges {before} {after} label="Summary and report changes" />
  {/if}
</section>

<style>
  section { min-inline-size: 0; overflow-wrap: anywhere; }
  .readings { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr)); gap: var(--space-3); }
  .readings > div { padding-block: var(--space-2); border-block-end: 1px solid var(--line); }
  p { margin-block: var(--space-1); }
  section > strong { display: block; margin-block: var(--space-2); }
</style>
