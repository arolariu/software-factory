import { classifyChecks, gatedRunsFor, heldRunsFor, runningRunsFor } from '../checks.js';
import { proceed, refusal } from '../effects-runner.js';
import { classifyMergeability } from '../github/mergeability.js';
import { documentPaths } from '../github-managed/documents.js';
import { conflictFailureGuidance } from '../github-managed/instructions.js';
import {
  approveHeldRuns,
  holdVisualEvidence,
  visualEvidenceAttention,
  visualEvidenceProblem,
} from '../pull-checks.js';
import { isTerminal, isVisualEvidenceSession } from '../states.js';
import type {
  ConflictStageRecord,
  PullInfo,
  RunRecord,
  SessionRecord,
} from '../types.js';
import { resolvePhaseAgent } from './agent-binding.js';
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
import { recordConflictAttempt } from '../../telemetry/domain.js';

const codes = {
  targetUnsupported: 'CONFLICT_TARGET_UNSUPPORTED',
  timeout: 'CONFLICT_RESOLUTION_TIMEOUT',
  failed: 'CONFLICT_RESOLUTION_FAILED',
  base: 'CONFLICT_BASE_NOT_CONTAINED',
  markers: 'CONFLICT_MARKERS_PRESENT',
  checks: 'CONFLICT_CHECKS_FAILED',
  checksBlocked: 'CONFLICT_CHECKS_BLOCKED',
} as const;

const cleared = { attentionCode: null, attentionNote: null } as const;
const workspaceDivergedNote = 'The run branch diverged from the local workspace; reconcile or retry.';
const interruptedResolverNote = 'The local conflict resolution session was interrupted before completion.';
const interruptedVisualNote = 'The local visual-evidence session was interrupted before completion.';
const missingWorkspaceNote = 'The run workspace record is missing.';
const validationTimeoutNote = 'Automatic conflict resolution timed out before validation completed.';

const signalOpt = (signal: AbortSignal | undefined): { signal?: AbortSignal } =>
  signal === undefined ? {} : { signal };

const isStoppingOrTerminal = (run: RunRecord | undefined): boolean =>
  run === undefined || run.state === 'stopping' || isTerminal(run.state);

const visualWaiting = (run: RunRecord | undefined): run is RunRecord =>
  run !== undefined && run.state === 'needs_attention' && run.attentionCode === visualEvidenceAttention;

const isVisualResolver = (session: SessionRecord): boolean =>
  session.active
  && session.role === 'resolver'
  && session.pieceId === null
  && (session.pendingTurnId === 'fix_visual_evidence' || isVisualEvidenceSession(session));

function branchNameFor(ctx: LocalPhaseContext, run: RunRecord): string {
  return ctx.store.workspace(run.id)?.branchName ?? runBranchName(run.parentIssueNumber, run.id);
}

function supportedTarget(run: RunRecord, pull: PullInfo): boolean {
  return pull.baseRef === run.defaultBranch && pull.headRepoId === run.providerRepoId;
}

function unsupportedTargetNote(run: RunRecord, pull: PullInfo): string {
  return pull.baseRef !== run.defaultBranch
    ? `The pull request targets ${pull.baseRef}, not the repository's default branch.`
    : 'The pull request head is not on the run repository.';
}

function stageOf(ctx: LocalPhaseContext): ConflictStageRecord {
  return ctx.store.conflictStage(ctx.run.id) as ConflictStageRecord;
}

function currentAttempt(ctx: LocalPhaseContext) {
  return ctx.store.conflictAttempts(ctx.run.id).findLast(({ state }) => state !== 'completed');
}

function concludeAttempt(
  ctx: LocalPhaseContext,
  outcome: 'resolved' | 'failed',
  problemCode: string | null = null,
  problemNote: string | null = null,
): void {
  const attempt = currentAttempt(ctx);
  if (!attempt) return;
  ctx.store.updateConflictAttempt(ctx.run.id, attempt.attempt, {
    state: 'completed',
    outcome,
    problemCode,
    problemNote: problemNote === null ? null : clipNote(problemNote),
  });
  const duration = Math.max(0, (ctx.now() - attempt.createdAt) / 1000);
  queueMicrotask(() => {
    const persisted = ctx.store.conflictAttempts(ctx.run.id)
      .find(({ attempt: number }) => number === attempt.attempt);
    if (persisted?.state === 'completed' && persisted.outcome === outcome) {
      recordConflictAttempt(outcome, attempt.trigger, duration);
    }
  });
}

function resolverSession(ctx: LocalPhaseContext): SessionRecord | undefined {
  return ctx.store.activeSession(ctx.run.id, 'resolver', null);
}

function conflictToolContext(
  ctx: LocalPhaseContext,
  run: RunRecord,
  conflict?: LocalToolContextInput['conflict'],
): LocalToolContextInput {
  const approvedPlan = ctx.store.revisions(run.id).find(({ decision }) => decision === 'approve')?.plan;
  return {
    issueNumber: run.parentIssueNumber,
    issueTitle: run.title,
    repository: `${run.repoOwner}/${run.repoName}`,
    planSummary: approvedPlan?.summary ?? null,
    ...(conflict !== undefined && { conflict }),
  };
}

function conflictCommitMessage(run: RunRecord, pull: PullInfo): string {
  return `merge: resolve conflicts with ${run.defaultBranch} for PR #${pull.number}`;
}

function retainDivergedWorkspace(
  ctx: LocalPhaseContext,
  branchName: string,
  ensured: { relativePath: string; baseSha: string; headSha: string },
): void {
  ctx.store.upsertWorkspace({
    runId: ctx.run.id,
    branchName,
    workspacePath: ensured.relativePath,
    baseSha: ensured.baseSha,
    headSha: ensured.headSha,
    state: 'retained',
    retainUntil: ctx.now() + workspaceRetentionMs,
  });
}

