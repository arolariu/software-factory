import { additionalPassMention } from '../instructions.js';
import type { Phase, PhaseContext } from '../phase.js';
import type { AdditionalPassRecord, PullInfo, SessionRecord } from '../types.js';
import { progressOf } from './copilot-sessions.js';
import { mention, retire } from './mentions.js';
import { revalidateReadyPull, watchPull } from './pull.js';

const subjectOf = (pass: AdditionalPassRecord) => `mention:additional-pass:${pass.number}`;

function finish(ctx: PhaseContext, pass: AdditionalPassRecord, pull: PullInfo | null,
  row: SessionRecord | undefined, failed: boolean): void {
  ctx.store.atomic(() => {
    const current = ctx.store.activeAdditionalPass(ctx.run.id);
    if (!current || current.number !== pass.number) return;
    if (row) retire(ctx, row);
    const changed = pull === null ? null : pull.headSha !== pass.expectedHeadSha;
    ctx.store.updateAdditionalPass(ctx.run.id, pass.number, {
      state: failed ? 'failed' : 'completed',
      outcome: failed ? 'failed' : changed ? 'changed' : 'unchanged',
      headChanged: failed ? null : changed,
    });
    if (pull !== null) revalidateReadyPull(ctx, pull, changed === true);
  });
}

// The engine settles uncertain effects before calling this phase, and invokes it only for an active pass.
export const githubAdditionalPass: Phase = async (ctx) => {
  const { store, run } = ctx;
  const pass = store.activeAdditionalPass(run.id);
  if (!pass || store.run(run.id)?.state !== 'ready_for_review') return;
  const subject = subjectOf(pass);
  const watched = await watchPull(ctx);
  const row = store.activeSession(run.id, 'additional_pass', null);
  if (watched.status !== 'open') {
    if (watched.status === 'settled') finish(ctx, pass, null, row, true);
    return;
  }
  const pull = watched.pull;
  if (pull.number !== pass.pullNumber) return finish(ctx, pass, pull, row, true);

  if (pass.state === 'requested') {
    // An attempted effect may already have started work, even if its response was lost.
    if (!ctx.effects.attempted(ctx, 'post_comment', subject) && pull.headSha !== pass.expectedHeadSha) {
      return finish(ctx, pass, pull, row, true);
    }
    const posted = await mention(ctx, pull, {
      role: 'additional_pass', pieceId: null, subject,
      body: additionalPassMention({
        runId: run.id, pullNumber: pass.pullNumber, headSha: pass.expectedHeadSha, instructions: pass.prompt,
      }),
      canWrite: async () => {
        if (ctx.effects.attempted(ctx, 'post_comment', subject)) return true;
        const latest = await ctx.ports.github.pull(pass.pullNumber);
        return latest?.state === 'open' && latest.headSha === pass.expectedHeadSha &&
          store.run(run.id)?.state === 'ready_for_review' && store.activeAdditionalPass(run.id)?.number === pass.number;
      },
    });
    if (posted.status === 'pending') return;
    if (posted.status === 'sent') {
      store.atomic(() => {
        if (store.activeAdditionalPass(run.id)?.number === pass.number && store.run(run.id)?.state === 'ready_for_review') {
          store.updateAdditionalPass(run.id, pass.number, { state: 'running', sessionId: posted.row.id });
        }
      });
      return;
    }
    const latest = await watchPull(ctx);
    return finish(ctx, pass, latest.status === 'open' ? latest.pull : null, posted.row, true);
  }

  if (!row || row.id !== pass.sessionId || row.pendingTurnId !== subject) {
    // Missing observation state cannot prove the provider session has stopped.
    return;
  }
  const progress = await progressOf(ctx, row, pull);
  if (progress.kind !== 'ended' && progress.kind !== 'failed') return;
  // Even a failed session may have pushed partial work; never release the gate on the earlier read.
  const latest = await watchPull(ctx);
  if (latest.status === 'none') return;
  finish(ctx, pass, latest.status === 'open' ? latest.pull : null, row, progress.kind === 'failed' || latest.status !== 'open');
};
