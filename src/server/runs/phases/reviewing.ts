import { findingsComment, followUp, marker, reviewerPrompt } from '../instructions.js';
import type { Phase, PhaseContext } from '../phase.js';
import { effect, gates, holdVisualEvidence, readChecks, visualEvidenceProblem, type Checks } from '../pull-checks.js';
import { nextReviewStep } from '../review-policy.js';
import { readSessionTurn } from '../turns.js';
import type { AgentTaskState, PieceRecord, PullInfo, RevisionRecord, RoundRecord, SessionRecord, Verdict } from '../types.js';
import { pickUsage } from '../usage.js';
import { captureCost, costObservationMarker } from '../costs.js';
import { parseVerdict } from '../verdict.js';

type Piece = PieceRecord & { prNumber: number; headSha: string };
type Reviewed = RoundRecord & { verdict: Verdict };

const failedTasks = new Set<AgentTaskState>(['failed', 'timed_out', 'cancelled']);
const busyTasks = new Set<AgentTaskState>(['queued', 'in_progress']);
// A review whose turn is lost, or whose reviewer stopped without ending it, fails once its round is this old.
const stalledAfterMs = 600_000;
// A head is reviewed once: a round under way, or one that ended other than failed or discarded, holds it.
const headRounds = new Set<RoundRecord['state']>(['reviewing', 'posted', 'followed_up', 'concluded']);

// A piece's pull request and head are saved together. Pieces waiting for workflow or deployment approval are still reviewed;
// any other blocker waits for the requester.
const reviewable = (piece: PieceRecord): piece is Piece => piece.state === 'in_review' && piece.prNumber !== null &&
  (piece.blocker === null || gates.has(piece.blocker));
const hasVerdict = (round: RoundRecord): round is Reviewed => round.verdict !== null;
const activeReviewers = (ctx: PhaseContext, piece: Piece) => ctx.store.sessions(ctx.run.id)
  .filter(({ role, pieceId, active }) => role === 'reviewer' && pieceId === piece.pieceId && active);

// A new head discards the rounds still under way on the old one and stops their reviewers. Its checks get a wait of their own.
function moveHead(ctx: PhaseContext, piece: Piece, pull: PullInfo): Piece {
  const { run, store } = ctx;
  const patch = { headSha: pull.headSha, checksWaitStartedAt: null };
  store.atomic(() => {
    store.updatePiece(run.id, piece.pieceId, patch);
    for (const { attempt, state } of store.rounds(run.id, piece.pieceId)) {
      if (state === 'reviewing' || state === 'posted') store.updateRound(run.id, piece.pieceId, attempt, { state: 'discarded' });
    }
    for (const reviewer of activeReviewers(ctx, piece)) store.updateSession(reviewer.id, { active: false });
  });
  return { ...piece, ...patch };
}

// The reviewer failed or couldn't start. Retry review needs the reviewer inactive.
function failReview(ctx: PhaseContext, piece: Piece, reviewerId: string, attempt?: number, note?: string | null): void {
  const { run, store } = ctx;
  store.atomic(() => {
    if (attempt !== undefined) store.updateRound(run.id, piece.pieceId, attempt, { state: 'failed' });
    store.updateSession(reviewerId, { active: false });
    store.updatePiece(run.id, piece.pieceId, { blocker: 'reviewer_failed' });
    if (note) store.addActivity(run.id, 'note', note, piece.pieceId);
  });
}

function discard(ctx: PhaseContext, piece: Piece, round: RoundRecord): void {
  ctx.store.updateRound(ctx.run.id, piece.pieceId, round.attempt, { state: 'discarded' });
}

// The reviewer's instructions for the head it reviews. A run reaches review only once the requester approved a revision.
function promptFor(ctx: PhaseContext, piece: Piece, headSha: string): string {
  const approved = ctx.store.revisions(ctx.run.id).find(({ decision }) => decision === 'approve') as RevisionRecord;
  const { pieceId: id, title, scope, acceptanceChecks, dependsOn } = piece;
  return reviewerPrompt({
    piece: { id, title, scope, acceptanceChecks, dependsOn }, planSummary: approved.plan.summary, pullNumber: piece.prNumber,
    headSha, visualEvidence: ctx.visualEvidenceEnabled !== false,
  });
}

