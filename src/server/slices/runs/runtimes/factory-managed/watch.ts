import { classifyMergeability, conflictEvidenceCurrent } from '../../github/mergeability.js';
import { holdVisualEvidence, visualEvidenceProblem } from '../../pull-checks.js';
import { isPullClosed, isTerminal } from '../../states.js';
import { watchPlanHead } from '../../phase-handoffs.js';
import { runStates, type PullInfo, type RunRecord, type RunState } from '../../types.js';
import {
  effectivePhaseCtx,
  retainOrCleanupWorkspace,
  retireLocalSession,
  type LocalPhaseContext,
} from './context.js';

export type Watched =
  | { status: 'none' }
  | { status: 'open'; pull: PullInfo }
  | { status: 'settled'; merged: boolean };

// A merged or closed pull request moves the run from any live state but stopping: a stop always wins.
const watchedStates: readonly RunState[] = runStates.filter((state) => !isTerminal(state) && state !== 'stopping');

/** Watches a factory-managed run pull request for external merges or closures. */
export async function watchLocalPull(ctx: LocalPhaseContext): Promise<Watched> {
  const { run, store, host } = ctx;
  if (run.pull === null) return { status: 'none' };
  const reviewedMerge = ctx.phaseCtx.ports.github.reviewedMerge;
  if (reviewedMerge && run.state === 'ready_for_review') {
    const stage = store.conflictStage(run.id);
    if (stage?.expectedBaseSha && stage.expectedHeadSha === run.pull.headSha &&
      (stage.outcome === 'skipped' || stage.outcome === 'resolved')) {
      await reviewedMerge.observe(run.pull.number, stage.expectedBaseSha, stage.expectedHeadSha);
    }
  }
  const pull = await host.pull(run.pull.number);
  if (pull?.state === 'open') {
    store.setPullDraft(run.id, pull.draft);
    return { status: 'open', pull };
  }

  const phaseCtx = effectivePhaseCtx(ctx);
  if (pull?.merged === true && run.state !== 'stopping' && !isTerminal(run.state)) {
    const problem = await visualEvidenceProblem(phaseCtx, pull);
    if (problem !== null) {
      let held = false;
      store.atomic(() => {
        const latest = store.run(run.id);
        if (!latest || latest.state === 'stopping' || isTerminal(latest.state)) return;
        for (const row of store.sessions(run.id).filter(({ active }) => active)) retireLocalSession(ctx, row);
        holdVisualEvidence(effectivePhaseCtx(ctx), problem);
        held = true;
      });
      if (!held) return { status: 'settled', merged: true };
      await ctx.supervisor.abortForRun(run.id);
      await retainOrCleanupWorkspace(ctx, 'retain');
      return { status: 'settled', merged: true };
    }
  }

  let movedTo: 'completed' | 'pull_closed' | null = null;
  store.atomic(() => {
    if (pull?.merged === true) {
      if (store.transition(run.id, watchedStates, 'completed', { attentionCode: null, attentionNote: null })) {
        movedTo = 'completed';
        for (const row of store.sessions(run.id).filter(({ active }) => active)) retireLocalSession(ctx, row);
      }
    } else if (!isPullClosed(store.run(run.id) as RunRecord)) {
      if (store.transition(run.id, watchedStates, 'needs_attention', { attentionCode: 'PULL_CLOSED', attentionNote: null })) {
        movedTo = 'pull_closed';
        for (const row of store.sessions(run.id).filter(({ active }) => active)) retireLocalSession(ctx, row);
      }
    }
  });

  if (movedTo === 'completed') {
    await ctx.supervisor.abortForRun(run.id);
    await retainOrCleanupWorkspace(ctx, 'cleanup');
  } else if (movedTo === 'pull_closed') {
    await ctx.supervisor.abortForRun(run.id);
    await retainOrCleanupWorkspace(ctx, 'retain');
  }

  return { status: 'settled', merged: pull?.merged === true };
}

/** Phase handler watching a factory-managed pull request while awaiting approval or merge. */
export async function factoryWatch(ctx: LocalPhaseContext): Promise<void> {
  const watched = await watchLocalPull(ctx);
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (watched.status === 'open' && run.state === 'awaiting_approval') return watchPlanHead(effectivePhaseCtx(ctx), watched.pull);
  if (watched.status !== 'open' || run.state !== 'ready_for_review') return;

  const phaseCtx = effectivePhaseCtx(ctx);
  const problem = await visualEvidenceProblem(phaseCtx, watched.pull);
  if (problem !== null) {
    let held = false;
    ctx.store.atomic(() => {
      const latest = ctx.store.run(run.id);
      if (!latest || latest.state !== 'ready_for_review') return;
      holdVisualEvidence(effectivePhaseCtx(ctx), problem);
      held = true;
    });
    if (!held) return;
    await retainOrCleanupWorkspace(ctx, 'retain');
    return;
  }

  const stage = ctx.store.conflictStage(run.id);
  const mergeability = classifyMergeability(watched.pull);
  if (stage === undefined) {
    ctx.store.atomic(() => {
      ctx.store.startConflictStage(run.id, watched.pull.headSha);
      if (mergeability === 'clean' && run.pull?.headSha === watched.pull.headSha) {
        ctx.store.updateConflictStage(run.id, {
          outcome: 'skipped',
          problemCode: null,
          manualRecheck: false,
        });
        ctx.store.addActivity(run.id, 'note', 'Conflict resolution skipped: no merge conflicts');
        return;
      }
      if (run.pull?.headSha !== watched.pull.headSha) {
        ctx.store.updateConflictStage(run.id, { manualRecheck: true });
      }
      ctx.store.transition(run.id, ['ready_for_review'], 'resolving_conflicts', {
        attentionCode: null,
        attentionNote: null,
      });
      ctx.store.addActivity(run.id, 'note', 'Pull request needs conflict validation');
      ctx.store.schedule(run.id, ctx.now());
    });
    return;
  }

  if (stage.outcome !== 'skipped' && stage.outcome !== 'resolved') return;
  if (mergeability === 'clean' && conflictEvidenceCurrent(watched.pull, stage) &&
    (!phaseCtx.ports.github.reviewedMerge || watched.pull.baseSha === stage.expectedBaseSha)) return;

  ctx.store.atomic(() => {
    ctx.store.resetConflictStage(run.id, watched.pull.headSha, true);
    if (stage.expectedBaseSha !== null) {
      ctx.store.updateConflictStage(run.id, { expectedBaseSha: stage.expectedBaseSha });
    }
    ctx.store.transition(run.id, ['ready_for_review'], 'resolving_conflicts', {
      attentionCode: null,
      attentionNote: null,
    });
    ctx.store.addActivity(run.id, 'note', 'Pull request needs conflict validation again');
    ctx.store.schedule(run.id, ctx.now());
  });
}
