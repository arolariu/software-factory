import { createHash } from 'node:crypto';
import Value from 'typebox/value';
import { classifyFrontendWorkItem } from '../../instructions/visual-evidence-policy.js';
import { legacyPlanV1Schema, planDocumentV2Schema } from '../../instructions/plan-v2.js';
import { verdictProblemNote } from '../../instructions/verdict-v2.js';
import type { PiecePatch } from '../../store/store.js';
import { copilotReviewSubject, copilotReviewWaitMs, proceed, recordIncompleteReview } from '../../effects-runner.js';
import { decisionComment } from '../../instructions/shared-instructions.js';
import type { Phase, PhaseContext } from '../../phase.js';
import { bindScope } from '../../instructions/phase-contract.js';
import { canEnterConflictStage, canStartPiece, compareTurn, holdHandoff, stillAtHead, validPull } from '../../phase-handoffs.js';
import { gates, readChecks, type Checks } from '../../pull-checks.js';
import { matchesNativeReview, nativeFeedbackBinding } from '../../review-evidence.js';
import { nextReviewStep } from '../../review-policy.js';
import {
  runLimits, type CopilotReviewFeedback, type CopilotReviewObservation, type PieceBlocker, type PieceRecord, type PullInfo,
  type PullRef, type RevisionRecord, type RoundRecord, type RunRecord, type SessionRecord, type Verdict,
} from '../../types.js';
import { progressOf, type Progress } from './copilot-sessions.js';
import { readVerdict, reviewPath } from './documents.js';
import { renderGitHubInstruction } from './instructions.js';
import { mention, postComment, retire } from './mentions.js';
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

type Reviewed = RoundRecord & { verdict: Verdict };

// The current piece moves on while it waits for nothing, or only for the requester on GitHub, where the wait ends by itself.
// Any other blocker waits for a retry or a recheck.
const moving = new Set<PieceBlocker | null>([null, 'agent_waiting', ...gates]);
const cleared = { attentionCode: null, attentionNote: null } as const;
const parked = ({ state, attentionCode }: RunRecord) => state === 'needs_attention' && attentionCode === 'PIECES_BLOCKED';
const incompatiblePlanCode = 'PLAN_INCOMPATIBLE';
const incompatiblePlanNote =
  'This run was approved with an incompatible legacy plan schema. Stop this run and start a new run to replan.';
const priorReviewStates = new Set<RoundRecord['state']>(['posted', 'followed_up', 'concluded']);
const maxCheckNameChars = 300;
const maxCheckUrlChars = 2_000;
const maxFeedbackPathChars = 300;
const unnamedCheck = 'Unnamed check';
const fixSubject = (piece: PieceRecord, round: RoundRecord) => `mention:fix:${piece.pieceId}:${round.attempt}`;
/** Builds the `@copilot` comment subject for remediating native Copilot PR review findings. */
export const apiFixSubject = (piece: PieceRecord, round: RoundRecord, pullNumber: number) => {
  const key = JSON.stringify([pullNumber, round.apiReviewProviderRef, round.apiReviewHeadSha]);
  return `mention:fix:${piece.pieceId}:${round.attempt}:${createHash('sha256').update(key).digest('hex')}`;
};
/** Returns `true` when `subject` matches a native Copilot PR review remediation turn. */
export const isApiFixSubject = (piece: PieceRecord, round: RoundRecord, pullNumber: number, subject: string | null) =>
  subject === apiFixSubject(piece, round, pullNumber) || subject === fixSubject(piece, round);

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

function clipCodePoints(text: string, maxChars: number): string {
  const codePoints = Array.from(text);
  return codePoints.length <= maxChars
    ? text
    : `${codePoints.slice(0, maxChars - 1).join('')}…`;
}

