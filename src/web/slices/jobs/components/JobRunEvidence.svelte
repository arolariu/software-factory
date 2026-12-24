<script lang="ts">
  import { tick } from 'svelte';
  import type { JobDto, JobExecutionDto } from '../../../../shared/slices/jobs/schemas.js';
  import MarkdownPreview from '../../../shell/ui/MarkdownPreview.svelte';
  import HighlightText from '../../../shell/ui/HighlightText.svelte';
  import CopyButton from '../../../shell/ui/CopyButton.svelte';
  import { tooltip } from '../../../shell/ui/tooltip.svelte.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import {
    externalRefLinks,
    formatDuration,
    formatRunCredits,
    formatShortDate,
    outcomeLabel,
    runTileTone,
    runtimeLabels,
  } from '../model.js';

  const { job, execution }: { job: JobDto; execution: JobExecutionDto } = $props();
  const input = $derived(execution.inputSnapshot);
  const links = $derived(externalRefLinks(execution.externalRef));
  const version = $derived(job.versions.find((item) => item.version === execution.version));
  const report = $derived(execution.output?.reportMarkdown ?? '');
  const output = $derived([execution.summary, report].filter(Boolean).join('\n\n'));
  let query = $state(''), follow = $state(false);
  let panel = $state<HTMLDivElement>();
  const matches = $derived(output.split('\n').filter((line) => line.toLowerCase().includes(query.trim().toLowerCase())));
  $effect(() => {
    void output;
    const current = panel;
    if (follow && current && !query) void tick().then(() => { current.scrollTop = current.scrollHeight; });
  });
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
        <p class="mono" {@attach tooltip(input.instructionsDigest)}>{`${input.targetBranch} · ${input.instructionsDigest.slice(0, 8)}`}</p>
        <p>{input.contextSummary}</p>
      {:else}<p class="muted">Input snapshot unavailable.</p>{/if}
      {#if version}
        <details><summary>{`Instructions v${execution.version}`}</summary><pre>{version.instructions}</pre></details>
      {/if}
    </div>
    <div>
      <strong>Output</strong>
      <div class="tools">
        <input type="search" aria-label="Search output" placeholder="Search output" bind:value={query} />
        <CopyButton text={output} label="Copy output" quiet />
        <button type="button" aria-pressed={follow} onclick={() => { follow = !follow; }}>Auto-follow</button>
      </div>
      <div class="report" bind:this={panel}>
        {#if query.trim()}
          {#each matches as line}<pre><HighlightText text={line} {query} /></pre>
          {:else}<p class="muted">No matching lines.</p>{/each}
        {:else}
          <p>{execution.summary}</p>
          {#if report}<MarkdownPreview markdown={report} />{/if}
        {/if}
      </div>
      {#if execution.output?.truncated}<p class="muted">Report output was truncated to fit branch size limits.</p>{/if}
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
  .tools { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); margin-block: var(--space-2); }
  input { flex: 1 1 18ch; min-inline-size: 0; }
  [aria-pressed=true] { color: var(--action-hover); background: var(--selection); }
  .report { overflow: auto; max-block-size: 42dvh; font-size: var(--text-roomy); }
  @container (min-width: 550px) { .io { grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr); } }
</style>
