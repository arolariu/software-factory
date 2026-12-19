import { workspaceConflictGuidance } from '../factory-managed/instructions/builders.js';
import { classifyMergeability, resolutionPlanProblem } from '../../github/mergeability.js';
import { resolverIntent } from '../../instructions/pass-facts.js';
import { documentPaths } from '../github-managed/documents.js';
import { renderByocInstruction } from './instructions.js';
import { checkEvidenceCurrent, checksReady } from '../../pull-checks.js';
import { isTerminal } from '../../states.js';
import type {
  ConflictStageRecord,
  PullInfo,
  RunRecord,
  SessionRecord,
} from '../../types.js';
import {
  BYOC_LEASE_TIMEOUT_SECS,
  byocBranchName,
  clipNote,
  effectiveByocPhaseCtx,
  formatForbiddenPathsNote,
  InvalidInstructionPin,
  recordByocHead,
  recordByocValidationFailure,
  retireByocSession,
  type ByocPhaseContext,
  type InstructionPin,
} from './context.js';
import {
  createConflictMarkerScanner,
  scanConflictMarkersFromGitHub,
  validatePushedCompare,
} from './github-validator.js';
import { watchByocPull } from './watch.js';

const markerScanner = createConflictMarkerScanner();

const codes = {
  targetUnsupported: 'CONFLICT_TARGET_UNSUPPORTED',
  timeout: 'CONFLICT_RESOLUTION_TIMEOUT',
  failed: 'CONFLICT_RESOLUTION_FAILED',
  base: 'CONFLICT_BASE_NOT_CONTAINED',
  markers: 'CONFLICT_MARKERS_PRESENT',
  scan: 'CONFLICT_MARKER_SCAN_INCOMPLETE',
  checks: 'CONFLICT_CHECKS_FAILED',
  checksBlocked: 'CONFLICT_CHECKS_BLOCKED',
  waiting: 'CONFLICT_RESOLUTION_WAITING',
} as const;

const cleared = { attentionCode: null, attentionNote: null } as const;
const interruptedResolverNote = 'The BYOC conflict resolution session was interrupted before completion.';
const validationTimeoutNote = 'Automatic conflict resolution timed out before validation completed.';
const ownerDecisionNote = 'The resolver needs an owner decision. Provide guidance or correct the branch and recheck.';

const isStoppingOrTerminal = (run: RunRecord | undefined): boolean =>
  run === undefined || run.state === 'stopping' || isTerminal(run.state);

function supportedTarget(run: RunRecord, pull: PullInfo): boolean {
  return pull.baseRef === run.defaultBranch && pull.headRepoId === run.providerRepoId;
}

function unsupportedTargetNote(run: RunRecord, pull: PullInfo): string {
  return pull.baseRef !== run.defaultBranch
    ? `The pull request targets ${pull.baseRef}, not the repository's default branch.`
    : 'The pull request head is not on the run repository.';
}

function stageOf(ctx: ByocPhaseContext): ConflictStageRecord {
  return ctx.store.conflictStage(ctx.run.id) as ConflictStageRecord;
}

function currentAttempt(ctx: ByocPhaseContext) {
  return ctx.store.conflictAttempts(ctx.run.id).findLast(({ state }) => state !== 'completed');
}

function pendingResolverQuestion(ctx: ByocPhaseContext, stage: ConflictStageRecord) {
  if (!stage.manualRecheck || stage.expectedBaseSha !== null) return undefined;
  const resolver = ctx.store.sessions(ctx.run.id).findLast(({ role }) => role === 'resolver');
  const turn = resolver?.readMarker === null ? ctx.store.localTurn(resolver.id) : undefined;
  return turn?.errorCode === 'AGENT_QUESTION' ? turn : undefined;
}

function concludeAttempt(
  ctx: ByocPhaseContext,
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
}

function resolverSession(ctx: ByocPhaseContext): SessionRecord | undefined {
  return ctx.store.activeSession(ctx.run.id, 'resolver', null);
}

function conflictCommitMessage(run: RunRecord, pull: PullInfo): string {
  return `merge: resolve conflicts with ${run.defaultBranch} for PR #${pull.number}`;
}

