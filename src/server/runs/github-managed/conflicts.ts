import type { Phase, PhaseContext } from '../phase.js';
import { classifyChecks, gatedRunsFor, heldRunsFor, runningRunsFor } from '../checks.js';
import { documentPaths } from './documents.js';
import { classifyMergeability } from '../github/mergeability.js';
import { approveHeldRuns, holdVisualEvidence, visualEvidenceProblem } from '../pull-checks.js';
import type { ConflictStageRecord, PullInfo, SessionRecord } from '../types.js';
import { progressOf, runningSession } from './copilot-sessions.js';
import { conflictFailureGuidance, renderGitHubInstruction } from './instructions.js';
import { mention, retire } from './mentions.js';
import { recordHead, watchPull } from './pull.js';
import { recordConflictAttempt } from '../../telemetry/domain.js';

const codes = {
  unavailable: 'CONFLICT_RESOLUTION_UNAVAILABLE',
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
const marker = /^(?:<{7,}|\|{7,}|>{7,})(?:[ \t][^\r\n]*)?\r?$/m;
const resolverPrefix = 'mention:resolve-conflicts:';
type Validation = 'pending' | 'settled';
type MarkerScan = 'clean' | 'present' | 'incomplete' | 'pending' | 'expired';
const markerScanBatch = 25;
const markerScanLimit = 100;
const markerScans = new Map<string, {
  files: readonly { path: string; previousPath: string | null }[]; next: number; clean: boolean;
}>();

async function visualReady(ctx: PhaseContext, pull: PullInfo): Promise<boolean> {
  const problem = await visualEvidenceProblem(ctx, pull);
  if (problem === null) return true;
  ctx.store.updateConflictStage(ctx.run.id, { outcome: 'failed', problemCode: 'VISUAL_EVIDENCE_INVALID' });
  holdVisualEvidence(ctx, problem);
  return false;
}

function stageOf(ctx: PhaseContext): ConflictStageRecord {
  return ctx.store.conflictStage(ctx.run.id) as ConflictStageRecord;
}

function currentAttempt(ctx: PhaseContext) {
  return ctx.store.conflictAttempts(ctx.run.id).findLast(({ state }) => state !== 'completed');
}

function concludeAttempt(ctx: PhaseContext, outcome: 'resolved' | 'failed', problemCode: string | null = null,
  problemNote: string | null = null): void {
  const attempt = currentAttempt(ctx);
  if (!attempt) return;
  ctx.store.updateConflictAttempt(ctx.run.id, attempt.attempt, {
    state: 'completed', outcome, problemCode, problemNote,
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

function fail(ctx: PhaseContext, pull: PullInfo, code: string, note: string, observedFailure = false): void {
  ctx.store.atomic(() => {
    concludeAttempt(ctx, 'failed', code, note);
    const resolver = ctx.store.activeSession(ctx.run.id, 'resolver', null);
    if (resolver) retire(ctx, resolver, observedFailure ? 'failure' : undefined);
    const stage = ctx.store.startConflictStage(ctx.run.id, pull.headSha);
    ctx.store.updateConflictStage(ctx.run.id, {
      outcome: 'failed', problemCode: code, expectedHeadSha: stage.attempts > 0 ? stage.expectedHeadSha : pull.headSha,
    });
    ctx.store.transition(ctx.run.id, ['working', 'needs_attention', 'resolving_conflicts'], 'needs_attention',
      { attentionCode: code, attentionNote: note });
    ctx.store.addActivity(ctx.run.id, 'note', note);
  });
}

function resolverSession(ctx: PhaseContext): SessionRecord | undefined {
  return ctx.store.activeSession(ctx.run.id, 'resolver', null);
}

function subject(ctx: PhaseContext, pull: PullInfo, stage: ConflictStageRecord): string {
  const attempt = currentAttempt(ctx);
  const relaunch = attempt?.trigger === 'owner' ? `:relaunch-${attempt.attempt}` : '';
  return `${resolverPrefix}${pull.number}:${stage.attempts}${relaunch}:${stage.expectedBaseSha as string}:${stage.expectedHeadSha}`;
}

function supportedTarget(ctx: PhaseContext, pull: PullInfo): boolean {
  return pull.baseRef === ctx.run.defaultBranch && pull.headRepoId === ctx.run.providerRepoId;
}

function unsupportedTargetNote(ctx: PhaseContext, pull: PullInfo): string {
  return pull.baseRef !== ctx.run.defaultBranch
    ? `The pull request targets ${pull.baseRef}, not the repository's default branch.`
    : 'The pull request head is not on the run repository.';
}

function resolverHeads(ctx: PhaseContext, stage: ConflictStageRecord, resolver: SessionRecord | undefined): string[] {
  const reviewed = ctx.run.pull?.headSha ?? null;
  const original = ctx.store.sessions(ctx.run.id)
    .find(({ role, headSha }) => role === 'resolver' && headSha !== null)?.headSha ?? null;
  const current = resolver?.headSha ?? (stage.attempts > 0 ? stage.expectedHeadSha : null);
  return [...new Set([reviewed, original, current].filter((head): head is string => head !== null))];
}

function providerEnded(row: SessionRecord): boolean {
  return row.providerState !== null &&
    !['queued', 'in_progress', 'waiting_for_user'].includes(row.providerState);
}

function prepareAttempt(ctx: PhaseContext, pull: PullInfo, stage: ConflictStageRecord, baseSha: string): void {
  ctx.store.atomic(() => {
    const requested = ctx.store.conflictAttempts(ctx.run.id).findLast(({ state, trigger }) =>
      state === 'requested' && trigger === 'owner');
    if (requested) {
      ctx.store.updateConflictAttempt(ctx.run.id, requested.attempt, {
        state: 'running', expectedBaseSha: baseSha,
        expectedHeadSha: stage.attempts === 0 ? pull.headSha : stage.expectedHeadSha,
      });
    } else {
      const attempt = ctx.store.addConflictAttempt({
        runId: ctx.run.id, trigger: 'automatic', guidance: null, mergerModel: ctx.run.merger.model,
        expectedBaseSha: baseSha, expectedHeadSha: stage.attempts === 0 ? pull.headSha : stage.expectedHeadSha,
      });
      ctx.store.updateConflictAttempt(ctx.run.id, attempt.attempt, { state: 'running' });
    }
    ctx.store.updateConflictStage(ctx.run.id, {
      attempts: stage.attempts + 1, expectedBaseSha: baseSha,
      expectedHeadSha: stage.attempts === 0 ? pull.headSha : stage.expectedHeadSha,
      testMergeBaseSha: null, testMergeSha: null, problemCode: null,
    });
    if (stage.attempts === 0) {
      ctx.store.addActivity(ctx.run.id, 'state', 'Conflict resolution running');
      ctx.store.transition(ctx.run.id, ['working', 'needs_attention'], 'resolving_conflicts',
        { attentionCode: null, attentionNote: null });
    } else {
      ctx.store.addActivity(ctx.run.id, 'note', `Conflict resolution retry ${stage.attempts + 1} of ${stage.maxAttempts}`);
    }
  });
}

function retryOrFail(ctx: PhaseContext, pull: PullInfo, code: string, note: string, preserveBase = false): Validation {
  const stage = stageOf(ctx);
  if (currentAttempt(ctx)?.trigger === 'owner') {
    fail(ctx, pull, code, note);
    return 'settled';
  }
  if (stage.attempts >= stage.maxAttempts) {
    fail(ctx, pull, code, note);
    return 'settled';
  }
  concludeAttempt(ctx, 'failed', code, note);
  if (stage.attempts === 0 && stage.manualRecheck) {
    ctx.store.updateConflictStage(ctx.run.id, {
      attempts: 1, expectedHeadSha: pull.headSha, testMergeBaseSha: null, testMergeSha: null,
      problemCode: null, manualRecheck: false,
    });
    return 'settled';
  }
  ctx.store.updateConflictStage(ctx.run.id, {
    ...(preserveBase ? {} : { expectedBaseSha: null }), testMergeBaseSha: null, testMergeSha: null,
    problemCode: null, manualRecheck: false,
  });
  return 'settled';
}

async function readBaseSha(ctx: PhaseContext): Promise<string | null> {
  return (await ctx.ports.github.branch(ctx.run.defaultBranch))?.sha ?? null;
}

function markerScanKey(ctx: PhaseContext, pull: PullInfo): string {
  return `${ctx.run.id}:${pull.headSha}`;
}

function forgetMarkerScan(ctx: PhaseContext, pull: PullInfo): void {
  markerScans.delete(markerScanKey(ctx, pull));
}

async function scanMarkers(ctx: PhaseContext, pull: PullInfo, deadlineAt: number): Promise<MarkerScan> {
  const key = markerScanKey(ctx, pull);
  let progress = markerScans.get(key);
  if (progress?.clean === true) return 'clean';
  if (progress === undefined) {
    if (markerScans.size >= markerScanLimit) markerScans.delete(markerScans.keys().next().value as string);
    const listing = await ctx.ports.github.pullFiles(pull.number);
    if (ctx.now() >= deadlineAt) return 'expired';
    if (!listing.complete) return 'incomplete';
    progress = { files: listing.files, next: 0, clean: false };
    markerScans.set(key, progress);
  }
  const end = Math.min(progress.next + markerScanBatch, progress.files.length);
  for (; progress.next < end; progress.next += 1) {
    if (ctx.now() >= deadlineAt) return 'expired';
    const file = progress.files[progress.next] as { path: string };
    const scan = await ctx.ports.github.fileForScan(file.path, pull.headSha);
    if (ctx.now() >= deadlineAt) return 'expired';
    if (scan.status === 'unavailable') {
      forgetMarkerScan(ctx, pull);
      return 'incomplete';
    }
    if (scan.status === 'text' && marker.test(scan.text)) {
      forgetMarkerScan(ctx, pull);
      return 'present';
    }
  }
  if (progress.next < progress.files.length) return 'pending';
  progress.clean = true;
  progress.files = [];
  return 'clean';
}

type CheckValidation = {
  state: 'passed' | 'pending' | 'failed' | 'blocked' | 'base_missing';
  testMerge: { sha: string; headSha: string; baseSha: string } | null;
};

function checkEvidenceCurrent(pull: PullInfo, checks: CheckValidation): boolean {
  return checks.testMerge === null ||
    (pull.headSha === checks.testMerge.headSha && pull.baseSha === checks.testMerge.baseSha &&
      pull.mergeCommitSha === checks.testMerge.sha);
}

function requiredChecksPassed(required: readonly { context: string; appId: number | null }[],
  checkRuns: readonly { name: string; status: string; conclusion: string | null; appId?: number | null }[],
  statuses: readonly { context: string; state: string }[]): boolean {
  const passedChecks = checkRuns.filter(({ status, conclusion }) =>
    status === 'completed' && ['success', 'neutral', 'skipped'].includes(conclusion ?? ''));
  const passedStatuses = new Set(statuses.filter(({ state }) => state === 'success').map(({ context }) => context));
  return required.every(({ context, appId }) => appId === null
    ? passedChecks.some(({ name }) => name === context) || passedStatuses.has(context)
    : passedChecks.some((check) => check.name === context && check.appId === appId));
}

function hasUncoveredPending(required: readonly { context: string; appId: number | null }[],
  checkRuns: readonly { name: string; status: string; appId?: number | null }[],
  statuses: readonly { context: string; state: string }[],
  allCheckRuns: readonly { name: string; status: string; conclusion: string | null; appId?: number | null }[],
  allStatuses: readonly { context: string; state: string }[]): boolean {
  const pendingRequired = (context: string, appId: number | null | undefined, status = false) =>
    required.some((check) => check.context === context &&
      (status ? check.appId === null : check.appId === null || check.appId === appId) &&
      requiredChecksPassed([check], allCheckRuns, allStatuses));
  return checkRuns.some((check) => check.status !== 'completed' &&
      !pendingRequired(check.name, check.appId)) ||
    statuses.some((status) => status.state === 'pending' && !pendingRequired(status.context, undefined, true));
}

async function checksReady(ctx: PhaseContext, pull: PullInfo): Promise<CheckValidation> {
  const stage = stageOf(ctx);
  const runs = await ctx.ports.github.workflowRuns(pull.headSha);
  const held = heldRunsFor(runs, pull.headSha);
  const gated = gatedRunsFor(runs, pull.headSha);
  const approval = await approveHeldRuns(ctx, null, pull, held, gated, () => ctx.now() < stage.deadlineAt);
  if (approval.gate !== null) return { state: 'blocked', testMerge: null };
  if (approval.pending) return { state: 'pending', testMerge: null };
  const checkRuns = await ctx.ports.github.checkRuns(pull.headSha);
  const statuses = await ctx.ports.github.statuses(pull.headSha);
  const runningRuns = runningRunsFor(runs, pull.headSha).length;
  const checks = classifyChecks({
    checkRuns, statuses,
    heldRuns: 0,
    gatedRuns: 0,
    runningRuns,
  });
  if (checks.state === 'failed') return { state: 'failed', testMerge: null };
  if (checks.state === 'awaiting_approval') return { state: 'blocked', testMerge: null };
  const branch = await ctx.ports.github.branch(pull.baseRef);
  if (branch === null) return { state: 'base_missing', testMerge: null };
  const required = branch.requiredChecks ?? [];
  if (!requiredChecksPassed(required, checkRuns, statuses) &&
    pull.mergeCommitSha !== undefined && pull.mergeCommitSha !== null && pull.baseSha !== undefined) {
    const mergeHead = pull.mergeCommitSha;
    const headAncestry = await ctx.ports.github.compareAncestry(pull.headSha, mergeHead);
    const baseAncestry = await ctx.ports.github.compareAncestry(pull.baseSha, mergeHead);
    if ((headAncestry === 'ahead' || headAncestry === 'identical') &&
      (baseAncestry === 'ahead' || baseAncestry === 'identical')) {
      const mergeCheckRuns = await ctx.ports.github.checkRuns(mergeHead);
      const mergeStatuses = await ctx.ports.github.statuses(mergeHead);
      const mergeRuns = await ctx.ports.github.workflowRuns(mergeHead);
      const mergeChecks = classifyChecks({
        checkRuns: mergeCheckRuns, statuses: mergeStatuses,
        heldRuns: heldRunsFor(mergeRuns, mergeHead).length,
        gatedRuns: gatedRunsFor(mergeRuns, mergeHead).length,
        runningRuns: runningRunsFor(mergeRuns, mergeHead).length,
      });
      if (mergeChecks.state === 'failed') return { state: 'failed', testMerge: null };
      if (mergeChecks.state === 'awaiting_approval') return { state: 'blocked', testMerge: null };
      const allCheckRuns = [...checkRuns, ...mergeCheckRuns];
      const allStatuses = [...statuses, ...mergeStatuses];
      if (mergeChecks.state !== 'pending' &&
        requiredChecksPassed(required, allCheckRuns, allStatuses) &&
        runningRuns === 0 &&
        !hasUncoveredPending(required, checkRuns, statuses, allCheckRuns, allStatuses) &&
        !hasUncoveredPending(required, mergeCheckRuns, mergeStatuses, allCheckRuns, allStatuses)) {
        return {
          state: 'passed',
          testMerge: { sha: mergeHead, headSha: pull.headSha, baseSha: pull.baseSha },
        };
      }
    }
  }
  if (checks.state === 'pending') return { state: 'pending', testMerge: null };
  if (!requiredChecksPassed(required, checkRuns, statuses)) return { state: 'pending', testMerge: null };
  return { state: 'passed', testMerge: null };
}

async function validateClean(ctx: PhaseContext, pull: PullInfo): Promise<Validation> {
  const { run, store } = ctx;
  const stage = stageOf(ctx);
  if (ctx.now() >= stage.deadlineAt) {
    fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
    return 'settled';
  }
  for (const expectedHead of resolverHeads(ctx, stage, undefined)) {
    const ancestry = await ctx.ports.github.compareAncestry(expectedHead, pull.headSha);
    if (ancestry !== 'ahead' && ancestry !== 'identical') {
      return retryOrFail(ctx, pull, codes.base,
        'The revalidated pull request does not preserve the reviewed pull-request heads.');
    }
  }
  const expectedBaseSha = stage.expectedBaseSha ?? (await ctx.ports.github.branch(pull.baseRef))?.sha ?? null;
  if (stage.expectedBaseSha === null && expectedBaseSha !== null) {
    store.updateConflictStage(run.id, { expectedBaseSha });
  }
  const checks = await checksReady(ctx, pull);
  if (ctx.now() >= stage.deadlineAt) {
    fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
    return 'settled';
  }
  if (checks.state === 'pending') return 'pending';
  if (checks.state === 'base_missing') {
    fail(ctx, pull, codes.base, 'The pull request base branch could not be read while validating required checks.');
    return 'settled';
  }
  if (checks.state === 'blocked') {
    fail(ctx, pull, codes.checksBlocked, 'Required checks are blocked on an approval. Resolve the approval on GitHub.');
    return 'settled';
  }
  if (checks.state === 'failed') {
    return retryOrFail(ctx, pull, codes.checks, 'Checks failed during conflict-stage revalidation.');
  }
  const markers = await scanMarkers(ctx, pull, stage.deadlineAt);
  if (markers === 'expired') {
    fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
    return 'settled';
  }
  if (ctx.now() >= stage.deadlineAt) {
    fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
    return 'settled';
  }
  if (markers === 'incomplete') {
    fail(ctx, pull, codes.scan, 'Conflict-marker validation was incomplete. Verify every changed file on GitHub.');
    return 'settled';
  }
  if (markers === 'present') {
    return retryOrFail(ctx, pull, codes.markers, 'Conflict resolution left unresolved conflict markers.');
  }
  if (markers === 'pending') return 'pending';
  const fresh = await ctx.ports.github.pull(pull.number);
  if (ctx.now() >= stage.deadlineAt) {
    fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
    return 'settled';
  }
  if (!fresh || fresh.headSha !== pull.headSha) return 'pending';
  if (!checkEvidenceCurrent(fresh, checks)) return 'pending';
  const mergeability = classifyMergeability(fresh);
  if (mergeability === 'indeterminate') return 'pending';
  if (mergeability === 'conflicted') {
    return retryOrFail(ctx, fresh, codes.failed,
      'The pull request is still conflicted during revalidation. Automatic resolution will retry within the limit.');
  }
  if (!(await visualReady(ctx, fresh))) return 'settled';
  store.atomic(() => {
    concludeAttempt(ctx, 'resolved');
    recordHead(ctx, fresh);
    store.updateConflictStage(run.id, {
      outcome: stage.attempts === 0 ? 'skipped' : 'resolved',
      expectedBaseSha, expectedHeadSha: fresh.headSha,
      testMergeBaseSha: checks.testMerge?.baseSha ?? null, testMergeSha: checks.testMerge?.sha ?? null,
      problemCode: null, manualRecheck: false,
    });
    store.transition(run.id, ['working', 'needs_attention', 'resolving_conflicts'], 'ready_for_review',
      { attentionCode: null, attentionNote: null });
    store.addActivity(run.id, 'note', 'Conflict validation refreshed');
  });
  return 'settled';
}

async function validateResolved(ctx: PhaseContext, pull: PullInfo, resolver: SessionRecord | undefined): Promise<Validation> {
  const { run, store } = ctx;
  const stage = stageOf(ctx);
  if (ctx.now() >= stage.deadlineAt) {
    fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
    return 'settled';
  }
  if (!supportedTarget(ctx, pull)) {
    fail(ctx, pull, codes.targetUnsupported, unsupportedTargetNote(ctx, pull));
    return 'settled';
  }
  for (const expectedHead of resolverHeads(ctx, stage, resolver)) {
    const ancestry = await ctx.ports.github.compareAncestry(expectedHead, pull.headSha);
    if (ancestry !== 'ahead' && ancestry !== 'identical') {
      return retryOrFail(ctx, pull, codes.base,
        'The resolved pull request does not preserve the reviewed pull-request heads.');
    }
  }
  if (stage.expectedBaseSha === null) {
    return retryOrFail(ctx, pull, codes.base, 'The expected default-branch commit is missing for validation.');
  }
  const ancestry = await ctx.ports.github.compareAncestry(stage.expectedBaseSha as string, pull.headSha);
  if (ancestry !== 'ahead' && ancestry !== 'identical') {
    return retryOrFail(ctx, pull, codes.base, 'The resolved pull request does not contain the expected default-branch commit.');
  }
  const checks = await checksReady(ctx, pull);
  if (ctx.now() >= stage.deadlineAt) {
    fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
    return 'settled';
  }
  if (checks.state === 'pending') return 'pending';
  if (checks.state === 'base_missing') {
    fail(ctx, pull, codes.base, 'The pull request base branch could not be read while validating required checks.');
    return 'settled';
  }
  if (checks.state === 'blocked') {
    fail(ctx, pull, codes.checksBlocked, 'Required checks are blocked on an approval. Resolve the approval on GitHub.');
    return 'settled';
  }
  if (checks.state === 'failed') {
    return retryOrFail(ctx, pull, codes.checks, 'Checks failed after automatic conflict resolution.');
  }
  const markers = await scanMarkers(ctx, pull, stage.deadlineAt);
  if (markers === 'expired') {
    fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
    return 'settled';
  }
  if (ctx.now() >= stage.deadlineAt) {
    fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
    return 'settled';
  }
  if (markers === 'incomplete') {
    fail(ctx, pull, codes.scan, 'Conflict-marker validation was incomplete. Verify every changed file on GitHub.');
    return 'settled';
  }
  if (markers === 'present') {
    return retryOrFail(ctx, pull, codes.markers, 'Conflict resolution left unresolved conflict markers.');
  }
  if (markers === 'pending') return 'pending';
  const fresh = await ctx.ports.github.pull(pull.number);
  if (ctx.now() >= stage.deadlineAt) {
    fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
    return 'settled';
  }
  if (!fresh || fresh.headSha !== pull.headSha) return 'pending';
  if (!checkEvidenceCurrent(fresh, checks)) return 'pending';
  if (!supportedTarget(ctx, fresh)) {
    fail(ctx, fresh, codes.targetUnsupported, unsupportedTargetNote(ctx, fresh));
    return 'settled';
  }
  const mergeability = classifyMergeability(fresh);
  if (mergeability === 'indeterminate') return 'pending';
  if (mergeability === 'conflicted') {
    return retryOrFail(ctx, fresh, codes.failed,
      'The pull request is still conflicted after automatic resolution. Automatic resolution will retry within the limit.');
  }
  if (!(await visualReady(ctx, fresh))) return 'settled';
  store.atomic(() => {
    concludeAttempt(ctx, 'resolved');
    recordHead(ctx, fresh);
    store.updateConflictStage(run.id, {
      outcome: 'resolved', expectedHeadSha: fresh.headSha,
      testMergeBaseSha: checks.testMerge?.baseSha ?? null, testMergeSha: checks.testMerge?.sha ?? null,
      problemCode: null, manualRecheck: false,
    });
    store.transition(run.id, ['working', 'needs_attention', 'resolving_conflicts'], 'ready_for_review',
      { attentionCode: null, attentionNote: null });
    store.addActivity(run.id, 'note', 'Merge conflicts resolved and validated');
  });
  return 'settled';
}

async function requestResolution(ctx: PhaseContext, pull: PullInfo, baseSha: string): Promise<void> {
  const { run } = ctx;
  let stage = stageOf(ctx);
  if (stage.expectedBaseSha === null || stage.attempts === 0) {
    if (stage.attempts >= stage.maxAttempts) {
      return fail(ctx, pull, codes.failed, 'Automatic conflict resolution attempts are exhausted. Resolve the pull request on GitHub.');
    }
    prepareAttempt(ctx, pull, stage, baseSha);
    stage = stageOf(ctx);
  }
  if (ctx.now() >= stage.deadlineAt) {
    return fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out.');
  }
  const oldSubject = subject(ctx, pull, stage);
  const reserved = ctx.store.activeSession(ctx.run.id, 'resolver', null)?.pendingTurnId === oldSubject;
  if (!reserved && !ctx.effects.attempted(ctx, 'post_comment', oldSubject) &&
    await runningSession(ctx, pull) === null) {
    const live = await ctx.ports.github.pull(pull.number);
    const liveBase = await readBaseSha(ctx);
    if (live?.state !== 'open') {
      return fail(ctx, pull, 'PULL_CLOSED', 'The pull request is no longer open.');
    }
    if (!supportedTarget(ctx, live)) {
      return fail(ctx, live, codes.targetUnsupported, unsupportedTargetNote(ctx, live));
    }
    if (liveBase === null) {
      return fail(ctx, live, codes.base, `The default branch ${run.defaultBranch} could not be read.`);
    }
    ctx.store.updateConflictStage(run.id, {
      expectedBaseSha: liveBase, expectedHeadSha: live.headSha,
    });
    const attempt = currentAttempt(ctx);
    if (attempt) {
      ctx.store.updateConflictAttempt(run.id, attempt.attempt, {
        expectedBaseSha: liveBase, expectedHeadSha: live.headSha,
      });
    }
    pull = live;
    stage = stageOf(ctx);
  }
  if (ctx.now() >= stage.deadlineAt) {
    return fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out.');
  }
  const attemptPull = { ...pull, headSha: stage.expectedHeadSha };
  const guidance = currentAttempt(ctx)?.guidance;
  const latestFailedAttempt = ctx.store.conflictAttempts(run.id)
    .findLast(({ state, outcome }) => state === 'completed' && outcome === 'failed');
  const rendered = renderGitHubInstruction({
    pass: 'resolve_conflicts',
    baseRef: run.defaultBranch,
    baseSha: stage.expectedBaseSha as string,
    headSha: stage.expectedHeadSha,
    planDirectory: documentPaths(run.parentIssueNumber).directory,
    keepDraft: pull.draft,
    attempt: stage.attempts,
    maxAttempts: stage.maxAttempts,
    previousFailure: conflictFailureGuidance(latestFailedAttempt?.problemCode ?? null),
    guidance: guidance ?? null,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    return fail(ctx, pull, codes.failed, 'Conflict resolution instructions exceed the comment limit.');
  }
  const posted = await mention(ctx, attemptPull, {
    role: 'resolver', pieceId: null, subject: subject(ctx, pull, stage),
    body: rendered.text,
    canWrite: () => ctx.now() < stage.deadlineAt,
  });
  if (ctx.now() >= stage.deadlineAt) {
    return fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before the request was posted.');
  }
  if (posted.status === 'failed') {
    ctx.store.addActivity(run.id, 'note', posted.note);
    retryOrFail(ctx, pull, codes.failed, 'Automatic conflict resolution could not be requested.');
  }
}

async function followResolution(ctx: PhaseContext, pull: PullInfo, row: SessionRecord): Promise<void> {
  const progress = await progressOf(ctx, row, pull);
  const current = ctx.store.sessions(ctx.run.id).find(({ id }) => id === row.id) ?? row;
  const attempt = currentAttempt(ctx);
  if (attempt && current.modelSource === 'provider' && attempt.observedModel !== current.model) {
    ctx.store.updateConflictAttempt(ctx.run.id, attempt.attempt, { observedModel: current.model });
  }
  if (progress.kind === 'working' || progress.kind === 'waiting') return;
  if (progress.kind === 'agent_waiting') {
    if (stageOf(ctx).outcome === 'running') {
      retire(ctx, current);
      fail(ctx, pull, codes.waiting, 'Copilot is waiting for input while resolving merge conflicts. Continue on GitHub.');
    }
    return;
  }
  if (progress.kind === 'failed') {
    if (current.sessionId !== null && !providerEnded(current)) {
      fail(ctx, pull, codes.failed, `${progress.note}`, true);
      return;
    }
    retire(ctx, current, 'failure');
    ctx.store.addActivity(ctx.run.id, 'note', 'Conflict resolver session failed');
    if (stageOf(ctx).outcome === 'running') {
      retryOrFail(ctx, pull, codes.failed, 'The conflict resolver session failed. Automatic resolution will retry within the limit.');
    }
    return;
  }
  if (stageOf(ctx).outcome !== 'running') {
    retire(ctx, current);
    return;
  }
  const validation = await validateResolved(ctx, pull, current);
  if (validation === 'settled') retire(ctx, current);
}

async function enterClean(ctx: PhaseContext, pull: PullInfo): Promise<void> {
  const stage = stageOf(ctx);
  if (stage.attempts > 0) {
    await validateResolved(ctx, pull, undefined);
    return;
  }
  if (!(await visualReady(ctx, pull))) return;
  ctx.store.atomic(() => {
    concludeAttempt(ctx, 'resolved');
    ctx.store.updateConflictStage(ctx.run.id, {
      outcome: 'skipped', expectedHeadSha: pull.headSha, problemCode: null, manualRecheck: false,
    });
    ctx.store.transition(ctx.run.id, ['working', 'needs_attention', 'resolving_conflicts'], 'ready_for_review',
      { attentionCode: null, attentionNote: null });
    ctx.store.addActivity(ctx.run.id, 'note', 'Conflict resolution skipped: no merge conflicts');
  });
}

export async function enterConflictStage(ctx: PhaseContext, pull: PullInfo): Promise<void> {
  const { store, run } = ctx;
  const stage = store.startConflictStage(run.id, pull.headSha);
  const mergeability = classifyMergeability(pull);
  if (ctx.now() >= stage.deadlineAt) {
    return fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out.');
  }
  const resolver = resolverSession(ctx);
  if (resolver) {
    if (!supportedTarget(ctx, pull)) {
      return fail(ctx, pull, codes.targetUnsupported, unsupportedTargetNote(ctx, pull));
    }
    if (!ctx.effects.attempted(ctx, 'post_comment', resolver.pendingTurnId as string)) {
      const baseSha = stage.expectedBaseSha ?? await readBaseSha(ctx);
      if (baseSha === null) {
        return fail(ctx, pull, codes.base, `The default branch ${run.defaultBranch} could not be read.`);
      }
      return requestResolution(ctx, pull, baseSha);
    }
    return followResolution(ctx, pull, resolver);
  }
  if (mergeability === 'indeterminate') {
    if (run.state !== 'resolving_conflicts') {
      store.atomic(() => {
        store.transition(run.id, ['working', 'needs_attention'], 'resolving_conflicts',
          { attentionCode: null, attentionNote: null });
        store.addActivity(run.id, 'state', 'Conflict resolution checking mergeability');
      });
    }
    return;
  }
  if (mergeability === 'clean') {
    if (stage.manualRecheck && (stage.attempts === 0 || stage.expectedBaseSha !== null)) {
      const validation = await validateClean(ctx, pull);
      return void validation;
    }
    if (stage.attempts === 0) return enterClean(ctx, pull);
    if (!supportedTarget(ctx, pull)) {
      return fail(ctx, pull, codes.targetUnsupported, unsupportedTargetNote(ctx, pull));
    }
    if (stage.manualRecheck) {
      const baseSha = await readBaseSha(ctx);
      if (baseSha === null) {
        return fail(ctx, pull, codes.base, `The default branch ${run.defaultBranch} could not be read.`);
      }
      store.updateConflictStage(run.id, { expectedBaseSha: baseSha });
      const validation = await validateResolved(ctx, pull, undefined);
      return void validation;
    }
    if (stage.expectedBaseSha !== null) {
      return requestResolution(ctx, pull, stage.expectedBaseSha);
    }
    if (stage.attempts > 0) {
      const baseSha = await readBaseSha(ctx);
      if (baseSha === null) {
        return fail(ctx, pull, codes.base, `The default branch ${run.defaultBranch} could not be read.`);
      }
      return requestResolution(ctx, pull, baseSha);
    }
    return enterClean(ctx, pull);
  }
  if (!supportedTarget(ctx, pull)) {
    return fail(ctx, pull, codes.targetUnsupported, unsupportedTargetNote(ctx, pull));
  }
  if (ctx.workMode.conflictResolution !== true) {
    return fail(ctx, pull, codes.unavailable,
      'This runtime cannot resolve merge conflicts automatically. Resolve the pull request on GitHub.');
  }
  const baseSha = stage.expectedBaseSha ?? await readBaseSha(ctx);
  if (baseSha === null) {
    return fail(ctx, pull, codes.base, `The default branch ${run.defaultBranch} could not be read.`);
  }
  await requestResolution(ctx, pull, baseSha);
}

export const githubConflicts: Phase = async (ctx) => {
  const watched = await watchPull(ctx);
  if (watched.status === 'open') return enterConflictStage(ctx, watched.pull);
  if (watched.status === 'settled' && currentAttempt(ctx)) {
    if (watched.merged) concludeAttempt(ctx, 'resolved');
    else concludeAttempt(ctx, 'failed', 'PULL_CLOSED', 'The pull request is no longer open.');
  }
};