// Starts a reviewer on the pull request's head branch, or confirms that it started, then opens its round. The session and
// first turn IDs are reserved with the reviewer's row, so a retry never starts a second session.
async function startRound(ctx: PhaseContext, piece: Piece, pull: PullInfo): Promise<void> {
  const { run, store } = ctx;
  const reviewer = store.activeSession(run.id, 'reviewer', piece.pieceId) ?? store.addSession({
    runId: run.id, pieceId: piece.pieceId, role: 'reviewer', workMode: 'factory_managed', model: run.reviewer.model,
    reasoningEffort: run.reviewer.reasoningEffort, sessionId: ctx.newId(), headSha: piece.headSha, pendingTurnId: ctx.newId(),
  });
  const sessionId = reviewer.sessionId as string;
  const started = await effect(ctx, piece, 'create_session', `session:${reviewer.id}`, async () => {
    const { sessionUrl } = await ctx.ports.sessions.start({
      sessionId, branch: pull.headRef, model: reviewer.model, reasoningEffort: reviewer.reasoningEffort,
      prompt: promptFor(ctx, piece, piece.headSha), turnId: reviewer.pendingTurnId as string,
    }, ctx.signal);
    store.updateSession(reviewer.id, { sessionUrl });
    return sessionId;
  }, (note) => failReview(ctx, piece, reviewer.id, undefined, note));
  if (started === null) return;
  store.addRound({ runId: run.id, pieceId: piece.pieceId, headSha: piece.headSha, reviewerSession: reviewer.id });
}

// Reads the reviewer's verdict. Returns the round with its verdict saved, or null while it waits, or once it failed or was
// discarded.
async function readVerdict(ctx: PhaseContext, piece: Piece, round: RoundRecord): Promise<Reviewed | null> {
  const { run, store, ports } = ctx;
  const reviewer = store.sessions(run.id).find(({ id }) => id === round.reviewerSession) as SessionRecord;
  const observationMarker = costObservationMarker(store, reviewer.runId, ctx.now());
  const task = await ports.tasks.task(reviewer.sessionId as string);
  if (task) {
    const measured = pickUsage(task.usage, null);
    if (measured) captureCost(store, reviewer, measured.source, task.id, measured.usage, observationMarker);
    store.updateSession(reviewer.id, {
      providerState: task.state, observedAt: ctx.now(), ...(measured && { usageSource: measured.source, usage: measured.usage }),
    });
    if (failedTasks.has(task.state)) {
      failReview(ctx, piece, reviewer.id, round.attempt, task.error);
      return null;
    }
  }
  const read = await readSessionTurn(ctx, reviewer, task, async () => promptFor(ctx, piece, round.headSha));
  if (read.refused !== null) {
    failReview(ctx, piece, reviewer.id, round.attempt, read.refused);
    return null;
  }
  const { turn } = read;
  if (turn.status !== 'ended') {
    const stalled = turn.status === 'missing' || (task !== null && !busyTasks.has(task.state));
    if (stalled && ctx.now() - round.createdAt >= stalledAfterMs) failReview(ctx, piece, reviewer.id, round.attempt);
    return null;
  }
  const parsed = parseVerdict(turn.text);
  if (!parsed.ok) {
    failReview(ctx, piece, reviewer.id, round.attempt);
    return null;
  }
  store.updateSession(reviewer.id, { active: false });
  // A verdict counts only for the head it reviewed.
  if ((await ports.github.pull(piece.prNumber))?.headSha !== round.headSha) {
    discard(ctx, piece, round);
    return null;
  }
  store.updateRound(run.id, piece.pieceId, round.attempt, { verdict: parsed.verdict });
  return { ...round, verdict: parsed.verdict };
}

// Posts the round's findings on the pull request as the requester, once its verdict is in. Returns the posted round, or null
// while it waits, or once it failed or was discarded.
async function postFindings(ctx: PhaseContext, piece: Piece, round: RoundRecord): Promise<Reviewed | null> {
  const { run, store, ports: { github } } = ctx;
  const reviewed = hasVerdict(round) ? round : await readVerdict(ctx, piece, round);
  if (!reviewed) return null;
  const subject = `findings:${piece.pieceId}:${reviewed.attempt}`;
  const body = findingsComment({
    attempt: reviewed.attempt, headSha: reviewed.headSha, verdict: reviewed.verdict, reviewerModel: run.reviewer.model,
    marker: marker(run.id, subject),
  });
  const act = async () => (await github.createComment(piece.prNumber, body)).id;
  const commentId = await effect(ctx, piece, 'post_comment', subject, act,
    (note) => failReview(ctx, piece, reviewed.reviewerSession, reviewed.attempt, note));
  if (commentId === null) return null;
  store.updateRound(run.id, piece.pieceId, reviewed.attempt, { state: 'posted', commentId });
  return { ...reviewed, state: 'posted', commentId };
}

