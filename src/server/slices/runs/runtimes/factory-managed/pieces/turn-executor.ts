import Value from 'typebox/value';
import { proceed, refusal } from '../../../effects-runner.js';
import { legacyPlanV1Schema, planDocumentV2Schema } from '../../../instructions/plan-v2.js';
import { classifyFrontendWorkItem } from '../../../instructions/visual-evidence-policy.js';
import { pieceOrder } from '../../../review-policy.js';
import { finishFix, recoverOwnerFix, type ReviewFix } from '../../../review-tick.js';
import { bindScope, checkPhaseDiff } from '../../../instructions/phase-contract.js';
import { classifyFixCompletion, stillAtHead } from '../../../phase-handoffs.js';
import type { PiecePatch } from '../../../store/store.js';
import {
  runLimits,
  type LocalPassKind,
  type PieceRecord,
  type PullInfo,
  type RoundRecord,
  type RunRecord,
  type SessionRecord,
  type SessionRole,
} from '../../../types.js';
import { reviewPath } from '../../github-managed/documents.js';
import { pieceNotes } from '../../github-managed/pieces.js';
import { resolvePhaseAgent, type ResolvedPhaseAgent } from '../agent-binding.js';
import {
  clipNote,
  checkCommit,
  commitSubject,
  effectivePhaseCtx,
  observedPush,
  publicationBaseCurrent,
  recordLocalHead,
  recordPostTurnValidationFailure,
  rejectLocalScope,
  resolveWorkspacePath,
  retainOrCleanupWorkspace,
  retireLocalSession,
  workspaceRetentionMs,
  type LocalPhaseContext,
} from '../context.js';
import type { LocalToolContextInput } from '../factory-tools.js';
import { renderLocalInstruction } from '../instructions/builders.js';
import { publishStagedVisualEvidence } from '../visual-evidence.js';
import { runBranchName } from '../workspace/workspace.js';

export interface WorkspaceSnapshot {
  branchName: string;
  relativePath: string;
  baseSha: string;
  headSha: string;
}

/** Patch clearing `attentionCode` and `attentionNote` on run state transitions. */
export const CLEARED_ATTENTION = { attentionCode: null, attentionNote: null } as const;
/** Returns `true` when `run` is held in `needs_attention` with `PIECES_BLOCKED`. */
export const isParked = ({ state, attentionCode }: RunRecord): boolean =>
  state === 'needs_attention' && attentionCode === 'PIECES_BLOCKED';

const INCOMPATIBLE_PLAN_CODE = 'PLAN_INCOMPATIBLE';
const INCOMPATIBLE_PLAN_NOTE =
  'This run was approved with an incompatible legacy plan schema. Stop this run and start a new run to replan.';
const WORKSPACE_DIVERGED_NOTE =
  'The run branch diverged from the local workspace; reconcile or retry.';
const INTERRUPTED_IMPLEMENTER_NOTE =
  'The local implementation session was interrupted before completion.';
/** Note recorded when a local reviewer turn is interrupted by a server restart. */
export const INTERRUPTED_REVIEWER_NOTE = 'The local review session was interrupted before completion.';
/** Note recorded when the expected `run_workspaces` row is absent. */
export const MISSING_WORKSPACE_NOTE = 'The run workspace record is missing.';
const PRIOR_REVIEW_STATES = new Set<RoundRecord['state']>(['posted', 'followed_up', 'concluded']);

/** Returns `{ signal }` when `signal` is defined, or `{}` otherwise. */
export const signalOpt = (signal: AbortSignal | undefined): { signal?: AbortSignal } =>
  signal === undefined ? {} : { signal };
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Returns `true` while the run remains in `working` or `PIECES_BLOCKED` state. */
export const isWorking = (ctx: LocalPhaseContext): boolean => {
  const current = ctx.store.run(ctx.run.id);
  return current !== undefined && (current.state === 'working' || isParked(current));
};

function branchNameFor(ctx: LocalPhaseContext, run: RunRecord): string {
  return ctx.store.workspace(run.id)?.branchName ?? runBranchName(run.parentIssueNumber, run.id);
}

