import Value from 'typebox/value';
import { classifyFrontendWorkItem } from '../../identity/visual-evidence-policy.js';
import { legacyPlanV1Schema, planDocumentV2Schema } from '../../instructions/plan-v2.js';
import { validateReviewDocument, verdictProblemNote } from '../../instructions/verdict-v2.js';
import type { PiecePatch } from '../../persistence/run-store.js';
import { proceed, refusal } from '../effects-runner.js';
import { classifyChanges, reviewPath } from '../github-managed/documents.js';
import { pieceNotes, pieceOrder } from '../github-managed/pieces.js';
import { gates, readChecks, type Checks } from '../pull-checks.js';
import { nextReviewStep } from '../review-policy.js';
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
} from '../types.js';
import { resolvePhaseAgent, type ResolvedPhaseAgent } from './agent-binding.js';
import {
  clipNote,
  commitSubject,
  effectivePhaseCtx,
  formatForbiddenPathsNote,
  recordLocalHead,
  recordPostTurnValidationFailure,
  resolveWorkspacePath,
  retainOrCleanupWorkspace,
  retireLocalSession,
  workspaceRetentionMs,
  type LocalPhaseContext,
} from './context.js';
import type { LocalToolContextInput } from './factory-tools.js';
import { renderLocalInstruction } from './instructions.js';
import { publishStagedVisualEvidence } from './visual-evidence.js';
import { watchLocalPull } from './watch.js';
import { runBranchName } from './workspace.js';

type Reviewed = RoundRecord & { verdict: Verdict };

interface WorkspaceSnapshot {
  branchName: string;
  relativePath: string;
  baseSha: string;
  headSha: string;
}

const moving = new Set<PieceBlocker | null>([null, 'agent_waiting', ...gates]);
const cleared = { attentionCode: null, attentionNote: null } as const;
const parked = ({ state, attentionCode }: RunRecord) =>
  state === 'needs_attention' && attentionCode === 'PIECES_BLOCKED';
const incompatiblePlanCode = 'PLAN_INCOMPATIBLE';
const incompatiblePlanNote =
  'This run was approved with an incompatible legacy plan schema. Stop this run and start a new run to replan.';
const workspaceDivergedNote =
  'The run branch diverged from the local workspace; reconcile or retry.';
const interruptedImplementerNote = 'The local implementation session was interrupted before completion.';
const interruptedReviewerNote = 'The local review session was interrupted before completion.';
const missingWorkspaceNote = 'The run workspace record is missing.';
const priorReviewStates = new Set<RoundRecord['state']>(['posted', 'followed_up', 'concluded']);
const maxCheckNameChars = 300;
const maxCheckUrlChars = 2_000;
const unnamedCheck = 'Unnamed check';

const signalOpt = (signal: AbortSignal | undefined): { signal?: AbortSignal } =>
  signal === undefined ? {} : { signal };

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

const isWorking = (ctx: LocalPhaseContext): boolean => {
  const current = ctx.store.run(ctx.run.id);
  return current !== undefined && (current.state === 'working' || parked(current));
};

const currentPiece = (ctx: LocalPhaseContext): PieceRecord | undefined =>
  pieceOrder(ctx.store.pieces(ctx.run.id)).find(({ state }) => state !== 'ready' && state !== 'skipped');

function branchNameFor(ctx: LocalPhaseContext, run: RunRecord): string {
  return ctx.store.workspace(run.id)?.branchName ?? runBranchName(run.parentIssueNumber, run.id);
}

function holdIncompatiblePlan(ctx: LocalPhaseContext): void {
  const { run, store } = ctx;
  store.atomic(() => {
    for (const session of store.sessions(run.id).filter(({ active }) => active)) {
      retireLocalSession(ctx, session);
    }
    if (store.transition(run.id, ['working', 'needs_attention'], 'needs_attention', {
      attentionCode: incompatiblePlanCode,
      attentionNote: incompatiblePlanNote,
    })) {
      store.addActivity(run.id, 'note', incompatiblePlanNote);
    }
  });
}

