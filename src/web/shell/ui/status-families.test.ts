import { expect, it } from 'vitest';
import { agentStatus, pieceStatus, reasonStatus, runListStatus, runStatus, taskStatus } from './status-families.js';

// Every value the API sends today, copied from src/shared/api/schemas.ts.
const taskStates = ['queued', 'starting', 'running', 'waiting_input', 'publishing', 'stopping', 'needs_auth', 'needs_recovery',
  'unverified', 'completed', 'stopped', 'failed'];
const runStates = ['planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge', 'ready_for_review', 'completed',
  'needs_attention', 'needs_auth', 'needs_recovery', 'stopping', 'rejected', 'stopped', 'failed'];
const pieceStates = ['pending', 'filed', 'blocked', 'implementing', 'in_review', 'revising', 'ready', 'merged', 'closed', 'failed',
  'needs_recovery', 'skipped'];
const pieceBlockers = ['implementer_failed', 'agent_waiting', 'reviewer_failed', 'effect_uncertain', 'prerequisite_closed',
  'workflow_approval', 'deployment_approval'];
const agentStates = ['queued', 'in_progress', 'completed', 'failed', 'idle', 'waiting_for_user', 'timed_out', 'cancelled'];
// Every held run's reason that the reason table names.
const reasons = ['PLANNER_WAITING', 'PLAN_INVALID', 'PLANNING_FAILED', 'PIECES_BLOCKED', 'RUNS_DISABLED', 'EFFECT_FAILED',
  'EFFECT_UNCERTAIN', 'PULL_CLOSED', 'PLAN_UNCHANGED', 'REAUTH_REQUIRED', 'ACCESS_LOST', 'ACCOUNT_CHANGED', 'GENERATION_ADVANCED',
  'CONNECTION_REMOVED', 'ISSUE_GONE', 'REPOSITORY_GONE'];

const read = {
  task: taskStatus,
  run: (state: string) => runStatus(state),
  piece: (state: string) => pieceStatus({ state, blocker: null }),
  blocker: (blocker: string) => pieceStatus({ state: 'filed', blocker }),
  agent: agentStatus,
  reason: (code: string) => reasonStatus(code, []),
};
type Kind = keyof typeof read;
const values = (kind: Kind, list: readonly string[]) => list.map((value): [Kind, string] => [kind, value]);
const known = [
  ...values('task', taskStates), ...values('run', runStates), ...values('piece', pieceStates),
  ...values('blocker', pieceBlockers), ...values('agent', agentStates), ...values('reason', reasons),
];

it.each(known)('reads the %s value %s in words', (kind, value) => {
  const { family, label } = read[kind](value);
  expect(family === 'unknown').toBe(value === 'unverified');
  expect(label).not.toContain('_');
});

it('keeps amber for the decisions a person owes', () => {
  expect(known.filter(([kind, value]) => read[kind](value).family === 'decision')).toEqual([
    ['task', 'waiting_input'], ['run', 'awaiting_approval'], ['run', 'waiting_for_merge'], ['blocker', 'agent_waiting'],
    ['blocker', 'workflow_approval'], ['blocker', 'deployment_approval'], ['agent', 'waiting_for_user'], ['reason', 'PLANNER_WAITING'],
  ]);
});

it('reads a merge as a decision, and a held run in a list as the neutral Needs you', () => {
  expect(runStatus('waiting_for_merge')).toEqual({ family: 'decision', label: 'Merge needed' });
  expect(runStatus('resolving_conflicts')).toEqual({ family: 'working', label: 'Resolving conflicts' });
  expect(runStatus('waiting_for_merge', { attention: null, pieces: [] })).toEqual({ family: 'decision', label: 'Merge needed' });
  expect(runStatus('needs_attention')).toEqual({ family: 'action', label: 'Needs you' });
});

