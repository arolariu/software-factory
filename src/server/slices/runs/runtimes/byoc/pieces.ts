import Value from 'typebox/value';
import { legacyPlanV1Schema, planDocumentV2Schema } from '../../instructions/plan-v2.js';
import { verdictProblemNote } from '../../instructions/verdict-v2.js';
import type { PiecePatch } from '../../store/store.js';
import { documentPaths, reviewPath } from '../github-managed/documents.js';
import { bindScope } from '../../instructions/phase-contract.js';
import { canEnterConflictStage, canStartPiece, holdHandoff, stillAtHead } from '../../phase-handoffs.js';
import { pieceNotes, pieceOrder } from '../github-managed/pieces.js';
import { gates, readChecks, type Checks } from '../../pull-checks.js';
import { nextReviewStep } from '../../review-policy.js';
import {
  runLimits,
  type LocalPassKind,
  type PieceBlocker,
  type PieceRecord,
  type PullInfo,
  type PullRef,
  type RoundRecord,
  type RunRecord,
  type SessionRecord,
  type SessionRole,
  type Verdict,
} from '../../types.js';
import {
  BYOC_LEASE_TIMEOUT_SECS,
  byocBranchName,
  effectiveByocPhaseCtx,
  recordByocHead,
  recordByocValidationFailure,
  retireByocSession,
  type ByocPhaseContext,
  type InstructionPin,
} from './context.js';
import { readReviewDocumentFromGitHub, validatePushedCompare, type PushedCompareResult } from './github-validator.js';
import { renderByocInstruction } from './instructions.js';
import { watchByocPull } from './watch.js';

type Reviewed = RoundRecord & { verdict: Verdict };

const moving = new Set<PieceBlocker | null>([null, 'agent_waiting', ...gates]);
const cleared = { attentionCode: null, attentionNote: null } as const;
const parked = ({ state, attentionCode }: RunRecord) =>
  state === 'needs_attention' && attentionCode === 'PIECES_BLOCKED';
const incompatiblePlanCode = 'PLAN_INCOMPATIBLE';
const incompatiblePlanNote =
  'This run was approved with an incompatible legacy plan schema. Stop this run and start a new run to replan.';
const interruptedImplementerNote = 'The BYOC implementation session was interrupted before completion.';
const interruptedReviewerNote = 'The BYOC review session was interrupted before completion.';
const missingBaseBranchNote = 'The repository default branch could not be read.';
const priorReviewStates = new Set<RoundRecord['state']>(['posted', 'followed_up', 'concluded']);
const maxCheckNameChars = 300;
const maxCheckUrlChars = 2_000;
const unnamedCheck = 'Unnamed check';

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

const isWorking = (ctx: ByocPhaseContext): boolean => {
  const current = ctx.store.run(ctx.run.id);
  return current !== undefined && (current.state === 'working' || parked(current));
};

const currentPiece = (ctx: ByocPhaseContext): PieceRecord | undefined =>
  pieceOrder(ctx.store.pieces(ctx.run.id)).find(({ state }) => state !== 'ready' && state !== 'skipped');

function holdIncompatiblePlan(ctx: ByocPhaseContext): void {
  const { run, store } = ctx;
  store.atomic(() => {
    for (const session of store.sessions(run.id).filter(({ active }) => active)) {
      retireByocSession(ctx, session);
    }
    if (store.transition(run.id, ['working', 'needs_attention'], 'needs_attention', {
      attentionCode: incompatiblePlanCode,
      attentionNote: incompatiblePlanNote,
    })) {
      store.addActivity(run.id, 'note', incompatiblePlanNote);
    }
  });
}

