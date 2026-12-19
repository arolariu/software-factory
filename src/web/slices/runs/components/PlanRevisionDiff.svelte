<script lang="ts">
  import LineChanges from '../../../shell/ui/LineChanges.svelte';
  import type { Revision } from '../model.js';

  const { older, current, comparison }: { older: Revision; current: Revision; comparison?: { revision: number } | undefined } = $props();
  let show = $derived(comparison?.revision === current.revision);
  let toggle: HTMLButtonElement;
  $effect(() => { if (comparison?.revision === current.revision) toggle.focus(); });
  const text = (revision: Revision) => [
    revision.summary,
    ...revision.pieces.flatMap((piece, i) => [
      `Piece #${i + 1}: ${piece.title}`,
      piece.scope,
      ...(piece.dependsOn.length ? [`Depends on: ${piece.dependsOn.join(', ')}`] : []),
      ...piece.acceptanceChecks,
    ]),
  ].join('\n');
</script>

<div>
  <button type="button" bind:this={toggle} aria-expanded={show} onclick={() => { show = !show; }}>
    {show ? 'Hide' : 'Show'} detailed diff from v{older.revision}
  </button>
  {#if show}
    <section aria-label={`Review v${older.revision} and v${current.revision}`} class:paired={!!older.feedback}>
      {#if older.feedback}<div><strong>Requested on v{older.revision}</strong><p>{older.feedback}</p></div>{/if}
      <LineChanges before={text(older)} after={text(current)} label="Plan revision changes" />
    </section>
  {/if}
</div>

<style>
  section { display: grid; gap: var(--space-3); margin-block-start: var(--space-2); min-inline-size: 0; }
  .paired { grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr)); }
  p { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
