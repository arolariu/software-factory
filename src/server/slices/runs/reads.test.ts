import SQLite from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Value from 'typebox/value';
import { afterEach, expect, it, vi } from 'vitest';
import { OperationResponse } from '../../../shared/slices/repositories/schemas.js';
import { RunActivityResponse, RunDetailResponse, RunsOverviewResponse } from '../../../shared/slices/runs/schemas.js';
import type { ActivityLevelName } from '../../../shared/slices/runs/constants.js';
import { openMigratedFileTestDb, openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from './store/run-effects.js';
import type { NewSession } from './store/row-mappers.js';
import { createRunStore, type NewRun, type RequestKind, type RunStore } from './store/store.js';
import { upgradeStoredRuns } from './legacy-upgrade.js';
import { pieceNotes } from './piece-context.js';
import { gateNotes } from './pull-checks.js';
import { createRunReads } from './reads.js';
import { captureCost } from './costs.js';
import { hydrateCosts } from './hydrate-costs.js';
import type { Plan, RunAccess, SessionRecord } from './types.js';
import { planOf, verdictOf } from './fake-ports.test-helper.js';

const databases: SQLite.Database[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) if (db.open) db.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const alice = { id: 'alice' };
const plan: Plan = planOf({
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'import cursor', acceptanceChecks: ['tests over 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'docs', acceptanceChecks: [], dependsOn: ['p1'] },
  ],
});
const revised: Plan = planOf({ summary: 'Encode the cursor only.', pieces: plan.pieces.slice(0, 1) });
const newRun = (issue: number, patch: Partial<NewRun> = {}): NewRun => ({
  requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
  copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
  requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issue), parentIssueNumber: issue,
  title: `Issue ${issue}`, issueUrl: `https://github.com/org/repo/issues/${issue}`, workMode: 'factory_managed',
  planner: { model: 'claude-opus-4', reasoningEffort: 'medium' }, implementer: { model: 'gpt-5', reasoningEffort: 'high' },
  reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
  merger: { model: 'gpt-5', reasoningEffort: null },
  ...patch,
});
const bob = { requesterId: 'bob', connectionId: 'bob-conn', identityId: 'bob-identity', requesterLogin: 'bob', requesterGithubId: '15' };
const elsewhere = { connectionId: 'conn-other', repoId: 'other' };

function fixture(file = ':memory:') {
  const db = file === ':memory:' ? openMigratedTestDb() : openMigratedFileTestDb(file);
  databases.push(db);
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
    store, effects, access: (connectionId) => grants.get(connectionId) ?? 'denied', now: () => clock.now,
  });
  const create = (issue: number, at: number, patch: Partial<NewRun> = {}) => {
    clock.now = at;
    return store.createRun(newRun(issue, patch));
  };
  return { db, clock, store, grants, reads, create };
}

const session = (runId: string, pieceId: string | null, role: 'planner' | 'implementer' | 'reviewer', sessionId: string): NewSession => ({
  runId, pieceId, role, workMode: 'factory_managed', model: role === 'reviewer' ? 'claude-sonnet-4' : 'gpt-5', reasoningEffort: null,
  sessionId, headSha: role === 'reviewer' ? 'abc123' : null, pendingTurnId: null,
});

