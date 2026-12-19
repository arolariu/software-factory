import { createHash } from 'node:crypto';
import Value from 'typebox/value';
import { classifyFrontendWorkItem } from '../../instructions/visual-evidence-policy.js';
import { legacyPlanV1Schema, planDocumentV2Schema } from '../../instructions/plan-v2.js';
import { verdictProblemNote } from '../../instructions/verdict-v2.js';
import type { PiecePatch } from '../../store/store.js';
import { copilotReviewSubject, copilotReviewWaitMs, proceed } from '../../effects-runner.js';
import { decisionComment } from '../../instructions/shared-instructions.js';
import type { Phase, PhaseContext } from '../../phase.js';
import { bindScope } from '../../instructions/phase-contract.js';
import {
  canEnterConflictStage, canStartPiece, classifyFixCompletion, compareTurn, holdHandoff, postedReviewCurrent,
  prepareReviewStart, restorePieceDecision, stillAtHead, validPull,
} from '../../phase-handoffs.js';
import { gates } from '../../pull-checks.js';
import {
  carriesNativeReview, hasNativeMarker, reassessedNativeReview, recordNativeReview, type CompletedReview,
} from '../../native-review.js';
import { recordedVerdict } from '../../review-evidence.js';
import { currentPiece, pieceOrder } from '../../review-policy.js';
import {
  actOnVerdict, canSettlePieceTurn, discardPostedReview, finishFix, recoverOwnerFix, unavailableReview, type ReviewFix,
} from '../../review-tick.js';
import {
  runLimits, type CopilotReviewFeedback, type CopilotReviewObservation, type PieceBlocker, type PieceRecord, type PullInfo,
  type RevisionRecord, type RoundRecord, type RunRecord, type SessionRecord, type Verdict,
} from '../../types.js';
import { progressOf, taskTakenUp, type Progress } from './copilot-sessions.js';
import { readVerdict, reviewPath } from './documents.js';
import { renderGitHubInstruction } from './instructions.js';
import { fixMentionSubject, mention, postComment, retire } from './mentions.js';
import { recordHead, watchPull } from './pull.js';
import { ApiFailure } from '../../../../core/http/problems.js';
import { enterConflictStage } from './conflicts.js';

/** The notes a piece gets, besides those of the requests that fail. */
export const pieceNotes = {
  // Older runs can still contain these informational notes.
  planChanged: 'The plan documents changed after approval.',
  reviewChangedCode: 'The last review also changed code.',
  noChanges: 'Copilot made no changes',
  instructionTooLarge: 'Piece instructions exceed the comment limit.',
} as const;

type PostedFix = { piece: PieceRecord; round: RoundRecord & { verdict: Verdict }; reconcile: 'native' | 'mention' };

// The current piece moves on while it waits for nothing, or only for the requester on GitHub, where the wait ends by itself.
// Any other blocker waits for a retry or a recheck.
const moving = new Set<PieceBlocker | null>([null, 'agent_waiting', ...gates]);
const cleared = { attentionCode: null, attentionNote: null } as const;
const parked = ({ state, attentionCode }: RunRecord) => state === 'needs_attention' && attentionCode === 'PIECES_BLOCKED';
const incompatiblePlanCode = 'PLAN_INCOMPATIBLE';
const incompatiblePlanNote =
  'This run was approved with an incompatible legacy plan schema. Stop this run and start a new run to replan.';
const priorReviewStates = new Set<RoundRecord['state']>(['posted', 'followed_up', 'concluded']);
const maxFeedbackPathChars = 300;
const fixSubject = (piece: PieceRecord, round: RoundRecord, decisionId?: string) =>
  fixMentionSubject(piece.pieceId, round.attempt, decisionId);
/** Builds the `@copilot` comment subject for remediating native Copilot PR review findings. */
export const apiFixSubject = (piece: PieceRecord, round: RoundRecord, pullNumber: number) => {
  const key = JSON.stringify([pullNumber, round.apiReviewProviderRef, round.apiReviewHeadSha]);
  return `mention:fix:${piece.pieceId}:${round.attempt}:${createHash('sha256').update(key).digest('hex')}`;
};
/** Returns `true` when `subject` matches a native Copilot PR review remediation turn. */
export const isApiFixSubject = (
  piece: PieceRecord, round: RoundRecord, pullNumber: number, subject: string | null, decisionId?: string,
) => subject === fixSubject(piece, round, decisionId) || (!decisionId && subject === apiFixSubject(piece, round, pullNumber));

function holdIncompatiblePlan(ctx: PhaseContext): void {
  const { run, store } = ctx;
  store.atomic(() => {
    for (const session of store.sessions(run.id).filter(({ active }) => active)) retire(ctx, session);
    if (store.transition(run.id, ['working', 'needs_attention'], 'needs_attention', {
      attentionCode: incompatiblePlanCode,
      attentionNote: incompatiblePlanNote,
    })) {
      store.addActivity(run.id, 'note', incompatiblePlanNote);
    }
  });
}

