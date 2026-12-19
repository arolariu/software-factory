import {
  runLimits, terminalRunStates, type PieceBlocker, type PieceDecision, type PieceRecord, type PieceState, type RevisionRecord, type RunRecord,
  type RunState, type SessionRecord,
} from './types.js';
import type { RunStore } from './store/store.js';

export type Availability = { available: true } | { available: false; reasonCode: string };
/** Subject prefix (`mention:visual-evidence:`) for GitHub PR visual-evidence mentions. */
export const visualEvidencePrefix = 'mention:visual-evidence:';
/** Builds the visual-evidence mention subject prefix for `pullNumber`. */
export const visualEvidenceSubjectPrefix = (pullNumber: number) => `${visualEvidencePrefix}${pullNumber}:`;
/** Returns `true` when `session` is an active visual-evidence resolver session. */
export function isVisualEvidenceSession(
  session: Pick<SessionRecord, 'active' | 'role' | 'pieceId' | 'pendingTurnId'>,
): boolean {
  return session.active && session.role === 'resolver' && session.pieceId === null
    && (session.pendingTurnId === 'fix_visual_evidence'
      || (session.pendingTurnId?.startsWith(visualEvidencePrefix) ?? false));
}

const terminal = new Set<RunState>(terminalRunStates);
const progressing = new Set<PieceState>(['pending', 'filed', 'implementing', 'in_review', 'revising']);
const planningAttention = new Set<string | null>([
  'PLAN_INVALID', 'PLANNING_FAILED', 'PLANNER_WAITING', 'PLAN_UNCHANGED',
  'LOCAL_SESSION_TIMEOUT', 'WORKSPACE_DIVERGED',
]);
const check = (passes: boolean, reasonCode: string) => passes ? null : reasonCode;
// The first failing check names the reason.
const availability = (...reasons: (string | null)[]): Availability => {
  const reasonCode = reasons.find((reason) => reason !== null);
  return reasonCode === undefined ? { available: true } : { available: false, reasonCode };
};
const terminalReason = (state: RunState) => check(!isTerminal(state), 'TERMINAL');
const haltReason = (state: RunState) => terminalReason(state) ?? check(state !== 'stopping', 'ALREADY_STOPPING');
const mirroredReason = (run: Pick<RunRecord, 'syncMode'>) => check(run.syncMode !== 'mirrored', 'RUN_MIRRORED');
/** A run held because its pull request was closed without merging can only be stopped. */
export function isPullClosed({ state, attentionCode }: Pick<RunRecord, 'state' | 'attentionCode'>): boolean {
  return state === 'needs_attention' && attentionCode === 'PULL_CLOSED';
}
const pullClosedReason = (run: RunRecord) => check(!isPullClosed(run), 'PULL_CLOSED');

export function scopeReason(run: RunRecord): string | null {
  return run.state === 'needs_attention' &&
    (run.attentionCode === 'PHASE_SCOPE_INVALID' || run.attentionCode === 'PHASE_DIFF_INCOMPLETE')
    ? run.attentionCode : null;
}

export const pieceDecisionAttention = 'PIECE_DECISION_REQUIRED';
export function isPieceDecision(run: RunRecord): boolean {
  return run.state === 'needs_attention' && run.attentionCode === pieceDecisionAttention;
}

/** A request must also fit once the implementer claims it with a UUID session row. */
export function decisionFits(decision: PieceDecision): boolean {
  const largest = decision.disposition === 'requested'
    ? { ...decision, disposition: 'claimed', claimedSessionId: '0'.repeat(36) } : decision;
  return Buffer.byteLength(JSON.stringify(largest)) <= 65_536;
}

/** An owner can refresh a changed disclosure without authorizing a fix or accepting it. */
export function decisionActions(
  run: RunRecord, bindingProblem: string | null, evidenceProblem: string | null, decision?: PieceDecision,
) {
  const recheckPiece = availability(haltReason(run.state), mirroredReason(run), bindingProblem,
    check(isPieceDecision(run), 'DECISION_CLOSED'));
  const choice = (disposition: 'requested' | 'accepted') => recheckPiece.available
    ? availability(evidenceProblem, decision ? check(decisionFits({ ...decision, disposition }), 'CHECK_EVIDENCE_TOO_LARGE') : null)
    : recheckPiece;
  return { requestFixReview: choice('requested'), acceptPieceRisk: choice('accepted'), recheckPiece };
}

export function scopeRecheckAction(run: RunRecord, bound: boolean, problem: string | null): Availability {
  return availability(haltReason(run.state), mirroredReason(run), check(scopeReason(run) !== null, 'NOTHING_TO_RECHECK'),
    check(bound, 'PHASE_HOLD_CHANGED'), problem);
}