it('reports local checkpoint lag separately from the hosted run projection', () => {
  const { create, store, db, reads } = fixture();
  const id = create(42, 1000, { workMode: 'factory_managed', issueUrl: '/issues?repo=repo&issue=42' });
  const local = createRunReads({
    store, effects: createRunEffects(db), access: () => 'valid', localTarget: () => 'main',
  });
  expect(local.detail({ id: 'alice' }, id)).toMatchObject({ localGit: { targetRef: 'main', checkpointPending: true } });
  store.markSnapshotSynced(id, 'a'.repeat(40));
  expect(local.detail({ id: 'alice' }, id)).toMatchObject({ localGit: { targetRef: 'main', checkpointPending: false } });
  expect(reads.detail({ id: 'alice' }, id)).not.toHaveProperty('localGit');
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

it('hides runs the requester cannot see', () => {
  const { store, grants, reads, create } = fixture();
  const theirs = create(43, 1_000, bob);
  const mine = create(42, 2_000);
  const listed = () => reads.overview(alice).runs.map(({ runId }) => runId);
  expect(listed()).toEqual([mine]);
  expect(() => reads.detail(alice, theirs)).toThrow('NOT_FOUND');
  expect(() => reads.detail(alice, 'missing')).toThrow('NOT_FOUND');

  grants.set('conn', 'denied');
  expect(() => reads.detail(alice, mine)).toThrow('NOT_FOUND');
  store.transition(mine, ['planning'], 'awaiting_approval');
  expect(listed()).toEqual([]);
  // The run still keeps its issue from starting another one, but no longer names itself there.
  expect(reads.issueRuns(alice, 'conn', 'repo')('42')).toEqual({ reasonCode: 'RUN_ALREADY_ACTIVE', run: null });

  grants.set('conn', 'unverified');
  expect(reads.detail(alice, mine).run.runId).toBe(mine);
});

it('leaves a run on an unchecked connection out of the cross-repository reads', () => {
  const { store, grants, reads, create } = fixture();
  const runId = create(42, 1_000);
  store.appendRevision(runId, plan);
  store.transition(runId, ['planning'], 'awaiting_approval');
  const crossRepository = () => ({ overview: reads.overview(alice).runs.length, needsYou: reads.pulse(alice).summary.needsYouRuns });
  expect(crossRepository()).toEqual({ overview: 1, needsYou: 1 });
  grants.set('conn', 'unverified');
  expect(crossRepository()).toEqual({ overview: 0, needsYou: 0 });
  expect(reads.detail(alice, runId).run.runId).toBe(runId);
});

it("relates issues to their repository's nonterminal runs, and names only the requester's own runs", () => {
  const { store, reads, create } = fixture();
  const mine = create(42, 1_000);
  working(store, mine);
  const theirs = create(43, 2_000, bob);
  store.createPieces(theirs, plan);
  store.updatePiece(theirs, 'p1', { issueNumber: 60, issueId: 'I_60', issueUrl: 'https://github.com/org/repo/issues/60' });
  store.transition(create(44, 3_000), ['planning'], 'stopped');
  create(45, 4_000, elsewhere);
  const relate = reads.issueRuns(alice, 'conn', 'repo');
  expect(relate('42')).toEqual({ reasonCode: 'RUN_ALREADY_ACTIVE', run: { runId: mine, relation: 'parent' } });
  expect(relate('57')).toEqual({ reasonCode: 'PIECE_OF_ACTIVE_RUN', run: { runId: mine, relation: 'piece' } });
  expect(relate('58')).toEqual({ reasonCode: 'PIECE_OF_ACTIVE_RUN', run: { runId: mine, relation: 'piece' } });
  // Another requester's run keeps its issues from starting a run too, without naming itself.
  expect(relate('43')).toEqual({ reasonCode: 'RUN_ALREADY_ACTIVE', run: null });
  expect(relate('60')).toEqual({ reasonCode: 'PIECE_OF_ACTIVE_RUN', run: null });
  for (const key of ['44', '45', '59', '057', 'abc']) expect(relate(key), key).toBeNull();
  // The portal shows a run under its own connection only.
  expect(reads.issueRuns(alice, 'conn-other', 'repo')('42')).toEqual({ reasonCode: 'RUN_ALREADY_ACTIVE', run: null });
  store.transition(mine, ['working'], 'completed');
  expect(reads.issueRuns(alice, 'conn', 'repo')('57')).toBeNull();
});

const shownPieces = ({ pieces }: Pick<Plan, 'pieces'>) => pieces.map(({ id, title, scope, acceptanceChecks, dependsOn }) =>
  ({ id, title, scope, acceptanceChecks, dependsOn }));

it('reports no verified planning source until observed, then exposes bounded evidence only', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  expect(reads.detail(alice, runId).planningBase).toEqual({
    quality: 'unverified', branch: 'main', source: null, sha: null, verifiedAt: null, reason: null,
  });
  const base = { quality: 'stale', source: 'cache', branch: 'main', sha: 'a'.repeat(40), verifiedAt: 200, reason: 'NETWORK' } as const;
  store.setPlanningBase(store.run(runId)!, base);
  const detail = reads.detail(alice, runId);
  expect(detail.planningBase).toEqual(base);
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  for (const bad of [{ sha: null }, { reason: 'raw error' }, { reason: null }, { source: 'origin' }, { token: 'invalid' }]) {
    expect(Value.Check(RunDetailResponse, { ...detail, planningBase: { ...base, ...bad } })).toBe(false);
  }
});

it('shows the latest and previous plan revisions', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  const fresh = reads.detail(alice, runId);
  expect(fresh.run).toEqual({
    runId, workItemKey: '42', title: 'Issue 42', issueUrl: 'https://github.com/org/repo/issues/42', state: 'planning',
    workMode: 'factory_managed', pieceCounts: {}, liveSessions: 0, usage: { measured: null, unmeasuredSessions: 0 },
    updatedAt: '1970-01-01T00:00:01.000Z',
    ownership: { syncMode: 'owned', deviceId: null, deviceName: null, epoch: 1 },
  });
  expect(fresh).toMatchObject({ plan: null, previousPlan: null, revisionsLeft: 3, pieces: [], sessions: [], observedAt: null });

  store.appendRevision(runId, plan);
  store.decideRevision(runId, 1, 'request_changes', 'Drop the docs piece.');
  store.appendRevision(runId, revised);
  store.transition(runId, ['planning'], 'awaiting_approval');
  const detail = reads.detail(alice, runId);
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  expect(detail).toMatchObject({
    planner: { model: 'claude-opus-4', reasoningEffort: 'medium' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    attention: null,
    plan: { revision: 2, summary: 'Encode the cursor only.', pieces: shownPieces(revised), decision: null, feedback: null },
    previousPlan: { revision: 1, summary: plan.summary, pieces: shownPieces(plan), decision: 'request_changes', feedback: 'Drop the docs piece.' },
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
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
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
      round: 1, openFindings: null, review: null, blockerNote: null, note: null, previousPrs: [],
      actions: {
        retryPiece: { available: false, reasonCode: 'NOT_NEEDED' },
        retryReview: { available: false, reasonCode: 'SESSION_ACTIVE' },
        skipPiece: { available: false, reasonCode: 'SESSION_ACTIVE' },
      },
    },
    {
      id: 'p2', ordinal: 2, title: 'Docs for large imports', state: 'blocked', blocker: null, dependsOn: ['p1'],
      label: 'Waiting · blocked by #57 (merge PR #61)', issue: { number: 58, url: 'https://github.com/org/repo/issues/58' },
      pr: null, checks: null, checkCounts: null, round: 0, openFindings: null, review: null, blockerNote: null, note: null, previousPrs: [],
      actions: {
        retryPiece: { available: false, reasonCode: 'NOT_NEEDED' },
        retryReview: { available: false, reasonCode: 'NOT_NEEDED' },
        skipPiece: { available: false, reasonCode: 'NOT_NEEDED' },
      },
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
  store.updateRound(runId, 'p1', 1, { state: 'concluded', verdict: verdictOf({ verdict: 'changes_requested', findings }) });
  // A later round that hasn't reached a verdict yet leaves the latest one in place.
  store.addRound({ runId, pieceId: 'p1', headSha: 'def456', reviewerSession: reviewer.id });
  const pieces = () => reads.detail(alice, runId).pieces;
  expect(Value.Check(RunDetailResponse, reads.detail(alice, runId))).toBe(true);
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

it('still shows the plan and verdicts of a completed v1 run after an upgrade, without check results', () => {
  const { db, store, reads, create } = fixture();
  const runId = create(42, 1_000);
  working(store, runId);
  const reviewer = store.addSession(session(runId, 'p1', 'reviewer', 'review-1'));
  store.addRound({ runId, pieceId: 'p1', headSha: 'abc123', reviewerSession: reviewer.id });
  store.updateRound(runId, 'p1', 1, { state: 'concluded' });
  store.transition(runId, ['working'], 'completed');
  const legacyPlan = {
    summary: 'Encode the cursor.',
    pieces: shownPieces(plan).map((piece) => ({ ...piece, acceptanceChecks: ['tests over 10k rows'] })),
  };
  const finding = { severity: 'low', path: 'src/cursor.ts', summary: 'Name the cursor.' };
  db.prepare('UPDATE run_plan_revisions SET plan_json=? WHERE run_id=?').run(JSON.stringify(legacyPlan), runId);
  db.prepare('UPDATE run_review_rounds SET verdict_json=? WHERE run_id=?')
    .run(JSON.stringify({ verdict: 'changes_requested', findings: [{ ...finding, suggestion: 'Rename it.' }] }), runId);
  const before = reads.detail(alice, runId);

  expect(upgradeStoredRuns(store, () => 9_000)).toEqual({ plans: 1, verdicts: 1, resumed: 0 });
  const detail = reads.detail(alice, runId);
  expect(detail).toEqual(before);
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  expect(detail).toMatchObject({ run: { state: 'completed' }, plan: { ...legacyPlan, decision: 'approve' } });
  expect(detail.pieces[0]!.review).toEqual({ verdict: 'changes_requested', findings: [finding] });
});

it("explains a failure only with a note about that failure, never with a wait's note or another session's", () => {
  const { clock, store, reads, create } = fixture();
  const runId = create(42, 1_000);
  working(store, runId);
  clock.now = 1_500;
  store.addSession(session(runId, 'p1', 'implementer', 'implementer-1'));
  clock.now = 2_000;
  const reviewer = store.addSession(session(runId, 'p1', 'reviewer', 'review-1'));
  store.addRound({ runId, pieceId: 'p1', headSha: 'abc123', reviewerSession: reviewer.id });
  const piece = () => reads.detail(alice, runId).pieces[0];
  // While the reviewer works, the piece waits on a deployment, then on workflow changes; then the reviewer fails without a note.
  clock.now = 3_000;
  store.updatePiece(runId, 'p1', { blocker: 'deployment_approval' });
  store.addActivity(runId, 'note', gateNotes.deployment_approval, 'p1');
  expect(piece()?.blockerNote).toBeNull();
  store.updatePiece(runId, 'p1', { blocker: 'reviewer_failed' });
  expect(piece()).toMatchObject({ label: 'The reviewer failed', blockerNote: null });
  store.updatePiece(runId, 'p1', { blocker: 'workflow_approval' });
  store.addActivity(runId, 'note', gateNotes.workflow_approval, 'p1');
  store.updatePiece(runId, 'p1', { blocker: 'reviewer_failed' });
  expect(piece()?.blockerNote).toBeNull();
  clock.now = 4_000;
  store.addActivity(runId, 'note', 'The review task failed.', 'p1');
  expect(piece()?.blockerNote).toBe('The review task failed.');

  // The follow-up starts the implementer's turn, so the review's note doesn't explain the implementer failing afterwards.
  clock.now = 5_000;
  store.updateRound(runId, 'p1', 1, { state: 'followed_up', counted: true });
  store.updateSession(reviewer.id, { active: false });
  store.updatePiece(runId, 'p1', { state: 'revising', blocker: null });
  clock.now = 6_000;
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  expect(piece()).toMatchObject({ label: 'The implementer failed', blockerNote: null });
  store.addActivity(runId, 'note', 'Ended without a pull request', 'p1');
  expect(piece()?.blockerNote).toBe('Ended without a pull request');
});

it('lists the pull requests a piece had closed without merging, oldest first', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  working(store, runId);
  expect(reads.detail(alice, runId).pieces.map(({ previousPrs }) => previousPrs)).toEqual([[], []]);
  const closed = [59, 61].map((number) => ({ number, url: `https://github.com/org/repo/pull/${number}` }));
  for (const pr of closed) store.appendClosedPr(runId, 'p1', pr);
  const detail = reads.detail(alice, runId);
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  expect(detail.pieces.map(({ previousPrs }) => previousPrs)).toEqual([closed, []]);
});

it("reads a run command's operation for its requester only", () => {
  const { store, grants, reads, create } = fixture();
  const runId = create(42, 1_000);
  const theirs = create(43, 1_000, bob);
  const record = (kind: RequestKind, requesterId = 'alice', run = runId) =>
    store.recordRequest(requesterId, `${kind}-${run}`, kind, 'fingerprint', run).operationId;
  const views = [['plan_decision', 'plan_decision'], ['action', 'run_action'], ['stop', 'stop_run']] as const;
  const ids = views.map(([kind, view]) => {
    const id = record(kind);
    const operation = reads.operation(alice, id);
    expect(operation).toEqual({ id, kind: view, state: 'completed', problemCode: null });
    expect(Value.Check(OperationResponse, operation)).toBe(true);
    return id;
  });
  // A start is read as its run, and another requester's command not at all.
  expect(reads.operation(alice, record('start'))).toBeUndefined();
  expect(reads.operation(alice, record('stop', 'bob', theirs))).toBeUndefined();
  expect(reads.operation(alice, 'missing')).toBeUndefined();
  grants.set('conn', 'denied');
  for (const id of ids) expect(reads.operation(alice, id)).toBeUndefined();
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
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  expect(detail.sessions.map(({ url }) => url)).toEqual([
    'https://github.com/copilot/tasks/planner-1', 'https://github.com/Org/REPO/copilot/tasks/task-1', null,
  ]);
});

it('reports unmeasured sessions instead of zero credits', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  const planner = store.addSession(session(runId, null, 'planner', 'planner-1'));
  expect(reads.detail(alice, runId)).toMatchObject({
    run: { usage: { measured: null, unmeasuredSessions: 1 } }, sessions: [{ usage: null }],
  });
  store.updateSession(planner.id, { active: false, usageSource: 'tasks_api', usage: { aiCredits: 2.5, premiumRequests: null } });
  captureCost(store, planner, 'tasks_api', 'planner-1', { aiCredits: 2.5, premiumRequests: null }, 1_000);
  store.addSession(session(runId, null, 'planner', 'planner-2'));
  const detail = reads.detail(alice, runId);
  expect(detail.run.usage).toEqual({ measured: 2.5, unmeasuredSessions: 1 });
  expect(detail.sessions.map(({ usage }) => usage)).toEqual([{ source: 'tasks_api', aiCredits: 2.5, premiumRequests: null }, null]);
  expect(reads.overview(alice).runs[0]?.usage).toMatchObject(detail.run.usage);
  // A session measured only in premium requests has no credits to add, so it counts as unmeasured.
  const premium = store.sessions(runId)[1] as SessionRecord;
  store.updateSession(premium.id, { active: false, usageSource: 'sdk', usage: { aiCredits: null, premiumRequests: 3 } });
  captureCost(store, premium, 'sdk', 'planner-2', { aiCredits: null, premiumRequests: 3 }, 1_001);
  const third = store.addSession(session(runId, null, 'planner', 'planner-3'));
  store.updateSession(third.id, { usageSource: 'sdk', usage: { aiCredits: 0.5, premiumRequests: 1 } });
  captureCost(store, third, 'sdk', 'planner-3', { aiCredits: 0.5, premiumRequests: 1 }, 1_002);
  expect(reads.detail(alice, runId).run.usage).toEqual({ measured: 3, unmeasuredSessions: 1 });
});

it('counts the pieces by state and the sessions still live on GitHub', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  working(store, runId);
  const add = (pieceId: string | null, role: 'planner' | 'implementer' | 'reviewer', sessionId: string,
    providerState: 'queued' | 'in_progress' | 'idle' | null, active = true) => {
    const added = store.addSession(session(runId, pieceId, role, sessionId));
    store.updateSession(added.id, { providerState, active });
  };
  add(null, 'planner', 'planner-1', 'in_progress', false);
  add('p1', 'implementer', 'implementer-1', 'idle');
  add('p1', 'reviewer', 'reviewer-1', 'in_progress');
  add('p2', 'implementer', 'implementer-2', 'queued');
  add(null, 'planner', 'planner-2', null);
  expect(reads.detail(alice, runId).run).toMatchObject({ pieceCounts: { in_review: 1, blocked: 1 }, liveSessions: 2 });
  store.updatePiece(runId, 'p2', { state: 'in_review' });
  expect(reads.detail(alice, runId).run.pieceCounts).toEqual({ in_review: 2 });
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
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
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
  expect(Value.Check(RunDetailResponse, blocked)).toBe(true);
  store.resume(runId);
  store.transition(runId, ['working'], 'failed', { attentionCode: 'ISSUE_GONE' });
  expect(reads.detail(alice, runId).attention).toBeNull();
});

it('surfaces hydrated mirrored runs with ownership, duplicate collision id, issue linkage, and insights cost totals', () => {
  const { store, reads, create } = fixture();
  const now = 5_000;
  const mirroredId = 'run-mirrored-42';
  store.hydrateMirroredRun({
    run: {
      id: mirroredId,
      requesterId: 'alice',
      connectionId: 'conn',
      repoId: 'repo',
      identityId: 'identity',
      connectionGeneration: 1,
      copilotAccountId: '',
      repoOwner: 'org',
      repoName: 'repo',
      providerRepoId: '7',
      defaultBranch: 'main',
      requesterLogin: 'alice',
      requesterGithubId: '14',
      workItemKey: '42',
      parentIssueNumber: 42,
      title: 'Mirrored issue 42',
      issueUrl: 'https://github.com/org/repo/issues/42',
      workMode: 'github_managed',
      customInstructions: null,
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      state: 'awaiting_approval',
      resumeState: null,
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: null,
      planCorrectionUsed: false,
      pull: { number: 84, url: 'https://github.com/org/repo/pull/84', headSha: 'a'.repeat(40), draft: true },
      nextPollAt: now,
      createdAt: now - 1_000,
      updatedAt: now,
      ownerDeviceId: 'device-b',
      ownerDeviceName: 'MacBook-Pro',
      ownershipEpoch: 2,
      snapshotVersion: 3,
      remoteBlobSha: 'c'.repeat(40),
    },
    revisions: [{
      runId: mirroredId, revision: 1, plan, headSha: 'a'.repeat(40), outsideFiles: 0,
      decision: null, feedback: null, decidedAt: null, createdAt: now - 500,
    }],
    pieces: [],
    sessions: [{
      id: 'sess-mirrored-1', runId: mirroredId, pieceId: null, role: 'planner', workMode: 'github_managed',
      model: 'claude-sonnet-5', modelSource: 'configured', reasoningEffort: null, sessionId: 'task-m-1',
      sessionUrl: 'https://github.com/org/repo/copilot/tasks/task-m-1', headSha: 'a'.repeat(40),
      pendingTurnId: null, providerState: 'completed', observedAt: now, readMarker: null, turnEndedAt: now,
      active: false, usageSource: 'tasks_api', usage: { aiCredits: 3.5, premiumRequests: 1 },
      createdAt: now - 800, updatedAt: now,
    }],
    reviewRounds: [],
    costCheckpoints: [{
      runId: mirroredId, stage: 'planning', runSessionId: 'sess-mirrored-1', source: 'tasks_api',
      sourceId: 'task-m-1', usage: { aiCredits: 3.5, premiumRequests: 1 },
      sourceCoverage: { aiCredits: 3.5, premiumRequests: 1 }, observationMarker: 1,
      createdAt: now, updatedAt: now,
    }],
    conflictStage: null,
    conflictAttempts: [],
    effects: [],
    activity: [],
  });

  // Detail, overview, and issueRuns include the mirrored run with ownership metadata.
  const detail = reads.detail(alice, mirroredId);
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  expect(detail.ownership).toEqual({
    syncMode: 'mirrored',
    deviceId: 'device-b',
    deviceName: 'MacBook-Pro',
    epoch: 2,
  });
  expect(detail.duplicateCollisionRunId).toBeNull();
  expect(detail.actions.approve).toEqual({ available: false, reasonCode: 'RUN_MIRRORED' });
  expect(detail.actions.stop).toEqual({ available: false, reasonCode: 'RUN_MIRRORED' });
  expect(detail.costTotals).toEqual({ aiCredits: 3.5, premiumRequests: 1, unmeasuredSessions: 0 });

  const overview = reads.overview(alice, { range: '7d' });
  expect(Value.Check(RunsOverviewResponse, overview)).toBe(true);
  expect(overview.runs.find((r) => r.runId === mirroredId)?.ownership).toEqual({
    syncMode: 'mirrored',
    deviceId: 'device-b',
    deviceName: 'MacBook-Pro',
    epoch: 2,
  });

  // Issue linkage recognizes the active mirrored run and blocks duplicate starts.
  expect(reads.issueRuns(alice, 'conn', 'repo')('42')).toEqual({
    reasonCode: 'RUN_ALREADY_ACTIVE',
    run: { runId: mirroredId, relation: 'parent' },
  });

  // Offline duplicate active-run collision reports duplicateCollisionRunId and duplicateCollisionSyncMode on both runs.
  const localId = create(42, now + 100);
  expect(reads.detail(alice, mirroredId)).toMatchObject({
    duplicateCollisionRunId: localId,
    duplicateCollisionSyncMode: 'owned',
  });
  expect(reads.detail(alice, localId)).toMatchObject({
    duplicateCollisionRunId: mirroredId,
    duplicateCollisionSyncMode: 'mirrored',
  });
  store.transition(localId, ['planning'], 'stopped');
  expect(reads.detail(alice, mirroredId)).toMatchObject({
    duplicateCollisionRunId: null,
    duplicateCollisionSyncMode: null,
  });

  // Two mirrored active runs colliding on the same issue report duplicateCollisionSyncMode: 'mirrored'.
  const secondMirroredId = 'run-remote-2';
  store.hydrateMirroredRun({
    run: {
      id: secondMirroredId, requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity',
      connectionGeneration: 1, copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7',
      defaultBranch: 'main', requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '42', parentIssueNumber: 42,
      title: 'Mirrored issue 42 from device C', issueUrl: 'https://github.com/org/repo/issues/42',
      workMode: 'github_managed', customInstructions: null,
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false, pull: null,
      nextPollAt: now, createdAt: now + 50, updatedAt: now + 50,
      ownerDeviceId: 'device-c', ownerDeviceName: 'Linux-Box',
      ownershipEpoch: 1, snapshotVersion: 1, remoteBlobSha: 'e'.repeat(40),
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });
  expect(reads.detail(alice, mirroredId)).toMatchObject({
    duplicateCollisionRunId: secondMirroredId,
    duplicateCollisionSyncMode: 'mirrored',
  });
  expect(reads.detail(alice, secondMirroredId)).toMatchObject({
    duplicateCollisionRunId: mirroredId,
    duplicateCollisionSyncMode: 'mirrored',
  });
});

it("shows a GitHub-managed run's pull request and plan documents", () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000, { workMode: 'github_managed' });
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'abc', draft: true });
  store.appendRevision(runId, plan, { headSha: 'abc', outsideFiles: 2 });
  const detail = reads.detail(alice, runId);
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  expect(detail.pull).toEqual({ number: 43, url: 'https://github.com/org/repo/pull/43', draft: true });
  expect(detail.plan).toMatchObject({
    revision: 1, outsideFiles: 2,
    documents: {
      headSha: 'abc',
      plan: 'https://github.com/org/repo/blob/abc/docs/plans/issue-42/plan.md',
      adr: 'https://github.com/org/repo/blob/abc/docs/plans/issue-42/adr.md',
    },
  });
});

