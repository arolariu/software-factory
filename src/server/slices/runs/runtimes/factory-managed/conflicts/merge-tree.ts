import { recordConflictAttempt } from '../../../../../core/telemetry/domain.js';
import { proceed, refusal } from '../../../effects-runner.js';
import { classifyMergeability } from '../../../github/mergeability.js';
import { documentPaths } from '../../../instructions/document-contracts.js';
import { resolverIntent } from '../../../instructions/pass-facts.js';
import { bindScope } from '../../../instructions/phase-contract.js';
import { checkedFiles } from '../../../phase-handoffs.js';
import {
  checkEvidenceCurrent,
  checksReady,
  holdVisualEvidence,
  visualEvidenceAttention,
  visualEvidenceProblem,
} from '../../../pull-checks.js';
import { isTerminal, isVisualEvidenceSession } from '../../../states.js';
import type { ConflictStageRecord, PullInfo, RunRecord, SessionRecord } from '../../../types.js';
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
} from '../context.js';
import type { LocalToolContextInput } from '../factory-tools.js';
import { runBranchName } from '../workspace/workspace.js';

/** Canonical conflict-stage problem codes for factory-managed conflict resolution. */
export const CONFLICT_CODES = {
  targetUnsupported: 'CONFLICT_TARGET_UNSUPPORTED',
  timeout: 'CONFLICT_RESOLUTION_TIMEOUT',
  failed: 'CONFLICT_RESOLUTION_FAILED',
  base: 'CONFLICT_BASE_NOT_CONTAINED',
  markers: 'CONFLICT_MARKERS_PRESENT',
  checks: 'CONFLICT_CHECKS_FAILED',
  checksBlocked: 'CONFLICT_CHECKS_BLOCKED',
} as const;

/** Patch clearing `attentionCode` and `attentionNote` on run state transitions. */
export const CLEARED_ATTENTION = { attentionCode: null, attentionNote: null } as const;
/** Note recorded when a remote run branch diverges from the local workspace. */
export const WORKSPACE_DIVERGED_NOTE =
  'The run branch diverged from the local workspace; reconcile or retry.';
/** Note recorded when a local conflict-resolution turn is interrupted by restart. */
export const INTERRUPTED_RESOLVER_NOTE =
  'The local conflict resolution session was interrupted before completion.';
/** Note recorded when a local visual-evidence turn is interrupted by restart. */
export const INTERRUPTED_VISUAL_NOTE =
  'The local visual-evidence session was interrupted before completion.';
/** Note recorded when the expected `run_workspaces` row is absent. */
export const MISSING_WORKSPACE_NOTE = 'The run workspace record is missing.';
/** Note recorded when conflict-stage check validation exceeds its deadline. */
export const VALIDATION_TIMEOUT_NOTE =
  'Automatic conflict resolution timed out before validation completed.';

/** Returns `{ signal }` when `signal` is defined, or `{}` otherwise. */
export const signalOpt = (signal: AbortSignal | undefined): { signal?: AbortSignal } =>
  signal === undefined ? {} : { signal };

/** Returns `true` when `run` is absent, `stopping`, or in a terminal state. */
export const isStoppingOrTerminal = (run: RunRecord | undefined): boolean =>
  run === undefined || run.state === 'stopping' || isTerminal(run.state);

/** Type guard matching runs held in `needs_attention` on `VISUAL_EVIDENCE_INVALID`. */
export const visualWaiting = (run: RunRecord | undefined): run is RunRecord =>
  run !== undefined &&
  run.state === 'needs_attention' &&
  run.attentionCode === visualEvidenceAttention;

/** Returns `true` when `session` is an active visual-evidence resolver session. */
export const isVisualResolver = (session: SessionRecord): boolean =>
  session.active &&
  session.role === 'resolver' &&
  session.pieceId === null &&
  (session.pendingTurnId === 'fix_visual_evidence' || isVisualEvidenceSession(session));

/** Resolves the persisted or default run branch name for `run`. */
export function branchNameFor(ctx: LocalPhaseContext, run: RunRecord): string {
  return ctx.store.workspace(run.id)?.branchName ?? runBranchName(run.parentIssueNumber, run.id);
}

/** Returns `true` when `pull` targets the repository default branch on the run repository. */
export function supportedTarget(run: RunRecord, pull: PullInfo): boolean {
  return pull.baseRef === run.defaultBranch && pull.headRepoId === run.providerRepoId;
}

