import { classifyChecks, gatedRunsFor, heldRunsFor, runningRunsFor } from '../checks.js';
import { renderLocalInstruction } from '../factory-managed/instructions.js';
import { classifyMergeability } from '../github/mergeability.js';
import { documentPaths } from '../github-managed/documents.js';
import { conflictFailureGuidance } from '../github-managed/instructions.js';
import { approveHeldRuns } from '../pull-checks.js';
import { isTerminal } from '../states.js';
import type {
  ConflictStageRecord,
  PullInfo,
  RunRecord,
  SessionRecord,
} from '../types.js';
import {
  appendByocToolGuidance,
  BYOC_LEASE_TIMEOUT_SECS,
  byocBranchName,
  clipNote,
  effectiveByocPhaseCtx,
  formatForbiddenPathsNote,
  recordByocHead,
  recordByocValidationFailure,
  retireByocSession,
  type ByocPhaseContext,
} from './context.js';
import { scanConflictMarkersFromGitHub, validatePushedCompare } from './github-validator.js';
import { watchByocPull } from './watch.js';

const codes = {
  targetUnsupported: 'CONFLICT_TARGET_UNSUPPORTED',
  timeout: 'CONFLICT_RESOLUTION_TIMEOUT',
  failed: 'CONFLICT_RESOLUTION_FAILED',
  base: 'CONFLICT_BASE_NOT_CONTAINED',
  markers: 'CONFLICT_MARKERS_PRESENT',
  scan: 'CONFLICT_MARKER_SCAN_INCOMPLETE',
  checks: 'CONFLICT_CHECKS_FAILED',
  checksBlocked: 'CONFLICT_CHECKS_BLOCKED',
} as const;

const cleared = { attentionCode: null, attentionNote: null } as const;
const interruptedResolverNote = 'The BYOC conflict resolution session was interrupted before completion.';
const validationTimeoutNote = 'Automatic conflict resolution timed out before validation completed.';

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
}