function pieceInstructionContext(ctx: ByocPhaseContext, piece: PieceRecord) {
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
        visualEvidenceRequired: false,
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
        visualEvidenceRequired: false,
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

function normalizeFailingChecks(checks: Checks['failing']): Checks['failing'] {
  return checks.map(({ name, url }) => {
    const trimmedName = name.trim();
    const trimmedUrl = url?.trim() ?? '';
    return {
      name: trimmedName.length > 0 ? clipCodePoints(trimmedName, maxCheckNameChars) : unnamedCheck,
      url: trimmedUrl.length > 0 && Array.from(trimmedUrl).length <= maxCheckUrlChars ? trimmedUrl : null,
    };
  });
}

function implementerCommitMessage(piece: PieceRecord, passKind: LocalPassKind): string {
  const title = oneLine(piece.title);
  return passKind === 'fix_piece'
    ? `fix(${piece.pieceId}): address review findings for ${title}`
    : `feat(${piece.pieceId}): ${title}`;
}

function piecePromptSummary(
  passKind: 'implement_piece' | 'review_piece' | 'fix_piece',
  piece: PieceRecord,
): string {
  switch (passKind) {
    case 'review_piece':
      return `Review piece ${piece.pieceId}: ${piece.title}`;
    case 'fix_piece':
      return `Fix review findings for piece ${piece.pieceId}: ${piece.title}`;
    default:
      return `Implement piece ${piece.pieceId}: ${piece.title}`;
  }
}

function block(
  ctx: ByocPhaseContext,
  piece: PieceRecord,
  patch: PiecePatch,
  ended: { row?: SessionRecord; round?: number; note?: string },
): void {
  const { run, store } = ctx;
  store.atomic(() => {
    if (ended.row !== undefined) retireByocSession(ctx, ended.row);
    if (ended.round !== undefined) store.updateRound(run.id, piece.pieceId, ended.round, { state: 'failed' });
    store.updatePiece(run.id, piece.pieceId, patch);
    if (ended.note !== undefined) store.addActivity(run.id, 'note', ended.note, piece.pieceId);
  });
}

async function resolveBaseSha(ctx: ByocPhaseContext, run: RunRecord, pull: PullInfo): Promise<string | null> {
  if (pull.baseSha) return pull.baseSha;
  return (await ctx.github.branch(run.defaultBranch))?.sha ?? null;
}

function launchPieceLease(
  ctx: ByocPhaseContext,
  input: {
    piece: PieceRecord;
    role: Extract<SessionRole, 'implementer' | 'reviewer'>;
    passKind: 'implement_piece' | 'review_piece' | 'fix_piece';
    branchName: string;
    baseSha: string;
    headSha: string;
    prompt: string;
    pin: InstructionPin;
    commitMessage: string;
    allowedWritePrefixes?: string[];
    piecePatch?: PiecePatch;
    addReviewRound?: boolean;
    followUpRoundAttempt?: number;
  },
): void {
  const launched = ctx.store.atomic(() => {
    if (!isWorking(ctx)) return null;
    const currentRun = ctx.store.run(ctx.run.id) as RunRecord;
    if (!currentRun.runnerId) return null;
    const choice = input.role === 'reviewer' ? currentRun.reviewer : currentRun.implementer;
    const created = ctx.store.addSession({
      runId: currentRun.id,
      pieceId: input.piece.pieceId,
      role: input.role,
      workMode: 'byoc',
      model: choice.model,
      modelSource: 'configured',
      reasoningEffort: choice.reasoningEffort,
      sessionId: null,
      headSha: input.headSha,
      pendingTurnId: input.passKind,
      startsPiece: input.passKind === 'implement_piece',
    });
    const promptSummary = piecePromptSummary(input.passKind, input.piece);
    ctx.store.addLocalTurn({
      sessionRowId: created.id,
      runId: currentRun.id,
      passKind: input.passKind,
      baseSha: input.headSha,
      promptSummary,
    });
    if (input.addReviewRound) {
      ctx.store.addRound({
        runId: currentRun.id,
        pieceId: input.piece.pieceId,
        headSha: input.headSha,
        reviewerSession: created.id,
      });
    }
    if (input.followUpRoundAttempt !== undefined) {
      ctx.store.updateRound(currentRun.id, input.piece.pieceId, input.followUpRoundAttempt, {
        state: 'followed_up',
        counted: true,
      });
    }
    if (input.piecePatch !== undefined) {
      ctx.store.updatePiece(currentRun.id, input.piece.pieceId, input.piecePatch);
    }
    return { session: created, run: currentRun, choice };
  });

  if (launched === null) return;

  ctx.byoc.enqueueLease({
    runId: launched.run.id,
    sessionRowId: launched.session.id,
    runnerId: launched.run.runnerId as string,
    role: input.role,
    passKind: input.passKind,
    offer: {
      repoUrl: ctx.remoteUrl,
      defaultBranch: launched.run.defaultBranch,
      branchName: input.branchName,
      baseSha: input.baseSha,
      expectedHeadSha: input.headSha,
      headMustExist: true,
      ...(input.allowedWritePrefixes !== undefined && { allowedWritePrefixes: input.allowedWritePrefixes }),
      model: launched.choice.model,
      reasoningEffort: launched.choice.reasoningEffort ?? '',
      instructions: '',
      prompt: input.prompt,
      loadoutDigest: input.pin.digest,
      author: ctx.author,
      commitMessage: input.commitMessage,
      pushBranch: true,
      timeoutSecs: ctx.timeoutSecs ?? BYOC_LEASE_TIMEOUT_SECS,
    },
  });
}

async function requestImplementation(ctx: ByocPhaseContext, piece: PieceRecord, pull: PullInfo): Promise<void> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const context = pieceInstructionContext(ctx, piece);
  if (context === null) {
    holdIncompatiblePlan(ctx);
    return;
  }

  const baseSha = await resolveBaseSha(ctx, run, pull);
  if (baseSha === null) {
    block(ctx, piece, { blocker: 'implementer_failed' }, { note: missingBaseBranchNote });
    return;
  }

  const pin = ctx.instructionPin(run.id, 'implementer');
  const rendered = renderByocInstruction({
    pass: 'implement_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    workspacePath: null,
    visualEvidence: false,
    piece: context.piece,
    planContext: context.planContext,
    piecePosition: context.piecePosition,
    pieceProgress: context.pieceProgress,
    retryGuidance: piece.retryGuidance,
    customInstructions: run.customInstructions,
  }, pin, []);
  if (!rendered.ok) {
    block(
      ctx,
      piece,
      { blocker: 'implementer_failed', attempts: piece.attempts + 1 },
      { note: pieceNotes.instructionTooLarge },
    );
    return;
  }

  launchPieceLease(ctx, {
    piece,
    role: 'implementer',
    passKind: 'implement_piece',
    pin,
    branchName: pull.headRef || byocBranchName(run.parentIssueNumber, run.id),
    baseSha,
    headSha: pull.headSha,
    prompt: rendered.text,
    commitMessage: implementerCommitMessage(piece, 'implement_piece'),
    piecePatch: {
      state: 'implementing',
      attempts: piece.attempts + 1,
      assignedAt: ctx.now(),
      blocker: null,
      retryGuidance: null,
    },
  });
}

