import { runLimits, type PieceRecord } from './types.js';

export function startablePieces(pieces: readonly PieceRecord[], maxParallel: number = runLimits.maxParallel): PieceRecord[] {
  const merged = new Set(pieces.filter((piece) => piece.state === 'merged').map((piece) => piece.pieceId));
  const busy = pieces.filter((piece) => piece.state === 'implementing' || piece.state === 'revising').length;
  return pieces
    .filter((piece) => (piece.state === 'filed' || piece.state === 'blocked') && piece.blocker === null &&
      piece.dependsOn.every((id) => merged.has(id)))
    .sort((a, b) => a.ordinal - b.ordinal)
    .slice(0, Math.max(0, maxParallel - busy));
}