async function failConflict(
  ctx: LocalPhaseContext,
  pull: PullInfo,
  code: string,
  note: string,
): Promise<void> {
  const bounded = clipNote(note);
  ctx.store.atomic(() => {
    if (isStoppingOrTerminal(ctx.store.run(ctx.run.id))) return;
    concludeAttempt(ctx, 'failed', code, bounded);
    const resolver = resolverSession(ctx);
    if (resolver) retireLocalSession(ctx, resolver);
    const stage = ctx.store.startConflictStage(ctx.run.id, pull.headSha);
    ctx.store.updateConflictStage(ctx.run.id, {
      outcome: 'failed',
      problemCode: code,
      expectedHeadSha: stage.attempts > 0 ? stage.expectedHeadSha : pull.headSha,
    });
    ctx.store.transition(
      ctx.run.id,
      ['working', 'needs_attention', 'resolving_conflicts'],
      'needs_attention',
      { attentionCode: code, attentionNote: bounded },
    );
    ctx.store.addActivity(ctx.run.id, 'note', bounded);
  });
  await retainOrCleanupWorkspace(ctx, 'retain');
}

async function retryOrFail(
  ctx: LocalPhaseContext,
  pull: PullInfo,
  code: string,
  note: string,
): Promise<void> {
  const stage = stageOf(ctx);
  if (currentAttempt(ctx)?.trigger === 'owner' || stage.attempts >= stage.maxAttempts) {
    await failConflict(ctx, pull, code, note);
    return;
  }
  ctx.store.atomic(() => {
    concludeAttempt(ctx, 'failed', code, note);
    if (stage.attempts === 0) {
      ctx.store.updateConflictStage(ctx.run.id, {
        attempts: 1,
        expectedBaseSha: null,
        expectedHeadSha: pull.headSha,
        testMergeBaseSha: null,
        testMergeSha: null,
        problemCode: null,
        manualRecheck: false,
      });
      return;
    }
    ctx.store.updateConflictStage(ctx.run.id, {
      expectedBaseSha: null,
      testMergeBaseSha: null,
      testMergeSha: null,
      problemCode: null,
      manualRecheck: false,
    });
  });
}

async function resetAndRetireResolver(
  ctx: LocalPhaseContext,
  resolver: SessionRecord,
  wsPath: string | null,
  baseSha: string,
  abortMerge: boolean,
  activity?: string,
  turnPatch?: { status: 'failed'; errorCode: string; errorNote: string; endedAt: number },
): Promise<void> {
  if (wsPath !== null) {
    if (abortMerge) await ctx.workspace.abortMergeIfActive(wsPath, ctx.signal);
    await ctx.workspace.resetToHead(wsPath, baseSha, ctx.signal);
  }
  ctx.store.atomic(() => {
    if (turnPatch !== undefined) ctx.store.updateLocalTurn(resolver.id, turnPatch);
    retireLocalSession(ctx, resolver);
    if (wsPath !== null) {
      ctx.store.updateWorkspace(ctx.run.id, { headSha: baseSha, state: 'ready', retainUntil: null });
    }
    if (activity !== undefined) ctx.store.addActivity(ctx.run.id, 'note', activity);
  });
}

async function visualReady(ctx: LocalPhaseContext, pull: PullInfo): Promise<boolean> {
  const problem = await visualEvidenceProblem(effectivePhaseCtx(ctx), pull);
  if (problem === null) return true;
  const held = ctx.store.atomic(() => {
    if (isStoppingOrTerminal(ctx.store.run(ctx.run.id))) return false;
    ctx.store.startConflictStage(ctx.run.id, pull.headSha);
    ctx.store.updateConflictStage(ctx.run.id, {
      outcome: 'failed',
      problemCode: visualEvidenceAttention,
    });
    holdVisualEvidence(effectivePhaseCtx(ctx), problem);
    return true;
  });
  if (held) await retainOrCleanupWorkspace(ctx, 'retain');
  return false;
}

type CheckValidation = {
  state: 'passed' | 'pending' | 'failed' | 'blocked' | 'base_missing';
  testMerge: { sha: string; headSha: string; baseSha: string } | null;
};

function checkEvidenceCurrent(pull: PullInfo, checks: CheckValidation): boolean {
  return checks.testMerge === null
    || (pull.headSha === checks.testMerge.headSha
      && pull.baseSha === checks.testMerge.baseSha
      && pull.mergeCommitSha === checks.testMerge.sha);
}

function requiredChecksPassed(
  required: readonly { context: string; appId: number | null }[],
  checkRuns: readonly { name: string; status: string; conclusion: string | null; appId?: number | null }[],
  statuses: readonly { context: string; state: string }[],
): boolean {
  const passedChecks = checkRuns.filter(({ status, conclusion }) =>
    status === 'completed' && ['success', 'neutral', 'skipped'].includes(conclusion ?? ''));
  const passedStatuses = new Set(statuses.filter(({ state }) => state === 'success').map(({ context }) => context));
  return required.every(({ context, appId }) => appId === null
    ? passedChecks.some(({ name }) => name === context) || passedStatuses.has(context)
    : passedChecks.some((check) => check.name === context && check.appId === appId));
}

function hasUncoveredPending(
  required: readonly { context: string; appId: number | null }[],
  checkRuns: readonly { name: string; status: string; appId?: number | null }[],
  statuses: readonly { context: string; state: string }[],
  allCheckRuns: readonly { name: string; status: string; conclusion: string | null; appId?: number | null }[],
  allStatuses: readonly { context: string; state: string }[],
): boolean {
  const covered = (context: string, appId: number | null | undefined, isStatus: boolean) =>
    required.some((check) => check.context === context
      && (isStatus ? check.appId === null : check.appId === null || check.appId === appId)
      && requiredChecksPassed([check], allCheckRuns, allStatuses));
  return checkRuns.some((check) => check.status !== 'completed' && !covered(check.name, check.appId, false))
    || statuses.some((status) => status.state === 'pending' && !covered(status.context, undefined, true));
}

