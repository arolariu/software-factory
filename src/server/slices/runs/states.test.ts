import { expect, it } from 'vitest';
import {
  decisionActions, deriveWorkingState, isTerminal, isVisualEvidenceSession, pieceActions, pieceLabel, runActions,
  scopeRecheckAction,
} from './states.js';
import { runStates, type PieceBlocker, type PieceRecord, type RevisionRecord, type RunRecord, type RunState } from './types.js';

const piece = (pieceId: string, patch: Partial<PieceRecord> = {}): PieceRecord => ({
  runId: 'run-1', pieceId, ordinal: 1, title: `Piece ${pieceId}`, scope: 'Scope', acceptanceChecks: ['Tests pass'], dependsOn: [],
  state: 'filed', blocker: null, issueNumber: null, issueId: null, issueUrl: null, prNumber: null, prUrl: null, headSha: null,
  headRef: null, roundsUsed: 0, openFindings: null, checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null,
  assignedAt: null, attempts: 0, retryGuidance: null, updatedAt: 0, ...patch,
});
const run = (patch: Partial<RunRecord> = {}): RunRecord => ({
  id: 'run-1', requesterId: 'user-1', connectionId: 'conn-1', repoId: 'repo-1', identityId: 'identity-1', connectionGeneration: 1,
  copilotAccountId: 'copilot-1', repoOwner: 'octo', repoName: 'app', providerRepoId: '81', defaultBranch: 'main',
  requesterLogin: 'octocat', requesterGithubId: '42', workItemKey: '7', parentIssueNumber: 7, title: 'Fix pagination',
  issueUrl: 'https://github.com/octo/app/issues/7', workMode: 'factory_managed', customInstructions: null,
  planner: { model: 'gpt-5', reasoningEffort: null },
  implementer: { model: 'gpt-5', reasoningEffort: null },
  reviewer: { model: 'claude-sonnet-4.5', reasoningEffort: null, sameFamily: false },
  merger: { model: 'gpt-5', reasoningEffort: null }, state: 'working', resumeState: null,
  conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
  attentionCode: null, attentionNote: null, pendingFeedback: null, planCorrectionUsed: false, pull: null, nextPollAt: 0, createdAt: 0,
  updatedAt: 0, syncMode: 'owned', ownerDeviceId: null, ownerDeviceName: null, ownershipEpoch: 1, snapshotVersion: 1,
  syncedSnapshotVersion: 0, legacyFreeTextRedacted: false, remoteBlobSha: null, activityFinalizedAt: null, ...patch,
});
const revision = (number: number): RevisionRecord => ({
  runId: 'run-1', revision: number, plan: { summary: 'Plan', pieces: [] }, headSha: null, outsideFiles: null, decision: null,
  feedback: null, decidedAt: null, createdAt: 0,
});
const idle = { implementerActive: false, reviewerActive: false };
const failedPiece = piece('p1', { state: 'failed' });
const failedReview = piece('p2', { state: 'in_review', prNumber: 61, blocker: 'reviewer_failed' });
const uncertainPiece = piece('p3', { state: 'in_review', prNumber: 62, blocker: 'effect_uncertain' });

it('separates refreshing a disclosure from acting on it, without replacing the ordinary stop gate', () => {
  const held = run({ state: 'needs_attention', resumeState: 'working', attentionCode: 'PIECE_DECISION_REQUIRED' });
  const enabled = { available: true };
  const stale = { available: false, reasonCode: 'EVIDENCE_CHANGED' };
  expect(decisionActions(held, null, 'EVIDENCE_CHANGED')).toEqual({
    requestFixReview: stale, acceptPieceRisk: stale, recheckPiece: enabled,
  });
  expect(decisionActions(held, null, null)).toEqual({
    requestFixReview: enabled, acceptPieceRisk: enabled, recheckPiece: enabled,
  });
  expect(scopeRecheckAction(held, true, null).available).toBe(false);
  expect(runActions({ run: held, pieces: [], revisions: [] }).stop).toEqual(enabled);
});

