import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import type { Plan, Verdict, WorkMode } from '../runs/types.js';
import { captureCost, costObservationMarker } from '../runs/costs.js';
import { migrate } from './migrations.js';
import { createRunStore, type NewRun, type NewSession } from './run-store.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) if (db.open) db.close(); });

const uuid = /^[0-9a-f-]{36}$/;
const plan: Plan = {
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'import cursor', acceptanceChecks: ['tests over 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'docs', acceptanceChecks: [], dependsOn: ['p1'] },
  ],
};
const newRun = (issue = 42, patch: Partial<NewRun> = {}): NewRun => ({
  requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
  copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
  requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issue), parentIssueNumber: issue,
  title: 'Fix pagination on large imports', issueUrl: `https://github.com/org/repo/issues/${issue}`, workMode: 'factory_managed',
  planner: { model: 'claude-opus-4', reasoningEffort: 'medium' }, implementer: { model: 'gpt-5', reasoningEffort: 'high' },
  reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
  merger: { model: 'claude-sonnet-4', reasoningEffort: null },
  ...patch,
});
const bob = { requesterId: 'bob', connectionId: 'bob-conn', identityId: 'bob-identity', requesterLogin: 'bob', requesterGithubId: '15' };
const implementer = (runId: string, pieceId: string, sessionId: string): NewSession => ({
  runId, pieceId, role: 'implementer', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high',
  sessionId, headSha: null, pendingTurnId: 'turn-1',
});

function fixture(filename = ':memory:') {
  const db = new SQLite(filename);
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
  return { db, clock, store: createRunStore(db, () => clock.now) };
}

it('persists ordered conflict attempts and updates only outcome attribution', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun(42, {
    workMode: 'github_managed', merger: { model: 'claude-sonnet-4', reasoningEffort: null },
  }));
  const automatic = store.addConflictAttempt({
    runId, trigger: 'automatic', guidance: null, mergerModel: store.run(runId)!.merger.model,
    expectedBaseSha: 'base-1', expectedHeadSha: 'head-1',
  });
  clock.now = 2_000;
  const owner = store.addConflictAttempt({
    runId, trigger: 'owner', guidance: 'Prefer the new parser.', mergerModel: store.run(runId)!.merger.model,
    expectedBaseSha: null, expectedHeadSha: 'head-2',
  });
  expect([automatic.attempt, owner.attempt]).toEqual([1, 2]);
  store.updateConflictAttempt(runId, owner.attempt, {
    state: 'running', observedModel: 'provider-model',
  });
  store.updateConflictAttempt(runId, owner.attempt, {
    state: 'completed', outcome: 'failed', problemCode: 'CONFLICT_CHECKS_FAILED', problemNote: 'Required checks failed.',
  });
  expect(store.conflictAttempts(runId)).toEqual([
    {
      ...automatic, createdAt: 1_000, updatedAt: 1_000,
    },
    {
      ...owner, state: 'completed', outcome: 'failed', observedModel: 'provider-model',
      problemCode: 'CONFLICT_CHECKS_FAILED', problemNote: 'Required checks failed.', updatedAt: 2_000,
    },
  ]);
  expect(store.conflictAttempts(runId)[1]?.guidance).toBe('Prefer the new parser.');
});

it('stores the effective implementer fallback for historical conflict attempts', () => {
  const { db, store } = fixture();
  const runId = store.createRun(newRun(42, { workMode: 'github_managed' }));
  db.prepare("UPDATE runs SET merger_model=NULL,implementer_model='historical-implementer' WHERE id=?").run(runId);
  const attempt = store.addConflictAttempt({
    runId, trigger: 'owner', guidance: null, mergerModel: store.run(runId)!.merger.model,
    expectedBaseSha: null, expectedHeadSha: 'head-1',
  });
  expect(attempt.mergerModel).toBe('historical-implementer');
});

it('rejects conflict attempts for missing runs and ignores updates to missing attempts', () => {
  const { store } = fixture();
  expect(() => store.addConflictAttempt({
    runId: 'missing-run', trigger: 'owner', guidance: null, mergerModel: 'gpt-5',
    expectedBaseSha: null, expectedHeadSha: 'head-1',
  })).toThrow('CONFLICT_ATTEMPT_RUN_MISSING');

  const runId = store.createRun(newRun(42, { workMode: 'github_managed' }));
  store.updateConflictAttempt(runId, 99, { state: 'running', observedModel: 'provider-model' });
  expect(store.conflictAttempts(runId)).toEqual([]);
});

it('persists idempotent cost checkpoints and rejects stale or mismatched observations', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  const pass = store.addSession(implementer(runId, 'p1', 'task-1'));
  const checkpoint = {
    runId, stage: 'implementation', runSessionId: pass.id, source: 'tasks_api', sourceId: 'task-1',
    usage: { aiCredits: 1.25, premiumRequests: 2 }, sourceCoverage: { aiCredits: 4.5, premiumRequests: 3 },
    observationMarker: 100,
  } as const;

  expect(store.upsertCostCheckpoint(checkpoint)).toBe(true);
  expect(store.upsertCostCheckpoint(checkpoint)).toBe(false);
  clock.now = 2_000;
  expect(store.upsertCostCheckpoint({
    ...checkpoint, usage: { aiCredits: 0.25, premiumRequests: 1 }, observationMarker: 99,
  })).toBe(false);
  expect(store.costCheckpoints(runId)).toEqual([{ ...checkpoint, createdAt: 1_000, updatedAt: 1_000 }]);

  expect(store.upsertCostCheckpoint({
    ...checkpoint, usage: { aiCredits: 1.75, premiumRequests: null }, sourceCoverage: { aiCredits: 5, premiumRequests: 3 },
    observationMarker: 101,
  })).toBe(true);
  expect(store.costCheckpoints(runId)).toEqual([{
    ...checkpoint, usage: { aiCredits: 1.75, premiumRequests: 2 },
    sourceCoverage: { aiCredits: 5, premiumRequests: 3 }, observationMarker: 101, createdAt: 1_000, updatedAt: 2_000,
  }]);
  expect(store.upsertCostCheckpoint({
    ...checkpoint, usage: { aiCredits: 1, premiumRequests: null },
    sourceCoverage: { aiCredits: 4, premiumRequests: null }, observationMarker: 102,
  })).toBe(true);
  expect(store.costCheckpoints(runId)[0]).toMatchObject({
    usage: { aiCredits: 1.75, premiumRequests: 2 }, sourceCoverage: { aiCredits: 5, premiumRequests: 3 },
  });
  const otherRun = store.createRun(newRun(43));
  expect(() => store.upsertCostCheckpoint({ ...checkpoint, runId: otherRun, observationMarker: 103 }))
    .toThrow('COST_CHECKPOINT_SESSION_MISMATCH');
});

it('round-trips null cost measurements as unknown rather than zero', () => {
  const { store } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  const pass = store.addSession({
    ...implementer(runId, 'p1', 'session-1'), role: 'reviewer', headSha: 'abc',
  });
  store.upsertCostCheckpoint({
    runId, stage: 'review', runSessionId: pass.id, source: 'sdk', sourceId: 'session-1',
    usage: { aiCredits: null, premiumRequests: null }, sourceCoverage: null, observationMarker: 10,
  });
  expect(store.costCheckpoints(runId)[0]).toMatchObject({
    usage: { aiCredits: null, premiumRequests: null }, sourceCoverage: null,
  });
});