function rejectPush(
  ctx: ByocPhaseContext, row: SessionRecord, pull: PullInfo, startSha: string,
  pass: 'implement_piece' | 'fix_piece' | 'review_piece', valid: PushedCompareResult, attempt?: number,
): void {
  const outside = !valid.ok && valid.code === 'FORBIDDEN_PATH_MODIFIED';
  ctx.store.atomic(() => {
    recordByocValidationFailure(ctx, row.id, {
      code: outside ? 'FORBIDDEN_PATH_MODIFIED' : 'COMPARE_INCOMPLETE',
      summary: outside ? 'The push changed files outside the assigned phase.' : 'The pushed change could not be verified.',
    });
    holdHandoff(effectiveByocPhaseCtx(ctx), outside ? { kind: 'outside', paths: valid.paths } : { kind: 'incomplete' }, {
      pass, row, startSha, pull, ...(attempt !== undefined && { attempt }),
    });
  });
}

async function followImplementer(ctx: ByocPhaseContext, piece: PieceRecord, pull: PullInfo): Promise<void> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const row = ctx.store.activeSession(run.id, 'implementer', piece.pieceId);
  const revisingRound = piece.state === 'revising'
    ? ctx.store.rounds(run.id, piece.pieceId).findLast((round) => round.state === 'followed_up')
    : undefined;

  const failImplementer = (note?: string): void => {
    block(ctx, piece, { blocker: 'implementer_failed' }, {
      ...(row !== undefined && { row }),
      ...(revisingRound !== undefined && { round: revisingRound.attempt }),
      ...(note !== undefined && { note }),
    });
  };

  if (row === undefined) {
    failImplementer();
    return;
  }

  const turn = ctx.store.localTurn(row.id);
  if (turn === undefined) {
    failImplementer();
    return;
  }

  const activeLease = ctx.byoc.getActiveLeaseForSession(row.id);

  if (turn.status === 'queued' || turn.status === 'running') {
    if (activeLease !== null) return;
    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(row.id, {
        status: 'failed',
        errorCode: 'BYOC_SESSION_INTERRUPTED',
        errorNote: interruptedImplementerNote,
        endedAt: ctx.now(),
      });
      retireByocSession(ctx, row);
      if (revisingRound !== undefined) {
        ctx.store.updateRound(run.id, piece.pieceId, revisingRound.attempt, { state: 'failed' });
      }
      ctx.store.updatePiece(run.id, piece.pieceId, { blocker: 'implementer_failed' });
      ctx.store.addActivity(run.id, 'note', interruptedImplementerNote, piece.pieceId);
    });
    return;
  }

  const pass = piece.state === 'revising' ? 'fix_piece' : 'implement_piece';
  if (pull.headSha !== turn.baseSha && (turn.status !== 'completed' || turn.resultSha !== pull.headSha)) {
    return holdHandoff(effectiveByocPhaseCtx(ctx), { kind: 'incomplete' }, {
      pass, row, pull, startSha: turn.baseSha,
    });
  }
  if (turn.status === 'failed' || turn.status === 'timed_out' || turn.status === 'aborted') {
    failImplementer(turn.errorNote ?? undefined);
    return;
  }

  const resultSha = turn.resultSha;
  if (resultSha === null || resultSha === turn.baseSha) {
    recordByocValidationFailure(ctx, row.id, { code: 'NO_CHANGES', summary: pieceNotes.noChanges });
    failImplementer(pieceNotes.noChanges);
    return;
  }

  const scope = bindScope({ pass, issueNumber: run.parentIssueNumber });
  const valid = await validatePushedCompare(ctx.github, turn.baseSha, resultSha, [], { scope });
  if (!valid.ok || turn.baseSha !== row.headSha || await ctx.github.compareAncestry(turn.baseSha, resultSha) !== 'ahead' ||
      !await stillAtHead(ctx.github, run, pull, resultSha)) {
    return rejectPush(ctx, row, pull, turn.baseSha, pass, valid);
  }
  if (!valid.files.length) {
    recordByocValidationFailure(ctx, row.id, { code: 'NO_CHANGES', summary: pieceNotes.noChanges });
    failImplementer(pieceNotes.noChanges);
    return;
  }
  ctx.store.atomic(() => {
    retireByocSession(ctx, row);
    recordByocHead(ctx, pull);
    ctx.store.updatePiece(run.id, piece.pieceId, {
      state: 'in_review',
      blocker: null,
      checksWaitStartedAt: null,
    });
  });
}