function pieceInstructionContext(ctx: PhaseContext, piece: PieceRecord) {
  const { run, store } = ctx;
  const approvedPlan = store.revisions(run.id).find(({ decision }) => decision === 'approve')?.plan;
  const ordered = pieceOrder(store.pieces(run.id));
  const index = ordered.findIndex(({ pieceId }) => pieceId === piece.pieceId) + 1;
  const pieceProgress = ordered.map((item) => ({
    id: item.pieceId,
    title: item.title,
    status: item.pieceId === piece.pieceId
      ? 'current' as const
      : item.state === 'ready'
        ? 'completed' as const
        : item.state === 'skipped'
          ? 'skipped' as const
          : 'upcoming' as const,
    dependsOn: item.dependsOn,
  }));

  if (Value.Check(planDocumentV2Schema, approvedPlan)) {
    const approvedPiece = approvedPlan.pieces.find(({ id }) => id === piece.pieceId);
    if (!approvedPiece) return null;
    return {
      piece: {
        id: approvedPiece.id,
        title: approvedPiece.title,
        scope: approvedPiece.scope,
        targetPaths: approvedPiece.targetPaths,
        acceptanceChecks: approvedPiece.acceptanceChecks,
        verification: approvedPiece.verification,
        dependsOn: approvedPiece.dependsOn,
        visualEvidenceRequired: approvedPiece.visualEvidenceRequired,
      },
      planContext: {
        summary: approvedPlan.summary,
        goal: approvedPlan.goal,
        nonGoals: approvedPlan.nonGoals,
        constraints: approvedPlan.constraints,
      },
      piecePosition: { index, total: ordered.length },
      pieceProgress,
    };
  }

  if (Value.Check(legacyPlanV1Schema, approvedPlan)) {
    const approvedPiece = approvedPlan.pieces.find(({ id }) => id === piece.pieceId);
    if (!approvedPiece) return null;
    return {
      piece: {
        id: approvedPiece.id,
        title: approvedPiece.title,
        scope: approvedPiece.scope,
        acceptanceChecks: approvedPiece.acceptanceChecks,
        dependsOn: approvedPiece.dependsOn,
        visualEvidenceRequired: classifyFrontendWorkItem({
          labels: [],
          title: approvedPiece.title,
          body: approvedPiece.scope,
        }).isFrontendRelated,
      },
      planContext: {
        summary: approvedPlan.summary,
      },
      piecePosition: { index, total: ordered.length },
      pieceProgress,
    };
  }

  return null;
}

function previousReviewPath(issueNumber: number, pieceId: string, rounds: readonly RoundRecord[]): string | null {
  const prior = rounds.findLast(({ state }) => priorReviewStates.has(state));
  return prior === undefined ? null : reviewPath(issueNumber, pieceId, prior.attempt);
}

function normalizeReviewFeedback(feedback: readonly CopilotReviewFeedback[]): CopilotReviewFeedback[] {
  return feedback.map(({ source, body, path, line }) => {
    const validLine = line !== undefined && Number.isInteger(line) && line >= 1 ? line : undefined;
    if (path !== undefined && path.length > maxFeedbackPathChars) {
      return {
        source,
        body: `Path: ${path}\n${body}`,
        ...(validLine !== undefined && { line: validLine }),
      };
    }
    return {
      source,
      body,
      ...(path !== undefined && path.length > 0 && { path }),
      ...(validLine !== undefined && { line: validLine }),
    };
  });
}

export { pieceOrder };

// Ends a request without its work. The piece waits for the requester's retry, which is offered once the request's row is
// retired, and the round the request belonged to fails.
function block(ctx: PhaseContext, piece: PieceRecord, patch: PiecePatch,
  ended: { row?: SessionRecord; round?: number; note?: string; observedFailure?: boolean }): void {
  const { run, store } = ctx;
  store.atomic(() => {
    if (ended.row !== undefined) retire(ctx, ended.row, ended.observedFailure ? 'failure' : undefined);
    if (ended.round !== undefined) store.updateRound(run.id, piece.pieceId, ended.round, { state: 'failed' });
    store.updatePiece(run.id, piece.pieceId, patch);
    if (ended.note !== undefined) store.addActivity(run.id, 'note', ended.note, piece.pieceId);
  });
}

// Follows the session of a request that was sent. The piece waits for the requester while the session does, and stops once
// it doesn't; its other blockers belong to other steps.
async function observe(ctx: PhaseContext, piece: PieceRecord, row: SessionRecord, pull: PullInfo): Promise<Progress> {
  const progress = await progressOf(ctx, row, pull);
  const blocker = progress.kind === 'agent_waiting' ? 'agent_waiting'
    : piece.blocker === 'agent_waiting' ? null : piece.blocker;
  if (blocker !== piece.blocker) ctx.store.updatePiece(ctx.run.id, piece.pieceId, { blocker });
  return progress;
}