function normalizeFailingChecks(checks: Checks['failing']) {
  return checks.map(({ name, url }) => {
    const trimmedName = name.trim();
    const trimmedUrl = url?.trim() ?? '';
    return {
      name: trimmedName.length > 0 ? clipCodePoints(trimmedName, maxCheckNameChars) : unnamedCheck,
      url: trimmedUrl.length > 0 && Array.from(trimmedUrl).length <= maxCheckUrlChars ? trimmedUrl : null,
    };
  });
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

/**
 * A stable dependency order: the next piece is the one of lowest ordinal among those whose dependencies all come earlier. An
 * approved plan has no cycle, so there always is one; were there none, the lowest ordinal would come next.
 */
export function pieceOrder(pieces: readonly PieceRecord[]): PieceRecord[] {
  const remaining = [...pieces].sort((a, b) => a.ordinal - b.ordinal);
  const ordered: PieceRecord[] = [];
  while (remaining.length > 0) {
    const placed = new Set(ordered.map(({ pieceId }) => pieceId));
    const next = remaining.findIndex(({ dependsOn }) => dependsOn.every((id) => placed.has(id)));
    ordered.push(...remaining.splice(Math.max(next, 0), 1));
  }
  return ordered;
}

// Pieces run one at a time, so the next piece starts only once every earlier piece is ready or skipped.
const currentPiece = ({ run, store }: PhaseContext) =>
  pieceOrder(store.pieces(run.id)).find(({ state }) => state !== 'ready' && state !== 'skipped');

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
  const remediation = store.rounds(run.id, piece.pieceId).findLast((round) =>
    round.state === 'followed_up' && round.apiReviewStatus === 'completed' &&
    (round.apiReviewFindingCount ?? 0) > 0 &&
    (row === undefined || isApiFixSubject(piece, round, pull.number, row.pendingTurnId)));
  const failRemediation = (observedFailure = false) => block(ctx, piece, { state: 'in_review', blocker: 'reviewer_failed' }, {
    ...(row && { row }), round: remediation!.attempt, note: 'Copilot remediation: failed; retry review.', observedFailure,
  });
  if (remediation && !row) return failRemediation();
  // The piece's request always has an active row here. Without one, nothing is left to follow, so Retry piece asks again.
  if (row === undefined) return block(ctx, piece, { blocker: 'implementer_failed' }, {});
  const progress = await observe(ctx, piece, row, pull);
  if (progress.kind !== 'ended' && progress.kind !== 'failed') return;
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
  if (diff.kind === 'empty') {
    if (remediation) return failRemediation();
    return block(ctx, piece, { blocker: 'implementer_failed' }, { row, note: pieceNotes.noChanges });
  }
  store.atomic(() => {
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
  const fail = (note: string, observedFailure = false) =>
    block(ctx, piece, { blocker: 'reviewer_failed' }, { row, round: round.attempt, note, observedFailure });
  const progress = await observe(ctx, piece, row, pull);
  if (progress.kind !== 'ended' && progress.kind !== 'failed') return;
  const path = reviewPath(run.parentIssueNumber, piece.pieceId, round.attempt);
  const scope = bindScope({ pass: 'review_piece', issueNumber: run.parentIssueNumber, pieceId: piece.pieceId, round: round.attempt });
  const binding = { pass: 'review_piece', row, pull, startSha: round.headSha, attempt: round.attempt } as const;
  if (round.headSha !== row.headSha) return holdHandoff(ctx, { kind: 'incomplete' }, binding);
  const diff = await compareTurn(ctx.ports.github, scope, round.headSha, pull.headSha);
  if (diff.kind === 'outside' || diff.kind === 'incomplete') return holdHandoff(ctx, diff, binding);
  if (progress.kind === 'failed') return fail(progress.note, true);
  if (diff.kind === 'empty') return fail(verdictProblemNote('REVIEW_FILE_MISSING', path));
  const read = await readVerdict(ctx, path, pull.headSha, {
    pieceId: piece.pieceId,
    round: round.attempt,
    headSha: round.headSha,
    acceptanceCheckCount: piece.acceptanceChecks.length,
  });
  if (!await stillAtHead(ctx.ports.github, run, pull)) return holdHandoff(ctx, { kind: 'incomplete' }, binding);
  if (!read.ok) return fail(verdictProblemNote(read.problem, path, read.diagnostics));
  store.atomic(() => {
    retire(ctx, row);
    recordHead(ctx, pull);
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'posted', verdict: read.verdict });
  });
}

