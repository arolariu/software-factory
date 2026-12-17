<script lang="ts">
  import { lineDiff } from '../../../shared/core/line-diff.js';

  const { before, after, label }: { before: string; after: string; label: string } = $props();
  const changes = $derived(lineDiff(before, after));
</script>

{#if changes === null}
  <p class="muted">{label} is too long to compare here. Review the full text before saving.</p>
{:else if changes.some((line) => line.kind !== 'same')}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard-scrollable comparison.) -->
  <pre role="region" aria-label={label} tabindex="0">{#each changes as line}<span data-kind={line.kind}>{line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}{line.text}</span>{/each}</pre>
{:else}
  <p class="muted">No line changes.</p>
{/if}

<style>
  pre { margin: 0; border: 1px solid var(--line); max-block-size: 40vh; overflow: auto; font: var(--text-label)/1.6 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
  span { display: block; padding-inline: var(--space-3); }
  [data-kind=added] { background: var(--green-fill); color: var(--green-ink); }
  [data-kind=removed] { background: var(--red-fill); color: var(--red-ink); }
</style>
