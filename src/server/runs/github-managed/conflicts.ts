import type { Phase, PhaseContext } from '../phase.js';
import { classifyChecks, gatedRunsFor, heldRunsFor, runningRunsFor } from '../checks.js';
import { documentPaths } from './documents.js';
import { classifyMergeability } from '../github/mergeability.js';
import { conflictResolutionMention } from '../instructions.js';
import type { ConflictStageRecord, PullInfo, SessionRecord } from '../types.js';
import { progressOf } from './copilot-sessions.js';
import { mention, retire } from './mentions.js';
import { recordHead, watchPull } from './pull.js';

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
const marker = /^(?:<{7,}|\|{7,}|>{7,})(?: |$)/m;
const resolverPrefix = 'mention:resolve-conflicts:';

function stageOf(ctx: PhaseContext): ConflictStageRecord {
  return ctx.store.conflictStage(ctx.run.id) as ConflictStageRecord;
}

function fail(ctx: PhaseContext, pull: PullInfo, code: string, note: string): void {
  ctx.store.atomic(() => {
    ctx.store.startConflictStage(ctx.run.id, pull.headSha);
    ctx.store.updateConflictStage(ctx.run.id, { outcome: 'failed', problemCode: code, expectedHeadSha: pull.headSha });
    ctx.store.transition(ctx.run.id, ['working', 'needs_attention', 'resolving_conflicts'], 'needs_attention',
      { attentionCode: code, attentionNote: note });
    ctx.store.addActivity(ctx.run.id, 'note', note);
    const resolver = resolverSession(ctx);
    if (resolver) retire(ctx, resolver);
  });
}

function resolverSession(ctx: PhaseContext): SessionRecord | undefined {
  return ctx.store.activeSession(ctx.run.id, 'resolver', null);
}

function subject(pull: PullInfo, stage: ConflictStageRecord): string {
  return `${resolverPrefix}${pull.number}:${stage.attempts}:${stage.expectedBaseSha as string}:${stage.expectedHeadSha}`;
}

