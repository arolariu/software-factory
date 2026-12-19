import SQLite from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Value from 'typebox/value';
import { afterEach, expect, it, vi } from 'vitest';
import { OperationResponse } from '../../../shared/slices/repositories/schemas.js';
import {
  PieceDecisionEvidenceResponse, RunActivityResponse, RunDetailResponse, RunsOverviewResponse, RunsResponse,
  type RunActivityLevelDto,
} from '../../../shared/slices/runs/schemas.js';
import { ActiveSessionsResponse, StatisticsResponse, type ActiveSessionSummary } from '../../../shared/slices/tasks/schemas.js';
import { openMigratedFileTestDb, openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from './store/run-effects.js';
import { createRunStore, type NewRun, type NewSession, type RequestKind, type RunStore } from './store/store.js';
import { createCursorCodec } from '../repositories/cursors.js';
import { pieceNotes } from './runtimes/github-managed/pieces.js';
import { gateNotes } from './pull-checks.js';
import { createRunReads } from './reads.js';
import { pendingPiece } from './commands/checked-run.test-helper.js';
import { nativeFeedbackBinding, readReviewEvidence } from './review-evidence.js';
import { reviewPath } from './instructions/document-contracts.js';
import { captureCost } from './costs.js';
import { hydrateCosts } from './hydrate-costs.js';
import type { CopilotReviewFeedback, Plan, RunAccess, SessionRecord } from './types.js';

const databases: SQLite.Database[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) if (db.open) db.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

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
  planner: { model: 'claude-opus-4', reasoningEffort: 'medium' }, implementer: { model: 'gpt-5', reasoningEffort: 'high' },
  reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
  merger: { model: 'gpt-5', reasoningEffort: null },
  ...patch,
});
const bob = { requesterId: 'bob', connectionId: 'bob-conn', identityId: 'bob-identity', requesterLogin: 'bob', requesterGithubId: '15' };
const elsewhere = { connectionId: 'conn-other', repoId: 'other' };
const emptyStatistics = {
  activeTasks: 0, completed: 0, stopped: 0, failed: 0, draftPrs: 0, credits: { measured: null, unmeasuredTasks: 0 },
  repositories: [], unchecked: [], weekly: [],
};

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
    store, effects, access: (connectionId) => grants.get(connectionId) ?? 'denied', cursorKey, now: () => clock.now,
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
    store, effects: createRunEffects(db), cursorKey, access: () => 'valid', localTarget: () => 'main',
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