async function requestReview(
  ctx: ByocPhaseContext,
  piece: PieceRecord,
  pull: PullInfo,
  rounds: readonly RoundRecord[],
): Promise<void> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const context = pieceInstructionContext(ctx, piece);
  if (context === null) {
    holdIncompatiblePlan(ctx);
    return;
  }

  const baseSha = await resolveBaseSha(ctx, run, pull);
  if (baseSha === null) {
    block(ctx, piece, { blocker: 'reviewer_failed' }, { note: missingBaseBranchNote });
    return;
  }

  const attempt = Math.max(0, ...rounds.map((round) => round.attempt)) + 1;
  const path = reviewPath(run.parentIssueNumber, piece.pieceId, attempt);
  const prev = previousReviewPath(run.parentIssueNumber, piece.pieceId, rounds);
  const planDir = documentPaths(run.parentIssueNumber).directory;

  const pin = ctx.instructionPin(run.id, 'reviewer');
  const allowedWritePrefixes = [`${planDir}/`];
  const rendered = renderByocInstruction({
    pass: 'review_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    workspacePath: null,
    headSha: pull.headSha,
    reviewPath: path,
    ...(prev !== null && { previousReviewPath: prev }),
    round: attempt,
    fixRoundsUsed: piece.roundsUsed,
    maxFixRounds: runLimits.maxReviewRounds,
    visualEvidence: false,
    piece: context.piece,
    planContext: context.planContext,
    piecePosition: context.piecePosition,
    pieceProgress: context.pieceProgress,
    customInstructions: run.customInstructions,
  }, pin, allowedWritePrefixes);
  if (!rendered.ok) {
    block(ctx, piece, { blocker: 'reviewer_failed' }, { note: pieceNotes.instructionTooLarge });
    return;
  }

  launchPieceLease(ctx, {
    piece,
    role: 'reviewer',
    passKind: 'review_piece',
    pin,
    branchName: pull.headRef || byocBranchName(run.parentIssueNumber, run.id),
    baseSha,
    headSha: pull.headSha,
    prompt: rendered.text,
    commitMessage: `docs(review): review piece ${piece.pieceId} round ${attempt}`,
    allowedWritePrefixes,
    addReviewRound: true,
  });
}