function holdIncompatiblePlan(ctx: LocalPhaseContext): void {
  const { run, store } = ctx;
  store.atomic(() => {
    for (const session of store.sessions(run.id).filter(({ active }) => active)) {
      retireLocalSession(ctx, session);
    }
    if (
      store.transition(run.id, ['working', 'needs_attention'], 'needs_attention', {
        attentionCode: INCOMPATIBLE_PLAN_CODE,
        attentionNote: INCOMPATIBLE_PLAN_NOTE,
      })
    ) {
      store.addActivity(run.id, 'note', INCOMPATIBLE_PLAN_NOTE);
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
    status:
      item.pieceId === piece.pieceId
        ? ('current' as const)
        : item.state === 'ready'
          ? ('completed' as const)
          : item.state === 'skipped'
            ? ('skipped' as const)
            : ('upcoming' as const),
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
      planContext: { summary: approvedPlan.summary },
      piecePosition: { index, total: ordered.length },
      pieceProgress,
    };
  }

  return null;
}

function previousReviewPath(
  issueNumber: number,
  pieceId: string,
  rounds: readonly RoundRecord[],
): string | null {
  const prior = rounds.findLast(({ state }) => PRIOR_REVIEW_STATES.has(state));
  return prior === undefined ? null : reviewPath(issueNumber, pieceId, prior.attempt);
}

function implementerCommitMessage(piece: PieceRecord, passKind: LocalPassKind): string {
  const title = oneLine(piece.title);
  return passKind === 'fix_piece'
    ? `fix(${piece.pieceId}): address review findings for ${title}`
    : `feat(${piece.pieceId}): ${title}`;
}

/** Atomically retires a piece session/round and updates the piece blocker and activity note. */
export function blockPiece(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  patch: PiecePatch,
  ended: { row?: SessionRecord; round?: number; note?: string },
): void {
  const { run, store } = ctx;
  store.atomic(() => {
    if (ended.row !== undefined) retireLocalSession(ctx, ended.row);
    if (ended.round !== undefined) {
      store.updateRound(run.id, piece.pieceId, ended.round, { state: 'failed' });
    }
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
    if (ended.round !== undefined) {
      ctx.store.updateRound(ctx.run.id, piece.pieceId, ended.round, { state: 'failed' });
    }
    ctx.store.updatePiece(ctx.run.id, piece.pieceId, patch);
    ctx.store.addActivity(ctx.run.id, 'note', ended.note, piece.pieceId);
  });
}

async function prepareWorkspace(
  ctx: LocalPhaseContext,
  run: RunRecord,
  pull: PullInfo,
): Promise<
  | { ok: true; workspacePath: string; snapshot: WorkspaceSnapshot }
  | { ok: false; snapshot?: WorkspaceSnapshot }
> {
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
  if (ensured.diverged || ensured.headSha !== pull.headSha) return { ok: false, snapshot };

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
    fix?: ReviewFix;
  },
): void {
  const agentScripts = input.agent.scripts.map((script) => script.name);
  const launched = ctx.store.atomic(() => {
    if (!isWorking(ctx) || input.fix?.isCurrent() === false) return null;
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
      startsPiece: input.passKind === 'implement_piece',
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
    if (input.fix) {
      input.fix.claim?.(created);
      ctx.store.updateRound(currentRun.id, input.piece.pieceId, input.fix.round.attempt, {
        state: 'followed_up',
        counted: input.fix.intent.origin === 'automatic',
      });
    }
    if (input.piecePatch !== undefined) {
      ctx.store.updatePiece(currentRun.id, input.piece.pieceId, input.piecePatch);
    }
    return { session: created, run: currentRun, choice, promptSummary };
  });

  if (launched === null || ctx.signal?.aborted || !isWorking(ctx)) return;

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
    // A mid-turn retry can spend another pass. Only initial or automatic work supplies that capability.
    ...(input.fix?.intent.origin !== 'owner' && {
      prepareRetry: (retrySignal: AbortSignal) =>
        ctx.workspace.resetToHead(input.workspacePath, input.snapshot.headSha, retrySignal),
    }),
    copilotToken: ctx.copilotToken,
  });
}

/** Extracts an owner-visible question note when a local turn exited with `AGENT_QUESTION`. */
export function questionNoteForTurn(turn: {
  errorCode: string | null;
  errorNote: string | null;
}): string | null {
  return turn.errorCode === 'AGENT_QUESTION' && turn.errorNote ? clipNote(turn.errorNote) : null;
}