it('marks a posted piece decision as a decision, a scope hold as an action, and accepted risk as history', () => {
  const piece = { state: 'in_review', blocker: null, decisionId: 'decision' };
  expect(pieceStatus(piece)).toEqual({ family: 'decision', label: 'Needs your decision' });
  expect(runStatus('needs_attention', { attention: { code: 'PIECE_DECISION_REQUIRED' }, pieces: [piece] }))
    .toEqual({ family: 'decision', label: 'Needs your decision' });
  for (const code of ['PHASE_SCOPE_INVALID', 'PHASE_DIFF_INCOMPLETE']) {
    expect(reasonStatus(code, [piece]).family).toBe('action');
  }
  expect(pieceStatus({ ...piece, holdId: 'hold' }).family).toBe('action');
  expect(pieceStatus({ ...piece, state: 'ready', acceptedRisk: true, label: 'No checks' }))
    .toEqual({ family: 'ready', label: 'Risk accepted' });
  expect(pieceStatus({ ...piece, state: 'archived' }).family).toBe('unknown');
  expect(pieceStatus({ ...piece, blocker: 'unknown_blocker' }).family).toBe('unknown');
  expect(pieceStatus({ ...piece, state: 'merged', acceptedRisk: true }).family).toBe('done');
});

it('does not ask for a decision on a superseded hold or a historical acceptance', () => {
  const attention = { code: 'PIECE_DECISION_REQUIRED' };
  const pieces = [
    { state: 'ready', blocker: null, decisionId: 'accepted', acceptedRisk: true },
    { state: 'in_review', blocker: null, decisionId: null },
  ];
  expect(reasonStatus(attention.code, pieces)).toEqual({ family: 'waiting', label: 'No current decision on this device' });
  expect(runStatus('needs_attention', { attention, pieces })).toEqual({ family: 'waiting', label: 'Waiting' });
});

it('refines only piece decision holds in run lists', () => {
  const run = { state: 'needs_attention', attention: { code: 'PIECE_DECISION_REQUIRED' } };
  const piece = { state: 'in_review', blocker: null, decisionId: null };
  expect(runListStatus({ ...run, pieces: [piece] })).toEqual({ family: 'waiting', label: 'Waiting' });
  expect(runListStatus({ ...run, pieces: [{ ...piece, decisionId: 'current' }] }))
    .toEqual({ family: 'decision', label: 'Needs your decision' });
  expect(runListStatus({ ...run, attention: { code: 'PIECES_BLOCKED' }, pieces: [piece] }))
    .toEqual({ family: 'action', label: 'Needs you' });
});

it('reads a held run as a decision when any of its pieces is one', () => {
  const pieces = [{ state: 'in_review', blocker: 'deployment_approval' }, { state: 'failed', blocker: 'implementer_failed' }];
  expect(runStatus('needs_attention', { attention: { code: 'PIECES_BLOCKED' }, pieces }))
    .toEqual({ family: 'decision', label: 'Needs your decision' });
});

it('reads a held run as Waiting when only others can move it', () => {
  const pieces = [{ state: 'blocked', blocker: null }];
  expect(runStatus('needs_attention', { attention: { code: 'PIECES_BLOCKED' }, pieces }))
    .toEqual({ family: 'waiting', label: 'Waiting' });
  expect(reasonStatus('PIECES_BLOCKED', pieces)).toEqual({ family: 'waiting', label: 'Waiting for others on GitHub' });
});

it('keeps a held run in Needs you while one of its pieces is unknown', () => {
  const pieces = [{ state: 'blocked', blocker: null }, { state: 'archived', blocker: null }];
  expect(reasonStatus('PIECES_BLOCKED', pieces)).toEqual({ family: 'action', label: 'The piece in progress needs you' });
  expect(runStatus('needs_attention', { attention: { code: 'PIECES_BLOCKED' }, pieces }))
    .toEqual({ family: 'action', label: 'Needs you' });
});

it('reads a run catching up after a reconnect as Waiting', () => {
  expect(runStatus('needs_auth', { attention: { code: 'GENERATION_ADVANCED' }, pieces: [] }))
    .toEqual({ family: 'waiting', label: 'Waiting' });
});

it('reads a run that ended as failed or stopped', () => {
  expect(reasonStatus('ISSUE_GONE', [])).toEqual({ family: 'failed', label: 'The issue no longer exists' });
  expect(reasonStatus('CONNECTION_REMOVED', []))
    .toEqual({ family: 'stopped', label: 'The repository was disconnected, so the run stopped' });
});