it('projects the durable conflict stage into run detail', () => {
  const { clock, store, reads, create } = fixture();
  const runId = create(42, 1_000);
  clock.now = 2_000;
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, { outcome: 'running', attempts: 2, expectedBaseSha: 'base-1' });
  const detail = reads.detail(alice, runId);

  expect(detail.conflictStage).toMatchObject({
    outcome: 'running', attempts: 2, maxAttempts: 3, expectedBaseSha: 'base-1', expectedHeadSha: 'head-1',
  });
  expect(detail.conflictStage?.startedAt).toBe('1970-01-01T00:00:02.000Z');
  expect(detail.conflictStage?.deadlineAt).toBe('1970-01-01T00:30:02.000Z');
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
});

it('projects bounded conflict attempt history without leaking store-only identifiers', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000, {
    workMode: 'github_managed', merger: { model: 'gpt-5-mini', reasoningEffort: null },
  });
  for (let attempt = 0; attempt < 101; attempt++) {
    store.addConflictAttempt({
      runId, trigger: attempt === 0 ? 'automatic' : 'owner', guidance: attempt === 0 ? null : `Retry ${attempt}`,
      mergerModel: store.run(runId)!.merger.model, expectedBaseSha: null, expectedHeadSha: `head-${attempt}`,
    });
  }
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-100' });
  store.startConflictStage(runId, 'head-100');
  store.updateConflictStage(runId, { outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED' });
  store.transition(runId, ['planning'], 'needs_attention', { attentionCode: 'CONFLICT_RESOLUTION_FAILED' });

  const detail = reads.detail(alice, runId);
  expect(detail.conflictAttempts).toHaveLength(100);
  expect(detail.conflictAttempts?.[0]).toMatchObject({ attempt: 2, trigger: 'owner', guidance: 'Retry 1' });
  expect(detail.conflictAttempts?.at(-1)).toMatchObject({
    attempt: 101, mergerModel: 'gpt-5-mini', observedModel: null, expectedHeadSha: 'head-100',
  });
  expect(detail.conflictAttempts?.[0]).not.toHaveProperty('runId');
  expect(detail.actions.retryConflicts).toEqual({ available: true });
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
});

