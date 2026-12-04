import type { PiecePatch } from '../../persistence/run-store.js';
import type { ImplementerObservation, Phase, PhaseContext } from '../phase.js';
import { startablePieces } from '../scheduler.js';
import type { PieceRecord, PieceState, RoundRecord, SessionRole, Verdict } from '../types.js';

const settled = new Set<PieceState>(['merged', 'closed', 'skipped']);
const observable = new Set<PieceState>(['implementing', 'revising']);

// Retires the piece's active sessions in these roles, which have nothing left to do for it. Retry piece waits until its
// implementer is retired.
function retire(ctx: PhaseContext, pieceId: string, roles: readonly SessionRole[]): void {
  const { run, store } = ctx;
  for (const { id } of store.sessions(run.id).filter((row) => row.active && row.pieceId === pieceId && roles.includes(row.role))) {
    store.updateSession(id, { active: false });
  }
}

function fail(ctx: PhaseContext, piece: PieceRecord, note: string | null): void {
  const { run, store } = ctx;
  store.atomic(() => {
    store.updatePiece(run.id, piece.pieceId, { state: 'failed', blocker: 'implementer_failed' }, [piece.state]);
    retire(ctx, piece.pieceId, ['implementer']);
    if (note !== null) store.addActivity(run.id, 'note', note, piece.pieceId);
  });
}

// 1. A merged or closed pull request settles its piece, whatever the piece was doing: the requester may merge or close it at
// any time. Every session of a settled piece is done with it, and one closed without merging blocks the pieces that depend on
// it.
async function settle(ctx: PhaseContext): Promise<void> {
  const { run, store, ports: { github } } = ctx;
  const pieces = store.pieces(run.id);
  for (const piece of pieces.filter(({ state, prNumber }) => prNumber !== null && !settled.has(state))) {
    const pull = await github.pull(piece.prNumber as number);
    if (pull?.state !== 'closed') continue;
    store.atomic(() => {
      store.updatePiece(run.id, piece.pieceId, { state: pull.merged ? 'merged' : 'closed', blocker: null });
      retire(ctx, piece.pieceId, ['implementer', 'reviewer']);
      if (pull.merged) return;
      for (const dependent of pieces.filter(({ dependsOn }) => dependsOn.includes(piece.pieceId))) {
        store.updatePiece(run.id, dependent.pieceId, { blocker: 'prerequisite_closed' });
      }
    });
  }
}

// 2. A blocked piece whose prerequisites have all merged is filed. The engine derives the run's state from the pieces after
// this phase, so a piece that can't start in this tick still counts as able to.
function unblock(ctx: PhaseContext): void {
  const { run, store } = ctx;
  const pieces = store.pieces(run.id);
  const satisfied = new Set(pieces.filter(({ state }) => state === 'merged' || state === 'skipped').map(({ pieceId }) => pieceId));
  for (const piece of pieces.filter(({ state, dependsOn }) => state === 'blocked' && dependsOn.every((id) => satisfied.has(id)))) {
    store.updatePiece(run.id, piece.pieceId, { state: 'filed' });
  }
}

// 3. Starts the pieces the scheduler allows, in plan order. A piece that had an implementer before, through an assignment or a
// retired session row, retries it. An active row on a filed piece is that piece's own start, still pending.
async function start(ctx: PhaseContext): Promise<Set<string>> {
  const { run, store, workMode } = ctx;
  const sessions = store.sessions(run.id);
  const started = new Set<string>();
  for (const piece of startablePieces(store.pieces(run.id))) {
    started.add(piece.pieceId);
    const before = piece.assignedAt !== null ||
      sessions.some(({ role, pieceId, active }) => role === 'implementer' && pieceId === piece.pieceId && !active);
    await (before ? workMode.retry(ctx, piece) : workMode.start(ctx, piece));
  }
  return started;
}

function act(ctx: PhaseContext, piece: PieceRecord, observation: ImplementerObservation): void {
  const { run, store } = ctx;
  const update = (patch: PiecePatch) => store.updatePiece(run.id, piece.pieceId, patch, [piece.state]);
  if (observation.kind === 'agent_waiting') {
    if (piece.blocker !== 'agent_waiting') update({ blocker: 'agent_waiting' });
    return;
  }
  if (observation.kind === 'failed') return fail(ctx, piece, observation.error);
  // Observation clears only the blocker it sets; the other blockers belong to other steps.
  const blocker = piece.blocker === 'agent_waiting' ? null : piece.blocker;
  if (observation.kind !== 'turn_ended') {
    if (blocker !== piece.blocker) update({ blocker });
    return;
  }
  const { pull } = observation;
  if (pull === null) return fail(ctx, piece, 'Ended without a pull request');
  if (piece.state === 'revising' && pull.headSha === piece.headSha) {
    // The revision changed nothing, so the findings of the round that asked for it stay open.
    const round = store.rounds(run.id, piece.pieceId).at(-1) as RoundRecord;
    update({ state: 'ready', blocker, openFindings: (round.verdict as Verdict).findings.length });
    return;
  }
  // A turn that ends on the pull request starts its review afresh, so a checks wait left from an earlier head is over.
  update({
    state: 'in_review', blocker, prNumber: pull.number, prUrl: pull.url, headSha: pull.headSha, headRef: pull.headRef,
    checksWaitStartedAt: null,
  });
}

// 4. Acts on what each implementer is doing. A piece started in this tick is observed from the next one.
async function observe(ctx: PhaseContext, started: ReadonlySet<string>): Promise<void> {
  const pieces = ctx.store.pieces(ctx.run.id).filter(({ state, pieceId }) => observable.has(state) && !started.has(pieceId));
  for (const piece of pieces) act(ctx, piece, await ctx.workMode.observe(ctx, piece));
}

// Settles merged and closed pull requests, unblocks, starts, then observes, in that order.
export const implementing: Phase = async (ctx) => {
  await settle(ctx);
  unblock(ctx);
  await observe(ctx, await start(ctx));
};