it('reconstructs cost checkpoints from the same SQLite database', () => {
  const filename = `.run-cost-restart-${randomUUID()}.sqlite`;
  const { db, store } = fixture(filename);
  let restartedDb: SQLite.Database | undefined;
  try {
    const runId = store.createRun(newRun());
    const planner = store.addSession({
      ...implementer(runId, 'unused', 'planner-task'), pieceId: null, role: 'planner',
    });
    store.createPieces(runId, plan);
    const implementation = store.addSession(implementer(runId, 'p1', 'implementation-task'));
    const checkpoints = [
      {
        runId, stage: 'planning', runSessionId: planner.id, source: 'tasks_api', sourceId: 'planner-task',
        usage: { aiCredits: 1.5, premiumRequests: null }, sourceCoverage: { aiCredits: 1.5, premiumRequests: null },
        observationMarker: 10,
      },
      {
        runId, stage: 'implementation', runSessionId: implementation.id, source: 'sdk', sourceId: 'implementation-task',
        usage: { aiCredits: null, premiumRequests: 2 }, sourceCoverage: { aiCredits: null, premiumRequests: 2 },
        observationMarker: 20,
      },
    ] as const;
    checkpoints.forEach((checkpoint) => store.upsertCostCheckpoint(checkpoint));
    db.close();

    restartedDb = new SQLite(filename);
    databases.push(restartedDb);
    restartedDb.pragma('foreign_keys = ON');
    migrate(restartedDb);
    expect(createRunStore(restartedDb).costCheckpoints(runId)).toEqual(checkpoints.map((checkpoint) => ({
      ...checkpoint, createdAt: 1_000, updatedAt: 1_000,
    })));
  } finally {
    restartedDb?.close();
    db.close();
    for (const suffix of ['', '-shm', '-wal']) rmSync(`${filename}${suffix}`, { force: true });
  }
});

it('retains cumulative task boundaries and known values across partial and stale observations', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  const planner = store.addSession({ ...implementer(runId, 'unused', 'task'), workMode: 'github_managed', pieceId: null, role: 'planner' });
  captureCost(store, planner, 'tasks_api', 'task', { aiCredits: 1, premiumRequests: 2 }, 100);
  captureCost(store, planner, 'tasks_api', 'task', { aiCredits: 1.5, premiumRequests: null }, 101);
  store.updateSession(planner.id, { active: false });
  store.createPieces(runId, plan);
  clock.now += 1;
  const implementation = store.addSession({ ...implementer(runId, 'p1', 'task'), workMode: 'github_managed' });
  captureCost(store, implementation, 'tasks_api', 'task', { aiCredits: 4, premiumRequests: 3 }, 102);
  store.updateSession(implementation.id, { active: false });
  clock.now += 1;
  const reviewer = store.addSession({ ...implementer(runId, 'p1', 'task'), workMode: 'github_managed', role: 'reviewer' });
  captureCost(store, reviewer, 'tasks_api', 'task', { aiCredits: 5, premiumRequests: 4 }, 103);
  captureCost(store, implementation, 'tasks_api', 'task', { aiCredits: 9, premiumRequests: 9 }, 104);
  captureCost(store, reviewer, 'tasks_api', 'task', { aiCredits: 4, premiumRequests: 3 }, 102);
  expect(store.costCheckpoints(runId).map(({ stage, usage, sourceCoverage }) => ({ stage, usage, sourceCoverage }))).toEqual([
    { stage: 'planning', usage: { aiCredits: 1.5, premiumRequests: 2 }, sourceCoverage: { aiCredits: 1.5, premiumRequests: 2 } },
    { stage: 'implementation', usage: { aiCredits: 2.5, premiumRequests: 1 }, sourceCoverage: { aiCredits: 4, premiumRequests: 3 } },
    { stage: 'review', usage: { aiCredits: 1, premiumRequests: 1 }, sourceCoverage: { aiCredits: 5, premiumRequests: 4 } },
  ]);
});

it('leaves a reused task delta unknown when its earlier boundary was not observed', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  const planner = store.addSession({ ...implementer(runId, 'unused', 'task'), workMode: 'github_managed', pieceId: null, role: 'planner' });
  store.updateSession(planner.id, { active: false });
  store.createPieces(runId, plan);
  clock.now += 1;
  const implementation = store.addSession({ ...implementer(runId, 'p1', 'task'), workMode: 'github_managed' });
  captureCost(store, implementation, 'tasks_api', 'task', { aiCredits: 4, premiumRequests: null }, 2_000);
  expect(store.costCheckpoints(runId)[0]).toMatchObject({
    usage: { aiCredits: null, premiumRequests: null }, sourceCoverage: { aiCredits: 4, premiumRequests: null },
  });
});

it('attributes a resolver sample to merge conflict solving', () => {
  const { store } = fixture();
  const runId = store.createRun(newRun());
  const resolver = store.addSession({
    ...implementer(runId, 'unused', 'resolver-task'), pieceId: null, role: 'resolver',
  });
  captureCost(store, resolver, 'sdk', 'resolver-task', { aiCredits: 0.5, premiumRequests: null }, 1_000);
  expect(store.costCheckpoints(runId)[0]).toMatchObject({
    stage: 'merge_conflict_solving', source: 'sdk', usage: { aiCredits: 0.5, premiumRequests: null },
  });
});

it('orders concurrent observations and advances beyond persisted markers after reconstruction', () => {
  const { db, store } = fixture();
  const runId = store.createRun(newRun());
  const planner = store.addSession({ ...implementer(runId, 'unused', 'task'), pieceId: null, role: 'planner' });
  const first = costObservationMarker(store, runId, 1_000);
  const second = costObservationMarker(store, runId, 1_000);
  expect(second).toBeGreaterThan(first);
  captureCost(store, planner, 'tasks_api', 'task', { aiCredits: 2, premiumRequests: null }, second);
  captureCost(store, planner, 'tasks_api', 'task', { aiCredits: 1, premiumRequests: null }, first);
  const restarted = createRunStore(db, () => 1_000);
  expect(costObservationMarker(restarted, runId, 1_000)).toBeGreaterThan(second);
  expect(restarted.costCheckpoints(runId)[0]?.usage.aiCredits).toBe(2);
  store.updateSession(planner.id, { sessionId: 'replacement' });
  captureCost(store, planner, 'tasks_api', 'task', { aiCredits: 9, premiumRequests: 2 }, second + 1);
  expect(store.costCheckpoints(runId)[0]?.usage.aiCredits).toBe(2);
});

it('creates a run and replays its receipt', () => {
  const { store } = fixture();
  const receipt = store.atomic(() => store.recordRequest('alice', 'start-1', 'start', 'fingerprint', store.createRun(newRun())));
  expect(receipt.operationId).toMatch(uuid);
  expect(store.run(receipt.runId)).toEqual({
    ...newRun(), customInstructions: null, id: receipt.runId, state: 'planning', resumeState: null, attentionCode: null, attentionNote: null,
    conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    pendingFeedback: null, planCorrectionUsed: false, pull: null, nextPollAt: 1_000, createdAt: 1_000, updatedAt: 1_000,
  });
  expect(store.receipt('alice', 'start-1', 'start', 'fingerprint')).toEqual(receipt);
  expect(store.receipt('alice', 'start-2', 'start', 'fingerprint')).toBeUndefined();
  expect(store.receipt('bob', 'start-1', 'start', 'fingerprint')).toBeUndefined();
  expect(store.activeRunForIssue('repo', '42')).toEqual(store.run(receipt.runId));

  const managed = newRun(43, {
    workMode: 'github_managed', planner: { model: 'gpt-5-mini', reasoningEffort: null },
    implementer: { model: 'claude-opus-4', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: 'low', sameFamily: true },
  });
  expect(store.run(store.createRun(managed))).toMatchObject({ ...managed, customInstructions: null });
  expect(() => store.atomic(() => {
    store.createRun(newRun(44));
    throw new Error('rolled back');
  })).toThrow('rolled back');
  expect(store.activeRunForIssue('repo', '44')).toBeUndefined();
  expect(store.run('missing')).toBeUndefined();
});

