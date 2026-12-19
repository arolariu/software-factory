<script lang="ts">
  import { pieceStatus, type PieceLike } from '../../../shell/ui/status-families.js';
  import { tooltip } from '../../../shell/ui/tooltip.svelte.js';
  import { reviewProgressText, type Piece } from '../model.js';

  type PieceSegment = PieceLike & Pick<Piece, 'id' | 'ordinal' | 'title' | 'reviewAttempt' | 'automaticFixesUsed' | 'ownerCycles'>;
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
  <span class="pieces-bar" role="group" aria-label={label}>
    <span class="segments">
      {#each pieces as piece (piece.id)}
        {@const text = `Piece #${piece.ordinal} of ${pieces.length}: ${piece.title} · ${pieceStatus(piece).label}${piece.reviewAttempt ? ` · ${reviewProgressText(piece)}` : ''}`}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Each segment exposes a distinct piece.) -->
        <span class="seg" data-tone={segmentTone(piece)} role="img" tabindex="0" aria-label={text} {@attach tooltip(text)}></span>
      {/each}
    </span>
    <span class="fraction" data-numeric>{`${readyCount}/${pieces.length}`}</span>
  </span>
{/if}

<style>
  .pieces-bar { display: inline-flex; align-items: center; max-inline-size: 100%; gap: var(--space-2); white-space: nowrap; }
  .segments { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 2px; min-inline-size: 0; }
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
  .seg[data-tone='working'] { border-color: var(--blue-mark); background: var(--blue-mark); color: var(--blue-mark); }
  .seg[data-tone='decision'] { border-color: var(--amber-mark); background: var(--amber-mark); color: var(--amber-mark); }
  .seg[data-tone='failed'] { border-color: var(--red-mark); background: var(--red-mark); }
  .seg[data-tone='action'] { border-color: var(--ink); background: var(--surface); }
  .seg[data-tone='waiting'] { border-color: var(--slate-mark); background: var(--surface); }
  .fraction { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
</style>