it("shows a piece's latest note only when it's informational", () => {
  const { clock, store, reads, create } = fixture();
  const runId = create(42, 1_000, { workMode: 'github_managed' });
  store.appendRevision(runId, plan, { headSha: 'abc', outsideFiles: 0 });
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  store.transition(runId, ['planning'], 'working');

  clock.now = 2_000;
  store.addActivity(runId, 'note', pieceNotes.planChanged, 'p1');
  store.addActivity(runId, 'note', pieceNotes.noChanges, 'p2');
  expect(reads.detail(alice, runId).pieces.map(({ id, note }) => [id, note])).toEqual([
    ['p1', pieceNotes.planChanged], ['p2', null],
  ]);

  clock.now = 3_000;
  store.addActivity(runId, 'note', pieceNotes.reviewChangedCode, 'p2');
  // It explains a blocker, which shows it as the blocker's note instead.
  expect(reads.detail(alice, runId).pieces.map(({ id, note }) => [id, note])).toEqual([
    ['p1', pieceNotes.planChanged], ['p2', null],
  ]);
  expect(Value.Check(RunDetailResponse, reads.detail(alice, runId))).toBe(true);
});

it("gives a held piece's reason once, as its blocker note, and not again as an informational note", () => {
  const { clock, store, reads, create } = fixture();
  const runId = create(42, 1_000);
  working(store, runId);
  clock.now = 2_000;
  store.addSession(session(runId, 'p1', 'reviewer', 'review-1'));
  clock.now = 3_000;
  store.updatePiece(runId, 'p1', { blocker: 'reviewer_failed' });
  store.addActivity(runId, 'note', pieceNotes.reviewChangedCode, 'p1');

  expect(reads.detail(alice, runId).pieces[0]).toMatchObject({
    label: 'The reviewer failed', blockerNote: pieceNotes.reviewChangedCode, note: null,
  });
});