it('round-trips durable custom instructions without adding them to activity', () => {
  const { store } = fixture();
  const runId = store.createRun(newRun(43, { customInstructions: 'Prefer an incremental parser.' }));
  expect(store.run(runId)?.customInstructions).toBe('Prefer an incremental parser.');
  expect(store.activeRunForIssue('repo', '43')?.customInstructions).toBe('Prefer an incremental parser.');
  expect(store.activity(runId, 50).map(({ label }) => label)).not.toContain('Prefer an incremental parser.');
});

it('rejects a reused request ID with another fingerprint', () => {
  const { store } = fixture();
  const runId = store.createRun(newRun());
  const receipt = store.recordRequest('alice', 'once', 'action', 'fingerprint', runId);
  expect(() => store.receipt('alice', 'once', 'action', 'changed')).toThrow('REQUEST_ID_REUSED');
  expect(() => store.receipt('alice', 'once', 'stop', 'fingerprint')).toThrow('REQUEST_ID_REUSED');
  expect(() => store.recordRequest('alice', 'once', 'stop', 'other', runId)).toThrow('REQUEST_ID_REUSED');
  expect(store.receipt('alice', 'once', 'action', 'fingerprint')).toEqual(receipt);
});

it('refuses a second active run on the same issue', () => {
  const { store } = fixture();
  const first = store.createRun(newRun());
  expect(() => store.createRun(newRun())).toThrow('RUN_ALREADY_ACTIVE');
  expect(() => store.createRun(newRun(42, bob))).toThrow('RUN_ALREADY_ACTIVE');
  const elsewhere = store.createRun(newRun(42, { connectionId: 'conn-other', repoId: 'other' }));
  expect(store.activeRunForIssue('other', '42')?.id).toBe(elsewhere);

  expect(store.transition(first, ['planning'], 'stopped')).toBe(true);
  expect(store.activeRunForIssue('repo', '42')).toBeUndefined();
  const second = store.createRun(newRun(42, bob));
  expect(store.activeRunForIssue('repo', '42')?.id).toBe(second);
});

it('blocks and resumes to the saved state', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  store.transition(runId, ['planning'], 'working');
  clock.now = 2_000;
  store.block(runId, 'needs_auth', 'REAUTH_REQUIRED');
  expect(store.run(runId)).toMatchObject({
    state: 'needs_auth', resumeState: 'working', attentionCode: 'REAUTH_REQUIRED', attentionNote: null, updatedAt: 2_000,
  });
  const note = "Couldn't confirm: create issue for piece p2";
  store.block(runId, 'needs_recovery', 'EFFECT_UNCERTAIN', note);
  store.block(runId, 'needs_recovery', 'EFFECT_UNCERTAIN', note);
  expect(store.run(runId)).toMatchObject({
    state: 'needs_recovery', resumeState: 'working', attentionCode: 'EFFECT_UNCERTAIN', attentionNote: note,
  });

  expect(store.resume(runId)).toBe('working');
  expect(store.run(runId)).toMatchObject({ state: 'working', resumeState: null, attentionCode: null, attentionNote: null });
  expect(store.resume(runId)).toBeUndefined();
  expect(store.activity(runId, 10).map(({ kind, label }) => [kind, label])).toEqual([
    ['state', 'Working'], ['state', 'Needs recovery'], ['state', 'Needs auth'], ['state', 'Working'],
  ]);

  store.transition(runId, ['working'], 'failed', { attentionCode: 'ISSUE_GONE' });
  store.block(runId, 'needs_attention', 'PIECES_BLOCKED');
  expect(store.run(runId)).toMatchObject({ state: 'failed', resumeState: null, attentionCode: 'ISSUE_GONE' });
});

it('applies a patch without a state change and records only real transitions', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  expect(store.transition(runId, ['working'], 'filing')).toBe(false);
  expect(store.transition('missing', ['planning'], 'filing')).toBe(false);
  clock.now = 2_000;
  expect(store.transition(runId, ['planning'], 'planning', { planCorrectionUsed: true })).toBe(true);
  expect(store.activity(runId, 10)).toEqual([]);

  expect(store.transition(runId, ['planning', 'needs_attention'], 'awaiting_approval')).toBe(true);
  expect(store.run(runId)).toMatchObject({ state: 'awaiting_approval', planCorrectionUsed: true, updatedAt: 2_000 });
  expect(store.activity(runId, 10)).toEqual([
    { id: expect.any(Number), runId, pieceId: null, kind: 'state', label: 'Awaiting approval', occurredAt: 2_000 },
  ]);
  store.block(runId, 'needs_auth', 'REAUTH_REQUIRED');
  expect(store.transition(runId, ['needs_auth'], 'stopping')).toBe(true);
  expect(store.run(runId)).toMatchObject({ state: 'stopping', resumeState: null });
});

it('moves the connection generation only forward', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  clock.now = 2_000;
  store.advanceGeneration(runId, 3);
  clock.now = 3_000;
  store.advanceGeneration(runId, 2);
  expect(store.run(runId)).toMatchObject({ connectionGeneration: 3, updatedAt: 2_000 });
});

it("records the run's pull request", () => {
  const { db, store, clock } = fixture();
  const runId = store.createRun(newRun());
  expect(store.run(runId)?.pull).toBeNull();
  clock.now = 2_000;
  store.setPull(runId, { number: 7, url: 'https://github.com/org/repo/pull/7', headSha: 'abc', draft: true });
  expect(store.run(runId)?.pull).toEqual({
    number: 7, url: 'https://github.com/org/repo/pull/7', headSha: 'abc', draft: true,
  });
  store.setPullDraft(runId, false);
  expect(store.run(runId)?.pull).toEqual({
    number: 7, url: 'https://github.com/org/repo/pull/7', headSha: 'abc', draft: false,
  });
  expect(store.run(runId)?.updatedAt).toBe(2_000);
  expect(() => db.prepare('UPDATE runs SET pull_url=NULL WHERE id=?').run(runId)).toThrow(/CHECK/);
});

it("lists the pull requests recorded on a repository's runs", () => {
  const { store } = fixture();
  const pull = (number: number) => ({ number, url: `https://github.com/org/repo/pull/${number}`, headSha: 'abc' });
  const stopped = store.createRun(newRun(41));
  store.setPull(stopped, pull(45));
  store.transition(stopped, ['planning'], 'stopped');
  store.createRun(newRun(42));
  store.setPull(store.createRun(newRun(43)), pull(44));
  store.setPull(store.createRun(newRun(42, { connectionId: 'conn-other', repoId: 'other' })), pull(46));
  expect(store.recordedPulls('repo')).toEqual([44, 45]);
  expect(store.recordedPulls('other')).toEqual([46]);
  expect(store.recordedPulls('missing')).toEqual([]);
});

