import { createHmac } from 'node:crypto';
import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { ApiDto } from '../../shared/api/schemas.js';
import { ApiFailure } from '../http/problems.js';
import { migrate } from '../persistence/migrations.js';
import { createRunEffects } from '../persistence/run-effects.js';
import { createRunStore, type NewRun, type RunStore } from '../persistence/run-store.js';
import type { RunCapabilities } from './capabilities.js';
import { createRunCommands } from './commands.js';
import { runLimits, type Plan, type RunRecord, type WorkMode } from './types.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const alice = { id: 'alice' };
const requestKey = new Uint8Array(32).fill(7);
const plan: Plan = {
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'import cursor', acceptanceChecks: ['tests over 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'docs', acceptanceChecks: [], dependsOn: ['p1'] },
  ],
};
const newRun = (issue: number, patch: Partial<NewRun> = {}): NewRun => ({
  requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
  copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
  requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issue), parentIssueNumber: issue,
  title: 'Fix pagination on large imports', issueUrl: `https://github.com/org/repo/issues/${issue}`, workMode: 'factory_managed',
  planner: { model: 'gpt-5', reasoningEffort: 'high' }, implementer: { model: 'gpt-5', reasoningEffort: 'high' },
  reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
  merger: { model: 'gpt-5', reasoningEffort: null },
  ...patch,
});
const bob = { requesterId: 'bob', connectionId: 'bob-conn', identityId: 'bob-identity', requesterLogin: 'bob', requesterGithubId: '15' };
const startRun = (patch: Partial<ApiDto<'startRun'>> = {}): ApiDto<'startRun'> => ({
  startRequestId: 'start-1', workItemKey: '42', copilotAccountId: 'copilot', workMode: 'factory_managed', ...patch,
});