it("counts a Copilot task's usage once across the rows that share it", () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000, { workMode: 'github_managed' });
  store.createPieces(runId, plan);
  const first = store.addSession({ ...session(runId, null, 'planner', 'task-1'), workMode: 'github_managed' });
  store.updateSession(first.id, {
    active: false, observedAt: 2_000, usageSource: 'tasks_api', usage: { aiCredits: 1.5, premiumRequests: null },
  });
  captureCost(store, first, 'tasks_api', 'task-1', { aiCredits: 1.5, premiumRequests: null }, 1_000);
  const second = store.addSession({ ...session(runId, 'p1', 'implementer', 'task-1'), workMode: 'github_managed' });
  store.updateSession(second.id, {
    active: false, observedAt: 3_000, usageSource: 'tasks_api', usage: { aiCredits: 2.5, premiumRequests: null },
  });
  captureCost(store, second, 'tasks_api', 'task-1', { aiCredits: 2.5, premiumRequests: null }, 1_001);
  // A reserved row without a task yet is not counted as unmeasured.
  store.addSession({
    runId, pieceId: 'p1', role: 'reviewer', workMode: 'github_managed', model: 'auto', reasoningEffort: null,
    sessionId: null, headSha: 'abc', pendingTurnId: 'mention:review:p1:1',
  });
  expect(reads.detail(alice, runId).run.usage).toEqual({ measured: 2.5, unmeasuredSessions: 0 });
  expect(reads.detail(alice, runId).costTotals).toEqual({ aiCredits: 2.5, premiumRequests: null, unmeasuredSessions: 0 });
});

