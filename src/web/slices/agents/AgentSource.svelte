<script lang="ts">
  import type { AgentVersionContent } from '../../../shared/slices/agents/schemas.js';
  import { safeMarkdown } from '../../shell/ui/markdown.js';

  const { version }: { version: AgentVersionContent } = $props();
  const lines = $derived(version.agentMd.split(/\r?\n/));
  const end = $derived(lines[0] === '---' ? lines.indexOf('---', 1) : -1);
  let raw = $state(true);
  let folded = $state(false);
  let numbered = $state(true);
  let wrap = $state(true);
</script>

<div class="definition">
  <div class="display" role="group" aria-label="Instructions display">
    <button type="button" aria-pressed={raw} onclick={() => { raw = true; }}>Raw .agent.md</button>
    <button type="button" aria-pressed={!raw} onclick={() => { raw = false; }}>Rendered prompt</button>
    {#if raw}
      <button type="button" aria-pressed={numbered} onclick={() => { numbered = !numbered; }}>Line numbers</button>
      <button type="button" aria-pressed={wrap} onclick={() => { wrap = !wrap; }}>Wrap lines</button>
      {#if end > 0}
        <button type="button" aria-expanded={!folded} onclick={() => { folded = !folded; }}>{folded ? 'Show frontmatter' : 'Fold frontmatter'}</button>
      {/if}
      <span class="muted" data-numeric>{lines.length} lines</span>
    {/if}
  </div>
  {#if raw}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard-scrollable source) -->
    <pre class="raw-source" class:wrap class:numbered tabindex="0" role="region" aria-label="Agent source">{#each lines as line, i}{#if !folded || i > end}<span data-line={i + 1}>{line}</span>{/if}{/each}</pre>
  {:else}
    <div class="agent-body">{@html safeMarkdown(version.body)}</div>
  {/if}
</div>

<style>
  .definition { min-inline-size: 0; border-block: 1px solid var(--line); }
  .display {
    display: flex; align-items: center; flex-wrap: wrap; padding: var(--space-2) var(--space-3);
    gap: var(--space-1); font-size: var(--text-label); border-block-end: 1px solid var(--line); background: var(--canvas);
  }
  .display span { margin-inline-start: auto; }
  button { min-block-size: var(--target); padding: 2px var(--space-2); background: none; border-color: transparent; }
  button[aria-pressed='true'] { color: var(--action-hover); background: var(--selection); border-color: var(--line); }
  .agent-body { padding: var(--space-3) var(--space-5); font-size: var(--text-roomy); }
  .agent-body :global(pre), .agent-body :global(table) { display: block; max-inline-size: 100%; overflow: auto; }
  .raw-source {
    margin: 0; padding-block: var(--space-3); max-block-size: 55vh; overflow: auto;
    background: var(--surface); font: var(--text-body)/1.55 var(--mono); tab-size: 2;
  }
  .raw-source:focus-visible { outline-offset: -2px; }
  .raw-source.wrap { white-space: pre-wrap; overflow-wrap: anywhere; }
  .raw-source span { display: block; min-block-size: 1.55em; padding-inline: var(--space-4); }
  .raw-source span:hover { background: var(--quiet); }
  .numbered span { display: grid; grid-template-columns: 5ch 1fr; column-gap: 2ch; }
  .numbered span::before {
    content: attr(data-line); padding-inline-end: 1ch; border-inline-end: 1px solid var(--line);
    text-align: end; color: var(--muted); user-select: none;
  }
</style>