/** Formats an actionable explanation when `pull` targets an unsupported base branch or fork. */
export function unsupportedTargetNote(run: RunRecord, pull: PullInfo): string {
  return pull.baseRef !== run.defaultBranch
    ? `The pull request targets ${pull.baseRef}, not the repository's default branch.`
    : 'The pull request head is not on the run repository.';
}

/** Loads the active `ConflictStageRecord` for `ctx.run.id`. */
export function stageOf(ctx: LocalPhaseContext): ConflictStageRecord {
  return ctx.store.conflictStage(ctx.run.id) as ConflictStageRecord;
}

/** Finds the latest non-completed `ConflictAttemptRecord` for `ctx.run.id`. */
export function currentAttempt(ctx: LocalPhaseContext) {
  return ctx.store.conflictAttempts(ctx.run.id).findLast(({ state }) => state !== 'completed');
}

/** Marks the active conflict attempt completed and records OpenTelemetry conflict metrics. */
export function concludeAttempt(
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
    const persisted = ctx.store
      .conflictAttempts(ctx.run.id)
      .find(({ attempt: number }) => number === attempt.attempt);
    if (persisted?.state === 'completed' && persisted.outcome === outcome) {
      recordConflictAttempt(outcome, attempt.trigger, duration);
    }
  });
}

/** Finds the active conflict/visual `resolver` session for `ctx.run.id`. */
export function resolverSession(ctx: LocalPhaseContext): SessionRecord | undefined {
  return ctx.store.activeSession(ctx.run.id, 'resolver', null);
}

/** Builds `LocalToolContextInput` metadata for a resolver turn. */
export function conflictToolContext(
  ctx: LocalPhaseContext,
  run: RunRecord,
  conflict?: LocalToolContextInput['conflict'],
): LocalToolContextInput {
  return {
    issueNumber: run.parentIssueNumber,
    issueTitle: run.title,
    repository: `${run.repoOwner}/${run.repoName}`,
    planSummary: resolverIntent(ctx.store.revisions(run.id)),
    ...(conflict !== undefined && { conflict }),
  };
}

function conflictCommitMessage(run: RunRecord, pull: PullInfo): string {
  return `merge: resolve conflicts with ${run.defaultBranch} for PR #${pull.number}`;
}

/** Retains a diverged workspace for owner inspection before failing the conflict stage. */
export function retainDivergedWorkspace(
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

/** Transitions the conflict stage and run into `needs_attention` with `code` and `note`. */
export async function failConflict(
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

/** Schedules an automatic conflict-resolution retry within `maxAttempts`, or fails terminally. */
export async function retryOrFail(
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

/** Verifies required before/after visual evidence on `pull`, holding the run when invalid. */
export async function visualReady(ctx: LocalPhaseContext, pull: PullInfo): Promise<boolean> {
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

/** Validates base ancestry, conflict markers, CI checks, mergeability, and visual evidence on a clean PR. */
export async function validateCleanPull(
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
      await retryOrFail(
        ctx,
        pull,
        CONFLICT_CODES.base,
        'Resolved branch does not contain the target base commit.',
      );
      return;
    }
  }

  const markers = await ctx.workspace.scanConflictMarkers(
    workspacePath,
    expectedBaseSha,
    pull.headSha,
    ctx.signal,
  );
  if (markers === 'present') {
    await retryOrFail(
      ctx,
      pull,
      CONFLICT_CODES.markers,
      'Conflict resolution left unresolved conflict markers.',
    );
    return;
  }

  const checks = await checksReady(effectivePhaseCtx(ctx), pull, stage.deadlineAt, ctx.host);
  if (ctx.now() >= stage.deadlineAt) {
    await failConflict(ctx, pull, CONFLICT_CODES.timeout, VALIDATION_TIMEOUT_NOTE);
    return;
  }
  if (checks.state === 'pending') return;
  if (checks.state === 'base_missing') {
    await failConflict(
      ctx,
      pull,
      CONFLICT_CODES.base,
      'The pull request base branch could not be read while validating required checks.',
    );
    return;
  }
  if (checks.state === 'blocked') {
    await failConflict(
      ctx,
      pull,
      CONFLICT_CODES.checksBlocked,
      'Required checks are blocked on an approval. Resolve the approval on GitHub.',
    );
    return;
  }
  if (checks.state === 'failed') {
    await retryOrFail(
      ctx,
      pull,
      CONFLICT_CODES.checks,
      stage.attempts > 0
        ? 'Checks failed after automatic conflict resolution.'
        : 'Checks failed during conflict-stage revalidation.',
    );
    return;
  }

  const fresh = await ctx.host.pull(pull.number);
  if (!fresh || fresh.headSha !== pull.headSha || !checkEvidenceCurrent(fresh, checks)) return;
  if (!supportedTarget(run, fresh)) {
    await failConflict(ctx, fresh, CONFLICT_CODES.targetUnsupported, unsupportedTargetNote(run, fresh));
    return;
  }
  const freshMergeability = classifyMergeability(fresh);
  if (freshMergeability === 'indeterminate') return;
  if (freshMergeability === 'conflicted') {
    await retryOrFail(
      ctx,
      fresh,
      CONFLICT_CODES.failed,
      'The pull request is still conflicted after automatic resolution. Automatic resolution will retry within the limit.',
    );
    return;
  }

  if (!(await visualReady(ctx, fresh))) return;
  await ctx.phaseCtx.ports.github.reviewedMerge?.pin(fresh.number, expectedBaseSha, fresh.headSha);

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
      CLEARED_ATTENTION,
    );
    const label =
      stage.attempts === 0
        ? stage.manualRecheck
          ? 'Conflict validation refreshed'
          : 'Conflict resolution skipped: no merge conflicts'
        : 'Merge conflicts resolved and validated';
    store.addActivity(run.id, 'note', label);
  });
}