it('projects stage costs across SQLite reconstruction and repeated hydration', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const directory = mkdtempSync(join(tmpdir(), 'run-costs-'));
  directories.push(directory);
  const file = join(directory, 'runs.sqlite');
  const { db, clock, store, reads, create } = fixture(file);
  const runId = create(42, 1_000, { workMode: 'github_managed' });
  working(store, runId);
  const planner = store.addSession({ ...session(runId, null, 'planner', 'shared'), workMode: 'github_managed' });
  captureCost(store, planner, 'tasks_api', 'shared', { aiCredits: 2, premiumRequests: 1 }, 1_001);
  store.updateSession(planner.id, { active: false });
  clock.now = 1_100;
  const implementer = store.addSession({ ...session(runId, 'p1', 'implementer', 'shared'), workMode: 'github_managed' });
  captureCost(store, implementer, 'tasks_api', 'shared', { aiCredits: 5, premiumRequests: 2 }, 1_101);
  store.updateSession(implementer.id, { active: false });
  expect(reads.detail(alice, runId).run.usage).toEqual({ measured: 5, unmeasuredSessions: 0 });
  db.close();

  const reopened = new SQLite(file);
  databases.push(reopened);
  reopened.pragma('foreign_keys=ON');
  const restartedStore = createRunStore(reopened, () => clock.now);
  const restartedReads = createRunReads({
    store: restartedStore, effects: createRunEffects(reopened, () => clock.now),
    access: () => 'valid', now: () => clock.now,
  });

  async function checkHistoricalAndSwitchedSources() {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const directory = mkdtempSync(join(tmpdir(), 'run-costs-'));
    directories.push(directory);
    const file = join(directory, 'runs.sqlite');
    const { db, clock, store, create } = fixture(file);
    const historical = create(41, 1_000);
    const old = store.addSession(session(historical, null, 'planner', 'old'));
    store.updateSession(old.id, { usageSource: 'sdk', usage: { aiCredits: 1.5, premiumRequests: 1 }, active: false });

    const reused = create(42, 2_000, { workMode: 'github_managed' });
    working(store, reused);
    const first = store.addSession({ ...session(reused, null, 'planner', 'shared'), workMode: 'github_managed' });
    store.updateSession(first.id, { active: false });
    clock.now = 2_100;
    const second = store.addSession({ ...session(reused, 'p1', 'implementer', 'shared'), workMode: 'github_managed' });
    captureCost(store, second, 'tasks_api', 'shared', { aiCredits: 4, premiumRequests: 2 }, 2_101);
    store.updateSession(second.id, { active: false });

    const switched = create(43, 3_000, { workMode: 'github_managed' });
    const current = store.addSession({ ...session(switched, null, 'planner', 'task-a'), workMode: 'github_managed' });
    captureCost(store, current, 'tasks_api', 'task-a', { aiCredits: 3, premiumRequests: null }, 3_001);
    store.updateSession(current.id, { sessionId: 'task-b', usageSource: null, usage: null });
    db.close();

    const reopen = () => {
      const connection = new SQLite(file);
      databases.push(connection);
      connection.pragma('foreign_keys=ON');
      const restored = createRunStore(connection, () => clock.now);
      const reads = createRunReads({ store: restored, effects: createRunEffects(connection, () => clock.now),
        access: () => 'valid', now: () => clock.now });
      return { connection, restored, reads };
    };
    const snapshot = (reads: ReturnType<typeof createRunReads>) => {
      const details = [historical, reused, switched].map((id) => reads.detail(alice, id));
      const overview = reads.overview(alice).runs;
      for (const detail of details) {
        expect(overview.find((row) => row.runId === detail.run.runId)?.usage).toMatchObject(detail.run.usage);
      }
      return details;
    };
    const reopened = reopen();
    const before = snapshot(reopened.reads);
    expect(before[0]?.run.usage).toEqual({ measured: 1.5, unmeasuredSessions: 0 });
    expect(before[0]?.costs).toEqual([expect.objectContaining({ aiCredits: 1.5, source: 'sdk' })]);
    expect(before[1]?.run.usage).toEqual({ measured: 4, unmeasuredSessions: 2 });
    expect(before[1]?.costs?.map((row) => row.aiCredits)).toEqual([null, null]);
    expect(before[1]?.costTotals).toEqual({ aiCredits: 4, premiumRequests: 2, unmeasuredSessions: 2 });
    expect(before[2]?.run.usage).toEqual({ measured: 3, unmeasuredSessions: 1 });
    expect(before[2]?.costs?.map((row) => row.aiCredits)).toEqual([3, null]);
    expect(reopened.reads.overview(alice).summary.credits).toEqual({
      measured: 8.5, unmeasuredSessions: 3, premiumRequests: 3,
    });
    const unavailable: RunAccess = { open: async () => { throw new Error('unavailable'); } };
    for (let i = 0; i < 2; i++) {
      await hydrateCosts({ store: reopened.restored, access: unavailable, signal: new AbortController().signal });
      expect(snapshot(reopened.reads)).toEqual(before);
    }
    reopened.connection.close();
    expect(snapshot(reopen().reads)).toEqual(before);
  }
  expect(restartedReads.detail(alice, runId).run.usage).toEqual({ measured: 5, unmeasuredSessions: 0 });
  clock.now = 1_200;
  const reviewer = restartedStore.addSession(session(runId, 'p1', 'reviewer', 'review-task'));
  captureCost(restartedStore, reviewer, 'sdk', 'review-task', { aiCredits: 1, premiumRequests: null }, 1_201);
  restartedStore.updateSession(reviewer.id, { active: false });
  restartedStore.addSession({ ...session(runId, null, 'planner', 'unavailable'), role: 'resolver' });

  const projection = () => ({
    detail: restartedReads.detail(alice, runId),
    overview: restartedReads.overview(alice),
  });
  const before = projection();
  expect(Value.Check(RunDetailResponse, before.detail)).toBe(true);
  expect(before.detail.run.usage).toEqual({ measured: 6, unmeasuredSessions: 1 });
  expect(before.detail.costs).toEqual([
    expect.objectContaining({ role: 'planner', aiCredits: 2 }),
    expect.objectContaining({ role: 'implementer', aiCredits: 3 }),
    expect.objectContaining({ role: 'reviewer', aiCredits: 1 }),
    expect.objectContaining({ role: 'resolver', aiCredits: null }),
  ]);
  expect(before.overview.runs[0]?.usage).toMatchObject({ measured: 6, unmeasuredSessions: 1 });
  const unavailable: RunAccess = { open: async () => { throw new Error('unavailable'); } };
  for (let i = 0; i < 2; i++) {
    await hydrateCosts({ store: restartedStore, access: unavailable, signal: new AbortController().signal });
    expect(projection()).toEqual(before);
  }
  await checkHistoricalAndSwitchedSources();
});

it('preserves partially checkpointed cumulative totals through reconstruction and unavailable hydration', async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const directory = mkdtempSync(join(tmpdir(), 'run-costs-'));
  directories.push(directory);
  const file = join(directory, 'runs.sqlite');
  const { db, clock, store, reads, create } = fixture(file);
  const runId = create(42, 1_000, { workMode: 'github_managed' });
  working(store, runId);
  const planner = store.addSession({ ...session(runId, null, 'planner', 'shared'), workMode: 'github_managed' });
  store.updateSession(planner.id, { active: false, observedAt: 1_010, usageSource: 'tasks_api',
    usage: { aiCredits: 2, premiumRequests: 1 } });
  captureCost(store, planner, 'tasks_api', 'shared', { aiCredits: 2, premiumRequests: 1 }, 1_010);
  clock.now = 2_000;
  const review = store.addSession({ ...session(runId, 'p1', 'reviewer', 'shared'), workMode: 'github_managed' });
  store.updateSession(review.id, { active: false, observedAt: 2_010, usageSource: 'tasks_api',
    usage: { aiCredits: 4, premiumRequests: 3 } });
  const snapshot = (reader: ReturnType<typeof createRunReads>) => ({
    detail: reader.detail(alice, runId), overview: reader.overview(alice),
  });
  const before = snapshot(reads);
  expect(before.detail.run.usage).toEqual({ measured: 4, unmeasuredSessions: 1 });
  expect(before.detail.costTotals).toEqual({ aiCredits: 4, premiumRequests: 3, unmeasuredSessions: 1 });
  expect(before.detail.costs?.map((row) => [row.aiCredits, row.premiumRequests])).toEqual([[2, 1], [null, null]]);
  expect(before.overview.runs[0]?.usage).toMatchObject({ measured: 4, premiumRequests: 3, unmeasuredSessions: 1 });
  expect(Value.Check(RunDetailResponse, before.detail)).toBe(true);
  db.close();
  const reopened = new SQLite(file);
  databases.push(reopened);
  reopened.pragma('foreign_keys=ON');
  const restored = createRunStore(reopened, () => clock.now);
  const restartedReads = createRunReads({ store: restored, effects: createRunEffects(reopened, () => clock.now),
    access: () => 'valid', now: () => clock.now });
  expect(snapshot(restartedReads)).toEqual(before);
  const unavailable: RunAccess = { open: async () => { throw new Error('unavailable'); } };
  for (let i = 0; i < 2; i++) {
    await hydrateCosts({ store: restored, access: unavailable, signal: new AbortController().signal });
    expect(snapshot(restartedReads)).toEqual(before);
  }
});