it('lists runs in every state unless only active runs are asked for', () => {
  const { store, clock } = fixture();
  const create = (issue: number, at: number, patch: Partial<NewRun> = {}) => {
    clock.now = at;
    return store.createRun(newRun(issue, patch));
  };
  const rejected = create(41, 1_000);
  const planning = create(42, 2_000);
  const inRepo = create(43, 3_000);
  const tied = [inRepo, create(43, 3_000, { connectionId: 'conn-other', repoId: 'other' })].sort();
  create(44, 4_000, bob);
  store.transition(rejected, ['planning'], 'rejected');
  const ids = (filter: { connectionId?: string; active: boolean }, after: { createdAt: number; id: string } | null = null, limit = 10) =>
    store.runs('alice', filter, after, limit).map(({ id }) => id);

  expect(ids({ active: false })).toEqual([...tied, planning, rejected]);
  expect(ids({ active: true })).toEqual([...tied, planning]);
  expect(ids({ connectionId: 'conn', active: false })).toEqual([inRepo, planning, rejected]);
  expect(ids({ active: false }, { createdAt: 3_000, id: tied[0] ?? '' }, 2)).toEqual([tied[1], planning]);
});

it('nextDue skips runs waiting on the requester', () => {
  const { store } = fixture();
  let issue = 0;
  const create = () => store.createRun(newRun(++issue));
  const awaiting = create();
  store.transition(awaiting, ['planning'], 'awaiting_approval');
  const attention = create();
  store.block(attention, 'needs_attention', 'PLANNING_FAILED');
  const recovery = create();
  store.transition(recovery, ['planning'], 'filing');
  store.block(recovery, 'needs_recovery', 'EFFECT_UNCERTAIN');
  const stopped = create();
  store.transition(stopped, ['planning'], 'stopped');
  const auth = create();
  store.block(auth, 'needs_auth', 'REAUTH_REQUIRED');
  const planning = create();
  for (const id of [awaiting, attention, recovery, stopped]) store.schedule(id, 0);
  store.schedule(auth, 900);
  store.schedule(planning, 950);

  expect(store.nextDue(1_000)?.id).toBe(auth);
  store.schedule(auth, 2_000);
  expect(store.nextDue(1_000)?.id).toBe(planning);
  expect(store.nextDue(940)).toBeUndefined();
  expect(store.nextDue(2_000)).toMatchObject({ id: planning, nextPollAt: 950 });

  // A GitHub-managed run awaiting approval is still polled so the engine sees its pull request merged or closed.
  const ghAwaiting = store.createRun(newRun(++issue, { workMode: 'github_managed' }));
  store.transition(ghAwaiting, ['planning'], 'awaiting_approval');
  store.schedule(ghAwaiting, 500);
  expect(store.nextDue(500)?.id).toBe(ghAwaiting);
});

it('nextDue polls a run parked on its pieces, but not one that needs attention for planning', () => {
  const { store } = fixture();
  const parked = store.createRun(newRun(1));
  store.transition(parked, ['planning'], 'working');
  store.block(parked, 'needs_attention', 'PIECES_BLOCKED');
  const planning = store.createRun(newRun(2));
  store.block(planning, 'needs_attention', 'PLANNING_FAILED');
  store.schedule(planning, 0);
  store.schedule(parked, 500);

  expect(store.nextDue(499)).toBeUndefined();
  expect(store.nextDue(500)).toMatchObject({ id: parked, state: 'needs_attention', attentionCode: 'PIECES_BLOCKED' });
  store.schedule(parked, 2_000);
  expect(store.nextDue(1_999)).toBeUndefined();
});

it('nextDue polls a run whose planner waits for the requester, and one held while team runs are off', () => {
  const { store } = fixture();
  const waiting = store.createRun(newRun(1));
  store.block(waiting, 'needs_attention', 'PLANNER_WAITING');
  const held = store.createRun(newRun(2));
  store.transition(held, ['planning'], 'working');
  store.block(held, 'needs_attention', 'RUNS_DISABLED');
  store.schedule(waiting, 500);
  store.schedule(held, 600);

  expect(store.nextDue(500)).toMatchObject({ id: waiting, attentionCode: 'PLANNER_WAITING' });
  store.schedule(waiting, 2_000);
  expect(store.nextDue(600)).toMatchObject({ id: held, attentionCode: 'RUNS_DISABLED' });
});

it('nextDue polls a run held on an uncertain effect while planning, but not one held while filing', () => {
  const { store } = fixture();
  const planner = store.createRun(newRun(1));
  store.block(planner, 'needs_recovery', 'EFFECT_UNCERTAIN', "Couldn't confirm: create session");
  const filing = store.createRun(newRun(2));
  store.transition(filing, ['planning'], 'filing');
  store.block(filing, 'needs_recovery', 'EFFECT_UNCERTAIN', "Couldn't confirm: create issue for piece p1");
  store.schedule(filing, 0);
  store.schedule(planner, 500);

  expect(store.nextDue(499)).toBeUndefined();
  expect(store.nextDue(500)).toMatchObject({ id: planner, state: 'needs_recovery', resumeState: 'planning' });
});

it.each([
  ['working', null],
  ['needs_auth', 'REAUTH_REQUIRED'],
  ['needs_attention', 'RUNS_DISABLED'],
  ['needs_recovery', 'EFFECT_UNCERTAIN'],
  ['stopping', null],
] as const)('selects an expired running conflict stage while the run is %s', (state, attentionCode) => {
  const { store } = fixture();
  const runId = store.createRun(newRun());
  store.transition(runId, ['planning'], 'resolving_conflicts');
  store.startConflictStage(runId, 'head-1');
  if (state === 'working') store.transition(runId, ['resolving_conflicts'], 'working');
  else if (state === 'needs_attention') {
    store.block(runId, state, attentionCode as string);
  } else if (state === 'needs_auth' || state === 'needs_recovery') {
    store.block(runId, state, attentionCode as string);
  } else store.transition(runId, ['resolving_conflicts'], state);
  store.updateConflictStage(runId, { deadlineAt: 1_500 });
  store.schedule(runId, 5_000);

  expect(store.nextDue(1_500)).toMatchObject({ id: runId, state, attentionCode });
});

it('appends at most three revisions and clears feedback', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  store.transition(runId, ['planning'], 'planning', { pendingFeedback: 'Split the docs', planCorrectionUsed: true });
  clock.now = 2_000;
  expect(store.appendRevision(runId, plan)).toBe(1);
  expect(store.run(runId)).toMatchObject({ pendingFeedback: null, planCorrectionUsed: false, updatedAt: 2_000 });
  const revised = { ...plan, summary: 'Encode the cursor only.' };
  expect(store.appendRevision(runId, revised)).toBe(2);
  expect(store.appendRevision(runId, revised)).toBe(3);
  expect(() => store.appendRevision(runId, revised)).toThrow('PLAN_DECISION_CLOSED');
  expect(store.revisions(runId)).toEqual([plan, revised, revised].map((stored, index) => ({
    runId, revision: index + 1, plan: stored, headSha: null, outsideFiles: null, decision: null, feedback: null, decidedAt: null,
    createdAt: 2_000,
  })));
});

it('keeps the commit a revision was read at', () => {
  const { db, store } = fixture();
  const runId = store.createRun(newRun());
  store.appendRevision(runId, plan, { headSha: 'abc', outsideFiles: 2 });
  store.appendRevision(runId, plan);
  expect(store.revisions(runId).map(({ headSha, outsideFiles }) => ({ headSha, outsideFiles })))
    .toEqual([{ headSha: 'abc', outsideFiles: 2 }, { headSha: null, outsideFiles: null }]);
  expect(() => db.prepare('UPDATE run_plan_revisions SET outside_files=NULL WHERE run_id=? AND revision=1').run(runId)).toThrow(/CHECK/);
});