function pieceInstructionContext(ctx: LocalPhaseContext, piece: PieceRecord) {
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

function block(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  patch: PiecePatch,
  ended: { row?: SessionRecord; round?: number; note?: string },
): void {
  const { run, store } = ctx;
  store.atomic(() => {
    if (ended.row !== undefined) retireLocalSession(ctx, ended.row);
    if (ended.round !== undefined) store.updateRound(run.id, piece.pieceId, ended.round, { state: 'failed' });
    store.updatePiece(run.id, piece.pieceId, patch);
    if (ended.note !== undefined) store.addActivity(run.id, 'note', ended.note, piece.pieceId);
  });
}

function holdStartFailure(
  ctx: LocalPhaseContext,
  ws: WorkspaceSnapshot,
  piece: PieceRecord,
  patch: PiecePatch,
  ended: { round?: number; note: string },
): void {
  ctx.store.atomic(() => {
    ctx.store.upsertWorkspace({
      runId: ctx.run.id,
      branchName: ws.branchName,
      workspacePath: ws.relativePath,
      baseSha: ws.baseSha,
      headSha: ws.headSha,
      state: 'retained',
      retainUntil: ctx.now() + workspaceRetentionMs,
    });
    if (ended.round !== undefined) ctx.store.updateRound(ctx.run.id, piece.pieceId, ended.round, { state: 'failed' });
    ctx.store.updatePiece(ctx.run.id, piece.pieceId, patch);
    ctx.store.addActivity(ctx.run.id, 'note', ended.note, piece.pieceId);
  });
}

async function prepareWorkspace(
  ctx: LocalPhaseContext,
  run: RunRecord,
  pull: PullInfo,
): Promise<{ ok: true; workspacePath: string; snapshot: WorkspaceSnapshot } | { ok: false; snapshot?: WorkspaceSnapshot }> {
  const branchName = branchNameFor(ctx, run);
  const ensured = await ctx.workspace.ensureWorkspace({
    runId: run.id,
    remoteUrl: ctx.remoteUrl,
    defaultBranch: run.defaultBranch,
    branchName,
    expectedHeadSha: pull.headSha,
    auth: await ctx.gitAuth(),
    ...signalOpt(ctx.signal),
  });

  if (!isWorking(ctx)) return { ok: false };

  const snapshot: WorkspaceSnapshot = {
    branchName,
    relativePath: ensured.relativePath,
    baseSha: ensured.baseSha,
    headSha: ensured.headSha,
  };

  if (ensured.diverged) {
    return { ok: false, snapshot };
  }

  await ctx.workspace.resetToHead(ensured.workspacePath, ensured.headSha, ctx.signal);
  if (!isWorking(ctx)) return { ok: false };

  return { ok: true, workspacePath: ensured.workspacePath, snapshot };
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

function pieceToolContext(
  run: RunRecord,
  piece: PieceRecord,
  planSummary: string,
  review?: LocalToolContextInput['review'],
): LocalToolContextInput {
  return {
    issueNumber: run.parentIssueNumber,
    issueTitle: run.title,
    repository: `${run.repoOwner}/${run.repoName}`,
    planSummary,
    piece: {
      id: piece.pieceId,
      title: piece.title,
      scope: piece.scope,
      acceptanceChecks: piece.acceptanceChecks,
      dependsOn: piece.dependsOn,
    },
    ...(review !== undefined && { review }),
  };
}

function launchPieceTurn(
  ctx: LocalPhaseContext,
  input: {
    piece: PieceRecord;
    role: Extract<SessionRole, 'implementer' | 'reviewer'>;
    passKind: 'implement_piece' | 'review_piece' | 'fix_piece';
    workspacePath: string;
    snapshot: WorkspaceSnapshot;
    prompt: string;
    agent: ResolvedPhaseAgent;
    toolContext: LocalToolContextInput;
    piecePatch?: PiecePatch;
    addReviewRound?: boolean;
    followUpRoundAttempt?: number;
  },
): void {
  const agentScripts = input.agent.scripts.map((script) => script.name);
  const launched = ctx.store.atomic(() => {
    if (!isWorking(ctx)) return null;
    const currentRun = ctx.store.run(ctx.run.id) as RunRecord;
    const choice = input.role === 'reviewer' ? currentRun.reviewer : currentRun.implementer;
    ctx.store.upsertWorkspace({
      runId: currentRun.id,
      branchName: input.snapshot.branchName,
      workspacePath: input.snapshot.relativePath,
      baseSha: input.snapshot.baseSha,
      headSha: input.snapshot.headSha,
      state: 'busy',
      retainUntil: null,
    });
    const created = ctx.store.addSession({
      runId: currentRun.id,
      pieceId: input.piece.pieceId,
      role: input.role,
      workMode: 'factory_managed',
      model: choice.model,
      modelSource: 'configured',
      reasoningEffort: choice.reasoningEffort,
      sessionId: null,
      headSha: input.snapshot.headSha,
      pendingTurnId: input.passKind,
    });
    const promptSummary = piecePromptSummary(input.passKind, input.piece);
    ctx.store.addLocalTurn({
      sessionRowId: created.id,
      runId: currentRun.id,
      passKind: input.passKind,
      baseSha: input.snapshot.headSha,
      promptSummary,
      agentPackage: input.agent.packageName,
      agentName: input.agent.agentName,
      agentSkills: input.agent.skills,
      agentScripts,
    });
    if (input.addReviewRound) {
      ctx.store.addRound({
        runId: currentRun.id,
        pieceId: input.piece.pieceId,
        headSha: input.snapshot.headSha,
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
    return { session: created, run: currentRun, choice, promptSummary };
  });

  if (launched === null) return;

  ctx.supervisor.enqueue({
    runId: launched.run.id,
    sessionRowId: launched.session.id,
    pieceId: input.piece.pieceId,
    passKind: input.passKind,
    workspacePath: input.workspacePath,
    model: launched.choice.model,
    reasoningEffort: launched.choice.reasoningEffort,
    prompt: input.prompt,
    promptSummary: launched.promptSummary,
    agent: input.agent,
    toolContext: input.toolContext,
    prepareRetry: (retrySignal) => ctx.workspace.resetToHead(input.workspacePath, input.snapshot.headSha, retrySignal),
    copilotToken: ctx.copilotToken,
  });
}

async function requestImplementation(ctx: LocalPhaseContext, piece: PieceRecord, pull: PullInfo): Promise<void> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const context = pieceInstructionContext(ctx, piece);
  if (context === null) {
    holdIncompatiblePlan(ctx);
    return;
  }

  const prepared = await prepareWorkspace(ctx, run, pull);
  if (!prepared.ok) {
    if (prepared.snapshot !== undefined) {
      holdStartFailure(ctx, prepared.snapshot, piece, { blocker: 'implementer_failed' }, {
        note: workspaceDivergedNote,
      });
    }
    return;
  }

  const phaseAgent = resolvePhaseAgent('implement_piece');
  const rendered = renderLocalInstruction({
    pass: 'implement_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    workspacePath: prepared.workspacePath,
    bundledScripts: phaseAgent.scripts,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
    piece: context.piece,
    planContext: context.planContext,
    piecePosition: context.piecePosition,
    pieceProgress: context.pieceProgress,
    retryGuidance: piece.retryGuidance,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    holdStartFailure(
      ctx,
      prepared.snapshot,
      piece,
      { blocker: 'implementer_failed', attempts: piece.attempts + 1 },
      { note: pieceNotes.instructionTooLarge },
    );
    return;
  }

  launchPieceTurn(ctx, {
    piece,
    role: 'implementer',
    passKind: 'implement_piece',
    workspacePath: prepared.workspacePath,
    snapshot: prepared.snapshot,
    prompt: rendered.text,
    agent: phaseAgent,
    toolContext: pieceToolContext(run, piece, context.planContext.summary),
    piecePatch: {
      state: 'implementing',
      attempts: piece.attempts + 1,
      assignedAt: ctx.now(),
      blocker: null,
      retryGuidance: null,
    },
  });
}

async function followImplementer(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  pull: PullInfo,
): Promise<string | null> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const row = ctx.store.activeSession(run.id, 'implementer', piece.pieceId);
  const revisingRound = piece.state === 'revising'
    ? ctx.store.rounds(run.id, piece.pieceId).findLast((round) => round.state === 'followed_up')
    : undefined;

  const failImplementer = async (note?: string): Promise<void> => {
    block(ctx, piece, { blocker: 'implementer_failed' }, {
      ...(row !== undefined && { row }),
      ...(revisingRound !== undefined && { round: revisingRound.attempt }),
      ...(note !== undefined && { note }),
    });
    await retainOrCleanupWorkspace(ctx, 'retain');
  };

  if (row === undefined) {
    await failImplementer();
    return null;
  }

  const turn = ctx.store.localTurn(row.id);
  if (turn === undefined) {
    await failImplementer();
    return null;
  }

  if (turn.status === 'queued' || turn.status === 'running') {
    if (ctx.supervisor.isLive(row.id)) return null;
    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(row.id, {
        status: 'failed',
        errorCode: 'LOCAL_SESSION_INTERRUPTED',
        errorNote: interruptedImplementerNote,
        endedAt: ctx.now(),
      });
      retireLocalSession(ctx, row);
      if (revisingRound !== undefined) {
        ctx.store.updateRound(run.id, piece.pieceId, revisingRound.attempt, { state: 'failed' });
      }
      ctx.store.updatePiece(run.id, piece.pieceId, { blocker: 'implementer_failed' });
      ctx.store.addActivity(run.id, 'note', interruptedImplementerNote, piece.pieceId);
    });
    await retainOrCleanupWorkspace(ctx, 'retain');
    return null;
  }

  if (turn.status === 'failed' || turn.status === 'timed_out' || turn.status === 'aborted') {
    await failImplementer(turn.errorNote ?? undefined);
    return questionNoteForTurn(turn);
  }

  const ws = ctx.store.workspace(run.id);
  if (ws === undefined) {
    await failImplementer(missingWorkspaceNote);
    return null;
  }

  const wsPath = resolveWorkspacePath(ctx, ws.workspacePath);
  const phaseCtx = effectivePhaseCtx(ctx);
  let resultSha = turn.resultSha;

  // Subcase A: Publish staged visual evidence, validate changes, commit locally, and persist resultSha before pushing.
  if (resultSha === null) {
    if (ctx.visualEvidenceEnabled !== false) {
      const published = await publishStagedVisualEvidence({
        run,
        pull,
        publicationId: row.id,
        workspacePath: wsPath,
        host: ctx.host,
        effects: ctx.effects,
        phaseCtx,
        uploader: ctx.visualUploader,
      });
      if (published.status === 'pending') return null;
      if (!isWorking(ctx)) return null;
      if (published.status === 'failed') {
        ctx.store.addActivity(run.id, 'note', published.reason, piece.pieceId);
      }
    }

    const valid = await ctx.workspace.validateChanges(wsPath, ctx.signal);
    if (!valid.ok) {
      const note = formatForbiddenPathsNote(valid.code, valid.paths);
      recordPostTurnValidationFailure(ctx, row.id, { code: valid.code, summary: note });
      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
      await failImplementer(note);
      return null;
    }

    const committed = await ctx.workspace.commitAll({
      workspacePath: wsPath,
      message: implementerCommitMessage(piece, turn.passKind),
      authorName: ctx.author.name,
      authorEmail: ctx.author.email,
      runId: run.id,
      ...signalOpt(ctx.signal),
    });
    if (committed === null) {
      recordPostTurnValidationFailure(ctx, row.id, { code: 'NO_CHANGES', summary: pieceNotes.noChanges });
      await failImplementer(pieceNotes.noChanges);
      return null;
    }

    const planChanged = classifyChanges(committed.files, run.parentIssueNumber).planDocuments.length > 0;
    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(row.id, { resultSha: committed.sha });
      ctx.store.updateWorkspace(run.id, { headSha: committed.sha });
      if (planChanged) ctx.store.addActivity(run.id, 'note', pieceNotes.planChanged, piece.pieceId);
    });
    resultSha = committed.sha;
  }

  // Subcase B: Local commit persisted — push through the effect ledger without re-running the LLM.
  const pushSubj = commitSubject(ws.branchName, resultSha);
  const pushResult = await ctx.effects.perform(
    phaseCtx,
    { pieceId: piece.pieceId, kind: 'push_branch', subject: pushSubj },
    async () => {
      await ctx.workspace.push({
        workspacePath: wsPath,
        branchName: ws.branchName,
        expectedSha: resultSha,
        auth: await ctx.gitAuth(),
        ...signalOpt(ctx.signal),
      });
      return resultSha;
    },
  );
  if (pushResult.status === 'failed') {
    await failImplementer(refusal({ pieceId: piece.pieceId, kind: 'push_branch', subject: pushSubj }, pushResult.code));
    return null;
  }
  if (proceed(phaseCtx, pushResult) === null) return null;

  ctx.store.atomic(() => {
    ctx.store.updateWorkspace(run.id, { pushedSha: resultSha, state: 'ready', retainUntil: null });
    retireLocalSession(ctx, row);
    recordLocalHead(ctx, { ...pull, headSha: resultSha });
    ctx.store.updatePiece(run.id, piece.pieceId, {
      state: 'in_review',
      blocker: null,
      checksWaitStartedAt: null,
    });
  });
  return null;
}