async function followReviewer(
  ctx: ByocPhaseContext,
  piece: PieceRecord,
  round: RoundRecord,
  pull: PullInfo,
): Promise<void> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const row = ctx.store.sessions(run.id).find(({ id }) => id === round.reviewerSession);
  if (row === undefined || !row.active) {
    block(ctx, piece, { blocker: 'reviewer_failed' }, { round: round.attempt });
    return;
  }

  const failReview = (note?: string): void => {
    block(ctx, piece, { blocker: 'reviewer_failed' }, {
      row,
      round: round.attempt,
      ...(note !== undefined && { note }),
    });
  };

  const turn = ctx.store.localTurn(row.id);
  if (turn === undefined) {
    failReview();
    return;
  }

  const activeLease = ctx.byoc.getActiveLeaseForSession(row.id);

  if (turn.status === 'queued' || turn.status === 'running') {
    if (activeLease !== null) return;
    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(row.id, {
        status: 'failed',
        errorCode: 'BYOC_SESSION_INTERRUPTED',
        errorNote: interruptedReviewerNote,
        endedAt: ctx.now(),
      });
      retireByocSession(ctx, row);
      ctx.store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'failed' });
      ctx.store.updatePiece(run.id, piece.pieceId, { blocker: 'reviewer_failed' });
      ctx.store.addActivity(run.id, 'note', interruptedReviewerNote, piece.pieceId);
    });
    return;
  }

  if (pull.headSha !== turn.baseSha && (turn.status !== 'completed' || turn.resultSha !== pull.headSha)) {
    return holdHandoff(effectiveByocPhaseCtx(ctx), { kind: 'incomplete' }, {
      pass: 'review_piece', row, pull, startSha: round.headSha, attempt: round.attempt,
    });
  }
  if (turn.status === 'failed' || turn.status === 'timed_out' || turn.status === 'aborted') {
    failReview(turn.errorNote ?? undefined);
    return;
  }

  const path = reviewPath(run.parentIssueNumber, piece.pieceId, round.attempt);
  const planDir = documentPaths(run.parentIssueNumber).directory;
  const resultSha = turn.resultSha;
  if (resultSha === null || resultSha === turn.baseSha) {
    const note = verdictProblemNote('REVIEW_FILE_MISSING', path);
    recordByocValidationFailure(ctx, row.id, { code: 'REVIEW_FILE_MISSING', summary: note });
    failReview(note);
    return;
  }

  const scope = bindScope({ pass: 'review_piece', issueNumber: run.parentIssueNumber, pieceId: piece.pieceId, round: round.attempt });
  const valid = await validatePushedCompare(ctx.github, turn.baseSha, resultSha, [`${planDir}/`], { scope });
  if (!valid.ok || turn.baseSha !== round.headSha || row.headSha !== round.headSha ||
    pull.headSha !== resultSha || await ctx.github.compareAncestry(round.headSha, resultSha) !== 'ahead') {
    return rejectPush(ctx, row, pull, round.headSha, 'review_piece', valid, round.attempt);
  }

  if (!valid.files.some((file) => file.path === path)) {
    const note = verdictProblemNote('REVIEW_FILE_MISSING', path);
    recordByocValidationFailure(ctx, row.id, { code: 'REVIEW_FILE_MISSING', summary: note });
    failReview(note);
    return;
  }

  const read = await readReviewDocumentFromGitHub(ctx.github, {
    issueNumber: run.parentIssueNumber,
    pieceId: piece.pieceId,
    attempt: round.attempt,
    headSha: resultSha,
    expectedHeadSha: round.headSha,
    acceptanceCheckCount: piece.acceptanceChecks.length,
  });
  if (!await stillAtHead(ctx.github, run, pull, resultSha)) {
    return rejectPush(ctx, row, pull, round.headSha, 'review_piece', valid, round.attempt);
  }
  if (!read.ok) {
    const note = verdictProblemNote(read.problem, path, read.diagnostics);
    recordByocValidationFailure(ctx, row.id, { code: read.problem, summary: note });
    failReview(note);
    return;
  }

  ctx.store.atomic(() => {
    retireByocSession(ctx, row);
    recordByocHead(ctx, pull);
    ctx.store.updateRound(run.id, piece.pieceId, round.attempt, {
      state: 'posted',
      verdict: read.verdict,
    });
  });
}