// Asks Copilot to implement the piece under its next attempt. A refused request counts as an attempt too, so Retry piece asks
// under a subject of its own.
async function requestImplementation(ctx: PhaseContext, piece: PieceRecord, pull: PullInfo): Promise<void> {
  const { run, store } = ctx;
  const attempts = piece.attempts + 1;
  const context = pieceInstructionContext(ctx, piece);
  if (context === null) return holdIncompatiblePlan(ctx);
  const rendered = renderGitHubInstruction({
    pass: 'implement_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    keepDraft: pull.draft,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
    piece: context.piece,
    planContext: context.planContext,
    piecePosition: context.piecePosition,
    pieceProgress: context.pieceProgress,
    retryGuidance: piece.retryGuidance,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    const row = store.activeSession(run.id, 'implementer', piece.pieceId);
    return block(ctx, piece, { blocker: 'implementer_failed', attempts }, {
      ...(row && { row }), note: pieceNotes.instructionTooLarge,
    });
  }
  const posted = await mention(ctx, pull, {
    role: 'implementer', pieceId: piece.pieceId, subject: `mention:implement:${piece.pieceId}:${attempts}`,
    body: rendered.text, startsPiece: true,
  });
  if (posted.status === 'sent') {
    store.updatePiece(run.id, piece.pieceId, { state: 'implementing', attempts, assignedAt: ctx.now(), blocker: null, retryGuidance: null });
  } else if (posted.status === 'failed') {
    block(ctx, piece, { blocker: 'implementer_failed', attempts }, { note: posted.note });
  }
}

// Follows the session that implements or fixes the piece, then compares the head its request was made at with the head now.
// Even a completed provider task needs a complete comparison from the original request head.
async function followImplementer(ctx: PhaseContext, piece: PieceRecord, pull: PullInfo): Promise<void> {
  const { run, store } = ctx;
  const row = store.activeSession(run.id, 'implementer', piece.pieceId);
  const grant = store.reviewControl(run.id, piece.pieceId)?.decision;
  if (grant?.disposition === 'claimed' && (!row || ctx.effects.hasUncertainWrite(run.id))) {
    await recoverOwnerFix(ctx, piece, pull);
    return;
  }
  const remediation = store.rounds(run.id, piece.pieceId).findLast((round) =>
    round.state === 'followed_up' && round.apiReviewStatus === 'completed' &&
    (round.apiReviewFindingCount ?? 0) > 0 &&
    (row === undefined || isApiFixSubject(piece, round, pull.number, row.pendingTurnId, grant?.id)));
  const failRemediation = (observedFailure = false) => block(ctx, piece, { state: 'in_review', blocker: 'reviewer_failed' }, {
    ...(row && { row }), round: remediation!.attempt, note: 'Copilot remediation: failed; retry review.', observedFailure,
  });
  if (remediation && !row) return failRemediation();
  // The piece's request always has an active row here. Without one, nothing is left to follow, so Retry piece asks again.
  if (row === undefined) return block(ctx, piece, { blocker: 'implementer_failed' }, {});
  const progress = await observe(ctx, piece, row, pull);
  if (progress.kind !== 'ended' && progress.kind !== 'failed') return;
  if (grant && progress.kind === 'failed' && await recoverOwnerFix(ctx, piece, pull)) return;
  if (remediation && progress.kind === 'ended') {
    const current = await ctx.ports.github.pull(pull.number);
    if (current === null || current.state !== 'open') return;
    pull = current;
  }
  const pass = piece.state === 'revising' ? 'fix_piece' : 'implement_piece';
  const scope = bindScope({ pass, issueNumber: run.parentIssueNumber });
  const diff = await compareTurn(ctx.ports.github, scope, row.headSha, pull.headSha, false);
  if (diff.kind === 'outside' || diff.kind === 'incomplete' || !await stillAtHead(ctx.ports.github, run, pull)) {
    return holdHandoff(ctx, diff.kind === 'outside' ? diff : { kind: 'incomplete' }, {
      pass, row, pull, startSha: row.headSha,
    });
  }
  if (progress.kind === 'failed') return remediation ? failRemediation(true)
    : block(ctx, piece, { blocker: 'implementer_failed' }, { row, note: progress.note, observedFailure: true });
  let unchangedAttempt: number | undefined;
  if (diff.kind === 'empty' && pass === 'fix_piece' && row.headSha === pull.headSha && row.pendingTurnId &&
      ctx.effects.confirmedAt(ctx, 'post_comment', row.pendingTurnId) !== null) {
    const current = store.activeSession(run.id, 'implementer', piece.pieceId);
    const round = store.rounds(run.id, piece.pieceId).at(-1);
    if (current?.id === row.id && current.providerState === 'completed' && current.sessionId &&
        taskTakenUp(store, current, { id: current.sessionId, state: current.providerState }) &&
        round?.state === 'followed_up' && isApiFixSubject(piece, round, pull.number, row.pendingTurnId, grant?.id)) {
      const proof = classifyFixCompletion({
        completed: true, startSha: row.headSha, resultSha: pull.headSha, ...await ctx.ports.github.compare(row.headSha, pull.headSha),
      });
      if (proof !== 'unchanged' || !await stillAtHead(ctx.ports.github, run, pull)) {
        return holdHandoff(ctx, { kind: 'incomplete' }, {
          pass, row, pull, startSha: row.headSha, attempt: round.attempt,
        });
      }
      unchangedAttempt = round.attempt;
    }
  }
  if (diff.kind === 'empty' && !unchangedAttempt) {
    if (grant && await recoverOwnerFix(ctx, piece, pull)) return;
    if (remediation) return failRemediation();
    return block(ctx, piece, { blocker: 'implementer_failed' }, { row, note: pieceNotes.noChanges });
  }
  store.atomic(() => {
    if (pass === 'fix_piece' && !finishFix(ctx, piece, row, unchangedAttempt)) return;
    retire(ctx, row);
    recordHead(ctx, pull);
    store.updatePiece(run.id, piece.pieceId, { state: 'in_review', blocker: null, checksWaitStartedAt: null });
    if (remediation) {
      store.updateRound(run.id, piece.pieceId, remediation.attempt, { state: 'concluded' });
      store.addActivity(run.id, 'note', 'Copilot remediation: succeeded', piece.pieceId);
    }
  });
}

// Asks Copilot to review the piece under the next round, whose number names the review file. A refused request uses up its
// round's number too, so Retry review asks under a subject, and for a file, of its own.
async function requestReview(ctx: PhaseContext, piece: PieceRecord, pull: PullInfo,
  rounds: readonly RoundRecord[]): Promise<void> {
  const { run, store, effects } = ctx;
  const attempt = Math.max(0, ...rounds.map((round) => round.attempt)) + 1;
  const subject = `mention:review:${piece.pieceId}:${attempt}`;
  const path = reviewPath(run.parentIssueNumber, piece.pieceId, attempt);
  const prev = previousReviewPath(run.parentIssueNumber, piece.pieceId, rounds);
  const attempted = effects.attempted(ctx, 'post_comment', subject);
  let activeRow = store.activeSession(run.id, 'reviewer', piece.pieceId);
  if (!attempted && activeRow?.pendingTurnId === subject && activeRow.headSha !== null && activeRow.headSha !== pull.headSha) {
    retire(ctx, activeRow);
    activeRow = undefined;
  }
  const reviewHeadSha = attempted && activeRow?.pendingTurnId === subject && activeRow.headSha !== null
    ? activeRow.headSha : pull.headSha;
  const context = pieceInstructionContext(ctx, piece);
  if (context === null) return holdIncompatiblePlan(ctx);
  const rendered = renderGitHubInstruction({
    pass: 'review_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    headSha: reviewHeadSha,
    reviewPath: path,
    ...(prev !== null && { previousReviewPath: prev }),
    round: attempt,
    fixRoundsUsed: piece.roundsUsed,
    maxFixRounds: runLimits.maxReviewRounds,
    keepDraft: pull.draft,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
    piece: context.piece,
    planContext: context.planContext,
    piecePosition: context.piecePosition,
    pieceProgress: context.pieceProgress,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    return block(ctx, piece, { blocker: 'reviewer_failed' }, {
      ...(activeRow && { row: activeRow }), note: pieceNotes.instructionTooLarge,
    });
  }
  const posted = await mention(ctx, pull, {
    role: 'reviewer', pieceId: piece.pieceId, subject,
    body: rendered.text,
  });
  if (posted.status === 'pending') return;
  store.atomic(() => {
    const round = store.addRound({
      runId: run.id, pieceId: piece.pieceId, headSha: posted.row.headSha as string, reviewerSession: posted.row.id,
    });
    if (posted.status === 'failed') {
      block(ctx, piece, { blocker: 'reviewer_failed' }, { round: round.attempt, note: posted.note });
    }
  });
}

// The review document lives on the successor; the verdict names the reviewed code, not its own commit.
async function followReviewer(ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, pull: PullInfo): Promise<void> {
  const { run, store } = ctx;
  const row = store.sessions(run.id).find(({ id }) => id === round.reviewerSession);
  // A round under way always has its request's active row. Without it, nothing is left to follow, so Retry review asks again.
  if (!row?.active) return block(ctx, piece, { blocker: 'reviewer_failed' }, { round: round.attempt });
  const progress = await observe(ctx, piece, row, pull);
  if (progress.kind !== 'ended' && progress.kind !== 'failed') return;
  const path = reviewPath(run.parentIssueNumber, piece.pieceId, round.attempt);
  const scope = bindScope({ pass: 'review_piece', issueNumber: run.parentIssueNumber, pieceId: piece.pieceId, round: round.attempt });
  const binding = { pass: 'review_piece', row, pull, startSha: round.headSha, attempt: round.attempt } as const;
  if (round.headSha !== row.headSha) return holdHandoff(ctx, { kind: 'incomplete' }, binding);
  const diff = await compareTurn(ctx.ports.github, scope, round.headSha, pull.headSha);
  if (diff.kind === 'outside' || diff.kind === 'incomplete') return holdHandoff(ctx, diff, binding);
  const applyStart = await prepareReviewStart(ctx, round);
  if (!applyStart) return holdHandoff(ctx, { kind: 'incomplete' }, binding);
  // Even a missing document must settle the verified review baseline before the next attempt.
  const read = progress.kind === 'failed' || diff.kind === 'empty'
    ? { ok: false as const, note: progress.kind === 'failed' ? progress.note : verdictProblemNote('REVIEW_FILE_MISSING', path) }
    : await readVerdict(ctx, path, pull.headSha, {
      pieceId: piece.pieceId,
      round: round.attempt,
      headSha: round.headSha,
      acceptanceCheckCount: piece.acceptanceChecks.length,
    });
  if (!await stillAtHead(ctx.ports.github, run, pull)) return holdHandoff(ctx, { kind: 'incomplete' }, binding);
  store.atomic(() => {
    if (!canSettlePieceTurn(ctx, piece)) return;
    const verified = applyStart();
    const native = verified && reassessedNativeReview(verified, round, pull.headSha);
    if (native === null) return holdHandoff(ctx, { kind: 'incomplete' }, binding);
    recordHead(ctx, pull);
    if (!read.ok) {
      store.updateRound(run.id, piece.pieceId, round.attempt, {
        state: 'failed', followUpRef: round.headSha === pull.headSha ? null : native.followUpRef ?? null,
      });
      return block(ctx, piece, { blocker: 'reviewer_failed' }, {
        row, observedFailure: progress.kind === 'failed',
        note: 'note' in read ? read.note : verdictProblemNote(read.problem, path, read.diagnostics),
      });
    }
    retire(ctx, row);
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'posted', verdict: read.verdict, ...native });
  });
}

