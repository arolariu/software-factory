<script lang="ts">
  import { safeMarkdown } from '../../../shell/ui/markdown.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import {
    externalRefLinks,
    formatDuration,
    formatRunCredits,
    formatShortDate,
    outcomeLabel,
    runTileTone,
    runtimeLabels,
    type JobExecution,
    type ScheduledJob,
  } from '../model.js';

  const { job, execution }: { job: ScheduledJob; execution: JobExecution } = $props();
  const input = $derived(execution.inputSnapshot);
  const links = $derived(externalRefLinks(execution.externalRef));
  const version = $derived(job.versions.find((item) => item.version === execution.version));
</script>

<div class="evidence" data-numeric>
  <div class="facts">
    <strong>{`Execution #${execution.number}`}</strong>
    <StatusChip status={{ family: runTileTone(execution.outcome), label: outcomeLabel(execution.outcome) }} />
    <span>{`${formatShortDate(execution.startedAt)} · ${formatDuration(execution.durationSec)}`}</span>
    <span>{`${runtimeLabels[execution.runtime]} · ${execution.model || 'Auto'} · ${formatRunCredits(execution)}`}</span>
    <span>{`${execution.trigger} · v${execution.version}`}</span>
    {#each links as link (link.url)}
      <a href={link.url} target="_blank" rel="noopener noreferrer">{link.label}</a>
    {/each}
  </div>
  {#if execution.errorDetail}<p class="notice" role="alert">{execution.errorDetail}</p>{/if}
  <div class="io">
    <div>
      <strong>Input</strong>
      {#if input}
        <p class="mono" title={input.instructionsDigest}>{`${input.targetBranch} · ${input.instructionsDigest.slice(0, 8)}`}</p>
        <p>{input.contextSummary}</p>
      {:else}<p class="muted">Input snapshot unavailable.</p>{/if}
      {#if version}
        <details><summary>{`Instructions v${execution.version}`}</summary><pre>{version.instructions}</pre></details>
      {/if}
    </div>
    <div>
      <strong>Output</strong>
      <p>{execution.summary}</p>
      {#if execution.output?.reportMarkdown}
        <div class="report">{@html safeMarkdown(execution.output.reportMarkdown)}</div>
        {#if execution.output.truncated}<p class="muted">Report output was truncated to fit branch size limits.</p>{/if}
      {/if}
    </div>
  </div>
</div>

<style>
  .evidence { display: grid; gap: var(--space-3); min-inline-size: 0; container-type: inline-size; overflow-wrap: anywhere; }
  .facts { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; font-size: var(--text-label); color: var(--muted); }
  strong { font-size: var(--text-body); color: var(--ink); }
  .io { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); }
  .io > div { min-inline-size: 0; padding: var(--space-3); border: 1px solid var(--line); background: var(--surface); }
  summary { cursor: pointer; font-size: var(--text-label); color: var(--link); }
  p { margin: var(--space-1) 0; font-size: var(--text-body); }
  pre, .mono { font: var(--text-label)/1.5 var(--mono); white-space: pre-wrap; }
  .report { overflow: auto; font-size: var(--text-roomy); }
  @container (min-width: 550px) { .io { grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr); } }
</style>