const handoffReason = (run: RunRecord) => isPieceDecision(run) ? pieceDecisionAttention : scopeReason(run);
const reviewRequired = 'REVIEW_REQUIRED';

/** A temporary access or recovery hold can mask the reason that originally stopped the piece. */
export function pieceHandoff(store: RunStore, runId: string, pieceId: string): string | null {
  const hold = store.scopeHold(runId);
  if (hold) return hold.cause === 'PHASE_DIFF_INCOMPLETE' ? hold.cause : 'PHASE_SCOPE_INVALID';
  const control = store.reviewControl(runId, pieceId);
  switch (control?.decision?.disposition) {
    case 'pending':
    case 'requested':
      return pieceDecisionAttention;
    case 'accepted':
      return null;
    default:
      return control?.automaticClosed ? reviewRequired : null;
  }
}

/** Returns `true` when `state` is a terminal `RunState` (`completed`, `rejected`, `stopped`, `failed`). */
export function isTerminal(state: RunState): boolean {
  return terminal.has(state);
}

/** Derives the aggregate run state (`working`, `waiting_for_merge`, `ready_for_review`, `completed`, `needs_attention`) from `pieces`. */
export function deriveWorkingState(pieces: readonly PieceRecord[]):
  'working' | 'waiting_for_merge' | 'ready_for_review' | 'completed' | 'needs_attention' {
  const stateOf = new Map(pieces.map(({ pieceId, state }) => [pieceId, state]));
  const waitsOnlyForMerges = ({ state, blocker, dependsOn }: PieceRecord) => {
    const unmerged = dependsOn.filter((id) => stateOf.get(id) !== 'merged' && stateOf.get(id) !== 'skipped');
    return state === 'blocked' && blocker === null && unmerged.length > 0 && unmerged.every((id) => stateOf.get(id) === 'ready');
  };
  const remaining = pieces.filter(({ state }) => state !== 'merged' && state !== 'closed' && state !== 'skipped');
  if (remaining.length === 0) return 'completed';
  if (remaining.every(({ state }) => state === 'ready')) return 'ready_for_review';
  if (remaining.some(({ state, blocker }) => progressing.has(state) && blocker === null)) return 'working';
  if (remaining.some(waitsOnlyForMerges)) return 'waiting_for_merge';
  return 'needs_attention';
}

/** Computes availability and refusal reason codes for all run-level actions. */
export function runActions(input: {
  run: RunRecord; revisions: readonly RevisionRecord[]; pieces: readonly PieceRecord[];
  resolverActive?: boolean; visualFixActive?: boolean;
}): Record<'approve' | 'requestChanges' | 'reject' | 'retryPlanning' | 'retryConflicts' | 'retryVisualEvidence' | 'recheck' | 'merge' | 'stop', Availability> {
  const { run, revisions, pieces, resolverActive = false, visualFixActive = false } = input;
  const ended = terminalReason(run.state);
  const halted = haltReason(run.state);
  const mirrored = mirroredReason(run);
  const handoff = handoffReason(run);
  if (handoff !== null) {
    const held = availability(mirrored, handoff);
    return {
      approve: held, requestChanges: held, reject: held, retryPlanning: held, retryConflicts: held,
      retryVisualEvidence: held, recheck: held, merge: held, stop: availability(mirrored),
    };
  }
  const awaiting = check(run.state === 'awaiting_approval' && revisions.at(-1)?.decision === null, 'NOT_AWAITING_APPROVAL');
  const latestRevision = Math.max(0, ...revisions.map(({ revision }) => revision));
  const uncertain = pieces.some(({ blocker }) => blocker === 'effect_uncertain');
  const conflictRecheck = run.attentionCode?.startsWith('CONFLICT_') === true ||
    (run.attentionCode === 'PULL_HEAD_INVALID' && run.pull !== null) || run.attentionCode === 'VISUAL_EVIDENCE_INVALID';
  const conflictRetry = run.attentionCode?.startsWith('CONFLICT_') === true;
  const transferredPlanning = run.state === 'needs_attention'
    && run.attentionCode === 'LOCAL_SESSION_TRANSFERRED'
    && run.resumeState === 'planning';
  const transferredRecheck = run.state === 'needs_attention'
    && run.attentionCode === 'LOCAL_SESSION_TRANSFERRED'
    && run.resumeState !== 'planning';
  const workspacePlanning = run.state === 'needs_attention'
    && run.attentionCode === 'WORKSPACE_ERROR'
    && (run.resumeState === 'planning' || (run.resumeState === null && run.pull === null && pieces.length === 0));
  const workspaceRecheck = run.state === 'needs_attention'
    && run.attentionCode === 'WORKSPACE_ERROR'
    && !workspacePlanning;
  return {
    approve: availability(ended, mirrored, awaiting),
    requestChanges: availability(ended, mirrored, awaiting, check(latestRevision < runLimits.maxPlanRevisions, 'REVISION_LIMIT')),
    reject: availability(ended, mirrored, awaiting),
    retryPlanning: availability(halted, mirrored, check(
      run.state === 'needs_attention' && (planningAttention.has(run.attentionCode) || transferredPlanning || workspacePlanning),
      'NOT_NEEDED',
    )),
    retryConflicts: availability(halted, mirrored, pullClosedReason(run),
      check(!resolverActive, 'SESSION_ACTIVE'),
      check(run.state === 'needs_attention' && conflictRetry, 'NOT_NEEDED'),
      check(run.pull !== null, 'NO_PULL_REQUEST')),
    retryVisualEvidence: availability(halted, mirrored, pullClosedReason(run),
      check(!resolverActive && !visualFixActive, 'SESSION_ACTIVE'),
      check(run.state === 'needs_attention' && run.attentionCode === 'VISUAL_EVIDENCE_INVALID', 'NOT_NEEDED'),
      check(run.pull !== null, 'NO_PULL_REQUEST')),
    recheck: availability(halted, mirrored, pullClosedReason(run), check(
      run.state === 'needs_recovery' || uncertain
        || (run.state === 'needs_attention' && (conflictRecheck || transferredRecheck || workspaceRecheck)),
      'NOTHING_TO_RECHECK',
    )),
    merge: availability(halted, mirrored, check(run.state === 'ready_for_review', 'NOT_READY_FOR_MERGE'), check(run.pull !== null, 'NO_PULL_REQUEST')),
    stop: availability(halted, mirrored),
  };
}