it.each([
  ['needs_attention', 'mirrored', null, 'RUN_MIRRORED'],
  ['stopped', 'owned', null, 'TERMINAL'],
  ['stopping', 'owned', null, 'ALREADY_STOPPING'],
  ['needs_attention', 'owned', 'EFFECT_UNCERTAIN', 'EFFECT_UNCERTAIN'],
] as const)('does not offer any phase action for %s/%s/%s', (state, syncMode, problem, reasonCode) => {
  const unavailable = { available: false, reasonCode };
  const held = run({ state, syncMode, resumeState: 'working', attentionCode: 'PIECE_DECISION_REQUIRED' });
  expect(decisionActions(held, problem, 'PULL_CHANGED')).toEqual({
    requestFixReview: unavailable, acceptPieceRisk: unavailable, recheckPiece: unavailable,
  });
  expect(scopeRecheckAction({ ...held, attentionCode: 'PHASE_SCOPE_INVALID' }, true, problem)).toEqual(unavailable);
});

it.each(['PHASE_SCOPE_INVALID', 'PHASE_DIFF_INCOMPLETE', 'PIECE_DECISION_REQUIRED'])('does not offer a bypass of %s', (attentionCode) => {
  const held = run({ state: 'needs_attention', resumeState: 'working', attentionCode });
  const denied = { available: false, reasonCode: attentionCode };
  expect(runActions({ run: held, revisions: [revision(1)], pieces: [failedReview] })).toEqual({
    approve: denied, requestChanges: denied, reject: denied, merge: denied, retryPlanning: denied,
    retryConflicts: denied, retryVisualEvidence: denied, recheck: denied, stop: { available: true },
  });
  for (const item of [failedPiece, failedReview]) {
    expect(pieceActions({ run: held, piece: item, ...idle })).toEqual({
      retryPiece: denied, retryReview: denied, skipPiece: denied,
    });
  }
});

it('does not expose retry or skip when a durable phase hold is masked by recovery', () => {
  const recovering = run({ state: 'needs_auth', resumeState: 'working', attentionCode: 'REAUTH_REQUIRED' });
  for (const handoff of ['PIECE_DECISION_REQUIRED', 'PHASE_SCOPE_INVALID']) {
    const denied = { available: false, reasonCode: handoff };
    for (const item of [failedPiece, failedReview]) {
      expect(pieceActions({ run: recovering, piece: item, handoff, ...idle })).toEqual({
        retryPiece: denied, retryReview: denied, skipPiece: denied,
      });
    }
  }
});

it('does not offer an already decided revision while awaiting an approval', () => {
  const actions = runActions({
    run: run({ state: 'awaiting_approval' }), revisions: [{ ...revision(1), decision: 'request_changes' }], pieces: [],
  });
  expect(actions.approve.available || actions.requestChanges.available || actions.reject.available).toBe(false);
});

it('treats only completed, rejected, stopped and failed runs as terminal', () => {
  expect(runStates.filter(isTerminal)).toEqual(['completed', 'rejected', 'stopped', 'failed']);
});

it('completes when every piece is merged or closed', () => {
  expect(deriveWorkingState([piece('p1', { state: 'merged' }), piece('p2', { state: 'closed' })])).toBe('completed');
});

it('is ready for review when every remaining piece is ready', () => {
  expect(deriveWorkingState([piece('p1', { state: 'merged' }), piece('p2', { state: 'ready' }), piece('p3', { state: 'ready' })]))
    .toBe('ready_for_review');
});

it.each(['pending', 'filed', 'implementing', 'in_review', 'revising'] as const)('keeps working while a %s piece can progress', (state) => {
  expect(deriveWorkingState([piece('p1', { state: 'failed' }), piece('p2', { state })])).toBe('working');
});

it('does not count a piece held by a blocker as working', () => {
  expect(deriveWorkingState([
    piece('p1', { state: 'in_review', blocker: 'workflow_approval' }), piece('p2', { state: 'implementing', blocker: 'agent_waiting' }),
  ])).toBe('needs_attention');
});

it('derives waiting_for_merge when only merges can unblock', () => {
  expect(deriveWorkingState([
    piece('p1', { state: 'merged' }), piece('p2', { state: 'ready' }), piece('p3', { state: 'blocked', dependsOn: ['p1', 'p2'] }),
  ])).toBe('waiting_for_merge');
});

