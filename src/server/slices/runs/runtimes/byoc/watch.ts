import { classifyMergeability, conflictEvidenceCurrent } from '../../github/mergeability.js';
import { isPullClosed, isTerminal } from '../../states.js';
import { watchPlanHead } from '../../phase-handoffs.js';
import { runStates, type PullInfo, type RunRecord, type RunState } from '../../types.js';
import { retireByocSession, type ByocPhaseContext } from './context.js';

export type WatchedByocPull =
  | { status: 'none' }
  | { status: 'open'; pull: PullInfo }
  | { status: 'settled'; merged: boolean };

const watchedStates: readonly RunState[] = runStates.filter((state) => !isTerminal(state) && state !== 'stopping');

/** Inspects the BYOC run pull request, handling external merges and closures. */
export async function watchByocPull(ctx: ByocPhaseContext): Promise<WatchedByocPull> {
  const { run, store, github } = ctx;
  if (run.pull === null) return { status: 'none' };
  const pull = await github.pull(run.pull.number);
  if (pull?.state === 'open') {
    store.setPullDraft(run.id, pull.draft);
    return { status: 'open', pull };
  }

  let movedTo: 'completed' | 'pull_closed' | null = null;
  store.atomic(() => {
    if (pull?.merged === true) {
      if (store.transition(run.id, watchedStates, 'completed', { attentionCode: null, attentionNote: null })) {
        movedTo = 'completed';
        for (const row of store.sessions(run.id).filter(({ active }) => active)) retireByocSession(ctx, row);
      }
    } else if (!isPullClosed(store.run(run.id) as RunRecord)) {
      if (store.transition(run.id, watchedStates, 'needs_attention', { attentionCode: 'PULL_CLOSED', attentionNote: null })) {
        movedTo = 'pull_closed';
        for (const row of store.sessions(run.id).filter(({ active }) => active)) retireByocSession(ctx, row);
      }
    }
  });

  if (movedTo === 'completed') {
    await ctx.byoc.revokeRunLeases(run.id, 'RUN_COMPLETED');
  } else if (movedTo === 'pull_closed') {
    await ctx.byoc.revokeRunLeases(run.id, 'PULL_CLOSED');
  }

  return { status: 'settled', merged: pull?.merged === true };
}

/** Phase handler watching a BYOC pull request while awaiting approval or merge. */
export async function byocWatch(ctx: ByocPhaseContext): Promise<void> {
  const watched = await watchByocPull(ctx);
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (watched.status === 'open' && run.state === 'awaiting_approval') return watchPlanHead(ctx.phaseCtx, watched.pull);
  if (watched.status !== 'open' || run.state !== 'ready_for_review') return;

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
  if (mergeability === 'clean' && conflictEvidenceCurrent(watched.pull, stage)) return;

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
