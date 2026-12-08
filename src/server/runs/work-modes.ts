import type { SessionPatch } from '../persistence/run-store.js';
import { proceed, refusal, type EffectResult } from './effects-runner.js';
import { linkEvidence } from './evidence.js';
import { implementerInstructions, retryFollowUpText } from './instructions.js';
import type { ImplementerObservation, PhaseContext, WorkModeStrategy } from './phase.js';
import { linkWaitMs } from './review-policy.js';
import { verifiedSessionUrl } from './session-url.js';
import { readSessionTurn, turnStopped } from './turns.js';
import type {
  ActivityEvent, AgentTask, AgentTaskState, EffectKind, PieceRecord, PullInfo, RevisionRecord, SessionRecord, WorkMode,
} from './types.js';
import { pickUsage } from './usage.js';
import { captureCost, costObservationMarker } from './costs.js';

type FollowUp = { text: string; subject: string };
type Effect = { kind: EffectKind; subject: string };
// A follow-up's effect, the row of the session it went to, and what that row records once the follow-up is sent.
type Delivery = { result: EffectResult; row: SessionRecord; effect: Effect; sent: SessionPatch };

// How long a follow-up discounts a finished state that the task reported before it. A session that never takes the follow-up
// up must not hold its piece for longer.
const staleStateMs = 600_000;
const recentActivity = 50;
const stoppedTurn = 'The session stopped without finishing its turn';
const working = { kind: 'working' } as const;
const failedStates = new Set<AgentTaskState>(['failed', 'timed_out', 'cancelled']);

const perform = (ctx: PhaseContext, piece: PieceRecord, { kind, subject }: Effect, act: () => Promise<string>) =>
  ctx.effects.perform(ctx, { pieceId: piece.pieceId, kind, subject }, act);
const note = (ctx: PhaseContext, piece: PieceRecord, label: string) =>
  ctx.store.addActivity(ctx.run.id, 'note', label, piece.pieceId);

// The piece's latest implementer row, which is also its active one when it has one. A piece with a pull request got it from an
// implementer session, so a follow-up always finds the session that last worked on the piece, even after it was retired.
function latestImplementer(ctx: PhaseContext, piece: PieceRecord): SessionRecord {
  return ctx.store.sessions(ctx.run.id).findLast(({ role, pieceId }) => role === 'implementer' && pieceId === piece.pieceId) as
    SessionRecord;
}

// A factory-managed follow-up resumes the piece's latest session in a turn named after the follow-up's subject, so repeating an
// uncertain send reuses its effect and never sends twice.
function resumption(ctx: PhaseContext, piece: PieceRecord, subject: string):
  { row: SessionRecord; turnId: string; effect: Effect } {
  const row = latestImplementer(ctx, piece);
  const turnId = subject.replaceAll(':', '-');
  return { row, turnId, effect: { kind: 'resume_session', subject: `turn:${row.id}:${turnId}` } };
}

function instructions(ctx: PhaseContext, piece: PieceRecord): string {
  const { run, store } = ctx;
  // A run implements pieces only after the requester approved a revision.
  const approved = store.revisions(run.id).find(({ decision }) => decision === 'approve') as RevisionRecord;
  const { pieceId: id, title, scope, acceptanceChecks, dependsOn } = piece;
  return implementerInstructions({
    workMode: 'factory_managed', piece: { id, title, scope, acceptanceChecks, dependsOn }, issueNumber: piece.issueNumber as number,
    parentNumber: run.parentIssueNumber, planSummary: approved.plan.summary, guidance: piece.retryGuidance,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
  });
}

// Records what the tasks API reported for the session: its state, when it was seen, and its usage once measured.
function observed(ctx: PhaseContext, row: SessionRecord, task: AgentTask, observationMarker: number): void {
  const measured = pickUsage(task.usage, null);
  if (measured) captureCost(ctx.store, row, measured.source, task.id, measured.usage, observationMarker);
  ctx.store.updateSession(row.id, {
    providerState: task.state, observedAt: ctx.now(), ...(measured && { usageSource: measured.source, usage: measured.usage }),
  });
}

