import Value from 'typebox/value';
import { legacyPlanV1Schema, planDocumentV2Schema } from './instructions/plan-v2.js';
import { classifyFrontendWorkItem } from './instructions/visual-evidence-policy.js';
import type { PhaseContext } from './phase.js';
import type { LocalPassKind, PieceRecord, SessionRecord } from './types.js';

type PieceSource = Pick<PhaseContext, 'run' | 'store'>;

export const pieceNotes = {
  planChanged: 'The plan documents changed after approval.',
  reviewChangedCode: 'The last review also changed code.',
  noChanges: 'Copilot made no changes',
  instructionTooLarge: 'Piece instructions exceed the comment limit.',
  incompatiblePlan: 'This run was approved with an incompatible legacy plan schema. Stop this run and start a new run to replan.',
} as const;

/** Stable dependency order, breaking ties by ordinal even for a malformed cyclic plan. */
export function pieceOrder(pieces: readonly PieceRecord[]): PieceRecord[] {
  const remaining = [...pieces].sort((a, b) => a.ordinal - b.ordinal);
  const ordered: PieceRecord[] = [];
  while (remaining.length > 0) {
    const placed = new Set(ordered.map(({ pieceId }) => pieceId));
    const next = remaining.findIndex(({ dependsOn }) => dependsOn.every((id) => placed.has(id)));
    ordered.push(...remaining.splice(Math.max(next, 0), 1));
  }
  return ordered;
}

export function currentPiece({ run, store }: PieceSource): PieceRecord | undefined {
  return pieceOrder(store.pieces(run.id)).find(({ state }) => state !== 'ready' && state !== 'skipped');
}

/** Use approved scope and checks, but progress from the current piece records. */
export function pieceInstructionContext(
  { run, store }: PieceSource,
  piece: PieceRecord,
  { supportsVisualEvidence = true } = {},
) {
  const plan = store.revisions(run.id).find(({ decision }) => decision === 'approve')?.plan;
  const ordered = pieceOrder(store.pieces(run.id));
  const index = ordered.findIndex(({ pieceId }) => pieceId === piece.pieceId) + 1;
  const piecePosition = { index, total: ordered.length };
  const pieceProgress = ordered.map((item) => ({
    id: item.pieceId,
    title: item.title,
    status: item.pieceId === piece.pieceId
      ? 'current' as const
      : item.state === 'ready'
        ? 'completed' as const
        : item.state === 'skipped'
          ? 'skipped' as const
          : 'upcoming' as const,
    dependsOn: item.dependsOn,
  }));

  if (Value.Check(planDocumentV2Schema, plan)) {
    const approved = plan.pieces.find(({ id }) => id === piece.pieceId);
    if (!approved) return null;
    return {
      piece: {
        id: approved.id,
        title: approved.title,
        scope: approved.scope,
        targetPaths: approved.targetPaths,
        acceptanceChecks: approved.acceptanceChecks,
        verification: approved.verification,
        dependsOn: approved.dependsOn,
        visualEvidenceRequired: supportsVisualEvidence && approved.visualEvidenceRequired,
      },
      planContext: { summary: plan.summary, goal: plan.goal, nonGoals: plan.nonGoals, constraints: plan.constraints },
      piecePosition,
      pieceProgress,
    };
  }

  if (!Value.Check(legacyPlanV1Schema, plan)) return null;
  const approved = plan.pieces.find(({ id }) => id === piece.pieceId);
  if (!approved) return null;
  return {
    piece: {
      id: approved.id,
      title: approved.title,
      scope: approved.scope,
      acceptanceChecks: approved.acceptanceChecks,
      dependsOn: approved.dependsOn,
      visualEvidenceRequired: supportsVisualEvidence && classifyFrontendWorkItem({
        labels: [],
        title: approved.title,
        body: approved.scope,
      }).isFrontendRelated,
    },
    planContext: { summary: plan.summary },
    piecePosition,
    pieceProgress,
  };
}

/** Preserve each adapter's session retirement and telemetry when the plan cannot be used. */
export function holdIncompatiblePlan<T extends PieceSource>(ctx: T, retire: (ctx: T, row: SessionRecord) => void): void {
  const { run, store } = ctx;
  store.atomic(() => {
    for (const session of store.sessions(run.id).filter(({ active }) => active)) retire(ctx, session);
    if (store.transition(run.id, ['working', 'needs_attention'], 'needs_attention', {
      attentionCode: 'PLAN_INCOMPATIBLE',
      attentionNote: pieceNotes.incompatiblePlan,
    })) {
      store.addActivity(run.id, 'note', pieceNotes.incompatiblePlan);
    }
  });
}

export function implementerCommitMessage(piece: PieceRecord, passKind: LocalPassKind): string {
  const title = piece.title.replace(/\s+/g, ' ').trim();
  return passKind === 'fix_piece'
    ? `fix(${piece.pieceId}): address review findings for ${title}`
    : `feat(${piece.pieceId}): ${title}`;
}

export function piecePromptSummary(
  passKind: 'implement_piece' | 'review_piece' | 'fix_piece',
  piece: PieceRecord,
): string {
  switch (passKind) {
    case 'review_piece':
      return `Review piece ${piece.pieceId}: ${piece.title}`;
    case 'fix_piece':
      return `Fix review findings for piece ${piece.pieceId}: ${piece.title}`;
    default:
      return `Implement piece ${piece.pieceId}: ${piece.title}`;
  }
}