async function requestReview(
  ctx: LocalPhaseContext,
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

  const attempt = Math.max(0, ...rounds.map((round) => round.attempt)) + 1;
  const path = reviewPath(run.parentIssueNumber, piece.pieceId, attempt);
  const prev = previousReviewPath(run.parentIssueNumber, piece.pieceId, rounds);

  const prepared = await prepareWorkspace(ctx, run, pull);
  if (!prepared.ok) {
    if (prepared.snapshot !== undefined) {
      holdStartFailure(ctx, prepared.snapshot, piece, { blocker: 'reviewer_failed' }, {
        note: workspaceDivergedNote,
      });
    }
    return;
  }

  const phaseAgent = resolvePhaseAgent('review_piece');
  const rendered = renderLocalInstruction({
    pass: 'review_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    workspacePath: prepared.workspacePath,
    bundledScripts: phaseAgent.scripts,
    headSha: prepared.snapshot.headSha,
    reviewPath: path,
    ...(prev !== null && { previousReviewPath: prev }),
    round: attempt,
    fixRoundsUsed: piece.roundsUsed,
    maxFixRounds: runLimits.maxReviewRounds,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
    piece: context.piece,
    planContext: context.planContext,
    piecePosition: context.piecePosition,
    pieceProgress: context.pieceProgress,
    retryGuidance: piece.retryGuidance,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    holdStartFailure(
      ctx,
      prepared.snapshot,
      piece,
      { blocker: 'reviewer_failed' },
      { note: pieceNotes.instructionTooLarge },
    );
    return;
  }

  launchPieceTurn(ctx, {
    piece,
    role: 'reviewer',
    passKind: 'review_piece',
    workspacePath: prepared.workspacePath,
    snapshot: prepared.snapshot,
    prompt: rendered.text,
    agent: phaseAgent,
    toolContext: pieceToolContext(run, piece, context.planContext.summary, {
      pieceId: piece.pieceId,
      round: attempt,
      headSha: prepared.snapshot.headSha,
      acceptanceCheckCount: piece.acceptanceChecks.length,
    }),
    piecePatch: { retryGuidance: null },
    addReviewRound: true,
  });
}

function useUpRound(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  round: RoundRecord,
  row: SessionRecord,
  baseSha: string,
): void {
  const { run, store } = ctx;
  const left = piece.roundsUsed < runLimits.maxReviewRounds;
  store.atomic(() => {
    retireLocalSession(ctx, row);
    store.updateWorkspace(run.id, { headSha: baseSha, state: 'ready', retainUntil: null });
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'discarded', counted: left });
    if (left) {
      store.updatePiece(run.id, piece.pieceId, { roundsUsed: piece.roundsUsed + 1 });
      return;
    }
    store.updatePiece(run.id, piece.pieceId, { state: 'ready', openFindings: null, blocker: null });
    store.addActivity(run.id, 'note', pieceNotes.reviewChangedCode, piece.pieceId);
  });
}