function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('alice'), ('bob');
    INSERT INTO identities (id,user_id,provider,issuer,subject)
      VALUES ('identity','alice','github','github.com','14'), ('bob-identity','bob','github','github.com','15');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('conn','repo','alice','identity',1), ('bob-conn','repo','bob','bob-identity',1);
  `);
  const clock = { now: 1_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const grants = new Map<string, 'valid' | 'denied' | 'unverified'>([['conn', 'valid'], ['bob-conn', 'valid']]);
  const pullBranch = vi.fn(async (_run: RunRecord): Promise<string | null> => null);
  const admitted: ApiDto<'startRun'>[] = [];
  const capabilities: RunCapabilities = {
    options: () => Promise.reject(new Error('Commands never read run options.')),
    async admit(_requester, _connectionId, input) {
      admitted.push(input);
      await Promise.resolve();
      return newRun(Number(input.workItemKey), { customInstructions: input.customInstructions?.trim() || null });
    },
    offered: () => true,
  };
  const commands = createRunCommands({
    store, effects, capabilities, access: (connectionId) => grants.get(connectionId) ?? 'denied', requestKey,
    pullBranch, now: () => clock.now,
  });
  return { db, clock, store, effects, grants, admitted, pullBranch, commands };
}

// A run whose planner proposed the given number of revisions and awaits the requester.
function awaiting(store: RunStore, revisions = 1, workMode: WorkMode = 'factory_managed') {
  const runId = store.createRun(newRun(42, { workMode }));
  const planner = store.addSession({
    runId, pieceId: null, role: 'planner', workMode, model: 'gpt-5', reasoningEffort: 'high',
    sessionId: 'planner-1', headSha: null, pendingTurnId: null,
  });
  for (let revision = 1; revision <= revisions; revision++) {
    if (revision > 1) store.decideRevision(runId, revision - 1, 'request_changes', 'Split the docs');
    store.appendRevision(runId, plan);
  }
  store.transition(runId, ['planning'], 'awaiting_approval');
  return { runId, planner };
}

// A run working on filed pieces with their sub-issues.
function working(store: RunStore) {
  const runId = store.createRun(newRun(42));
  store.createPieces(runId, plan);
  store.updatePiece(runId, 'p1', { state: 'filed', issueNumber: 57, issueId: 'I_57', issueUrl: 'https://github.com/org/repo/issues/57' });
  store.updatePiece(runId, 'p2', { state: 'blocked', issueNumber: 58, issueId: 'I_58', issueUrl: 'https://github.com/org/repo/issues/58' });
  store.transition(runId, ['planning'], 'working');
  return runId;
}
const session = (runId: string, pieceId: string, role: 'implementer' | 'reviewer') => ({
  runId, pieceId, role, workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: null, sessionId: `${role}-${pieceId}`,
  headSha: role === 'reviewer' ? 'abc123' : null, pendingTurnId: 'turn-1',
} as const);

it('replays a start and rejects a changed reuse', async () => {
  const { db, admitted, commands, store } = fixture();
  const input = startRun({ customInstructions: 'Prefer focused tests.' });
  const accepted = await commands.start(alice, 'conn', input);
  expect(accepted).toEqual({ runId: expect.stringMatching(/^[0-9a-f-]{36}$/), state: 'planning' });
  expect(await commands.start(alice, 'conn', input)).toEqual(accepted);
  expect(admitted).toEqual([input]);
  expect(store.run(accepted.runId)?.customInstructions).toBe('Prefer focused tests.');
  const fingerprint = createHmac('sha256', requestKey).update(JSON.stringify(['start', 'conn', input])).digest('hex');
  expect(db.prepare('SELECT fingerprint FROM run_requests WHERE request_id=?').pluck().get('start-1')).toBe(fingerprint);

  await expect(commands.start(alice, 'conn', startRun({ workItemKey: '43' }))).rejects.toThrow('REQUEST_ID_REUSED');
  await expect(commands.start(alice, 'conn', startRun({ ...input, customInstructions: 'Choose another design.' })))
    .rejects.toThrow('REQUEST_ID_REUSED');
  await expect(commands.start(alice, 'conn-other', input)).rejects.toThrow('REQUEST_ID_REUSED');
  expect(admitted).toHaveLength(1);

  const duplicate = startRun({ startRequestId: 'start-2', workItemKey: '44' });
  const [first, second] = await Promise.all([commands.start(alice, 'conn', duplicate), commands.start(alice, 'conn', duplicate)]);
  expect(second).toEqual(first);
});

it('returns RUN_ALREADY_ACTIVE for a second run on the issue', async () => {
  const { db, commands } = fixture();
  await commands.start(alice, 'conn', startRun());
  await expect(commands.start(alice, 'conn', startRun({ startRequestId: 'start-2' }))).rejects.toThrow('RUN_ALREADY_ACTIVE');
  expect(db.prepare('SELECT request_id FROM run_requests').pluck().all()).toEqual(['start-1']);
});

it('rejects a stale revision with PLAN_REVISION_CHANGED', () => {
  const { store, commands } = fixture();
  const { runId } = awaiting(store, 2);
  expect(() => commands.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'approve' })).toThrow('PLAN_REVISION_CHANGED');
  expect(store.run(runId)?.state).toBe('awaiting_approval');
  expect(store.revisions(runId).at(-1)?.decision).toBeNull();
});

it('closes request changes after revision 3', () => {
  const { store, commands } = fixture();
  const { runId } = awaiting(store, 3);
  const changes = { requestId: 'decision-1', revision: 3, decision: 'request_changes', feedback: 'Split it further' } as const;
  expect(() => commands.decide(alice, runId, changes)).toThrow('PLAN_DECISION_CLOSED');
  expect(store.run(runId)).toMatchObject({ state: 'awaiting_approval', pendingFeedback: null });
});

it('approving files the pieces', () => {
  const { clock, store, commands } = fixture();
  const { runId } = awaiting(store);
  clock.now = 2_000;
  const approve = { requestId: 'decision-1', revision: 1, decision: 'approve' } as const;
  const accepted = commands.decide(alice, runId, approve);
  expect(accepted).toEqual({ operationId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  expect(store.run(runId)).toMatchObject({ state: 'filing', nextPollAt: 2_000 });
  expect(store.pieces(runId).map(({ pieceId, state, dependsOn }) => [pieceId, state, dependsOn])).toEqual([
    ['p1', 'pending', []], ['p2', 'pending', ['p1']],
  ]);
  expect(store.revisions(runId)).toMatchObject([{ revision: 1, decision: 'approve', feedback: null, decidedAt: 2_000 }]);
  expect(store.activeSession(runId, 'planner', null)).toBeUndefined();

  expect(commands.decide(alice, runId, approve)).toEqual(accepted);
  expect(() => commands.decide(alice, runId, { ...approve, decision: 'reject' })).toThrow('REQUEST_ID_REUSED');
  expect(() => commands.decide(alice, runId, { ...approve, requestId: 'decision-2' })).toThrow('PLAN_DECISION_CLOSED');
});

it('approving a GitHub-managed plan starts its pieces without filing', () => {
  const { clock, store, commands } = fixture();
  const { runId } = awaiting(store, 1, 'github_managed');
  clock.now = 2_000;
  commands.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'approve' });
  expect(store.run(runId)).toMatchObject({ state: 'working', nextPollAt: 2_000 });
  expect(store.pieces(runId).map(({ pieceId, state, blocker, issueNumber }) => [pieceId, state, blocker, issueNumber])).toEqual([
    ['p1', 'pending', null, null], ['p2', 'pending', null, null],
  ]);
  expect(store.revisions(runId)).toMatchObject([{ revision: 1, decision: 'approve', decidedAt: 2_000 }]);
  expect(store.activeSession(runId, 'planner', null)).toBeUndefined();
});

it('requests changes on the planner that wrote the plan', () => {
  const { store, commands } = fixture();
  const { runId, planner } = awaiting(store);
  commands.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'request_changes', feedback: 'Split the docs' });
  expect(store.run(runId)).toMatchObject({ state: 'planning', pendingFeedback: 'Split the docs' });
  expect(store.revisions(runId)).toMatchObject([{ decision: 'request_changes', feedback: 'Split the docs' }]);
  expect(store.activeSession(runId, 'planner', null)?.id).toBe(planner.id);
});

it('rejecting ends the run and releases the planner', () => {
  const { store, commands } = fixture();
  const { runId } = awaiting(store, 3);
  commands.decide(alice, runId, { requestId: 'decision-1', revision: 3, decision: 'reject' });
  expect(store.run(runId)?.state).toBe('rejected');
  expect(store.revisions(runId).at(-1)).toMatchObject({ decision: 'reject', feedback: null });
  expect(store.activeSession(runId, 'planner', null)).toBeUndefined();
  expect(store.pieces(runId)).toEqual([]);
});

it('returns PIECE_BUSY while the implementer is active', () => {
  const { store, commands } = fixture();
  const runId = working(store);
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  const implementer = store.addSession(session(runId, 'p1', 'implementer'));
  const retry = { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' };
  expect(() => commands.act(alice, runId, retry)).toThrow('PIECE_BUSY');
  store.updateSession(implementer.id, { active: false });
  commands.act(alice, runId, retry);
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'filed', blocker: null, issueNumber: 57 });

  store.updatePiece(runId, 'p1', { state: 'in_review', blocker: 'reviewer_failed', prNumber: 61, headSha: 'abc123' });
  const reviewer = store.addSession(session(runId, 'p1', 'reviewer'));
  const review = { requestId: 'action-2', action: 'retry_review', pieceId: 'p1' };
  expect(() => commands.act(alice, runId, review)).toThrow('PIECE_BUSY');
  store.updateSession(reviewer.id, { active: false });
  commands.act(alice, runId, review);
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'in_review', blocker: null });
});

it('restarts a closed piece as a new attempt and unblocks the pieces that depend on it', () => {
  const { clock, store, commands } = fixture();
  const runId = working(store);
  store.updatePiece(runId, 'p1', {
    state: 'closed', prNumber: 61, prUrl: 'https://github.com/org/repo/pull/61', headSha: 'abc123', headRef: 'copilot/p1',
    roundsUsed: 2, openFindings: 3, checks: 'failed', checksPassed: 3, checksTotal: 4, checksWaitStartedAt: 1_500, assignedAt: 1_200,
    attempts: 2,
  });
  store.updatePiece(runId, 'p2', { blocker: 'prerequisite_closed' });
  clock.now = 3_000;
  commands.act(alice, runId, { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' });
  // The replacement is attempt 4, whatever happened to attempt 3, so none of its effects repeat the closed pull request's.
  expect(store.pieces(runId)).toMatchObject([
    {
      pieceId: 'p1', state: 'filed', blocker: null, issueNumber: 57, prNumber: null, prUrl: null, headSha: null, headRef: null,
      roundsUsed: 0, openFindings: null, checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null,
      assignedAt: 1_200, attempts: 3,
    },
    { pieceId: 'p2', state: 'blocked', blocker: null },
  ]);
  expect(store.run(runId)?.nextPollAt).toBe(3_000);
  // The closed pull request stays in the piece's history; a replay adds nothing and starts no other attempt.
  const pr61 = { number: 61, url: 'https://github.com/org/repo/pull/61' };
  expect(store.closedPrs(runId)).toEqual(new Map([['p1', [pr61]]]));
  commands.act(alice, runId, { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' });
  expect(store.pieces(runId)[0]?.attempts).toBe(3);
  store.updatePiece(runId, 'p1', { state: 'closed', prNumber: 64, prUrl: 'https://github.com/org/repo/pull/64', headSha: 'def456' });
  commands.act(alice, runId, { requestId: 'action-2', action: 'retry_piece', pieceId: 'p1' });
  expect(store.closedPrs(runId)).toEqual(new Map([['p1', [pr61, { number: 64, url: 'https://github.com/org/repo/pull/64' }]]]));
  expect(store.pieces(runId)[0]?.attempts).toBe(4);
});

it('keeps the pull request and the attempt of a failed piece it retries', () => {
  const { store, commands } = fixture();
  const runId = working(store);
  store.updatePiece(runId, 'p1', { state: 'failed', prNumber: 61, headSha: 'abc123', roundsUsed: 1, attempts: 1 });
  commands.act(alice, runId, { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' });
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'filed', prNumber: 61, headSha: 'abc123', roundsUsed: 1, attempts: 1 });
  expect(store.closedPrs(runId)).toEqual(new Map());
});

it('retrying a GitHub-managed piece asks Copilot to implement it again', () => {
  const { store, commands } = fixture();
  const runId = store.createRun(newRun(42, { workMode: 'github_managed' }));
  store.createPieces(runId, plan);
  store.transition(runId, ['planning'], 'working');
  // The session of a fix failed. A pending piece gets its implement request again, under its next attempt.
  store.updatePiece(runId, 'p1', { state: 'revising', blocker: 'implementer_failed', roundsUsed: 1, attempts: 1, assignedAt: 1_500 });
  commands.act(alice, runId, { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' });
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'pending', blocker: null, roundsUsed: 1, attempts: 1, assignedAt: 1_500 });
});

it("concludes a reopened piece's unsettled effects, which aimed at its closed pull request, and no others", () => {
  const { store, effects, commands } = fixture();
  const runId = working(store);
  const begun = (pieceId: string | null, kind: 'post_comment' | 'approve_workflow_run' | 'create_issue', subject: string) => {
    const effect = effects.reserve({ runId, pieceId, kind, subject, generation: 1 });
    effects.begin(effect.id);
    return effect.id;
  };
  for (const subject of ['findings:p1:1', 'mention:p1:retry-1', 'findings:p2:1']) {
    effects.uncertain(begun(subject.split(':')[1] ?? null, 'post_comment', subject), 'PROVIDER_ERROR');
  }
  begun('p1', 'approve_workflow_run', 'approve:9001:abc123');
  effects.uncertain(begun(null, 'create_issue', 'issue:p1'), 'PROVIDER_ERROR');
  const state = (kind: 'post_comment' | 'approve_workflow_run' | 'create_issue', subject: string) =>
    effects.find(runId, kind, subject)?.state;

  // A failed piece keeps its pull request, so a retry leaves its effects to settle.
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed', prNumber: 61, headSha: 'abc123' });
  commands.act(alice, runId, { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' });
  expect([state('post_comment', 'findings:p1:1'), state('approve_workflow_run', 'approve:9001:abc123')]).toEqual(['uncertain', 'in_flight']);

  store.updatePiece(runId, 'p1', { state: 'closed', blocker: null, prUrl: 'https://github.com/org/repo/pull/61' });
  commands.act(alice, runId, { requestId: 'action-2', action: 'retry_piece', pieceId: 'p1' });
  for (const [kind, subject] of [
    ['post_comment', 'findings:p1:1'], ['post_comment', 'mention:p1:retry-1'], ['approve_workflow_run', 'approve:9001:abc123'],
  ] as const) {
    expect(effects.find(runId, kind, subject), subject).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR' });
  }
  // Another piece's effects, and the run's own, are none of the reopened piece's.
  expect([state('post_comment', 'findings:p2:1'), state('create_issue', 'issue:p1')]).toEqual(['uncertain', 'uncertain']);
});

it('retries planning from scratch', () => {
  const { store, commands } = fixture();
  const runId = store.createRun(newRun(42));
  const planner = store.addSession({
    runId, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high',
    sessionId: 'planner-1', headSha: null, pendingTurnId: 'turn-2',
  });
  store.transition(runId, ['planning'], 'planning', { planCorrectionUsed: true });
  store.block(runId, 'needs_attention', 'PLAN_INVALID', 'The plan had no pieces.');
  const retry = { requestId: 'action-1', action: 'retry_planning' };
  commands.act(alice, runId, retry);
  expect(store.run(runId)).toMatchObject({
    state: 'planning', attentionCode: null, attentionNote: null, planCorrectionUsed: false, resumeState: null,
  });
  expect(store.sessions(runId)).toMatchObject([{ id: planner.id, active: false }]);
  expect(() => commands.act(alice, runId, { ...retry, requestId: 'action-2' })).toThrow('ACTION_UNAVAILABLE');

  store.block(runId, 'needs_attention', 'PLANNING_FAILED');
  commands.act(alice, runId, { ...retry, requestId: 'action-3' });
  expect(store.run(runId)?.state).toBe('planning');
});

it('keeps the planner when planning is retried while it waits for the requester', () => {
  const { store, commands } = fixture();
  const runId = store.createRun(newRun(42));
  const planner = store.addSession({
    runId, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high',
    sessionId: 'planner-1', headSha: null, pendingTurnId: 'turn-1',
  });
  store.transition(runId, ['planning'], 'planning', { planCorrectionUsed: true });
  store.block(runId, 'needs_attention', 'PLANNER_WAITING');
  commands.act(alice, runId, { requestId: 'action-1', action: 'retry_planning' });
  expect(store.run(runId)).toMatchObject({
    state: 'planning', attentionCode: null, attentionNote: null, planCorrectionUsed: true, resumeState: null,
  });
  expect(store.sessions(runId)).toMatchObject([{ id: planner.id, active: true, pendingTurnId: 'turn-1' }]);
});

it('recheck releases failed effects and resumes the run', () => {
  const { clock, store, effects, commands } = fixture();
  const runId = working(store);
  const reserve = (kind: 'create_issue' | 'post_comment', subject: string) => {
    const effect = effects.reserve({ runId, pieceId: null, kind, subject, generation: 1 });
    effects.begin(effect.id);
    return effect.id;
  };
  const failed = reserve('create_issue', 'issue:p2');
  effects.fail(failed, 'ACCESS_DENIED');
  const uncertain = reserve('post_comment', 'comment:plan');
  effects.uncertain(uncertain, 'PROVIDER_ERROR');
  store.updatePiece(runId, 'p1', { blocker: 'effect_uncertain' });
  store.block(runId, 'needs_recovery', 'EFFECT_FAILED', 'GitHub refused: create issue for piece p2');
  clock.now = 4_000;

  commands.act(alice, runId, { requestId: 'action-1', action: 'recheck' });
  expect(effects.find(runId, 'create_issue', 'issue:p2')).toMatchObject({ state: 'reserved', problemCode: null });
  expect(effects.find(runId, 'post_comment', 'comment:plan')).toMatchObject({ state: 'uncertain', problemCode: 'PROVIDER_ERROR' });
  expect(store.pieces(runId)[0]?.blocker).toBeNull();
  expect(store.run(runId)).toMatchObject({ state: 'working', attentionCode: null, attentionNote: null, nextPollAt: 4_000 });
  expect(() => commands.act(alice, runId, { requestId: 'action-2', action: 'recheck' })).toThrow('ACTION_UNAVAILABLE');

  store.updatePiece(runId, 'p2', { blocker: 'effect_uncertain' });
  commands.act(alice, runId, { requestId: 'action-3', action: 'recheck' });
  expect(store.pieces(runId)[1]?.blocker).toBeNull();
  expect(store.run(runId)?.state).toBe('working');
});

it('rechecks a failed conflict stage without exceeding its copied attempt limit', () => {
  const { clock, store, commands } = fixture();
  const runId = working(store);
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, {
    outcome: 'failed', attempts: 3, problemCode: 'CONFLICT_RESOLUTION_TIMEOUT', expectedHeadSha: 'head-1',
  });
  store.transition(runId, ['working'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT', attentionNote: 'Resolution timed out.',
  });

  commands.act(alice, runId, { requestId: 'action-conflict', action: 'recheck' });

  expect(store.run(runId)).toMatchObject({ state: 'resolving_conflicts', attentionCode: null, nextPollAt: clock.now });
  expect(store.conflictStage(runId)).toMatchObject({
    outcome: 'running', attempts: 3, expectedHeadSha: 'head-1', expectedBaseSha: null, problemCode: null,
    manualRecheck: true, deadlineAt: clock.now + runLimits.conflictStageMs,
  });
});

it('preserves the expected base while Recheck follows an outstanding resolver', () => {
  const { store, commands } = fixture();
  const runId = working(store);
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, {
    outcome: 'failed', attempts: 1, problemCode: 'CONFLICT_RESOLUTION_TIMEOUT',
    expectedBaseSha: 'base-1', expectedHeadSha: 'head-1',
  });
  store.addSession({
    runId, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'auto', reasoningEffort: null,
    sessionId: 'resolver-task', headSha: 'head-1', pendingTurnId: 'mention:resolve-conflicts:43:1:base-1:head-1',
  });
  store.transition(runId, ['working'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT', attentionNote: 'Resolution timed out.',
  });

  commands.act(alice, runId, { requestId: 'action-conflict-outstanding', action: 'recheck' });

  expect(store.conflictStage(runId)).toMatchObject({
    outcome: 'running', attempts: 1, expectedBaseSha: 'base-1', expectedHeadSha: 'head-1', manualRecheck: true,
  });
});

it('re-launches only a failed GitHub conflict stage and records one immutable owner attempt', () => {
  const { clock, store, effects, commands } = fixture();
  const runId = store.createRun(newRun(42, {
    workMode: 'github_managed', merger: { model: 'claude-sonnet-4', reasoningEffort: null },
  }));
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, {
    outcome: 'failed', attempts: 3, expectedBaseSha: 'base-1', expectedHeadSha: 'head-1',
    problemCode: 'CONFLICT_CHECKS_FAILED',
  });
  store.transition(runId, ['planning'], 'needs_attention', {
    attentionCode: 'CONFLICT_CHECKS_FAILED', attentionNote: 'Required checks failed.',
  });
  const failedEffect = effects.reserve({
    runId, pieceId: null, kind: 'post_comment', subject: 'mention:resolve-conflicts:43:3:base-1:head-1', generation: 1,
  });
  effects.begin(failedEffect.id);
  effects.fail(failedEffect.id, 'PROVIDER_ERROR');
  const unrelatedEffect = effects.reserve({
    runId, pieceId: null, kind: 'post_comment', subject: 'comment:decision:1', generation: 1,
  });
  effects.begin(unrelatedEffect.id);
  effects.fail(unrelatedEffect.id, 'PROVIDER_ERROR');
  const request = {
    requestId: 'retry-conflicts-1', action: 'retry_conflicts',
    guidance: '  Prefer preserving the asynchronous implementation.  ',
  } as const;

  const accepted = commands.act(alice, runId, request);
  expect(commands.act(alice, runId, request)).toEqual(accepted);
  expect(effects.find(runId, 'post_comment', 'mention:resolve-conflicts:43:3:base-1:head-1')?.state).toBe('reserved');
  expect(effects.find(runId, 'post_comment', 'comment:decision:1')?.state).toBe('failed');
  expect(store.run(runId)).toMatchObject({
    state: 'resolving_conflicts', attentionCode: null, attentionNote: null,
    nextPollAt: clock.now,
  });
  expect(store.conflictStage(runId)).toMatchObject({
    outcome: 'running', attempts: 0, expectedBaseSha: null, expectedHeadSha: 'head-1',
    problemCode: null,
  });
  expect(store.conflictAttempts(runId)).toEqual([{
    runId, attempt: 1, trigger: 'owner', guidance: 'Prefer preserving the asynchronous implementation.',
    mergerModel: 'claude-sonnet-4', observedModel: null, expectedBaseSha: 'base-1', expectedHeadSha: 'head-1',
    state: 'requested', outcome: null, problemCode: null, problemNote: null, createdAt: clock.now, updatedAt: clock.now,
  }]);
  expect(store.activity(runId, 10).map(({ label }) => label))
    .toContain('Conflict resolution retry 1 requested with owner guidance');
  expect(effects.find(runId, 'post_comment', failedEffect.subject)).toMatchObject({ state: 'reserved', problemCode: null });
});

it('numbers later conflict relaunches separately and refuses an active resolver or uncertain request', () => {
  const { store, effects, commands } = fixture();
  const runId = store.createRun(newRun(42, { workMode: 'github_managed' }));
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.startConflictStage(runId, 'head-1');
  const fail = () => {
    store.updateConflictStage(runId, {
      outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED', expectedHeadSha: 'head-1',
    });
    store.transition(runId, ['planning', 'resolving_conflicts'], 'needs_attention', {
      attentionCode: 'CONFLICT_RESOLUTION_FAILED',
    });
  };
  fail();
  commands.act(alice, runId, { requestId: 'retry-1', action: 'retry_conflicts' });
  store.updateConflictStage(runId, {
    outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED', expectedHeadSha: 'head-1',
  });
  store.transition(runId, ['resolving_conflicts'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_FAILED',
  });
  commands.act(alice, runId, { requestId: 'retry-2', action: 'retry_conflicts' });
  expect(store.conflictAttempts(runId).map(({ attempt, trigger, guidance }) => ({ attempt, trigger, guidance }))).toEqual([
    { attempt: 1, trigger: 'owner', guidance: null }, { attempt: 2, trigger: 'owner', guidance: null },
  ]);

  store.updateConflictStage(runId, {
    outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED', expectedHeadSha: 'head-1',
  });
  store.transition(runId, ['resolving_conflicts'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_FAILED',
  });
  const resolver = store.addSession({
    runId, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'gpt-5',
    reasoningEffort: null, sessionId: 'resolver-1', headSha: 'head-1', pendingTurnId: 'mention:resolve-conflicts:43:2:base:head-1',
  });
  expect(() => commands.act(alice, runId, { requestId: 'retry-active', action: 'retry_conflicts' }))
    .toThrow('PIECE_BUSY');
  store.updateSession(resolver.id, { active: false });
  const effect = effects.reserve({
    runId, pieceId: null, kind: 'post_comment', subject: 'mention:resolve-conflicts:43:3:base:head-1', generation: 1,
  });
  effects.begin(effect.id);
  effects.uncertain(effect.id, 'PROVIDER_ERROR');
  expect(() => commands.act(alice, runId, { requestId: 'retry-uncertain', action: 'retry_conflicts' }))
    .toThrow('ACTION_UNAVAILABLE');
  expect(store.conflictAttempts(runId)).toHaveLength(2);
});

it('rejects conflict relaunches without a retryable stage or pull request', () => {
  const { db, store, commands } = fixture();
  const runId = store.createRun(newRun(42, { workMode: 'github_managed' }));
  store.transition(runId, ['planning'], 'needs_attention', { attentionCode: 'CONFLICT_RESOLUTION_FAILED' });
  expect(() => commands.act(alice, runId, { requestId: 'retry-no-pull', action: 'retry_conflicts' }))
    .toThrow('ACTION_UNAVAILABLE');
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  expect(() => commands.act(alice, runId, { requestId: 'retry-no-stage', action: 'retry_conflicts' }))
    .toThrow('ACTION_UNAVAILABLE');
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, { outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED' });
  store.transition(runId, ['needs_attention'], 'needs_attention', { attentionCode: 'PULL_CLOSED' });
  expect(() => commands.act(alice, runId, { requestId: 'retry-closed', action: 'retry_conflicts' }))
    .toThrow('ACTION_UNAVAILABLE');
  db.prepare("UPDATE runs SET work_mode='factory_managed' WHERE id=?").run(runId);
  expect(() => commands.act(alice, runId, { requestId: 'retry-mode', action: 'retry_conflicts' }))
    .toThrow('ACTION_UNAVAILABLE');
});

it('does not offer recheck when migrated pull evidence has no pull number to re-read', () => {
  const { db, store, commands } = fixture();
  const runId = working(store);
  store.transition(runId, ['working'], 'needs_attention', {
    attentionCode: 'PULL_HEAD_INVALID', attentionNote: 'Invalid recorded head.',
  });

  db.prepare("UPDATE runs SET pull_number=NULL,pull_url=NULL,pull_head_sha=NULL WHERE id=?").run(runId);

  expect(() => commands.act(alice, runId, { requestId: 'action-invalid-head', action: 'recheck' }))
    .toThrow('ACTION_UNAVAILABLE');
  expect(store.run(runId)).toMatchObject({ state: 'needs_attention', pull: null });
  expect(store.conflictStage(runId)).toBeUndefined();
});

it('rechecks from validated stage evidence when the stored pull head is malformed', () => {
  const { db, store, commands } = fixture();
  const runId = working(store);
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, { outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED', expectedHeadSha: 'head-2' });
  store.transition(runId, ['working'], 'needs_attention', { attentionCode: 'CONFLICT_RESOLUTION_FAILED' });
  db.prepare('UPDATE runs SET pull_head_sha=? WHERE id=?').run('', runId);
  commands.act(alice, runId, { requestId: 'action-recheck-valid-head', action: 'recheck' });
  expect(store.conflictStage(runId)).toMatchObject({ outcome: 'running', expectedHeadSha: 'head-2' });
});

it('rechecks a later conflict failure from validated stage head evidence, not malformed run evidence', () => {
  const { db, store, commands } = fixture();
  const runId = working(store);
  const validHead = 'validated-head';
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: validHead });
  store.transition(runId, ['working'], 'needs_attention', {
    attentionCode: 'PULL_HEAD_INVALID', attentionNote: 'Invalid recorded head.',
  });
  db.prepare('UPDATE runs SET pull_head_sha=? WHERE id=?').run('x'.repeat(201), runId);

  commands.act(alice, runId, { requestId: 'action-invalid-head-1', action: 'recheck' });
  store.startConflictStage(runId, validHead);
  store.updateConflictStage(runId, {
    outcome: 'failed', attempts: 1, problemCode: 'CONFLICT_RESOLUTION_FAILED', expectedHeadSha: validHead,
  });
  store.transition(runId, ['resolving_conflicts'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_FAILED', attentionNote: 'Resolver failed.',
  });

  expect(() => commands.act(alice, runId, { requestId: 'action-invalid-head-2', action: 'recheck' })).not.toThrow();
  expect(store.conflictStage(runId)).toMatchObject({
    outcome: 'running', attempts: 1, expectedHeadSha: validHead, manualRecheck: true,
  });
});

it('hands a run parked on its pieces back to the engine after a retry or a recheck', () => {
  const { clock, store, commands } = fixture();
  const runId = working(store);
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  store.block(runId, 'needs_attention', 'PIECES_BLOCKED');
  store.schedule(runId, 60_000);
  clock.now = 6_000;
  expect(store.nextDue(6_000)).toBeUndefined();
  commands.act(alice, runId, { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' });
  expect(store.run(runId)).toMatchObject({ state: 'working', resumeState: null, attentionCode: null, nextPollAt: 6_000 });
  expect(store.nextDue(6_000)?.id).toBe(runId);

  store.updatePiece(runId, 'p1', { state: 'in_review', blocker: 'reviewer_failed', prNumber: 61, headSha: 'abc123' });
  store.block(runId, 'needs_attention', 'PIECES_BLOCKED');
  commands.act(alice, runId, { requestId: 'action-2', action: 'retry_review', pieceId: 'p1' });
  expect(store.run(runId)?.state).toBe('working');

  store.updatePiece(runId, 'p1', { blocker: 'effect_uncertain' });
  store.block(runId, 'needs_attention', 'PIECES_BLOCKED');
  commands.act(alice, runId, { requestId: 'action-3', action: 'recheck' });
  expect(store.run(runId)?.state).toBe('working');

  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  store.block(runId, 'needs_recovery', 'EFFECT_UNCERTAIN', "Couldn't confirm: create issue for piece p2");
  commands.act(alice, runId, { requestId: 'action-4', action: 'retry_piece', pieceId: 'p1' });
  expect(store.run(runId)).toMatchObject({ state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN' });
});

it('refuses an action that is not available with ACTION_UNAVAILABLE', () => {
  const { store, commands } = fixture();
  const runId = working(store);
  for (const input of [
    { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' },
    { requestId: 'action-2', action: 'retry_review', pieceId: 'p1' },
    { requestId: 'action-3', action: 'retry_piece', pieceId: 'p9' },
    { requestId: 'action-4', action: 'retry_planning' },
  ]) {
    expect(() => commands.act(alice, runId, input)).toThrow('ACTION_UNAVAILABLE');
  }
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  store.addSession(session(runId, 'p1', 'implementer'));
  store.transition(runId, ['working'], 'stopping');
  expect(() => commands.act(alice, runId, { requestId: 'action-5', action: 'retry_piece', pieceId: 'p1' })).toThrow('ACTION_UNAVAILABLE');
});

it('stops a run with an idempotent request, readable as a stop', async () => {
  const { clock, store, commands } = fixture();
  const { runId } = awaiting(store);
  clock.now = 5_000;
  const input = { requestId: 'stop-1', confirmed: true, disposition: null } as const;
  const first = await commands.stop(alice, runId, input);
  expect(first).toEqual({ operationId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  expect(store.run(runId)).toMatchObject({
    state: 'stopping', nextPollAt: 5_000, stopDisposition: null, stopCleanupState: 'succeeded',
  });
  const second = await commands.stop(alice, runId, input);
  expect(second.operationId).toBe(first.operationId);
  await expect(commands.stop(alice, runId, {
    requestId: 'stop-other', confirmed: true, disposition: null,
  })).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(store.run(runId)).toMatchObject({ stopDisposition: null, stopCleanupState: 'succeeded' });
  for (const { operationId } of [first, second]) {
    expect(store.operation(operationId)).toEqual({ requesterId: 'alice', kind: 'stop', runId });
  }
  store.transition(runId, ['stopping'], 'stopped');
  await expect(commands.stop(alice, runId, { ...input, requestId: 'stop-2' })).rejects.toThrow('ACTION_UNAVAILABLE');
});

it('persists a PR stop disposition idempotently and validates no-PR requests', async () => {
  const { store, commands, pullBranch } = fixture();
  const noPull = awaiting(store).runId;
  await expect(commands.stop(alice, noPull, {
    requestId: 'stop-pr', confirmed: true, disposition: 'draft',
  })).rejects.toThrow('INVALID_REQUEST');
  expect(store.run(noPull)?.state).not.toBe('stopping');

  const withPull = store.createRun(newRun(43, { workMode: 'github_managed' }));
  store.setPull(withPull, {
    number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'abc', headRef: 'copilot/issue-43',
  });
  const first = await commands.stop(alice, withPull, {
    requestId: 'stop-pr', confirmed: true, disposition: 'abandon',
  });
  expect(await commands.stop(alice, withPull, {
    requestId: 'stop-pr', confirmed: true, disposition: 'abandon',
  })).toEqual(first);
  await expect(commands.stop(alice, withPull, {
    requestId: 'stop-pr', confirmed: true, disposition: 'close',
  })).rejects.toThrow('REQUEST_ID_REUSED');
  expect(pullBranch).not.toHaveBeenCalled();
  expect(store.run(withPull)).toMatchObject({
    state: 'stopping', stopDisposition: 'abandon', stopPullBranch: 'copilot/issue-43',
    stopCleanupState: 'pending', stopCleanupMessage: null,
  });
  await expect(commands.stop(alice, withPull, {
    requestId: 'stop-null', confirmed: true, disposition: null,
  })).rejects.toThrow('INVALID_REQUEST');
});

it('hydrates a legacy PR branch before accepting Abandon', async () => {
  const { store, commands, pullBranch } = fixture();
  const runId = store.createRun(newRun(43, { workMode: 'github_managed' }));
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'abc' });
  pullBranch.mockResolvedValueOnce('copilot/legacy-43');
  await expect(commands.stop(alice, runId, {
    requestId: 'stop-legacy', confirmed: true, disposition: 'abandon',
  })).resolves.toEqual({ operationId: expect.any(String) });
  expect(pullBranch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    id: runId, pull: expect.objectContaining({ number: 43 }),
  }));
  expect(store.run(runId)).toMatchObject({
    state: 'stopping', stopDisposition: 'abandon', stopPullBranch: 'copilot/legacy-43',
  });
});

it('stops a legacy Abandon when the live PR is already missing', async () => {
  const { store, commands } = fixture();
  const runId = store.createRun(newRun(43, { workMode: 'github_managed' }));
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'abc' });
  await expect(commands.stop(alice, runId, {
    requestId: 'stop-legacy', confirmed: true, disposition: 'abandon',
  })).resolves.toEqual({ operationId: expect.any(String) });
  expect(store.run(runId)).toMatchObject({
    state: 'stopping', stopDisposition: 'abandon', stopPullBranch: null, stopCleanupState: 'pending',
  });
});

it.each(['draft', 'close'] as const)('stops a legacy run with %s without reading its branch', async (disposition) => {
  const { store, commands, pullBranch } = fixture();
  const runId = store.createRun(newRun(43, { workMode: 'github_managed' }));
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'abc' });
  pullBranch.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
  await expect(commands.stop(alice, runId, {
    requestId: `stop-${disposition}`, confirmed: true, disposition,
  })).resolves.toEqual({ operationId: expect.any(String) });
  expect(pullBranch).not.toHaveBeenCalled();
  expect(store.run(runId)).toMatchObject({
    state: 'stopping', stopDisposition: disposition, stopPullBranch: null, stopCleanupState: 'pending',
  });
});

it('stops a legacy run safely when its live branch cannot be read', async () => {
  const { store, commands, pullBranch } = fixture();
  const runId = store.createRun(newRun(43, { workMode: 'github_managed' }));
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'abc' });
  pullBranch.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
  await expect(commands.stop(alice, runId, {
    requestId: 'stop-legacy', confirmed: true, disposition: 'abandon',
  })).resolves.toEqual({ operationId: expect.any(String) });
  expect(store.run(runId)).toMatchObject({
    state: 'stopping', stopDisposition: 'abandon', stopPullBranch: null, stopCleanupState: 'pending',
  });
});

it("hides another requester's run", async () => {
  const { store, grants, commands } = fixture();
  const theirs = store.createRun(newRun(43, bob));
  const mine = awaiting(store).runId;
  const decision = { requestId: 'decision-1', revision: 1, decision: 'approve' } as const;
  for (const runId of [theirs, 'missing']) {
    expect(() => commands.decide(alice, runId, decision)).toThrow('NOT_FOUND');
    expect(() => commands.act(alice, runId, { requestId: 'action-1', action: 'recheck' })).toThrow('NOT_FOUND');
    await expect(commands.stop(alice, runId, { requestId: 'stop-1', confirmed: true, disposition: null })).rejects.toThrow('NOT_FOUND');
  }
  grants.set('conn', 'denied');
  expect(() => commands.decide(alice, mine, decision)).toThrow('NOT_FOUND');
  await expect(commands.stop(alice, mine, { requestId: 'stop-2', confirmed: true, disposition: null })).rejects.toThrow('NOT_FOUND');
  grants.set('conn', 'unverified');
  commands.decide(alice, mine, decision);
  expect(store.run(mine)?.state).toBe('filing');
  expect(store.run(theirs)?.state).toBe('planning');
});

it('records retry guidance when provided and skips a piece while abandoning its unsettled effects and unblocking dependents', () => {
  const { store, effects, commands } = fixture();
  const threePiecePlan: Plan = {
    summary: 'Three pieces.',
    pieces: [
      { id: 'p1', title: 'First', scope: 's1', acceptanceChecks: [], dependsOn: [] },
      { id: 'p2', title: 'Second', scope: 's2', acceptanceChecks: [], dependsOn: ['p1'] },
      { id: 'p3', title: 'Third', scope: 's3', acceptanceChecks: [], dependsOn: [] },
    ],
  };
  const runId = store.createRun(newRun(42));
  store.createPieces(runId, threePiecePlan);
  store.transition(runId, ['planning'], 'working');

  // Retry with trimmed guidance records retryGuidance and an activity note.
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  commands.act(alice, runId, {
    requestId: 'retry-guidance-1', action: 'retry_piece', pieceId: 'p1', guidance: '  Handle empty arrays  ',
  });
  expect(store.pieces(runId).find((p) => p.pieceId === 'p1')?.retryGuidance).toBe('Handle empty arrays');
  expect(store.activity(runId, 10).some((row) => row.label === 'Retry requested with additional context')).toBe(true);

  // Skip p1: abandons p1's non-failed unsettled effects, leaves failed effects and other pieces' effects alone,
  // clears prerequisite_closed only on dependents of p1, and resumes a parked run.
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  store.updatePiece(runId, 'p2', { state: 'blocked', blocker: 'prerequisite_closed' });
  store.updatePiece(runId, 'p3', { state: 'blocked', blocker: 'prerequisite_closed' });
  const p1Uncertain = effects.reserve({ runId, pieceId: 'p1', kind: 'assign_copilot', subject: 'assign:p1:1', generation: 1 });
  effects.begin(p1Uncertain.id);
  effects.uncertain(p1Uncertain.id, 'PROVIDER_ERROR');
  const p1Failed = effects.reserve({ runId, pieceId: 'p1', kind: 'post_comment', subject: 'comment:p1:1', generation: 1 });
  effects.begin(p1Failed.id);
  effects.fail(p1Failed.id, 'INVALID_REQUEST');
  const p2Uncertain = effects.reserve({ runId, pieceId: 'p2', kind: 'assign_copilot', subject: 'assign:p2:1', generation: 1 });
  effects.begin(p2Uncertain.id);
  effects.uncertain(p2Uncertain.id, 'PROVIDER_ERROR');
  store.block(runId, 'needs_attention', 'PIECES_BLOCKED');

  commands.act(alice, runId, { requestId: 'skip-1', action: 'skip_piece', pieceId: 'p1' });
  expect(store.run(runId)?.state).toBe('working');
  expect(store.pieces(runId).map(({ pieceId, state, blocker }) => [pieceId, state, blocker])).toEqual([
    ['p1', 'skipped', null],
    ['p2', 'blocked', null],
    ['p3', 'blocked', 'prerequisite_closed'],
  ]);
  expect(effects.find(runId, 'assign_copilot', 'assign:p1:1')?.state).toBe('failed');
  expect(effects.find(runId, 'post_comment', 'comment:p1:1')?.state).toBe('failed');
  expect(effects.find(runId, 'assign_copilot', 'assign:p2:1')?.state).toBe('uncertain');
  expect(store.activity(runId, 10).some((row) => row.label === 'Piece 1 skipped')).toBe(true);
});

it('reserves the next visual-evidence retry subject idempotently and rejects concurrent or uncertain attempts', () => {
  const { store, effects, commands } = fixture();
  const runId = store.createRun({ ...newRun(42), workMode: 'github_managed' });
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.transition(runId, ['planning'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Missing screenshots.',
  });
  const prior = effects.reserve({
    runId, pieceId: null, kind: 'post_comment', subject: 'mention:visual-evidence:43:1', generation: 1,
  });
  effects.begin(prior.id);
  effects.confirm(prior.id, 'IC_1');

  const first = commands.act(alice, runId, { requestId: 've-retry-1', action: 'retry_visual_evidence' });
  expect(commands.act(alice, runId, { requestId: 've-retry-1', action: 'retry_visual_evidence' })).toEqual(first);
  const active = store.activeSession(runId, 'resolver', null);
  expect(active).toMatchObject({ pendingTurnId: 'mention:visual-evidence:43:2', headSha: 'head-1', model: 'auto' });
  expect(() => commands.act(alice, runId, { requestId: 've-retry-2', action: 'retry_visual_evidence' })).toThrow('PIECE_BUSY');

  // Once the session ends and an uncertain visual-evidence effect exists, retry is blocked until settled.
  store.updateSession(active!.id, { active: false, pendingTurnId: null });
  const uncertainEff = effects.reserve({
    runId, pieceId: null, kind: 'post_comment', subject: 'mention:visual-evidence:43:2', generation: 1,
  });
  effects.begin(uncertainEff.id);
  effects.uncertain(uncertainEff.id, 'PROVIDER_ERROR');
  expect(() => commands.act(alice, runId, { requestId: 've-retry-3', action: 'retry_visual_evidence' })).toThrow('ACTION_UNAVAILABLE');

  // After failing/settling that effect, a new retry reserves :3.
  effects.abandon(uncertainEff.id, 'PROVIDER_ERROR');
  commands.act(alice, runId, { requestId: 've-retry-4', action: 'retry_visual_evidence' });
  expect(store.activeSession(runId, 'resolver', null)?.pendingTurnId).toBe('mention:visual-evidence:43:3');
});
