import SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { afterEach, expect, it } from 'vitest';
import { ApiSchemas, type ApiDto } from '../../shared/api/schemas.js';
import { migrate } from '../persistence/migrations.js';
import { createRunEffects } from '../persistence/run-effects.js';
import { createRunStore, type NewRun, type NewSession, type RunStore } from '../persistence/run-store.js';
import { createCursorCodec } from '../repositories/cursors.js';
import { createRunReads } from './reads.js';
import type { Plan } from './types.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const alice = { id: 'alice' };
const cursorKey = new Uint8Array(32).fill(3);
const plan: Plan = {
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'import cursor', acceptanceChecks: ['tests over 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'docs', acceptanceChecks: [], dependsOn: ['p1'] },
  ],
};
const revised: Plan = { summary: 'Encode the cursor only.', pieces: plan.pieces.slice(0, 1) };
const newRun = (issue: number, patch: Partial<NewRun> = {}): NewRun => ({
  requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
  copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
  requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issue), parentIssueNumber: issue,
  title: `Issue ${issue}`, issueUrl: `https://github.com/org/repo/issues/${issue}`, workMode: 'factory_managed',
  implementer: { model: 'gpt-5', reasoningEffort: 'high' }, reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
  ...patch,
});
const bob = { requesterId: 'bob', connectionId: 'bob-conn', identityId: 'bob-identity', requesterLogin: 'bob', requesterGithubId: '15' };
const elsewhere = { connectionId: 'conn-other', repoId: 'other' };
const emptyStatistics = {
  activeTasks: 0, completed: 0, stopped: 0, failed: 0, draftPrs: 0, credits: { measured: null, unmeasuredTasks: 0 },
  repositories: [], weekly: [],
};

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
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo'),
        ('other','github','github.com','5','8','https://github.com/org/other');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('conn','repo','alice','identity',1), ('conn-other','other','alice','identity',1), ('bob-conn','repo','bob','bob-identity',1);
  `);
  const clock = { now: 1_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const grants = new Map<string, 'valid' | 'denied' | 'unverified'>([['conn', 'valid'], ['conn-other', 'valid'], ['bob-conn', 'valid']]);
  const reads = createRunReads({
    store, effects, access: (connectionId) => grants.get(connectionId) ?? 'denied', cursorKey, now: () => clock.now,
  });
  const create = (issue: number, at: number, patch: Partial<NewRun> = {}) => {
    clock.now = at;
    return store.createRun(newRun(issue, patch));
  };
  return { clock, store, grants, reads, create };
}

const session = (runId: string, pieceId: string | null, role: 'planner' | 'implementer' | 'reviewer', sessionId: string): NewSession => ({
  runId, pieceId, role, workMode: 'factory_managed', model: role === 'reviewer' ? 'claude-sonnet-4' : 'gpt-5', reasoningEffort: null,
  sessionId, headSha: role === 'reviewer' ? 'abc123' : null, pendingTurnId: null,
});

// A run working on two filed pieces: p1 has a pull request in review, and p2 waits for it.
function working(store: RunStore, runId: string) {
  store.appendRevision(runId, plan);
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  store.updatePiece(runId, 'p1', {
    state: 'in_review', issueNumber: 57, issueId: 'I_57', issueUrl: 'https://github.com/org/repo/issues/57',
    prNumber: 61, prUrl: 'https://github.com/org/repo/pull/61', headSha: 'abc123', headRef: 'copilot/p1', checks: 'pending',
  });
  store.updatePiece(runId, 'p2', { state: 'blocked', issueNumber: 58, issueId: 'I_58', issueUrl: 'https://github.com/org/repo/issues/58' });
  store.transition(runId, ['planning'], 'working');
}

it('pages active runs with a signed cursor', () => {
  const { store, reads, create } = fixture();
  const oldest = create(41, 1_000);
  const tied = [create(42, 2_000), create(43, 2_000)].sort();
  const newest = create(44, 3_000);
  store.transition(create(45, 4_000), ['planning'], 'stopped');
  create(46, 5_000, elsewhere);
  create(47, 6_000, bob);

  const first = reads.list(alice, 'conn', { state: 'active', limit: '2' });
  expect(Value.Check(ApiSchemas.runs, first)).toBe(true);
  expect(first.items.map(({ runId }) => runId)).toEqual([newest, tied[0]]);
  expect(first.items[0]).toEqual({
    runId: newest, connectionId: 'conn', repoId: 'repo', workItemKey: '44', title: 'Issue 44',
    issueUrl: 'https://github.com/org/repo/issues/44', state: 'planning', workMode: 'factory_managed',
    createdAt: '1970-01-01T00:00:03.000Z', updatedAt: '1970-01-01T00:00:03.000Z', pieces: { total: 0, ready: 0, merged: 0 },
    usage: { aiCredits: null, premiumRequests: null, unmeasuredSessions: 0 },
  });
  const cursor = first.nextCursor;
  expect(cursor).toEqual(expect.any(String));
  const second = reads.list(alice, 'conn', { state: 'active', limit: '2', ...(cursor && { cursor }) });
  expect(second).toMatchObject({ nextCursor: null });
  expect(second.items.map(({ runId }) => runId)).toEqual([tied[1], oldest]);
  expect(reads.list(alice, 'conn', { state: 'active' }).items).toHaveLength(4);
});

it('rejects a tampered cursor', () => {
  const { reads, create } = fixture();
  create(41, 1_000);
  create(42, 2_000);
  const cursor = reads.list(alice, 'conn', { state: 'active', limit: '1' }).nextCursor ?? '';
  const [payload, signature] = cursor.split('.');
  const forged = Buffer.from(JSON.stringify({ createdAt: 9_999, id: 'other' })).toString('base64url');
  for (const tampered of [
    `${forged}.${signature}`, `${payload}.${forged}`, `${payload}`, `${payload}.`, `${cursor}.${signature}`,
    createCursorCodec(cursorKey).encode('active-runs', 'revision', 1),
  ]) {
    expect(() => reads.list(alice, 'conn', { state: 'active', cursor: tampered })).toThrow('INVALID_REQUEST');
  }
});

it('hides runs the requester cannot see', () => {
  const { store, grants, reads, create } = fixture();
  const theirs = create(43, 1_000, bob);
  const mine = create(42, 2_000);
  expect(() => reads.detail(alice, theirs)).toThrow('NOT_FOUND');
  expect(() => reads.detail(alice, 'missing')).toThrow('NOT_FOUND');
  expect(reads.list(alice, 'bob-conn', { state: 'active' }).items).toEqual([]);

  grants.set('conn', 'denied');
  expect(() => reads.list(alice, 'conn', { state: 'active' })).toThrow('NOT_FOUND');
  expect(() => reads.detail(alice, mine)).toThrow('NOT_FOUND');
  store.transition(mine, ['planning'], 'awaiting_approval');
  expect(reads.activeSessions(alice)).toEqual([]);
  expect(reads.statistics(alice)).toMatchObject({ active: 0 });
  expect(reads.activeRunId(alice, 'repo', '42')).toBeNull();

  grants.set('conn', 'unverified');
  expect(reads.detail(alice, mine).run.runId).toBe(mine);
  expect(reads.list(alice, 'conn', { state: 'active' }).items).toHaveLength(1);
});

it('finds the requester\'s active run on an issue', () => {
  const { store, reads, create } = fixture();
  const mine = create(42, 1_000);
  create(43, 1_000, bob);
  expect(reads.activeRunId(alice, 'repo', '42')).toBe(mine);
  expect(reads.activeRunId(alice, 'repo', '43')).toBeNull();
  expect(reads.activeRunId(alice, 'repo', '44')).toBeNull();
  store.transition(mine, ['planning'], 'stopped');
  expect(reads.activeRunId(alice, 'repo', '42')).toBeNull();
});

it('shows the latest and previous plan revisions', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  const fresh = reads.detail(alice, runId);
  expect(fresh).toMatchObject({ plan: null, previousPlan: null, revisionsLeft: 3, pieces: [], sessions: [], observedAt: null });

  store.appendRevision(runId, plan);
  store.decideRevision(runId, 1, 'request_changes', 'Drop the docs piece.');
  store.appendRevision(runId, revised);
  store.transition(runId, ['planning'], 'awaiting_approval');
  const detail = reads.detail(alice, runId);
  expect(Value.Check(ApiSchemas.runDetail, detail)).toBe(true);
  expect(detail).toMatchObject({
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    attention: null,
    plan: { revision: 2, summary: 'Encode the cursor only.', pieces: revised.pieces, decision: null, feedback: null },
    previousPlan: { revision: 1, summary: plan.summary, pieces: plan.pieces, decision: 'request_changes', feedback: 'Drop the docs piece.' },
    revisionsLeft: 1,
    actions: {
      approve: { available: true }, requestChanges: { available: true }, reject: { available: true },
      retryPlanning: { available: false, reasonCode: 'NOT_NEEDED' }, recheck: { available: false, reasonCode: 'NOTHING_TO_RECHECK' },
      stop: { available: true },
    },
  });
});

it('shows pieces waiting to be filed without an issue or a pull request', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  store.appendRevision(runId, plan);
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  store.transition(runId, ['planning'], 'filing');
  const detail = reads.detail(alice, runId);
  expect(Value.Check(ApiSchemas.runDetail, detail)).toBe(true);
  expect(detail).toMatchObject({ plan: { revision: 1, decision: 'approve' }, previousPlan: null, revisionsLeft: 2 });
  expect(detail.pieces.map(({ id, state, issue, pr, label, round }) => ({ id, state, issue, pr, label, round }))).toEqual([
    { id: 'p1', state: 'pending', issue: null, pr: null, label: null, round: 0 },
    { id: 'p2', state: 'pending', issue: null, pr: null, label: null, round: 0 },
  ]);
});

it('describes the pieces with their labels, review rounds and actions', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  working(store, runId);
  const reviewer = store.addSession(session(runId, 'p1', 'reviewer', 'review-1'));
  store.addRound({ runId, pieceId: 'p1', headSha: 'abc123', reviewerSession: reviewer.id });
  const pieces = () => reads.detail(alice, runId).pieces;
  expect(pieces()).toEqual([
    {
      id: 'p1', ordinal: 1, title: 'Page cursor encoding', state: 'in_review', blocker: null, dependsOn: [], label: null,
      issue: { number: 57, url: 'https://github.com/org/repo/issues/57' },
      pr: { number: 61, url: 'https://github.com/org/repo/pull/61', headSha: 'abc123' }, checks: 'pending', checkCounts: null,
      round: 1, openFindings: null, review: null, blockerNote: null,
      actions: { retryPiece: { available: false, reasonCode: 'NOT_NEEDED' }, retryReview: { available: false, reasonCode: 'SESSION_ACTIVE' } },
    },
    {
      id: 'p2', ordinal: 2, title: 'Docs for large imports', state: 'blocked', blocker: null, dependsOn: ['p1'],
      label: 'Waiting · blocked by #57 (merge PR #61)', issue: { number: 58, url: 'https://github.com/org/repo/issues/58' },
      pr: null, checks: null, checkCounts: null, round: 0, openFindings: null, review: null, blockerNote: null,
      actions: { retryPiece: { available: false, reasonCode: 'NOT_NEEDED' }, retryReview: { available: false, reasonCode: 'NOT_NEEDED' } },
    },
  ]);

  store.updateRound(runId, 'p1', 1, { state: 'followed_up', counted: true });
  store.updatePiece(runId, 'p1', { state: 'revising', roundsUsed: 1 });
  store.updateSession(reviewer.id, { active: false });
  expect(pieces()[0]).toMatchObject({ round: 1, actions: { retryReview: { available: false, reasonCode: 'NOT_NEEDED' } } });
  store.addRound({ runId, pieceId: 'p1', headSha: 'def456', reviewerSession: reviewer.id });
  store.updatePiece(runId, 'p1', { state: 'in_review', headSha: 'def456' });
  expect(pieces()[0]?.round).toBe(2);
  store.updateRound(runId, 'p1', 2, { state: 'followed_up', counted: true });
  store.addRound({ runId, pieceId: 'p1', headSha: 'fed789', reviewerSession: reviewer.id });
  store.updatePiece(runId, 'p1', { roundsUsed: 2, headSha: 'fed789', blocker: 'reviewer_failed' });
  store.updateRound(runId, 'p1', 3, { state: 'posted' });
  expect(pieces()[0]).toMatchObject({ round: 2, actions: { retryReview: { available: true } } });

  store.addSession(session(runId, 'p2', 'implementer', 'implementer-2'));
  store.updatePiece(runId, 'p2', { state: 'failed', blocker: 'implementer_failed' });
  expect(pieces()[1]?.actions.retryPiece).toEqual({ available: false, reasonCode: 'SESSION_ACTIVE' });
});

it("shows a piece's check counts, its latest verdict with up to 20 findings, and why it failed", () => {
  const { store, reads, create, clock } = fixture();
  const runId = create(42, 1_000);
  working(store, runId);
  store.updatePiece(runId, 'p1', { checks: 'failed', checksPassed: 3, checksTotal: 4 });
  const reviewer = store.addSession(session(runId, 'p1', 'reviewer', 'review-1'));
  store.addRound({ runId, pieceId: 'p1', headSha: 'abc123', reviewerSession: reviewer.id });
  const findings = Array.from({ length: 21 }, (_, index) => ({
    severity: 'low' as const, path: `src/file-${index}.ts`, ...(index === 0 && { line: 7 }), summary: `Finding ${index}`,
    suggestion: 'Fix it.',
  }));
  store.updateRound(runId, 'p1', 1, { state: 'concluded', verdict: { verdict: 'changes_requested', findings } });
  // A later round that hasn't reached a verdict yet leaves the latest one in place.
  store.addRound({ runId, pieceId: 'p1', headSha: 'def456', reviewerSession: reviewer.id });
  const pieces = () => reads.detail(alice, runId).pieces;
  expect(Value.Check(ApiSchemas.runDetail, reads.detail(alice, runId))).toBe(true);
  expect(pieces()[0]).toMatchObject({ checkCounts: { passed: 3, total: 4 }, review: { verdict: 'changes_requested' }, blockerNote: null });
  expect(pieces()[0]?.review?.findings).toHaveLength(20);
  expect(pieces()[0]?.review?.findings.slice(0, 2)).toEqual([
    { severity: 'low', path: 'src/file-0.ts', line: 7, summary: 'Finding 0' }, { severity: 'low', path: 'src/file-1.ts', summary: 'Finding 1' },
  ]);
  expect(pieces()[1]).toMatchObject({ checkCounts: null, review: null, blockerNote: null });

  // A note from an earlier attempt doesn't explain the current failure; one from this attempt does.
  clock.now = 2_000;
  store.addActivity(runId, 'note', 'Ended without a pull request', 'p2');
  clock.now = 3_000;
  store.addSession(session(runId, 'p2', 'implementer', 'implementer-2'));
  store.updatePiece(runId, 'p2', { state: 'failed', blocker: 'implementer_failed' });
  expect(pieces()[1]).toMatchObject({ label: 'The implementer failed', blockerNote: null });
  clock.now = 4_000;
  store.addActivity(runId, 'note', 'The session timed out.', 'p2');
  expect(pieces()[1]?.blockerNote).toBe('The session timed out.');
  store.addActivity(runId, 'note', 'Refused: create session for piece p1 (PROVIDER_ERROR)', 'p1');
  store.updatePiece(runId, 'p1', { blocker: 'reviewer_failed' });
  expect(pieces()[0]).toMatchObject({
    label: 'The reviewer failed', blockerNote: 'Refused: create session for piece p1 (PROVIDER_ERROR)',
  });
  store.updatePiece(runId, 'p1', { blocker: 'workflow_approval' });
  expect(pieces()[0]?.blockerNote).toBeNull();
});

it("shows a session URL only once it is verified for the run's repository", () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000, { workMode: 'github_managed' });
  working(store, runId);
  const planner = store.addSession(session(runId, null, 'planner', 'planner-1'));
  store.updateSession(planner.id, { sessionUrl: 'https://github.com/copilot/tasks/planner-1', active: false });
  const tasks = [
    ['task-1', 'https://github.com/Org/REPO/copilot/tasks/task-1'],
    ['task-2', 'https://github.com/org/other/copilot/tasks/task-2'],
  ] as const;
  for (const [sessionId, sessionUrl] of tasks) {
    const added = store.addSession({ ...session(runId, 'p1', 'implementer', sessionId), workMode: 'github_managed' });
    store.updateSession(added.id, { sessionUrl, active: false });
  }
  const detail = reads.detail(alice, runId);
  expect(Value.Check(ApiSchemas.runDetail, detail)).toBe(true);
  expect(detail.sessions.map(({ url }) => url)).toEqual([
    'https://github.com/copilot/tasks/planner-1', 'https://github.com/Org/REPO/copilot/tasks/task-1', null,
  ]);
});

it('reports unmeasured sessions instead of zero', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  const planner = store.addSession(session(runId, null, 'planner', 'planner-1'));
  expect(reads.detail(alice, runId)).toMatchObject({
    run: { usage: { aiCredits: null, premiumRequests: null, unmeasuredSessions: 1 } }, sessions: [{ usage: null }],
  });
  store.updateSession(planner.id, { active: false, usageSource: 'tasks_api', usage: { aiCredits: 2.5, premiumRequests: null } });
  store.addSession(session(runId, null, 'planner', 'planner-2'));
  const detail = reads.detail(alice, runId);
  expect(detail.run.usage).toEqual({ aiCredits: 2.5, premiumRequests: null, unmeasuredSessions: 1 });
  expect(detail.sessions.map(({ usage }) => usage)).toEqual([{ source: 'tasks_api', aiCredits: 2.5, premiumRequests: null }, null]);
  expect(reads.list(alice, 'conn', { state: 'active' }).items[0]?.usage).toEqual(detail.run.usage);
});

it('shows the newest 30 activity rows and the latest observation', () => {
  const { clock, store, reads, create } = fixture();
  const runId = create(42, 1_000);
  for (let index = 1; index <= 35; index++) store.addActivity(runId, 'tool', `Step ${index}`, index % 2 === 0 ? 'p1' : null);
  const first = store.addSession(session(runId, null, 'planner', 'planner-1'));
  store.updateSession(first.id, { active: false, providerState: 'completed', observedAt: 9_000 });
  const second = store.addSession(session(runId, null, 'planner', 'planner-2'));
  store.updateSession(second.id, { providerState: 'in_progress', observedAt: 7_000 });
  clock.now = 10_000;
  const detail = reads.detail(alice, runId);
  expect(Value.Check(ApiSchemas.runDetail, detail)).toBe(true);
  expect(detail.activity).toHaveLength(30);
  expect(detail.activity.slice(0, 2)).toEqual([
    { at: '1970-01-01T00:00:01.000Z', kind: 'tool', label: 'Step 35', pieceId: null },
    { at: '1970-01-01T00:00:01.000Z', kind: 'tool', label: 'Step 34', pieceId: 'p1' },
  ]);
  expect(detail.activity.at(-1)?.label).toBe('Step 6');
  expect(detail.observedAt).toBe('1970-01-01T00:00:09.000Z');
  expect(detail.sessions.map(({ state, observedAt }) => [state, observedAt])).toEqual([
    ['completed', '1970-01-01T00:00:09.000Z'], ['in_progress', '1970-01-01T00:00:07.000Z'],
  ]);
});

it('shows attention only while the run needs the requester', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  working(store, runId);
  store.block(runId, 'needs_recovery', 'EFFECT_UNCERTAIN', "Couldn't confirm: create issue for piece p2");
  const blocked = reads.detail(alice, runId);
  expect(blocked).toMatchObject({
    attention: { code: 'EFFECT_UNCERTAIN', note: "Couldn't confirm: create issue for piece p2" },
    actions: { recheck: { available: true } },
  });
  expect(Value.Check(ApiSchemas.runDetail, blocked)).toBe(true);
  store.resume(runId);
  store.transition(runId, ['working'], 'failed', { attentionCode: 'ISSUE_GONE' });
  expect(reads.detail(alice, runId).attention).toBeNull();
});

it('lists a plan awaiting approval as attention', () => {
  const { store, reads, create } = fixture();
  const busy = create(41, 1_000);
  working(store, busy);
  const implementer = store.addSession(session(busy, 'p1', 'implementer', 'implementer-1'));
  store.updateSession(implementer.id, { providerState: 'in_progress' });
  const awaiting = create(42, 2_000);
  store.addSession(session(awaiting, null, 'planner', 'planner-1'));
  store.appendRevision(awaiting, plan);
  store.transition(awaiting, ['planning'], 'awaiting_approval');

  const sessions = reads.activeSessions(alice);
  expect(Value.Check(ApiSchemas.activeSessions, { repositories: [], sessions })).toBe(true);
  expect(sessions.map(({ runId, connectionId, role, state, blocker }) => [runId, connectionId, role, state, blocker])).toEqual([
    [awaiting, 'conn', 'planner', 'waiting_input', 'plan_approval'], [busy, 'conn', 'implementer', 'running', null],
  ]);
  expect(sessions[0]).toEqual({
    taskId: awaiting, repoId: 'repo', connectionId: 'conn', workItemKey: '42', title: 'Issue 42',
    issueUrl: 'https://github.com/org/repo/issues/42', state: 'waiting_input', blocker: 'plan_approval', runId: awaiting, role: 'planner',
  });
});

it('maps active implementer and reviewer sessions to Active Sessions rows', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  working(store, runId);
  store.updatePiece(runId, 'p1', { blocker: 'workflow_approval' });
  const add = (pieceId: string | null, role: 'planner' | 'implementer' | 'reviewer', sessionId: string,
    providerState: 'queued' | 'in_progress' | 'waiting_for_user' | 'idle' | null, active = true) => {
    const added = store.addSession(session(runId, pieceId, role, sessionId));
    store.updateSession(added.id, { providerState, active });
    return added.id;
  };
  add(null, 'planner', 'planner-1', 'in_progress');
  add('p1', 'implementer', 'implementer-old', 'in_progress', false);
  const implementer = add('p1', 'implementer', 'implementer-1', 'in_progress');
  const reviewer = add('p1', 'reviewer', 'reviewer-1', 'queued');
  const waiting = add('p2', 'implementer', 'implementer-2', 'waiting_for_user');
  store.updatePiece(runId, 'p2', { state: 'implementing' });
  const rows: ApiDto<'activeSessions'>['sessions'] = reads.activeSessions(alice);
  expect(Value.Check(ApiSchemas.activeSessions, { repositories: [], sessions: rows })).toBe(true);
  const piece1 = {
    repoId: 'repo', connectionId: 'conn', workItemKey: '57', title: 'Page cursor encoding', issueUrl: 'https://github.com/org/repo/issues/57',
  };
  expect(rows).toEqual([
    { taskId: implementer, ...piece1, state: 'waiting_input', blocker: 'checks_approval', runId, role: 'implementer' },
    { taskId: reviewer, ...piece1, state: 'queued', blocker: null, runId, role: 'reviewer' },
    {
      taskId: waiting, repoId: 'repo', connectionId: 'conn', workItemKey: '58', title: 'Docs for large imports',
      issueUrl: 'https://github.com/org/repo/issues/58', state: 'waiting_input', blocker: 'agent_waiting', runId, role: 'implementer',
    },
  ]);

  store.updatePiece(runId, 'p1', { blocker: null });
  expect(reads.activeSessions(alice).slice(0, 2)).toEqual([
    { taskId: implementer, ...piece1, state: 'running', blocker: null, runId, role: 'implementer' },
    { taskId: reviewer, ...piece1, state: 'queued', blocker: null, runId, role: 'reviewer' },
  ]);
  for (const id of [implementer, reviewer]) store.updateSession(id, { providerState: 'idle' });
  store.updateSession(waiting, { providerState: null });
  expect(reads.activeSessions(alice)).toEqual([]);
});

it('shows one checks approval row for each piece waiting on workflow or deployment approval', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000, { workMode: 'github_managed' });
  working(store, runId);
  store.updatePiece(runId, 'p1', { blocker: 'workflow_approval' });
  const implementer = store.addSession({ ...session(runId, 'p1', 'implementer', 'task-1'), workMode: 'github_managed' });
  store.updateSession(implementer.id, { providerState: 'idle' });
  store.updatePiece(runId, 'p2', { state: 'in_review', blocker: 'deployment_approval', prNumber: 62, headSha: 'def456' });
  const rows = reads.activeSessions(alice);
  expect(Value.Check(ApiSchemas.activeSessions, { repositories: [], sessions: rows })).toBe(true);
  const checks = { repoId: 'repo', connectionId: 'conn', state: 'waiting_input', blocker: 'checks_approval', runId, role: 'implementer' };
  expect(rows).toEqual([
    {
      taskId: implementer.id, ...checks, workItemKey: '57', title: 'Page cursor encoding',
      issueUrl: 'https://github.com/org/repo/issues/57',
    },
    {
      taskId: `${runId}:p2`, ...checks, workItemKey: '58', title: 'Docs for large imports',
      issueUrl: 'https://github.com/org/repo/issues/58',
    },
  ]);
});

it('counts merged pieces as delivered PRs', () => {
  const { store, grants, reads, create } = fixture();
  const done = create(41, 1_000);
  working(store, done);
  store.updatePiece(done, 'p1', { state: 'merged' });
  store.updatePiece(done, 'p2', { state: 'closed' });
  store.transition(done, ['working'], 'completed');
  const measured = store.addSession(session(done, 'p1', 'implementer', 'implementer-1'));
  store.updateSession(measured.id, { active: false, usageSource: 'sdk', usage: { aiCredits: 1.5, premiumRequests: 2 } });
  store.addSession(session(done, 'p2', 'implementer', 'implementer-2'));

  const active = create(42, 2_000);
  working(store, active);
  store.updatePiece(active, 'p1', { state: 'merged' });
  store.transition(create(43, 3_000), ['planning'], 'stopped');

  const hidden = create(44, 4_000, elsewhere);
  working(store, hidden);
  store.updatePiece(hidden, 'p1', { state: 'merged' });
  grants.set('conn-other', 'denied');
  const theirs = create(45, 5_000, bob);
  working(store, theirs);
  store.updatePiece(theirs, 'p1', { state: 'merged' });

  const runs = reads.statistics(alice);
  expect(runs).toEqual({
    active: 1, completed: 1, deliveredPrs: 2, usage: { aiCredits: 1.5, premiumRequests: 2, unmeasuredSessions: 1 },
  });
  expect(Value.Check(ApiSchemas.statistics, { ...emptyStatistics, runs })).toBe(true);
  expect(reads.list(alice, 'conn', { state: 'active' }).items[0]?.pieces).toEqual({ total: 2, ready: 0, merged: 1 });
});