function sentFix(
  ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, native: boolean, decisionId?: string,
): void {
  const { run, store } = ctx;
  store.atomic(() => {
    const live = store.run(run.id);
    if (ctx.signal?.aborted || !live || live.syncMode !== 'owned' || live.ownershipEpoch !== run.ownershipEpoch ||
        (live.state !== 'working' && !parked(live))) return;
    if (decisionId) {
      const row = store.activeSession(run.id, 'implementer', piece.pieceId);
      const grant = store.reviewControl(run.id, piece.pieceId)?.decision;
      if (grant?.id !== decisionId || grant.disposition !== 'claimed' || grant.claimedSessionId !== row?.id ||
          row?.pendingTurnId !== fixSubject(piece, round, decisionId) || grant.reviewAttempt !== round.attempt ||
          !postedReviewCurrent(ctx, piece, round, grant)) return;
    }
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'followed_up', counted: !decisionId });
    store.updatePiece(run.id, piece.pieceId, {
      state: 'revising', roundsUsed: piece.roundsUsed + Number(!decisionId), checksWaitStartedAt: null, blocker: null, retryGuidance: null,
    });
    if (native) store.addActivity(run.id, 'note', 'Copilot remediation: started', piece.pieceId);
  });
}

async function requestFix(ctx: PhaseContext, pull: PullInfo, request: ReviewFix | PostedFix): Promise<void> {
  const { run, store, effects } = ctx;
  const { piece, round } = request;
  const native = 'reconcile' in request ? request.reconcile === 'native' : request.feedback.length > 0;
  const owner = 'intent' in request && request.intent.origin === 'owner' ? request.intent : null;
  const subject = native && !owner ? apiFixSubject(piece, round, pull.number) : fixSubject(piece, round, owner?.decisionId);
  const { findings } = round.verdict;
  const path = reviewPath(run.parentIssueNumber, piece.pieceId, round.attempt);
  const context = pieceInstructionContext(ctx, piece);
  if (context === null) return holdIncompatiblePlan(ctx);
  const rendered = renderGitHubInstruction({
    pass: 'fix_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    keepDraft: pull.draft,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
    reviewPath: path,
    round: round.attempt,
    piece: context.piece,
    planContext: context.planContext,
    findings,
    failingChecks: 'reconcile' in request ? [] : request.failingChecks,
    ...(native && !('reconcile' in request) && { reviewFeedback: normalizeReviewFeedback(request.feedback) }),
    retryGuidance: owner ? owner.guidance : piece.retryGuidance,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    if (owner && await recoverOwnerFix(ctx, piece, pull, pieceNotes.instructionTooLarge)) return;
    const row = store.activeSession(run.id, 'implementer', piece.pieceId);
    if (native) return block(ctx, piece, { blocker: 'reviewer_failed' }, {
      ...(row && { row }), note: 'Copilot API review: feedback exceeds the comment limit; retry review.',
    });
    const patch = { blocker: 'implementer_failed', checksWaitStartedAt: null } as const;
    return block(ctx, piece, patch, {
      ...(row && { row }), round: round.attempt, note: pieceNotes.instructionTooLarge,
    });
  }
  const posted = await mention(ctx, pull, {
    role: 'implementer', pieceId: piece.pieceId, subject,
    body: rendered.text,
    ...('claim' in request && { claim: request.claim }),
    canWrite: async () => {
      if ('reconcile' in request) return effects.attempted(ctx, 'post_comment', subject);
      if (request.revalidate) return request.revalidate();
      const current = await ctx.ports.github.pull(pull.number);
      if (!request.isCurrent()) return false;
      if (current && sameReviewHead(run, pull, current)) return true;
      if (current?.state === 'open' && await canStartPiece(ctx, piece, current)) discardPostedReview(ctx, piece, round, current);
      return false;
    },
  });
  if (posted.status === 'failed') {
    if (owner && await recoverOwnerFix(ctx, piece, pull)) return;
    if (native) return block(ctx, piece, { blocker: 'reviewer_failed', checksWaitStartedAt: null },
      { round: round.attempt, note: 'Copilot remediation: failed; retry review.' });
    // The round ends with its refused fix. Retry piece implements the piece again, and its next review waits for its own
    // checks.
    const patch = { blocker: 'implementer_failed', checksWaitStartedAt: null } as const;
    return block(ctx, piece, patch, { round: round.attempt, note: posted.note });
  }
  if (posted.status !== 'sent') return;
  sentFix(ctx, piece, round, native, owner?.decisionId);
}

const apiReviewWarning = (reason: string) => `Copilot API review: skipped (${reason}); continuing to check this piece.`;
const sameReviewHead = (run: RunRecord, expected: PullInfo, current: PullInfo) =>
  validPull(run, current) && current.headSha === expected.headSha && current.headRef === expected.headRef &&
  current.baseSha === expected.baseSha;

function holdApiFeedback(ctx: PhaseContext, piece: PieceRecord, reason: string): void {
  const row = ctx.store.activeSession(ctx.run.id, 'implementer', piece.pieceId);
  block(ctx, piece, { blocker: 'reviewer_failed' }, {
    ...(row && { row }), note: `Copilot API review: feedback unavailable (${reason}); retry review.`,
  });
}

type NativeStep = 'waiting' | 'skipped' | CompletedReview;

function skipApiReview(ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, reason: string): NativeStep {
  const { run, store } = ctx;
  if (round.apiReviewStatus === 'completed') {
    holdApiFeedback(ctx, piece, reason);
    return 'waiting';
  }
  store.atomic(() => {
    store.updateRound(run.id, piece.pieceId, round.attempt, {
      apiReviewStatus: 'skipped', apiReviewReason: reason, apiReviewCompletedAt: ctx.now(),
    });
    store.addActivity(run.id, 'note', 'Copilot remediation: skipped', piece.pieceId);
    store.addActivity(run.id, 'note', apiReviewWarning(reason), piece.pieceId);
  });
  return 'skipped';
}

async function fallbackApiReview(ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, pull: PullInfo): Promise<NativeStep> {
  const { run, store, ports: { github }, effects } = ctx;
  const headSha = round.apiReviewHeadSha ?? pull.headSha;
  if (round.apiReviewStatus === 'completed' && (!round.apiReviewHeadSha || !round.apiReviewProviderRef ||
      round.apiReviewProviderRef === 'pending')) return skipApiReview(ctx, piece, round, 'UNAVAILABLE');
  if (round.apiReviewHeadSha !== null && round.apiReviewHeadSha !== pull.headSha && !carriesNativeReview(round, pull.headSha)) {
    discardPostedReview(ctx, piece, round, pull);
    return 'waiting';
  }
  if (round.apiReviewStatus === 'skipped') return 'skipped';
  if (round.apiReviewStatus !== 'completed') {
    // A new or recovered pending request cannot pin an intervening implementation as the review document's head.
    const published = await recordedVerdict(github, run.parentIssueNumber, headSha, piece, round);
    if ('kind' in published) {
      unavailableReview(ctx, piece, round, pull, published.reason);
      return 'waiting';
    }
    if (!postedReviewCurrent(ctx, piece, round)) return 'waiting';
    if (round.apiReviewStatus === null || round.apiReviewRequestedAt === null) {
      store.updateRound(run.id, piece.pieceId, round.attempt, {
        apiReviewStatus: 'pending', apiReviewHeadSha: headSha, apiReviewRequestedAt: ctx.now(),
      });
    }
  }
  let stored = store.rounds(run.id, piece.pieceId).at(-1)!;
  const startedAt = stored.apiReviewRequestedAt ?? ctx.now();
  if (stored.apiReviewStatus !== 'completed' && ctx.now() - startedAt >= copilotReviewWaitMs) {
    return skipApiReview(ctx, piece, stored, 'TIMEOUT');
  }
  const subject = copilotReviewSubject(pull.number, headSha);
  let providerRef = stored.apiReviewProviderRef;
  if (stored.apiReviewStatus !== 'completed' && !providerRef) {
    if (!await stillAtHead(github, run, pull) || !postedReviewCurrent(ctx, piece, stored)) return 'waiting';
    const requested = await effects.perform(ctx, {
      pieceId: piece.pieceId, kind: 'request_copilot_review', subject,
    }, async () => {
      const result = await github.requestCopilotReview({ pullNumber: pull.number });
      if (result.status === 'pending' || result.status === 'already_pending') return result.providerRef;
      if (result.status === 'skipped') return `skipped:${result.reason}`;
      throw new ApiFailure('RATE_LIMITED', result.retryAfter);
    });
    if (requested.status === 'deferred') {
      const deadline = startedAt + copilotReviewWaitMs;
      store.schedule(run.id, Math.min(ctx.now() + requested.retryAfter * 1_000, deadline));
      return 'waiting';
    }
    if (requested.status === 'uncertain') return 'waiting';
    if (!postedReviewCurrent(ctx, piece, stored)) return 'waiting';
    if (requested.status === 'failed') return skipApiReview(ctx, piece, stored, requested.code);
    if (requested.ref.startsWith('skipped:')) {
      return skipApiReview(ctx, piece, stored, requested.ref.slice('skipped:'.length));
    }
    providerRef = requested.ref;
    if (stored.apiReviewProviderRef !== providerRef) {
      store.updateRound(run.id, piece.pieceId, stored.attempt, { apiReviewProviderRef: providerRef });
      store.addActivity(run.id, 'note', 'Copilot API review: scheduled', piece.pieceId);
      stored = store.rounds(run.id, piece.pieceId).at(-1)!;
    }
  }
  let observed: CopilotReviewObservation;
  try {
    observed = await github.observeCopilotReview({ pullNumber: pull.number, headSha, providerRef });
  } catch (error) {
    if (!(error instanceof ApiFailure) || error.code !== 'RATE_LIMITED') throw error;
    if (ctx.now() - startedAt >= copilotReviewWaitMs) {
      return skipApiReview(ctx, piece, stored, 'TIMEOUT');
    }
    const deadline = startedAt + copilotReviewWaitMs;
    store.schedule(run.id, Math.min(ctx.now() + (error.retryAfter ?? 60) * 1_000, deadline));
    return 'waiting';
  }
  if (!postedReviewCurrent(ctx, piece, stored)) return 'waiting';
  if ((observed.status === 'pending' || observed.status === 'absent' || observed.status === 'retry') &&
    ctx.now() - startedAt >= copilotReviewWaitMs) {
    return skipApiReview(ctx, piece, stored, 'TIMEOUT');
  }
  if (observed.status === 'pending' || observed.status === 'absent') {
    return stored.apiReviewStatus === 'completed' ? skipApiReview(ctx, piece, stored, 'UNAVAILABLE') : 'waiting';
  }
  if (observed.status === 'retry') {
    const deadline = startedAt + copilotReviewWaitMs;
    store.schedule(run.id, Math.min(ctx.now() + (observed.retryAfter ?? 60) * 1_000, deadline));
    return 'waiting';
  }
  if (observed.status === 'skipped') {
    return skipApiReview(ctx, piece, stored, observed.reason);
  }
  if (observed.status !== 'completed' && observed.status !== 'incomplete') return 'waiting';
  if (observed.headSha !== headSha || (providerRef !== 'pending' && observed.providerRef !== providerRef)) {
    return stored.apiReviewStatus === 'completed' ? skipApiReview(ctx, piece, stored, 'UNAVAILABLE') : 'waiting';
  }
  // Bind even an empty result before a failed head check can leave it subject to the fallback deadline.
  if (!recordNativeReview(ctx, piece.pieceId, pull.number, observed)) {
    return skipApiReview(ctx, piece, stored, 'UNAVAILABLE');
  }

  const current = store.rounds(run.id, piece.pieceId).at(-1)!;
  const livePull = await github.pull(pull.number);
  if (livePull === null || livePull.state !== 'open' || !postedReviewCurrent(ctx, piece, current)) return 'waiting';
  if (!sameReviewHead(run, pull, livePull)) {
    if (await canStartPiece(ctx, piece, livePull)) discardPostedReview(ctx, piece, current, livePull);
    return 'waiting';
  }
  if (observed.status === 'incomplete') {
    holdApiFeedback(ctx, piece, observed.reason);
    return 'waiting';
  }
  return observed;
}

// Reviews the piece in rounds. The latest round is under way, or its verdict waits for the head's checks; otherwise the next
// round is asked for.
async function review(ctx: PhaseContext, piece: PieceRecord, pull: PullInfo): Promise<void> {
  const rounds = ctx.store.rounds(ctx.run.id, piece.pieceId);
  const round = rounds.at(-1);
  if (round?.state === 'reviewing') return followReviewer(ctx, piece, round, pull);
  if (round?.state === 'posted') {
    const grant = ctx.store.reviewControl(ctx.run.id, piece.pieceId)?.decision;
    if (grant && (grant.disposition === 'requested' ||
        (grant.disposition === 'claimed' && grant.reviewAttempt === round.attempt))) {
      const subject = fixSubject(piece, round, grant.id);
      if (ctx.effects.attempted(ctx, 'post_comment', subject)) {
        if (ctx.effects.confirmedAt(ctx, 'post_comment', subject) !== null) {
          sentFix(ctx, piece, round, (round.apiReviewFindingCount ?? 0) > 0, grant.id);
        } else if (!ctx.effects.hasUncertainWrite(ctx.run.id)) await recoverOwnerFix(ctx, piece, pull);
        return;
      }
      const fix = await actOnVerdict(ctx, piece, round, pull);
      if (fix) await requestFix(ctx, pull, fix);
      return;
    }
    // Reconcile both legacy and head-bound mentions before inspecting a head their own task may have moved.
    if (round.verdict && ctx.effects.attempted(ctx, 'post_comment', fixSubject(piece, round))) {
      return requestFix(ctx, pull, { piece, round: { ...round, verdict: round.verdict }, reconcile: 'mention' });
    }
    if (round.verdict && round.apiReviewStatus === 'completed' && (round.apiReviewFindingCount ?? 0) > 0 &&
        ctx.effects.attempted(ctx, 'post_comment', apiFixSubject(piece, round, pull.number))) {
      return requestFix(ctx, pull, { piece, round: { ...round, verdict: round.verdict }, reconcile: 'native' });
    }
    if (!postedReviewCurrent(ctx, piece, round)) return;
    if (pull.headSha !== ctx.run.pull?.headSha) return discardPostedReview(ctx, piece, round, pull);
    const clean = round.verdict?.verdict === 'approve' && round.verdict.findings?.length === 0;
    if ((round.apiReviewStatus !== 'completed' && hasNativeMarker(round)) ||
        (round.apiReviewStatus === 'pending' && (!clean || !round.apiReviewHeadSha))) {
      return holdApiFeedback(ctx, piece, 'UNAVAILABLE');
    }
    const native = clean || round.apiReviewStatus === 'completed' ? await fallbackApiReview(ctx, piece, round, pull) : 'skipped';
    if (native === 'waiting') return;
    const current = ctx.store.rounds(ctx.run.id, piece.pieceId).at(-1)!;
    if (current.attempt !== round.attempt) return;
    const fix = await actOnVerdict(ctx, piece, current, pull, native === 'skipped' ? {} : { native });
    if (fix) return requestFix(ctx, pull, fix);
    return;
  }
  return requestReview(ctx, piece, pull, rounds);
}

// Takes the current piece's next step. Each step that moves the piece ends the tick's work on it, so the next step reads the
// run and the piece afresh.
async function advance(ctx: PhaseContext, piece: PieceRecord, pull: PullInfo): Promise<void> {
  switch (piece.state) {
    case 'pending':
      return requestImplementation(ctx, piece, pull);
    case 'implementing':
    case 'revising':
      return followImplementer(ctx, piece, pull);
    case 'in_review':
      return review(ctx, piece, pull);
  }
}

// Notes on the pull request, mentioning no one, that the requester approved the plan's revision in Software Factory, before
// anything is asked of Copilot. A refused note is skipped: it is only an audit trail, and the ledger replays its refusal on
// every tick.
async function noted(ctx: PhaseContext, pull: PullInfo): Promise<boolean> {
  const { revision } = ctx.store.revisions(ctx.run.id).find(({ decision }) => decision === 'approve') as RevisionRecord;
  const result = await postComment(ctx, pull.number, {
    pieceId: null, subject: `comment:decision:${revision}`, body: decisionComment({ revision }),
  });
  return result.status === 'failed' || proceed(ctx, result) !== null;
}

// Once every piece is ready, the pull request passes through the optional conflict-resolution stage. A clean pull request
// skips it and is marked ready in the same pass.
async function complete(ctx: PhaseContext, pull: PullInfo): Promise<void> {
  await enterConflictStage(ctx, pull);
}

// Holds the run while its current piece is blocked, since no piece runs past it, and lets a parked run work again once that
// piece moves.
function settle(ctx: PhaseContext): void {
  const { store } = ctx;
  const run = store.run(ctx.run.id) as RunRecord;
  const blocked = (currentPiece(ctx)?.blocker ?? null) !== null;
  if (blocked && run.state === 'working') {
    store.transition(run.id, ['working'], 'needs_attention', { attentionCode: 'PIECES_BLOCKED', attentionNote: null });
  } else if (!blocked && parked(run)) {
    store.transition(run.id, ['needs_attention'], 'working', cleared);
  }
}

/**
 * Implements and reviews the approved plan's pieces in the run's pull request with @copilot mentions, one piece at a time in
 * dependency order, then marks the pull request ready for review. The engine runs it while the run works, and while the run
 * is parked on a blocked piece.
 */
export const githubPieces: Phase = async (ctx) => {
  if (ctx.store.scopeHold(ctx.run.id) || restorePieceDecision(ctx)) return;
  const watched = await watchPull(ctx);
  if (watched.status !== 'open') return;
  const piece = currentPiece(ctx);
  const verified = piece ? await canStartPiece(ctx, piece, watched.pull) : await canEnterConflictStage(ctx, watched.pull);
  const decision = piece && ctx.store.reviewControl(ctx.run.id, piece.pieceId)?.decision;
  if (!verified || (!decision && !(await noted(ctx, watched.pull)))) return;
  if (piece === undefined) return complete(ctx, watched.pull);
  if (moving.has(piece.blocker)) await advance(ctx, piece, watched.pull);
  settle(ctx);
};