it('needs attention when a blocked piece waits on a prerequisite that a merge cannot finish', () => {
  expect(deriveWorkingState([
    piece('p1', { state: 'ready' }), piece('p2', { state: 'failed' }), piece('p3', { state: 'blocked', dependsOn: ['p1', 'p2'] }),
  ])).toBe('needs_attention');
  expect(deriveWorkingState([
    piece('p1', { state: 'closed' }), piece('p2', { state: 'blocked', blocker: 'prerequisite_closed', dependsOn: ['p1'] }),
  ])).toBe('needs_attention');
});

it.each([
  { situation: 'a blocker and every prerequisite merged', prerequisite: 'merged', blocker: 'effect_uncertain' },
  { situation: 'a blocker and a ready prerequisite', prerequisite: 'ready', blocker: 'effect_uncertain' },
  { situation: 'every prerequisite merged', prerequisite: 'merged', blocker: null },
] as const)('needs attention, not waiting_for_merge, for a blocked piece with $situation', ({ prerequisite, blocker }) => {
  expect(deriveWorkingState([piece('p1', { state: prerequisite }), piece('p2', { state: 'blocked', blocker, dependsOn: ['p1'] })]))
    .toBe('needs_attention');
});

it('offers plan decisions only while awaiting approval', () => {
  expect(runActions({ run: run({ state: 'awaiting_approval' }), revisions: [revision(1)], pieces: [] })).toEqual({
    approve: { available: true }, requestChanges: { available: true }, reject: { available: true },
    retryPlanning: { available: false, reasonCode: 'NOT_NEEDED' },
    retryConflicts: { available: false, reasonCode: 'NOT_NEEDED' },
    retryVisualEvidence: { available: false, reasonCode: 'NOT_NEEDED' },
    recheck: { available: false, reasonCode: 'NOTHING_TO_RECHECK' },
    merge: { available: false, reasonCode: 'NOT_READY_FOR_MERGE' }, stop: { available: true },
  });
  const closed = { available: false, reasonCode: 'NOT_AWAITING_APPROVAL' };
  expect(runActions({ run: run({ state: 'planning' }), revisions: [revision(1)], pieces: [] }))
    .toMatchObject({ approve: closed, requestChanges: closed, reject: closed });
});

it('closes change requests at the third revision', () => {
  const requestChanges = (revisions: RevisionRecord[]) =>
    runActions({ run: run({ state: 'awaiting_approval' }), revisions, pieces: [] }).requestChanges;
  expect(requestChanges([revision(1), revision(2)])).toEqual({ available: true });
  expect(requestChanges([revision(1), revision(2), revision(3)])).toEqual({ available: false, reasonCode: 'REVISION_LIMIT' });
});

it.each([
  'PLAN_INVALID', 'PLANNING_FAILED', 'PLANNER_WAITING', 'LOCAL_SESSION_TIMEOUT', 'WORKSPACE_DIVERGED',
])('offers retry planning when planning needs attention (%s)', (attentionCode) => {
  expect(runActions({ run: run({ state: 'needs_attention', attentionCode }), revisions: [], pieces: [] }).retryPlanning)
    .toEqual({ available: true });
});

it('offers Retry planning for an unchanged plan', () => {
  const unchanged = run({ workMode: 'github_managed', state: 'needs_attention', attentionCode: 'PLAN_UNCHANGED' });
  expect(runActions({ run: unchanged, revisions: [revision(1)], pieces: [] }).retryPlanning).toEqual({ available: true });
});

it('does not offer retry planning for other attention', () => {
  const retryPlanning = (state: RunState, attentionCode: string) =>
    runActions({ run: run({ state, attentionCode }), revisions: [], pieces: [] }).retryPlanning;
  expect(retryPlanning('needs_attention', 'PIECES_BLOCKED')).toEqual({ available: false, reasonCode: 'NOT_NEEDED' });
  expect(retryPlanning('needs_recovery', 'PLANNING_FAILED')).toEqual({ available: false, reasonCode: 'NOT_NEEDED' });
});