it('pages active runs with a signed cursor', () => {
  const { store, reads, create } = fixture();
  const oldest = create(41, 1_000);
  const tied = [create(42, 2_000), create(43, 2_000)].sort();
  const newest = create(44, 3_000);
  store.transition(create(45, 4_000), ['planning'], 'stopped');
  create(46, 5_000, elsewhere);
  create(47, 6_000, bob);

  const first = reads.list(alice, 'conn', { state: 'active', limit: '2' });
  expect(Value.Check(RunsResponse, first)).toBe(true);
  expect(first.items.map(({ runId }) => runId)).toEqual([newest, tied[0]]);
  expect(first.items[0]).toEqual({
    runId: newest, workItemKey: '44', title: 'Issue 44', issueUrl: 'https://github.com/org/repo/issues/44', state: 'planning',
    workMode: 'factory_managed', pieceCounts: {}, liveSessions: 0, usage: { measured: null, unmeasuredSessions: 0 },
    updatedAt: '1970-01-01T00:00:03.000Z',
    ownership: { syncMode: 'owned', deviceId: null, deviceName: null, epoch: 1 },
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
  // The run still keeps its issue from starting another one, but no longer names itself there.
  expect(reads.issueRuns(alice, 'conn', 'repo')('42')).toEqual({ reasonCode: 'RUN_ALREADY_ACTIVE', run: null });

  grants.set('conn', 'unverified');
  expect(reads.detail(alice, mine).run.runId).toBe(mine);
  expect(reads.list(alice, 'conn', { state: 'active' }).items).toHaveLength(1);
});

it('leaves a run on an unchecked connection out of the cross-repository reads', () => {
  const { store, grants, reads, create } = fixture();
  const runId = create(42, 1_000);
  store.transition(runId, ['planning'], 'awaiting_approval');
  expect(reads.activeSessions(alice)).toHaveLength(1);
  grants.set('conn', 'unverified');
  expect(reads.activeSessions(alice)).toEqual([]);
  expect(reads.statistics(alice)).toMatchObject({ active: 0 });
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
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  expect(detail).toMatchObject({
    planner: { model: 'claude-opus-4', reasoningEffort: 'medium' },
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
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  expect(detail).toMatchObject({ plan: { revision: 1, decision: 'approve' }, previousPlan: null, revisionsLeft: 2 });
  expect(detail.pieces.map(({ id, state, issue, pr, label, round }) => ({ id, state, issue, pr, label, round }))).toEqual([
    { id: 'p1', state: 'pending', issue: null, pr: null, label: null, round: 0 },
    { id: 'p2', state: 'pending', issue: null, pr: null, label: null, round: 0 },
  ]);
});

it.each([true, false])('separates open findings from failed checks and counts a request before any fix runs (%s)', async (finding) => {
  const { db, reads } = fixture();
  const { runId, ports, commands, fix, pieceId, store } = await pendingPiece(db, alice.id, finding);
  const detail = reads.detail(alice, runId);
  const overview = reads.overview(alice, { repoId: 'other' });
  for (const view of [detail, overview.runs[0]!]) {
    expect(view.pendingItems?.map((item) => item.type)).toEqual(['piece_decision']);
    expect(view.pendingItems?.[0]).toMatchObject({
      kind: 'decision', pieceId, decisionId: fix.decisionId, externalUrl: null,
      label: finding ? '1 finding and 1 failed check' : '1 failed check',
    });
    expect(view.pieces[0]).toMatchObject({
      reviewAttempt: 1, automaticFixesUsed: 2, ownerCycles: 0,
      openFindings: finding ? 1 : 0, failedChecks: 1, acceptedRisk: false, decisionId: fix.decisionId,
    });
  }
  expect(Value.Check(RunDetailResponse, detail) && Value.Check(RunsOverviewResponse, overview)).toBe(true);
  expect(ports.calls).toEqual([]);
  const receipt = await commands.act(alice, runId, fix);
  expect(await commands.act(alice, runId, fix)).toEqual(receipt);
  expect(store.activeSession(runId, 'implementer', pieceId)).toBeUndefined();
  expect(reads.detail(alice, runId).pieces[0]).toMatchObject({
    ownerCycles: 1, reviewAttempt: 1, automaticFixesUsed: 2, decisionId: null, acceptedRisk: false,
  });
  expect(reads.overview(alice).runs[0]?.pendingItems).toEqual([]);
});

it('does not show an inconsistent approval when a mirrored decision has no local ID', async () => {
  const { db, reads } = fixture();
  const { runId, pieceId, store } = await pendingPiece(db, alice.id, false);
  store.updatePiece(runId, pieceId, { openFindings: 2 });
  db.prepare("UPDATE runs SET sync_mode='mirrored' WHERE id=?").run(runId);
  const detail = reads.detail(alice, runId);
  for (const view of [detail, reads.overview(alice).runs[0]!]) {
    expect(view.pieces[0]).toMatchObject({ decisionId: null, openFindings: null, failedChecks: 1 });
  }
  expect(detail.pieces[0]?.review).toBeNull();
});

async function disclosureFixture(native = false) {
  const { db, grants } = fixture();
  const f = await pendingPiece(db, alice.id, !native);
  const { runId, store, pieceId, ports, head, verdict, control, effects, pull, fix } = f;
  const { state } = ports;
  const feedback: CopilotReviewFeedback[] = [
    { source: 'inline_comment', path: 'src/p1.ts', line: 8, body: '<script>ignored()</script>' },
    { source: 'pull_comment', body: 'Check the boundary.' },
  ];
  if (native) {
    const review = { headSha: head, providerRef: 'RR_pinned', feedback, findings: [] };
    state.copilotReviews.push({ ...review, state: 'completed', pullNumber: pull.number });
    store.updateRound(runId, pieceId, 1, {
      apiReviewStatus: 'completed', apiReviewHeadSha: head, apiReviewProviderRef: review.providerRef,
      apiReviewFindingCount: 2, apiReviewReason: nativeFeedbackBinding(pull.number, { ...review, status: 'completed' }),
    });
  } else {
    verdict.findings = Array.from({ length: 20 }, (_, index) => ({
      path: 'src/p1.ts', line: index + 1, severity: 'medium', summary: `Issue ${index + 1}`,
      suggestion: '<img src=x onerror=ignored()>', ...(index !== 0 && { criterionIndex: 1 }),
    }));
    store.updateRound(runId, pieceId, 1, { verdict });
    state.files.get(head)!.set(reviewPath(42, pieceId, 1), `Checked offsets.\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``);
  }
  state.statuses.set(head, [{ context: 'status', state: 'error', url: 'javascript:ignored()' }]);
  state.checkRuns.set(head, [{
    id: 2, name: 'unit', status: 'completed', conclusion: 'timed_out', url: 'https://checks.example/2',
  }]);
  const evidence = await readReviewEvidence(
    ports.github, store.run(runId)!, store.pieces(runId)[0]!, store.rounds(runId, pieceId)[0]!, control.pieceStartSha,
  );
  if (evidence.kind !== 'current') throw new Error(evidence.reason);
  store.saveReviewControl(runId, pieceId, control.version, {
    ...control, version: control.version + 1, decision: {
      ...control.decision!, evidenceDigest: evidence.digest, failingChecks: evidence.checks.failing,
      nativeReview: native ? { pullNumber: pull.number, headSha: head, providerRef: 'RR_pinned', findingCount: 2 } : null,
    },
  });
  store.updatePiece(runId, pieceId, { openFindings: native ? 4 : 22 });
  const reads = createRunReads({
    store, effects, access: (id) => grants.get(id) ?? 'denied', cursorKey, openRepository: async () => ports.github,
  });
  ports.calls.length = 0;
  return { ...f, reads, grants, read: () => reads.pieceDecision(alice, runId, fix.decisionId) };
}

it('shows all 20 findings with their own location, linked criterion and suggestion and only safe failure links', async () => {
  const { read, reads, runId } = await disclosureFixture();
  const result = await read();
  expect(Value.Check(PieceDecisionEvidenceResponse, result)).toBe(true);
  expect(result.status).toBe('current');
  expect(result.findings).toHaveLength(20);
  expect(result.findings?.[0]).toMatchObject({ summary: 'Issue 1', line: 1, criterion: null, evidence: null });
  expect(result.findings?.at(-1)).toMatchObject({
    severity: 'medium', summary: 'Issue 20', line: 20, path: 'src/p1.ts', criterionIndex: 1, criterion: 'No skipped rows.',
    evidence: 'First row missing.', suggestion: '<img src=x onerror=ignored()>', source: 'review',
  });
  expect(result.failedChecks).toMatchObject([
    { source: 'check', name: 'unit', outcome: 'timed_out', url: 'https://checks.example/2' },
    { source: 'check', name: 'status', outcome: 'error', url: null },
  ]);
  expect(reads.detail(alice, runId).pendingItems?.[0]?.label).toBe('20 findings and 2 failed checks');
});

it('loads native items only on demand and never treats lost or edited provider evidence as clean', async () => {
  const { read, reads, runId, ports, head } = await disclosureFixture(true);
  const overview = reads.overview(alice);
  expect(overview.runs[0]?.pieces[0]).toMatchObject({ openFindings: 2, failedChecks: 2 });
  expect(JSON.stringify([overview, reads.detail(alice, runId)])).not.toContain('ignored()');
  expect(ports.calls).toEqual([]);
  const result = await read();
  expect(Value.Check(PieceDecisionEvidenceResponse, result)).toBe(true);
  expect(result).toMatchObject({
    status: 'current', nativeHeadSha: head, findings: [], nativeFeedback: [
      { source: 'inline_comment', line: 8, path: 'src/p1.ts', body: '<script>ignored()</script>' },
      { source: 'pull_comment', body: 'Check the boundary.' },
    ],
  });
  expect(ports.calls.filter((call) => call === 'github.observeCopilotReview')).toHaveLength(1);
  ports.state.copilotReviews[0]!.feedback![0]!.body = 'Edited.';
  expect(await read()).toMatchObject({
    status: 'stale', reasonCode: 'NATIVE_REVIEW_CHANGED', nativeFeedback: null,
    actions: { acceptPieceRisk: { available: false }, requestFixReview: { available: false }, recheckPiece: { available: true } },
  });
  ports.state.copilotReviews.length = 0;
  const unavailable = await read();
  expect(unavailable).toMatchObject({
    status: 'unavailable', reasonCode: 'NATIVE_REVIEW_UNAVAILABLE', nativeFeedback: null, nativeFindingCount: 2,
    actions: { acceptPieceRisk: { available: false }, requestFixReview: { available: false }, recheckPiece: { available: true } },
  });
  expect(unavailable.failedChecks).toHaveLength(2);
  expect(ports.calls).not.toContain('github.requestCopilotReview');
});

it('keeps accepted native evidence anchored to the original publication even when the PR moved', async () => {
  const { read, runId, ports, pull, store, commands, accept, head } = await disclosureFixture(true);
  await commands.act(alice, runId, accept);
  ports.copilot.commit(pull.number, { 'src/change.ts': 'later' });
  store.setPull(runId, pull);
  ports.calls.length = 0;
  const result = await read();
  expect(result).toMatchObject({ status: 'accepted', acceptedRisk: true, nativeHeadSha: head, branchHeadSha: head });
  expect(result.nativeFeedback).toHaveLength(2);
  expect(ports.calls).toEqual(['github.observeCopilotReview']);
  ports.state.copilotReviews.length = 0;
  const unavailable = await read();
  expect(unavailable).toMatchObject({
    status: 'unavailable', reasonCode: 'NATIVE_REVIEW_UNAVAILABLE', acceptedRisk: true, nativeFeedback: null,
    actions: { recheckPiece: { available: false } },
  });
  expect(unavailable.failedChecks).toHaveLength(2);
});

it.each(['missing', 'truncated', 'inconsistent', 'wrong head'] as const)(
  'does not present a %s stored review as a clean or actionable disclosure', async (problem) => {
    const { read, runId, reads, pieceId, store, verdict, ports } = await disclosureFixture();
    if (problem === 'truncated') verdict.findings.pop();
    if (problem === 'inconsistent') verdict.verdict = 'approve';
    if (problem === 'wrong head') verdict.headSha = '1'.repeat(40);
    store.updateRound(runId, pieceId, 1, { verdict: problem === 'missing' ? null : verdict });
    const disclosure = await read();
    expect(disclosure).toMatchObject({
      status: 'unavailable', findings: null, criteriaChecks: null,
      actions: { requestFixReview: { available: false }, acceptPieceRisk: { available: false }, recheckPiece: { available: false } },
    });
    const detail = reads.detail(alice, runId);
    expect(detail.pieces[0]).toMatchObject({ review: null, openFindings: null, failedChecks: 2 });
    expect(detail.pendingItems?.[0]?.label).toMatch(/unavailable/i);
    expect(reads.overview(alice).runs[0]?.pendingItems).toEqual(detail.pendingItems);
    expect(ports.calls).toEqual([]);
  },
);

it('does not disclose an edited body for an accepted native count without its original binding', async () => {
  const { read, store, runId, ports, pieceId, commands, accept } = await disclosureFixture(true);
  await commands.act(alice, runId, accept);
  store.updateRound(runId, pieceId, 1, { apiReviewReason: null });
  ports.state.copilotReviews[0]!.feedback![0]!.body = 'No proof for this edit.';
  const evidence = await read();
  expect(evidence).toMatchObject({
    acceptedRisk: true, status: 'unavailable', reasonCode: 'NATIVE_REVIEW_INCOMPLETE', nativeFeedback: null,
  });
});

it.each(['pending', 'accepted'] as const)('reports missing native proof on a %s disclosure instead of an empty list', async (status) => {
  const { db } = fixture();
  const { commands, runId, ports, store, effects, pieceId, accept, head } = await pendingPiece(db);
  if (status === 'accepted') await commands.act(alice, runId, accept);
  store.updateRound(runId, pieceId, 1, { apiReviewStatus: 'pending', apiReviewHeadSha: head });
  const reads = createRunReads({
    store, effects, cursorKey, access: () => 'valid', openRepository: async () => ports.github,
  });
  expect(await reads.pieceDecision(alice, runId, accept.decisionId)).toMatchObject({
    status: 'unavailable', reasonCode: 'NATIVE_REVIEW_INCOMPLETE', nativeFeedback: null,
    actions: { requestFixReview: { available: false }, acceptPieceRisk: { available: false } },
  });
});

it('shows unrelated failure proof only on the rechecked disclosure, not a same-name status', async () => {
  const { reads, runId, store, ports, head, initial, pieceId, commands, recheck } = await disclosureFixture();
  const failure = {
    name: 'style', appId: 5, checkRunId: 23, diagnosticDigest: 'f'.repeat(64), sourceRule: 'trailing_whitespace',
    path: 'src/legacy.ts', location: { startLine: 1, endLine: 1, startColumn: null, endColumn: null },
  } as const;
  for (const tree of ports.state.files.values()) tree.set(failure.path, 'trailing \n');
  ports.state.statuses.delete(head);
  ports.state.checkRuns.set(head, [{ id: 23, name: 'style', appId: 5, status: 'completed', conclusion: 'failure', url: null }]);
  ports.state.failureEvidence.set(initial, [{ ...failure, checkRunId: 15 }]);
  ports.state.failureEvidence.set(head, [failure]);
  await commands.act(alice, runId, recheck);
  const changed = store.reviewControl(runId, pieceId)!.decision!;
  const result = await reads.pieceDecision(alice, runId, changed.id);
  expect(result.failedChecks).toEqual([{
    source: 'check', name: 'style', outcome: 'failure', url: null, attribution: 'unrelated',
    unrelated: { beforeRef: `${initial}:15`, afterRef: `${head}:23` },
  }]);
  expect(JSON.stringify(result)).not.toContain(failure.diagnosticDigest);
  ports.state.statuses.set(head, [{ context: 'style', state: 'failure', url: null }]);
  expect((await reads.pieceDecision(alice, runId, changed.id)).status).toBe('stale');
});

it.each(['grant', 'signed out', 'review', 'control', 'effect'] as const)(
  'checks %s again after reading provider evidence, never returning stale authority', async (change) => {
    const { read, store, runId, ports, grants, effects, reviewer, pieceId } = await disclosureFixture();
    const statuses = ports.github.statuses;
    ports.github.statuses = async (sha) => {
      if (change === 'grant') grants.set('conn', 'unverified');
      if (change === 'signed out') grants.set('conn', 'denied');
      if (change === 'review') store.updateSession(reviewer.id, { active: true });
      if (change === 'control') {
        const current = store.reviewControl(runId, pieceId)!;
        store.saveReviewControl(runId, pieceId, current.version, { ...current, version: current.version + 1 });
      }
      if (change === 'effect') effects.begin(effects.reserve({
        runId, generation: 1, pieceId, kind: 'post_comment', subject: 'pending',
      }).id);
      return statuses(sha);
    };
    await expect(read()).rejects.toThrow(change === 'grant' ? 'ACCESS_UNVERIFIED' : change === 'signed out' ? 'NOT_FOUND' : 'SNAPSHOT_CHANGED');
  },
);

it('describes the pieces with their labels, review attempts and actions', () => {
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
      round: 1, reviewAttempt: 1, automaticFixesUsed: 0, ownerCycles: 0, decisionId: null, acceptedRisk: false,
      openFindings: null, failedChecks: null, review: null, blockerNote: null, note: null, previousPrs: [],
      actions: {
        retryPiece: { available: false, reasonCode: 'NOT_NEEDED' },
        retryReview: { available: false, reasonCode: 'SESSION_ACTIVE' },
        skipPiece: { available: false, reasonCode: 'SESSION_ACTIVE' },
      },
    },
    {
      id: 'p2', ordinal: 2, title: 'Docs for large imports', state: 'blocked', blocker: null, dependsOn: ['p1'],
      label: 'Waiting · blocked by #57 (merge PR #61)', issue: { number: 58, url: 'https://github.com/org/repo/issues/58' },
      pr: null, checks: null, checkCounts: null, round: 0, reviewAttempt: 0, automaticFixesUsed: 0, ownerCycles: 0,
      decisionId: null, acceptedRisk: false, openFindings: null, failedChecks: null,
      review: null, blockerNote: null, note: null, previousPrs: [],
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
  expect(pieces()[0]).toMatchObject({
    round: 3, reviewAttempt: 3, automaticFixesUsed: 2, ownerCycles: 0, actions: { retryReview: { available: true } },
  });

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
  expect(Value.Check(RunDetailResponse, reads.detail(alice, runId))).toBe(true);
  expect(pieces()[0]).toMatchObject({ checkCounts: { passed: 3, total: 4 }, review: { verdict: 'changes_requested' }, blockerNote: null });
  expect(pieces()[0]?.review?.truncated).toBe(true);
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
  expect(reads.list(alice, 'conn', { state: 'active' }).items[0]?.usage).toEqual(detail.run.usage);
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
  const [row] = reads.list(alice, 'conn', { state: 'active' }).items;
  expect(row).toMatchObject({ pieceCounts: { in_review: 1, blocked: 1 }, liveSessions: 2 });
  expect(Value.Check(RunsResponse, { items: [row], nextCursor: null })).toBe(true);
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

  // List, detail, overview, issueRuns, and statistics include the mirrored run with ownership metadata.
  const listed = reads.list(alice, 'conn', { state: 'active' });
  expect(Value.Check(RunsResponse, listed)).toBe(true);
  expect(listed.items[0]?.ownership).toEqual({
    syncMode: 'mirrored',
    deviceId: 'device-b',
    deviceName: 'MacBook-Pro',
    epoch: 2,
  });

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
  expect(Value.Check(ActiveSessionsResponse, { repositories: [], unchecked: [], sessions })).toBe(true);
  expect(sessions.map(({ owner, connectionId, state, blocker }) => [owner, connectionId, state, blocker])).toEqual([
    [{ kind: 'run', runId: awaiting, pieceId: null, role: 'planner' }, 'conn', 'waiting_input', 'plan_approval'],
    [{ kind: 'run', runId: busy, pieceId: 'p1', role: 'implementer' }, 'conn', 'running', null],
  ]);
  expect(sessions[0]).toEqual({
    sessionId: `${awaiting}:plan`, owner: { kind: 'run', runId: awaiting, pieceId: null, role: 'planner' }, repoId: 'repo',
    connectionId: 'conn', workItemKey: '42', title: 'Issue 42', issueUrl: 'https://github.com/org/repo/issues/42',
    state: 'waiting_input', blocker: 'plan_approval',
  });
  expect(sessions[1]?.sessionId).toBe(implementer.id);
});

it('maps active planner, implementer and reviewer sessions to Active Sessions rows', () => {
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
  const planner = add(null, 'planner', 'planner-1', 'in_progress');
  add('p1', 'implementer', 'implementer-old', 'in_progress', false);
  const implementer = add('p1', 'implementer', 'implementer-1', 'in_progress');
  const reviewer = add('p1', 'reviewer', 'reviewer-1', 'queued');
  const waiting = add('p2', 'implementer', 'implementer-2', 'waiting_for_user');
  store.updatePiece(runId, 'p2', { state: 'implementing' });
  const rows: ActiveSessionSummary['sessions'] = reads.activeSessions(alice);
  expect(Value.Check(ActiveSessionsResponse, { repositories: [], unchecked: [], sessions: rows })).toBe(true);
  const piece1 = {
    repoId: 'repo', connectionId: 'conn', workItemKey: '57', title: 'Page cursor encoding', issueUrl: 'https://github.com/org/repo/issues/57',
  };
  const owner = (pieceId: string | null, role: 'planner' | 'implementer' | 'reviewer') => ({ kind: 'run', runId, pieceId, role });
  // The working planner names the run's parent issue.
  const plannerRow = {
    sessionId: planner, owner: owner(null, 'planner'), repoId: 'repo', connectionId: 'conn', workItemKey: '42', title: 'Issue 42',
    issueUrl: 'https://github.com/org/repo/issues/42', state: 'running', blocker: null,
  };
  expect(rows).toEqual([
    { sessionId: `${runId}:p1:checks`, owner: owner('p1', 'implementer'), ...piece1, state: 'waiting_input', blocker: 'checks_approval' },
    plannerRow,
    { sessionId: reviewer, owner: owner('p1', 'reviewer'), ...piece1, state: 'queued', blocker: null },
    {
      sessionId: waiting, owner: owner('p2', 'implementer'), repoId: 'repo', connectionId: 'conn', workItemKey: '58',
      title: 'Docs for large imports', issueUrl: 'https://github.com/org/repo/issues/58', state: 'waiting_input', blocker: 'agent_waiting',
    },
  ]);

  store.updatePiece(runId, 'p1', { blocker: null });
  expect(reads.activeSessions(alice).slice(0, 3)).toEqual([
    plannerRow,
    { sessionId: implementer, owner: owner('p1', 'implementer'), ...piece1, state: 'running', blocker: null },
    { sessionId: reviewer, owner: owner('p1', 'reviewer'), ...piece1, state: 'queued', blocker: null },
  ]);
  for (const id of [planner, implementer, reviewer]) store.updateSession(id, { providerState: 'idle' });
  store.updateSession(waiting, { providerState: null });
  expect(reads.activeSessions(alice)).toEqual([]);
});

it('lists a planner waiting for the requester as attention, but never beside its plan awaiting approval', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  const planner = store.addSession(session(runId, null, 'planner', 'planner-1'));
  store.updateSession(planner.id, { providerState: 'waiting_for_user' });
  store.block(runId, 'needs_attention', 'PLANNER_WAITING');
  const parent = {
    repoId: 'repo', connectionId: 'conn', workItemKey: '42', title: 'Issue 42', issueUrl: 'https://github.com/org/repo/issues/42',
  };
  const owner = { kind: 'run', runId, pieceId: null, role: 'planner' };
  const rows = reads.activeSessions(alice);
  expect(Value.Check(ActiveSessionsResponse, { repositories: [], unchecked: [], sessions: rows })).toBe(true);
  expect(rows).toEqual([{ sessionId: planner.id, owner, ...parent, state: 'waiting_input', blocker: 'agent_waiting' }]);
  store.updateSession(planner.id, { providerState: 'queued' });
  expect(reads.activeSessions(alice)).toEqual([{ sessionId: planner.id, owner, ...parent, state: 'queued', blocker: null }]);
  store.updateSession(planner.id, { providerState: 'idle' });
  expect(reads.activeSessions(alice)).toEqual([]);

  // A plan awaiting approval stands alone, even while its planner's task still reads as busy or waiting.
  store.resume(runId);
  store.appendRevision(runId, plan);
  store.transition(runId, ['planning'], 'awaiting_approval');
  for (const providerState of ['in_progress', 'waiting_for_user'] as const) {
    store.updateSession(planner.id, { providerState });
    expect(reads.activeSessions(alice), providerState).toEqual([
      { sessionId: `${runId}:plan`, owner, ...parent, state: 'waiting_input', blocker: 'plan_approval' },
    ]);
  }
});

it('hides a planner whose run gave up on planning, and keeps one that waits for the requester', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000);
  const planner = store.addSession(session(runId, null, 'planner', 'planner-1'));
  const rows = () => reads.activeSessions(alice).map(({ owner, state, blocker }) => [owner.kind === 'run' && owner.role, state, blocker]);
  for (const providerState of ['in_progress', 'waiting_for_user'] as const) {
    store.updateSession(planner.id, { providerState });
    expect(rows(), providerState).toHaveLength(1);
    // The planner's last read state goes stale once the run needs the requester for anything but its waiting planner.
    for (const code of ['PLAN_INVALID', 'PLANNING_FAILED', 'RUNS_DISABLED']) {
      store.block(runId, 'needs_attention', code);
      expect(rows(), `${providerState} ${code}`).toEqual([]);
      store.resume(runId);
    }
  }
  store.block(runId, 'needs_attention', 'PLANNER_WAITING');
  expect(rows()).toEqual([['planner', 'waiting_input', 'agent_waiting']]);
});

it('shows one approval row for each piece waiting on workflow or deployment approval, each with its own blocker', () => {
  const { store, reads, create } = fixture();
  const runId = create(42, 1_000, { workMode: 'github_managed' });
  working(store, runId);
  store.updatePiece(runId, 'p1', { blocker: 'workflow_approval' });
  const implementer = store.addSession({ ...session(runId, 'p1', 'implementer', 'task-1'), workMode: 'github_managed' });
  store.updateSession(implementer.id, { providerState: 'idle' });
  store.updatePiece(runId, 'p2', { state: 'in_review', blocker: 'deployment_approval', prNumber: 62, headSha: 'def456' });
  const rows = reads.activeSessions(alice);
  expect(Value.Check(ActiveSessionsResponse, { repositories: [], unchecked: [], sessions: rows })).toBe(true);
  const waiting = { repoId: 'repo', connectionId: 'conn', state: 'waiting_input' };
  expect(rows).toEqual([
    {
      sessionId: `${runId}:p1:checks`, owner: { kind: 'run', runId, pieceId: 'p1', role: 'implementer' }, ...waiting,
      blocker: 'checks_approval', workItemKey: '57', title: 'Page cursor encoding', issueUrl: 'https://github.com/org/repo/issues/57',
    },
    {
      sessionId: `${runId}:p2:checks`, owner: { kind: 'run', runId, pieceId: 'p2', role: 'implementer' }, ...waiting,
      blocker: 'deployment_approval', workItemKey: '58', title: 'Docs for large imports',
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
  captureCost(store, measured, 'sdk', 'implementer-1', { aiCredits: 1.5, premiumRequests: 2 }, 1_000);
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
  expect(Value.Check(StatisticsResponse, { ...emptyStatistics, runs })).toBe(true);
  expect(reads.list(alice, 'conn', { state: 'active' }).items[0]?.pieceCounts).toEqual({ merged: 1, blocked: 1 });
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
  expect(reads.detail(alice, runId).pieces.map(({ id, note }) => [id, note])).toEqual([
    ['p1', pieceNotes.planChanged], ['p2', pieceNotes.reviewChangedCode],
  ]);
  expect(Value.Check(RunDetailResponse, reads.detail(alice, runId))).toBe(true);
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
  expect(reads.statistics(alice).usage).toEqual({ aiCredits: 2.5, premiumRequests: null, unmeasuredSessions: 0 });
});

it('counts a completed GitHub-managed run as a delivered pull request', () => {
  const { store, reads, create } = fixture();
  const done = create(42, 1_000, { workMode: 'github_managed' });
  store.appendRevision(done, plan, { headSha: 'abc', outsideFiles: 0 });
  store.decideRevision(done, 1, 'approve', null);
  store.createPieces(done, plan);
  for (const id of ['p1', 'p2']) store.updatePiece(done, id, { state: 'ready', openFindings: 0 });
  store.transition(done, ['planning'], 'ready_for_review');
  store.transition(done, ['ready_for_review'], 'completed');

  const active = create(43, 2_000, { workMode: 'github_managed' });
  store.transition(active, ['planning'], 'ready_for_review');

  expect(reads.statistics(alice)).toMatchObject({ active: 1, completed: 1, deliveredPrs: 1 });
});

it('counts a completed single-PR factory-managed run with ready pieces as a delivered pull request', () => {
  const { store, reads, create } = fixture();
  const done = create(42, 1_000, { workMode: 'factory_managed' });
  store.appendRevision(done, plan, { headSha: 'abc', outsideFiles: 0 });
  store.decideRevision(done, 1, 'approve', null);
  store.createPieces(done, plan);
  for (const id of ['p1', 'p2']) store.updatePiece(done, id, { state: 'ready', openFindings: 0 });
  store.transition(done, ['planning'], 'ready_for_review');
  store.transition(done, ['ready_for_review'], 'completed');

  const active = create(43, 2_000, { workMode: 'factory_managed' });
  store.transition(active, ['planning'], 'ready_for_review');

  expect(reads.statistics(alice)).toMatchObject({ active: 1, completed: 1, deliveredPrs: 1 });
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
    access: () => 'valid', cursorKey, now: () => clock.now,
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
        access: () => 'valid', cursorKey, now: () => clock.now });
      return { connection, restored, reads };
    };
    const snapshot = (reads: ReturnType<typeof createRunReads>) => {
      const details = [historical, reused, switched].map((id) => reads.detail(alice, id));
      const list = reads.list(alice, 'conn', { state: 'active' }).items;
      const overview = reads.overview(alice).runs;
      for (const detail of details) {
        expect(list.find((row) => row.runId === detail.run.runId)?.usage).toEqual(detail.run.usage);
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
    list: restartedReads.list(alice, 'conn', { state: 'active' }),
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
  expect(before.list.items[0]?.usage).toEqual(before.detail.run.usage);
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
    detail: reader.detail(alice, runId), list: reader.list(alice, 'conn', { state: 'active' }),
    overview: reader.overview(alice),
  });
  const before = snapshot(reads);
  expect(before.detail.run.usage).toEqual({ measured: 4, unmeasuredSessions: 1 });
  expect(before.detail.costTotals).toEqual({ aiCredits: 4, premiumRequests: 3, unmeasuredSessions: 1 });
  expect(before.detail.costs?.map((row) => [row.aiCredits, row.premiumRequests])).toEqual([[2, 1], [null, null]]);
  expect(before.list.items[0]?.usage).toEqual(before.detail.run.usage);
  expect(before.overview.runs[0]?.usage).toMatchObject({ measured: 4, premiumRequests: 3, unmeasuredSessions: 1 });
  expect(Value.Check(RunDetailResponse, before.detail)).toBe(true);
  db.close();
  const reopened = new SQLite(file);
  databases.push(reopened);
  reopened.pragma('foreign_keys=ON');
  const restored = createRunStore(reopened, () => clock.now);
  const restartedReads = createRunReads({ store: restored, effects: createRunEffects(reopened, () => clock.now),
    access: () => 'valid', cursorKey, now: () => clock.now });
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
  store.createPieces(localRunId, {
    summary: 'Plan',
    pieces: [{ id: 'p1', title: 'Piece 1', scope: 's', acceptanceChecks: ['a'], dependsOn: [] }],
  });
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
  expect(() => reads.activity(alice, localRunId, { minLevel: 'verbose' as RunActivityLevelDto })).toThrowError();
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

it('exposes runnerId, byocQuestions, and live console events for workMode=byoc runs', () => {
  const { db, clock, store } = fixture();
  const effects = createRunEffects(db, () => clock.now);
  const runnerId = '11111111-1111-4111-8111-111111111111';
  db.exec(`
    INSERT INTO runners (id,user_id,name,public_key,platform,arch,version,protocol_version,state,is_default,capacity,created_at,updated_at)
      VALUES ('${runnerId}','alice','dev-box','pk-1','linux','x64','1.0.0',1,'paired',1,2,1,1);
  `);
  const runId = store.createRun(newRun(99, { workMode: 'byoc', runnerId }));
  const sess = store.addSession({
    runId, pieceId: null, role: 'planner', workMode: 'byoc', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: null, pendingTurnId: 'planner_initial',
  });
  store.addLocalTurn({ sessionRowId: sess.id, runId, passKind: 'planner_initial', baseSha: 'a'.repeat(40) });
  store.appendActivityEvent({
    runId,
    pieceId: null,
    sessionRowId: sess.id,
    runtimeSource: 'byoc',
    eventId: `byoc:${sess.id}:1`,
    sourceVersion: `byoc:${sess.id}:1`,
    sdkType: 'byoc.status',
    category: 'lifecycle',
    level: 3,
    status: 'info',
    title: 'BYOC planning started',
    payload: { summary: 'BYOC planning started' },
    occurredAt: 10_000,
  });

  const byocReads = createRunReads({
    store,
    effects,
    access: () => 'valid',
    cursorKey: new Uint8Array(32).fill(5),
    listByocQuestions: (id) => id === runId ? [{
      id: 'q-1',
      runId,
      leaseId: 'lease-1',
      sessionRowId: sess.id,
      question: 'Use Redis or SQLite?',
      choices: ['Redis', 'SQLite'],
      state: 'open',
      answer: null,
      delivered: false,
      createdAt: 10_000,
      answeredAt: null,
    }] : [],
  });

  const detail = byocReads.detail(alice, runId);
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  expect(detail.runnerId).toBe(runnerId);
  expect(detail.byocQuestions).toEqual([{
    id: 'q-1',
    leaseId: 'lease-1',
    sessionRowId: sess.id,
    question: 'Use Redis or SQLite?',
    choices: ['Redis', 'SQLite'],
    state: 'open',
    answer: null,
    createdAt: new Date(10_000).toISOString(),
    answeredAt: null,
  }]);

  const activitySnap = byocReads.activity(alice, runId, {});
  expect(activitySnap.live).toBe(true);
  expect(activitySnap.events).toHaveLength(1);
  expect(activitySnap.events[0]).toMatchObject({
    runtimeSource: 'byoc',
    sdkType: 'byoc.status',
    payload: { summary: 'BYOC planning started' },
  });
});