// The first of the task's pull requests that is evidence for the piece: opened by the requester's task in the run's
// repository, and closing the piece's sub-issue. Titles, branch names and timing never link a pull request. Neither does one
// closed without merging, even one the piece once had, since the piece would only settle as closed again; a merged one is
// linked, so the piece settles as merged.
async function linkedPull(ctx: PhaseContext, piece: PieceRecord, task: AgentTask): Promise<PullInfo | null> {
  const { run, ports: { github } } = ctx;
  const expected = { issueNumber: piece.issueNumber as number, repoId: run.providerRepoId, requesterId: run.requesterGithubId };
  for (const number of task.pullNumbers) {
    const pull = await github.pull(number);
    if (pull === null || (pull.state === 'closed' && !pull.merged)) continue;
    const evidence = linkEvidence({ task, pull, closing: await github.closingIssueNumbers(number), expected });
    if (evidence.linked) return evidence.pull;
  }
  return null;
}

// When the session was last asked to go on, if it was since the row was created: a retry's follow-up (the attempt's assignedAt),
// or the review follow-up that a revising piece waits on. A finished state that the task reported before then belongs to the
// turn before it.
function followedUpAt(ctx: PhaseContext, piece: PieceRecord, row: SessionRecord): number | null {
  const retried = piece.assignedAt !== null && piece.assignedAt > row.createdAt ? piece.assignedAt : null;
  const followedUp = piece.state === 'revising'
    ? ctx.store.rounds(ctx.run.id, piece.pieceId).findLast(({ state }) => state === 'followed_up')?.updatedAt ?? null
    : null;
  return retried === null && followedUp === null ? null : Math.max(retried ?? 0, followedUp ?? 0);
}

// Whether a finished state that the task reported answers the session's latest follow-up (the task changed since it), and
// whether that follow-up's discount has expired: after 10 minutes, a session that never takes it up no longer holds its piece.
function followUpState(ctx: PhaseContext, task: AgentTask, since: number | null): { answered: boolean; expired: boolean } {
  return { answered: since === null || task.updatedAt > since, expired: since !== null && ctx.now() - since >= staleStateMs };
}

// Whether a failure that the task reported counts for the current turn.
function failedNow(ctx: PhaseContext, piece: PieceRecord, row: SessionRecord, task: AgentTask): boolean {
  const { answered, expired } = followUpState(ctx, task, followedUpAt(ctx, piece, row));
  return failedStates.has(task.state) && (answered || expired);
}

// Records the turn's latest tool category when it differs from the piece's latest activity.
function recordTool(ctx: PhaseContext, piece: PieceRecord, activity: readonly ActivityEvent[]): void {
  const label = activity.findLast(({ kind }) => kind === 'tool')?.label;
  if (label === undefined) return;
  const latest = ctx.store.activity(ctx.run.id, recentActivity).filter(({ pieceId }) => pieceId === piece.pieceId)
    .map((row) => row.label)[0];
  if (latest !== label) ctx.store.addActivity(ctx.run.id, 'tool', label, piece.pieceId);
}

// A refused start or retry fails the piece under its attempt's number, so Retry piece makes the next attempt. The row reserved
// for the attempt, if any, is retired with it.
function refused(ctx: PhaseContext, piece: PieceRecord, attempt: number, effect: Effect, code: string,
  row?: SessionRecord): void {
  const { run, store } = ctx;
  store.atomic(() => {
    store.updatePiece(run.id, piece.pieceId, { state: 'failed', blocker: 'implementer_failed', attempts: attempt }, ['filed']);
    if (row) store.updateSession(row.id, { active: false });
    note(ctx, piece, refusal({ ...effect, pieceId: piece.pieceId }, code));
  });
}

async function deliver(ctx: PhaseContext, piece: PieceRecord, { text, subject }: FollowUp): Promise<Delivery> {
  const { row, turnId, effect } = resumption(ctx, piece, subject);
  const result = await perform(ctx, piece, effect, async () => {
    await ctx.ports.sessions.send({ sessionId: row.sessionId as string, prompt: text, turnId }, ctx.signal);
    return turnId;
  });
  return { result, row, effect, sent: { pendingTurnId: turnId, readMarker: null, turnEndedAt: null } };
}