it('offers recheck for a run in needs_recovery or a piece whose effect is uncertain', () => {
  const recheck = (state: RunState, pieces: PieceRecord[]) => runActions({ run: run({ state }), revisions: [], pieces }).recheck;
  const nothing = { available: false, reasonCode: 'NOTHING_TO_RECHECK' };
  expect(recheck('needs_recovery', [])).toEqual({ available: true });
  expect(recheck('working', [piece('p1', { state: 'implementing' }), uncertainPiece])).toEqual({ available: true });
  expect(recheck('working', [piece('p1', { state: 'implementing' })])).toEqual(nothing);
  expect(recheck('working', [failedPiece, failedReview])).toEqual(nothing);
});

it('offers conflict retry for idle GitHub-managed and factory-managed conflict failures with a pull request', () => {
  const failed = run({
    workMode: 'github_managed', state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_FAILED',
    pull: { number: 43, url: 'https://github.com/octo/app/pull/43', headSha: 'head-1' },
  });
  const action = (patch: Partial<Parameters<typeof runActions>[0]> = {}) =>
    runActions({ run: failed, revisions: [], pieces: [], ...patch }).retryConflicts;
  expect(action()).toEqual({ available: true });
  expect(action({ resolverActive: true })).toEqual({ available: false, reasonCode: 'SESSION_ACTIVE' });
  expect(action({ run: { ...failed, workMode: 'factory_managed' } })).toEqual({ available: true });
  expect(action({ run: { ...failed, pull: null } })).toEqual({ available: false, reasonCode: 'NO_PULL_REQUEST' });
  expect(action({ run: { ...failed, state: 'resolving_conflicts' } })).toEqual({ available: false, reasonCode: 'NOT_NEEDED' });
  expect(action({ run: { ...failed, attentionCode: 'PULL_HEAD_INVALID' } }))
    .toEqual({ available: false, reasonCode: 'NOT_NEEDED' });
});

it('offers stop while the run is active', () => {
  expect(runActions({ run: run({ state: 'needs_auth' }), revisions: [], pieces: [] }).stop).toEqual({ available: true });
});

it.each(['completed', 'rejected', 'stopped', 'failed'] as const)('offers nothing in a %s run', (state) => {
  const terminal = { available: false, reasonCode: 'TERMINAL' };
  expect(runActions({ run: run({ state }), revisions: [revision(1)], pieces: [failedPiece, failedReview, uncertainPiece] })).toEqual({
    approve: terminal, requestChanges: terminal, reject: terminal, retryPlanning: terminal, retryConflicts: terminal,
    retryVisualEvidence: terminal, recheck: terminal, merge: terminal, stop: terminal,
  });
  expect(pieceActions({ run: run({ state }), piece: failedPiece, ...idle }).retryPiece).toEqual(terminal);
  expect(pieceActions({ run: run({ state }), piece: failedReview, ...idle }).retryReview).toEqual(terminal);
});

it('disables retries, Recheck and Stop while the run is stopping', () => {
  const stopping = { available: false, reasonCode: 'ALREADY_STOPPING' };
  const closed = { available: false, reasonCode: 'NOT_AWAITING_APPROVAL' };
  expect(runActions({ run: run({ state: 'stopping' }), revisions: [revision(1)], pieces: [failedPiece, failedReview, uncertainPiece] }))
    .toEqual({
      approve: closed, requestChanges: closed, reject: closed, retryPlanning: stopping, retryConflicts: stopping,
      retryVisualEvidence: stopping, recheck: stopping, merge: stopping, stop: stopping,
    });
  expect(pieceActions({ run: run({ state: 'stopping' }), piece: failedPiece, ...idle, implementerActive: true }).retryPiece)
    .toEqual(stopping);
  expect(pieceActions({ run: run({ state: 'stopping' }), piece: failedReview, ...idle }).retryReview).toEqual(stopping);
});