async function followReviewer(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  round: RoundRecord,
  pull: PullInfo,
): Promise<string | null> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const row = ctx.store.sessions(run.id).find(({ id }) => id === round.reviewerSession);
  if (row === undefined || !row.active) {
    block(ctx, piece, { blocker: 'reviewer_failed' }, { round: round.attempt });
    await retainOrCleanupWorkspace(ctx, 'retain');
    return null;
  }

  const failReview = async (note?: string): Promise<void> => {
    block(ctx, piece, { blocker: 'reviewer_failed' }, {
      row,
      round: round.attempt,
      ...(note !== undefined && { note }),
    });
    await retainOrCleanupWorkspace(ctx, 'retain');
  };

  const turn = ctx.store.localTurn(row.id);
  if (turn === undefined) {
    await failReview();
    return null;
  }

  if (turn.status === 'queued' || turn.status === 'running') {
    if (ctx.supervisor.isLive(row.id)) return null;
    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(row.id, {
        status: 'failed',
        errorCode: 'LOCAL_SESSION_INTERRUPTED',
        errorNote: interruptedReviewerNote,
        endedAt: ctx.now(),
      });
      retireLocalSession(ctx, row);
      ctx.store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'failed' });
      ctx.store.updatePiece(run.id, piece.pieceId, { blocker: 'reviewer_failed' });
      ctx.store.addActivity(run.id, 'note', interruptedReviewerNote, piece.pieceId);
    });
    await retainOrCleanupWorkspace(ctx, 'retain');
    return null;
  }

  if (turn.status === 'failed' || turn.status === 'timed_out' || turn.status === 'aborted') {
    await failReview(turn.errorNote ?? undefined);
    return questionNoteForTurn(turn);
  }

  const ws = ctx.store.workspace(run.id);
  if (ws === undefined) {
    await failReview(missingWorkspaceNote);
    return null;
  }

  const wsPath = resolveWorkspacePath(ctx, ws.workspacePath);
  const path = reviewPath(run.parentIssueNumber, piece.pieceId, round.attempt);
  const expectedVerdict = {
    pieceId: piece.pieceId,
    round: round.attempt,
    headSha: round.headSha,
    acceptanceCheckCount: piece.acceptanceChecks.length,
  };
  let resultSha = turn.resultSha;

  // Subcase A: Enforce review-file-only changes, validate verdict, commit locally, and persist resultSha before pushing.
  if (resultSha === null) {
    const valid = await ctx.workspace.validateChanges(wsPath, ctx.signal);
    if (!valid.ok) {
      const note = formatForbiddenPathsNote(valid.code, valid.paths);
      recordPostTurnValidationFailure(ctx, row.id, { code: valid.code, summary: note });
      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
      await failReview(note);
      return null;
    }

    if (!valid.files.some((file) => file.path === path)) {
      const note = verdictProblemNote('REVIEW_FILE_MISSING', path);
      recordPostTurnValidationFailure(ctx, row.id, { code: 'REVIEW_FILE_MISSING', summary: note });
      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
      await failReview(note);
      return null;
    }

    const elsewhere = valid.files.some(
      (file) => file.path !== path || (file.previousPath !== null && file.previousPath !== path),
    );
    if (elsewhere) {
      recordPostTurnValidationFailure(ctx, row.id, {
        code: 'REVIEW_MODIFIED_CODE',
        summary: pieceNotes.reviewChangedCode,
      });
      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
      useUpRound(ctx, piece, round, row, turn.baseSha);
      return null;
    }

    const text = await ctx.workspace.readFile(wsPath, path, undefined, ctx.signal);
    const read = validateReviewDocument({ text, expected: expectedVerdict });
    if (!read.ok) {
      const note = verdictProblemNote(read.problem, path, read.diagnostics);
      recordPostTurnValidationFailure(ctx, row.id, { code: read.problem, summary: note });
      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
      await failReview(note);
      return null;
    }

    const committed = await ctx.workspace.commitAll({
      workspacePath: wsPath,
      message: `docs(review): review piece ${piece.pieceId} round ${round.attempt}`,
      authorName: ctx.author.name,
      authorEmail: ctx.author.email,
      runId: run.id,
      ...signalOpt(ctx.signal),
    });
    if (committed === null) {
      const note = verdictProblemNote('REVIEW_FILE_MISSING', path);
      recordPostTurnValidationFailure(ctx, row.id, { code: 'REVIEW_FILE_MISSING', summary: note });
      await failReview(note);
      return null;
    }

    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(row.id, { resultSha: committed.sha });
      ctx.store.updateWorkspace(run.id, { headSha: committed.sha });
    });
    resultSha = committed.sha;
  }

  // Subcase B: Push review commit through effect ledger, re-read committed verdict, and post it on the round.
  const phaseCtx = effectivePhaseCtx(ctx);
  const pushSubj = commitSubject(ws.branchName, resultSha);
  const pushResult = await ctx.effects.perform(
    phaseCtx,
    { pieceId: piece.pieceId, kind: 'push_branch', subject: pushSubj },
    async () => {
      await ctx.workspace.push({
        workspacePath: wsPath,
        branchName: ws.branchName,
        expectedSha: resultSha,
        auth: await ctx.gitAuth(),
        ...signalOpt(ctx.signal),
      });
      return resultSha;
    },
  );
  if (pushResult.status === 'failed') {
    await failReview(refusal({ pieceId: piece.pieceId, kind: 'push_branch', subject: pushSubj }, pushResult.code));
    return null;
  }
  if (proceed(phaseCtx, pushResult) === null) return null;

  const committedText = await ctx.workspace.readFile(wsPath, path, resultSha, ctx.signal);
  const committedRead = validateReviewDocument({ text: committedText, expected: expectedVerdict });
  if (!committedRead.ok) {
    await failReview(verdictProblemNote(committedRead.problem, path, committedRead.diagnostics));
    return null;
  }

  ctx.store.atomic(() => {
    ctx.store.updateWorkspace(run.id, { pushedSha: resultSha, state: 'ready', retainUntil: null });
    retireLocalSession(ctx, row);
    recordLocalHead(ctx, { ...pull, headSha: resultSha });
    ctx.store.updateRound(run.id, piece.pieceId, round.attempt, {
      state: 'posted',
      verdict: committedRead.verdict,
    });
  });
  return null;
}