async function checksReady(ctx: LocalPhaseContext, pull: PullInfo): Promise<CheckValidation> {
  const stage = stageOf(ctx);
  const runs = await ctx.host.workflowRuns(pull.headSha);
  const held = heldRunsFor(runs, pull.headSha);
  const gated = gatedRunsFor(runs, pull.headSha);
  const approval = await approveHeldRuns(
    effectivePhaseCtx(ctx),
    null,
    pull,
    held,
    gated,
    () => ctx.now() < stage.deadlineAt,
  );
  if (approval.gate !== null) return { state: 'blocked', testMerge: null };
  if (approval.pending) return { state: 'pending', testMerge: null };

  const checkRuns = await ctx.host.checkRuns(pull.headSha);
  const statuses = await ctx.host.statuses(pull.headSha);
  const runningRuns = runningRunsFor(runs, pull.headSha).length;
  const checks = classifyChecks({
    checkRuns,
    statuses,
    heldRuns: 0,
    gatedRuns: 0,
    runningRuns,
  });
  if (checks.state === 'failed') return { state: 'failed', testMerge: null };

  const branch = await ctx.host.branch(pull.baseRef);
  if (branch === null) return { state: 'base_missing', testMerge: null };

  const required = branch.requiredChecks ?? [];
  if (!requiredChecksPassed(required, checkRuns, statuses)
    && pull.mergeCommitSha !== undefined
    && pull.mergeCommitSha !== null
    && pull.baseSha !== undefined) {
    const mergeHead = pull.mergeCommitSha;
    const headAncestry = await ctx.host.compareAncestry(pull.headSha, mergeHead);
    const baseAncestry = await ctx.host.compareAncestry(pull.baseSha, mergeHead);
    if ((headAncestry === 'ahead' || headAncestry === 'identical')
      && (baseAncestry === 'ahead' || baseAncestry === 'identical')) {
      const mergeCheckRuns = await ctx.host.checkRuns(mergeHead);
      const mergeStatuses = await ctx.host.statuses(mergeHead);
      const mergeRuns = await ctx.host.workflowRuns(mergeHead);
      const mergeChecks = classifyChecks({
        checkRuns: mergeCheckRuns,
        statuses: mergeStatuses,
        heldRuns: heldRunsFor(mergeRuns, mergeHead).length,
        gatedRuns: gatedRunsFor(mergeRuns, mergeHead).length,
        runningRuns: runningRunsFor(mergeRuns, mergeHead).length,
      });
      if (mergeChecks.state === 'failed') return { state: 'failed', testMerge: null };
      if (mergeChecks.state === 'awaiting_approval') return { state: 'blocked', testMerge: null };
      const allCheckRuns = [...checkRuns, ...mergeCheckRuns];
      const allStatuses = [...statuses, ...mergeStatuses];
      if (mergeChecks.state !== 'pending'
        && requiredChecksPassed(required, allCheckRuns, allStatuses)
        && runningRuns === 0
        && !hasUncoveredPending(required, checkRuns, statuses, allCheckRuns, allStatuses)
        && !hasUncoveredPending(required, mergeCheckRuns, mergeStatuses, allCheckRuns, allStatuses)) {
        return {
          state: 'passed',
          testMerge: { sha: mergeHead, headSha: pull.headSha, baseSha: pull.baseSha },
        };
      }
    }
  }

  if (checks.state === 'pending' || !requiredChecksPassed(required, checkRuns, statuses)) {
    return { state: 'pending', testMerge: null };
  }
  return { state: 'passed', testMerge: null };
}

async function validateCleanPull(
  ctx: LocalPhaseContext,
  pull: PullInfo,
  workspacePath: string,
  relativePath: string,
  branchName: string,
  baseSha: string,
): Promise<void> {
  const { run, store } = ctx;
  const stage = stageOf(ctx);
  const expectedBaseSha = stage.expectedBaseSha ?? baseSha;

  if (stage.attempts > 0) {
    const containsBase = await ctx.workspace.isAncestor(
      workspacePath,
      expectedBaseSha,
      pull.headSha,
      ctx.signal,
    );
    if (!containsBase) {
      await retryOrFail(ctx, pull, codes.base, 'Resolved branch does not contain the target base commit.');
      return;
    }
  }

  const markers = await ctx.workspace.scanConflictMarkers(workspacePath, expectedBaseSha, pull.headSha, ctx.signal);
  if (markers === 'present') {
    await retryOrFail(ctx, pull, codes.markers, 'Conflict resolution left unresolved conflict markers.');
    return;
  }

  const checks = await checksReady(ctx, pull);
  if (ctx.now() >= stage.deadlineAt) {
    await failConflict(ctx, pull, codes.timeout, validationTimeoutNote);
    return;
  }
  if (checks.state === 'pending') return;
  if (checks.state === 'base_missing') {
    await failConflict(
      ctx,
      pull,
      codes.base,
      'The pull request base branch could not be read while validating required checks.',
    );
    return;
  }
  if (checks.state === 'blocked') {
    await failConflict(
      ctx,
      pull,
      codes.checksBlocked,
      'Required checks are blocked on an approval. Resolve the approval on GitHub.',
    );
    return;
  }
  if (checks.state === 'failed') {
    await retryOrFail(
      ctx,
      pull,
      codes.checks,
      stage.attempts > 0
        ? 'Checks failed after automatic conflict resolution.'
        : 'Checks failed during conflict-stage revalidation.',
    );
    return;
  }

  const fresh = await ctx.host.pull(pull.number);
  if (!fresh || fresh.headSha !== pull.headSha || !checkEvidenceCurrent(fresh, checks)) return;
  if (!supportedTarget(run, fresh)) {
    await failConflict(ctx, fresh, codes.targetUnsupported, unsupportedTargetNote(run, fresh));
    return;
  }
  const freshMergeability = classifyMergeability(fresh);
  if (freshMergeability === 'indeterminate') return;
  if (freshMergeability === 'conflicted') {
    await retryOrFail(
      ctx,
      fresh,
      codes.failed,
      'The pull request is still conflicted after automatic resolution. Automatic resolution will retry within the limit.',
    );
    return;
  }

  if (!(await visualReady(ctx, fresh))) return;

  store.atomic(() => {
    if (isStoppingOrTerminal(store.run(run.id))) return;
    concludeAttempt(ctx, 'resolved');
    recordLocalHead(ctx, fresh);
    const outcome = stage.attempts === 0 ? 'skipped' : 'resolved';
    store.updateConflictStage(run.id, {
      outcome,
      expectedBaseSha,
      expectedHeadSha: fresh.headSha,
      testMergeBaseSha: checks.testMerge?.baseSha ?? null,
      testMergeSha: checks.testMerge?.sha ?? null,
      problemCode: null,
      manualRecheck: false,
    });
    store.upsertWorkspace({
      runId: run.id,
      branchName,
      workspacePath: relativePath,
      baseSha: expectedBaseSha,
      headSha: fresh.headSha,
      state: 'ready',
      retainUntil: null,
    });
    store.transition(
      run.id,
      ['working', 'needs_attention', 'resolving_conflicts'],
      'ready_for_review',
      cleared,
    );
    const label = stage.attempts === 0
      ? (stage.manualRecheck ? 'Conflict validation refreshed' : 'Conflict resolution skipped: no merge conflicts')
      : 'Merge conflicts resolved and validated';
    store.addActivity(run.id, 'note', label);
  });
}