it('offers only Stop on a closed pull request', () => {
  const held = run({ workMode: 'github_managed', state: 'needs_attention', attentionCode: 'PULL_CLOSED' });
  const closed = { available: false, reasonCode: 'PULL_CLOSED' };
  const undecided = { available: false, reasonCode: 'NOT_AWAITING_APPROVAL' };
  const failedFix = piece('p1', { state: 'revising', blocker: 'implementer_failed' });
  const failedReviewer = piece('p2', { state: 'in_review', blocker: 'reviewer_failed' });
  const uncertain = piece('p3', { state: 'in_review', blocker: 'effect_uncertain' });
  expect(runActions({ run: held, revisions: [revision(1)], pieces: [failedFix, failedReviewer, uncertain] })).toEqual({
    approve: undecided, requestChanges: undecided, reject: undecided, retryPlanning: { available: false, reasonCode: 'NOT_NEEDED' },
    retryConflicts: closed, retryVisualEvidence: closed, recheck: closed, merge: { available: false, reasonCode: 'NOT_READY_FOR_MERGE' }, stop: { available: true },
  });
  expect(pieceActions({ run: held, piece: failedFix, ...idle })).toEqual({ retryPiece: closed, retryReview: closed, skipPiece: closed });
  expect(pieceActions({ run: held, piece: failedReviewer, ...idle, implementerActive: true, reviewerActive: true }))
    .toEqual({ retryPiece: closed, retryReview: closed, skipPiece: closed });
});

it.each([
  { state: 'failed' }, { state: 'closed' }, { state: 'implementing', blocker: 'implementer_failed' },
  { state: 'blocked', blocker: 'prerequisite_closed' },
] as const)('offers retry piece for a failed or closed piece, or a failed implementer or closed prerequisite (%j)', (patch) => {
  expect(pieceActions({ run: run(), piece: piece('p1', patch), ...idle }).retryPiece).toEqual({ available: true });
});

it('does not offer retry piece while the piece progresses', () => {
  expect(pieceActions({ run: run(), piece: piece('p1', { state: 'in_review', prNumber: 61 }), ...idle }).retryPiece)
    .toEqual({ available: false, reasonCode: 'NOT_NEEDED' });
});

it('refuses retry piece while the implementer session is active', () => {
  expect(pieceActions({ run: run(), piece: piece('p1', { state: 'failed' }), ...idle, implementerActive: true }).retryPiece)
    .toEqual({ available: false, reasonCode: 'SESSION_ACTIVE' });
});

it('offers retry review only after the reviewer failed and is no longer active', () => {
  const retryReview = (blocker: PieceBlocker | null, reviewerActive: boolean) =>
    pieceActions({ run: run(), piece: piece('p1', { state: 'in_review', blocker }), ...idle, reviewerActive }).retryReview;
  expect(retryReview('reviewer_failed', false)).toEqual({ available: true });
  expect(retryReview('reviewer_failed', true)).toEqual({ available: false, reasonCode: 'SESSION_ACTIVE' });
  expect(retryReview(null, false)).toEqual({ available: false, reasonCode: 'NOT_NEEDED' });
});

it('has no label for a piece implementing without a blocker', () => {
  expect(pieceLabel(piece('p1', { state: 'implementing' }), [])).toBeNull();
});

it('names the first unmerged prerequisite of a blocked piece and the PR to merge', () => {
  const blocked = piece('p4', { state: 'blocked', dependsOn: ['p1', 'p2', 'p3'] });
  const pieces = [
    piece('p1', { state: 'merged', issueNumber: 56, prNumber: 60 }), piece('p2', { state: 'ready', issueNumber: 57, prNumber: 61 }),
    piece('p3', { state: 'ready', issueNumber: 58, prNumber: 62 }), blocked,
  ];
  expect(pieceLabel(blocked, pieces)).toBe('Waiting · blocked by #57 (merge PR #61)');
});

it('leaves out the merge hint while the prerequisite has no open PR', () => {
  const blocked = piece('p2', { state: 'blocked', dependsOn: ['p1'] });
  expect(pieceLabel(blocked, [piece('p1', { state: 'implementing', issueNumber: 57 }), blocked]))
    .toBe('Waiting · blocked by #57');
  expect(pieceLabel(blocked, [piece('p1', { state: 'closed', issueNumber: 57, prNumber: 61 }), blocked]))
    .toBe('Waiting · blocked by #57');
});

