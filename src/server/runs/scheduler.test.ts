import { expect, it } from 'vitest';
import { startablePieces } from './scheduler.js';
import type { PieceRecord } from './types.js';

const piece = (pieceId: string, ordinal: number, patch: Partial<PieceRecord> = {}): PieceRecord => ({
  runId: 'run-1', pieceId, ordinal, title: `Piece ${pieceId}`, scope: 'Scope', acceptanceChecks: ['Tests pass'], dependsOn: [],
  state: 'filed', blocker: null, issueNumber: 50 + ordinal, issueId: `I_${ordinal}`, issueUrl: null, prNumber: null, prUrl: null,
  headSha: null, headRef: null, roundsUsed: 0, openFindings: null, checks: null, checksPassed: null, checksTotal: null,
  checksWaitStartedAt: null, assignedAt: null, attempts: 0, retryGuidance: null, updatedAt: 0, ...patch,
});
const ids = (pieces: readonly PieceRecord[]) => pieces.map((piece) => piece.pieceId);

it('starts filed and blocked pieces whose prerequisites are merged, in plan order', () => {
  const pieces = [
    piece('p4', 4), piece('p1', 1, { state: 'merged' }), piece('p3', 3, { state: 'blocked', dependsOn: ['p1'] }), piece('p2', 2),
  ];
  expect(ids(startablePieces(pieces))).toEqual(['p2', 'p3', 'p4']);
});

it('holds back pieces with an unmerged prerequisite, a blocker, or no issue yet', () => {
  const pieces = [
    piece('p1', 1, { state: 'ready', prNumber: 61 }), piece('p2', 2, { state: 'blocked', dependsOn: ['p1'] }),
    piece('p3', 3, { blocker: 'effect_uncertain' }), piece('p4', 4, { state: 'pending', issueNumber: null }),
  ];
  expect(startablePieces(pieces)).toEqual([]);
});

it('starts at most 3 pieces at once, counting those implementing, revising or in review', () => {
  const filed = [piece('p5', 5), piece('p6', 6), piece('p7', 7), piece('p8', 8)];
  expect(ids(startablePieces(filed))).toEqual(['p5', 'p6', 'p7']);
  const busy = [
    piece('p1', 1, { state: 'implementing' }), piece('p2', 2, { state: 'revising' }), piece('p3', 3, { state: 'ready', prNumber: 63 }),
  ];
  expect(ids(startablePieces([...busy, ...filed]))).toEqual(['p5']);
});

it('leaves no free slot while 3 pieces are in review', () => {
  const inReview = [1, 2, 3].map((ordinal) => piece(`p${ordinal}`, ordinal, { state: 'in_review', prNumber: 60 + ordinal }));
  expect(startablePieces([...inReview, piece('p4', 4), piece('p5', 5)])).toEqual([]);
});

it('honours a smaller parallel limit', () => {
  expect(ids(startablePieces([piece('p1', 1), piece('p2', 2)], 1))).toEqual(['p1']);
});

it('starts nothing while more pieces are busy than the limit allows', () => {
  const revising = [1, 2, 3, 4].map((ordinal) => piece(`p${ordinal}`, ordinal, { state: 'revising' }));
  expect(startablePieces([...revising, piece('p5', 5), piece('p6', 6)])).toEqual([]);
});