it('allows only one approved revision', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  for (let revision = 1; revision <= 3; revision++) store.appendRevision(runId, plan);
  clock.now = 2_000;
  store.decideRevision(runId, 1, 'request_changes', 'Split the docs');
  expect(() => store.decideRevision(runId, 1, 'approve', null)).toThrow('PLAN_DECISION_CLOSED');
  store.decideRevision(runId, 2, 'approve', null);
  expect(() => store.decideRevision(runId, 3, 'approve', null)).toThrow('PLAN_DECISION_CLOSED');
  expect(() => store.decideRevision(runId, 3, 'reject', null)).toThrow('PLAN_DECISION_CLOSED');
  expect(() => store.decideRevision(runId, 4, 'approve', null)).toThrow('PLAN_DECISION_CLOSED');
  expect(store.revisions(runId).map(({ revision, decision, feedback, decidedAt }) => ({ revision, decision, feedback, decidedAt }))).toEqual([
    { revision: 1, decision: 'request_changes', feedback: 'Split the docs', decidedAt: 2_000 },
    { revision: 2, decision: 'approve', feedback: null, decidedAt: 2_000 },
    { revision: 3, decision: null, feedback: null, decidedAt: null },
  ]);
});

it('updates a piece only from the expected states', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  const pending = {
    state: 'pending', blocker: null, issueNumber: null, issueId: null, issueUrl: null, prNumber: null, prUrl: null, headSha: null,
    headRef: null, roundsUsed: 0, openFindings: null, checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null,
    assignedAt: null, attempts: 0, retryGuidance: null, updatedAt: 1_000,
  };
  expect(store.pieces(runId)).toEqual(plan.pieces.map(({ id, ...piece }, index) => ({
    runId, pieceId: id, ordinal: index + 1, ...piece, ...pending,
  })));

  clock.now = 2_000;
  const filed = { state: 'filed', issueNumber: 57, issueId: 'I_57', issueUrl: 'https://github.com/org/repo/issues/57' } as const;
  expect(store.updatePiece(runId, 'p1', filed, ['pending'])).toBe(true);
  expect(store.updatePiece(runId, 'p1', { state: 'implementing' }, ['pending'])).toBe(false);
  expect(store.updatePiece(runId, 'p9', { state: 'filed' })).toBe(false);
  expect(store.updatePiece(runId, 'p2', { blocker: 'prerequisite_closed' })).toBe(true);
  expect(store.pieces(runId)).toMatchObject([
    { ...filed, blocker: null, updatedAt: 2_000 }, { state: 'pending', blocker: 'prerequisite_closed', issueNumber: null },
  ]);
});

it('round-trips the attempt counter and the check counts of a piece', () => {
  const { store } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  expect(store.updatePiece(runId, 'p1', { state: 'implementing', attempts: 3 })).toBe(true);
  expect(store.updatePiece(runId, 'p1', { blocker: 'agent_waiting', checksPassed: 3, checksTotal: 4 })).toBe(true);
  expect(store.pieces(runId).map(({ pieceId, attempts, checksPassed, checksTotal }) => [pieceId, attempts, checksPassed, checksTotal]))
    .toEqual([['p1', 3, 3, 4], ['p2', 0, null, null]]);
});

it("keeps a piece's closed pull requests through later updates", () => {
  const { store } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  expect(store.closedPrs(runId)).toEqual(new Map());
  store.appendClosedPr(runId, 'p1', { number: 61, url: 'https://github.com/org/repo/pull/61' });
  store.updatePiece(runId, 'p1', { state: 'filed', prNumber: null, prUrl: null, headSha: null });
  store.appendClosedPr(runId, 'p1', { number: 64, url: 'https://github.com/org/repo/pull/64' });
  store.appendClosedPr(runId, 'p9', { number: 70, url: 'https://github.com/org/repo/pull/70' });
  expect(store.closedPrs(runId)).toEqual(new Map([['p1', [
    { number: 61, url: 'https://github.com/org/repo/pull/61' }, { number: 64, url: 'https://github.com/org/repo/pull/64' },
  ]]]));
});

it('lists a pull request closed twice once', () => {
  const { store } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  const pr61 = { number: 61, url: 'https://github.com/org/repo/pull/61' };
  store.appendClosedPr(runId, 'p1', pr61);
  // The requester reopened #61, and it was closed again before the next retry.
  store.appendClosedPr(runId, 'p1', pr61);
  expect(store.closedPrs(runId)).toEqual(new Map([['p1', [pr61]]]));
});

it("finds a repository's nonterminal runs and their pieces, whoever started them", () => {
  const { store, clock } = fixture();
  const mine = store.createRun(newRun(42));
  store.createPieces(mine, plan);
  store.updatePiece(mine, 'p1', { issueNumber: 57, issueId: 'I_57', issueUrl: 'https://github.com/org/repo/issues/57' });
  clock.now = 2_000;
  const theirs = store.createRun(newRun(43, bob));
  store.createPieces(theirs, { ...plan, pieces: plan.pieces.slice(0, 1) });
  const ended = store.createRun(newRun(44));
  store.createPieces(ended, plan);
  store.transition(ended, ['planning'], 'completed');
  const elsewhere = store.createRun(newRun(45, { connectionId: 'conn-other', repoId: 'other' }));
  store.createPieces(elsewhere, plan);

  expect(store.activeRunsIn('repo').map(({ id }) => id)).toEqual([mine, theirs]);
  expect(store.activePiecesIn('repo').map(({ runId, pieceId, issueNumber }) => [runId, pieceId, issueNumber])).toEqual([
    [mine, 'p1', 57], [mine, 'p2', null], [theirs, 'p1', null],
  ]);
  expect(store.activeRunsIn('missing')).toEqual([]);
  expect(store.activePiecesIn('missing')).toEqual([]);
});

it("reads a run request's kind and run by its operation ID", () => {
  const { store } = fixture();
  const runId = store.createRun(newRun());
  const { operationId } = store.recordRequest('alice', 'stop-1', 'stop', 'fingerprint', runId);
  expect(store.operation(operationId)).toEqual({ requesterId: 'alice', kind: 'stop', runId });
  expect(store.operation('missing')).toBeUndefined();
});

it('keeps one active implementer per piece', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  const first = store.addSession(implementer(runId, 'p1', 'session-1'));
  expect(first).toEqual({
    ...implementer(runId, 'p1', 'session-1'), id: expect.stringMatching(uuid), sessionUrl: null, providerState: null,
    observedAt: null, readMarker: null, turnEndedAt: null, active: true, usageSource: null, usage: null, createdAt: 1_000,
    updatedAt: 1_000,
  });
  expect(() => store.addSession(implementer(runId, 'p1', 'session-2'))).toThrow('PIECE_BUSY');
  const neighbour = store.addSession(implementer(runId, 'p2', 'session-3'));

  clock.now = 2_000;
  const ended = {
    active: false, providerState: 'failed', observedAt: 1_500, readMarker: 1_400, turnEndedAt: 1_450,
    sessionUrl: 'https://github.com/org/repo/tasks/1', usageSource: 'tasks_api', usage: { aiCredits: 2.5, premiumRequests: null },
  } as const;
  store.updateSession(first.id, ended);
  const retry = store.addSession(implementer(runId, 'p1', 'session-2'));
  expect(store.activeSession(runId, 'implementer', 'p1')).toEqual(retry);
  expect(store.sessions(runId)).toEqual([{ ...first, ...ended, updatedAt: 2_000 }, neighbour, retry]);

  const planner = store.addSession({ ...implementer(runId, 'p1', 'planner-1'), pieceId: null, role: 'planner' });
  store.updateSession(planner.id, { pendingTurnId: null });
  expect(store.activeSession(runId, 'planner', null)).toEqual({ ...planner, pendingTurnId: null });
  expect(store.activeSession(runId, 'reviewer', 'p1')).toBeUndefined();
});