// Asks Copilot to fix the round's findings and the failing checks. Once the request is sent, the round counts and the piece is
// revised.
async function requestFix(ctx: PhaseContext, piece: PieceRecord, round: Reviewed, pull: PullInfo,
  failingChecks: Checks['failing']): Promise<void> {
  const { run, store } = ctx;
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
    failingChecks: normalizeFailingChecks(failingChecks),
    retryGuidance: piece.retryGuidance,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    const row = store.activeSession(run.id, 'implementer', piece.pieceId);
    const patch = { blocker: 'implementer_failed', checksWaitStartedAt: null } as const;
    return block(ctx, piece, patch, {
      ...(row && { row }), round: round.attempt, note: pieceNotes.instructionTooLarge,
    });
  }
  const posted = await mention(ctx, pull, {
    role: 'implementer', pieceId: piece.pieceId, subject: fixSubject(piece, round),
    body: rendered.text,
  });
  if (posted.status === 'failed') {
    // The round ends with its refused fix. Retry piece implements the piece again, and its next review waits for its own
    // checks.
    const patch = { blocker: 'implementer_failed', checksWaitStartedAt: null } as const;
    return block(ctx, piece, patch, { round: round.attempt, note: posted.note });
  }
  if (posted.status !== 'sent') return;
  store.atomic(() => {
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'followed_up', counted: true });
    store.updatePiece(run.id, piece.pieceId, {
      state: 'revising', roundsUsed: piece.roundsUsed + 1, checksWaitStartedAt: null, blocker: null, retryGuidance: null,
    });
  });
}

// A verdict counts only for the head it was read at. A push since then discards the round without counting it, and the new
// head gets a review of its own, with its own checks: a wait for the old head's checks or workflows ends. A fix asked for the
// round but never posted goes with it.
function discard(ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, pull: PullInfo): void {
  const { run, store } = ctx;
  store.atomic(() => {
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'discarded' });
    store.updatePiece(run.id, piece.pieceId, { blocker: null, checksWaitStartedAt: null });
    const fix = store.activeSession(run.id, 'implementer', piece.pieceId);
    if (fix !== undefined) retire(ctx, fix);
    recordHead(ctx, pull);
  });
}

// Acts on the round's verdict and the head's checks by the factory-managed reviewing phase's rules. A fix that may have been
// posted is followed whatever the head, since its own session may have moved it; the ledger never posts it again, so its
// text needs no checks. The head is compared with the one recorded with the verdict, read afresh.
async function actOnVerdict(ctx: PhaseContext, piece: PieceRecord, round: Reviewed, pull: PullInfo): Promise<void> {
  const { run, store } = ctx;
  if (ctx.effects.attempted(ctx, 'post_comment', fixSubject(piece, round))) return requestFix(ctx, piece, round, pull, []);
  if (pull.headSha !== ((store.run(run.id) as RunRecord).pull as PullRef).headSha) return discard(ctx, piece, round, pull);
  const checks = await readChecks(ctx, piece, pull);
  if (!await stillAtHead(ctx.ports.github, run, pull)) return;
  const { verdict, findings } = round.verdict;
  const step = nextReviewStep({
    verdict, checks: checks.state, roundsUsed: piece.roundsUsed, checksWaitStartedAt: piece.checksWaitStartedAt, now: ctx.now(),
  });
  if (step === 'follow_up') return requestFix(ctx, piece, round, pull, checks.failing);
  if (step === 'wait_for_checks') {
    // The bounded wait is for pending checks. Checks held for approval wait on the requester, and their wait starts once
    // GitHub runs them.
    const startedAt = checks.state === 'pending' ? piece.checksWaitStartedAt ?? ctx.now() : null;
    if (startedAt !== piece.checksWaitStartedAt) store.updatePiece(run.id, piece.pieceId, { checksWaitStartedAt: startedAt });
    return;
  }
  // Out of rounds, the findings and failing checks stay open, and this round doesn't count.
  const openFindings = step === 'ready' ? 0 : findings.length + checks.failing.length;
  store.atomic(() => {
    store.updatePiece(run.id, piece.pieceId, { state: 'ready', openFindings, blocker: null });
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'concluded' });
  });
}

const apiReviewWarning = (reason: string) => `Copilot API review: skipped (${reason}); continuing to merge readiness.`;
const sameReviewHead = (run: RunRecord, expected: PullInfo, current: PullInfo) =>
  validPull(run, current) && current.headSha === expected.headSha && current.headRef === expected.headRef &&
  current.baseSha === expected.baseSha;

function holdApiFeedback(ctx: PhaseContext, piece: PieceRecord, reason: string): void {
  const row = ctx.store.activeSession(ctx.run.id, 'implementer', piece.pieceId);
  block(ctx, piece, { blocker: 'reviewer_failed' }, {
    ...(row && { row }), note: `Copilot API review: feedback unavailable (${reason}); retry review.`,
  });
}