function failConflict(
  ctx: ByocPhaseContext,
  pull: PullInfo,
  code: string,
  note: string,
  questionedHead?: string,
): void {
  const bounded = clipNote(note);
  ctx.store.atomic(() => {
    if (isStoppingOrTerminal(ctx.store.run(ctx.run.id))) return;
    concludeAttempt(ctx, 'failed', code, bounded);
    const resolver = resolverSession(ctx);
    if (resolver) retireByocSession(ctx, resolver);
    const stage = ctx.store.startConflictStage(ctx.run.id, pull.headSha);
    ctx.store.updateConflictStage(ctx.run.id, {
      outcome: 'failed',
      problemCode: code,
      expectedHeadSha: questionedHead ?? (stage.attempts > 0 ? stage.expectedHeadSha : pull.headSha),
    });
    ctx.store.transition(
      ctx.run.id,
      ['working', 'needs_attention', 'resolving_conflicts'],
      'needs_attention',
      { attentionCode: code, attentionNote: bounded },
    );
    ctx.store.addActivity(ctx.run.id, 'note', bounded);
  });
}

function retryOrFail(
  ctx: ByocPhaseContext,
  pull: PullInfo,
  code: string,
  note: string,
): void {
  const stage = stageOf(ctx);
  if (pendingResolverQuestion(ctx, stage)) return failConflict(ctx, pull, codes.waiting, ownerDecisionNote);
  if (currentAttempt(ctx)?.trigger === 'owner' || stage.attempts >= stage.maxAttempts) {
    failConflict(ctx, pull, code, note);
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

async function validateCleanByocPull(
  ctx: ByocPhaseContext,
  pull: PullInfo,
  baseSha: string,
  questionSessionId: string | undefined,
): Promise<void> {
  const { run, store } = ctx;
  const stage = stageOf(ctx);
  const expectedBaseSha = stage.expectedBaseSha ?? baseSha;

  if (stage.attempts > 0 || questionSessionId !== undefined) {
    const ancestry = await ctx.github.compareAncestry(expectedBaseSha, pull.headSha);
    if (ancestry !== 'ahead' && ancestry !== 'identical') {
      retryOrFail(ctx, pull, codes.base, 'Resolved branch does not contain the target base commit.');
      return;
    }
  }

  const problem = await resolutionPlanProblem(ctx.github, run, expectedBaseSha, pull.headSha);
  if (problem) return failConflict(ctx, pull, codes.failed, problem);
  const markers = await markerScanner.scanPull(ctx.github, {
    runId: run.id,
    pullNumber: pull.number,
    headSha: pull.headSha,
    deadlineAt: stage.deadlineAt,
    now: ctx.now,
  });
  if (markers === 'expired') {
    markerScanner.forget(run.id, pull.headSha);
    failConflict(ctx, pull, codes.timeout, validationTimeoutNote);
    return;
  }
  if (markers === 'pending') return;
  if (markers === 'present') {
    retryOrFail(ctx, pull, codes.markers, 'Conflict resolution left unresolved conflict markers.');
    return;
  }
  if (markers === 'incomplete') {
    retryOrFail(ctx, pull, codes.scan, 'Could not scan all pull request files for conflict markers.');
    return;
  }

  const checks = await checksReady(effectiveByocPhaseCtx(ctx), pull, stage.deadlineAt, ctx.github);
  if (ctx.now() >= stage.deadlineAt) {
    failConflict(ctx, pull, codes.timeout, validationTimeoutNote);
    return;
  }
  if (checks.state === 'pending') return;
  if (checks.state === 'base_missing') {
    failConflict(
      ctx,
      pull,
      codes.base,
      'The pull request base branch could not be read while validating required checks.',
    );
    return;
  }
  if (checks.state === 'blocked') {
    failConflict(
      ctx,
      pull,
      codes.checksBlocked,
      'Required checks are blocked on an approval. Resolve the approval on GitHub.',
    );
    return;
  }
  if (checks.state === 'failed') {
    retryOrFail(
      ctx,
      pull,
      codes.checks,
      stage.attempts > 0
        ? 'Checks failed after automatic conflict resolution.'
        : 'Checks failed during conflict-stage revalidation.',
    );
    return;
  }

  const fresh = await ctx.github.pull(pull.number);
  if (!fresh || fresh.headSha !== pull.headSha || !checkEvidenceCurrent(fresh, checks)) return;
  if (!supportedTarget(run, fresh)) {
    failConflict(ctx, fresh, codes.targetUnsupported, unsupportedTargetNote(run, fresh));
    return;
  }
  const freshMergeability = classifyMergeability(fresh);
  if (freshMergeability === 'indeterminate') return;
  if (freshMergeability === 'conflicted') {
    retryOrFail(
      ctx,
      fresh,
      codes.failed,
      'The pull request is still conflicted after automatic resolution. Automatic resolution will retry within the limit.',
    );
    return;
  }

  store.atomic(() => {
    if (isStoppingOrTerminal(store.run(run.id))) return;
    concludeAttempt(ctx, 'resolved');
    recordByocHead(ctx, fresh);
    // Retire the stage-head fallback, not the exclusion of an explicitly reported push.
    if (questionSessionId !== undefined) store.updateSession(questionSessionId, { readMarker: ctx.now() });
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
  ctx: ByocPhaseContext,
  pull: PullInfo,
  resolver: SessionRecord,
): Promise<void> {
  const { run, store } = ctx;
  const turn = store.localTurn(resolver.id);
  if (turn === undefined) {
    store.atomic(() => retireByocSession(ctx, resolver));
    retryOrFail(ctx, pull, codes.failed, 'The conflict resolver turn record is missing.');
    return;
  }

  const activeLease = ctx.byoc.getActiveLeaseForSession(resolver.id);
  if (activeLease || ctx.byoc.listOpenQuestions(run.id).some((q) => q.sessionRowId === resolver.id)) return;

  if (turn.status === 'queued' || turn.status === 'running') {
    store.atomic(() => {
      store.updateLocalTurn(resolver.id, {
        status: 'failed',
        errorCode: 'BYOC_SESSION_INTERRUPTED',
        errorNote: interruptedResolverNote,
        endedAt: ctx.now(),
      });
      retireByocSession(ctx, resolver);
    });
    retryOrFail(ctx, pull, codes.failed, interruptedResolverNote);
    return;
  }

  if (turn.errorCode === 'AGENT_QUESTION') {
    failConflict(ctx, pull, codes.waiting, ownerDecisionNote, turn.resultSha ?? pull.headSha);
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
    store.atomic(() => {
      retireByocSession(ctx, resolver);
      store.addActivity(run.id, 'note', 'Conflict resolver session failed');
    });
    retryOrFail(ctx, pull, code, note);
    return;
  }

  const stage = stageOf(ctx);
  const resultSha = turn.resultSha;
  if (resultSha === null || resultSha === turn.baseSha) {
    recordByocValidationFailure(ctx, resolver.id, { code: 'NO_CHANGES', summary: 'Resolver made no changes' });
    store.atomic(() => retireByocSession(ctx, resolver));
    retryOrFail(ctx, pull, codes.failed, 'Resolver made no changes');
    return;
  }

  const ancestry = stage.expectedBaseSha !== null
    ? await ctx.github.compareAncestry(stage.expectedBaseSha, resultSha)
    : null;
  const baseContained = ancestry === 'ahead' || ancestry === 'identical';

  const valid = await validatePushedCompare(ctx.github, turn.baseSha, resultSha, undefined, {
    inheritedBaseSha: baseContained ? stage.expectedBaseSha : null,
  });
  if (!valid.ok) {
    const note = valid.code === 'FORBIDDEN_PATH_MODIFIED'
      ? formatForbiddenPathsNote(valid.code, valid.paths)
      : 'GitHub compare could not list all changed files for the conflict resolver push.';
    recordByocValidationFailure(ctx, resolver.id, { code: valid.code, summary: note });
    store.atomic(() => retireByocSession(ctx, resolver));
    retryOrFail(ctx, pull, codes.failed, note);
    return;
  }

  if (!baseContained) {
    const note = 'Resolved branch does not contain the target base commit.';
    recordByocValidationFailure(ctx, resolver.id, { code: codes.base, summary: note });
    store.atomic(() => retireByocSession(ctx, resolver));
    retryOrFail(ctx, pull, codes.base, note);
    return;
  }

  if (resolver.headSha !== turn.baseSha || await ctx.github.compareAncestry(turn.baseSha, resultSha) !== 'ahead') {
    failConflict(ctx, pull, codes.base, 'The resolution does not preserve the bound pull request head.');
    return;
  }
  if (pull.headSha !== turn.baseSha && pull.headSha !== resultSha) {
    failConflict(ctx, pull, codes.failed, 'The branch no longer matches the reported resolution. Recheck the branch.');
    return;
  }
  const problem = await resolutionPlanProblem(ctx.github, run, stage.expectedBaseSha, resultSha, {
    startSha: turn.baseSha, files: valid.files,
  });
  if (problem) return failConflict(ctx, pull, codes.failed, problem);

  const markers = await scanConflictMarkersFromGitHub(ctx.github, valid.files, resultSha);
  if (markers === 'present') {
    const note = 'Conflict markers are still present after resolution.';
    recordByocValidationFailure(ctx, resolver.id, { code: codes.markers, summary: note });
    store.atomic(() => retireByocSession(ctx, resolver));
    retryOrFail(ctx, pull, codes.markers, note);
    return;
  }
  if (markers === 'incomplete') {
    const note = 'Could not scan all changed files for conflict markers.';
    recordByocValidationFailure(ctx, resolver.id, { code: codes.scan, summary: note });
    store.atomic(() => retireByocSession(ctx, resolver));
    retryOrFail(ctx, pull, codes.scan, note);
    return;
  }

  store.atomic(() => {
    if (store.run(run.id)?.state !== 'resolving_conflicts') return;
    retireByocSession(ctx, resolver);
    if (pull.headSha === resultSha) recordByocHead(ctx, pull);
    store.updateConflictStage(run.id, {
      expectedHeadSha: resultSha,
      manualRecheck: true,
    });
    store.schedule(run.id, ctx.now());
  });
}

/** Enters the BYOC conflict-resolution stage once all plan pieces are ready. */
export async function enterByocConflictStage(
  ctx: ByocPhaseContext,
  pull: PullInfo,
): Promise<void> {
  const { store } = ctx;
  const run = store.run(ctx.run.id);
  if (isStoppingOrTerminal(run)) return;
  const currentRun = run as RunRecord;

  if (!supportedTarget(currentRun, pull)) {
    failConflict(ctx, pull, codes.targetUnsupported, unsupportedTargetNote(currentRun, pull));
    return;
  }

  const baseInfo = await ctx.github.branch(currentRun.defaultBranch);
  if (isStoppingOrTerminal(store.run(currentRun.id))) return;
  if (baseInfo === null) {
    failConflict(ctx, pull, codes.base, 'The pull request base branch could not be read.');
    return;
  }

  const mergeability = classifyMergeability(pull);
  const existingStage = store.conflictStage(currentRun.id);
  const canSkip = mergeability === 'clean'
    && (existingStage === undefined || (existingStage.attempts === 0 && !existingStage.manualRecheck));

  if (canSkip) {
    store.atomic(() => {
      if (isStoppingOrTerminal(store.run(currentRun.id))) return;
      store.startConflictStage(currentRun.id, pull.headSha);
      store.updateConflictStage(currentRun.id, {
        outcome: 'skipped',
        expectedBaseSha: baseInfo.sha,
        expectedHeadSha: pull.headSha,
        problemCode: null,
        manualRecheck: false,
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
    store.transition(currentRun.id, ['working', 'needs_attention'], 'resolving_conflicts', cleared);
    if (mergeability === 'indeterminate') {
      store.addActivity(currentRun.id, 'state', 'Conflict resolution checking mergeability');
    } else {
      store.schedule(currentRun.id, ctx.now());
    }
  });
}

/** Advances the BYOC `resolving_conflicts` phase via leased runner sessions. */
export async function byocConflicts(ctx: ByocPhaseContext): Promise<void> {
  const watched = await watchByocPull(ctx);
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
    if (resolverSession(ctx)) {
      await ctx.byoc.revokeRunLeases(currentRun.id, codes.timeout);
    }
    failConflict(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out.');
    return;
  }

  if (!supportedTarget(currentRun, pull)) {
    failConflict(ctx, pull, codes.targetUnsupported, unsupportedTargetNote(currentRun, pull));
    return;
  }

  const resolver = resolverSession(ctx);
  if (resolver !== undefined) {
    await handleActiveResolver(ctx, pull, resolver);
    return;
  }

  const settling = currentAttempt(ctx);
  const mergeability = classifyMergeability(pull);
  const reportedReplay = stage.manualRecheck && store.localTurnsForRun(currentRun.id).some(
    ({ passKind, errorCode, resultSha }) =>
      passKind === 'resolve_conflicts' && errorCode === 'AGENT_QUESTION' && resultSha === pull.headSha,
  );
  const question = pendingResolverQuestion(ctx, stage);
  const observedReplay = question?.resultSha === null && pull.headSha === stage.expectedHeadSha;
  if (reportedReplay || observedReplay
    || (question && (pull.headSha === question.baseSha || mergeability === 'conflicted'))) {
    return failConflict(ctx, pull, codes.waiting, ownerDecisionNote);
  }
  if (stage.manualRecheck && settling?.state === 'running' && pull.headSha !== stage.expectedHeadSha) {
    if (pull.headSha === settling.expectedHeadSha) return;
    failConflict(ctx, pull, codes.failed, 'The pull request moved after the resolver push. Recheck the branch.');
    return;
  }
  const reviewedHead = currentRun.pull?.headSha;
  if (reviewedHead && pull.headSha !== reviewedHead &&
      await ctx.github.compareAncestry(reviewedHead, pull.headSha) !== 'ahead') {
    failConflict(ctx, pull, codes.base, 'The branch no longer contains the reviewed head. Restore it before rechecking.');
    return;
  }

  const baseInfo = await ctx.github.branch(currentRun.defaultBranch);
  if (store.run(currentRun.id)?.state !== 'resolving_conflicts') return;
  if (baseInfo === null) {
    failConflict(ctx, pull, codes.base, 'The pull request base branch could not be read.');
    return;
  }

  if (ctx.now() >= stageOf(ctx).deadlineAt) {
    failConflict(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out.');
    return;
  }

  const currentStage = stageOf(ctx);
  const requestedOwnerAttempt = store.conflictAttempts(currentRun.id)
    .findLast(({ state, trigger }) => state === 'requested' && trigger === 'owner');

  if (mergeability === 'clean'
    && requestedOwnerAttempt === undefined
    && (currentStage.attempts === 0 || currentStage.manualRecheck)) {
    await validateCleanByocPull(ctx, pull, baseInfo.sha, question?.sessionRowId);
    return;
  }

  if (mergeability === 'indeterminate') return;

  if (currentStage.manualRecheck && currentStage.attempts > 0) {
    retryOrFail(
      ctx,
      pull,
      codes.failed,
      'The pull request is still conflicted after automatic resolution. Automatic resolution will retry within the limit.',
    );
    return;
  }

  if (currentStage.attempts >= currentStage.maxAttempts && requestedOwnerAttempt === undefined) {
    failConflict(
      ctx,
      pull,
      codes.failed,
      'Automatic conflict resolution attempts are exhausted. Resolve the pull request on GitHub.',
    );
    return;
  }

  const usingImplementerFallback = currentRun.merger.model === 'auto';
  const model = usingImplementerFallback ? currentRun.implementer.model : currentRun.merger.model;
  const reasoningEffort = usingImplementerFallback
    ? currentRun.implementer.reasoningEffort
    : currentRun.merger.reasoningEffort;
  const latestFailed = store.conflictAttempts(currentRun.id)
    .findLast(({ state, outcome }) => state === 'completed' && outcome === 'failed');
  const failureGuidance = workspaceConflictGuidance(latestFailed?.problemCode ?? null);

  // Conflict resolution uses the implementer's lease and its exact pinned loadout.
  let pin: InstructionPin;
  try {
    pin = ctx.instructionPin(currentRun.id, 'resolver');
  } catch (error) {
    if (!(error instanceof InvalidInstructionPin)) throw error;
    failConflict(ctx, pull, error.attentionCode, error.note);
    return;
  }
  // The runner prepares a --no-commit merge. Git leaves no MERGE_HEAD for an integrated base.
  const ancestry = await ctx.github.compareAncestry(baseInfo.sha, pull.headSha);
  if (ctx.now() >= currentStage.deadlineAt) {
    failConflict(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out.');
    return;
  }
  if (ancestry === null) {
    failConflict(ctx, pull, codes.base, 'Cannot verify the base and pull request commits. Recheck the branch.');
    return;
  }
  if (ancestry === 'ahead' || ancestry === 'identical') {
    const code = latestFailed?.problemCode;
    failConflict(ctx, pull, code === codes.checks || code === codes.markers ? code : codes.failed,
      'The head already contains the base. No prepared merge is possible. Correct the branch and recheck.');
    return;
  }
  const rendered = renderByocInstruction({
    pass: 'resolve_conflicts',
    pullNumber: pull.number,
    baseBranch: currentRun.defaultBranch,
    workspacePath: null,
    planDirectory: documentPaths(currentRun.parentIssueNumber).directory,
    baseSha: baseInfo.sha,
    headSha: pull.headSha,
    conflictedFiles: [],
    attempt: currentStage.attempts + 1,
    maxAttempts: currentStage.maxAttempts,
    approvedIntent: resolverIntent(store.revisions(currentRun.id)),
    failureGuidance,
    ownerGuidance: requestedOwnerAttempt?.guidance ?? null,
    customInstructions: currentRun.customInstructions,
  }, pin, []);

  if (!rendered.ok) {
    failConflict(ctx, pull, codes.failed, 'Conflict resolution instructions exceed the size limit.');
    return;
  }

  const branchName = pull.headRef || byocBranchName(currentRun.parentIssueNumber, currentRun.id);
  const launched = store.atomic(() => {
    const latest = store.run(currentRun.id);
    if (!latest || latest.state !== 'resolving_conflicts' || !latest.runnerId) return null;
    const latestStage = stageOf(ctx);
    const ownerReq = store.conflictAttempts(currentRun.id)
      .findLast(({ state, trigger }) => state === 'requested' && trigger === 'owner');
    if (ownerReq) {
      store.updateConflictAttempt(currentRun.id, ownerReq.attempt, {
        state: 'running',
        expectedBaseSha: baseInfo.sha,
        expectedHeadSha: pull.headSha,
      });
    } else {
      const attempt = store.addConflictAttempt({
        runId: currentRun.id,
        trigger: 'automatic',
        guidance: null,
        mergerModel: model,
        expectedBaseSha: baseInfo.sha,
        expectedHeadSha: pull.headSha,
      });
      store.updateConflictAttempt(currentRun.id, attempt.attempt, { state: 'running' });
    }
    store.updateConflictStage(currentRun.id, {
      attempts: latestStage.attempts + 1,
      expectedBaseSha: baseInfo.sha,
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
    const created = store.addSession({
      runId: currentRun.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'byoc',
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
      promptSummary: `Resolve merge conflicts with ${currentRun.defaultBranch} for PR #${pull.number}`,
    });
    return { session: created, run: latest };
  });

  if (launched === null) return;

  ctx.byoc.enqueueLease({
    runId: launched.run.id,
    sessionRowId: launched.session.id,
    runnerId: launched.run.runnerId as string,
    role: 'implementer',
    passKind: 'resolve_conflicts',
    offer: {
      repoUrl: ctx.remoteUrl,
      defaultBranch: launched.run.defaultBranch,
      branchName,
      baseSha: baseInfo.sha,
      expectedHeadSha: pull.headSha,
      headMustExist: true,
      model,
      reasoningEffort: reasoningEffort ?? '',
      instructions: '',
      prompt: rendered.text,
      loadoutDigest: pin.digest,
      author: ctx.author,
      commitMessage: conflictCommitMessage(launched.run, pull),
      pushBranch: true,
      timeoutSecs: ctx.timeoutSecs ?? BYOC_LEASE_TIMEOUT_SECS,
    },
  });
}