async function handleActiveResolver(
  ctx: LocalPhaseContext,
  pull: PullInfo,
  resolver: SessionRecord,
): Promise<void> {
  const { run, store } = ctx;
  const turn = store.localTurn(resolver.id);
  if (turn === undefined) {
    store.atomic(() => retireLocalSession(ctx, resolver));
    await retryOrFail(ctx, pull, codes.failed, 'The conflict resolver turn record is missing.');
    return;
  }

  const ws = store.workspace(run.id);
  const wsPath = ws === undefined ? null : resolveWorkspacePath(ctx, ws.workspacePath);

  if (turn.status === 'queued' || turn.status === 'running') {
    if (ctx.supervisor.isLive(resolver.id)) return;
    await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, true, undefined, {
      status: 'failed',
      errorCode: 'LOCAL_SESSION_INTERRUPTED',
      errorNote: interruptedResolverNote,
      endedAt: ctx.now(),
    });
    await retryOrFail(ctx, pull, codes.failed, interruptedResolverNote);
    return;
  }

  if (turn.status === 'failed' || turn.status === 'timed_out' || turn.status === 'aborted') {
    const code = turn.errorCode === 'LOCAL_SESSION_TIMEOUT' || turn.status === 'timed_out'
      ? codes.timeout
      : codes.failed;
    const note = turn.errorNote ?? (
      code === codes.timeout
        ? 'The conflict resolver session timed out.'
        : 'The conflict resolver session failed. Automatic resolution will retry within the limit.'
    );
    await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, true, 'Conflict resolver session failed');
    if (turn.errorCode === 'AGENT_QUESTION') {
      await failConflict(ctx, pull, code, note);
      return;
    }
    await retryOrFail(ctx, pull, code, note);
    return;
  }

  if (ws === undefined || wsPath === null) {
    store.atomic(() => retireLocalSession(ctx, resolver));
    await failConflict(ctx, pull, codes.failed, missingWorkspaceNote);
    return;
  }

  const stage = stageOf(ctx);
  let resultSha = turn.resultSha;

  // Subcase B1: Validate, commit, verify markers and base ancestry, and persist resultSha BEFORE pushing.
  if (resultSha === null) {
    const valid = await ctx.workspace.validateChanges(wsPath, ctx.signal, { allowInheritedFromMergeHead: true });
    if (!valid.ok) {
      const note = formatForbiddenPathsNote(valid.code, valid.paths);
      recordPostTurnValidationFailure(ctx, resolver.id, { code: valid.code, summary: note });
      await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, true);
      await retryOrFail(ctx, pull, codes.failed, note);
      return;
    }

    const committed = await ctx.workspace.commitAll({
      workspacePath: wsPath,
      message: conflictCommitMessage(run, pull),
      authorName: ctx.author.name,
      authorEmail: ctx.author.email,
      runId: run.id,
      allowInheritedFromMergeHead: true,
      ...signalOpt(ctx.signal),
    });
    if (committed === null) {
      recordPostTurnValidationFailure(ctx, resolver.id, { code: 'NO_CHANGES', summary: 'Resolver made no changes' });
      await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, true);
      await retryOrFail(ctx, pull, codes.failed, 'Resolver made no changes');
      return;
    }

    const markers = await ctx.workspace.scanConflictMarkers(wsPath, turn.baseSha, committed.sha, ctx.signal);
    if (markers === 'present') {
      const note = 'Conflict markers are still present after resolution.';
      recordPostTurnValidationFailure(ctx, resolver.id, { code: codes.markers, summary: note });
      await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, false);
      await retryOrFail(ctx, pull, codes.markers, note);
      return;
    }

    const baseContained = stage.expectedBaseSha !== null
      && await ctx.workspace.isAncestor(wsPath, stage.expectedBaseSha, committed.sha, ctx.signal);
    if (!baseContained) {
      const note = 'Resolved branch does not contain the target base commit.';
      recordPostTurnValidationFailure(ctx, resolver.id, { code: codes.base, summary: note });
      await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, false);
      await retryOrFail(ctx, pull, codes.base, note);
      return;
    }

    store.atomic(() => {
      store.updateLocalTurn(resolver.id, { resultSha: committed.sha });
      store.updateWorkspace(run.id, { headSha: committed.sha });
    });
    resultSha = committed.sha;
  }

  // Subcase B2: Local merge commit persisted — push through the effect ledger without re-running the LLM.
  if (store.run(run.id)?.state !== 'resolving_conflicts') return;

  const phaseCtx = effectivePhaseCtx(ctx);
  const pushSubj = commitSubject(ws.branchName, resultSha);
  const pushResult = await ctx.effects.perform(
    phaseCtx,
    { pieceId: null, kind: 'push_branch', subject: pushSubj },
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
    store.atomic(() => {
      retireLocalSession(ctx, resolver);
      store.updateWorkspace(run.id, { state: 'ready', retainUntil: null });
    });
    await retryOrFail(
      ctx,
      pull,
      codes.failed,
      refusal({ pieceId: null, kind: 'push_branch', subject: pushSubj }, pushResult.code),
    );
    return;
  }
  if (proceed(phaseCtx, pushResult) === null) return;

  store.atomic(() => {
    if (store.run(run.id)?.state !== 'resolving_conflicts') return;
    store.updateWorkspace(run.id, { pushedSha: resultSha, state: 'ready', retainUntil: null });
    retireLocalSession(ctx, resolver);
    recordLocalHead(ctx, { ...pull, headSha: resultSha });
    store.updateConflictStage(run.id, {
      expectedHeadSha: resultSha,
      manualRecheck: true,
    });
    store.schedule(run.id, ctx.now());
  });
}

