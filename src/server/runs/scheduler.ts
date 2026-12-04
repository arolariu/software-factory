import { runLimits, type PieceRecord, type PieceState } from './types.js';

const slotHolders: readonly PieceState[] = ['implementing', 'in_review', 'revising'];

export function startablePieces(pieces: readonly PieceRecord[], maxParallel: number = runLimits.maxParallel): PieceRecord[] {
  const merged = new Set(pieces.filter((piece) => piece.state === 'merged' || piece.state === 'skipped').map((piece) => piece.pieceId));
  const busy = pieces.filter((piece) => slotHolders.includes(piece.state)).length;
  return pieces
    .filter((piece) => (piece.state === 'filed' || piece.state === 'blocked') && piece.blocker === null &&
      piece.dependsOn.every((id) => merged.has(id)))
    .sort((a, b) => a.ordinal - b.ordinal)
    .slice(0, Math.max(0, maxParallel - busy));
}
