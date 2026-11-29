import { proceed, refusal, type EffectResult } from '../effects-runner.js';
import { marker } from '../instructions.js';
import type { PhaseContext } from '../phase.js';
import type { PullInfo, SessionRecord, SessionRole } from '../types.js';
import { sessionRunning } from './copilot-sessions.js';

// A mention's outcome: sent from the request's row, still pending (uncertain or deferred), or refused, with the row retired.
export type Posted = { status: 'sent'; row: SessionRecord } | { status: 'pending' }
  | { status: 'failed'; row: SessionRecord; note: string };

// A mention takes no model: Copilot's sessions on the pull request run on the model GitHub picks, its Auto model.
export const autoModel = 'auto';

// A request's row is retired when its request ends: it is no longer active, and waits on nothing.
export function retire(ctx: PhaseContext, row: SessionRecord): void {
  ctx.store.updateSession(row.id, { active: false, pendingTurnId: null });
}

// The effect that makes a request: the planner's assignment to the parent issue, or a comment on the run's pull request.
export function requestEffect(subject: string): { kind: 'assign_copilot' | 'post_comment'; subject: string } {
  return { kind: subject.startsWith('assign:') ? 'assign_copilot' : 'post_comment', subject };
}

// The row of the request named by `subject`, which the row keeps as its pending turn. A request still pending finds the row
// it reserved earlier, so it repeats under the same subject; a new request retires the role's earlier row for the piece.
export function reserve(ctx: PhaseContext,
  input: { role: SessionRole; pieceId: string | null; subject: string; model: string; headSha: string | null }): SessionRecord {
  const { run, store } = ctx;
  const { subject, ...session } = input;
  return store.atomic(() => {
    const active = store.activeSession(run.id, session.role, session.pieceId);
    if (active?.pendingTurnId === subject) return active;
    if (active) retire(ctx, active);
    return store.addSession({
      runId: run.id, workMode: 'github_managed', sessionId: null, reasoningEffort: null, pendingTurnId: subject, ...session,
    });
  });
}

// Comments on the run's pull request through the effect ledger. The comment ends with the run's marker for its subject, so
// reconciliation finds a comment whose outcome is uncertain.
export async function postComment(ctx: PhaseContext, pullNumber: number,
  input: { pieceId: string | null; subject: string; body: string }): Promise<EffectResult> {
  const { pieceId, subject, body } = input;
  const text = `${body}\n\n${marker(ctx.run.id, subject)}`;
  return ctx.effects.perform(ctx, { pieceId, kind: 'post_comment', subject },
    async () => (await ctx.ports.github.createComment(pullNumber, text)).id);
}

// Asks Copilot for work with an @copilot mention on the pull request, from a row reserved at its head. A pending mention is
// repeated from the same row under the same subject, and the effect ledger never posts it twice. A mention never attempted
// waits while a Copilot session runs on the pull request, or waits there for the requester, so it never lands mid-session or
// reads as an answer. Its row, if reserved, is retired, so the request is reserved afresh, and its session followed from then,
// once that session ends.
export async function mention(ctx: PhaseContext, pull: PullInfo,
  request: { role: SessionRole; pieceId: string | null; subject: string; body: string }): Promise<Posted> {
  const { role, pieceId, subject, body } = request;
  if (!ctx.effects.attempted(ctx, 'post_comment', subject) && await sessionRunning(ctx, pull)) {
    const reserved = ctx.store.activeSession(ctx.run.id, role, pieceId);
    if (reserved?.pendingTurnId === subject) retire(ctx, reserved);
    return { status: 'pending' };
  }
  const row = reserve(ctx, { role, pieceId, subject, model: autoModel, headSha: pull.headSha });
  const result = await postComment(ctx, pull.number, { pieceId, subject, body });
  if (result.status === 'failed') {
    retire(ctx, row);
    return { status: 'failed', row, note: refusal({ kind: 'post_comment', subject, pieceId }, result.code) };
  }
  return proceed(ctx, result) === null ? { status: 'pending' } : { status: 'sent', row };
}
