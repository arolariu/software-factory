import { proceed, refusal, type EffectResult } from '../../effects-runner.js';
import { marker } from '../../instructions/shared-instructions.js';
import type { PhaseContext } from '../../phase.js';
import { visualEvidencePrefix } from '../../states.js';
import type { AgentTask, PieceDecision, PullInfo, SessionRecord, SessionRole } from '../../types.js';
import { runningSession } from './copilot-sessions.js';
import { recordSessionFinished, recordSessionStarted } from '../../../../core/telemetry/domain.js';

// A mention's outcome: sent from the request's row, still pending (uncertain or deferred), or refused, with the row retired.
export type Posted = { status: 'sent'; row: SessionRecord } | { status: 'pending' }
  | { status: 'failed'; row: SessionRecord; note: string };

/** A mention takes no model: Copilot's sessions on the pull request run on the model GitHub picks. */
export const autoModel = 'auto';

export const fixMentionSubject = (pieceId: string, attempt: number, decisionId?: string) =>
  `mention:fix:${pieceId}:${attempt}${decisionId ? `:owner:${decisionId}` : ''}`;

export const ownerFixMention = (workMode: string, pieceId: string, decision: Pick<PieceDecision, 'reviewAttempt' | 'id'>) =>
  workMode === 'github_managed' ? fixMentionSubject(pieceId, decision.reviewAttempt, decision.id) : null;

// What the run's activity says while a request waits for a Copilot session on the pull request.
const waitNotes = {
  forRequester: 'A Copilot session on the pull request is waiting for you on GitHub. Factory asks again once it ends.',
  forSession: 'Waiting for the Copilot session on the pull request to finish before asking again.',
} as const;
// How far back the latest activity of a piece, or of the whole run, is looked for.
const recentActivity = 50;

/** A request's row is retired when its request ends: it is no longer active, and waits on nothing. */
export function retire(ctx: PhaseContext, row: SessionRecord, observedOutcome?: 'failure'): void {
  const current = ctx.store.sessions(ctx.run.id).find(({ id }) => id === row.id);
  if (!current) return;
  ctx.store.updateSession(row.id, {
    active: false,
    pendingTurnId: null,
  });
  const providerState = current.providerState;
  const outcome = observedOutcome ?? (current.turnEndedAt !== null || providerState === 'completed' || providerState === 'idle'
    ? 'success'
    : providerState === 'failed' || providerState === 'timed_out' ? 'failure' : 'cancelled');
  if (current.active) {
    queueMicrotask(() => {
      const persisted = ctx.store.sessions(ctx.run.id).find(({ id }) => id === row.id);
      if (persisted && !persisted.active) {
        recordSessionFinished(row.role, outcome, ctx.run.workMode);
      }
    });
  }
}

// Notes why a request waits for a session: once, and not again while that note is the latest activity of the request's piece,
// or of the run for a request without one.
function noteWait(ctx: PhaseContext, pieceId: string | null, session: AgentTask): void {
  const label = session.state === 'waiting_for_user' ? waitNotes.forRequester : waitNotes.forSession;
  const latest = ctx.store.activity(ctx.run.id, recentActivity).find((row) => row.pieceId === pieceId)?.label;
  if (latest !== label) ctx.store.addActivity(ctx.run.id, 'note', label, pieceId);
}

/**
 * The row of the request named by `subject`, which the row keeps as its pending turn. A request still pending finds the row
 * it reserved earlier, so it repeats under the same subject; a new request retires the role's earlier row for the piece.
 */
export function reserve(ctx: PhaseContext,
  input: { role: SessionRole; pieceId: string | null; subject: string; model: string; headSha: string | null; startsPiece?: boolean },
  claim?: (row: SessionRecord) => void): SessionRecord {
  const { run, store } = ctx;
  const { subject, ...session } = input;
  let created = false;
  const row = store.atomic(() => {
    const active = store.activeSession(run.id, session.role, session.pieceId);
    if (active?.pendingTurnId === subject) {
      claim?.(active);
      // Keep the claimed row, but exclude PR activity during a pre-execution deferral.
      if (claim) store.updateSession(active.id, { observedAt: ctx.now() });
      return active;
    }
    if (active) retire(ctx, active);
    const added = store.addSession({
      runId: run.id, workMode: 'github_managed', sessionId: null, reasoningEffort: null, pendingTurnId: subject, ...session,
      ...(session.role === 'resolver' && !subject.startsWith(visualEvidencePrefix) && { modelSource: 'configured' as const }),
    });
    claim?.(added);
    created = true;
    return added;
  });
  if (created) recordSessionStarted(session.role, run.workMode);
  return row;
}

/**
 * Comments on the run's pull request through the effect ledger. The comment ends with the run's marker for its subject, so
 * reconciliation finds a comment whose outcome is uncertain.
 */
export async function postComment(ctx: PhaseContext, pullNumber: number,
  input: { pieceId: string | null; subject: string; body: string }): Promise<EffectResult> {
  const { pieceId, subject, body } = input;
  const text = `${body}\n\n${marker(ctx.run.id, subject)}`;
  return ctx.effects.perform(ctx, { pieceId, kind: 'post_comment', subject },
    async () => (await ctx.ports.github.createComment(pullNumber, text)).id);
}

/**
 * Asks Copilot for work with an @copilot mention on the pull request, from a row reserved at its head. A pending mention is
 * repeated from the same row under the same subject, and the effect ledger never posts it twice. A mention never attempted
 * waits while a Copilot session runs on the pull request, or waits there for the requester, so it never lands mid-session or
 * reads as an answer; the run's activity says so. Its row, if reserved, is retired, so the request is reserved afresh, and its
 * session followed from then, once that session ends. A claimed owner row instead keeps its identity.
 */
export async function mention(ctx: PhaseContext, pull: PullInfo,
  request: {
    role: SessionRole; pieceId: string | null; subject: string; body: string; startsPiece?: boolean;
    canWrite?: () => boolean | Promise<boolean>;
    claim?: (row: SessionRecord) => void;
  }): Promise<Posted> {
  const { role, pieceId, subject, body } = request;
  const session = ctx.effects.attempted(ctx, 'post_comment', subject) ? null : await runningSession(ctx, pull);
  if (session !== null) {
    ctx.store.atomic(() => {
      const reserved = ctx.store.activeSession(ctx.run.id, role, pieceId);
      if (reserved?.pendingTurnId === subject && !request.claim) retire(ctx, reserved);
      noteWait(ctx, pieceId, session);
    });
    return { status: 'pending' };
  }
  if (request.canWrite && !await request.canWrite()) return { status: 'pending' };
  const model = role === 'resolver' && !subject.startsWith(visualEvidencePrefix) ? ctx.run.merger.model : autoModel;
  const row = reserve(ctx, { role, pieceId, subject, model, headSha: pull.headSha, startsPiece: request.startsPiece ?? false }, request.claim);
  const result = await postComment(ctx, pull.number, { pieceId, subject, body });
  if (result.status === 'failed') {
    retire(ctx, row);
    return { status: 'failed', row, note: refusal({ kind: 'post_comment', subject, pieceId }, result.code) };
  }
  return proceed(ctx, result) === null ? { status: 'pending' } : { status: 'sent', row };
}