function skipApiReview(ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, reason: string): boolean {
  const { run, store } = ctx;
  if (round.apiReviewStatus === 'completed') {
    holdApiFeedback(ctx, piece, reason);
    return true;
  }
  store.atomic(() => {
    store.updateRound(run.id, piece.pieceId, round.attempt, {
      apiReviewStatus: 'skipped', apiReviewReason: reason, apiReviewCompletedAt: ctx.now(),
    });
    store.addActivity(run.id, 'note', 'Copilot remediation: skipped', piece.pieceId);
    store.addActivity(run.id, 'note', apiReviewWarning(reason), piece.pieceId);
  });
  return false;
}

async function requestApiFix(ctx: PhaseContext, piece: PieceRecord, round: Reviewed, pull: PullInfo,
  feedback: CopilotReviewFeedback[]): Promise<void> {
  const { run, store, effects } = ctx;
  const subject = apiFixSubject(piece, round, pull.number);
  const attempted = effects.attempted(ctx, 'post_comment', subject);
  const failingChecks = attempted ? [] : (await readChecks(ctx, piece, pull)).failing;
  const context = pieceInstructionContext(ctx, piece);
  if (context === null) return holdIncompatiblePlan(ctx);
  const rendered = renderGitHubInstruction({
    pass: 'fix_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    keepDraft: pull.draft,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
    reviewPath: reviewPath(run.parentIssueNumber, piece.pieceId, round.attempt),
    round: round.attempt,
    piece: context.piece,
    planContext: context.planContext,
    findings: round.verdict.findings,
    failingChecks: normalizeFailingChecks(failingChecks),
    reviewFeedback: normalizeReviewFeedback(feedback),
    retryGuidance: piece.retryGuidance,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    const row = store.activeSession(run.id, 'implementer', piece.pieceId);
    return block(ctx, piece, { blocker: 'reviewer_failed' }, {
      ...(row && { row }), note: 'Copilot API review: feedback exceeds the comment limit; retry review.',
    });
  }
  let stalePull: PullInfo | null = null;
  const posted = await mention(ctx, pull, {
    role: 'implementer', pieceId: piece.pieceId, subject,
    body: rendered.text,
    canWrite: async () => {
      if (attempted) return true;
      const current = await ctx.ports.github.pull(pull.number);
      if (current && sameReviewHead(run, pull, current)) return true;
      stalePull = current;
      return false;
    },
  });
  if (stalePull !== null) {
    if (await canStartPiece(ctx, piece, stalePull)) discard(ctx, piece, round, stalePull);
    return;
  }
  if (posted.status === 'failed') {
    return block(ctx, piece, { blocker: 'reviewer_failed', checksWaitStartedAt: null },
      { round: round.attempt, note: 'Copilot remediation: failed; retry review.' });
  }
  if (posted.status !== 'sent') return;
  store.atomic(() => {
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'followed_up', counted: true });
    store.updatePiece(run.id, piece.pieceId, {
      state: 'revising', roundsUsed: piece.roundsUsed + 1, checksWaitStartedAt: null, blocker: null, retryGuidance: null,
    });
    store.addActivity(run.id, 'note', 'Copilot remediation: started', piece.pieceId);
  });
}

function recordCompletedReview(ctx: PhaseContext, round: RoundRecord, pullNumber: number,
  observed: Extract<CopilotReviewObservation, { status: 'completed' }>): void {
  const { store } = ctx;
  const { runId, pieceId, attempt } = round;
  const count = observed.feedback.length;
  if (round.apiReviewStatus !== 'completed' || round.apiReviewFindingCount === null) {
    store.atomic(() => {
      store.updateRound(runId, pieceId, attempt, {
        apiReviewStatus: 'completed', apiReviewProviderRef: observed.providerRef,
        apiReviewCompletedAt: ctx.now(), apiReviewFindingCount: count,
        apiReviewReason: count ? nativeFeedbackBinding(pullNumber, observed) : null,
      });
      store.addActivity(runId, 'note', count === 0
        ? 'Copilot API review: nothing to address'
        : `Copilot API review: completed, ${count} finding${count === 1 ? '' : 's'}`, pieceId);
      if (count === 0) store.addActivity(runId, 'note', 'Copilot remediation: skipped', pieceId);
    });
  } else if (!round.apiReviewReason?.startsWith('FEEDBACK_')) {
    // Bind a recovered legacy review before any deferred dispatch can lose this observation.
    store.updateRound(runId, pieceId, attempt, { apiReviewReason: nativeFeedbackBinding(pullNumber, observed) });
  }
}