// Sends a follow-up. Once it is sent, the session's row is the piece's active implementer again; if it is refused, the row is
// retired, so the requester can retry the piece. A retry's follow-up concludes the retry's `attempt` in the same step.
async function followUp(ctx: PhaseContext, piece: PieceRecord, input: FollowUp, attempt?: number):
  Promise<'sent' | 'pending' | 'failed'> {
  const { run, store } = ctx;
  const { result, row, effect, sent } = await deliver(ctx, piece, input);
  if (result.status === 'failed') {
    store.atomic(() => {
      store.updateSession(row.id, { active: false });
      note(ctx, piece, refusal({ ...effect, pieceId: piece.pieceId }, result.code));
      if (attempt !== undefined) {
        store.updatePiece(run.id, piece.pieceId, { blocker: 'implementer_failed', attempts: attempt }, ['filed']);
      }
    });
    return 'failed';
  }
  if (proceed(ctx, result) === null) return 'pending';
  store.atomic(() => {
    store.updateSession(row.id, { ...sent, active: true });
    // Until the task changes after this moment, a finished state it reports is the one the retry continues from.
    if (attempt !== undefined) {
      store.updatePiece(run.id, piece.pieceId, { state: 'implementing', assignedAt: ctx.now(), attempts: attempt, retryGuidance: null }, ['filed']);
    }
  });
  return 'sent';
}

async function start(ctx: PhaseContext, piece: PieceRecord): Promise<void> {
  const { run, store, ports } = ctx;
  const attempt = piece.attempts + 1;
  // An active row is this attempt's own reservation from an earlier tick, so a lost or deferred start repeats it under the
  // same subject instead of reserving a second session.
  const row = store.activeSession(run.id, 'implementer', piece.pieceId) ?? store.addSession({
    runId: run.id, pieceId: piece.pieceId, role: 'implementer', workMode: 'factory_managed', model: run.implementer.model,
    reasoningEffort: run.implementer.reasoningEffort, sessionId: ctx.newId(), headSha: null, pendingTurnId: ctx.newId(),
  });
  const sessionId = row.sessionId as string;
  const effect: Effect = { kind: 'create_session', subject: `session:${row.id}` };
  const result = await perform(ctx, piece, effect, async () => {
    const { sessionUrl } = await ports.sessions.start({
      sessionId, branch: run.defaultBranch, model: row.model, reasoningEffort: row.reasoningEffort,
      prompt: instructions(ctx, piece), turnId: row.pendingTurnId as string,
    }, ctx.signal);
    store.updateSession(row.id, { sessionUrl: verifiedSessionUrl(run, { sessionId, sessionUrl }) });
    return sessionId;
  });
  if (result.status === 'failed') return refused(ctx, piece, attempt, effect, result.code, row);
  if (proceed(ctx, result) !== null) {
    store.updatePiece(run.id, piece.pieceId, { state: 'implementing', attempts: attempt, retryGuidance: null }, ['filed']);
  }
}

async function observe(ctx: PhaseContext, piece: PieceRecord): Promise<ImplementerObservation> {
  const { store, ports } = ctx;
  const row = store.activeSession(ctx.run.id, 'implementer', piece.pieceId);
  // A piece is implemented only through its session, so without one there is nothing left to wait for.
  if (!row) return { kind: 'failed', error: null };
  const observationMarker = costObservationMarker(store, row.runId, ctx.now());
  const task = await ports.tasks.task(row.sessionId as string);
  if (task) {
    observed(ctx, row, task, observationMarker);
    if (failedNow(ctx, piece, row, task)) return { kind: 'failed', error: task.error };
    if (task.state === 'waiting_for_user') return { kind: 'agent_waiting', url: row.sessionUrl };
  }
  // A turn seen to end isn't read again while its piece waits for the link to its pull request.
  if (row.turnEndedAt === null) {
    const read = await readSessionTurn(ctx, row, task, async () => instructions(ctx, piece));
    if (read.refused !== null) return { kind: 'failed', error: read.refused };
    const { turn } = read;
    if (turn.status !== 'ended') {
      if (turn.status === 'pending') recordTool(ctx, piece, turn.activity);
      return turnStopped(ctx, row, task, turn) ? { kind: 'failed', error: stoppedTurn } : working;
    }
    // The tasks API's usage wins; the SDK's sample stands in only while the session has none from it.
    const sample = pickUsage(task?.usage ?? null, turn.usage);
    if (sample?.source === 'sdk' && row.usageSource !== 'tasks_api') {
      store.updateSession(row.id, { usageSource: 'sdk', usage: sample.usage });
    }
  }
  // A piece links at most one pull request: once it has one, every later turn (a revision or a retry) continues it.
  if (piece.prNumber !== null) return { kind: 'turn_ended', pull: await ports.github.pull(piece.prNumber) };
  return awaitLink(ctx, piece, row, task);
}