it('projects the full unclipped AGENT_QUESTION errorNote into piece.blockerNote unless superseded by a newer retry failure', () => {
  const { clock, store, reads, create } = fixture();
  const runId = create(42, 1_000, { workMode: 'factory_managed' });
  working(store, runId);

  const fullQuestion =
    `How should we handle malformed CSV rows with ${'extra context '.repeat(20)}?\nChoices:\n1. Reject with 400\n2. Skip and log`;
  expect(fullQuestion.length).toBeGreaterThan(250);

  clock.now = 2_000;
  const implSession = store.addSession({
    runId, pieceId: 'p1', role: 'implementer', workMode: 'factory_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: null, headSha: 'a'.repeat(40), pendingTurnId: 'implement_piece',
  });
  store.addLocalTurn({
    sessionRowId: implSession.id, runId, passKind: 'implement_piece', baseSha: 'a'.repeat(40),
  });
  clock.now = 2_500;
  store.updateLocalTurn(implSession.id, {
    status: 'failed',
    errorCode: 'AGENT_QUESTION',
    errorNote: fullQuestion,
    endedAt: 2_500,
  });
  store.updateSession(implSession.id, { active: false });
  store.updatePiece(runId, 'p1', { blocker: 'implementer_failed' });
  // Even though run_activity stores a clipped 200-char label, piece.blockerNote surfaces the FULL question + choices.
  store.addActivity(runId, 'note', `${fullQuestion.slice(0, 199)}…`, 'p1');

  const detail = reads.detail(alice, runId);
  expect(detail.pieces.find((p) => p.id === 'p1')?.blockerNote).toBe(fullQuestion);

  // If a subsequent pre-launch retry failure records a newer non-question note, blockerNote surfaces the real failure.
  clock.now = 4_000;
  store.addActivity(runId, 'note', 'The run branch diverged from the local workspace; reconcile or retry.', 'p1');
  const detailAfterFailure = reads.detail(alice, runId);
  expect(detailAfterFailure.pieces.find((p) => p.id === 'p1')?.blockerNote).toBe(
    'The run branch diverged from the local workspace; reconcile or retry.',
  );
});

