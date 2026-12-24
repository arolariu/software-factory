<script lang="ts">
  import { fileTree, type FileNode } from './file-tree.js';
  import { overflowTooltip } from './tooltip.svelte.js';

  const { paths, selected, onSelect, flat = false }: {
    paths: readonly string[]; selected: string | null; onSelect: (path: string) => void; flat?: boolean;
  } = $props();
  const roots = $derived(flat ? paths.map((path) => ({ path, name: path, children: [] })) : fileTree(paths));
</script>

{#snippet branch(nodes: readonly FileNode[])}
  {#each nodes as node (`${node.children.length > 0}:${node.path}`)}
    {#if node.children.length}
      <details open>
        <summary>{node.name}</summary>
        <div>{@render branch(node.children)}</div>
      </details>
    {:else}
      <button type="button" aria-label={node.path} {@attach overflowTooltip(() => node.path)} aria-current={selected === node.path ? 'true' : undefined}
        onclick={() => onSelect(node.path)}>{node.name}</button>
    {/if}
  {/each}
{/snippet}

<nav aria-label="File paths">{@render branch(roots)}</nav>

<style>
  nav { min-inline-size: 0; padding: var(--space-2); font: var(--text-label)/1.5 var(--mono); overflow-wrap: anywhere; }
  details div { margin-inline-start: var(--space-4); }
  summary, button { cursor: pointer; padding: 4px 6px; min-block-size: var(--target); }
  summary { font-weight: 650; }
  button { display: block; inline-size: 100%; border: none; background: none; text-align: start; font-weight: 400; overflow-wrap: anywhere; }
  button[aria-current] { color: var(--action-hover); background: var(--selection); font-weight: 650; }
  summary:hover, button:hover { background: var(--quiet); }
  button:focus-visible, summary:focus-visible { outline-offset: -2px; }
</style>