/** Enqueues the initial `implement_piece` local SDK turn for `piece`. */
export async function requestImplementation(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  pull: PullInfo,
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
      holdStartFailure(ctx, prepared.snapshot, piece, { blocker: 'implementer_failed' }, {
        note: WORKSPACE_DIVERGED_NOTE,
      });
    }
    return;
  }

  const phaseAgent = resolvePhaseAgent('implement_piece');
  const rendered = renderLocalInstruction({
    pass: 'implement_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    startSha: prepared.snapshot.headSha,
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

/** Observes an active implementer/fixer local turn and commits + pushes changes onto the run branch. */
export async function followImplementer(
  ctx: LocalPhaseContext,
  piece: PieceRecord,
  pull: PullInfo,
): Promise<string | null> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const row = ctx.store.activeSession(run.id, 'implementer', piece.pieceId);
  const revisingRound =
    piece.state === 'revising'
      ? ctx.store.rounds(run.id, piece.pieceId).findLast((round) => round.state === 'followed_up')
      : undefined;
  if (revisingRound && ctx.effects.hasUncertainWrite(run.id)) return null;

  const failImplementer = async (note?: string): Promise<void> => {
    if (revisingRound && await recoverOwnerFix(ctx.phaseCtx, piece, pull)) return;
    blockPiece(ctx, piece, { blocker: 'implementer_failed' }, {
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
    if (revisingRound && await recoverOwnerFix(ctx.phaseCtx, piece, pull)) return null;
    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(row.id, {
        status: 'failed',
        errorCode: 'LOCAL_SESSION_INTERRUPTED',
        errorNote: INTERRUPTED_IMPLEMENTER_NOTE,
        endedAt: ctx.now(),
      });
      retireLocalSession(ctx, row);
      if (revisingRound !== undefined) {
        ctx.store.updateRound(run.id, piece.pieceId, revisingRound.attempt, { state: 'failed' });
      }
      ctx.store.updatePiece(run.id, piece.pieceId, { blocker: 'implementer_failed' });
      ctx.store.addActivity(run.id, 'note', INTERRUPTED_IMPLEMENTER_NOTE, piece.pieceId);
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
    await failImplementer(MISSING_WORKSPACE_NOTE);
    return null;
  }

  if (!publicationBaseCurrent(ctx, ws, pull, row, turn, revisingRound?.attempt)) return null;
  const wsPath = resolveWorkspacePath(ctx, ws.workspacePath);
  const phaseCtx = effectivePhaseCtx(ctx);
  const scope = bindScope({ pass: piece.state === 'revising' ? 'fix_piece' : 'implement_piece', issueNumber: run.parentIssueNumber });
  let resultSha = turn.resultSha;

  if (resultSha === null) {
    const valid = await ctx.workspace.validateChanges(wsPath, ctx.signal, { readHead: !!revisingRound });
    const draft = valid.ok ? checkPhaseDiff(scope, { complete: true, files: valid.files }) : valid;
    if ('code' in draft || draft.kind === 'outside') {
      await rejectLocalScope(ctx, ws, row, turn, draft, revisingRound?.attempt);
      return null;
    }
    if (revisingRound && valid.ok && draft.kind === 'empty') {
      const proof = classifyFixCompletion({
        completed: turn.passKind === 'fix_piece' && turn.status === 'completed' && !turn.errorCode &&
          turn.baseSha === row.headSha && ws.headSha === turn.baseSha,
        startSha: turn.baseSha, resultSha: valid.headSha ?? null, complete: true, files: valid.files,
      });
      if (proof !== 'unchanged' || !await stillAtHead(ctx.host, run, pull, turn.baseSha)) {
        await rejectLocalScope(ctx, ws, row, turn, { kind: 'incomplete' }, revisingRound.attempt);
        return null;
      }
      ctx.store.atomic(() => {
        if (!finishFix(phaseCtx, piece, row, revisingRound.attempt)) return;
        ctx.store.updateLocalTurn(row.id, { resultSha: turn.baseSha });
        ctx.store.updateWorkspace(run.id, { state: 'ready', retainUntil: null });
        retireLocalSession(ctx, row);
        ctx.store.updatePiece(run.id, piece.pieceId, { state: 'in_review', blocker: null, checksWaitStartedAt: null });
      });
      return null;
    }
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

    if (!isWorking(ctx)) return null;
    const committed = await ctx.workspace.commitAll({
      workspacePath: wsPath,
      message: implementerCommitMessage(piece, turn.passKind),
      authorName: ctx.author.name,
      authorEmail: ctx.author.email,
      runId: run.id,
      ...signalOpt(ctx.signal),
    });
    if (committed === null) {
      recordPostTurnValidationFailure(ctx, row.id, {
        code: 'NO_CHANGES',
        summary: pieceNotes.noChanges,
      });
      await failImplementer(pieceNotes.noChanges);
      return null;
    }

    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(row.id, { resultSha: committed.sha });
      ctx.store.updateWorkspace(run.id, { headSha: committed.sha });
    });
    resultSha = committed.sha;
  }

  const diff = await checkCommit(ctx, wsPath, scope, turn.baseSha, resultSha);
  if (diff.kind !== 'ok') {
    await rejectLocalScope(ctx, ws, row, turn, diff, revisingRound?.attempt);
    return null;
  }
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
    await failImplementer(
      refusal({ pieceId: piece.pieceId, kind: 'push_branch', subject: pushSubj }, pushResult.code),
    );
    return null;
  }
  if (proceed(phaseCtx, pushResult) === null) return null;

  const fresh = await observedPush(ctx, pull, row, turn, resultSha, revisingRound?.attempt);
  if (!fresh || !isWorking(ctx)) return null;
  ctx.store.atomic(() => {
    if (revisingRound && !finishFix(phaseCtx, piece, row)) return;
    ctx.store.updateWorkspace(run.id, { pushedSha: resultSha, state: 'ready', retainUntil: null });
    retireLocalSession(ctx, row);
    recordLocalHead(ctx, fresh);
    ctx.store.updatePiece(run.id, piece.pieceId, {
      state: 'in_review',
      blocker: null,
      checksWaitStartedAt: null,
    });
  });
  return null;
}