it('populates sessions[].local telemetry on detail() for factory_managed runs, omits it for github_managed, and serves filtered paginated runActivity snapshots', () => {
  const { store, reads, create } = fixture();
  const localRunId = create(42, 1_000, { workMode: 'factory_managed' });
  store.createPieces(localRunId, planOf({
    summary: 'Plan',
    pieces: [{ id: 'p1', title: 'Piece 1', scope: 's', acceptanceChecks: ['a'], dependsOn: [] }],
  }));
  const localSess = store.addSession({
    ...session(localRunId, null, 'planner', 'sdk-local-1'),
    workMode: 'factory_managed',
  });
  const implSess = store.addSession({
    ...session(localRunId, 'p1', 'implementer', 'sdk-local-2'),
    workMode: 'factory_managed',
  });
  store.addLocalTurn({
    sessionRowId: localSess.id,
    runId: localRunId,
    passKind: 'planner_initial',
    baseSha: 'a'.repeat(40),
    promptSummary: 'Plan issue #42',
    agentPackage: 'factory-planner',
    agentName: 'planner',
    agentSkills: ['factory-planner'],
    agentScripts: ['validate-plan.mjs'],
  });
  store.updateLocalTurn(localSess.id, {
    status: 'failed',
    startedAt: 1_100,
    endedAt: 1_600,
    failureCategory: 'tool_error',
    errorCode: 'LOCAL_TOOL_ERROR_LOOP',
    errorNote: 'Exceeded consecutive tool failures.',
    errorDetail: 'Redacted error detail',
    exitCode: 1,
    exitSignal: 'SIGTERM',
    retryCount: 1,
    toolCallCount: 6,
    failedToolCount: 5,
    lastOutputExcerpt: 'Tried running tests',
    statusHistory: [
      { status: 'queued', at: 1_000 },
      { status: 'running', at: 1_100 },
      { status: 'failed', at: 1_600, note: 'LOCAL_TOOL_ERROR_LOOP' },
    ],
  });
  // Legacy / unattributed local turn (null agentPackage/agentName, empty skills/scripts)
  store.updateSession(localSess.id, { active: false });
  const legacySess = store.addSession({
    ...session(localRunId, null, 'planner', 'sdk-local-legacy'),
    workMode: 'factory_managed',
  });
  store.addLocalTurn({
    sessionRowId: legacySess.id,
    runId: localRunId,
    passKind: 'planner_fix',
    baseSha: 'b'.repeat(40),
  });
  const evInfo = store.appendActivityEvent({
    runId: localRunId,
    pieceId: null,
    sessionRowId: localSess.id,
    runtimeSource: 'factory_managed',
    eventId: 'lifecycle:start',
    sdkType: 'supervisor.status',
    category: 'lifecycle',
    level: 3,
    status: 'info',
    title: 'Starting planner_initial',
    payload: { summary: 'Starting planner_initial' },
    occurredAt: 1_100,
  })!;
  const evDebug = store.appendActivityEvent({
    runId: localRunId,
    pieceId: 'p1',
    sessionRowId: implSess.id,
    runtimeSource: 'factory_managed',
    eventId: 'tool:tc-1',
    sdkType: 'tool.execution_start',
    category: 'tool',
    level: 4,
    status: 'running',
    title: 'Running glob',
    payload: { toolName: 'glob' },
    occurredAt: 1_200,
  })!;
  const evTrace = store.appendActivityEvent({
    runId: localRunId,
    pieceId: 'p1',
    sessionRowId: implSess.id,
    runtimeSource: 'factory_managed',
    eventId: 'subagent:sa-1',
    sdkType: 'subagent.started',
    category: 'subagent',
    level: 5,
    status: 'running',
    title: 'Subagent trace',
    payload: { agentName: 'explore' },
    occurredAt: 1_300,
  })!;
  const evError = store.appendActivityEvent({
    runId: localRunId,
    pieceId: null,
    sessionRowId: localSess.id,
    runtimeSource: 'factory_managed',
    eventId: 'error:loop',
    sdkType: 'supervisor.error',
    category: 'error',
    level: 1,
    status: 'failed',
    title: 'Exceeded consecutive tool failures.',
    payload: { errorCode: 'LOCAL_TOOL_ERROR_LOOP' },
    occurredAt: 1_600,
  })!;

  const detail = reads.detail(alice, localRunId);
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  expect(detail.sessions[0]?.local).toMatchObject({
    passKind: 'planner_initial',
    status: 'failed',
    durationMs: 500,
    failureCategory: 'tool_error',
    errorCode: 'LOCAL_TOOL_ERROR_LOOP',
    errorNote: 'Exceeded consecutive tool failures.',
    errorDetail: 'Redacted error detail',
    exitCode: 1,
    exitSignal: 'SIGTERM',
    retryCount: 1,
    toolCallCount: 6,
    failedToolCount: 5,
    promptSummary: 'Plan issue #42',
    lastOutputExcerpt: 'Tried running tests',
    agentPackage: 'factory-planner',
    agentName: 'planner',
    agentSkills: ['factory-planner'],
    agentScripts: ['validate-plan.mjs'],
  });
  expect(detail.sessions.find((s) => s.id === localSess.id)?.local?.statusHistory).toHaveLength(3);
  expect(detail.sessions.find((s) => s.id === legacySess.id)?.local).toMatchObject({
    passKind: 'planner_fix',
    agentPackage: null,
    agentName: null,
    agentSkills: [],
    agentScripts: [],
  });

  // github_managed session leaves `local` undefined and serves unified runActivity too
  const ghRunId = create(43, 2_000, { workMode: 'github_managed' });
  const ghSess = store.addSession(session(ghRunId, null, 'planner', 'gh-1'));
  store.appendActivityEvent({
    runId: ghRunId,
    pieceId: null,
    sessionRowId: ghSess.id,
    runtimeSource: 'github_managed',
    eventId: 'github:task:1',
    sdkType: 'github.task_state',
    category: 'lifecycle',
    level: 3,
    status: 'running',
    title: 'GitHub task queued',
    payload: { state: 'queued' },
    occurredAt: 2_100,
  });
  const ghDetail = reads.detail(alice, ghRunId);
  expect(Value.Check(RunDetailResponse, ghDetail)).toBe(true);
  expect(ghDetail.sessions[0]?.local).toBeUndefined();
  const ghActivity = reads.activity(alice, ghRunId, {});
  expect(Value.Check(RunActivityResponse, ghActivity)).toBe(true);
  expect(ghActivity.workMode).toBe('github_managed');
  expect(ghActivity.live).toBe(true);
  expect(ghActivity.finalized).toBe(false);
  expect(ghActivity.mirrored).toBe(false);
  expect(ghActivity.events).toHaveLength(1);
  expect(ghActivity.events[0]).toMatchObject({ runtimeSource: 'github_managed', sdkType: 'github.task_state', level: 'info' });

  // Default minLevel=info returns error + info only, while levelCounts reflects all 5 tiers
  const defaultPage = reads.activity(alice, localRunId, {});
  expect(Value.Check(RunActivityResponse, defaultPage)).toBe(true);
  expect(defaultPage.workMode).toBe('factory_managed');
  expect(defaultPage.live).toBe(true);
  expect(defaultPage.finalized).toBe(false);
  expect(defaultPage.mirrored).toBe(false);
  expect(defaultPage.events.map((e) => e.seq)).toEqual([evInfo.seq, evError.seq]);
  expect(defaultPage.levelCounts).toEqual({ error: 1, warn: 0, info: 1, debug: 1, trace: 1 });
  expect(defaultPage.sessions[0]).toMatchObject({ id: localSess.id, passKind: 'planner_initial', failureCategory: 'tool_error' });

  // Explicit minLevel=debug and trace
  expect(reads.activity(alice, localRunId, { minLevel: 'debug' }).events.map((e) => e.seq)).toEqual([
    evInfo.seq, evDebug.seq, evError.seq,
  ]);
  expect(reads.activity(alice, localRunId, { minLevel: 'trace' }).events.map((e) => e.seq)).toEqual([
    evInfo.seq, evDebug.seq, evTrace.seq, evError.seq,
  ]);

  // Comma-separated categories, sessionId, pieceId, and scoped levelCounts
  const catFiltered = reads.activity(alice, localRunId, {
    minLevel: 'trace',
    categories: 'tool,subagent',
    sessionId: implSess.id,
    pieceId: 'p1',
  });
  expect(Value.Check(RunActivityResponse, catFiltered)).toBe(true);
  expect(catFiltered.events.map((e) => e.seq)).toEqual([evDebug.seq, evTrace.seq]);
  expect(catFiltered.levelCounts).toEqual({ error: 0, warn: 0, info: 0, debug: 1, trace: 1 });

  // Reject invalid minLevel or unknown categories
  expect(() => reads.activity(alice, localRunId, { minLevel: 'verbose' as ActivityLevelName })).toThrowError();
  expect(() => reads.activity(alice, localRunId, { categories: 'tool,bogus' })).toThrowError();

  // Forward pagination (limit + afterSeq)
  const page1 = reads.activity(alice, localRunId, { minLevel: 'info', limit: '1' });
  expect(Value.Check(RunActivityResponse, page1)).toBe(true);
  expect(page1.events).toHaveLength(1);
  expect(page1.events[0]?.seq).toBe(evInfo.seq);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextSeq).toBe(evInfo.seq);

  const page2 = reads.activity(alice, localRunId, { minLevel: 'info', afterSeq: String(page1.nextSeq), limit: '10' });
  expect(page2.events.map((e) => e.seq)).toEqual([evError.seq]);
  expect(page2.hasMore).toBe(false);
  expect(page2.hasEarlier).toBe(true);

  // Bounded tail read + beforeSeq
  const tailPage = reads.activity(alice, localRunId, { minLevel: 'info', tail: '1', limit: '1' });
  expect(Value.Check(RunActivityResponse, tailPage)).toBe(true);
  expect(tailPage.events.map((e) => e.seq)).toEqual([evError.seq]);
  expect(tailPage.hasEarlier).toBe(true);
  expect(tailPage.firstSeq).toBe(evError.seq);

  const earlierPage = reads.activity(alice, localRunId, { minLevel: 'info', beforeSeq: String(tailPage.firstSeq), limit: '5' });
  expect(earlierPage.events.map((e) => e.seq)).toEqual([evInfo.seq]);
  expect(earlierPage.hasEarlier).toBe(false);

  // Terminal run stays live until finalized; once finalized, live=false and finalized=true
  store.transition(localRunId, ['planning'], 'stopped', { attentionCode: null, attentionNote: null });
  const unfinalizedTerminal = reads.activity(alice, localRunId, {});
  expect(unfinalizedTerminal.finalized).toBe(false);
  expect(unfinalizedTerminal.live).toBe(true);

  store.markActivityFinalized(localRunId, 2_500);
  const finalizedTerminal = reads.activity(alice, localRunId, {});
  expect(finalizedTerminal.finalized).toBe(true);
  expect(finalizedTerminal.live).toBe(false);

  // Active mirrored run reports live: false and mirrored: true
  store.hydrateMirroredRun({
    run: {
      id: 'mirrored-activity-run', requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity',
      connectionGeneration: 1, copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7',
      defaultBranch: 'main', requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '199', parentIssueNumber: 199,
      title: 'Mirrored local run', issueUrl: 'https://github.com/org/repo/issues/199', workMode: 'factory_managed',
      customInstructions: null, planner: { model: 'gpt-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null }, reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null }, conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      state: 'working', resumeState: null, attentionCode: null, attentionNote: null, pendingFeedback: null,
      planCorrectionUsed: false, pull: null, nextPollAt: 1_000, createdAt: 1_000, updatedAt: 1_000,
      ownerDeviceId: 'device-remote', ownerDeviceName: 'Remote-Box', ownershipEpoch: 1, snapshotVersion: 1,
      remoteBlobSha: 'f'.repeat(40),
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });
  const mirroredRes = reads.activity(alice, 'mirrored-activity-run', {});
  expect(mirroredRes.live).toBe(false);
  expect(mirroredRes.mirrored).toBe(true);
  expect(mirroredRes.finalized).toBe(false);

  expect(() => reads.activity({ id: 'bob' }, localRunId, {})).toThrowError();
});

it("says whether a run's workspace can be shown", () => {
  const { db, clock, store, create, reads: withoutWorkspaces } = fixture();
  const workspacesRoot = mkdtempSync(join(tmpdir(), 'factory-run-reads-'));
  directories.push(workspacesRoot);
  const reads = createRunReads({ store, effects: createRunEffects(db), access: () => 'valid', workspacesRoot, now: () => clock.now });
  const workspace = (runId: string) => {
    const detail = reads.detail(alice, runId);
    expect(Value.Check(RunDetailResponse, detail)).toBe(true);
    return detail.workspace;
  };
  const local = create(42, 1_000);
  expect(workspace(local)).toEqual({ available: false, reasonCode: 'WORKSPACE_NOT_READY' });
  store.upsertWorkspace({ runId: local, branchName: 'factory/42', workspacePath: local, state: 'ready' });
  mkdirSync(join(workspacesRoot, local));
  // Never the path itself.
  expect(workspace(local)).toEqual({ available: true });
  expect(workspace(create(43, 2_000, { workMode: 'github_managed' }))).toBeUndefined();
  expect(withoutWorkspaces.detail(alice, local)).not.toHaveProperty('workspace');
});