async function fallbackApiReview(ctx: PhaseContext, piece: PieceRecord, round: Reviewed, pull: PullInfo): Promise<boolean> {
  const { run, store, ports: { github }, effects } = ctx;
  if (round.apiReviewStatus === 'completed' && (round.apiReviewFindingCount ?? 0) > 0 &&
    effects.attempted(ctx, 'post_comment', apiFixSubject(piece, round, pull.number))) {
    await requestApiFix(ctx, piece, round, pull, []);
    return true;
  }
  const headSha = round.apiReviewHeadSha ?? pull.headSha;
  if (round.apiReviewStatus === 'completed' && (!round.apiReviewHeadSha || !round.apiReviewProviderRef ||
      round.apiReviewProviderRef === 'pending')) return skipApiReview(ctx, piece, round, 'UNAVAILABLE');
  if (round.apiReviewHeadSha !== null && round.apiReviewHeadSha !== pull.headSha) {
    discard(ctx, piece, round, pull);
    return true;
  }
  if (round.apiReviewHeadSha === null &&
    pull.headSha !== ((store.run(run.id) as RunRecord).pull as PullRef).headSha) {
    discard(ctx, piece, round, pull);
    return true;
  }
  if (round.apiReviewStatus === null) {
    store.updateRound(run.id, piece.pieceId, round.attempt, {
      apiReviewStatus: 'pending', apiReviewHeadSha: headSha, apiReviewRequestedAt: ctx.now(),
    });
  }
  const stored = store.rounds(run.id, piece.pieceId).find(({ attempt }) => attempt === round.attempt) as Reviewed;
  if (stored.apiReviewStatus === 'skipped' ||
    (stored.apiReviewStatus === 'completed' && stored.apiReviewFindingCount === 0)) return false;
  const startedAt = stored.apiReviewRequestedAt ?? ctx.now();
  if (stored.apiReviewStatus !== 'completed' && ctx.now() - startedAt >= copilotReviewWaitMs) {
    return skipApiReview(ctx, piece, stored, 'TIMEOUT');
  }
  const subject = copilotReviewSubject(pull.number, headSha);
  let providerRef = stored.apiReviewProviderRef;
  if (stored.apiReviewStatus !== 'completed') {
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
      return true;
    }
    if (requested.status === 'uncertain') return true;
    if (requested.status === 'failed') return skipApiReview(ctx, piece, stored, requested.code);
    if (requested.ref.startsWith('skipped:')) {
      return skipApiReview(ctx, piece, stored, requested.ref.slice('skipped:'.length));
    }
    providerRef = requested.ref;
    if (stored.apiReviewProviderRef !== providerRef) {
      store.updateRound(run.id, piece.pieceId, stored.attempt, { apiReviewProviderRef: providerRef });
      store.addActivity(run.id, 'note', 'Copilot API review: scheduled', piece.pieceId);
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
    return true;
  }
  if ((observed.status === 'pending' || observed.status === 'absent' || observed.status === 'retry') &&
    ctx.now() - startedAt >= copilotReviewWaitMs) {
    return skipApiReview(ctx, piece, stored, 'TIMEOUT');
  }
  if (observed.status === 'pending' || observed.status === 'absent') {
    return stored.apiReviewStatus === 'completed' ? skipApiReview(ctx, piece, stored, 'UNAVAILABLE') : true;
  }
  if (observed.status === 'retry') {
    const deadline = startedAt + copilotReviewWaitMs;
    store.schedule(run.id, Math.min(ctx.now() + (observed.retryAfter ?? 60) * 1_000, deadline));
    return true;
  }
  if (observed.status === 'skipped') {
    return skipApiReview(ctx, piece, stored, observed.reason);
  }
  if (observed.status !== 'completed' && observed.status !== 'incomplete') return true;
  if (observed.headSha !== headSha || (providerRef !== 'pending' && observed.providerRef !== providerRef)) {
    return stored.apiReviewStatus === 'completed' ? skipApiReview(ctx, piece, stored, 'UNAVAILABLE') : true;
  }
  if (observed.status === 'completed' && stored.apiReviewStatus === 'completed' &&
      ((stored.apiReviewFindingCount !== null && !matchesNativeReview(pull.number, stored, observed)) ||
       (stored.apiReviewReason === 'REVIEW_FEEDBACK_TOO_LARGE' && observed.feedback.length === 0))) {
    return skipApiReview(ctx, piece, stored, 'UNAVAILABLE');
  }
  // A failed head check must not let the fallback deadline erase correlated feedback.
  if (observed.status === 'incomplete') recordIncompleteReview(ctx, piece.pieceId, observed);
  else if (observed.feedback.length > 0) recordCompletedReview(ctx, stored, pull.number, observed);

  const livePull = await github.pull(pull.number);
  if (livePull === null || livePull.state !== 'open') return true;
  if (!sameReviewHead(run, pull, livePull)) {
    if (await canStartPiece(ctx, piece, livePull)) discard(ctx, piece, stored, livePull);
    return true;
  }
  if (observed.status === 'incomplete') {
    holdApiFeedback(ctx, piece, observed.reason);
    return true;
  }
  if (observed.feedback.length === 0) {
    recordCompletedReview(ctx, stored, pull.number, observed);
    return false;
  }
  const current = store.rounds(run.id, piece.pieceId).find(({ attempt }) => attempt === round.attempt) as Reviewed;
  if (piece.roundsUsed >= runLimits.maxReviewRounds) {
    const checks = await readChecks(ctx, piece, pull);
    const currentPull = await github.pull(pull.number);
    if (currentPull === null || currentPull.state !== 'open') return true;
    if (!sameReviewHead(run, pull, currentPull)) {
      if (await canStartPiece(ctx, piece, currentPull)) discard(ctx, piece, current, currentPull);
      return true;
    }
    store.atomic(() => {
      store.updatePiece(run.id, piece.pieceId, {
        state: 'ready', openFindings: (current.apiReviewFindingCount ?? 0) + checks.failing.length, blocker: null,
      });
      store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'concluded' });
      store.addActivity(run.id, 'note', 'Copilot remediation: skipped (review round limit)', piece.pieceId);
    });
    return true;
  }
  await requestApiFix(ctx, piece, current, pull, observed.feedback);
  return true;
}

