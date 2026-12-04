<script lang="ts">
  import { pieceStatus, type PieceLike } from '../status/families.js';

  type PieceSegment = PieceLike & { id: string; ordinal: number; title: string };
  const { pieces }: { pieces: readonly PieceSegment[] } = $props();

  const readyCount = $derived(pieces.filter(({ state }) => state === 'ready' || state === 'merged').length);
  const label = $derived.by(() => {
    const parts = pieces.map((piece) => `${piece.ordinal}. ${piece.title}: ${pieceStatus(piece).label}`);
    return `${readyCount} of ${pieces.length} pieces ready: ${parts.join('; ')}`;
  });

  function segmentTone(piece: PieceSegment): string {
    const family = pieceStatus(piece).family;
    if (piece.state === 'merged') return 'merged';
    if (family === 'decision') return 'decision';
    if (family === 'failed') return 'failed';
    if (family === 'working') return 'working';
    if (family === 'ready') return 'ready';
    if (family === 'action') return 'action';
    return 'waiting';
  }
</script>

{#if pieces.length === 0}
  <span class="muted" aria-label="No pieces planned yet">—</span>
{:else}
  <span class="pieces-bar" role="img" aria-label={label} title={label}>
    <span class="segments" aria-hidden="true">
      {#each pieces as piece (piece.id)}
        <span class="seg" data-tone={segmentTone(piece)}></span>
      {/each}
    </span>
    <span class="fraction" data-numeric>{`${readyCount}/${pieces.length}`}</span>
  </span>
{/if}

<style>
  .pieces-bar { display: inline-flex; align-items: center; gap: var(--space-2); white-space: nowrap; }
  .segments { display: inline-flex; align-items: center; gap: 2px; }
  .seg {
    display: inline-block;
    inline-size: 9px;
    block-size: 9px;
    border-radius: 2px;
    border: 1.5px solid var(--slate-mark);
    background: var(--surface);
  }
  .seg[data-tone='merged'] { border-color: var(--green-mark); background: var(--green-mark); }
  .seg[data-tone='ready'] { border-color: var(--green-mark); background: var(--green-fill); }
  .seg[data-tone='working'] { border-color: var(--blue-mark); background: var(--blue-mark); color: var(--blue-mark); animation: sf-pulse 2.2s ease-in-out infinite; }
  .seg[data-tone='decision'] { border-color: var(--amber-mark); background: var(--amber-mark); color: var(--amber-mark); animation: sf-pulse 2.2s ease-in-out infinite; }
  @media (prefers-reduced-motion: reduce) {
    .seg[data-tone='working'], .seg[data-tone='decision'] { animation: none; }
  }
  .seg[data-tone='failed'] { border-color: var(--red-mark); background: var(--red-mark); }
  .seg[data-tone='action'] { border-color: var(--ink); background: var(--surface); }
  .seg[data-tone='waiting'] { border-color: var(--slate-mark); background: var(--surface); }
  .fraction { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
</style>
