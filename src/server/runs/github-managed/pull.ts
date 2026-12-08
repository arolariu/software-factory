import type { Phase, PhaseContext } from '../phase.js';
import { classifyMergeability, conflictEvidenceCurrent } from '../github/mergeability.js';
import { isPullClosed, isTerminal } from '../states.js';
import { holdVisualEvidence, visualEvidenceProblem } from '../pull-checks.js';
import { runStates, type PullInfo, type RunRecord, type RunState } from '../types.js';
import { retire } from './mentions.js';

export type Watched = { status: 'none' } | { status: 'open'; pull: PullInfo } | { status: 'settled'; merged: boolean };

// A merged or closed pull request moves the run from any live state but stopping: a stop always wins.
const watchedStates: readonly RunState[] = runStates.filter((state) => !isTerminal(state) && state !== 'stopping');

// Reads the run's pull request. A merged one completes the run. One closed without merging, or one that GitHub no longer
// returns, holds the run in needs_attention (PULL_CLOSED), where only Stop is left; a run already held so is left as it is.
// The run's requests end with its pull request, so its active rows and pass settle in the same step as the run moves.
export async function watchPull(ctx: PhaseContext): Promise<Watched> {
  const { run, store, ports: { github } } = ctx;
  if (run.pull === null) return { status: 'none' };
  const pull = await github.pull(run.pull.number);
  if (pull?.state === 'open') {
    store.setPullDraft(run.id, pull.draft);
    return { status: 'open', pull };
  }
  if (pull?.merged === true && run.state !== 'stopping' && !isTerminal(run.state)) {
    const problem = await visualEvidenceProblem(ctx, pull);
    if (problem !== null) {
      store.atomic(() => {
        for (const row of store.sessions(run.id).filter(({ active }) => active)) retire(ctx, row);
        holdVisualEvidence(ctx, problem);
      });
      return { status: 'settled', merged: true };
    }
  }
  store.atomic(() => {
    const moved = pull?.merged === true
      ? store.transition(run.id, watchedStates, 'completed', { attentionCode: null, attentionNote: null })
      : !isPullClosed(store.run(run.id) as RunRecord) &&
        store.transition(run.id, watchedStates, 'needs_attention', { attentionCode: 'PULL_CLOSED', attentionNote: null });
    if (moved || isPullClosed(store.run(run.id) as RunRecord)) {
      for (const row of store.sessions(run.id).filter(({ active }) => active)) retire(ctx, row);
      const pass = store.activeAdditionalPass(run.id);
      if (pass) store.updateAdditionalPass(run.id, pass.number, { state: 'failed', outcome: 'failed', headChanged: null });
    }
  });
  return { status: 'settled', merged: pull?.merged === true };
}

// A ready pull can become conflicted when its base moves. Re-enter the bounded resolution stage instead of waiting for an
// owner merge click to discover the change.
export const githubWatch: Phase = async (ctx) => {
  const watched = await watchPull(ctx);
  if (watched.status !== 'open') return;
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (run.state !== 'ready_for_review') return;
  const problem = await visualEvidenceProblem(ctx, watched.pull);
  if (problem !== null) return holdVisualEvidence(ctx, problem);
  revalidateReadyPull(ctx, watched.pull);
};

// Called in the same transaction that finishes a pass so its merge gate cannot reopen on stale evidence.
export function revalidateReadyPull(ctx: PhaseContext, pull: PullInfo, force = false): void {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (run.state !== 'ready_for_review') return;
  const stage = ctx.store.conflictStage(run.id);
  const mergeability = classifyMergeability(pull);
  if (stage === undefined) {
    ctx.store.atomic(() => {
      ctx.store.startConflictStage(run.id, pull.headSha);
      if (!force && mergeability === 'clean' && run.pull?.headSha === pull.headSha) {
        ctx.store.updateConflictStage(run.id, {
          outcome: 'skipped', problemCode: null, manualRecheck: false,
        });
        ctx.store.addActivity(run.id, 'note', 'Conflict resolution skipped: no merge conflicts');
        return;
      }
      if (force || run.pull?.headSha !== pull.headSha) {
        ctx.store.updateConflictStage(run.id, { manualRecheck: true });
      }
      ctx.store.transition(run.id, ['ready_for_review'], 'resolving_conflicts',
        { attentionCode: null, attentionNote: null });
      ctx.store.addActivity(run.id, 'note', 'Pull request needs conflict validation');
      ctx.store.schedule(run.id, ctx.now());
    });
    return;
  }
  if (!force && stage.outcome !== 'skipped' && stage.outcome !== 'resolved') return;
  if (!force && mergeability === 'clean' && conflictEvidenceCurrent(pull, stage)) return;
  ctx.store.atomic(() => {
    ctx.store.resetConflictStage(run.id, pull.headSha, true);
    if (stage.expectedBaseSha !== null) {
      ctx.store.updateConflictStage(run.id, { expectedBaseSha: stage.expectedBaseSha });
    }
    ctx.store.transition(run.id, ['ready_for_review'], 'resolving_conflicts', { attentionCode: null, attentionNote: null });
    ctx.store.addActivity(run.id, 'note', 'Pull request needs conflict validation again');
    ctx.store.schedule(run.id, ctx.now());
  });
}

// Records the pull request's head as the one the run has acted on.
export function recordHead(ctx: PhaseContext, pull: PullInfo): void {
  ctx.store.setPull(ctx.run.id, {
    number: pull.number, url: pull.url, headSha: pull.headSha, draft: pull.draft,
  });
}