it('has no waiting label once every prerequisite is merged', () => {
  const blocked = piece('p2', { state: 'blocked', dependsOn: ['p1'] });
  expect(pieceLabel(blocked, [piece('p1', { state: 'merged', issueNumber: 57, prNumber: 61 }), blocked])).toBeNull();
});

it('offers merge only when ready_for_review with a recorded pull request', () => {
  const readyPull = { number: 33, url: 'https://github.com/octo/app/pull/33', headSha: 'abc' };
  expect(runActions({ run: run({ state: 'ready_for_review', pull: readyPull }), revisions: [revision(1)], pieces: [] }).merge)
    .toEqual({ available: true });
  expect(runActions({ run: run({ state: 'ready_for_review', pull: null }), revisions: [revision(1)], pieces: [] }).merge)
    .toEqual({ available: false, reasonCode: 'NO_PULL_REQUEST' });
  expect(runActions({ run: run({ state: 'working', pull: readyPull }), revisions: [revision(1)], pieces: [] }).merge)
    .toEqual({ available: false, reasonCode: 'NOT_READY_FOR_MERGE' });
  expect(runActions({ run: run({ state: 'stopping', pull: readyPull }), revisions: [revision(1)], pieces: [] }).merge)
    .toEqual({ available: false, reasonCode: 'ALREADY_STOPPING' });
  expect(runActions({ run: run({ state: 'completed', pull: readyPull }), revisions: [revision(1)], pieces: [] }).merge)
    .toEqual({ available: false, reasonCode: 'TERMINAL' });
});