async function resolutionProblem(
  ctx: LocalPhaseContext, workspacePath: string, headSha: string, baseSha: string | null, resultSha?: string,
): Promise<string | null> {
  const diff = baseSha && await ctx.workspace.resolutionDiff({
    workspacePath, headSha, baseSha, ...(resultSha && { resultSha }), ...signalOpt(ctx.signal),
  });
  if (!diff) return 'The prepared merge is missing or its heads do not match the assignment. Recheck the branch.';
  const scope = bindScope({
    pass: 'resolve_conflicts', planDirectory: documentPaths(ctx.run.parentIssueNumber).directory,
    conflictedFiles: diff.conflictedFiles,
  });
  const result = checkedFiles(scope, diff.files);
  return result.kind === 'outside' ? formatForbiddenPathsNote('PHASE_SCOPE_INVALID', result.paths) : null;
}

/** Advances an active local conflict-resolver session through post-turn commit, marker scan, and push. */
export async function handleActiveResolver(
  ctx: LocalPhaseContext,
  pull: PullInfo,
  resolver: SessionRecord,
): Promise<void> {
  const { run, store } = ctx;
  const turn = store.localTurn(resolver.id);
  if (turn === undefined) {
    store.atomic(() => retireLocalSession(ctx, resolver));
    await retryOrFail(ctx, pull, CONFLICT_CODES.failed, 'The conflict resolver turn record is missing.');
    return;
  }

  const ws = store.workspace(run.id);
  const wsPath = ws === undefined ? null : resolveWorkspacePath(ctx, ws.workspacePath);

  if (turn.status === 'queued' || turn.status === 'running') {
    if (ctx.supervisor.isLive(resolver.id)) return;
    await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, true, undefined, {
      status: 'failed',
      errorCode: 'LOCAL_SESSION_INTERRUPTED',
      errorNote: INTERRUPTED_RESOLVER_NOTE,
      endedAt: ctx.now(),
    });
    await retryOrFail(ctx, pull, CONFLICT_CODES.failed, INTERRUPTED_RESOLVER_NOTE);
    return;
  }

  if (turn.errorCode === 'AGENT_QUESTION') {
    if (wsPath) {
      await ctx.workspace.abortMergeIfActive(wsPath, ctx.signal);
      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
    }
    await failConflict(ctx, pull, CONFLICT_CODES.failed,
      turn.errorNote ?? 'The resolver needs an owner decision. Review the conflict and provide guidance.');
    return;
  }

  if (turn.status === 'failed' || turn.status === 'timed_out' || turn.status === 'aborted') {
    const code =
      turn.errorCode === 'LOCAL_SESSION_TIMEOUT' || turn.status === 'timed_out'
        ? CONFLICT_CODES.timeout
        : CONFLICT_CODES.failed;
    const note =
      turn.errorNote ??
      (code === CONFLICT_CODES.timeout
        ? 'The conflict resolver session timed out.'
        : 'The conflict resolver session failed. Automatic resolution will retry within the limit.');
    await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, true, 'Conflict resolver session failed');
    await retryOrFail(ctx, pull, code, note);
    return;
  }

  if (ws === undefined || wsPath === null) {
    store.atomic(() => retireLocalSession(ctx, resolver));
    await failConflict(ctx, pull, CONFLICT_CODES.failed, MISSING_WORKSPACE_NOTE);
    return;
  }

  const stage = stageOf(ctx);
  let resultSha = turn.resultSha;
  if (turn.baseSha !== resolver.headSha || turn.baseSha !== stage.expectedHeadSha ||
      (pull.headSha !== turn.baseSha && pull.headSha !== resultSha)) {
    await failConflict(ctx, pull, CONFLICT_CODES.failed, 'The bound pull request head changed. Recheck the branch.');
    return;
  }

  if (resultSha === null) {
    const valid = await ctx.workspace.validateChanges(wsPath, ctx.signal, {
      allowInheritedFromMergeHead: true,
    });
    if (!valid.ok) {
      const note = formatForbiddenPathsNote(valid.code, valid.paths);
      recordPostTurnValidationFailure(ctx, resolver.id, { code: valid.code, summary: note });
      await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, true);
      await retryOrFail(ctx, pull, CONFLICT_CODES.failed, note);
      return;
    }

    const problem = await resolutionProblem(ctx, wsPath, turn.baseSha, stage.expectedBaseSha);
    if (problem) {
      recordPostTurnValidationFailure(ctx, resolver.id, { code: CONFLICT_CODES.failed, summary: problem });
      await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, true);
      await failConflict(ctx, pull, CONFLICT_CODES.failed, problem);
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
      recordPostTurnValidationFailure(ctx, resolver.id, {
        code: 'NO_CHANGES',
        summary: 'Resolver made no changes',
      });
      await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, true);
      await retryOrFail(ctx, pull, CONFLICT_CODES.failed, 'Resolver made no changes');
      return;
    }

    const markers = await ctx.workspace.scanConflictMarkers(
      wsPath,
      turn.baseSha,
      committed.sha,
      ctx.signal,
    );
    if (markers === 'present') {
      const note = 'Conflict markers are still present after resolution.';
      recordPostTurnValidationFailure(ctx, resolver.id, { code: CONFLICT_CODES.markers, summary: note });
      await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, false);
      await retryOrFail(ctx, pull, CONFLICT_CODES.markers, note);
      return;
    }

    const baseContained =
      stage.expectedBaseSha !== null &&
      (await ctx.workspace.isAncestor(wsPath, stage.expectedBaseSha, committed.sha, ctx.signal));
    if (!baseContained) {
      const note = 'Resolved branch does not contain the target base commit.';
      recordPostTurnValidationFailure(ctx, resolver.id, { code: CONFLICT_CODES.base, summary: note });
      await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, false);
      await retryOrFail(ctx, pull, CONFLICT_CODES.base, note);
      return;
    }

    resultSha = committed.sha;
  }

  if (store.run(run.id)?.state !== 'resolving_conflicts') return;

  const phaseCtx = effectivePhaseCtx(ctx);
  const pushSubj = commitSubject(ws.branchName, resultSha);
  const problem = await resolutionProblem(ctx, wsPath, turn.baseSha, stage.expectedBaseSha, resultSha);
  if (problem) {
    recordPostTurnValidationFailure(ctx, resolver.id, { code: CONFLICT_CODES.failed, summary: problem });
    if (!ctx.effects.attempted(phaseCtx, 'push_branch', pushSubj)) {
      await resetAndRetireResolver(ctx, resolver, wsPath, turn.baseSha, false);
    }
    await failConflict(ctx, pull, CONFLICT_CODES.failed, problem);
    return;
  }
  if (store.run(run.id)?.state !== 'resolving_conflicts') return;
  if (turn.resultSha === null) {
    store.atomic(() => {
      store.updateLocalTurn(resolver.id, { resultSha });
      store.updateWorkspace(run.id, { headSha: resultSha });
    });
  }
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
      CONFLICT_CODES.failed,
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