export async function enterFactoryConflictStage(
  ctx: LocalPhaseContext,
  pull: PullInfo,
): Promise<void> {
  const { store } = ctx;
  const run = store.run(ctx.run.id);
  if (isStoppingOrTerminal(run)) return;
  const currentRun = run as RunRecord;

  if (!supportedTarget(currentRun, pull)) {
    await failConflict(ctx, pull, codes.targetUnsupported, unsupportedTargetNote(currentRun, pull));
    return;
  }

  const branchName = branchNameFor(ctx, currentRun);
  const ensured = await ctx.workspace.ensureWorkspace({
    runId: currentRun.id,
    remoteUrl: ctx.remoteUrl,
    defaultBranch: currentRun.defaultBranch,
    branchName,
    expectedHeadSha: pull.headSha,
    auth: await ctx.gitAuth(),
    ...signalOpt(ctx.signal),
  });

  if (isStoppingOrTerminal(store.run(currentRun.id))) return;

  if (ensured.diverged) {
    retainDivergedWorkspace(ctx, branchName, ensured);
    await failConflict(ctx, pull, codes.failed, workspaceDivergedNote);
    return;
  }

  const mergeCheck = await ctx.workspace.syncBaseAndTestMerge({
    workspacePath: ensured.workspacePath,
    defaultBranch: currentRun.defaultBranch,
    branchName,
    auth: await ctx.gitAuth(),
    ...signalOpt(ctx.signal),
  });

  if (isStoppingOrTerminal(store.run(currentRun.id))) return;

  const mergeability = classifyMergeability(pull);
  const existingStage = store.conflictStage(currentRun.id);
  const canSkip = mergeability === 'clean'
    && !mergeCheck.hasConflicts
    && (existingStage === undefined || (existingStage.attempts === 0 && !existingStage.manualRecheck));

  if (canSkip) {
    if (!(await visualReady(ctx, pull))) return;
    store.atomic(() => {
      if (isStoppingOrTerminal(store.run(currentRun.id))) return;
      store.startConflictStage(currentRun.id, pull.headSha);
      store.updateConflictStage(currentRun.id, {
        outcome: 'skipped',
        expectedBaseSha: mergeCheck.baseSha,
        expectedHeadSha: pull.headSha,
        problemCode: null,
        manualRecheck: false,
      });
      store.upsertWorkspace({
        runId: currentRun.id,
        branchName,
        workspacePath: ensured.relativePath,
        baseSha: mergeCheck.baseSha,
        headSha: pull.headSha,
        state: 'ready',
        retainUntil: null,
      });
      store.transition(
        currentRun.id,
        ['working', 'needs_attention', 'resolving_conflicts'],
        'ready_for_review',
        cleared,
      );
      store.addActivity(currentRun.id, 'note', 'Conflict resolution skipped: no merge conflicts');
    });
    return;
  }

  store.atomic(() => {
    if (isStoppingOrTerminal(store.run(currentRun.id))) return;
    store.startConflictStage(currentRun.id, pull.headSha);
    store.upsertWorkspace({
      runId: currentRun.id,
      branchName,
      workspacePath: ensured.relativePath,
      baseSha: mergeCheck.baseSha,
      headSha: pull.headSha,
      state: 'ready',
      retainUntil: null,
    });
    store.transition(currentRun.id, ['working', 'needs_attention'], 'resolving_conflicts', cleared);
    if (mergeability === 'indeterminate' && !mergeCheck.hasConflicts) {
      store.addActivity(currentRun.id, 'state', 'Conflict resolution checking mergeability');
    } else {
      store.schedule(currentRun.id, ctx.now());
    }
  });
}

