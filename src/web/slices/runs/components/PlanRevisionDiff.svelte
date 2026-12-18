<script lang="ts">
  import LineChanges from '../../../shell/ui/LineChanges.svelte';
  import type { Revision } from '../model.js';

  const { older, current }: { older: Revision; current: Revision } = $props();
  let show = $state(false);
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
  <button type="button" aria-expanded={show} onclick={() => { show = !show; }}>
    {show ? 'Hide' : 'Show'} detailed diff from v{older.revision}
  </button>
  {#if show}<LineChanges before={text(older)} after={text(current)} label="Plan revision changes" />{/if}
</div>