function retryOrFail(
  ctx: ByocPhaseContext,
  pull: PullInfo,
  code: string,
  note: string,
): void {
  const stage = stageOf(ctx);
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

async function checksReady(ctx: ByocPhaseContext, pull: PullInfo): Promise<CheckValidation> {
  const stage = stageOf(ctx);
  const runs = await ctx.github.workflowRuns(pull.headSha);
  const held = heldRunsFor(runs, pull.headSha);
  const gated = gatedRunsFor(runs, pull.headSha);
  const approval = await approveHeldRuns(
    effectiveByocPhaseCtx(ctx),
    null,
    pull,
    held,
    gated,
    () => ctx.now() < stage.deadlineAt,
  );
  if (approval.gate !== null) return { state: 'blocked', testMerge: null };
  if (approval.pending) return { state: 'pending', testMerge: null };

  const checkRuns = await ctx.github.checkRuns(pull.headSha);
  const statuses = await ctx.github.statuses(pull.headSha);
  const runningRuns = runningRunsFor(runs, pull.headSha).length;
  const checks = classifyChecks({
    checkRuns,
    statuses,
    heldRuns: 0,
    gatedRuns: 0,
    runningRuns,
  });
  if (checks.state === 'failed') return { state: 'failed', testMerge: null };

  const branch = await ctx.github.branch(pull.baseRef);
  if (branch === null) return { state: 'base_missing', testMerge: null };

  const required = branch.requiredChecks ?? [];
  if (!requiredChecksPassed(required, checkRuns, statuses)
    && pull.mergeCommitSha !== undefined
    && pull.mergeCommitSha !== null
    && pull.baseSha !== undefined) {
    const mergeHead = pull.mergeCommitSha;
    const headAncestry = await ctx.github.compareAncestry(pull.headSha, mergeHead);
    const baseAncestry = await ctx.github.compareAncestry(pull.baseSha, mergeHead);
    if ((headAncestry === 'ahead' || headAncestry === 'identical')
      && (baseAncestry === 'ahead' || baseAncestry === 'identical')) {
      const mergeCheckRuns = await ctx.github.checkRuns(mergeHead);
      const mergeStatuses = await ctx.github.statuses(mergeHead);
      const mergeRuns = await ctx.github.workflowRuns(mergeHead);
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

async function validateCleanByocPull(
  ctx: ByocPhaseContext,
  pull: PullInfo,
  baseSha: string,
): Promise<void> {
  const { run, store } = ctx;
  const stage = stageOf(ctx);
  const expectedBaseSha = stage.expectedBaseSha ?? baseSha;

  if (stage.attempts > 0) {
    const ancestry = await ctx.github.compareAncestry(expectedBaseSha, pull.headSha);
    if (ancestry !== 'ahead' && ancestry !== 'identical') {
      retryOrFail(ctx, pull, codes.base, 'Resolved branch does not contain the target base commit.');
      return;
    }
  }

  const listing = await ctx.github.pullFiles(pull.number);
  if (!listing.complete) {
    retryOrFail(ctx, pull, codes.scan, 'Could not scan all pull request files for conflict markers.');
    return;
  }
  const markers = await scanConflictMarkersFromGitHub(ctx.github, listing.files, pull.headSha);
  if (markers === 'present') {
    retryOrFail(ctx, pull, codes.markers, 'Conflict resolution left unresolved conflict markers.');
    return;
  }
  if (markers === 'incomplete') {
    retryOrFail(ctx, pull, codes.scan, 'Could not scan all pull request files for conflict markers.');
    return;
  }

  const checks = await checksReady(ctx, pull);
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

  if (turn.status === 'queued' || turn.status === 'running') {
    if (activeLease !== null) return;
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

  const valid = await validatePushedCompare(ctx.github, turn.baseSha, resultSha);
  if (!valid.ok) {
    const note = valid.code === 'FORBIDDEN_PATH_MODIFIED'
      ? formatForbiddenPathsNote(valid.code, valid.paths)
      : 'GitHub compare could not list all changed files for the conflict resolver push.';
    recordByocValidationFailure(ctx, resolver.id, { code: valid.code, summary: note });
    store.atomic(() => retireByocSession(ctx, resolver));
    retryOrFail(ctx, pull, codes.failed, note);
    return;
  }

  const ancestry = stage.expectedBaseSha !== null
    ? await ctx.github.compareAncestry(stage.expectedBaseSha, resultSha)
    : null;
  if (ancestry !== 'ahead' && ancestry !== 'identical') {
    const note = 'Resolved branch does not contain the target base commit.';
    recordByocValidationFailure(ctx, resolver.id, { code: codes.base, summary: note });
    store.atomic(() => retireByocSession(ctx, resolver));
    retryOrFail(ctx, pull, codes.base, note);
    return;
  }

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
    recordByocHead(ctx, { ...pull, headSha: resultSha });
    store.updateConflictStage(run.id, {
      expectedHeadSha: resultSha,
      manualRecheck: true,
    });
    store.schedule(run.id, ctx.now());
  });
}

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

  const mergeability = classifyMergeability(pull);
  const currentStage = stageOf(ctx);
  const requestedOwnerAttempt = store.conflictAttempts(currentRun.id)
    .findLast(({ state, trigger }) => state === 'requested' && trigger === 'owner');

  if (mergeability === 'clean'
    && requestedOwnerAttempt === undefined
    && (currentStage.attempts === 0 || currentStage.manualRecheck)) {
    await validateCleanByocPull(ctx, pull, baseInfo.sha);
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
  const failureGuidance = conflictFailureGuidance(latestFailed?.problemCode ?? null)?.guidance ?? null;

  const rendered = renderLocalInstruction({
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
    failureGuidance,
    ownerGuidance: requestedOwnerAttempt?.guidance ?? null,
    customInstructions: currentRun.customInstructions,
  });

  if (!rendered.ok) {
    failConflict(ctx, pull, codes.failed, 'Conflict resolution instructions exceed the size limit.');
    return;
  }

  const branchName = pull.headRef || byocBranchName(currentRun.parentIssueNumber, currentRun.id);
  const byocMergePrompt = [
    rendered.text,
    '',
    `## BYOC Conflict Resolution Step`,
    `- Merge \`origin/${currentRun.defaultBranch}\` (commit \`${baseInfo.sha}\`) into \`${branchName}\` inside the container workspace, resolve all conflicts, verify no conflict markers remain, and leave the resolved repository ready for the runner to commit and push.`,
  ].join('\n');

  // Preflight Ruling 4: resolve_conflicts enqueues a BYOC lease with role 'implementer' and the implementer's pinned loadout digest.
  const loadoutDigest = ctx.loadoutDigest(currentRun.id, 'implementer');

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
      prompt: appendByocToolGuidance(byocMergePrompt, 'implementer'),
      loadoutDigest,
      author: ctx.author,
      commitMessage: conflictCommitMessage(launched.run, pull),
      pushBranch: true,
      timeoutSecs: ctx.timeoutSecs ?? BYOC_LEASE_TIMEOUT_SECS,
    },
  });
}
