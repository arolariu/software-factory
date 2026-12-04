import type { Phase, PhaseContext } from '../phase.js';
import { classifyMergeability } from '../github/mergeability.js';
import type { PullInfo } from '../types.js';
import { watchPull } from './pull.js';

const unsupported = 'CONFLICT_RESOLUTION_UNAVAILABLE';
const targetUnsupported = 'CONFLICT_TARGET_UNSUPPORTED';
const timedOut = 'CONFLICT_RESOLUTION_TIMEOUT';

function fail(ctx: PhaseContext, pull: PullInfo, code: string, note: string): void {
  ctx.store.atomic(() => {
    const stage = ctx.store.startConflictStage(ctx.run.id, pull.headSha);
    ctx.store.updateConflictStage(ctx.run.id, { outcome: 'failed', problemCode: code, expectedHeadSha: stage.expectedHeadSha });
    ctx.store.transition(ctx.run.id, ['working', 'needs_attention', 'resolving_conflicts'], 'needs_attention',
      { attentionCode: code, attentionNote: note });
    ctx.store.addActivity(ctx.run.id, 'note', note);
  });
}

export async function enterConflictStage(ctx: PhaseContext, pull: PullInfo): Promise<void> {
  const { store, run } = ctx;
  const stage = store.startConflictStage(run.id, pull.headSha);
  const mergeability = classifyMergeability(pull);

  if (mergeability === 'clean') {
    await completeClean(ctx, pull);
    return;
  }
  if (pull.baseRef !== run.defaultBranch) {
    fail(ctx, pull, targetUnsupported, `The pull request targets ${pull.baseRef}, not the repository's default branch.`);
    return;
  }
  if (ctx.now() >= stage.deadlineAt) {
    fail(ctx, pull, timedOut, 'Conflict resolution timed out before mergeability could be confirmed.');
    return;
  }
  if (mergeability === 'conflicted' && ctx.workMode.conflictResolution !== true) {
    fail(ctx, pull, unsupported,
      'This runtime cannot resolve merge conflicts automatically. Resolve the pull request on GitHub.');
    return;
  }
  store.atomic(() => {
    store.updateConflictStage(run.id, { expectedHeadSha: pull.headSha, problemCode: null });
    if (run.state !== 'resolving_conflicts') {
      store.transition(run.id, ['working', 'needs_attention'], 'resolving_conflicts',
        { attentionCode: null, attentionNote: null });
      store.addActivity(run.id, 'state', 'Conflict resolution running');
    }
  });
}

async function completeClean(ctx: PhaseContext, pull: PullInfo): Promise<void> {
  const { run, store, effects, ports: { github } } = ctx;
  if (pull.draft) {
    const effect = { pieceId: null, kind: 'mark_ready', subject: `ready:${pull.number}` } as const;
    const marked = await effects.perform(ctx, effect, async () => {
      await github.markReadyForReview(pull.number);
      return 'ready';
    });
    if (marked.status === 'failed') {
      store.addActivity(run.id, 'note', `Couldn't mark the pull request ready for review (${marked.code}). Mark it ready on GitHub.`);
    } else if (marked.status !== 'confirmed') {
      return;
    }
  }
  store.atomic(() => {
    store.updateConflictStage(run.id, { outcome: 'skipped', expectedHeadSha: pull.headSha, problemCode: null });
    store.transition(run.id, ['working', 'needs_attention', 'resolving_conflicts'], 'ready_for_review',
      { attentionCode: null, attentionNote: null });
    store.addActivity(run.id, 'note', 'Conflict resolution skipped: no merge conflicts');
  });
}

export const githubConflicts: Phase = async (ctx) => {
  const watched = await watchPull(ctx);
  if (watched.status === 'open') await enterConflictStage(ctx, watched.pull);
};