function discardRound(ctx: ByocPhaseContext, piece: PieceRecord, round: RoundRecord, pull: PullInfo): void {
  const { run, store } = ctx;
  store.atomic(() => {
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'discarded' });
    store.updatePiece(run.id, piece.pieceId, { blocker: null, checksWaitStartedAt: null });
    const fix = store.activeSession(run.id, 'implementer', piece.pieceId);
    if (fix !== undefined) retireByocSession(ctx, fix);
    recordByocHead(ctx, pull);
  });
}

async function requestFix(
  ctx: ByocPhaseContext,
  piece: PieceRecord,
  round: Reviewed,
  pull: PullInfo,
  failingChecks: Checks['failing'],
): Promise<void> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const context = pieceInstructionContext(ctx, piece);
  if (context === null) {
    holdIncompatiblePlan(ctx);
    return;
  }

  const baseSha = await resolveBaseSha(ctx, run, pull);
  if (baseSha === null) {
    block(
      ctx,
      piece,
      { blocker: 'implementer_failed', checksWaitStartedAt: null },
      { round: round.attempt, note: missingBaseBranchNote },
    );
    return;
  }

  const pin = ctx.instructionPin(run.id, 'implementer');
  const rendered = renderByocInstruction({
    pass: 'fix_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    workspacePath: null,
    reviewPath: reviewPath(run.parentIssueNumber, piece.pieceId, round.attempt),
    round: round.attempt,
    visualEvidence: false,
    piece: context.piece,
    planContext: context.planContext,
    findings: round.verdict.findings,
    failingChecks: normalizeFailingChecks(failingChecks),
    retryGuidance: piece.retryGuidance,
    customInstructions: run.customInstructions,
  }, pin, []);
  if (!rendered.ok) {
    block(
      ctx,
      piece,
      { blocker: 'implementer_failed', checksWaitStartedAt: null },
      { round: round.attempt, note: pieceNotes.instructionTooLarge },
    );
    return;
  }

  launchPieceLease(ctx, {
    piece,
    role: 'implementer',
    passKind: 'fix_piece',
    pin,
    branchName: pull.headRef || byocBranchName(run.parentIssueNumber, run.id),
    baseSha,
    headSha: pull.headSha,
    prompt: rendered.text,
    commitMessage: implementerCommitMessage(piece, 'fix_piece'),
    followUpRoundAttempt: round.attempt,
    piecePatch: {
      state: 'revising',
      roundsUsed: piece.roundsUsed + 1,
      checksWaitStartedAt: null,
      blocker: null,
      retryGuidance: null,
    },
  });
}