it('lets GitHub-managed rows of any role share a Copilot task, but not factory-managed rows', () => {
  const { store } = fixture();
  const github = store.createRun(newRun(42, { workMode: 'github_managed' }));
  const factory = store.createRun(newRun(43));
  for (const runId of [github, factory]) store.createPieces(runId, plan);
  const planner = (runId: string, workMode: WorkMode, sessionId: string): NewSession =>
    ({ ...implementer(runId, 'p1', sessionId), workMode, pieceId: null, role: 'planner' });
  const reviewer = (runId: string, workMode: WorkMode, sessionId: string): NewSession =>
    ({ ...implementer(runId, 'p1', sessionId), workMode, role: 'reviewer', headSha: 'abc' });

  store.addSession(planner(github, 'github_managed', 'task-1'));
  store.addSession(reviewer(github, 'github_managed', 'task-1'));
  expect(store.sessions(github).map(({ role, sessionId }) => [role, sessionId])).toEqual([['planner', 'task-1'], ['reviewer', 'task-1']]);

  store.addSession(planner(factory, 'factory_managed', 'same'));
  expect(() => store.addSession(reviewer(factory, 'factory_managed', 'same'))).toThrow('PIECE_BUSY');
  expect(store.sessions(factory).map(({ role }) => role)).toEqual(['planner']);
});

it('numbers review attempts per piece', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  const reviewer = store.addSession({
    runId, pieceId: 'p1', role: 'reviewer', workMode: 'factory_managed', model: 'claude-sonnet-4', reasoningEffort: null,
    sessionId: 'review-1', headSha: 'abc', pendingTurnId: 'turn-1',
  });
  const first = store.addRound({ runId, pieceId: 'p1', headSha: 'abc', reviewerSession: reviewer.id });
  expect(first).toEqual({
    runId, pieceId: 'p1', attempt: 1, headSha: 'abc', reviewerSession: reviewer.id, state: 'reviewing', counted: false,
    verdict: null, commentId: null, followUpRef: null, apiReviewStatus: null, apiReviewHeadSha: null,
    apiReviewProviderRef: null, apiReviewRequestedAt: null, apiReviewCompletedAt: null, apiReviewReason: null,
    apiReviewFindingCount: null, createdAt: 1_000, updatedAt: 1_000,
  });

  clock.now = 2_000;
  const verdict: Verdict = {
    verdict: 'changes_requested',
    findings: [{ severity: 'high', path: 'src/cursor.ts', line: 12, summary: 'Off by one', suggestion: 'Use <=' }],
  };
  const posted = { state: 'followed_up', counted: true, verdict, commentId: 'IC_1', followUpRef: 'IC_2' } as const;
  store.updateRound(runId, 'p1', 1, posted);
  const apiReview = {
    apiReviewStatus: 'completed', apiReviewHeadSha: 'abc', apiReviewProviderRef: 'RR_1', apiReviewRequestedAt: 1_100,
    apiReviewCompletedAt: 1_900, apiReviewReason: null, apiReviewFindingCount: 1,
  } as const;
  store.updateRound(runId, 'p1', 1, apiReview);
  const second = store.addRound({ runId, pieceId: 'p1', headSha: 'def', reviewerSession: reviewer.id });
  store.updateRound(runId, 'p1', 2, { state: 'discarded' });
  expect(store.addRound({ runId, pieceId: 'p2', headSha: 'abc', reviewerSession: reviewer.id }).attempt).toBe(1);
  expect(store.rounds(runId, 'p1')).toEqual([
    { ...first, ...posted, ...apiReview, updatedAt: 2_000 }, { ...second, attempt: 2, state: 'discarded' },
  ]);
});

it('clips activity labels to 200 characters', () => {
  const { store } = fixture();
  const runId = store.createRun(newRun());
  store.addActivity(runId, 'tool', 'x'.repeat(250), 'p1');
  store.addActivity(runId, 'note', `${'a'.repeat(199)}😀 and more`);
  expect(store.activity(runId, 10)).toEqual([
    { id: expect.any(Number), runId, pieceId: null, kind: 'note', label: `${'a'.repeat(199)}😀`, occurredAt: 1_000 },
    { id: expect.any(Number), runId, pieceId: 'p1', kind: 'tool', label: 'x'.repeat(200), occurredAt: 1_000 },
  ]);
  expect(store.activity(runId, 1).map(({ kind }) => kind)).toEqual(['note']);
});

it('saves run defaults per user', () => {
  const { db, store } = fixture();
  expect(store.runDefaults('alice')).toBeUndefined();
  store.saveRunDefaults('alice', {
    workMode: 'github_managed', plannerModel: 'claude-opus-4', implementerModel: 'gpt-5', reviewerModel: null,
    mergerModel: 'gpt-5-mini',
  });
  store.saveRunDefaults('bob', {
    workMode: null, plannerModel: null, implementerModel: null, reviewerModel: 'claude-sonnet-4', mergerModel: null,
  });
  store.saveRunDefaults('alice', {
    workMode: 'factory_managed', plannerModel: 'gpt-5-mini', implementerModel: null, reviewerModel: 'claude-sonnet-4',
    mergerModel: 'claude-sonnet-4',
  });
  store.saveRunDefaults('alice', {
    workMode: 'factory_managed', plannerModel: 'gpt-5-mini', implementerModel: null, reviewerModel: 'claude-sonnet-4',
  });
  expect(store.runDefaults('alice')).toEqual({
    workMode: 'factory_managed', plannerModel: 'gpt-5-mini', implementerModel: null, reviewerModel: 'claude-sonnet-4',
    mergerModel: 'claude-sonnet-4',
  });
  expect(store.runDefaults('bob')).toEqual({
    workMode: null, plannerModel: null, implementerModel: null, reviewerModel: 'claude-sonnet-4', mergerModel: null,
  });
  expect(createRunStore(db).runDefaults('alice')).toEqual(store.runDefaults('alice'));
});

it('reads historical runs with no merger as using their pinned implementer and persists merger reasoningEffort', () => {
  const { db, store } = fixture();
  const runId = store.createRun(newRun(42, {
    merger: { model: 'claude-sonnet-4', reasoningEffort: 'high' },
  }));
  expect(store.run(runId)?.merger).toEqual({ model: 'claude-sonnet-4', reasoningEffort: 'high' });

  const defaultEffortRun = store.createRun(newRun(43, {
    merger: { model: 'claude-sonnet-4', reasoningEffort: null },
  }));
  expect(store.run(defaultEffortRun)?.merger).toEqual({ model: 'claude-sonnet-4', reasoningEffort: null });

  db.prepare("UPDATE runs SET merger_model=NULL,merger_effort=NULL,implementer_model='historical-implementer' WHERE id=?").run(runId);
  expect(store.run(runId)?.merger).toEqual({ model: 'historical-implementer', reasoningEffort: null });
});