it('offers recheck for a failed conflict stage', () => {
  expect(runActions({
    run: run({ state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT' }), revisions: [], pieces: [],
  }).recheck).toEqual({ available: true });
});

it('offers retryVisualEvidence for open runs in either workMode held on VISUAL_EVIDENCE_INVALID without an active fix session', () => {
  const pull = { number: 33, url: 'https://github.com/octo/app/pull/33', headSha: 'abc' };
  expect(runActions({
    run: run({ workMode: 'github_managed', state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID', pull }),
    revisions: [], pieces: [],
  }).retryVisualEvidence).toEqual({ available: true });
  expect(runActions({
    run: run({ workMode: 'github_managed', state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID', pull }),
    revisions: [], pieces: [], visualFixActive: true,
  }).retryVisualEvidence).toEqual({ available: false, reasonCode: 'SESSION_ACTIVE' });
  expect(runActions({
    run: run({ workMode: 'github_managed', state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID', pull }),
    revisions: [], pieces: [], resolverActive: true,
  }).retryVisualEvidence).toEqual({ available: false, reasonCode: 'SESSION_ACTIVE' });
  expect(runActions({
    run: run({ workMode: 'github_managed', state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID', pull: null }),
    revisions: [], pieces: [],
  }).retryVisualEvidence).toEqual({ available: false, reasonCode: 'NO_PULL_REQUEST' });
  expect(runActions({
    run: run({ workMode: 'factory_managed', state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID', pull }),
    revisions: [], pieces: [],
  }).retryVisualEvidence).toEqual({ available: true });
  expect(runActions({
    run: run({ workMode: 'github_managed', state: 'working', attentionCode: null, pull }),
    revisions: [], pieces: [],
  }).retryVisualEvidence).toEqual({ available: false, reasonCode: 'NOT_NEEDED' });
  expect(isVisualEvidenceSession({ active: true, role: 'resolver', pieceId: null, pendingTurnId: 'fix_visual_evidence' })).toBe(true);
  expect(isVisualEvidenceSession({ active: true, role: 'resolver', pieceId: null, pendingTurnId: 'mention:visual-evidence:33:1' })).toBe(true);
  expect(isVisualEvidenceSession({ active: true, role: 'resolver', pieceId: null, pendingTurnId: 'resolve_conflicts' })).toBe(false);
});

it.each([['none', 'No checks'], ['pending', 'Checks pending'], ['passed', null], ['failed', null]] as const)(
  'labels a ready piece whose checks are %s', (checks, label) => {
    expect(pieceLabel(piece('p1', { state: 'ready', prNumber: 61, checks }), [])).toBe(label);
  },
);

it('labels a piece whose workflow changes need the requester on GitHub', () => {
  expect(pieceLabel(piece('p1', { state: 'in_review', prNumber: 61, blocker: 'workflow_approval' }), []))
    .toBe('Workflow changes need your approval on GitHub');
  expect(pieceLabel(piece('p1', { state: 'in_review', prNumber: 61 }), [])).toBeNull();
});

it('labels a piece whose deployment waits for the requester on GitHub', () => {
  expect(pieceLabel(piece('p1', { state: 'in_review', prNumber: 61, blocker: 'deployment_approval' }), []))
    .toBe('A deployment is waiting for approval on GitHub');
});

it.each([
  ['implementer_failed', 'The implementer failed'], ['reviewer_failed', 'The reviewer failed'],
  ['effect_uncertain', "A change on GitHub couldn't be confirmed"], ['agent_waiting', null],
] as const)('says why a piece blocked on %s waits', (blocker, label) => {
  expect(pieceLabel(piece('p1', { state: 'implementing', blocker }), [])).toBe(label);
});

it('says when a prerequisite PR was closed without merging', () => {
  const dependent = piece('p2', { state: 'blocked', dependsOn: ['p1'], blocker: 'prerequisite_closed' });
  expect(pieceLabel(dependent, [piece('p1', { state: 'closed', issueNumber: 57, prNumber: 61 }), dependent]))
    .toBe('A prerequisite PR was closed without merging');
});

it('offers retryPlanning or recheck after a factory_managed LOCAL_SESSION_TRANSFERRED takeover', () => {
  const duringPlanning = runActions({
    run: run({ state: 'needs_attention', attentionCode: 'LOCAL_SESSION_TRANSFERRED', resumeState: 'planning' }),
    revisions: [], pieces: [],
  });
  expect(duringPlanning.retryPlanning).toEqual({ available: true });
  expect(duringPlanning.recheck).toEqual({ available: false, reasonCode: 'NOTHING_TO_RECHECK' });

  for (const resumeState of ['awaiting_approval', 'filing', 'working', 'waiting_for_merge', 'ready_for_review'] as const) {
    const actions = runActions({
      run: run({ state: 'needs_attention', attentionCode: 'LOCAL_SESSION_TRANSFERRED', resumeState }),
      revisions: [], pieces: [],
    });
    expect(actions.retryPlanning, resumeState).toEqual({ available: false, reasonCode: 'NOT_NEEDED' });
    expect(actions.recheck, resumeState).toEqual({ available: true });
  }
});

it('offers retryPlanning or recheck when a factory_managed run is held with WORKSPACE_ERROR', () => {
  const duringPlanning = runActions({
    run: run({ state: 'needs_attention', attentionCode: 'WORKSPACE_ERROR', resumeState: 'planning' }),
    revisions: [], pieces: [],
  });
  expect(duringPlanning.retryPlanning).toEqual({ available: true });
  expect(duringPlanning.recheck).toEqual({ available: false, reasonCode: 'NOTHING_TO_RECHECK' });

  const duringInitialNoResume = runActions({
    run: run({ state: 'needs_attention', attentionCode: 'WORKSPACE_ERROR', resumeState: null, pull: null }),
    revisions: [], pieces: [],
  });
  expect(duringInitialNoResume.retryPlanning).toEqual({ available: true });
  expect(duringInitialNoResume.recheck).toEqual({ available: false, reasonCode: 'NOTHING_TO_RECHECK' });

  for (const resumeState of ['working', 'resolving_conflicts', 'ready_for_review'] as const) {
    const actions = runActions({
      run: run({ state: 'needs_attention', attentionCode: 'WORKSPACE_ERROR', resumeState }),
      revisions: [], pieces: [],
    });
    expect(actions.retryPlanning, resumeState).toEqual({ available: false, reasonCode: 'NOT_NEEDED' });
    expect(actions.recheck, resumeState).toEqual({ available: true });
  }
});