// Reviews the piece in rounds. The latest round is under way, or its verdict waits for the head's checks; otherwise the next
// round is asked for.
async function review(ctx: PhaseContext, piece: PieceRecord, pull: PullInfo): Promise<void> {
  const rounds = ctx.store.rounds(ctx.run.id, piece.pieceId);
  const round = rounds.at(-1);
  if (round?.state === 'reviewing') return followReviewer(ctx, piece, round, pull);
  if (round?.state === 'posted') {
    const reviewed = round as Reviewed;
    if (reviewed.apiReviewStatus !== 'completed' && (reviewed.apiReviewFindingCount ?? 0) > 0) {
      return holdApiFeedback(ctx, piece, 'UNAVAILABLE');
    }
    if (reviewed.apiReviewStatus === 'completed' && ctx.effects.attempted(ctx, 'post_comment', fixSubject(piece, reviewed))) {
      return requestFix(ctx, piece, reviewed, pull, []);
    }
    if (((reviewed.verdict.verdict === 'approve' && reviewed.verdict.findings.length === 0) ||
      (reviewed.apiReviewStatus === 'completed' && (reviewed.apiReviewFindingCount ?? 0) > 0)) &&
      await fallbackApiReview(ctx, piece, reviewed, pull)) return;
    const current = ctx.store.rounds(ctx.run.id, piece.pieceId).at(-1) as Reviewed;
    return actOnVerdict(ctx, piece, current, pull);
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
  if (ctx.store.scopeHold(ctx.run.id)) return;
  const watched = await watchPull(ctx);
  if (watched.status !== 'open') return;
  const piece = currentPiece(ctx);
  const verified = piece ? await canStartPiece(ctx, piece, watched.pull) : await canEnterConflictStage(ctx, watched.pull);
  if (!verified || !(await noted(ctx, watched.pull))) return;
  if (piece === undefined) return complete(ctx, watched.pull);
  if (moving.has(piece.blocker)) await advance(ctx, piece, watched.pull);
  settle(ctx);
};
