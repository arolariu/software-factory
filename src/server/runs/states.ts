import {
  runLimits, terminalRunStates, type PieceBlocker, type PieceRecord, type PieceState, type RevisionRecord, type RunRecord,
  type RunState, type SessionRecord,
} from './types.js';
import { createWorkMode } from './work-modes.js';

export type Availability = { available: true } | { available: false; reasonCode: string };
export const visualEvidencePrefix = 'mention:visual-evidence:';
export const visualEvidenceSubjectPrefix = (pullNumber: number) => `${visualEvidencePrefix}${pullNumber}:`;
export function isVisualEvidenceSession(
  session: Pick<SessionRecord, 'active' | 'role' | 'pieceId' | 'pendingTurnId'>,
): boolean {
  return session.active && session.role === 'resolver' && session.pieceId === null
    && (session.pendingTurnId?.startsWith(visualEvidencePrefix) ?? false);
}

const terminal = new Set<RunState>(terminalRunStates);
const progressing = new Set<PieceState>(['pending', 'filed', 'implementing', 'in_review', 'revising']);
const planningAttention = new Set<string | null>(['PLAN_INVALID', 'PLANNING_FAILED', 'PLANNER_WAITING', 'PLAN_UNCHANGED']);
const check = (passes: boolean, reasonCode: string) => passes ? null : reasonCode;
// The first failing check names the reason.
const availability = (...reasons: (string | null)[]): Availability => {
  const reasonCode = reasons.find((reason) => reason !== null);
  return reasonCode === undefined ? { available: true } : { available: false, reasonCode };
};
const terminalReason = (state: RunState) => check(!isTerminal(state), 'TERMINAL');
const haltReason = (state: RunState) => terminalReason(state) ?? check(state !== 'stopping', 'ALREADY_STOPPING');
// A run held because its pull request was closed without merging can only be stopped.
export function isPullClosed({ state, attentionCode }: Pick<RunRecord, 'state' | 'attentionCode'>): boolean {
  return state === 'needs_attention' && attentionCode === 'PULL_CLOSED';
}
const pullClosedReason = (run: RunRecord) => check(!isPullClosed(run), 'PULL_CLOSED');

export function isTerminal(state: RunState): boolean {
  return terminal.has(state);
}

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

export function runActions(input: {
  run: RunRecord; revisions: readonly RevisionRecord[]; pieces: readonly PieceRecord[]; resolverActive?: boolean;
  visualFixActive?: boolean; additionalPassActive?: boolean; mergeActive?: boolean; supportsAdditionalPass?: boolean;
}): Record<'approve' | 'requestChanges' | 'reject' | 'retryPlanning' | 'retryConflicts' | 'retryVisualEvidence' | 'recheck' | 'merge' | 'additionalPass' | 'stop', Availability> {
  const { run, revisions, pieces, resolverActive = false, visualFixActive = false, additionalPassActive = false, mergeActive = false,
    supportsAdditionalPass = createWorkMode(run.workMode).additionalPass === true } = input;
  const ended = terminalReason(run.state);
  const halted = haltReason(run.state);
  const awaiting = check(run.state === 'awaiting_approval', 'NOT_AWAITING_APPROVAL');
  const latestRevision = Math.max(0, ...revisions.map(({ revision }) => revision));
  const uncertain = pieces.some(({ blocker }) => blocker === 'effect_uncertain');
  const conflictRecheck = run.attentionCode?.startsWith('CONFLICT_') === true ||
    (run.attentionCode === 'PULL_HEAD_INVALID' && run.pull !== null) || run.attentionCode === 'VISUAL_EVIDENCE_INVALID';
  const conflictRetry = run.attentionCode?.startsWith('CONFLICT_') === true;
  return {
    approve: availability(ended, awaiting),
    requestChanges: availability(ended, awaiting, check(latestRevision < runLimits.maxPlanRevisions, 'REVISION_LIMIT')),
    reject: availability(ended, awaiting),
    retryPlanning: availability(halted, check(run.state === 'needs_attention' && planningAttention.has(run.attentionCode), 'NOT_NEEDED')),
    retryConflicts: availability(halted, pullClosedReason(run),
      check(run.workMode === 'github_managed', 'NOT_NEEDED'),
      check(!resolverActive, 'SESSION_ACTIVE'),
      check(run.state === 'needs_attention' && conflictRetry, 'NOT_NEEDED'),
      check(run.pull !== null, 'NO_PULL_REQUEST')),
    retryVisualEvidence: availability(halted, pullClosedReason(run),
      check(run.workMode === 'github_managed', 'NOT_NEEDED'),
      check(!resolverActive && !visualFixActive, 'SESSION_ACTIVE'),
      check(run.state === 'needs_attention' && run.attentionCode === 'VISUAL_EVIDENCE_INVALID', 'NOT_NEEDED'),
      check(run.pull !== null, 'NO_PULL_REQUEST')),
    recheck: availability(halted, pullClosedReason(run), check(
      run.state === 'needs_recovery' || uncertain || (run.state === 'needs_attention' && conflictRecheck), 'NOTHING_TO_RECHECK')),
    merge: availability(halted, check(run.state === 'ready_for_review', 'NOT_READY_FOR_MERGE'),
      check(run.pull !== null, 'NO_PULL_REQUEST'), check(!additionalPassActive && !mergeActive, 'ACTION_IN_PROGRESS')),
    additionalPass: availability(halted, check(supportsAdditionalPass, 'CAPABILITY_UNAVAILABLE'),
      check(run.state === 'ready_for_review', 'NOT_READY_FOR_MERGE'), check(run.pull !== null, 'NO_PULL_REQUEST'),
      check(!additionalPassActive && !mergeActive, 'ACTION_IN_PROGRESS')),
    stop: availability(halted),
  };
}

export function pieceActions(input: { run: RunRecord; piece: PieceRecord; implementerActive: boolean; reviewerActive: boolean }):
  Record<'retryPiece' | 'retryReview' | 'skipPiece', Availability> {
  const { run, piece, implementerActive, reviewerActive } = input;
  const halted = haltReason(run.state);
  const pullClosed = pullClosedReason(run);
  const retryable = piece.state === 'failed' || piece.state === 'closed' || piece.blocker === 'implementer_failed' ||
    piece.blocker === 'prerequisite_closed';
  const skippable = retryable || piece.blocker === 'reviewer_failed' || piece.blocker === 'effect_uncertain';
  return {
    retryPiece: availability(halted, pullClosed, check(!implementerActive, 'SESSION_ACTIVE'), check(retryable, 'NOT_NEEDED')),
    retryReview: availability(halted, pullClosed, check(!reviewerActive, 'SESSION_ACTIVE'),
      check(piece.blocker === 'reviewer_failed', 'NOT_NEEDED')),
    skipPiece: availability(halted, pullClosed, check(!implementerActive && !reviewerActive, 'SESSION_ACTIVE'),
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

export function pieceLabel(piece: PieceRecord, pieces: readonly PieceRecord[]): string | null {
  const blocked = piece.blocker === null ? undefined : blockerLabels[piece.blocker];
  if (blocked !== undefined) return blocked;
  if (piece.state === 'blocked') return waitingLabel(piece, pieces);
  if (piece.state === 'ready' && piece.checks === 'none') return 'No checks';
  if (piece.state === 'ready' && piece.checks === 'pending') return 'Checks pending';
  return null;
}