function discardRound(ctx: LocalPhaseContext, piece: PieceRecord, round: RoundRecord, pull: PullInfo): void {
  const { run, store } = ctx;
  store.atomic(() => {
    store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'discarded' });
    store.updatePiece(run.id, piece.pieceId, { blocker: null, checksWaitStartedAt: null });
    const fix = store.activeSession(run.id, 'implementer', piece.pieceId);
    if (fix !== undefined) retireLocalSession(ctx, fix);
    recordLocalHead(ctx, pull);
  });
}

async function requestFix(
  ctx: LocalPhaseContext,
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

  const prepared = await prepareWorkspace(ctx, run, pull);
  if (!prepared.ok) {
    if (prepared.snapshot !== undefined) {
      holdStartFailure(
        ctx,
        prepared.snapshot,
        piece,
        { blocker: 'implementer_failed', checksWaitStartedAt: null },
        { round: round.attempt, note: workspaceDivergedNote },
      );
    }
    return;
  }

  const phaseAgent = resolvePhaseAgent('fix_piece');
  const rendered = renderLocalInstruction({
    pass: 'fix_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    workspacePath: prepared.workspacePath,
    bundledScripts: phaseAgent.scripts,
    reviewPath: reviewPath(run.parentIssueNumber, piece.pieceId, round.attempt),
    round: round.attempt,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
    piece: context.piece,
    planContext: context.planContext,
    findings: round.verdict.findings,
    failingChecks: normalizeFailingChecks(failingChecks),
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    holdStartFailure(
      ctx,
      prepared.snapshot,
      piece,
      { blocker: 'implementer_failed', checksWaitStartedAt: null },
      { round: round.attempt, note: pieceNotes.instructionTooLarge },
    );
    return;
  }

  launchPieceTurn(ctx, {
    piece,
    role: 'implementer',
    passKind: 'fix_piece',
    workspacePath: prepared.workspacePath,
    snapshot: prepared.snapshot,
    prompt: rendered.text,
    agent: phaseAgent,
    toolContext: pieceToolContext(run, piece, context.planContext.summary, {
      pieceId: piece.pieceId,
      round: round.attempt,
      headSha: round.headSha,
      acceptanceCheckCount: piece.acceptanceChecks.length,
    }),
    followUpRoundAttempt: round.attempt,
    piecePatch: {
      state: 'revising',
      roundsUsed: piece.roundsUsed + 1,
      checksWaitStartedAt: null,
      blocker: null,
    },
  });
}

async function actOnVerdict(
  ctx: LocalPhaseContext,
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

  const checks = await readChecks(effectivePhaseCtx(ctx), piece, pull);
  if (!isWorking(ctx)) return;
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

async function review(ctx: LocalPhaseContext, piece: PieceRecord, pull: PullInfo): Promise<string | null> {
  const rounds = ctx.store.rounds(ctx.run.id, piece.pieceId);
  const round = rounds.at(-1);
  if (round?.state === 'reviewing') {
    return followReviewer(ctx, piece, round, pull);
  }
  if (round?.state === 'posted') {
    await actOnVerdict(ctx, piece, round as Reviewed, pull);
    return null;
  }
  await requestReview(ctx, piece, pull, rounds);
  return null;
}

async function advance(ctx: LocalPhaseContext, piece: PieceRecord, pull: PullInfo): Promise<string | null> {
  switch (piece.state) {
    case 'pending':
      await requestImplementation(ctx, piece, pull);
      return null;
    case 'implementing':
    case 'revising':
      return followImplementer(ctx, piece, pull);
    case 'in_review':
      return review(ctx, piece, pull);
    default:
      return null;
  }
}

function questionNoteForTurn(turn: { errorCode: string | null; errorNote: string | null }): string | null {
  return turn.errorCode === 'AGENT_QUESTION' && turn.errorNote ? clipNote(turn.errorNote) : null;
}

function settle(ctx: LocalPhaseContext, questionNote: string | null = null): void {
  const { store } = ctx;
  const run = store.run(ctx.run.id) as RunRecord;
  const piece = currentPiece(ctx);
  const blocked = piece !== undefined && piece.blocker !== null;
  if (blocked && run.state === 'working') {
    store.transition(run.id, ['working'], 'needs_attention', {
      attentionCode: 'PIECES_BLOCKED',
      attentionNote: questionNote,
    });
  } else if (!blocked && parked(run)) {
    store.transition(run.id, ['needs_attention'], 'working', cleared);
  }
}

export async function factoryPieces(
  ctx: LocalPhaseContext,
  onAllPiecesReady: (ctx: LocalPhaseContext, pull: PullInfo) => Promise<void>,
): Promise<void> {
  const watched = await watchLocalPull(ctx);
  if (watched.status !== 'open' || !isWorking(ctx)) return;
  const pull = watched.pull;

  const piece = currentPiece(ctx);
  if (piece === undefined) {
    const run = ctx.store.run(ctx.run.id) as RunRecord;
    if (parked(run)) {
      ctx.store.transition(run.id, ['needs_attention'], 'working', cleared);
    }
    await onAllPiecesReady(ctx, pull);
    return;
  }

  if (!moving.has(piece.blocker)) {
    settle(ctx);
    return;
  }

  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (piece.blocker === null && parked(run)) {
    ctx.store.transition(run.id, ['needs_attention'], 'working', cleared);
  }

  const questionNote = await advance(ctx, piece, pull);
  settle(ctx, questionNote);
}