function prepareAttempt(ctx: PhaseContext, pull: PullInfo, stage: ConflictStageRecord, baseSha: string): void {
  ctx.store.atomic(() => {
    ctx.store.updateConflictStage(ctx.run.id, {
      attempts: stage.attempts + 1, expectedBaseSha: baseSha, expectedHeadSha: pull.headSha, problemCode: null,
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

function retryOrFail(ctx: PhaseContext, pull: PullInfo, code: string, note: string): void {
  const stage = stageOf(ctx);
  if (stage.attempts >= stage.maxAttempts) return fail(ctx, pull, code, note);
  ctx.store.updateConflictStage(ctx.run.id, {
    expectedBaseSha: null, expectedHeadSha: pull.headSha, problemCode: null,
  });
}

async function readBaseSha(ctx: PhaseContext): Promise<string | null> {
  return (await ctx.ports.github.branch(ctx.run.defaultBranch))?.sha ?? null;
}

async function scanMarkers(ctx: PhaseContext, pull: PullInfo): Promise<'clean' | 'present' | 'incomplete'> {
  const listing = await ctx.ports.github.pullFiles(pull.number);
  if (!listing.complete) return 'incomplete';
  for (const file of listing.files) {
    const scan = await ctx.ports.github.fileForScan(file.path, pull.headSha);
    if (scan.status === 'unavailable') return 'incomplete';
    if (scan.status === 'text' && marker.test(scan.text)) return 'present';
  }
  return 'clean';
}

async function checksReady(ctx: PhaseContext, pull: PullInfo): Promise<'passed' | 'pending' | 'failed' | 'blocked'> {
  const runs = await ctx.ports.github.workflowRuns(pull.headSha);
  const checks = classifyChecks({
    checkRuns: await ctx.ports.github.checkRuns(pull.headSha),
    statuses: await ctx.ports.github.statuses(pull.headSha),
    heldRuns: heldRunsFor(runs, pull.headSha).length,
    gatedRuns: gatedRunsFor(runs, pull.headSha).length,
    runningRuns: runningRunsFor(runs, pull.headSha).length,
  });
  if (checks.state === 'failed') return 'failed';
  if (checks.state === 'awaiting_approval') return 'blocked';
  if (checks.state === 'pending') return 'pending';
  return 'passed';
}

async function validateResolved(ctx: PhaseContext, pull: PullInfo): Promise<void> {
  const { run, store } = ctx;
  const stage = stageOf(ctx);
  if (ctx.now() >= stage.deadlineAt) {
    return fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
  }
  if (pull.headSha !== stage.expectedHeadSha) {
    store.updateConflictStage(run.id, { expectedHeadSha: pull.headSha });
  }
  const ancestry = await ctx.ports.github.compareAncestry(stage.expectedBaseSha as string, pull.headSha);
  if (ancestry !== 'ahead' && ancestry !== 'identical') {
    return retryOrFail(ctx, pull, codes.base, 'The resolved pull request does not contain the expected default-branch commit.');
  }
  const checks = await checksReady(ctx, pull);
  if (ctx.now() >= stage.deadlineAt) {
    return fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
  }
  if (checks === 'pending') return;
  if (checks === 'blocked') {
    return fail(ctx, pull, codes.checksBlocked, 'Required checks are blocked on an approval. Resolve the approval on GitHub.');
  }
  if (checks === 'failed') {
    return retryOrFail(ctx, pull, codes.checks, 'Checks failed after automatic conflict resolution.');
  }
  const markers = await scanMarkers(ctx, pull);
  if (markers === 'incomplete') {
    return fail(ctx, pull, codes.scan, 'Conflict-marker validation was incomplete. Verify every changed file on GitHub.');
  }
  if (markers === 'present') {
    return retryOrFail(ctx, pull, codes.markers, 'Conflict resolution left unresolved conflict markers.');
  }
  if (ctx.now() >= stage.deadlineAt) {
    return fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
  }
  const fresh = await ctx.ports.github.pull(pull.number);
  if (ctx.now() >= stage.deadlineAt) {
    return fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out before validation completed.');
  }
  if (!fresh || fresh.headSha !== pull.headSha || fresh.baseRef !== run.defaultBranch ||
    fresh.headRepoId !== run.providerRepoId) return;
  if (classifyMergeability(fresh) !== 'clean') return;
  store.atomic(() => {
    recordHead(ctx, fresh);
    store.updateConflictStage(run.id, { outcome: 'resolved', expectedHeadSha: fresh.headSha, problemCode: null });
    store.transition(run.id, ['working', 'needs_attention', 'resolving_conflicts'], 'ready_for_review',
      { attentionCode: null, attentionNote: null });
    store.addActivity(run.id, 'note', 'Merge conflicts resolved and validated');
    const resolver = resolverSession(ctx);
    if (resolver) retire(ctx, resolver);
  });
}

async function requestResolution(ctx: PhaseContext, pull: PullInfo, baseSha: string): Promise<void> {
  const { run } = ctx;
  let stage = stageOf(ctx);
  if (stage.expectedBaseSha === null) {
    if (stage.attempts >= stage.maxAttempts) {
      return fail(ctx, pull, codes.failed, 'Automatic conflict resolution attempts are exhausted. Resolve the pull request on GitHub.');
    }
    prepareAttempt(ctx, pull, stage, baseSha);
    stage = stageOf(ctx);
  }
  if (ctx.now() >= stage.deadlineAt) {
    return fail(ctx, pull, codes.timeout, 'Automatic conflict resolution timed out.');
  }
  const posted = await mention(ctx, pull, {
    role: 'resolver', pieceId: null, subject: subject(pull, stage),
    body: conflictResolutionMention({
      baseRef: run.defaultBranch, baseSha: stage.expectedBaseSha as string, headSha: stage.expectedHeadSha,
      planDirectory: documentPaths(run.parentIssueNumber).directory,
    }),
  });
  if (posted.status === 'failed') {
    ctx.store.addActivity(run.id, 'note', posted.note);
    return retryOrFail(ctx, pull, codes.failed, 'Automatic conflict resolution could not be requested.');
  }
}

async function followResolution(ctx: PhaseContext, pull: PullInfo, row: SessionRecord): Promise<void> {
  const progress = await progressOf(ctx, row, pull);
  if (progress.kind === 'working' || progress.kind === 'waiting') return;
  if (progress.kind === 'agent_waiting') {
    return fail(ctx, pull, codes.waiting, 'Copilot is waiting for input while resolving merge conflicts. Continue on GitHub.');
  }
  if (progress.kind === 'failed') {
    retire(ctx, row);
    ctx.store.addActivity(ctx.run.id, 'note', 'Conflict resolver session failed');
    return retryOrFail(ctx, pull, codes.failed, 'The conflict resolver session failed. Automatic resolution will retry within the limit.');
  }
  retire(ctx, row);
  await validateResolved(ctx, pull);
}

async function enterClean(ctx: PhaseContext, pull: PullInfo): Promise<void> {
  const stage = stageOf(ctx);
  if (stage.attempts > 0) return validateResolved(ctx, pull);
  ctx.store.atomic(() => {
    ctx.store.updateConflictStage(ctx.run.id, {
      outcome: 'skipped', expectedHeadSha: pull.headSha, problemCode: null,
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
  if (mergeability === 'clean' && stage.attempts === 0 && !resolverSession(ctx)) {
    return enterClean(ctx, pull);
  }
  if (pull.baseRef !== run.defaultBranch) {
    return fail(ctx, pull, codes.targetUnsupported, `The pull request targets ${pull.baseRef}, not the repository's default branch.`);
  }
  if (pull.headRepoId !== run.providerRepoId) {
    return fail(ctx, pull, codes.targetUnsupported, 'The pull request head is not on the run repository.');
  }
  const resolver = resolverSession(ctx);
  if (resolver) {
    if (!ctx.effects.attempted(ctx, 'post_comment', resolver.pendingTurnId as string)) {
      const baseSha = await readBaseSha(ctx);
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
    if (stage.manualRecheck) {
      const baseSha = await readBaseSha(ctx);
      if (baseSha === null) {
        return fail(ctx, pull, codes.base, `The default branch ${run.defaultBranch} could not be read.`);
      }
      store.updateConflictStage(run.id, { expectedBaseSha: baseSha, expectedHeadSha: pull.headSha });
      return validateResolved(ctx, pull);
    }
    if (stage.attempts > 0 && stage.expectedBaseSha === null) {
      const baseSha = await readBaseSha(ctx);
      if (baseSha === null) {
        return fail(ctx, pull, codes.base, `The default branch ${run.defaultBranch} could not be read.`);
      }
      return requestResolution(ctx, pull, baseSha);
    }
    return enterClean(ctx, pull);
  }
  if (stage.attempts >= stage.maxAttempts && stage.expectedBaseSha === null && mergeability === 'conflicted') {
    return fail(ctx, pull, codes.failed, 'Automatic conflict resolution attempts are exhausted. Resolve the pull request on GitHub.');
  }
  if (ctx.workMode.conflictResolution !== true) {
    return fail(ctx, pull, codes.unavailable,
      'This runtime cannot resolve merge conflicts automatically. Resolve the pull request on GitHub.');
  }
  const baseSha = await readBaseSha(ctx);
  if (baseSha === null) {
    return fail(ctx, pull, codes.base, `The default branch ${run.defaultBranch} could not be read.`);
  }
  await requestResolution(ctx, pull, baseSha);
}

export const githubConflicts: Phase = async (ctx) => {
  const watched = await watchPull(ctx);
  if (watched.status === 'open') await enterConflictStage(ctx, watched.pull);
};