it('handles missing rows, modelSource provenance, conflict stage resets, latestNotes, and null default mergerModel', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);

  // Missing row updates are safe no-ops
  store.updateSession('missing-session', { active: false });
  store.updateRound(runId, 'p1', 99, { state: 'discarded' });
  store.updateConflictStage('missing-run', { outcome: 'resolved' });
  expect(store.conflictStage(runId)).toBeUndefined();

  // Session modelSource round-trip
  const configured = store.addSession({
    ...implementer(runId, 'p1', 'sess-src'), modelSource: 'configured',
  });
  expect(configured.modelSource).toBe('configured');

  // resetConflictStage creates a stage when absent (default manualRecheck=true) and resets when present
  store.resetConflictStage(runId, 'head-1');
  expect(store.conflictStage(runId)).toMatchObject({
    runId, outcome: 'running', expectedHeadSha: 'head-1', manualRecheck: true,
  });
  clock.now = 5_000;
  store.updateConflictStage(runId, { outcome: 'failed', problemCode: 'CONFLICT' });
  store.resetConflictStage(runId, 'head-2', false);
  expect(store.conflictStage(runId)).toMatchObject({
    runId, outcome: 'running', expectedHeadSha: 'head-2', manualRecheck: false, problemCode: null,
  });

  // latestNotes returns the latest 'note' activity per piece
  store.addActivity(runId, 'note', 'first note', 'p1');
  clock.now = 6_000;
  store.addActivity(runId, 'note', 'latest note', 'p1');
  store.addActivity(runId, 'note', 'p2 note', 'p2');
  const notes = store.latestNotes(runId);
  expect(notes.get('p1')?.label).toBe('latest note');
  expect(notes.get('p2')?.label).toBe('p2 note');

  // saveRunDefaults with undefined mergerModel when no prior defaults exist stores null
  store.saveRunDefaults('bob', {
    workMode: 'factory_managed', plannerModel: 'gpt-5', implementerModel: 'gpt-5', reviewerModel: 'claude-sonnet-4',
  });
  expect(store.runDefaults('bob')?.mergerModel).toBeNull();
});

it('validates cost checkpoints, fills missing checkpoints, and selects cost hydration candidates across tiers', () => {
  const { store } = fixture();

  // Empty DB and non-positive/non-integer limits
  expect(store.costHydrationCandidates(0)).toEqual([]);
  expect(store.costHydrationCandidates(-5)).toEqual([]);
  expect(store.costHydrationCandidates(1.5)).toEqual([]);
  expect(store.costHydrationCandidates(5)).toEqual([]);

  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  const s1 = store.addSession(implementer(runId, 'p1', 'cid-1'));
  const s2 = store.addSession(implementer(runId, 'p2', 'cid-2'));
  const s3 = store.addSession({ ...implementer(runId, 'p1', 'cid-3'), role: 'reviewer', headSha: 'abc' });
  store.updateSession(s3.id, { active: false });

  // Invalid marker and invalid usage values throw TypeError
  expect(() => store.upsertCostCheckpoint({
    runId, stage: 'implementation', runSessionId: s1.id, source: 'sdk', sourceId: 'cid-1',
    usage: { aiCredits: 1, premiumRequests: null }, sourceCoverage: null, observationMarker: -1,
  })).toThrow('INVALID_COST_OBSERVATION_MARKER');
  expect(() => store.upsertCostCheckpoint({
    runId, stage: 'implementation', runSessionId: s1.id, source: 'sdk', sourceId: 'cid-1',
    usage: { aiCredits: -1, premiumRequests: null }, sourceCoverage: null, observationMarker: 1,
  })).toThrow('INVALID_COST_USAGE');
  expect(() => store.upsertCostCheckpoint({
    runId, stage: 'implementation', runSessionId: s1.id, source: 'sdk', sourceId: 'cid-1',
    usage: { aiCredits: 1, premiumRequests: null }, sourceCoverage: { aiCredits: Number.NaN, premiumRequests: null }, observationMarker: 1,
  })).toThrow('INVALID_COST_USAGE');

  // Insert null checkpoint then fillMissingCostCheckpoint (validation + hit + miss)
  store.upsertCostCheckpoint({
    runId, stage: 'implementation', runSessionId: s2.id, source: 'sdk', sourceId: 'cid-2',
    usage: { aiCredits: null, premiumRequests: null }, sourceCoverage: null, observationMarker: 10,
  });
  const cp = store.costCheckpoints(runId)[0]!;
  expect(() => store.fillMissingCostCheckpoint(cp, { aiCredits: -2, premiumRequests: null })).toThrow('INVALID_COST_USAGE');
  expect(() => store.fillMissingCostCheckpoint(cp, { aiCredits: null, premiumRequests: Number.POSITIVE_INFINITY })).toThrow('INVALID_COST_USAGE');
  expect(store.fillMissingCostCheckpoint(cp, { aiCredits: 2.5, premiumRequests: 1 })).toBe(true);
  expect(store.fillMissingCostCheckpoint({ ...cp, observationMarker: 999 }, { aiCredits: 3, premiumRequests: 2 })).toBe(false);

  // Give s3 (inactive) a known cost checkpoint so all 3 tiers exist: missing (s1), active (s2), rest (s3)
  store.upsertCostCheckpoint({
    runId, stage: 'review', runSessionId: s3.id, source: 'sdk', sourceId: 'cid-3',
    usage: { aiCredits: 1, premiumRequests: 1 }, sourceCoverage: null, observationMarker: 11,
  });

  // Pivot near end forces wrap-around query; requesting all 3 exercises all tiers
  const all = store.costHydrationCandidates(3, () => 0.99);
  expect(all.map((s) => s.id)).toEqual([s1.id, s2.id, s3.id]);

  // Limiting to 1 triggers early break (`if (rows.length >= limit) break;`) and default random arg
  expect(store.costHydrationCandidates(1)).toHaveLength(1);
});

it('lists only needs_attention runs held on PLAN_INCOMPATIBLE', () => {
  const { store } = fixture();
  const held = store.createRun(newRun(51));
  store.transition(held, ['planning'], 'working');
  store.transition(held, ['working'], 'needs_attention', { attentionCode: 'PLAN_INCOMPATIBLE', attentionNote: 'Legacy.' });

  const otherAttention = store.createRun(newRun(52));
  store.transition(otherAttention, ['planning'], 'needs_attention', { attentionCode: 'PLAN_INVALID', attentionNote: 'Bad.' });

  const stopped = store.createRun(newRun(53));
  store.transition(stopped, ['planning'], 'needs_attention', { attentionCode: 'PLAN_INCOMPATIBLE', attentionNote: 'Legacy.' });
  store.transition(stopped, ['needs_attention'], 'stopped');

  expect(store.incompatiblePlanRuns().map(({ id }) => id)).toEqual([held]);
});