/** Enqueues a `review_piece` local SDK turn for `piece`. */
export async function requestReview(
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
        note: WORKSPACE_DIVERGED_NOTE,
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

/** Enqueues a `fix_piece` local SDK turn addressing review findings and/or failing CI checks. */
export async function requestFix(
  ctx: LocalPhaseContext,
  pull: PullInfo,
  fix: ReviewFix,
): Promise<void> {
  const { piece, round, failingChecks } = fix;
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const context = pieceInstructionContext(ctx, piece);
  if (context === null) {
    holdIncompatiblePlan(ctx);
    return;
  }

  const prepared = await prepareWorkspace(ctx, run, pull);
  if (!prepared.ok) {
    if (prepared.snapshot !== undefined) {
      if (fix.intent.origin === 'owner' && await recoverOwnerFix(ctx.phaseCtx, piece, pull, WORKSPACE_DIVERGED_NOTE)) return;
      holdStartFailure(
        ctx,
        prepared.snapshot,
        piece,
        { blocker: 'implementer_failed', checksWaitStartedAt: null },
        { round: round.attempt, note: WORKSPACE_DIVERGED_NOTE },
      );
    }
    return;
  }

  if (fix.revalidate ? !await fix.revalidate() : !await stillAtHead(ctx.host, run, pull) || !fix.isCurrent()) return;
  const phaseAgent = resolvePhaseAgent('fix_piece');
  const rendered = renderLocalInstruction({
    pass: 'fix_piece',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    startSha: prepared.snapshot.headSha,
    workspacePath: prepared.workspacePath,
    bundledScripts: phaseAgent.scripts,
    reviewPath: reviewPath(run.parentIssueNumber, piece.pieceId, round.attempt),
    round: round.attempt,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
    piece: context.piece,
    planContext: context.planContext,
    findings: round.verdict.findings,
    failingChecks,
    retryGuidance: fix.intent.origin === 'owner' ? fix.intent.guidance : piece.retryGuidance,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    if (fix.intent.origin === 'owner' && await recoverOwnerFix(ctx.phaseCtx, piece, pull, pieceNotes.instructionTooLarge)) return;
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
    fix,
    piecePatch: {
      state: 'revising',
      roundsUsed: fix.intent.origin === 'owner' || round.counted ? piece.roundsUsed : piece.roundsUsed + 1,
      checksWaitStartedAt: null,
      blocker: null,
      retryGuidance: null,
    },
  });
}
