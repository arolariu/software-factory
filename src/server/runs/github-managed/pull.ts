import type { Phase, PhaseContext } from '../phase.js';
import { isTerminal } from '../states.js';
import { runStates, type PullInfo, type RunRecord, type RunState } from '../types.js';
import { retire } from './mentions.js';

export type Watched = { status: 'none' } | { status: 'open'; pull: PullInfo } | { status: 'settled' };

// A merged or closed pull request moves the run from any live state but stopping: a stop always wins.
const watchedStates: readonly RunState[] = runStates.filter((state) => !isTerminal(state) && state !== 'stopping');
const heldClosed = ({ state, attentionCode }: RunRecord) => state === 'needs_attention' && attentionCode === 'PULL_CLOSED';

// Reads the run's pull request. A merged one completes the run. One closed without merging, or one that GitHub no longer
// returns, holds the run in needs_attention (PULL_CLOSED), where only Stop is left; a run already held so is left as it is.
// The run's requests end with its pull request, so its active rows are retired in the same step as the run moves.
export async function watchPull(ctx: PhaseContext): Promise<Watched> {
  const { run, store, ports: { github } } = ctx;
  if (run.pull === null) return { status: 'none' };
  const pull = await github.pull(run.pull.number);
  if (pull?.state === 'open') return { status: 'open', pull };
  store.atomic(() => {
    const moved = pull?.merged === true
      ? store.transition(run.id, watchedStates, 'completed', { attentionCode: null, attentionNote: null })
      : !heldClosed(store.run(run.id) as RunRecord) &&
        store.transition(run.id, watchedStates, 'needs_attention', { attentionCode: 'PULL_CLOSED', attentionNote: null });
    if (moved) for (const row of store.sessions(run.id).filter(({ active }) => active)) retire(ctx, row);
  });
  return { status: 'settled' };
}

// A run awaiting approval or ready for review waits only for its pull request to be merged or closed.
export const githubWatch: Phase = async (ctx) => {
  await watchPull(ctx);
};

// Records the pull request's head as the one the run has acted on.
export function recordHead(ctx: PhaseContext, pull: PullInfo): void {
  ctx.store.setPull(ctx.run.id, { number: pull.number, url: pull.url, headSha: pull.headSha });
}
