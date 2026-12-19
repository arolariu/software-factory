/** Semantic color/hierarchy family rendered on status chips across the portal. */
export type Family = 'decision' | 'action' | 'working' | 'ready' | 'done' | 'waiting' | 'stopped' | 'failed' | 'unknown';

/** Resolved status chip descriptor pairing a semantic {@link Family} with human-readable copy. */
export type Status = { family: Family; label: string };

/** Minimal piece status shape consumed by {@link pieceStatus} and {@link reasonStatus}. */
export type PieceLike = {
  state: string; blocker: string | null; label?: string | null;
  decisionId?: string | null; acceptedRisk?: boolean; holdId?: string;
};

/** Held-run attention and piece summary consumed by {@link runStatus}. */
export type Held = { attention: { code: string } | null; pieces: readonly PieceLike[] };

// Lists each family's values and their words. A Map never resolves an inherited key such as "constructor".
function byFamily(families: Partial<Record<Family, Record<string, string>>>): ReadonlyMap<string, Status> {
  return new Map((Object.entries(families) as [Family, Record<string, string>][])
    .flatMap(([family, words]) => Object.entries(words).map(([value, label]): [string, Status] => [value, { family, label }])));
}

const unknownState: Status = { family: 'unknown', label: 'Unknown state' };
// A copy, so a caller that changes its status never changes a table.
const find = (statuses: ReadonlyMap<string, Status>, value: string, missing = unknownState): Status =>
  ({ ...(statuses.get(value) ?? missing) });

const taskStates = byFamily({
  decision: { waiting_input: 'Needs your answer' },
  action: { needs_auth: 'Reconnect required', needs_recovery: 'Needs recovery' },
  working: { queued: 'Queued', starting: 'Starting', running: 'Running', publishing: 'Publishing' },
  waiting: { stopping: 'Stopping' },
  unknown: { unverified: 'Unverified' },
  done: { completed: 'Completed' },
  stopped: { stopped: 'Stopped' },
  failed: { failed: 'Failed' },
});

const agentStates = byFamily({
  decision: { waiting_for_user: 'Waiting for you' },
  working: { queued: 'Queued', in_progress: 'In progress' },
  waiting: { idle: 'Idle' },
  done: { completed: 'Completed' },
  stopped: { cancelled: 'Cancelled' },
  failed: { failed: 'Failed', timed_out: 'Timed out' },
});

const pieceStates = byFamily({
  waiting: { pending: 'Not started', filed: 'Filed', blocked: 'Blocked' },
  working: { implementing: 'Implementing', in_review: 'In review', revising: 'Revising' },
  ready: { ready: 'Ready' },
  done: { merged: 'Merged' },
  stopped: { closed: 'Closed without merge', skipped: 'Skipped' },
  action: { needs_recovery: 'Needs recovery' },
  failed: { failed: 'Failed' },
});

const pieceBlockers = new Map<string, Family>([
  ['agent_waiting', 'decision'], ['workflow_approval', 'decision'], ['deployment_approval', 'decision'],
  ['implementer_failed', 'action'], ['reviewer_failed', 'action'], ['effect_uncertain', 'action'], ['prerequisite_closed', 'action'],
]);

const runStates = byFamily({
  working: { planning: 'Planning', filing: 'Filing pieces', working: 'Working', resolving_conflicts: 'Resolving conflicts' },
  decision: { awaiting_approval: 'Awaiting your approval', waiting_for_merge: 'Merge needed' },
  ready: { ready_for_review: 'Ready for review' },
  done: { completed: 'Completed' },
  action: { needs_attention: 'Needs you', needs_auth: 'Reconnect required', needs_recovery: 'Needs recovery' },
  waiting: { stopping: 'Stopping' },
  stopped: { rejected: 'Plan rejected', stopped: 'Stopped' },
  failed: { failed: 'Failed' },
});

const heldStates = new Set(['needs_attention', 'needs_auth', 'needs_recovery']);
const pieceDecisionAttention = 'PIECE_DECISION_REQUIRED';
// A held run's words when its reason makes it a decision or a wait; any other family keeps the table's words.
const heldWords = new Map<Family, string>([['decision', 'Needs your decision'], ['waiting', 'Waiting']]);

