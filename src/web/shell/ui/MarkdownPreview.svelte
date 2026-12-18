<script lang="ts">
  import { splitMarkdownSegments } from './markdown.js';
  import MermaidDiagram from './MermaidDiagram.svelte';

  const { markdown, images, localRepositoryId }: {
    markdown: string; images?: ReadonlyMap<string, string>; localRepositoryId?: string | undefined;
  } = $props();
  const segments = $derived(splitMarkdownSegments(markdown, images, localRepositoryId));
</script>

<div class="markdown-preview">
  {#each segments as segment, idx (`${segment.kind}:${idx}`)}
    {#if segment.kind === 'mermaid'}
      <MermaidDiagram source={segment.source} />
    {:else}
      <div class="md-chunk">{@html segment.html}</div>
    {/if}
  {/each}
</div>

<style>
  .markdown-preview {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    min-inline-size: 0;
    gap: var(--space-2);
    font-size: var(--text-body);
    line-height: 1.6;
    color: var(--ink);
  }
  .md-chunk {
    min-inline-size: 0;
    overflow-x: auto;
  }
  .md-chunk :global(h1),
  .md-chunk :global(h2),
  .md-chunk :global(h3),
  .md-chunk :global(h4) {
    margin: var(--space-4) 0 var(--space-2);
    font-weight: 680;
    line-height: 1.3;
    letter-spacing: -0.015em;
    color: var(--ink);
  }
  .md-chunk :global(h1) { font-size: var(--text-title); padding-block-end: var(--space-1); border-block-end: 1px solid var(--line); }
  .md-chunk :global(h2) { font-size: var(--text-roomy); }
  .md-chunk :global(h3), .md-chunk :global(h4) { font-size: var(--text-section); }
  .md-chunk :global(> :first-child) { margin-block-start: 0; }
  .md-chunk :global(> :last-child) { margin-block-end: 0; }
  .md-chunk :global(p) { margin: 0 0 var(--space-2); max-inline-size: 74ch; }
  .md-chunk :global(ul), .md-chunk :global(ol) { margin: 0 0 var(--space-2); padding-inline-start: 1.35rem; max-inline-size: 74ch; }
  .md-chunk :global(li + li) { margin-block-start: 3px; }
  .md-chunk :global(code) {
    padding: 1px 5px;
    border-radius: var(--radius);
    background: var(--quiet);
    font: var(--text-label)/1.4 var(--mono);
  }
  .md-chunk :global(pre) {
    margin: var(--space-2) 0 var(--space-3);
    padding: var(--space-3);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    font: var(--text-label)/1.5 var(--mono);
    overflow-x: auto;
  }
  .md-chunk :global(pre code) { padding: 0; background: none; font-size: inherit; }
  .md-chunk :global(blockquote) {
    margin: var(--space-2) 0 var(--space-3);
    padding: var(--space-2) var(--space-3);
    border-inline-start: 3px solid var(--stroke);
    background: var(--quiet);
    color: var(--muted);
  }
  .md-chunk :global(hr) { margin: var(--space-4) 0; border: 0; border-block-start: 1px solid var(--line); }
  .md-chunk :global(table) {
    inline-size: 100%;
    border-collapse: collapse;
    margin: var(--space-2) 0 var(--space-3);
    font-size: var(--text-label);
  }
  .md-chunk :global(th), .md-chunk :global(td) {
    padding: 6px var(--space-3);
    border: 1px solid var(--line);
    text-align: start;
    vertical-align: top;
  }
  .md-chunk :global(th) { background: var(--quiet); font-weight: 650; }
</style>