/** Computes availability and refusal reason codes for piece-level `retryPiece`, `retryReview`, and `skipPiece` actions. */
export function pieceActions(input: {
  run: RunRecord; piece: PieceRecord; implementerActive: boolean; reviewerActive: boolean; handoff?: string | null;
}):
  Record<'retryPiece' | 'retryReview' | 'skipPiece', Availability> {
  const { run, piece, implementerActive, reviewerActive } = input;
  const halted = haltReason(run.state);
  const mirrored = mirroredReason(run);
  const guard = pullClosedReason(run) ?? handoffReason(run) ?? input.handoff ?? null;
  const retryable = piece.state === 'failed' || piece.state === 'closed' || piece.blocker === 'implementer_failed' ||
    piece.blocker === 'prerequisite_closed';
  const skippable = retryable || piece.blocker === 'reviewer_failed' || piece.blocker === 'effect_uncertain';
  return {
    retryPiece: availability(halted, mirrored, guard, check(!implementerActive, 'SESSION_ACTIVE'), check(retryable, 'NOT_NEEDED')),
    retryReview: availability(halted, mirrored, guard === reviewRequired ? null : guard, check(!reviewerActive, 'SESSION_ACTIVE'),
      check(piece.blocker === 'reviewer_failed', 'NOT_NEEDED')),
    skipPiece: availability(halted, mirrored, guard, check(!implementerActive && !reviewerActive, 'SESSION_ACTIVE'),
      check(skippable, 'NOT_NEEDED')),
  };
}

function waitingLabel(piece: PieceRecord, pieces: readonly PieceRecord[]): string | null {
  const prerequisite = piece.dependsOn.map((id) => pieces.find(({ pieceId }) => pieceId === id))
    .find((other) => other !== undefined && other.state !== 'merged');
  if (prerequisite === undefined || prerequisite.issueNumber === null) return null;
  const merge = prerequisite.prNumber === null || prerequisite.state === 'closed' ? '' : ` (merge PR #${prerequisite.prNumber})`;
  return `Waiting · blocked by #${prerequisite.issueNumber}${merge}`;
}

// Why a blocked piece waits. A piece whose Copilot session waits for the requester links that session instead.
const blockerLabels: Partial<Record<PieceBlocker, string>> = {
  implementer_failed: 'The implementer failed', reviewer_failed: 'The reviewer failed',
  effect_uncertain: "A change on GitHub couldn't be confirmed", prerequisite_closed: 'A prerequisite PR was closed without merging',
  workflow_approval: 'Workflow changes need your approval on GitHub',
  deployment_approval: 'A deployment is waiting for approval on GitHub',
};

/** Computes the human-readable status or blocker subtitle for `piece`. */
export function pieceLabel(piece: PieceRecord, pieces: readonly PieceRecord[]): string | null {
  const blocked = piece.blocker === null ? undefined : blockerLabels[piece.blocker];
  if (blocked !== undefined) return blocked;
  if (piece.state === 'blocked') return waitingLabel(piece, pieces);
  if (piece.state === 'ready' && piece.checks === 'none') return 'No checks';
  if (piece.state === 'ready' && piece.checks === 'pending') return 'Checks pending';
  return null;
}
