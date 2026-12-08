import { proceed, refusal } from './effects-runner.js';
import { captureCost, costObservationMarker } from './costs.js';
import type { PhaseContext } from './phase.js';
import type { AgentTask, AgentTaskState, SessionRecord, TurnRead } from './types.js';

// A turn still missing or pending this long after it was sent, while its session sits idle, has stopped.
export const turnLimitMs = 600_000;

const failedStates = new Set<AgentTaskState>(['failed', 'timed_out', 'cancelled']);
const idleStates = new Set<AgentTaskState>(['idle', 'completed']);
const unchanged: TurnRead = { status: 'pending', activity: [] };

// A session's turns after the first go out under the subject `turn:<row>:<turn ID>`, and so does a first turn sent again.
const turnSubject = (row: SessionRecord) => `turn:${row.id}:${row.pendingTurnId as string}`;

// Reads the turn a factory-managed session (a planner, implementer or reviewer) was last sent: its first turn or a follow-up.
// - Every read starts a Copilot runtime. Once a read finds the turn pending, the turn isn't read again until the session's
//   task changes, and is taken to be still pending.
// - A start that only reconciliation confirmed may never have sent the session its first prompt, and a delivered turn is never
//   missing. A first turn found missing is therefore sent once more, under its reserved turn ID; `refused` notes a refused
//   send. A turn that a resume sent is never sent again.
export async function readSessionTurn(ctx: PhaseContext, row: SessionRecord, task: AgentTask | null,
  firstPrompt: () => Promise<string>): Promise<{ turn: TurnRead; refused: string | null }> {
  const { store, ports, effects } = ctx;
  if (task !== null && row.readMarker === task.updatedAt) return { turn: unchanged, refused: null };
  const sessionId = row.sessionId as string;
  const turnId = row.pendingTurnId as string;
  const observationMarker = costObservationMarker(store, row.runId, ctx.now());
  const turn = await ports.sessions.readTurn({ sessionId, turnId }, ctx.signal);
  if (turn.status === 'ended' && turn.usage) captureCost(store, row, 'sdk', sessionId, turn.usage, observationMarker);
  if (turn.status === 'pending' && task !== null) store.updateSession(row.id, { readMarker: task.updatedAt });
  if (turn.status !== 'missing' || (task !== null && failedStates.has(task.state))) return { turn, refused: null };
  const effect = { pieceId: row.pieceId, kind: 'resume_session', subject: turnSubject(row) } as const;
  const result = await effects.perform(ctx, effect, async () => {
    await ports.sessions.send({ sessionId, prompt: await firstPrompt(), turnId }, ctx.signal);
    return turnId;
  });
  proceed(ctx, result);
  return { turn, refused: result.status === 'failed' ? refusal(effect, result.code) : null };
}

// A turn still missing or pending 10 minutes after it was sent (once its resume, or the start that sent the first turn, was
// confirmed) has stopped if the session's task sits idle. A task at work or waiting for the requester keeps it going, and with
// no task listed, only a turn that never appeared has stopped.
export function turnStopped(ctx: PhaseContext, row: SessionRecord, task: AgentTask | null,
  turn: Exclude<TurnRead, { status: 'ended' }>): boolean {
  const idle = task === null ? turn.status === 'missing' : idleStates.has(task.state);
  const sentAt = ctx.effects.confirmedAt(ctx, 'resume_session', turnSubject(row)) ??
    ctx.effects.confirmedAt(ctx, 'create_session', `session:${row.id}`);
  return idle && sentAt !== null && ctx.now() - sentAt >= turnLimitMs;
}