const reasons = byFamily({
  decision: { PLANNER_WAITING: 'The planner is asking you something' },
  action: {
    PHASE_SCOPE_INVALID: 'Changes outside the assigned phase', PHASE_DIFF_INCOMPLETE: 'Phase changes could not be verified',
    PLAN_INVALID: 'Planning needs a retry', PLANNING_FAILED: 'Planning needs a retry', RUNS_DISABLED: 'Team runs are turned off',
    EFFECT_FAILED: 'GitHub refused a change', EFFECT_UNCERTAIN: "Software Factory couldn't confirm a change on GitHub",
    PULL_CLOSED: 'The pull request was closed without merging', PLAN_UNCHANGED: "Copilot didn't change the plan",
    REAUTH_REQUIRED: 'Reconnect to continue this run', ACCESS_LOST: 'Reconnect to continue this run',
    ACCOUNT_CHANGED: 'Reconnect the account that started this run',
    BYOC_LOADOUT_INVALID: 'Pinned loadout unavailable',
    CONFLICT_RESOLUTION_UNAVAILABLE: 'Conflict resolution unavailable',
    CONFLICT_TARGET_UNSUPPORTED: 'Conflict target unsupported',
    CONFLICT_RESOLUTION_TIMEOUT: 'Conflict resolution timed out',
    CONFLICT_RESOLUTION_FAILED: 'Conflict resolution failed',
    CONFLICT_BASE_NOT_CONTAINED: 'Default branch was not integrated',
    CONFLICT_MARKERS_PRESENT: 'Conflict markers remain',
    CONFLICT_MARKER_SCAN_INCOMPLETE: 'Conflict scan incomplete',
    CONFLICT_CHECKS_FAILED: 'Checks failed after resolution',
    CONFLICT_CHECKS_BLOCKED: 'Checks need approval',
    CONFLICT_RESOLUTION_WAITING: 'Copilot is waiting during resolution',
    PULL_HEAD_INVALID: 'Pull request head needs verification',
    VISUAL_EVIDENCE_INVALID: 'Visual evidence needed',
    PLAN_INCOMPATIBLE: 'Incompatible plan schema',
    LOCAL_SESSION_TIMEOUT: 'Local Copilot SDK session timed out',
    LOCAL_SESSION_INTERRUPTED: 'Local Copilot SDK session was interrupted',
    WORKSPACE_ERROR: 'Local workspace could not be prepared',
    WORKSPACE_DIVERGED: 'Run branch diverged from local workspace',
    FORBIDDEN_PATH_MODIFIED: 'Protected path modified',
  },
  waiting: { GENERATION_ADVANCED: 'Catching up after the reconnect' },
  stopped: { CONNECTION_REMOVED: 'The repository was disconnected, so the run stopped' },
  failed: { ISSUE_GONE: 'The issue no longer exists', REPOSITORY_GONE: 'The repository is no longer available' },
});
const unrecognizedReason: Status = { family: 'unknown', label: 'Needs you · reason not recognized' };
// Besides a decision, the piece families that leave a blocked run to the person rather than to others on GitHub.
const needsYou = new Set<Family>(['action', 'failed', 'unknown']);

/** Maps a supervised task `state` wire value to its portal {@link Status}. */
export function taskStatus(state: string): Status {
  return find(taskStates, state);
}

/** Maps a Copilot agent session `state` wire value (`null` before observation) to its portal {@link Status}. */
export function agentStatus(state: string | null): Status {
  return state === null ? { family: 'unknown', label: 'Not observed yet' } : find(agentStates, state);
}

// The first rule that applies: a state this build doesn't know, a decision blocker, a failed piece, an action blocker or one
// this build doesn't know, and then the state's own family, where needs_recovery is an action.
function pieceFamily(piece: PieceLike, stateFamily: Family): Family {
  if (stateFamily === 'unknown') return 'unknown';
  const blockerFamily = piece.blocker === null ? null : (pieceBlockers.get(piece.blocker) ?? 'unknown');
  if (blockerFamily === 'decision') return 'decision';
  if (piece.state === 'failed') return 'failed';
  return blockerFamily ?? stateFamily;
}

const hasPieceDecision = (piece: PieceLike) => piece.state === 'in_review' && piece.blocker === null &&
  !!piece.decisionId && !piece.acceptedRisk && !piece.holdId;

/** Resolves a run piece's {@link Status} from its state, active blocker, and optional server label. */
export function pieceStatus(piece: PieceLike): Status {
  const byState = find(pieceStates, piece.state);
  const family = pieceFamily(piece, byState.family);
  if (family !== 'unknown') {
    if (piece.holdId) return { family: 'action', label: 'Phase scope needs attention' };
    if (piece.acceptedRisk && piece.state === 'ready') return { family, label: 'Risk accepted' };
    if (hasPieceDecision(piece)) return { family: 'decision', label: 'Needs your decision' };
  }
  return { family, label: piece.label ?? (family === 'unknown' ? unknownState.label : byState.label) };
}

/** Resolves a run's {@link Status}, refining held states with detail-level attention reasons when provided. */
export function runStatus(state: string, held?: Held): Status {
  const status = find(runStates, state);
  if (held === undefined || !heldStates.has(state)) return status;
  const { family } = reasonStatus(held.attention?.code ?? '', held.pieces);
  return { family, label: heldWords.get(family) ?? status.label };
}

/** Refine piece decisions only; other holds without a pending item keep their list labels. */
export function runListStatus(run: Held & { state: string }): Status {
  const decision = run.state === 'needs_attention' && run.attention?.code === pieceDecisionAttention;
  return runStatus(run.state, decision ? run : undefined);
}

/** Maps a held run's attention reason `code` and piece list to its actionable {@link Status}. */
export function reasonStatus(code: string, pieces: readonly PieceLike[]): Status {
  if (code === pieceDecisionAttention) return pieces.some(hasPieceDecision)
    ? { family: 'decision', label: 'Review the remaining blockers' }
    : { family: 'waiting', label: 'No current decision on this device' };
  if (code !== 'PIECES_BLOCKED') return find(reasons, code, unrecognizedReason);
  const families = pieces.map((piece) => pieceStatus(piece).family);
  const family = families.includes('decision') ? 'decision'
    : families.some((each) => needsYou.has(each)) ? 'action'
    : 'waiting';
  return { family, label: family === 'waiting' ? 'Waiting for others on GitHub' : 'The piece in progress needs you' };
}