// The open pull request that the piece's latest session opened without linking it, or null. A retry asks that session to
// make it close the sub-issue, so the piece never gets a second pull request.
async function unlinked(ctx: PhaseContext, piece: PieceRecord): Promise<number | null> {
  const row = ctx.store.sessions(ctx.run.id).findLast(({ role, pieceId }) => role === 'implementer' && pieceId === piece.pieceId);
  const observationMarker = costObservationMarker(ctx.store, ctx.run.id, ctx.now());
  const task = row && await ctx.ports.tasks.task(row.sessionId as string);
  if (row && task) {
    const measured = pickUsage(task.usage, null);
    if (measured) captureCost(ctx.store, row, measured.source, task.id, measured.usage, observationMarker);
  }
  for (const number of task?.pullNumbers ?? []) {
    if ((await ctx.ports.github.pull(number))?.state === 'open') return number;
  }
  return null;
}

// Only a first turn links a pull request, and only on full evidence. GitHub may list the task or its pull request a while after
// the turn ends, so the piece waits for the link for a bounded time from when the factory saw the turn end. A pull request the
// session opened without closing the sub-issue is named when the wait ends.
async function awaitLink(ctx: PhaseContext, piece: PieceRecord, row: SessionRecord, task: AgentTask | null):
  Promise<ImplementerObservation> {
  const pull = task && await linkedPull(ctx, piece, task);
  if (pull) return { kind: 'turn_ended', pull };
  const endedAt = row.turnEndedAt ?? ctx.now();
  if (row.turnEndedAt === null) ctx.store.updateSession(row.id, { turnEndedAt: endedAt });
  if (ctx.now() - endedAt < linkWaitMs) return working;
  const opened = task?.pullNumbers[0];
  return {
    kind: 'failed',
    error: opened === undefined ? 'Ended without a pull request' : `Opened PR #${opened}, which doesn't close #${piece.issueNumber}`,
  };
}

// Factory-managed piece work. Every effect of an attempt is numbered `attempts + 1`, and the update that concludes the attempt
// stores that number. A pending attempt therefore repeats under the same subjects, and a concluded one is never repeated.
export function createWorkMode(mode: WorkMode = 'factory_managed'): WorkModeStrategy {
  return {
    conflictResolution: mode === 'github_managed',
    additionalPass: mode === 'github_managed',
    start,
    observe,
    followUp: (ctx, piece, input) => followUp(ctx, piece, input),
    async retry(ctx, piece) {
      const attempt = piece.attempts + 1;
      const subject = `mention:${piece.pieceId}:retry-${attempt}`;
      if (piece.prNumber !== null) {
        await followUp(ctx, piece, { text: retryFollowUpText('Continue this piece on its pull request.', piece.retryGuidance), subject }, attempt);
        return;
      }
      const opened = await unlinked(ctx, piece);
      const { effect } = resumption(ctx, piece, subject);
      // Once a retry has asked the session to link its pull request, or may have, the attempt stays with that session even if
      // the pull request is closed or a read misses it: a new session could open a second pull request.
      if (opened === null && !ctx.effects.attempted(ctx, effect.kind, effect.subject)) return start(ctx, piece);
      // A follow-up already under way is never sent again, so only a first send needs the pull request's number.
      const issue = `#${piece.issueNumber}`;
      const pullRequest = opened === null ? 'your pull request' : `pull request #${opened}`;
      const text = retryFollowUpText(`Make ${pullRequest} close ${issue}: add "Closes ${issue}" to its description.`, piece.retryGuidance);
      await followUp(ctx, piece, { text, subject }, attempt);
    },
  };
}