it('persists run workspaces, supports upsert/update, and finds expired retained workspaces', () => {
  const { store, clock } = fixture();
  const sha1 = 'a'.repeat(40);
  const sha2 = 'b'.repeat(40);
  const sha3 = 'c'.repeat(40);
  const run1 = store.createRun(newRun(61));
  const run2 = store.createRun(newRun(62));
  const run3 = store.createRun(newRun(63));
  const run4 = store.createRun(newRun(64));

  expect(store.workspace(run1)).toBeUndefined();
  store.updateWorkspace('missing-run', { state: 'ready' });

  const created = store.upsertWorkspace({
    runId: run1, branchName: 'factory/run-61', workspacePath: 'workspaces/run-61', state: 'provisioning',
  });
  expect(created).toEqual({
    runId: run1, branchName: 'factory/run-61', workspacePath: 'workspaces/run-61',
    baseSha: null, headSha: null, pushedSha: null, state: 'provisioning', retainUntil: null,
    createdAt: 1_000, updatedAt: 1_000,
  });

  clock.now = 2_000;
  const upserted = store.upsertWorkspace({
    runId: run1, branchName: 'factory/run-61', workspacePath: 'workspaces/run-61',
    baseSha: sha1, headSha: sha1, state: 'ready',
  });
  expect(upserted).toEqual({
    runId: run1, branchName: 'factory/run-61', workspacePath: 'workspaces/run-61',
    baseSha: sha1, headSha: sha1, pushedSha: null, state: 'ready', retainUntil: null,
    createdAt: 1_000, updatedAt: 2_000,
  });

  // Upsert omitting optional fields preserves previously persisted SHAs; explicit null clears
  clock.now = 2_500;
  expect(store.upsertWorkspace({
    runId: run1, branchName: 'factory/run-61', workspacePath: 'workspaces/run-61', state: 'busy',
  })).toMatchObject({ baseSha: sha1, headSha: sha1, state: 'busy', createdAt: 1_000, updatedAt: 2_500 });

  clock.now = 3_000;
  store.updateWorkspace(run1, { headSha: sha2, pushedSha: sha2, state: 'retained', retainUntil: 5_000 });
  expect(store.workspace(run1)).toEqual({
    runId: run1, branchName: 'factory/run-61', workspacePath: 'workspaces/run-61',
    baseSha: sha1, headSha: sha2, pushedSha: sha2, state: 'retained', retainUntil: 5_000,
    createdAt: 1_000, updatedAt: 3_000,
  });

  // Seed additional workspaces to verify expiredWorkspaces filtering
  store.upsertWorkspace({
    runId: run2, branchName: 'factory/run-62', workspacePath: 'workspaces/run-62',
    baseSha: sha1, headSha: sha3, state: 'retained', retainUntil: 4_000,
  });
  store.upsertWorkspace({
    runId: run3, branchName: 'factory/run-63', workspacePath: 'workspaces/run-63',
    state: 'retained', retainUntil: null,
  });
  store.upsertWorkspace({
    runId: run4, branchName: 'factory/run-64', workspacePath: 'workspaces/run-64',
    state: 'ready', retainUntil: 3_500,
  });

  expect(store.expiredWorkspaces(3_999)).toEqual([]);
  expect(store.expiredWorkspaces(4_000).map((w) => w.runId)).toEqual([run2]);
  expect(store.expiredWorkspaces(5_000).map((w) => w.runId)).toEqual([run2, run1]);

  clock.now = 6_000;
  store.upsertWorkspace({
    runId: run1, branchName: 'factory/run-61', workspacePath: 'workspaces/run-61',
    state: 'cleaned', retainUntil: null,
  });
  expect(store.workspace(run1)).toMatchObject({ state: 'cleaned', retainUntil: null, updatedAt: 6_000 });
  expect(store.expiredWorkspaces(10_000).map((w) => w.runId)).toEqual([run2]);

  // provisioningWorkspaces returns only workspaces in state 'provisioning'
  expect(store.provisioningWorkspaces()).toEqual([]);
  store.updateWorkspace(run4, { state: 'provisioning', retainUntil: null });
  expect(store.provisioningWorkspaces().map((w) => w.runId)).toEqual([run4]);
});

it('persists local turns, returns active turns in FIFO order, and cascades deletes with runs', () => {
  const { db, store, clock } = fixture();
  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  const run1 = store.createRun(newRun(71));
  const run2 = store.createRun(newRun(72));
  store.createPieces(run1, plan);
  store.createPieces(run2, plan);

  const s1 = store.addSession({ ...implementer(run1, 'p1', 'local-1'), pieceId: null, role: 'planner' });
  const s2 = store.addSession(implementer(run1, 'p1', 'local-2'));
  const s3 = store.addSession(implementer(run2, 'p1', 'local-3'));
  const s4 = store.addSession(implementer(run1, 'p2', 'local-4'));

  expect(store.localTurn('missing-session')).toBeUndefined();
  store.updateLocalTurn('missing-session', { status: 'running' });

  const t1 = store.addLocalTurn({ sessionRowId: s1.id, runId: run1, passKind: 'planner_initial', baseSha: sha1 });
  expect(t1).toEqual({
    sessionRowId: s1.id, runId: run1, passKind: 'planner_initial', baseSha: sha1,
    resultSha: null, status: 'queued', errorCode: null, errorNote: null,
    startedAt: null, endedAt: null, heartbeatAt: null, createdAt: 1_000, updatedAt: 1_000,
  });
  // Same created_at exercises rowid ASC tie-breaking
  const t2 = store.addLocalTurn({ sessionRowId: s2.id, runId: run1, passKind: 'implement_piece', baseSha: sha1 });
  clock.now = 2_000;
  const t3 = store.addLocalTurn({ sessionRowId: s3.id, runId: run2, passKind: 'implement_piece', baseSha: sha1 });
  clock.now = 3_000;
  const t4 = store.addLocalTurn({ sessionRowId: s4.id, runId: run1, passKind: 'review_piece', baseSha: sha1 });

  clock.now = 4_000;
  store.updateLocalTurn(s1.id, { status: 'running', startedAt: 3_500, heartbeatAt: 4_000 });
  expect(store.localTurn(s1.id)).toEqual({
    ...t1, status: 'running', startedAt: 3_500, heartbeatAt: 4_000, updatedAt: 4_000,
  });

  expect(store.activeLocalTurns().map((t) => t.sessionRowId)).toEqual([t1.sessionRowId, t2.sessionRowId, t3.sessionRowId, t4.sessionRowId]);
  expect(store.activeLocalTurns(run1).map((t) => t.sessionRowId)).toEqual([t1.sessionRowId, t2.sessionRowId, t4.sessionRowId]);
  expect(store.activeLocalTurns(run2).map((t) => t.sessionRowId)).toEqual([t3.sessionRowId]);

  clock.now = 5_000;
  store.updateLocalTurn(s1.id, { status: 'completed', resultSha: sha2, endedAt: 5_000 });
  store.updateLocalTurn(s2.id, { status: 'failed', errorCode: 'SDK_ERROR', errorNote: 'Turn failed', endedAt: 5_000 });
  store.updateLocalTurn(s4.id, { status: 'timed_out', errorCode: 'TURN_TIMEOUT', endedAt: 5_000 });

  expect(store.localTurn(s1.id)).toMatchObject({ status: 'completed', resultSha: sha2, endedAt: 5_000, updatedAt: 5_000 });
  expect(store.localTurn(s2.id)).toMatchObject({ status: 'failed', errorCode: 'SDK_ERROR', errorNote: 'Turn failed', endedAt: 5_000 });
  expect(store.activeLocalTurns(run1)).toEqual([]);
  expect(store.activeLocalTurns().map((t) => t.sessionRowId)).toEqual([t3.sessionRowId]);

  // Deleting a run cascades to both run_workspaces and run_local_turns
  store.upsertWorkspace({ runId: run1, branchName: 'factory/run-71', workspacePath: 'workspaces/run-71', state: 'ready' });
  db.prepare('DELETE FROM runs WHERE id=?').run(run1);
  expect(store.workspace(run1)).toBeUndefined();
  expect(store.localTurn(s1.id)).toBeUndefined();
  expect(store.localTurn(s2.id)).toBeUndefined();
  expect(store.localTurn(s4.id)).toBeUndefined();
  expect(store.localTurn(s3.id)?.sessionRowId).toBe(t3.sessionRowId);
});