export async function factoryConflicts(ctx: LocalPhaseContext): Promise<void> {
  const watched = await watchLocalPull(ctx);
  if (watched.status === 'settled') {
    if (currentAttempt(ctx)) {
      if (watched.merged) concludeAttempt(ctx, 'resolved');
      else concludeAttempt(ctx, 'failed', 'PULL_CLOSED', 'The pull request is no longer open.');
    }
    return;
  }
  if (watched.status !== 'open') return;

  const pull = watched.pull;
  const { store } = ctx;
  const run = store.run(ctx.run.id);
  if (isStoppingOrTerminal(run)) return;
  const currentRun = run as RunRecord;

  const stage = store.startConflictStage(currentRun.id, pull.headSha);
  if (ctx.now() >= stage.deadlineAt) {
    if (resolverSession(ctx)) await ctx.supervisor.abortForRun(currentRun.id);
    await failConflict(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out.');
    return;
  }

  if (!supportedTarget(currentRun, pull)) {
    await failConflict(ctx, pull, codes.targetUnsupported, unsupportedTargetNote(currentRun, pull));
    return;
  }

  const resolver = resolverSession(ctx);
  if (resolver !== undefined) {
    await handleActiveResolver(ctx, pull, resolver);
    return;
  }

  const branchName = branchNameFor(ctx, currentRun);
  const ensured = await ctx.workspace.ensureWorkspace({
    runId: currentRun.id,
    remoteUrl: ctx.remoteUrl,
    defaultBranch: currentRun.defaultBranch,
    branchName,
    expectedHeadSha: pull.headSha,
    auth: await ctx.gitAuth(),
    ...signalOpt(ctx.signal),
  });

  if (store.run(currentRun.id)?.state !== 'resolving_conflicts') return;
  if (ensured.diverged) {
    retainDivergedWorkspace(ctx, branchName, ensured);
    await failConflict(ctx, pull, codes.failed, workspaceDivergedNote);
    return;
  }

  const mergeCheck = await ctx.workspace.syncBaseAndTestMerge({
    workspacePath: ensured.workspacePath,
    defaultBranch: currentRun.defaultBranch,
    branchName,
    auth: await ctx.gitAuth(),
    ...signalOpt(ctx.signal),
  });

  if (store.run(currentRun.id)?.state !== 'resolving_conflicts') return;
  if (ctx.now() >= stageOf(ctx).deadlineAt) {
    await failConflict(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out.');
    return;
  }

  const mergeability = classifyMergeability(pull);
  const currentStage = stageOf(ctx);
  const requestedOwnerAttempt = store.conflictAttempts(currentRun.id)
    .findLast(({ state, trigger }) => state === 'requested' && trigger === 'owner');

  if (!mergeCheck.hasConflicts
    && mergeability === 'clean'
    && requestedOwnerAttempt === undefined
    && (currentStage.attempts === 0 || currentStage.manualRecheck)) {
    await validateCleanPull(ctx, pull, ensured.workspacePath, ensured.relativePath, branchName, mergeCheck.baseSha);
    return;
  }

  if (!mergeCheck.hasConflicts && mergeability === 'indeterminate') return;

  if (currentStage.manualRecheck && currentStage.attempts > 0) {
    await retryOrFail(
      ctx,
      pull,
      codes.failed,
      'The pull request is still conflicted after automatic resolution. Automatic resolution will retry within the limit.',
    );
    return;
  }

  if (currentStage.attempts >= currentStage.maxAttempts && requestedOwnerAttempt === undefined) {
    await failConflict(
      ctx,
      pull,
      codes.failed,
      'Automatic conflict resolution attempts are exhausted. Resolve the pull request on GitHub.',
    );
    return;
  }

  await ctx.workspace.resetToHead(ensured.workspacePath, pull.headSha, ctx.signal);
  const started = await ctx.workspace.startConflictMerge({
    workspacePath: ensured.workspacePath,
    defaultBranch: currentRun.defaultBranch,
    auth: await ctx.gitAuth(),
    author: ctx.author,
    ...signalOpt(ctx.signal),
  });

  if (ctx.now() >= stageOf(ctx).deadlineAt) {
    await ctx.workspace.abortMergeIfActive(ensured.workspacePath, ctx.signal);
    await ctx.workspace.resetToHead(ensured.workspacePath, pull.headSha, ctx.signal);
    await failConflict(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out.');
    return;
  }

  const usingImplementerFallback = currentRun.merger.model === 'auto';
  const model = usingImplementerFallback ? currentRun.implementer.model : currentRun.merger.model;
  const reasoningEffort = usingImplementerFallback
    ? currentRun.implementer.reasoningEffort
    : currentRun.merger.reasoningEffort;
  const latestFailed = store.conflictAttempts(currentRun.id)
    .findLast(({ state, outcome }) => state === 'completed' && outcome === 'failed');
  const failureGuidance = conflictFailureGuidance(latestFailed?.problemCode ?? null)?.guidance ?? null;

  const phaseAgent = resolvePhaseAgent('resolve_conflicts');
  const agentScripts = phaseAgent.scripts.map((script) => script.name);
  const rendered = renderLocalInstruction({
    pass: 'resolve_conflicts',
    pullNumber: pull.number,
    baseBranch: currentRun.defaultBranch,
    workspacePath: ensured.workspacePath,
    bundledScripts: phaseAgent.scripts,
    planDirectory: documentPaths(currentRun.parentIssueNumber).directory,
    baseSha: started.baseSha,
    headSha: pull.headSha,
    conflictedFiles: started.conflictedFiles,
    attempt: currentStage.attempts + 1,
    maxAttempts: currentStage.maxAttempts,
    failureGuidance,
    ownerGuidance: requestedOwnerAttempt?.guidance ?? null,
    customInstructions: currentRun.customInstructions,
  });

  if (!rendered.ok) {
    await ctx.workspace.abortMergeIfActive(ensured.workspacePath, ctx.signal);
    await ctx.workspace.resetToHead(ensured.workspacePath, pull.headSha, ctx.signal);
    await failConflict(ctx, pull, codes.failed, 'Conflict resolution instructions exceed the size limit.');
    return;
  }

  const launched = store.atomic(() => {
    const latest = store.run(currentRun.id);
    if (!latest || latest.state !== 'resolving_conflicts') return null;
    const latestStage = stageOf(ctx);
    const ownerReq = store.conflictAttempts(currentRun.id)
      .findLast(({ state, trigger }) => state === 'requested' && trigger === 'owner');
    if (ownerReq) {
      store.updateConflictAttempt(currentRun.id, ownerReq.attempt, {
        state: 'running',
        expectedBaseSha: started.baseSha,
        expectedHeadSha: pull.headSha,
      });
    } else {
      const attempt = store.addConflictAttempt({
        runId: currentRun.id,
        trigger: 'automatic',
        guidance: null,
        mergerModel: model,
        expectedBaseSha: started.baseSha,
        expectedHeadSha: pull.headSha,
      });
      store.updateConflictAttempt(currentRun.id, attempt.attempt, { state: 'running' });
    }
    store.updateConflictStage(currentRun.id, {
      attempts: latestStage.attempts + 1,
      expectedBaseSha: started.baseSha,
      expectedHeadSha: pull.headSha,
      testMergeBaseSha: null,
      testMergeSha: null,
      problemCode: null,
      manualRecheck: false,
    });
    if (latestStage.attempts === 0) {
      store.addActivity(currentRun.id, 'state', 'Conflict resolution running');
    } else {
      store.addActivity(
        currentRun.id,
        'note',
        `Conflict resolution retry ${latestStage.attempts + 1} of ${latestStage.maxAttempts}`,
      );
    }
    store.upsertWorkspace({
      runId: currentRun.id,
      branchName,
      workspacePath: ensured.relativePath,
      baseSha: started.baseSha,
      headSha: pull.headSha,
      state: 'busy',
      retainUntil: null,
    });
    const created = store.addSession({
      runId: currentRun.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'factory_managed',
      model,
      modelSource: 'configured',
      reasoningEffort,
      sessionId: null,
      headSha: pull.headSha,
      pendingTurnId: 'resolve_conflicts',
    });
    store.addLocalTurn({
      sessionRowId: created.id,
      runId: currentRun.id,
      passKind: 'resolve_conflicts',
      baseSha: pull.headSha,
      agentPackage: phaseAgent.packageName,
      agentName: phaseAgent.agentName,
      agentSkills: phaseAgent.skills,
      agentScripts,
    });
    return { session: created, run: latest };
  });

  if (launched === null) {
    await ctx.workspace.abortMergeIfActive(ensured.workspacePath, ctx.signal);
    await ctx.workspace.resetToHead(ensured.workspacePath, pull.headSha, ctx.signal);
    return;
  }

  const resolvePromptSummary = `Resolve merge conflicts for PR #${pull.number} (attempt ${currentStage.attempts + 1} of ${currentStage.maxAttempts})`;
  // Intentionally omit prepareRetry: conflict resolution already owns its 3-attempt automatic retry loop.
  ctx.supervisor.enqueue({
    runId: launched.run.id,
    sessionRowId: launched.session.id,
    pieceId: null,
    passKind: 'resolve_conflicts',
    workspacePath: ensured.workspacePath,
    model,
    reasoningEffort,
    prompt: rendered.text,
    promptSummary: resolvePromptSummary,
    agent: phaseAgent,
    toolContext: conflictToolContext(ctx, launched.run, {
      pullNumber: pull.number,
      baseBranch: currentRun.defaultBranch,
      expectedBaseSha: started.baseSha,
      expectedHeadSha: pull.headSha,
    }),
    copilotToken: ctx.copilotToken,
  });
}

export async function recoverFactoryVisual(ctx: LocalPhaseContext): Promise<void> {
  const watched = await watchLocalPull(ctx);
  if (watched.status !== 'open') return;
  const pull = watched.pull;

  const { store } = ctx;
  const run = store.run(ctx.run.id);
  if (!visualWaiting(run)) return;

  const resolver = resolverSession(ctx);
  const activeVisual = resolver && isVisualResolver(resolver) ? resolver : undefined;

  if (ctx.visualEvidenceEnabled === false) {
    if (activeVisual) await ctx.supervisor.abortForRun(run.id);
    store.atomic(() => {
      if (!visualWaiting(store.run(run.id))) return;
      if (activeVisual) retireLocalSession(ctx, activeVisual);
      const ws = store.workspace(run.id);
      if (ws && ws.state !== 'cleaned') {
        store.updateWorkspace(run.id, { state: 'ready', retainUntil: null });
      }
      store.resetConflictStage(run.id, pull.headSha, true);
      store.transition(run.id, ['needs_attention'], 'working', { ...cleared, pendingFeedback: null });
      store.addActivity(run.id, 'note', 'Visual evidence check disabled');
    });
    return;
  }

  const resumeVerified = (retireRow?: SessionRecord) => {
    store.atomic(() => {
      if (!visualWaiting(store.run(run.id))) return;
      if (retireRow) retireLocalSession(ctx, retireRow);
      const ws = store.workspace(run.id);
      if (ws && ws.state !== 'cleaned') {
        store.updateWorkspace(run.id, { state: 'ready', retainUntil: null });
      }
      store.resetConflictStage(run.id, pull.headSha, true);
      store.transition(run.id, ['needs_attention'], 'working', { ...cleared, pendingFeedback: null });
      store.addActivity(run.id, 'note', 'Visual evidence rechecked');
    });
  };

  const recheckOrHold = async (detail: string, retainWorkspace = true): Promise<void> => {
    const problem = await visualEvidenceProblem(effectivePhaseCtx(ctx), pull);
    if (problem === null) {
      resumeVerified();
      return;
    }
    holdVisualEvidence(effectivePhaseCtx(ctx), `${problem} ${detail}`);
    if (retainWorkspace) await retainOrCleanupWorkspace(ctx, 'retain');
  };

  const launchVisualFix = async (problem: string, queuedRetry?: SessionRecord): Promise<void> => {
    if (ctx.visualUploader === null) {
      store.atomic(() => {
        if (queuedRetry) retireLocalSession(ctx, queuedRetry);
        holdVisualEvidence(
          effectivePhaseCtx(ctx),
          `${problem} Visual evidence uploader is unavailable. Update the pull request and recheck.`,
        );
      });
      await retainOrCleanupWorkspace(ctx, 'retain');
      return;
    }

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

    if (!visualWaiting(store.run(run.id))) return;

    if (ensured.diverged) {
      store.atomic(() => {
        if (queuedRetry) retireLocalSession(ctx, queuedRetry);
        retainDivergedWorkspace(ctx, branchName, ensured);
        holdVisualEvidence(effectivePhaseCtx(ctx), `${problem} ${workspaceDivergedNote}`);
      });
      return;
    }

    await ctx.workspace.resetToHead(ensured.workspacePath, ensured.headSha, ctx.signal);

    const phaseAgent = resolvePhaseAgent('fix_visual_evidence');
    const agentScripts = phaseAgent.scripts.map((script) => script.name);
    const visualRetryGuidance = store.run(run.id)?.pendingFeedback?.trim() || null;
    const rendered = renderLocalInstruction({
      pass: 'fix_visual_evidence',
      pullNumber: pull.number,
      baseBranch: run.defaultBranch,
      workspacePath: ensured.workspacePath,
      bundledScripts: phaseAgent.scripts,
      planDirectory: documentPaths(run.parentIssueNumber).directory,
      problem,
      retryGuidance: visualRetryGuidance,
      customInstructions: run.customInstructions,
    });
    if (!rendered.ok) {
      store.atomic(() => {
        if (queuedRetry) retireLocalSession(ctx, queuedRetry);
        holdVisualEvidence(
          effectivePhaseCtx(ctx),
          `${problem} Could not request Copilot automatically. Update the pull request or retry with Copilot.`,
        );
      });
      await retainOrCleanupWorkspace(ctx, 'retain');
      return;
    }

    const launched = store.atomic(() => {
      const current = store.run(run.id);
      if (!visualWaiting(current)) return null;
      if (queuedRetry) retireLocalSession(ctx, queuedRetry);
      if (current.pendingFeedback !== null) {
        store.transition(current.id, ['needs_attention'], 'needs_attention', { pendingFeedback: null });
      }
      store.upsertWorkspace({
        runId: current.id,
        branchName,
        workspacePath: ensured.relativePath,
        baseSha: ensured.baseSha,
        headSha: ensured.headSha,
        state: 'busy',
        retainUntil: null,
      });
      const created = store.addSession({
        runId: current.id,
        pieceId: null,
        role: 'resolver',
        workMode: 'factory_managed',
        model: current.implementer.model,
        modelSource: 'configured',
        reasoningEffort: current.implementer.reasoningEffort,
        sessionId: null,
        headSha: ensured.headSha,
        pendingTurnId: 'fix_visual_evidence',
      });
      store.addLocalTurn({
        sessionRowId: created.id,
        runId: current.id,
        passKind: 'fix_visual_evidence',
        baseSha: ensured.headSha,
        agentPackage: phaseAgent.packageName,
        agentName: phaseAgent.agentName,
        agentSkills: phaseAgent.skills,
        agentScripts,
      });
      store.addActivity(current.id, 'note', 'Requested Copilot to add before/after visual evidence');
      return { session: created, run: current };
    });

    if (launched === null) return;

    ctx.supervisor.enqueue({
      runId: launched.run.id,
      sessionRowId: launched.session.id,
      pieceId: null,
      passKind: 'fix_visual_evidence',
      workspacePath: ensured.workspacePath,
      model: launched.run.implementer.model,
      reasoningEffort: launched.run.implementer.reasoningEffort,
      prompt: rendered.text,
      promptSummary: `Capture before/after visual evidence for PR #${pull.number}`,
      agent: phaseAgent,
      toolContext: conflictToolContext(ctx, launched.run),
      prepareRetry: (retrySignal) => ctx.workspace.resetToHead(ensured.workspacePath, ensured.headSha, retrySignal),
      copilotToken: ctx.copilotToken,
    });
  };

  if (activeVisual !== undefined) {
    const turn = store.localTurn(activeVisual.id);
    if (turn === undefined) {
      const problem = await visualEvidenceProblem(effectivePhaseCtx(ctx), pull);
      if (problem === null) {
        resumeVerified(activeVisual);
        return;
      }
      await launchVisualFix(problem, activeVisual);
      return;
    }

    if (turn.status === 'queued' || turn.status === 'running') {
      if (ctx.supervisor.isLive(activeVisual.id)) return;
      const ws = store.workspace(run.id);
      if (ws !== undefined) {
        await ctx.workspace.resetToHead(resolveWorkspacePath(ctx, ws.workspacePath), turn.baseSha, ctx.signal);
      }
      store.atomic(() => {
        store.updateLocalTurn(activeVisual.id, {
          status: 'failed',
          errorCode: 'LOCAL_SESSION_INTERRUPTED',
          errorNote: interruptedVisualNote,
          endedAt: ctx.now(),
        });
        retireLocalSession(ctx, activeVisual);
      });
      await recheckOrHold(
        'Copilot failed to add visual evidence. Update the pull request or retry with Copilot.',
      );
      return;
    }

    if (turn.status === 'failed' || turn.status === 'timed_out' || turn.status === 'aborted') {
      const ws = store.workspace(run.id);
      if (ws !== undefined) {
        await ctx.workspace.resetToHead(resolveWorkspacePath(ctx, ws.workspacePath), turn.baseSha, ctx.signal);
      }
      store.atomic(() => retireLocalSession(ctx, activeVisual));
      const detail = turn.errorCode === 'AGENT_QUESTION' && turn.errorNote
        ? turn.errorNote
        : 'Copilot failed to add visual evidence. Update the pull request or retry with Copilot.';
      await recheckOrHold(detail);
      return;
    }

    const ws = store.workspace(run.id);
    if (ws === undefined) {
      store.atomic(() => retireLocalSession(ctx, activeVisual));
      await recheckOrHold(
        `${missingWorkspaceNote} Update the pull request or retry with Copilot.`,
        false,
      );
      return;
    }

    const wsPath = resolveWorkspacePath(ctx, ws.workspacePath);
    const published = await publishStagedVisualEvidence({
      run,
      pull,
      publicationId: activeVisual.id,
      workspacePath: wsPath,
      host: ctx.host,
      effects: ctx.effects,
      phaseCtx: effectivePhaseCtx(ctx),
      uploader: ctx.visualUploader,
    });
    if (published.status === 'pending') return;

    await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);

    const fresh = await ctx.host.pull(pull.number);
    if (!fresh || fresh.state !== 'open') {
      store.atomic(() => retireLocalSession(ctx, activeVisual));
      await watchLocalPull(ctx);
      return;
    }

    const problem = await visualEvidenceProblem(effectivePhaseCtx(ctx), fresh);
    if (problem === null) {
      resumeVerified(activeVisual);
      return;
    }

    store.atomic(() => retireLocalSession(ctx, activeVisual));
    const detail = published.status === 'failed'
      ? published.reason
      : 'Copilot finished without valid before/after screenshots.';
    holdVisualEvidence(
      effectivePhaseCtx(ctx),
      `${problem} ${detail} Update the pull request or retry with Copilot.`,
    );
    await retainOrCleanupWorkspace(ctx, 'retain');
    return;
  }

  const problem = await visualEvidenceProblem(effectivePhaseCtx(ctx), pull);
  if (problem === null) {
    resumeVerified();
    return;
  }

  const priorVisualForHead = store.sessions(run.id).some((session) =>
    session.role === 'resolver'
    && session.pieceId === null
    && session.headSha === pull.headSha
    && store.localTurn(session.id)?.passKind === 'fix_visual_evidence',
  );
  if (!priorVisualForHead) {
    await launchVisualFix(problem);
    return;
  }

  holdVisualEvidence(effectivePhaseCtx(ctx), problem);
}