it('reads the GitHub-native reasons as actions', () => {
  expect(reasonStatus('PULL_CLOSED', [])).toEqual({ family: 'action', label: 'The pull request was closed without merging' });
  expect(reasonStatus('PLAN_UNCHANGED', [])).toEqual({ family: 'action', label: "Copilot didn't change the plan" });
  expect(reasonStatus('CONFLICT_MARKERS_PRESENT', [])).toEqual({ family: 'action', label: 'Conflict markers remain' });
  expect(reasonStatus('VISUAL_EVIDENCE_INVALID', [])).toEqual({ family: 'action', label: 'Visual evidence needed' });
  expect(reasonStatus('PLAN_INCOMPATIBLE', [])).toEqual({ family: 'action', label: 'Incompatible plan schema' });
  expect(reasonStatus('LOCAL_SESSION_TIMEOUT', [])).toEqual({ family: 'action', label: 'Local Copilot SDK session timed out' });
  expect(reasonStatus('LOCAL_SESSION_INTERRUPTED', [])).toEqual({ family: 'action', label: 'Local Copilot SDK session was interrupted' });
  expect(reasonStatus('WORKSPACE_ERROR', [])).toEqual({ family: 'action', label: 'Local workspace could not be prepared' });
  expect(reasonStatus('WORKSPACE_DIVERGED', [])).toEqual({ family: 'action', label: 'Run branch diverged from local workspace' });
  expect(reasonStatus('FORBIDDEN_PATH_MODIFIED', [])).toEqual({ family: 'action', label: 'Protected path modified' });
});

it.each([
  ...values('task', ['archiving', 'constructor', 'toString']), ...values('run', ['paused', 'constructor', 'toString']),
  ...values('piece', ['archived', 'constructor', 'toString']), ...values('blocker', ['constructor', 'toString']),
  ...values('agent', ['suspended', 'constructor', 'toString']),
])('reads the %s value %s, which no table lists, as Unknown state', (kind, value) => {
  expect(read[kind](value)).toEqual({ family: 'unknown', label: 'Unknown state' });
});

it.each(['NEW_REASON', 'constructor', 'toString'])('reads the reason %s as not recognized', (code) => {
  expect(reasonStatus(code, [])).toEqual({ family: 'unknown', label: 'Needs you · reason not recognized' });
});

it("reads a held run without a reason it knows as unknown, in the table's words", () => {
  expect(runStatus('needs_attention', { attention: { code: 'NEW_REASON' }, pieces: [] }))
    .toEqual({ family: 'unknown', label: 'Needs you' });
  expect(runStatus('needs_recovery', { attention: null, pieces: [] })).toEqual({ family: 'unknown', label: 'Needs recovery' });
});

it('reads a Copilot task not observed yet as unknown', () => {
  expect(agentStatus(null)).toEqual({ family: 'unknown', label: 'Not observed yet' });
});

it("keeps the server's words for a piece, and reads a failed piece as failed", () => {
  const label = 'A deployment is waiting for approval on GitHub';
  expect(pieceStatus({ state: 'pending', blocker: null })).toEqual({ family: 'waiting', label: 'Not started' });
  expect(pieceStatus({ state: 'in_review', blocker: 'deployment_approval', label })).toEqual({ family: 'decision', label });
  expect(pieceStatus({ state: 'failed', blocker: 'implementer_failed' })).toEqual({ family: 'failed', label: 'Failed' });
  expect(pieceStatus({ state: 'failed', blocker: 'new_blocker' })).toEqual({ family: 'failed', label: 'Failed' });
});

it('reads a piece with a state or blocker it does not know as Unknown state, never amber', () => {
  expect(pieceStatus({ state: 'in_review', blocker: 'new_blocker' })).toEqual({ family: 'unknown', label: 'Unknown state' });
  expect(pieceStatus({ state: 'needs_recovery', blocker: 'new_blocker' })).toEqual({ family: 'unknown', label: 'Unknown state' });
  expect(pieceStatus({ state: 'archived', blocker: 'agent_waiting' })).toEqual({ family: 'unknown', label: 'Unknown state' });
  expect(pieceStatus({ state: 'archived', blocker: null, label: 'Archived on GitHub' }))
    .toEqual({ family: 'unknown', label: 'Archived on GitHub' });
});
