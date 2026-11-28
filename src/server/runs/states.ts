import { linkWaitMs } from './review-policy.js';
import {
  runLimits, terminalRunStates, type PieceRecord, type PieceState, type RevisionRecord, type RunRecord, type RunState, type WorkMode,
} from './types.js';

export type Availability = { available: true } | { available: false; reasonCode: string };

const terminal = new Set<RunState>(terminalRunStates);
const progressing = new Set<PieceState>(['pending', 'filed', 'implementing', 'in_review', 'revising']);
const planningAttention = new Set<string | null>(['PLAN_INVALID', 'PLANNING_FAILED', 'PLANNER_WAITING']);
const check = (passes: boolean, reasonCode: string) => passes ? null : reasonCode;
// The first failing check names the reason.
const availability = (...reasons: (string | null)[]): Availability => {
  const reasonCode = reasons.find((reason) => reason !== null);
  return reasonCode === undefined ? { available: true } : { available: false, reasonCode };
};
const terminalReason = (state: RunState) => check(!isTerminal(state), 'TERMINAL');
const haltReason = (state: RunState) => terminalReason(state) ?? check(state !== 'stopping', 'ALREADY_STOPPING');

export function isTerminal(state: RunState): boolean {
  return terminal.has(state);
}

export function deriveWorkingState(pieces: readonly PieceRecord[]):
  'working' | 'waiting_for_merge' | 'ready_for_review' | 'completed' | 'needs_attention' {
  const stateOf = new Map(pieces.map(({ pieceId, state }) => [pieceId, state]));
  const waitsOnlyForMerges = ({ state, blocker, dependsOn }: PieceRecord) => {
    const unmerged = dependsOn.filter((id) => stateOf.get(id) !== 'merged');
    return state === 'blocked' && blocker === null && unmerged.length > 0 && unmerged.every((id) => stateOf.get(id) === 'ready');
  };
  const remaining = pieces.filter(({ state }) => state !== 'merged' && state !== 'closed');
  if (remaining.length === 0) return 'completed';
  if (remaining.every(({ state }) => state === 'ready')) return 'ready_for_review';
  if (remaining.some(({ state, blocker }) => progressing.has(state) && blocker === null)) return 'working';
  if (remaining.some(waitsOnlyForMerges)) return 'waiting_for_merge';
  return 'needs_attention';
}

export function runActions(input: { run: RunRecord; revisions: readonly RevisionRecord[]; pieces: readonly PieceRecord[] }):
  Record<'approve' | 'requestChanges' | 'reject' | 'retryPlanning' | 'recheck' | 'stop', Availability> {
  const { run, revisions, pieces } = input;
  const ended = terminalReason(run.state);
  const halted = haltReason(run.state);
  const awaiting = check(run.state === 'awaiting_approval', 'NOT_AWAITING_APPROVAL');
  const latestRevision = Math.max(0, ...revisions.map(({ revision }) => revision));
  const uncertain = pieces.some(({ blocker }) => blocker === 'effect_uncertain');
  return {
    approve: availability(ended, awaiting),
    requestChanges: availability(ended, awaiting, check(latestRevision < runLimits.maxPlanRevisions, 'REVISION_LIMIT')),
    reject: availability(ended, awaiting),
    retryPlanning: availability(halted, check(run.state === 'needs_attention' && planningAttention.has(run.attentionCode), 'NOT_NEEDED')),
    recheck: availability(halted, check(run.state === 'needs_recovery' || uncertain, 'NOTHING_TO_RECHECK')),
    stop: availability(halted),
  };
}

export function pieceActions(input: { run: RunRecord; piece: PieceRecord; implementerActive: boolean; reviewerActive: boolean; now: number }):
  Record<'retryPiece' | 'retryReview', Availability> {
  const { run, piece, implementerActive, reviewerActive, now } = input;
  const halted = haltReason(run.state);
  const unlinked = run.workMode === 'github_managed' && piece.state === 'implementing' && piece.prNumber === null &&
    piece.assignedAt !== null && now - piece.assignedAt >= linkWaitMs;
  const retryable = piece.state === 'failed' || piece.state === 'closed' || piece.blocker === 'implementer_failed' ||
    piece.blocker === 'prerequisite_closed' || unlinked;
  return {
    retryPiece: availability(halted, check(!implementerActive, 'SESSION_ACTIVE'), check(retryable, 'NOT_NEEDED')),
    retryReview: availability(halted, check(!reviewerActive, 'SESSION_ACTIVE'), check(piece.blocker === 'reviewer_failed', 'NOT_NEEDED')),
  };
}

function waitingLabel(piece: PieceRecord, pieces: readonly PieceRecord[]): string | null {
  const prerequisite = piece.dependsOn.map((id) => pieces.find(({ pieceId }) => pieceId === id))
    .find((other) => other !== undefined && other.state !== 'merged');
  if (prerequisite === undefined || prerequisite.issueNumber === null) return null;
  const merge = prerequisite.prNumber === null || prerequisite.state === 'closed' ? '' : ` (merge PR #${prerequisite.prNumber})`;
  return `Waiting · blocked by #${prerequisite.issueNumber}${merge}`;
}

export function pieceLabel(piece: PieceRecord, pieces: readonly PieceRecord[], workMode: WorkMode): string | null {
  if (workMode === 'github_managed' && piece.state === 'implementing' && piece.prNumber === null) return 'Assigned; waiting for GitHub';
  if (piece.state === 'blocked') return waitingLabel(piece, pieces);
  if (piece.state === 'ready' && piece.checks === 'none') return 'No checks';
  if (piece.state === 'ready' && piece.checks === 'pending') return 'Checks pending';
  if (piece.blocker === 'workflow_approval') return 'Workflow changes need your approval on GitHub';
  return null;
}