// Acts on a posted verdict and the head's checks. Once the piece leaves review, its wait for workflow approval ends too.
async function actOnVerdict(ctx: PhaseContext, piece: Piece, round: Reviewed, checks: Checks): Promise<void> {
  const { run, store } = ctx;
  const { verdict, findings } = round.verdict;
  const step = nextReviewStep({
    verdict, checks: checks.state, roundsUsed: piece.roundsUsed, checksWaitStartedAt: piece.checksWaitStartedAt, now: ctx.now(),
  });
  if (step === 'wait_for_checks') {
    // The bounded wait is for pending checks. Checks held for approval wait on the requester, and their wait starts once
    // GitHub runs them.
    const startedAt = checks.state === 'pending' ? piece.checksWaitStartedAt ?? ctx.now() : null;
    if (startedAt !== piece.checksWaitStartedAt) store.updatePiece(run.id, piece.pieceId, { checksWaitStartedAt: startedAt });
    return;
  }
  if (step !== 'follow_up') {
    const pull = await ctx.ports.github.pull(piece.prNumber);
    if (!pull || pull.headSha !== round.headSha) return discard(ctx, piece, round);
    const problem = await visualEvidenceProblem(ctx, pull, piece.issueNumber);
    if (problem !== null) return holdVisualEvidence(ctx, problem);
    // Out of rounds, the findings and failing checks stay open, and this round doesn't count.
    const openFindings = step === 'ready' ? 0 : findings.length + checks.failing.length;
    store.atomic(() => {
      store.updatePiece(run.id, piece.pieceId, { state: 'ready', openFindings, blocker: null });
      store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'concluded' });
    });
    return;
  }
  if ((await ctx.ports.github.pull(piece.prNumber))?.headSha !== round.headSha) return discard(ctx, piece, round);
  // The subject names the round, so a follow-up retried after an uncertain send is never sent twice.
  const subject = `mention:${piece.pieceId}:${round.attempt}`;
  const text = followUp({ workMode: run.workMode, findings, failingChecks: checks.failing, marker: marker(run.id, subject) });
  const outcome = await ctx.workMode.followUp(ctx, piece, { text, subject });
  if (outcome === 'failed') {
    // The round ends with its refused follow-up, so the piece is reviewed afresh, with a wait of its own for the checks, once
    // it is back in review.
    store.atomic(() => {
      store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'failed' });
      store.updatePiece(run.id, piece.pieceId, { blocker: 'implementer_failed', checksWaitStartedAt: null });
    });
  }
  if (outcome !== 'sent') return;
  store.atomic(() => {
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'followed_up', counted: true });
    store.updatePiece(run.id, piece.pieceId, {
      state: 'revising', roundsUsed: piece.roundsUsed + 1, checksWaitStartedAt: null, blocker: null,
    });
  });
}

async function review(ctx: PhaseContext, stored: Piece): Promise<void> {
  const { run, store, ports: { github } } = ctx;
  const pull = await github.pull(stored.prNumber);
  // The implementing phase settles merged and closed pull requests.
  if (!pull || pull.state !== 'open') return;
  const piece = pull.headSha === stored.headSha ? stored : moveHead(ctx, stored, pull);
  const checks = await readChecks(ctx, piece, { number: piece.prNumber, headSha: piece.headSha });
  const round = store.rounds(run.id, piece.pieceId)
    .find(({ headSha, state }) => headSha === piece.headSha && headRounds.has(state));
  if (!round) return startRound(ctx, piece, pull);
  const current = round.state === 'reviewing' ? await postFindings(ctx, piece, round) : round;
  if (current?.state === 'posted' && hasVerdict(current)) await actOnVerdict(ctx, piece, current, checks);
}

// Reviews each in-review piece's pull request at its current head with the run's reviewer, posts the findings, and follows up
// through the run's work mode. It approves the workflow runs that GitHub holds on Copilot's pushes, as the requester.
export const reviewing: Phase = async (ctx) => {
  for (const piece of ctx.store.pieces(ctx.run.id).filter(reviewable)) await review(ctx, piece);
};