async function actOnVerdict(
  ctx: ByocPhaseContext,
  piece: PieceRecord,
  round: Reviewed,
  pull: PullInfo,
): Promise<void> {
  const { run, store } = ctx;
  const currentRun = store.run(run.id) as RunRecord;
  if (pull.headSha !== (currentRun.pull as PullRef).headSha) {
    discardRound(ctx, piece, round, pull);
    return;
  }

  const checks = await readChecks(effectiveByocPhaseCtx(ctx), piece, pull);
  if (!await stillAtHead(ctx.github, run, pull) || !isWorking(ctx)) return;
  const { verdict, findings } = round.verdict;
  const step = nextReviewStep({
    verdict,
    checks: checks.state,
    roundsUsed: piece.roundsUsed,
    checksWaitStartedAt: piece.checksWaitStartedAt,
    now: ctx.now(),
  });

  if (step === 'follow_up') {
    await requestFix(ctx, piece, round, pull, checks.failing);
    return;
  }

  if (step === 'wait_for_checks') {
    const startedAt = checks.state === 'pending' ? piece.checksWaitStartedAt ?? ctx.now() : null;
    if (startedAt !== piece.checksWaitStartedAt) {
      store.updatePiece(run.id, piece.pieceId, { checksWaitStartedAt: startedAt });
    }
    return;
  }

  const openFindings = step === 'ready' ? 0 : findings.length + checks.failing.length;
  store.atomic(() => {
    store.updatePiece(run.id, piece.pieceId, { state: 'ready', openFindings, blocker: null });
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'concluded' });
  });
}

async function review(ctx: ByocPhaseContext, piece: PieceRecord, pull: PullInfo): Promise<void> {
  const rounds = ctx.store.rounds(ctx.run.id, piece.pieceId);
  const round = rounds.at(-1);
  if (round?.state === 'reviewing') {
    await followReviewer(ctx, piece, round, pull);
    return;
  }
  if (round?.state === 'posted') {
    await actOnVerdict(ctx, piece, round as Reviewed, pull);
    return;
  }
  await requestReview(ctx, piece, pull, rounds);
}

async function advance(ctx: ByocPhaseContext, piece: PieceRecord, pull: PullInfo): Promise<void> {
  switch (piece.state) {
    case 'pending':
      await requestImplementation(ctx, piece, pull);
      return;
    case 'implementing':
    case 'revising':
      await followImplementer(ctx, piece, pull);
      return;
    case 'in_review':
      await review(ctx, piece, pull);
      return;
  }
}

function settle(ctx: ByocPhaseContext): void {
  const { store } = ctx;
  const run = store.run(ctx.run.id) as RunRecord;
  const blocked = (currentPiece(ctx)?.blocker ?? null) !== null;
  if (blocked && run.state === 'working') {
    store.transition(run.id, ['working'], 'needs_attention', {
      attentionCode: 'PIECES_BLOCKED',
      attentionNote: null,
    });
  } else if (!blocked && parked(run)) {
    store.transition(run.id, ['needs_attention'], 'working', cleared);
  }
}

/** Advances sequential BYOC piece implementation, review, and fix leases. */
export async function byocPieces(
  ctx: ByocPhaseContext,
  onAllPiecesReady: (ctx: ByocPhaseContext, pull: PullInfo) => Promise<void>,
): Promise<void> {
  if (ctx.store.scopeHold(ctx.run.id)) return;
  const watched = await watchByocPull(ctx);
  if (watched.status !== 'open' || !isWorking(ctx)) return;
  const pull = watched.pull;

  const piece = currentPiece(ctx);
  if (piece === undefined) {
    if (!await canEnterConflictStage(effectiveByocPhaseCtx(ctx), pull)) return;
    const run = ctx.store.run(ctx.run.id) as RunRecord;
    if (parked(run)) {
      ctx.store.transition(run.id, ['needs_attention'], 'working', cleared);
    }
    await onAllPiecesReady(ctx, pull);
    return;
  }

  if (!await canStartPiece(effectiveByocPhaseCtx(ctx), piece, pull)) return;
  if (!moving.has(piece.blocker)) {
    settle(ctx);
    return;
  }

  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (piece.blocker === null && parked(run)) {
    ctx.store.transition(run.id, ['needs_attention'], 'working', cleared);
  }

  await advance(ctx, piece, pull);
  settle(ctx);
}
