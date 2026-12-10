import { proceed, refusal } from '../effects-runner.js';
import { marker, pieceIssueBody, planComment } from '../instructions.js';
import type { Phase, PhaseContext } from '../phase.js';
import type { EffectKind, PieceRecord, RevisionRecord } from '../types.js';

type FiledPiece = PieceRecord & { issueId: string; issueNumber: number };

const isFiled = (piece: PieceRecord): piece is FiledPiece => piece.issueId !== null;

// Makes one filing write as the requester and returns its ref, or null when this tick ends. A refused write is an effect
// on the whole run, so the run waits for the requester in needs_recovery.
async function write(ctx: PhaseContext, kind: EffectKind, subject: string, act: () => Promise<string>): Promise<string | null> {
  const result = await ctx.effects.perform(ctx, { pieceId: null, kind, subject }, act);
  if (result.status === 'failed') {
    ctx.store.transition(ctx.run.id, ['filing'], 'needs_recovery', {
      attentionCode: 'EFFECT_FAILED', attentionNote: refusal({ kind, subject, pieceId: null }, result.code),
    });
  }
  return proceed(ctx, result);
}

// Files the approved pieces as sub-issues of the parent issue, in order: the issues, their sub-issue links, their
// blocked-by dependencies, then one comment on the parent issue listing the plan. Every step is an effect, so a later
// tick picks up where this one stopped.
export const filing: Phase = async (ctx) => {
  const { run, store, ports: { github } } = ctx;
  for (const piece of store.pieces(run.id).filter((candidate) => !isFiled(candidate))) {
    const subject = `issue:${piece.pieceId}`;
    const { pieceId: id, title, scope, acceptanceChecks, dependsOn } = piece;
    const body = pieceIssueBody({
      piece: { id, title, scope, acceptanceChecks, dependsOn }, parentNumber: run.parentIssueNumber,
      marker: marker(run.id, subject), visualEvidence: ctx.visualEvidenceEnabled !== false,
    });
    const ref = await write(ctx, 'create_issue', subject, async () => {
      const issue = await github.createIssue({ title, body });
      return `${issue.id}#${issue.number}`;
    });
    if (ref === null) return;
    // A reconciled issue is known only by its ref, so the issue fields always come from the ref.
    const separator = ref.lastIndexOf('#');
    const issueNumber = Number(ref.slice(separator + 1));
    const issueUrl = `https://github.com/${run.repoOwner}/${run.repoName}/issues/${issueNumber}`;
    store.updatePiece(run.id, id, { issueId: ref.slice(0, separator), issueNumber, issueUrl });
    ctx.onPieceIssueFiled?.({
      workItemKey: String(issueNumber),
      issueUrl,
      title,
      pieceId: id,
      createdAt: ctx.now(),
    });
  }
  const pieces = store.pieces(run.id).filter(isFiled);
  for (const piece of pieces) {
    const linked = await write(ctx, 'link_sub_issue', `sub:${piece.pieceId}`, async () => {
      await github.addSubIssue(run.parentIssueNumber, piece.issueId);
      return piece.issueId;
    });
    if (linked === null) return;
  }
  for (const piece of pieces) {
    for (const prerequisite of pieces.filter(({ pieceId }) => piece.dependsOn.includes(pieceId))) {
      const added = await write(ctx, 'add_dependency', `dep:${piece.pieceId}:${prerequisite.pieceId}`, async () => {
        await github.addBlockedBy(piece.issueNumber, prerequisite.issueId);
        return prerequisite.issueId;
      });
      if (added === null) return;
    }
  }
  // A run reaches filing only once the requester approved a revision.
  const approved = store.revisions(run.id).find(({ decision }) => decision === 'approve') as RevisionRecord;
  const subject = 'comment:plan';
  const comment = planComment({
    revision: approved.revision, plan: approved.plan,
    issues: pieces.map(({ pieceId, issueNumber }) => ({ pieceId, number: issueNumber })), marker: marker(run.id, subject),
  });
  const commented = await write(ctx, 'post_comment', subject, async () =>
    (await github.createComment(run.parentIssueNumber, comment)).id);
  if (commented === null) return;
  store.atomic(() => {
    for (const piece of pieces) {
      store.updatePiece(run.id, piece.pieceId, { state: piece.dependsOn.length > 0 ? 'blocked' : 'filed' }, ['pending']);
    }
    store.transition(run.id, ['filing'], 'working');
  });
};
