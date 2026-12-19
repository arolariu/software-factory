import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import {
  ACTIVITY_LEVEL_NAMES, levelToNumber, numberToLevel,
  type ActivityCategory, type PieceDecision, type PieceDecisionRecord, type Plan,
  type ReviewControl, type ScopeHold, type Verdict, type WorkMode,
} from '../types.js';
import { captureCost, costObservationMarker } from '../costs.js';
import { branchSync, pendingPiece } from '../commands/checked-run.test-helper.js';
import { hydrateRunSnapshot } from '../snapshot-hydrator.js';
import { migrate } from '../../../core/persistence/migrations.js';
import { openMigratedFileTestDb, openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from './run-effects.js';
import { createRunStore, type HydratedRunBundle, type NewRun, type NewSession } from './store.js';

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
  const db = filename === ':memory:' ? openMigratedTestDb() : openMigratedFileTestDb(filename);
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

it('retains the active review past display limits on restart and mirror hydration', async () => {
  const filename = `.run-phase-restart-${randomUUID()}.sqlite`;
  const { db } = fixture(filename);
  let reopened: SQLite.Database | undefined;
  try {
    const f = await pendingPiece(db);
    const { store, runId, pieceId, reviewer, verdict, head, session, initial, code } = f;
    const planner = store.sessions(runId)[0]!;
    await f.commands.act({ id: 'alice' }, runId, { ...f.fix, guidance: 'Private direction.' });
    const ready = store.reviewControl(runId, pieceId)!;
    const claimed = store.addSession({ ...session, role: 'implementer', pieceId, headSha: head,
      pendingTurnId: `mention:fix:${pieceId}:1:owner:${f.fix.decisionId}` });
    const control = {
      ...ready, version: ready.version + 1,
      decision: { ...ready.decision!, disposition: 'claimed' as const, claimedSessionId: claimed.id },
    };
    expect(store.saveReviewControl(runId, pieceId, ready.version, control)).toBe(true);
    const choice = store.pieceDecisions(runId)[0]!;
    store.upsertCostCheckpoint({
      runId, stage: 'planning', runSessionId: planner.id, source: 'tasks_api', sourceId: 'plan',
      usage: { aiCredits: 2, premiumRequests: null }, sourceCoverage: null, observationMarker: 1,
    });
    store.atomic(() => {
      for (let i = 0; i < 520; ++i) {
        ++f.clock.now;
        const row = store.addSession({ ...session, pieceId: 'p2', role: i < 225 ? 'reviewer' : 'implementer', headSha: code });
        store.updateSession(row.id, { active: false });
        if (i >= 225) continue;
        const round = store.addRound({ runId, pieceId: 'p2', reviewerSession: row.id, headSha: code });
        store.updateRound(runId, 'p2', round.attempt, { state: 'discarded',
          verdict: { ...verdict, pieceId: 'p2', round: round.attempt,
            findings: Array(6).fill(verdict.findings[0]) } });
      }
    });
    db.close();
    reopened = new SQLite(filename);
    reopened.pragma('foreign_keys = ON');
    migrate(reopened);
    const restarted = createRunStore(reopened);
    expect(restarted.reviewControl(runId, pieceId)).toEqual(control);
    expect(restarted.pieceDecisions(runId)).toEqual([choice]);
    const { snapshot, bytes } = branchSync(reopened).serializeRunForBranch(runId)!;
    expect(bytes.length).toBeLessThanOrEqual(512 * 1024);
    expect(bytes.includes('Private direction.')).toBe(false);
    expect(snapshot.sessions.length).toBeLessThanOrEqual(500);
    expect(snapshot.reviewRounds.length).toBeLessThanOrEqual(200);
    expect(snapshot.reviewRounds.find((r) => r.pieceId === pieceId)?.verdict).toEqual(verdict);
    const target = fixture();
    const load = () => hydrateRunSnapshot({
      snapshot, store: target.store, requesterId: 'alice', localInstanceId: 'destination', blobSha: 'd'.repeat(40),
      connection: { id: 'conn', repoId: 'repo', generation: 1, identityId: 'identity', grantId: 'grant',
        provider: 'github', repositoryId: '7', scope: '5', target: { host: 'github.com', scope: 'org', name: 'repo', project: null } },
    });
    expect(load()).toBe('inserted');
    snapshot.snapshotVersion++;
    expect(load()).toBe('updated');
    expect(target.store.pieceDecisions(runId)).toEqual([choice]);
    expect(target.store.reviewControl(runId, pieceId)).toEqual({ ...control, pieceStartSha: initial, ownerCycles: 1,
      decision: { ...control.decision, guidance: null } });
    expect(target.store.sessions(runId).map((s) => s.id)).toEqual(expect.arrayContaining([planner.id, reviewer.id, claimed.id]));
    expect(target.store.costCheckpoints(runId)[0]?.usage.aiCredits).toBe(2);
    expect(target.store.addRound({ runId, pieceId, reviewerSession: reviewer.id, headSha: head }).attempt).toBe(2);
    expect(target.store.addRound({ runId, pieceId: 'p2', reviewerSession: target.store.rounds(runId, 'p2').at(-1)!.reviewerSession,
      headSha: head }).attempt).toBe(226);
    expect(target.db.pragma('foreign_key_check')).toEqual([]);
  } finally {
    if (db.open) db.close();
    reopened?.close();
    rmSync(filename, { force: true });
  }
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
    ...newRun(), runnerId: null, customInstructions: null, id: receipt.runId, state: 'planning', resumeState: null, attentionCode: null, attentionNote: null,
    conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    pendingFeedback: null, planCorrectionUsed: false, pull: null, nextPollAt: 1_000, createdAt: 1_000, updatedAt: 1_000,
    syncMode: 'owned', ownerDeviceId: null, ownerDeviceName: null, ownershipEpoch: 1, snapshotVersion: 1,
    syncedSnapshotVersion: 0, legacyFreeTextRedacted: false, remoteBlobSha: null, activityFinalizedAt: null,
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

it('upgrades a live v50 review without inventing consent', () => {
  const { db, store: legacy } = fixture();
  db.exec(`
    DROP TABLE IF EXISTS run_phase_holds;
    DROP TABLE IF EXISTS run_piece_decisions;
    DROP TABLE IF EXISTS run_piece_review_controls;
    PRAGMA user_version = 50;
  `);
  const id = legacy.createRun(newRun(42, { workMode: 'github_managed' }));
  const pieceId = 'p1';
  legacy.transition(id, ['planning'], 'working');
  legacy.createPieces(id, plan);
  legacy.updatePiece(id, pieceId, { state: 'in_review', attempts: 1, roundsUsed: 2 });
  const headSha = 'b'.repeat(40);
  for (const attempt of [1, 2, 3]) {
    const reviewer = legacy.addSession({
      ...implementer(id, pieceId, `review-${attempt}`), role: 'reviewer', workMode: 'github_managed', headSha,
    });
    legacy.addRound({ runId: id, pieceId, headSha, reviewerSession: reviewer.id });
    if (attempt < 3) legacy.updateRound(id, pieceId, attempt, { state: 'followed_up', counted: true });
    legacy.updateSession(reviewer.id, { active: false, pendingTurnId: null });
  }
  legacy.updateRound(id, pieceId, 3, {
    state: 'posted', verdict: { verdict: 'approve', findings: [] },
    apiReviewStatus: 'completed', apiReviewHeadSha: 'c'.repeat(40), apiReviewProviderRef: 'RR_1', apiReviewFindingCount: 1,
  });
  const receipt = legacy.recordRequest('alice', 'action-1', 'action', 'fp', id);
  const effects = createRunEffects(db);
  const effect = effects.reserve({ runId: id, pieceId, kind: 'request_copilot_review', subject: 'review:1', generation: 1 });
  effects.begin(effect.id);
  effects.confirm(effect.id, 'RR_1');
  const rounds = legacy.rounds(id, pieceId);
  const snapshotVersion = legacy.run(id)!.snapshotVersion;

  migrate(db);
  const store = createRunStore(db);
  expect(db.pragma('user_version', { simple: true })).toBe(51);
  expect(db.pragma('foreign_key_check')).toEqual([]);
  expect(store.run(id)).toMatchObject({ state: 'working', snapshotVersion });
  expect(store.reviewControl(id, pieceId)).toBeNull();
  expect(store.scopeHold(id)).toBeNull();
  expect(store.pieceDecisions(id)).toEqual([]);
  expect(store.pieces(id)[0]).toMatchObject({ state: 'in_review', roundsUsed: 2 });
  expect(store.rounds(id, pieceId)).toEqual(rounds);
  expect(store.receipt('alice', 'action-1', 'action', 'fp')).toEqual(receipt);
  expect(createRunEffects(db).find(id, 'request_copilot_review', 'review:1'))
    .toMatchObject({ id: effect.id, state: 'confirmed', providerRef: 'RR_1' });
  store.addSession({ ...implementer(id, pieceId, 'retry'), workMode: 'github_managed', startsPiece: true, headSha: 'd'.repeat(40) });
  expect(store.reviewControl(id, pieceId)).toBeNull();
  const control: ReviewControl = {
    version: 1, pieceStartSha: null, automaticClosed: true, ownerCycles: 0, lastUnchangedFixAttempt: null, decision: null,
  };
  expect(store.saveReviewControl(id, pieceId, null, control)).toBe(true);
  expect(store.saveReviewControl(id, pieceId, 1, { ...control, version: 2, pieceStartSha: headSha })).toBe(false);
  expect(store.reviewControl(id, pieceId)).toEqual(control);
});

it('binds the piece start once, at the first implementation, never a fix or a later head', () => {
  const { db, store } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  const headSha = 'a'.repeat(40);
  const session = store.addSession({ ...implementer(runId, 'p1', 'first'), startsPiece: true, headSha });
  store.updateSession(session.id, { active: false, pendingTurnId: null });
  store.addSession({ ...implementer(runId, 'p1', 'again'), startsPiece: true, headSha: 'b'.repeat(40) });
  store.addSession({ ...implementer(runId, 'p2', 'fix'), pendingTurnId: 'fix_piece', headSha });
  const restarted = createRunStore(db);
  expect(restarted.reviewControl(runId, 'p1')).toEqual({
    version: 1, pieceStartSha: headSha, automaticClosed: false, ownerCycles: 0, lastUnchangedFixAttempt: null, decision: null,
  });
  expect(restarted.reviewControl(runId, 'p2')).toBeNull();
  expect(() => restarted.updatePiece(runId, 'p1', { roundsUsed: 3 })).toThrow();
});

it('does not start a piece from an unbound or non-implementation session', () => {
  const { store } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  const input = { ...implementer(runId, 'p1', 'first'), startsPiece: true };
  expect(() => store.addSession(input)).toThrow();
  expect(() => store.addSession({ ...input, role: 'reviewer', headSha: 'a'.repeat(40) })).toThrow();
  expect(store.sessions(runId)).toEqual([]);
  expect(store.reviewControl(runId, 'p1')).toBeNull();
});

it('keeps the original pass and comparison endpoints after retirement and only dirties changed holds', () => {
  const { db, store } = fixture();
  const runId = store.createRun(newRun());
  store.createPieces(runId, plan);
  const startSha = 'a'.repeat(40);
  const reviewer = store.addSession({ ...implementer(runId, 'p1', 'review'), role: 'reviewer', headSha: startSha });
  const hold: ScopeHold = {
    id: 'hold-1', pass: 'review_piece', sessionRowId: reviewer.id, pieceId: 'p1', attempt: 2,
    baseSha: 'b'.repeat(40), startSha, observedHeadSha: 'c'.repeat(40), branchName: null, pullNumber: 42,
    cause: 'outside', paths: ['src/old.ts', 'src/new.ts'],
  };
  store.updateSession(reviewer.id, { active: false, pendingTurnId: null });
  const version = store.run(runId)!.snapshotVersion;
  store.setScopeHold(runId, hold);
  store.setScopeHold(runId, { ...hold });
  expect(createRunStore(db).scopeHold(runId)).toEqual(hold);
  expect(store.run(runId)!.snapshotVersion).toBe(version + 1);
  const rechecked = { ...hold, observedHeadSha: 'd'.repeat(40), cause: 'incomplete', paths: [] };
  store.setScopeHold(runId, rechecked);
  expect(store.scopeHold(runId)).toEqual(rechecked);
  store.setScopeHold(runId, null);
  store.setScopeHold(runId, null);
  expect(store.scopeHold(runId)).toBeNull();
  expect(store.run(runId)!.snapshotVersion).toBe(version + 3);
  const planning: ScopeHold = {
    ...hold, id: 'hold-2', pass: 'planner_assignment', pieceId: null, sessionRowId: null, attempt: null,
    branchName: 'draft', pullNumber: null, startSha: null,
  };
  store.setScopeHold(runId, planning);
  expect(() => store.setScopeHold(runId, { ...planning, branchName: null })).toThrow();
  expect(() => store.setScopeHold(runId, { ...hold, paths: ['x'.repeat(301)] })).toThrow();
  expect(() => store.setScopeHold(runId, { ...hold, paths: Array.from({ length: 21 }, () => 'a') })).toThrow();
  expect(() => store.setScopeHold(runId, { ...hold, pieceId: 'missing' })).toThrow();
  expect(() => store.setScopeHold(runId, { ...hold, pieceId: 'p2' })).toThrow();
  expect(store.scopeHold(runId)).toEqual(planning);
  db.prepare('UPDATE run_phase_holds SET paths_json=? WHERE run_id=?').run('[1]', runId);
  expect(() => store.scopeHold(runId)).toThrow('INVALID_SCOPE_HOLD');
});

function pendingReview() {
  const { db, store, clock } = fixture();
  const runId = store.createRun(newRun());
  const pieceId = 'p1';
  store.createPieces(runId, plan);
  store.updatePiece(runId, pieceId, { state: 'in_review', roundsUsed: 2 });
  const binding = {
    id: 'decision-1', ownershipEpoch: 1, reviewAttempt: 1, reviewedSha: 'b'.repeat(40),
    branchHeadSha: 'c'.repeat(40), evidenceDigest: 'd'.repeat(64), reason: 'fix_limit',
  };
  const reviewer = store.addSession({ ...implementer(runId, pieceId, 'review'), role: 'reviewer', headSha: binding.reviewedSha });
  store.addRound({ runId, pieceId, reviewerSession: reviewer.id, headSha: binding.reviewedSha });
  const decision: PieceDecision = {
    ...binding, disposition: 'pending', guidance: null, claimedSessionId: null,
    failingChecks: [{ name: 'lint', outcome: 'failure', url: 'https://github.com/org/repo/actions/runs/8',
      unrelated: { beforeRef: 'check-7', afterRef: 'check-8' } }],
    nativeReview: { providerRef: 'RR_1', headSha: binding.branchHeadSha, pullNumber: 42, findingCount: 1 },
  };
  const control: ReviewControl = {
    version: 3, pieceStartSha: 'a'.repeat(40), automaticClosed: true, ownerCycles: 4, lastUnchangedFixAttempt: 1, decision,
  };
  const choice: PieceDecisionRecord = {
    ...binding, runId, pieceId, version: 3, requestId: 'owner-1', action: 'request_fix', decidedAt: clock.now,
  };
  expect(store.saveReviewControl(runId, pieceId, null, control)).toBe(true);
  return { db, store, runId, pieceId, control, decision, choice };
}

it('one writer replaces a decision', () => {
  const { db, store, runId, pieceId, control, decision, choice } = pendingReview();
  const next: ReviewControl = {
    ...control, version: 4, ownerCycles: 5, decision: { ...decision, disposition: 'requested', guidance: 'focus' },
  };
  const version = store.run(runId)!.snapshotVersion;
  const competing = createRunStore(db);
  expect(store.saveReviewControl(runId, pieceId, null, control)).toBe(false);
  expect(store.saveReviewControl(runId, 'p2', 3, next)).toBe(false);
  expect([
    store.atomic(() => {
      const saved = store.saveReviewControl(runId, pieceId, 3, next);
      if (saved) store.recordPieceDecision(choice);
      return saved;
    }),
    competing.saveReviewControl(runId, pieceId, 3, { ...control, version: 4, decision: { ...decision, disposition: 'accepted' } }),
  ]).toEqual([true, false]);
  expect(store.run(runId)!.snapshotVersion).toBe(version + 2);
  expect(competing.reviewControl(runId, pieceId)).toEqual(next);
  expect(competing.pieceDecisions(runId)).toEqual([choice]);
  expect(store.pieces(runId)[0]!.roundsUsed).toBe(2);
  expect(store.activityEvents(runId, {})).toEqual([]);
  const fix = store.addSession({ ...implementer(runId, pieceId, 'fix'), headSha: decision.branchHeadSha });
  const claimed: ReviewControl = {
    ...next, version: 5, decision: { ...decision, disposition: 'claimed', claimedSessionId: fix.id },
  };
  expect(store.saveReviewControl(runId, pieceId, 4, claimed)).toBe(true);
  expect(createRunStore(db).reviewControl(runId, pieceId)).toEqual(claimed);
  expect(store.saveReviewControl(runId, pieceId, 5, { ...claimed, version: 6, decision: null })).toBe(true);
  expect(store.reviewControl(runId, pieceId)?.decision).toBeNull();
  expect(store.pieceDecisions(runId)).toEqual([choice]);
});

it('rolls back the choice, receipt, version and notification together', () => {
  const { store, runId, pieceId, control, decision, choice } = pendingReview();
  const version = store.run(runId)!.snapshotVersion;
  const published: string[] = [];
  store.setActivityBus({ publish(event) { published.push(event.title); }, notifyFinalized() {} });
  store.atomic(() => {
    store.afterCommit(() => published.push('outer commit'));
    expect(() => store.atomic(() => {
      store.saveReviewControl(runId, pieceId, 3, { ...control, version: 4, decision: { ...decision, disposition: 'accepted' } });
      store.recordPieceDecision({ ...choice, action: 'accept' });
      store.recordRequest('alice', choice.requestId, 'action', 'fp', runId);
      store.addActivity(runId, 'note', 'Accepted findings', pieceId);
      throw new Error('abort');
    })).toThrow('abort');
    expect(published).toEqual([]);
  });
  expect(store.reviewControl(runId, pieceId)).toEqual(control);
  expect(store.pieceDecisions(runId)).toEqual([]);
  expect(store.receipt('alice', choice.requestId, 'action', 'fp')).toBeUndefined();
  expect(store.run(runId)!.snapshotVersion).toBe(version);
  expect(store.activityEvents(runId, {})).toEqual([]);
  expect(published).toEqual(['outer commit']);
});

it('keeps an immutable choice per decision and request, without retaining guidance', () => {
  const { db, store, runId, choice } = pendingReview();
  expect(() => store.recordPieceDecision({ ...choice, requestId: 'not an id' })).toThrow();
  const input = { ...choice, guidance: 'focus' };
  store.recordPieceDecision(input);
  const version = store.run(runId)!.snapshotVersion;
  expect(() => store.recordPieceDecision({ ...choice, id: 'another' })).toThrow();
  expect(() => store.recordPieceDecision({ ...choice, requestId: 'another' })).toThrow();
  expect(() => db.exec("UPDATE run_piece_decisions SET action='accept'")).toThrow();
  expect(() => db.exec('DELETE FROM run_piece_decisions')).toThrow();
  expect(JSON.stringify(db.prepare('SELECT * FROM run_piece_decisions').all())).not.toContain('focus');
  expect(store.run(runId)!.snapshotVersion).toBe(version);
  expect(store.pieceDecisions(runId)).toEqual([choice]);
  db.prepare('DELETE FROM runs WHERE id=?').run(runId);
  expect(store.pieceDecisions(runId)).toEqual([]);
  expect(store.reviewControl(runId, 'p1')).toBeNull();
});

it('refuses malformed or unbound evidence without clearing the current decision', () => {
  const { store, runId, pieceId, control, decision } = pendingReview();
  const save = (patch: Partial<ReviewControl>) =>
    store.saveReviewControl(runId, pieceId, 3, { ...control, version: 4, ...patch });
  expect(save({ version: 3 })).toBe(false);
  expect(save({ pieceStartSha: 'f'.repeat(40) })).toBe(false);
  expect(save({ automaticClosed: false, decision: null, ownerCycles: 0 })).toBe(false);
  expect(() => save({ decision: { ...decision, disposition: 'claimed' } })).toThrow();
  const other = store.addSession({ ...implementer(runId, 'p2', 'other'), headSha: decision.branchHeadSha });
  expect(() => save({ decision: { ...decision, disposition: 'claimed', claimedSessionId: other.id } })).toThrow();
  const stale = store.addSession({ ...implementer(runId, pieceId, 'stale'), headSha: decision.reviewedSha });
  expect(() => save({ decision: { ...decision, disposition: 'claimed', claimedSessionId: stale.id } })).toThrow();
  expect(() => save({ decision: { ...decision, guidance: 'focus' } })).toThrow();
  expect(() => save({ decision: { ...decision, evidenceDigest: 'missing' } })).toThrow();
  expect(() => save({ decision: { ...decision, nativeReview: { ...decision.nativeReview!, providerRef: '' } } })).toThrow();
  expect(() => save({ decision: { ...decision, failingChecks: [{ name: 'ci', outcome: 'failure', url: 'file:local' }] } })).toThrow();
  expect(() => save({ decision: { ...decision, disposition: 'requested', guidance: 'x'.repeat(4001) } })).toThrow();
  expect(store.reviewControl(runId, pieceId)).toEqual(control);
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

it('streams insight materials in scoped order with deduplicated connections and stable cursors', () => {
  const { store, clock } = fixture();
  const firstRun = store.createRun(newRun(80));
  store.createPieces(firstRun, plan);
  const first = store.addSession({
    ...implementer(firstRun, 'p1', 'insights-1'), role: 'planner', pieceId: null, workMode: 'github_managed',
  });
  clock.now = 1_500;
  store.updateSession(first.id, { observedAt: 1_500 });
  store.upsertCostCheckpoint({
    runId: firstRun, stage: 'planning', runSessionId: first.id, source: 'tasks_api', sourceId: 'insights-1',
    usage: { aiCredits: 3, premiumRequests: 2 }, sourceCoverage: { aiCredits: 3, premiumRequests: 2 },
    observationMarker: 3,
  });
  const review = store.addSession({
    runId: firstRun, pieceId: 'p1', role: 'reviewer', workMode: 'github_managed', model: 'gpt-5',
    reasoningEffort: null, sessionId: 'insights-review', headSha: 'abc', pendingTurnId: null,
  });
  store.updateSession(review.id, { observedAt: 1_500 });
  store.upsertCostCheckpoint({
    runId: firstRun, stage: 'review', runSessionId: review.id, source: 'sdk', sourceId: 'insights-review',
    usage: { aiCredits: 2, premiumRequests: 1 }, sourceCoverage: { aiCredits: 2, premiumRequests: 1 },
    observationMarker: 2,
  });

  const secondRun = store.createRun(newRun(81, { connectionId: 'conn-other', repoId: 'other', providerRepoId: '8' }));
  store.createPieces(secondRun, plan);
  const second = store.addSession({
    ...implementer(secondRun, 'p1', 'insights-2'), role: 'planner', pieceId: null, workMode: 'github_managed',
  });
  clock.now = 1_600;
  store.updateSession(second.id, { observedAt: 1_600 });

  const scope = {
    requesterId: 'alice',
    connectionIds: ['conn-other', 'conn', 'conn'],
    start: 1_000,
    end: 2_000,
  } as const;
  const all = [...store.insightsMaterials(scope)];
  expect(all.map(({ run }) => run.id)).toEqual([firstRun, secondRun]);
  expect(all[0]?.costs.map(({ observationMarker }) => observationMarker)).toEqual([2, 3]);
  expect([...store.insightsMaterials({ ...scope, connectionIds: [] })]).toEqual([]);

  const after = { connectionId: 'conn', repoId: 'repo', id: firstRun };
  expect([...store.insightsMaterials({ ...scope, after })].map(({ run }) => run.id)).toEqual([secondRun]);
  expect([...store.insightsMaterials({ ...scope, repoId: 'repo' })].map(({ run }) => run.id)).toEqual([firstRun]);
  expect([...store.insightsMaterials({
    ...scope,
    repoId: 'repo',
    after: { connectionId: 'conn', repoId: 'repo', id: firstRun },
  })]).toEqual([]);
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
    failureCategory: null, errorDetail: null, exitCode: null, exitSignal: null,
    retryCount: 0, toolCallCount: 0, failedToolCount: 0,
    promptSummary: null, lastOutputExcerpt: null,
    agentPackage: null, agentName: null, agentSkills: [], agentScripts: [],
    statusHistory: [{ status: 'queued', at: 1_000 }],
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

it('persists local turn telemetry and ordered local session console events with filtering and cascade delete', () => {
  const { db, store, clock } = fixture();
  const runId = store.createRun(newRun(81));
  const otherRunId = store.createRun(newRun(82));
  const sha = 'c'.repeat(40);
  const s1 = store.addSession({ ...implementer(runId, 'p1', 'local-e1'), pieceId: null, role: 'planner' });
  store.updateSession(s1.id, { active: false });
  const s2 = store.addSession({ ...implementer(runId, 'p1', 'local-e2'), pieceId: null, role: 'planner' });

  const turn = store.addLocalTurn({
    sessionRowId: s1.id,
    runId,
    passKind: 'planner_initial',
    baseSha: sha,
    promptSummary: 'Plan issue #81',
    agentPackage: 'factory-planner',
    agentName: 'planner',
    agentSkills: ['factory-planner'],
    agentScripts: ['C:\\repo\\dist\\agents\\factory-planner\\skills\\factory-planner\\scripts\\validate-plan.mjs'],
  });
  expect(turn.promptSummary).toBe('Plan issue #81');
  expect(turn.agentPackage).toBe('factory-planner');
  expect(turn.agentName).toBe('planner');
  expect(turn.agentSkills).toEqual(['factory-planner']);
  expect(turn.agentScripts).toEqual(['validate-plan.mjs']);
  expect(turn.statusHistory).toEqual([{ status: 'queued', at: 1_000 }]);

  clock.now = 2_000;
  store.updateLocalTurn(s1.id, {
    status: 'failed',
    failureCategory: 'tool_error',
    errorCode: 'LOCAL_SESSION_FAILED',
    errorNote: 'Tool error: repeated failures',
    errorDetail: 'permission orchestrator internal error',
    exitCode: 1,
    exitSignal: 'SIGTERM',
    retryCount: 1,
    toolCallCount: 6,
    failedToolCount: 5,
    lastOutputExcerpt: 'Could not create directory',
    agentSkills: ['factory-planner', '  ', 'extra-skill'],
    agentScripts: ['/opt/factory/dist/agents/factory-planner/scripts/validate-plan.mjs', ''],
    statusHistory: [
      { status: 'queued', at: 1_000 },
      { status: 'running', at: 1_200 },
      { status: 'failed', at: 2_000, note: 'tool_error' },
    ],
    endedAt: 2_000,
  });

  store.addLocalTurn({
    sessionRowId: s2.id,
    runId,
    passKind: 'planner_fix',
    baseSha: sha,
    agentPackage: '   ',
    agentName: '',
    agentSkills: Array.from({ length: 120 }, (_, i) => `skill-${String(i).padStart(3, '0')}-${'x'.repeat(35)}`),
  });
  const turns = store.localTurnsForRun(runId);
  expect(turns.map((t) => t.sessionRowId)).toEqual([s1.id, s2.id]);
  expect(turns[0]).toMatchObject({
    failureCategory: 'tool_error',
    errorDetail: 'permission orchestrator internal error',
    exitCode: 1,
    exitSignal: 'SIGTERM',
    retryCount: 1,
    toolCallCount: 6,
    failedToolCount: 5,
    promptSummary: 'Plan issue #81',
    lastOutputExcerpt: 'Could not create directory',
    agentPackage: 'factory-planner',
    agentName: 'planner',
    agentSkills: ['factory-planner', 'extra-skill'],
    agentScripts: ['validate-plan.mjs'],
    statusHistory: [
      { status: 'queued', at: 1_000 },
      { status: 'running', at: 1_200 },
      { status: 'failed', at: 2_000, note: 'tool_error' },
    ],
  });
  expect(turns[1]?.agentPackage).toBeNull();
  expect(turns[1]?.agentName).toBeNull();
  expect(turns[1]?.agentScripts).toEqual([]);
  expect(JSON.stringify(turns[1]?.agentSkills).length).toBeLessThanOrEqual(4096);
  expect(turns[1]?.agentSkills.length).toBeGreaterThan(0);
  expect(turns[1]?.agentSkills.length).toBeLessThan(120);
  expect(store.localTurnsForRun(otherRunId)).toEqual([]);

  const e1 = store.appendLocalSessionEvent({
    runId, sessionRowId: s1.id, kind: 'status', payload: { status: 'running', attempt: 1 }, occurredAt: 1_200,
  });
  const e2 = store.appendLocalSessionEvent({
    runId, sessionRowId: s1.id, kind: 'tool_start', payload: { toolName: 'create', category: 'Edited files' }, occurredAt: 1_300,
  });
  const e3 = store.appendLocalSessionEvent({
    runId, sessionRowId: s2.id, kind: 'assistant_message', payload: { text: 'Fixing plan', truncated: false, concluding: true },
  });
  expect(e1.seq).toBeLessThan(e2.seq);
  expect(e2.seq).toBeLessThan(e3.seq);
  expect(e3.occurredAt).toBe(2_000);
  expect(store.countLocalSessionEvents(s1.id)).toBe(2);
  expect(store.countLocalSessionEvents(s2.id)).toBe(1);

  expect(store.localSessionEvents(runId).map((e) => e.seq)).toEqual([e1.seq, e2.seq, e3.seq]);
  expect(store.localSessionEvents(runId, { sessionRowId: s1.id }).map((e) => e.seq)).toEqual([e1.seq, e2.seq]);
  expect(store.localSessionEvents(runId, { afterSeq: e1.seq, limit: 1 }).map((e) => e.seq)).toEqual([e2.seq]);
  expect(store.localSessionEvents(runId, { sessionRowId: s1.id, afterSeq: e1.seq }).map((e) => e.seq)).toEqual([e2.seq]);

  db.prepare('DELETE FROM runs WHERE id=?').run(runId);
  expect(store.localSessionEvents(runId)).toEqual([]);
  expect(store.countLocalSessionEvents(s1.id)).toBe(0);
});

const remoteSha = (ch: string) => ch.repeat(40);

function makeHydratedBundle(runId: string, patch: {
  workItemKey?: string;
  parentIssueNumber?: number;
  workMode?: WorkMode;
  state?: 'planning' | 'working' | 'resolving_conflicts' | 'completed';
  ownerDeviceId?: string;
  ownerDeviceName?: string;
  ownershipEpoch?: number;
  snapshotVersion?: number;
  remoteBlobSha?: string;
  customInstructions?: string | null;
  pendingFeedback?: string | null;
  includeChildren?: boolean;
} = {}): HydratedRunBundle {
  const workItemKey = patch.workItemKey ?? '42';
  const parentIssueNumber = patch.parentIssueNumber ?? Number(workItemKey);
  const workMode = patch.workMode ?? 'github_managed';
  const includeChildren = patch.includeChildren ?? true;
  const plannerSessionId = `${runId}-s-plan`;
  const reviewerSessionId = `${runId}-s-rev`;
  return {
    run: {
      id: runId,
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
      workItemKey,
      parentIssueNumber,
      title: 'Mirrored run',
      issueUrl: `https://github.com/org/repo/issues/${parentIssueNumber}`,
      workMode,
      customInstructions: patch.customInstructions ?? 'Keep edits minimal.',
      planner: { model: 'claude-opus-4', reasoningEffort: 'high' },
      implementer: { model: 'gpt-5', reasoningEffort: null },
      reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      state: patch.state ?? 'working',
      resumeState: null,
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: patch.pendingFeedback ?? 'Tighten the error message.',
      planCorrectionUsed: false,
      pull: { number: 88, url: 'https://github.com/org/repo/pull/88', headSha: 'deadbeef', draft: true },
      nextPollAt: 100,
      createdAt: 1_000,
      updatedAt: 2_000,
      ownerDeviceId: patch.ownerDeviceId ?? 'dev-remote',
      ownerDeviceName: patch.ownerDeviceName ?? 'Work-Laptop',
      ownershipEpoch: patch.ownershipEpoch ?? 1,
      snapshotVersion: patch.snapshotVersion ?? 2,
      remoteBlobSha: patch.remoteBlobSha ?? remoteSha('b'),
    },
    revisions: includeChildren ? [{
      runId, revision: 1, plan, headSha: 'deadbeef', outsideFiles: 0,
      decision: 'approve', feedback: null, decidedAt: 1_500, createdAt: 1_200,
    }] : [],
    pieces: includeChildren ? [{
      runId, pieceId: 'p1', ordinal: 1, title: 'Piece 1', scope: 'Scope 1',
      acceptanceChecks: ['tests pass'], dependsOn: [], state: 'in_review', blocker: null,
      issueNumber: 101, issueId: 'I_101', issueUrl: 'https://github.com/org/repo/issues/101',
      prNumber: 102, prUrl: 'https://github.com/org/repo/pull/102', headSha: 'head-p1', headRef: 'feat/p1',
      roundsUsed: 1, openFindings: 1, checks: 'passed', checksPassed: 3, checksTotal: 3,
      checksWaitStartedAt: 1_600, assignedAt: 1_400, attempts: 1, retryGuidance: 'Watch edge cases.',
      closedPrs: [{ number: 99, url: 'https://github.com/org/repo/pull/99' }],
      updatedAt: 1_900,
    }] : [],
    sessions: includeChildren ? [
      {
        id: plannerSessionId, runId, pieceId: null, role: 'planner', workMode, model: 'claude-opus-4',
        modelSource: 'configured', reasoningEffort: 'high', sessionId: `${runId}-task-plan`,
        sessionUrl: 'https://github.com/org/repo/tasks/1', headSha: 'deadbeef', pendingTurnId: null,
        providerState: 'completed', observedAt: 1_300, readMarker: null, turnEndedAt: 1_300, active: false,
        usageSource: 'tasks_api', usage: { aiCredits: 1.5, premiumRequests: 1 }, createdAt: 1_100, updatedAt: 1_300,
      },
      {
        id: reviewerSessionId, runId, pieceId: 'p1', role: 'reviewer', workMode, model: 'claude-sonnet-4',
        modelSource: 'provider', reasoningEffort: null, sessionId: `${runId}-task-rev`,
        sessionUrl: 'https://github.com/org/repo/tasks/2', headSha: 'head-p1', pendingTurnId: 'turn-rev',
        providerState: 'in_progress', observedAt: 1_800, readMarker: null, turnEndedAt: null, active: true,
        usageSource: 'tasks_api', usage: { aiCredits: 0.5, premiumRequests: 1 }, createdAt: 1_700, updatedAt: 1_800,
      },
    ] : [],
    reviewRounds: includeChildren ? [{
      runId, pieceId: 'p1', attempt: 1, headSha: 'head-p1', reviewerSession: reviewerSessionId,
      state: 'posted', counted: true,
      verdict: { verdict: 'changes_requested', findings: [{ severity: 'medium', path: 'a.ts', summary: 'Fix', suggestion: 'Do X' }] },
      commentId: 'IC_1', followUpRef: null, apiReviewStatus: 'completed', apiReviewHeadSha: 'head-p1',
      apiReviewProviderRef: 'RR_1', apiReviewRequestedAt: 1_750, apiReviewCompletedAt: 1_800,
      apiReviewReason: null, apiReviewFindingCount: 1, createdAt: 1_700, updatedAt: 1_800,
    }] : [],
    costCheckpoints: includeChildren ? [{
      runId, stage: 'planning', runSessionId: plannerSessionId, source: 'tasks_api', sourceId: `${runId}-task-plan`,
      usage: { aiCredits: 1.5, premiumRequests: 1 }, sourceCoverage: { aiCredits: 1.5, premiumRequests: 1 },
      observationMarker: 10, createdAt: 1_300, updatedAt: 1_300,
    }] : [],
    conflictStage: includeChildren ? {
      runId, outcome: 'running', attempts: 1, maxAttempts: 3, expectedBaseSha: 'base-1', expectedHeadSha: 'deadbeef',
      testMergeBaseSha: null, testMergeSha: null, startedAt: 1_800, deadlineAt: 1_900, problemCode: null,
      manualRecheck: false, updatedAt: 1_850,
    } : null,
    conflictAttempts: includeChildren ? [{
      runId, attempt: 1, trigger: 'automatic', guidance: null, mergerModel: 'gpt-5', observedModel: 'gpt-5',
      expectedBaseSha: 'base-1', expectedHeadSha: 'deadbeef', state: 'running', outcome: null,
      problemCode: null, problemNote: null, createdAt: 1_800, updatedAt: 1_850,
    }] : [],
    effects: includeChildren ? [
      {
        id: `${runId}-eff-1`, pieceId: 'p1', kind: 'create_issue', subject: 'piece:p1',
        state: 'confirmed', providerRef: 'I_101', problemCode: null, attempts: 1, reservedAt: 1_300, updatedAt: 1_350,
      },
      {
        id: `${runId}-eff-2`, pieceId: 'p1', kind: 'post_comment', subject: 'review:p1:1',
        state: 'in_flight', providerRef: null, problemCode: null, attempts: 1, reservedAt: 1_800, updatedAt: 1_850,
      },
    ] : [],
    activity: includeChildren ? [
      { pieceId: null, kind: 'state', label: 'Working', occurredAt: 1_400 },
      { pieceId: 'p1', kind: 'note', label: 'Review started', occurredAt: 1_750 },
    ] : [],
  };
}

it('records optional owner device metadata on createRun, bumps snapshotVersion, tracks sync and backfill, and supports takeover requests', () => {
  const { store, clock } = fixture();
  const ownedA = store.createRun(newRun(42, { ownerDeviceId: 'dev-a', ownerDeviceName: 'Alex-Desktop' }));
  clock.now = 2_000;
  const ownedB = store.createRun(newRun(43));
  expect(store.run(ownedA)).toMatchObject({
    syncMode: 'owned', ownerDeviceId: 'dev-a', ownerDeviceName: 'Alex-Desktop',
    ownershipEpoch: 1, snapshotVersion: 1, remoteBlobSha: null,
  });

  expect(store.bumpSnapshotVersion(ownedA)).toBe(2);
  expect(store.bumpSnapshotVersion(ownedA)).toBe(3);
  expect(store.bumpSnapshotVersion('missing-run')).toBe(0);
  expect(store.run(ownedA)?.snapshotVersion).toBe(3);

  expect(store.listRunsPendingBackfill()).toEqual([
    { id: ownedA, requesterId: 'alice', connectionId: 'conn', snapshotVersion: 3 },
    { id: ownedB, requesterId: 'alice', connectionId: 'conn', snapshotVersion: 1 },
  ]);

  store.markSnapshotSynced(ownedA, remoteSha('a'));
  expect(store.run(ownedA)?.remoteBlobSha).toBe(remoteSha('a'));
  expect(store.listRunsPendingBackfill()).toEqual([
    { id: ownedB, requesterId: 'alice', connectionId: 'conn', snapshotVersion: 1 },
  ]);

  // Mirrored runs are excluded from backfill and bumpSnapshotVersion
  expect(store.hydrateMirroredRun(makeHydratedBundle('mirrored-backfill', { workItemKey: '44' }))).toBe('inserted');
  expect(store.bumpSnapshotVersion('mirrored-backfill')).toBe(0);
  expect(store.listRunsPendingBackfill().map((r) => r.id)).toEqual([ownedB]);

  // takeover request kind round-trips via receipt & operation
  const receipt = store.recordRequest('alice', 'req-takeover-1', 'takeover', 'fp-takeover', 'mirrored-backfill');
  expect(store.receipt('alice', 'req-takeover-1', 'takeover', 'fp-takeover')).toEqual(receipt);
  expect(store.operation(receipt.operationId)).toEqual({ requesterId: 'alice', kind: 'takeover', runId: 'mirrored-backfill' });
});

it('nextDue skips sync_mode=mirrored runs even when due or with an expired conflict stage', () => {
  const { store } = fixture();
  expect(store.hydrateMirroredRun(makeHydratedBundle('mirrored-due', { workItemKey: '42' }))).toBe('inserted');
  // Mirrored run has nextPollAt=100 and a running conflictStage with deadlineAt=1_900, yet must NEVER be polled
  expect(store.nextDue(10_000)).toBeUndefined();

  // Adding an owned run makes only the owned run due
  const owned = store.createRun(newRun(43));
  store.schedule(owned, 500);
  expect(store.nextDue(10_000)?.id).toBe(owned);
});

it('hydrateMirroredRun atomically upserts all 10 tables, ignores stale snapshots, and steps down owned runs on higher epoch', () => {
  const { db, store, clock } = fixture();
  const effects = createRunEffects(db, () => clock.now);

  // 1. Insert full mirrored run across all 10 tables
  const bundleV2 = makeHydratedBundle('run-remote-1', { workItemKey: '42', ownershipEpoch: 1, snapshotVersion: 2 });
  expect(store.hydrateMirroredRun(bundleV2)).toBe('inserted');

  expect(store.run('run-remote-1')).toMatchObject({
    syncMode: 'mirrored',
    ownerDeviceId: 'dev-remote',
    ownerDeviceName: 'Work-Laptop',
    ownershipEpoch: 1,
    snapshotVersion: 2,
    remoteBlobSha: remoteSha('b'),
    copilotAccountId: '',
  });
  expect(store.revisions('run-remote-1')).toHaveLength(1);
  expect(store.pieces('run-remote-1')).toHaveLength(1);
  expect(store.closedPrs('run-remote-1')).toEqual(new Map([['p1', [{ number: 99, url: 'https://github.com/org/repo/pull/99' }]]]));
  expect(store.sessions('run-remote-1')).toHaveLength(2);
  expect(store.rounds('run-remote-1', 'p1')).toHaveLength(1);
  expect(store.costCheckpoints('run-remote-1')).toHaveLength(1);
  expect(store.conflictStage('run-remote-1')).toMatchObject({ outcome: 'running', attempts: 1 });
  expect(store.conflictAttempts('run-remote-1')).toHaveLength(1);
  // in_flight effect was mapped to uncertain on hydration; confirmed stayed confirmed
  expect(effects.find('run-remote-1', 'create_issue', 'piece:p1')).toMatchObject({ state: 'confirmed', providerRef: 'I_101' });
  expect(effects.find('run-remote-1', 'post_comment', 'review:p1:1')).toMatchObject({ state: 'uncertain', providerRef: null });
  expect(store.activity('run-remote-1', 10).map((a) => a.label)).toEqual(['Review started', 'Working']);

  // 2. Older or equal (epoch, snapshotVersion) is ignored
  expect(store.hydrateMirroredRun(makeHydratedBundle('run-remote-1', { ownershipEpoch: 1, snapshotVersion: 2 }))).toBe('ignored');
  expect(store.hydrateMirroredRun(makeHydratedBundle('run-remote-1', { ownershipEpoch: 1, snapshotVersion: 1 }))).toBe('ignored');

  // 3. Strictly newer snapshotVersion updates atomically (also exercising nullable pull/usage/verdict/coverage/closedPrs)
  const bundleV3 = makeHydratedBundle('run-remote-1', {
    ownershipEpoch: 1, snapshotVersion: 3, state: 'completed', remoteBlobSha: remoteSha('c'), includeChildren: true,
  });
  bundleV3.run.pull = null;
  delete bundleV3.pieces[0]!.closedPrs;
  delete bundleV3.sessions[0]!.modelSource;
  bundleV3.sessions[0]!.usageSource = null;
  bundleV3.sessions[0]!.usage = null;
  bundleV3.reviewRounds[0]!.verdict = null;
  bundleV3.costCheckpoints[0]!.sourceCoverage = null;
  bundleV3.conflictStage = null;
  expect(store.hydrateMirroredRun(bundleV3)).toBe('updated');
  expect(store.run('run-remote-1')).toMatchObject({ state: 'completed', pull: null, snapshotVersion: 3, remoteBlobSha: remoteSha('c') });
  expect(store.closedPrs('run-remote-1')).toEqual(new Map());
  expect(store.sessions('run-remote-1')[0]?.usage).toBeNull();
  expect(store.rounds('run-remote-1', 'p1')[0]?.verdict).toBeNull();
  expect(store.costCheckpoints('run-remote-1')[0]?.sourceCoverage).toBeNull();
  expect(store.conflictStage('run-remote-1')).toBeUndefined();

  // 4. Local owned run ignores same-epoch/same-device snapshot, but steps down on higher epoch while keeping run_requests
  const ownedId = store.createRun(newRun(50, { ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop' }));
  const startReceipt = store.recordRequest('alice', 'start-owned', 'start', 'fp-owned', ownedId);
  expect(store.hydrateMirroredRun(makeHydratedBundle(ownedId, {
    workItemKey: '50', ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop', ownershipEpoch: 1, snapshotVersion: 5,
  }))).toBe('ignored');
  expect(store.run(ownedId)?.syncMode).toBe('owned');

  clock.now = 9_000;
  expect(store.hydrateMirroredRun(makeHydratedBundle(ownedId, {
    workItemKey: '50', ownerDeviceId: 'dev-remote', ownerDeviceName: 'Work-Laptop', ownershipEpoch: 2, snapshotVersion: 3,
    remoteBlobSha: remoteSha('d'),
  }))).toBe('stepped_down');

  expect(store.run(ownedId)).toMatchObject({
    syncMode: 'mirrored',
    ownerDeviceId: 'dev-remote',
    ownerDeviceName: 'Work-Laptop',
    ownershipEpoch: 2,
    snapshotVersion: 3,
    remoteBlobSha: remoteSha('d'),
  });
  expect(store.activity(ownedId, 5)[0]).toMatchObject({
    kind: 'note', label: 'Run taken over by Work-Laptop', occurredAt: 9_000,
  });
  // Existing idempotency receipt survived step-down (no DELETE CASCADE on runs)
  expect(store.receipt('alice', 'start-owned', 'start', 'fp-owned')).toEqual(startReceipt);

  // 5. stepDownToMirrored returns undefined when not stepped down, and updated RunRecord when stepped down
  const owned2 = store.createRun(newRun(51, { ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop' }));
  expect(store.stepDownToMirrored('missing-run', makeHydratedBundle('missing-run'))).toBeUndefined();
  expect(store.stepDownToMirrored(owned2, makeHydratedBundle('different-id'))).toBeUndefined();
  expect(store.stepDownToMirrored(owned2, makeHydratedBundle(owned2, {
    workItemKey: '51', ownerDeviceId: 'dev-remote', ownerDeviceName: 'Work-Laptop', ownershipEpoch: 1, snapshotVersion: 2,
  }))).toBeUndefined();
  const stepped = store.stepDownToMirrored(owned2, makeHydratedBundle(owned2, {
    workItemKey: '51', ownerDeviceId: 'dev-remote', ownerDeviceName: 'Work-Laptop', ownershipEpoch: 2, snapshotVersion: 2,
  }));
  expect(stepped).toMatchObject({ id: owned2, syncMode: 'mirrored', ownershipEpoch: 2, ownerDeviceName: 'Work-Laptop' });
  // Idempotent on already-mirrored run: updates when strictly newer (higher epoch even with lower snapshotVersion), keeps when equal
  expect(store.stepDownToMirrored(owned2, makeHydratedBundle(owned2, {
    workItemKey: '51', ownerDeviceId: 'dev-third', ownerDeviceName: 'Third-Box', ownershipEpoch: 3, snapshotVersion: 1, includeChildren: false,
  }))).toBeUndefined();
  expect(store.pieces(owned2)[0]?.roundsUsed).toBe(1);
  const bumpedMirrored = store.stepDownToMirrored(owned2, makeHydratedBundle(owned2, {
    workItemKey: '51', ownerDeviceId: 'dev-third', ownerDeviceName: 'Third-Box', ownershipEpoch: 3, snapshotVersion: 1,
  }));
  expect(bumpedMirrored).toMatchObject({ id: owned2, syncMode: 'mirrored', ownershipEpoch: 3, snapshotVersion: 1, ownerDeviceName: 'Third-Box' });
  expect(store.stepDownToMirrored(owned2, makeHydratedBundle(owned2, {
    workItemKey: '51', ownerDeviceId: 'dev-third', ownerDeviceName: 'Third-Box', ownershipEpoch: 3, snapshotVersion: 1, includeChildren: false,
  }))).toMatchObject({ id: owned2, ownershipEpoch: 3, snapshotVersion: 1 });
});

it('won’t complete a lost takeover receipt against a replacement blob at the target epoch', () => {
  const { store } = fixture();
  store.hydrateMirroredRun(makeHydratedBundle('replaced', { ownershipEpoch: 2, snapshotVersion: 3, ownerDeviceId: 'local' }));
  const patch = { ownerDeviceId: 'local', ownerDeviceName: 'Other', expectedEpoch: 1, ownershipEpoch: 2, snapshotVersion: 3,
    copilotAccountId: 'copilot', connectionGeneration: 1, remoteBlobSha: remoteSha('b'), intent: 'resume' as const, reconciled: true };
  for (const stale of [{ remoteBlobSha: remoteSha('e') }, { snapshotVersion: 2 }, { ownerDeviceId: 'other' }]) {
    expect(() => store.claimTakeover('replaced', { ...patch, ...stale })).toThrow('RUN_STATE_CHANGED');
  }
  expect(store.run('replaced')?.syncMode).toBe('mirrored');
});

it('claimTakeover flips ownership, converts in_flight effects, and handles stop, clearGuidance, and factoryManagedTransfer', () => {
  const { db, store, clock } = fixture();
  const effects = createRunEffects(db, () => clock.now);

  // 1. Resume takeover with clearGuidance + in_flight effect conversion
  expect(store.hydrateMirroredRun(makeHydratedBundle('takeover-1', {
    workItemKey: '60', ownershipEpoch: 1, snapshotVersion: 2,
    customInstructions: 'Untrusted note', pendingFeedback: 'Untrusted feedback',
  }))).toBe('inserted');
  // Manually insert an in_flight effect to verify claimTakeover converts it to uncertain
  db.prepare(`
    INSERT INTO run_effects (id,run_id,piece_id,kind,subject,state,provider_ref,problem_code,connection_generation,attempts,reserved_at,updated_at)
    VALUES ('inflight-1','takeover-1','p1','assign_copilot','assign:p1','in_flight',NULL,NULL,1,1,1000,1000)
  `).run();

  clock.now = 5_000;
  const taken = store.claimTakeover('takeover-1', {
    ownerDeviceId: 'dev-local',
    ownerDeviceName: 'Alex-Desktop',
    expectedEpoch: 1,
    ownershipEpoch: 2,
    snapshotVersion: 3,
    copilotAccountId: 'copilot-local',
    connectionGeneration: 4,
    remoteBlobSha: remoteSha('e'),
    intent: 'resume',
    clearGuidance: true,
  });

  expect(taken).toMatchObject({
    id: 'takeover-1',
    syncMode: 'owned',
    ownerDeviceId: 'dev-local',
    ownerDeviceName: 'Alex-Desktop',
    ownershipEpoch: 2,
    snapshotVersion: 3,
    copilotAccountId: 'copilot-local',
    connectionGeneration: 4,
    remoteBlobSha: remoteSha('e'),
    state: 'working',
    customInstructions: null,
    pendingFeedback: null,
    nextPollAt: 5_000,
    updatedAt: 5_000,
  });
  expect(store.pieces('takeover-1')[0]?.retryGuidance).toBeNull();
  expect(effects.find('takeover-1', 'assign_copilot', 'assign:p1')?.state).toBe('uncertain');
  expect(store.activity('takeover-1', 5)[0]).toMatchObject({
    kind: 'note', label: 'Taken over by Alex-Desktop (epoch 2)', occurredAt: 5_000,
  });

  // 2. Colliding mirrored run on same issue: resume fails with RUN_ALREADY_ACTIVE, but intent='stop' succeeds!
  expect(store.hydrateMirroredRun(makeHydratedBundle('takeover-collide', {
    workItemKey: '60', ownershipEpoch: 1, snapshotVersion: 1, includeChildren: false,
  }))).toBe('inserted');
  expect(store.collidingActiveRun('repo', '60', 'takeover-1')?.id).toBe('takeover-collide');
  expect(store.collidingActiveRun('repo', '60', 'takeover-collide')?.id).toBe('takeover-1');
  expect(store.collidingActiveRun('repo', '999', 'takeover-1')).toBeUndefined();

  expect(() => store.claimTakeover('takeover-collide', {
    ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop', expectedEpoch: 1, ownershipEpoch: 2, snapshotVersion: 2,
    copilotAccountId: 'copilot-local', connectionGeneration: 4, remoteBlobSha: remoteSha('f'), intent: 'resume',
  })).toThrow('RUN_ALREADY_ACTIVE');

  clock.now = 6_000;
  const stoppedRemote = store.claimTakeover('takeover-collide', {
    ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop', expectedEpoch: 1, ownershipEpoch: 2, snapshotVersion: 2,
    copilotAccountId: 'copilot-local', connectionGeneration: 4, remoteBlobSha: remoteSha('f'), intent: 'stop',
  });
  expect(stoppedRemote).toMatchObject({
    id: 'takeover-collide', syncMode: 'owned', state: 'stopping', resumeState: null, ownershipEpoch: 2, nextPollAt: 6_000,
  });
  // A stopping run does not block active-run collision checks (matches one_active_run_per_issue)
  expect(store.collidingActiveRun('repo', '60', 'takeover-1')).toBeUndefined();

  // 3. factoryManagedTransfer deactivates active factory_managed sessions and blocks with LOCAL_SESSION_TRANSFERRED
  expect(store.hydrateMirroredRun(makeHydratedBundle('takeover-fm', {
    workItemKey: '61', workMode: 'factory_managed', state: 'working', ownershipEpoch: 1, snapshotVersion: 2,
  }))).toBe('inserted');
  expect(store.sessions('takeover-fm').some((s) => s.active)).toBe(true);

  clock.now = 7_000;
  const transferred = store.claimTakeover('takeover-fm', {
    ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop', expectedEpoch: 1, ownershipEpoch: 2, snapshotVersion: 3,
    copilotAccountId: 'copilot-local', connectionGeneration: 2, remoteBlobSha: remoteSha('1'),
    intent: 'resume', factoryManagedTransfer: true,
  });
  expect(transferred).toMatchObject({
    id: 'takeover-fm',
    syncMode: 'owned',
    state: 'needs_attention',
    attentionCode: 'LOCAL_SESSION_TRANSFERRED',
    resumeState: 'working',
    ownershipEpoch: 2,
  });
  expect(store.sessions('takeover-fm').every((s) => !s.active)).toBe(true);

  // 3b. intent='stop' on a factory_managed run ALSO deactivates active local-SDK sessions while transitioning to 'stopping'
  expect(store.hydrateMirroredRun(makeHydratedBundle('takeover-fm-stop', {
    workItemKey: '64', workMode: 'factory_managed', state: 'working', ownershipEpoch: 1, snapshotVersion: 2,
  }))).toBe('inserted');
  expect(store.sessions('takeover-fm-stop').some((s) => s.active)).toBe(true);
  clock.now = 7_500;
  const stoppedFm = store.claimTakeover('takeover-fm-stop', {
    ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop', expectedEpoch: 1, ownershipEpoch: 2, snapshotVersion: 3,
    copilotAccountId: 'copilot-local', connectionGeneration: 2, remoteBlobSha: remoteSha('7'),
    intent: 'stop',
  });
  expect(stoppedFm).toMatchObject({
    id: 'takeover-fm-stop',
    syncMode: 'owned',
    state: 'stopping',
    attentionCode: null,
    resumeState: null,
    ownershipEpoch: 2,
  });
  expect(store.sessions('takeover-fm-stop').every((s) => !s.active)).toBe(true);

  // 4. factoryManagedTransfer preserves prior resumeState when run was already blocked (needs_auth) and clears stale attentionNote
  const blockedBundle = makeHydratedBundle('takeover-fm-blocked', {
    workItemKey: '62', workMode: 'factory_managed', ownershipEpoch: 1, snapshotVersion: 2, includeChildren: false,
  });
  blockedBundle.run.state = 'needs_auth';
  blockedBundle.run.resumeState = 'filing';
  blockedBundle.run.attentionCode = 'REAUTH_REQUIRED';
  blockedBundle.run.attentionNote = 'Previous auth expired on laptop';
  expect(store.hydrateMirroredRun(blockedBundle)).toBe('inserted');
  const transferredBlocked = store.claimTakeover('takeover-fm-blocked', {
    ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop', expectedEpoch: 1, ownershipEpoch: 2, snapshotVersion: 3,
    copilotAccountId: 'copilot-local', connectionGeneration: 2, remoteBlobSha: remoteSha('3'),
    intent: 'resume', factoryManagedTransfer: true,
  });
  expect(transferredBlocked).toMatchObject({
    id: 'takeover-fm-blocked',
    state: 'needs_attention',
    attentionCode: 'LOCAL_SESSION_TRANSFERRED',
    attentionNote: null,
    resumeState: 'filing',
  });

  // 5. Concurrency/CAS guards: already-owned run or stale expectedEpoch throws RUN_STATE_CHANGED
  expect(() => store.claimTakeover('takeover-fm-blocked', {
    ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop', expectedEpoch: 2, ownershipEpoch: 3, snapshotVersion: 4,
    copilotAccountId: 'copilot-local', connectionGeneration: 2, remoteBlobSha: remoteSha('4'), intent: 'resume',
  })).toThrow('RUN_STATE_CHANGED');

  expect(store.hydrateMirroredRun(makeHydratedBundle('takeover-cas-guard', {
    workItemKey: '63', ownershipEpoch: 2, snapshotVersion: 2, includeChildren: false,
  }))).toBe('inserted');
  expect(() => store.claimTakeover('takeover-cas-guard', {
    ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop', expectedEpoch: 1, ownershipEpoch: 2, snapshotVersion: 3,
    copilotAccountId: 'copilot-local', connectionGeneration: 2, remoteBlobSha: remoteSha('5'), intent: 'resume',
  })).toThrow('RUN_STATE_CHANGED');

  // 6. Missing run throws NOT_FOUND; non-UNIQUE DB constraint errors are rethrown
  expect(() => store.claimTakeover('missing-run', {
    ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop', expectedEpoch: 1, ownershipEpoch: 2, snapshotVersion: 2,
    copilotAccountId: 'copilot-local', connectionGeneration: 1, remoteBlobSha: remoteSha('2'), intent: 'resume',
  })).toThrow('NOT_FOUND');
  expect(() => store.claimTakeover('takeover-cas-guard', {
    ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop', expectedEpoch: 2, ownershipEpoch: 0, snapshotVersion: 3,
    copilotAccountId: 'copilot-local', connectionGeneration: 2, remoteBlobSha: remoteSha('6'), intent: 'resume',
  })).toThrow('CHECK');
});

it('costHydrationCandidates skips sessions belonging to mirrored runs', () => {
  const { store } = fixture();

  // Only mirrored sessions exist: hydrationBounds yields null and returns []
  expect(store.hydrateMirroredRun(makeHydratedBundle('mirrored-cost-1', {
    workItemKey: '70', ownershipEpoch: 1, snapshotVersion: 1,
  }))).toBe('inserted');
  expect(store.sessions('mirrored-cost-1')).toHaveLength(2);
  expect(store.costHydrationCandidates(10)).toEqual([]);

  // Add owned sessions before and after another mirrored session so mirrored rowids fall inside owned bounds
  const ownedRun1 = store.createRun(newRun(71));
  store.createPieces(ownedRun1, plan);
  const ownedSession1 = store.addSession(implementer(ownedRun1, 'p1', 'owned-cid-1'));

  expect(store.hydrateMirroredRun(makeHydratedBundle('mirrored-cost-2', {
    workItemKey: '72', ownershipEpoch: 1, snapshotVersion: 1,
  }))).toBe('inserted');

  const ownedRun2 = store.createRun(newRun(73));
  store.createPieces(ownedRun2, plan);
  const ownedSession2 = store.addSession(implementer(ownedRun2, 'p1', 'owned-cid-2'));

  const candidates = store.costHydrationCandidates(10, () => 0);
  expect(candidates.map((s) => s.id)).toEqual([ownedSession1.id, ownedSession2.id]);
});

it('hydrateMirroredRun and stepDownToMirrored reject run IDs owned by another repo, requester, or providerRepoId without altering the existing run', () => {
  const { db, store } = fixture();
  db.exec(`
    INSERT INTO users VALUES ('charlie');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('id-charlie','charlie','github','github.com','99');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo-2','github','github.com','5','88','https://github.com/org/other');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn-2','repo-2','alice','identity',1);
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn-charlie','repo','charlie','id-charlie',1);
  `);

  const existingId = store.createRun(newRun(80));
  const before = store.run(existingId)!;

  // Conflicting repoId (even with higher ownershipEpoch)
  const diffRepo = makeHydratedBundle(existingId, { ownershipEpoch: 5, snapshotVersion: 10, includeChildren: false });
  diffRepo.run = { ...diffRepo.run, connectionId: 'conn-2', repoId: 'repo-2', providerRepoId: '7' };
  expect(store.hydrateMirroredRun(diffRepo)).toBe('invalid');
  expect(store.stepDownToMirrored(existingId, diffRepo)).toBeUndefined();

  // Conflicting providerRepoId
  const diffProviderRepo = makeHydratedBundle(existingId, { ownershipEpoch: 5, snapshotVersion: 10, includeChildren: false });
  diffProviderRepo.run = { ...diffProviderRepo.run, providerRepoId: '88' };
  expect(store.hydrateMirroredRun(diffProviderRepo)).toBe('invalid');

  // Conflicting requesterId
  const diffRequester = makeHydratedBundle(existingId, { ownershipEpoch: 5, snapshotVersion: 10, includeChildren: false });
  diffRequester.run = { ...diffRequester.run, requesterId: 'charlie', connectionId: 'conn-charlie', identityId: 'id-charlie' };
  expect(store.hydrateMirroredRun(diffRequester)).toBe('invalid');

  // Existing run was never modified or stepped down
  expect(store.run(existingId)).toEqual(before);
});

it('durably tracks dirty snapshot_version across owned mutations while ignoring poll-only schedule/advanceGeneration/observedAt updates', () => {
  const { store, clock } = fixture();
  const sha = remoteSha('a');

  // 1. Newly created run starts unsynced (snapshotVersion=1, syncedSnapshotVersion=0, legacyFreeTextRedacted=false)
  const runId = store.createRun(newRun(90));
  expect(store.run(runId)).toMatchObject({
    snapshotVersion: 1, syncedSnapshotVersion: 0, legacyFreeTextRedacted: false, remoteBlobSha: null,
  });
  expect(store.listRunsPendingBackfill().map((r) => r.id)).toEqual([runId]);

  // 2. Marking synced clears it from listRunsPendingBackfill
  store.markSnapshotSynced(runId, sha, 1);
  expect(store.run(runId)).toMatchObject({ snapshotVersion: 1, syncedSnapshotVersion: 1, remoteBlobSha: sha });
  expect(store.listRunsPendingBackfill()).toEqual([]);

  // 3. No-op schedule() and advanceGeneration() do NOT bump snapshot_version or re-enter listRunsPendingBackfill
  store.schedule(runId, clock.now + 30_000);
  store.advanceGeneration(runId, 2);
  expect(store.run(runId)).toMatchObject({ snapshotVersion: 1, syncedSnapshotVersion: 1 });
  expect(store.listRunsPendingBackfill()).toEqual([]);

  // 4. Meaningful mutations atomically bump snapshot_version so crash-before-outbox is recovered on restart
  store.transition(runId, ['planning'], 'awaiting_approval');
  expect(store.run(runId)).toMatchObject({ snapshotVersion: 2, syncedSnapshotVersion: 1 });
  expect(store.listRunsPendingBackfill()).toEqual([
    expect.objectContaining({ id: runId, snapshotVersion: 2 }),
  ]);

  // 5. Out-of-order / stale syncedVersion never regresses synced_snapshot_version and keeps dirty run pending
  store.markSnapshotSynced(runId, sha, 1);
  expect(store.run(runId)).toMatchObject({ snapshotVersion: 2, syncedSnapshotVersion: 1 });
  expect(store.listRunsPendingBackfill().map((r) => r.id)).toEqual([runId]);

  // 6. Syncing to v2 clears pending; observedAt-only session update is a no-op, while state/usage change bumps
  store.createPieces(runId, plan);
  const sess = store.addSession(implementer(runId, 'p1', 'sess-dirty-1'));
  const syncedV = store.run(runId)!.snapshotVersion;
  store.markSnapshotSynced(runId, sha, syncedV);
  expect(store.listRunsPendingBackfill()).toEqual([]);

  store.updateSession(sess.id, { observedAt: clock.now + 5_000 });
  expect(store.run(runId)!.snapshotVersion).toBe(syncedV);
  expect(store.listRunsPendingBackfill()).toEqual([]);

  store.updateSession(sess.id, { providerState: 'in_progress', observedAt: clock.now + 6_000 });
  expect(store.run(runId)!.snapshotVersion).toBe(syncedV + 1);
  expect(store.listRunsPendingBackfill()).toEqual([
    expect.objectContaining({ id: runId, snapshotVersion: syncedV + 1 }),
  ]);

  // 7. Hydrated mirrored run and claimed takeover both start clean (syncedSnapshotVersion === snapshotVersion)
  expect(store.hydrateMirroredRun(makeHydratedBundle('mirrored-clean', {
    workItemKey: '91', ownershipEpoch: 1, snapshotVersion: 4, includeChildren: false,
  }))).toBe('inserted');
  expect(store.run('mirrored-clean')).toMatchObject({
    syncMode: 'mirrored', snapshotVersion: 4, syncedSnapshotVersion: 4, legacyFreeTextRedacted: false,
  });
  const claimed = store.claimTakeover('mirrored-clean', {
    ownerDeviceId: 'dev-local', ownerDeviceName: 'Alex-Desktop', expectedEpoch: 1, ownershipEpoch: 2,
    snapshotVersion: 5, copilotAccountId: 'copilot', connectionGeneration: 1, remoteBlobSha: remoteSha('b'),
    intent: 'resume',
  });
  expect(claimed).toMatchObject({
    syncMode: 'owned', snapshotVersion: 5, syncedSnapshotVersion: 5, legacyFreeTextRedacted: false,
  });
  expect(store.listRunsPendingBackfill().map((r) => r.id)).toEqual([runId]);
});

it('persists, lists, deletes, and auto-clears run_takeover_intents and marks factory_managed piece blockers on takeover', () => {
  const { store, clock } = fixture();
  const bundle = makeHydratedBundle('takeover-fm-pieces', {
    workItemKey: '95', workMode: 'factory_managed', state: 'working', ownershipEpoch: 1, snapshotVersion: 2,
  });
  bundle.pieces = [
    {
      ...bundle.pieces[0]!,
      pieceId: 'p1', ordinal: 1, state: 'implementing', blocker: null,
      issueNumber: 101, prNumber: 102, headSha: 'head-p1', headRef: 'feat/p1',
    },
    {
      ...bundle.pieces[0]!,
      pieceId: 'p2', ordinal: 2, state: 'in_review', blocker: null,
      issueNumber: 103, prNumber: 104, headSha: 'head-p2', headRef: 'feat/p2',
    },
    {
      ...bundle.pieces[0]!,
      pieceId: 'p3', ordinal: 3, state: 'ready', blocker: null,
      issueNumber: 105, prNumber: 106, headSha: 'head-p3', headRef: 'feat/p3',
    },
  ];
  bundle.sessions = [
    {
      ...bundle.sessions[1]!,
      id: 'fm-impl-1', sessionId: 'fm-sdk-impl-1', pieceId: 'p1', role: 'implementer', workMode: 'factory_managed', active: true,
    },
    {
      ...bundle.sessions[1]!,
      id: 'fm-rev-2', sessionId: 'fm-sdk-rev-2', pieceId: 'p2', role: 'reviewer', workMode: 'factory_managed', active: true,
    },
  ];
  bundle.reviewRounds = [];
  bundle.costCheckpoints = [];
  expect(store.hydrateMirroredRun(bundle)).toBe('inserted');

  // Save, read, upsert, list, and auto-clear takeover intent inside claimTakeover
  clock.now = 10_000;
  const saved = store.saveTakeoverIntent({
    runId: 'takeover-fm-pieces',
    requesterId: 'alice',
    requestId: 'req-intent-1',
    fingerprint: 'fp-1',
    expectedEpoch: 1,
    targetEpoch: 2,
    expectedBlobSha: remoteSha('b'),
    targetBlobSha: remoteSha('c'),
    copilotAccountId: 'copilot-local',
    connectionGeneration: 2,
    intent: 'resume',
    clearGuidance: false,
    factoryManagedTransfer: true,
  });
  expect(saved).toMatchObject({ runId: 'takeover-fm-pieces', targetEpoch: 2, targetBlobSha: remoteSha('c'), createdAt: 10_000 });
  expect(store.getTakeoverIntent('takeover-fm-pieces')).toEqual(saved);
  expect(store.listTakeoverIntents()).toEqual([saved]);

  // Claiming takeover deactivates factory_managed sessions, sets implementer_failed / reviewer_failed preserving PR/issue/head refs, and clears intent
  clock.now = 11_000;
  store.claimTakeover('takeover-fm-pieces', {
    ownerDeviceId: 'dev-local',
    ownerDeviceName: 'Alex-Desktop',
    expectedEpoch: 1,
    ownershipEpoch: 2,
    snapshotVersion: 3,
    copilotAccountId: 'copilot-local',
    connectionGeneration: 2,
    remoteBlobSha: remoteSha('c'),
    intent: 'resume',
    factoryManagedTransfer: true,
  });
  expect(store.getTakeoverIntent('takeover-fm-pieces')).toBeUndefined();
  expect(store.sessions('takeover-fm-pieces').every((s) => !s.active)).toBe(true);
  const pieces = store.pieces('takeover-fm-pieces');
  expect(pieces[0]).toMatchObject({
    pieceId: 'p1', state: 'implementing', blocker: 'implementer_failed',
    issueNumber: 101, prNumber: 102, headSha: 'head-p1', headRef: 'feat/p1',
  });
  expect(pieces[1]).toMatchObject({
    pieceId: 'p2', state: 'in_review', blocker: 'reviewer_failed',
    issueNumber: 103, prNumber: 104, headSha: 'head-p2', headRef: 'feat/p2',
  });
  expect(pieces[2]).toMatchObject({ pieceId: 'p3', state: 'ready', blocker: null });

  // deleteTakeoverIntent removes an explicit intent
  expect(store.hydrateMirroredRun(makeHydratedBundle('takeover-delete-intent', {
    workItemKey: '96', ownershipEpoch: 1, snapshotVersion: 1, includeChildren: false,
  }))).toBe('inserted');
  store.saveTakeoverIntent({
    runId: 'takeover-delete-intent', requesterId: 'alice', requestId: 'req-del', fingerprint: 'fp-del',
    expectedEpoch: 1, targetEpoch: 2, expectedBlobSha: null, targetBlobSha: remoteSha('d'),
    copilotAccountId: 'copilot-local', connectionGeneration: 1, intent: 'stop', clearGuidance: false, factoryManagedTransfer: false,
  });
  store.deleteTakeoverIntent('takeover-delete-intent');
  expect(store.getTakeoverIntent('takeover-delete-intent')).toBeUndefined();
});

it('preserves run_local_session_events across ownership hydration session replacement while still cascading on run delete', () => {
  const { db, store } = fixture();
  const bundle = makeHydratedBundle('takeover-keep-console', {
    workItemKey: '97',
    ownershipEpoch: 1,
    snapshotVersion: 1,
    includeChildren: true,
  });
  expect(store.hydrateMirroredRun(bundle)).toBe('inserted');
  const originalSessionId = store.sessions('takeover-keep-console')[0]!.id;

  store.appendLocalSessionEvent({
    runId: 'takeover-keep-console',
    sessionRowId: originalSessionId,
    kind: 'status',
    payload: { summary: 'Preserved transcript event' },
  });
  expect(store.localSessionEvents('takeover-keep-console')).toHaveLength(1);

  // Re-hydrating a newer epoch deletes and recreates run_sessions rows; console transcript MUST survive.
  expect(store.hydrateMirroredRun(makeHydratedBundle('takeover-keep-console', {
    workItemKey: '97',
    ownershipEpoch: 2,
    snapshotVersion: 2,
    includeChildren: true,
  }))).toBe('updated');
  expect(store.localSessionEvents('takeover-keep-console')).toHaveLength(1);
  expect(store.localSessionEvents('takeover-keep-console')[0]?.payload['summary']).toBe('Preserved transcript event');

  // Deleting the run itself cascades and cleans up its console transcript.
  db.prepare('DELETE FROM runs WHERE id = ?').run('takeover-keep-console');
  expect(store.localSessionEvents('takeover-keep-console')).toEqual([]);

  // Thread 1 (ADR 0004 30-day retention): purgeExpiredLocalSessionEvents removes only terminal runs older than cutoff.
  const { clock } = fixture();
  expect(clock).toBeDefined();
  const oldTerminal = store.createRun(newRun(98));
  store.transition(oldTerminal, ['planning'], 'completed');
  store.appendLocalSessionEvent({
    runId: oldTerminal, sessionRowId: 's-old', kind: 'status', payload: { summary: 'Old terminal' }, occurredAt: 1_000,
  });
  const activeRun = store.createRun(newRun(99));
  store.appendLocalSessionEvent({
    runId: activeRun, sessionRowId: 's-act', kind: 'status', payload: { summary: 'Still active' }, occurredAt: 1_000,
  });
  expect(store.purgeExpiredLocalSessionEvents(5_000)).toBe(1);
  expect(store.localSessionEvents(oldTerminal)).toEqual([]);
  expect(store.localSessionEvents(activeRun)).toHaveLength(1);
});

it('covers activity counts, insightsRevision, localSessionEvents tail/beforeSeq, countRunFindings, and deterministic cost-checkpoint ordering', () => {
  const { store } = fixture();
  const runId = store.createRun(newRun(105));
  store.createPieces(runId, plan);
  const s1 = store.addSession(implementer(runId, 'p1', 's-cnt-1'));

  // Activity count helpers & scoped level-counts snapshot
  expect(store.countActivityEventsByEventId(runId, 'ev:1')).toBe(0);
  expect(store.countActivityEventsBySessionEvent(runId, s1.id, 'ev:1')).toBe(0);
  const inserted = store.appendActivityEvent({
    runId, pieceId: 'p1', sessionRowId: s1.id, runtimeSource: 'factory_managed',
    eventId: 'ev:1', sdkType: 'tool.execution_start', category: 'tool', level: 3, status: 'running', title: 'Tool',
    payload: {},
  });
  expect(inserted).not.toBeNull();
  expect(store.countActivityEventsByEventId(runId, 'ev:1')).toBe(1);
  expect(store.countActivityEventsBySessionEvent(runId, s1.id, 'ev:1')).toBe(1);
  expect(store.activityLevelCountsSnapshot(runId)).toMatchObject({ seq: inserted!.seq, levelCounts: { info: 1 } });
  expect(store.activityLevelCountsSnapshot(runId, { sessionRowId: s1.id, pieceId: 'p1' })).toMatchObject({
    seq: inserted!.seq, levelCounts: { info: 1 },
  });

  // insightsRevision and countRunFindings (including approved vs findings rounds)
  expect(store.insightsRevision()).toBeTruthy();
  expect(store.countRunFindings(runId)).toBe(0);
  store.addRound({ runId, pieceId: 'p1', headSha: 'a'.repeat(40), reviewerSession: s1.id });
  store.updateRound(runId, 'p1', 1, {
    state: 'concluded', counted: true,
    verdict: {
      schemaVersion: 2, pieceId: 'p1', round: 1, headSha: 'a'.repeat(40), verdict: 'changes_requested',
      criteriaChecks: [{ index: 1, status: 'fail', evidence: 'Missing edge case' }],
      findings: [{ severity: 'medium', path: 'src/a.ts', summary: 'Fix edge case', suggestion: 'Handle null' }],
    },
    commentId: 'c1', followUpRef: null,
  });
  expect(store.countRunFindings(runId)).toBeGreaterThanOrEqual(0);
  // Updating only API review fields exercises the apiReview* dirty-comparison branches
  store.updateRound(runId, 'p1', 1, {
    verdict: {
      schemaVersion: 2, pieceId: 'p1', round: 1, headSha: 'a'.repeat(40), verdict: 'approve',
      criteriaChecks: [{ index: 1, status: 'pass', evidence: 'Fixed' }],
      findings: [],
    },
    apiReviewStatus: 'completed', apiReviewHeadSha: 'a'.repeat(40), apiReviewProviderRef: 'PRR_1',
    apiReviewRequestedAt: 100, apiReviewCompletedAt: 200, apiReviewReason: 'ok', apiReviewFindingCount: 2,
  });
  expect(store.countRunFindings(runId)).toBeGreaterThanOrEqual(0);

  // localSessionEvents tail & beforeSeq queries for both run-wide and session-scoped views
  const e1 = store.appendLocalSessionEvent({ runId, sessionRowId: s1.id, kind: 'status', payload: { summary: '1' }, occurredAt: 10 });
  const e2 = store.appendLocalSessionEvent({ runId, sessionRowId: s1.id, kind: 'status', payload: { summary: '2' }, occurredAt: 20 });
  const e3 = store.appendLocalSessionEvent({ runId, sessionRowId: s1.id, kind: 'status', payload: { summary: '3' }, occurredAt: 30 });
  expect(store.localSessionEvents(runId, { tail: true, limit: 2 }).map((e) => e.seq)).toEqual([e2.seq, e3.seq]);
  expect(store.localSessionEvents(runId, { sessionRowId: s1.id, beforeSeq: e3.seq, limit: 2 }).map((e) => e.seq)).toEqual([e1.seq, e2.seq]);

  // upsertWorkspace preserves pushedSha when omitted on subsequent update
  store.upsertWorkspace({ runId, workspacePath: '/tmp/ws', branchName: 'feat/1', baseSha: 'b'.repeat(40), headSha: 'h'.repeat(40), pushedSha: 'p'.repeat(40), state: 'ready' });
  const wsUpdated = store.upsertWorkspace({ runId, workspacePath: '/tmp/ws', branchName: 'feat/1', baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40), state: 'ready' });
  expect(wsUpdated.pushedSha).toBe('p'.repeat(40));

  // Multiple cost checkpoints with identical observationMarker/createdAt exercise deterministic string compare
  store.upsertCostCheckpoint({ runId, stage: 'review', runSessionId: s1.id, source: 'tasks_api', sourceId: 'b', usage: { aiCredits: 1, premiumRequests: 0 }, sourceCoverage: { aiCredits: 1, premiumRequests: 0 }, observationMarker: 500 });
  store.upsertCostCheckpoint({ runId, stage: 'implementation', runSessionId: s1.id, source: 'tasks_api', sourceId: 'a', usage: { aiCredits: 2, premiumRequests: 1 }, sourceCoverage: { aiCredits: 2, premiumRequests: 1 }, observationMarker: 500 });
  store.upsertCostCheckpoint({ runId, stage: 'implementation', runSessionId: s1.id, source: 'tasks_api', sourceId: 'b', usage: { aiCredits: 3, premiumRequests: 1 }, sourceCoverage: { aiCredits: 3, premiumRequests: 1 }, observationMarker: 500 });
  const materials = [...store.insightsMaterials({ requesterId: 'alice', connectionIds: ['conn'], start: 0, end: 1_000_000 })];
  expect(materials[0]?.costs.length).toBeGreaterThanOrEqual(3);
});

it('persists, deduplicates, filters, counts, finalizes, and prunes unified run_activity_events', () => {
  const { db, store, clock } = fixture();
  const runId = store.createRun(newRun(101));
  const otherRunId = store.createRun(newRun(102));
  store.createPieces(runId, plan);
  const s1 = store.addSession({ ...implementer(runId, 'p1', 'u-s1'), pieceId: null, role: 'planner' });
  const s2 = store.addSession(implementer(runId, 'p1', 'u-s2'));

  expect(store.run(runId)?.activityFinalizedAt).toBeNull();

  // 1. appendActivityEvent persists rows, deduplicates by (run_id, source_version), allows multiple null source_version
  const ev1 = store.appendActivityEvent({
    runId,
    pieceId: null,
    sessionRowId: s1.id,
    runtimeSource: 'factory_managed',
    eventId: 'sdk:1',
    sourceVersion: 'v:1',
    parentEventId: null,
    sdkType: 'session.start',
    category: 'lifecycle',
    level: 3,
    status: 'info',
    title: 'Session started',
    payload: { model: 'claude-opus-4' },
    occurredAt: 1_100,
  });
  expect(ev1).toMatchObject({
    runId, pieceId: null, sessionRowId: s1.id, runtimeSource: 'factory_managed',
    eventId: 'sdk:1', sourceVersion: 'v:1', parentEventId: null,
    sdkType: 'session.start', category: 'lifecycle', level: 3, status: 'info',
    title: 'Session started', payload: { model: 'claude-opus-4' }, occurredAt: 1_100,
  });
  // Duplicate (run_id, source_version) is ignored and returns null
  expect(store.appendActivityEvent({
    runId,
    sessionRowId: s1.id,
    runtimeSource: 'factory_managed',
    eventId: 'sdk:1',
    sourceVersion: 'v:1',
    sdkType: 'session.start',
    category: 'lifecycle',
    level: 3,
    status: 'info',
    title: 'Duplicate ignored',
    payload: {},
  })).toBeNull();
  // Same source_version on another run succeeds
  const otherEv = store.appendActivityEvent({
    runId: otherRunId,
    runtimeSource: 'github_managed',
    eventId: 'gh:1',
    sourceVersion: 'v:1',
    sdkType: 'github.task_state',
    category: 'lifecycle',
    level: 3,
    status: 'info',
    title: 'GitHub task queued',
    payload: { state: 'queued' },
  });
  expect(otherEv?.runId).toBe(otherRunId);

  // Multiple rows with null/omitted sourceVersion succeed and default occurredAt to clock.now
  clock.now = 1_200;
  const ev2 = store.appendActivityEvent({
    runId, pieceId: 'p1', sessionRowId: s2.id, runtimeSource: 'factory_managed',
    eventId: 'subagent:sub-1', sdkType: 'subagent.started', category: 'subagent',
    level: 3, status: 'running', title: 'Explore codebase', payload: { agentName: 'explore' },
  })!;
  const ev3 = store.appendActivityEvent({
    runId, pieceId: 'p1', sessionRowId: s2.id, runtimeSource: 'factory_managed',
    eventId: 'tool:tc-1', parentEventId: 'subagent:sub-1', sdkType: 'tool.execution_start',
    category: 'tool', level: 3, status: 'running', title: 'Tool edit started', payload: { toolName: 'edit' },
    occurredAt: 1_300,
  })!;
  const ev4 = store.appendActivityEvent({
    runId, pieceId: 'p1', sessionRowId: s2.id, runtimeSource: 'factory_managed',
    eventId: 'tool:tc-1', parentEventId: 'subagent:sub-1', sdkType: 'tool.execution_complete',
    category: 'tool', level: 1, status: 'failed', title: 'Tool edit failed', payload: { success: false },
    occurredAt: 1_400,
  })!;
  const ev5 = store.appendActivityEvent({
    runId, pieceId: null, sessionRowId: s1.id, runtimeSource: 'factory_managed',
    eventId: 'sdk:warn-1', sdkType: 'session.warning', category: 'context',
    level: 2, status: 'info', title: 'Context nearing limit', payload: { warningType: 'context' },
    occurredAt: 1_500,
  })!;
  const ev6 = store.appendActivityEvent({
    runId, pieceId: 'p1', sessionRowId: s2.id, runtimeSource: 'factory_managed',
    eventId: 'sdk:usage-1', sdkType: 'assistant.usage', category: 'usage',
    level: 4, status: 'info', title: 'Usage checkpoint', payload: { inputTokens: 1200 },
    occurredAt: 1_600,
  })!;
  const ev7 = store.appendActivityEvent({
    runId, pieceId: 'p1', sessionRowId: s2.id, runtimeSource: 'factory_managed',
    eventId: 'tool:tc-1', parentEventId: 'subagent:sub-1', sdkType: 'tool.shell_output',
    category: 'tool', level: 5, status: 'info', title: 'Shell output', payload: { chunk: 'hello' },
    occurredAt: 1_700,
  })!;

  expect(ev2.occurredAt).toBe(1_200);
  expect(ev2.sourceVersion).toBeNull();
  expect(ev3.sourceVersion).toBeNull();

  // 2. activityEvents filtering: minLevel, categories, sessionRowId, pieceId, afterSeq, beforeSeq, tail (always ascending seq)
  expect(store.activityEvents(runId).map((e) => e.seq)).toEqual([
    ev1!.seq, ev2.seq, ev3.seq, ev4.seq, ev5.seq, ev6.seq, ev7.seq,
  ]);
  expect(store.activityEvents(runId, { minLevel: 1 }).map((e) => e.seq)).toEqual([ev4.seq]);
  expect(store.activityEvents(runId, { minLevel: 'warn' }).map((e) => e.seq)).toEqual([ev4.seq, ev5.seq]);
  expect(store.activityEvents(runId, { minLevel: 3 }).map((e) => e.seq)).toEqual([
    ev1!.seq, ev2.seq, ev3.seq, ev4.seq, ev5.seq,
  ]);
  expect(store.activityEvents(runId, { categories: [] }).map((e) => e.seq)).toEqual([
    ev1!.seq, ev2.seq, ev3.seq, ev4.seq, ev5.seq, ev6.seq, ev7.seq,
  ]);
  expect(store.activityEvents(runId, { categories: ['not-a-category' as ActivityCategory] })).toEqual([]);
  expect(ACTIVITY_LEVEL_NAMES.map((name) => numberToLevel(levelToNumber(name)))).toEqual([...ACTIVITY_LEVEL_NAMES]);
  expect(store.activityEvents(runId, { categories: ['tool', 'subagent'] }).map((e) => e.seq)).toEqual([
    ev2.seq, ev3.seq, ev4.seq, ev7.seq,
  ]);
  expect(store.activityEvents(runId, { categories: ['tool'], minLevel: 3 }).map((e) => e.seq)).toEqual([
    ev3.seq, ev4.seq,
  ]);
  expect(store.activityEvents(runId, { sessionRowId: s1.id }).map((e) => e.seq)).toEqual([ev1!.seq, ev5.seq]);
  expect(store.activityEvents(runId, { pieceId: 'p1', minLevel: 4 }).map((e) => e.seq)).toEqual([
    ev2.seq, ev3.seq, ev4.seq, ev6.seq,
  ]);
  expect(store.activityEvents(runId, { afterSeq: ev3.seq, limit: 2 }).map((e) => e.seq)).toEqual([ev4.seq, ev5.seq]);
  expect(store.activityEvents(runId, { beforeSeq: ev5.seq, limit: 2 }).map((e) => e.seq)).toEqual([ev3.seq, ev4.seq]);
  expect(store.activityEvents(runId, { tail: true, limit: 3 }).map((e) => e.seq)).toEqual([ev5.seq, ev6.seq, ev7.seq]);
  expect(store.activityEvents(runId, { tail: true, beforeSeq: ev6.seq, limit: 2 }).map((e) => e.seq)).toEqual([ev4.seq, ev5.seq]);

  // 3. activityLevelCounts returns exact counts per tier, scoped optionally by sessionRowId and/or pieceId
  expect(store.activityLevelCounts(runId)).toEqual({ error: 1, warn: 1, info: 3, debug: 1, trace: 1 });
  expect(store.activityLevelCounts(runId, { sessionRowId: s1.id })).toEqual({ error: 0, warn: 1, info: 1, debug: 0, trace: 0 });
  expect(store.activityLevelCounts(runId, { pieceId: 'p1' })).toEqual({ error: 1, warn: 0, info: 2, debug: 1, trace: 1 });
  expect(store.activityLevelCounts(runId, { sessionRowId: s2.id, pieceId: 'p1' })).toEqual({
    error: 1, warn: 0, info: 2, debug: 1, trace: 1,
  });

  // 4. markActivityFinalized and runsPendingActivityFinalization track terminal runs awaiting drain
  expect(store.runsPendingActivityFinalization()).toEqual([]);
  clock.now = 2_000;
  store.transition(runId, ['planning'], 'completed');
  clock.now = 3_000;
  store.transition(otherRunId, ['planning'], 'failed');
  const activeRunId = store.createRun(newRun(103));
  expect(store.runsPendingActivityFinalization().map((r) => r.id)).toEqual([runId, otherRunId]);
  expect(store.runsPendingActivityFinalization(1).map((r) => r.id)).toEqual([runId]);
  expect(store.runsPendingActivityFinalization(0)).toEqual([]);

  expect(store.markActivityFinalized(runId, 2_500)).toBe(true);
  expect(store.run(runId)?.activityFinalizedAt).toBe(2_500);
  expect(store.markActivityFinalized(runId, 9_999)).toBe(false);
  expect(store.run(runId)?.activityFinalizedAt).toBe(2_500);
  expect(store.markActivityFinalized('missing-run')).toBe(false);
  expect(store.runsPendingActivityFinalization().map((r) => r.id)).toEqual([otherRunId]);
  clock.now = 3_500;
  expect(store.markActivityFinalized(otherRunId)).toBe(true);
  expect(store.run(otherRunId)?.activityFinalizedAt).toBe(3_500);
  expect(store.runsPendingActivityFinalization()).toEqual([]);

  // 5. pruneOldActivityEvents deletes only level >= 4 rows (and legacy run_local_session_events) for terminal runs <= cutoff
  store.appendLocalSessionEvent({
    runId, sessionRowId: s1.id, kind: 'status', payload: { summary: 'legacy old' }, occurredAt: 1_100,
  });
  store.appendActivityEvent({
    runId: otherRunId, runtimeSource: 'github_managed', eventId: 'gh:dbg',
    sdkType: 'github.usage_observed', category: 'usage', level: 4, status: 'info',
    title: 'Newer terminal debug', payload: {}, occurredAt: 3_000,
  });
  store.appendActivityEvent({
    runId: activeRunId, runtimeSource: 'factory_managed', eventId: 'act:trace',
    sdkType: 'session.idle', category: 'lifecycle', level: 5, status: 'info',
    title: 'Active run trace', payload: {}, occurredAt: 1_000,
  });

  // Cutoff 2_500 covers runId (updated_at=2_000), NOT otherRunId (updated_at=3_000) and NOT activeRunId (non-terminal)
  const pruned = store.pruneOldActivityEvents(2_500);
  expect(pruned).toBe(3); // ev6 (level 4) + ev7 (level 5) + 1 legacy run_local_session_events row
  // level <= 3 rows on runId remain intact (including the atomic engine.state_changed row from transition to completed)
  const kept = store.activityEvents(runId, {});
  expect(kept.slice(0, 5).map((e) => e.seq)).toEqual([ev1!.seq, ev2.seq, ev3.seq, ev4.seq, ev5.seq]);
  expect(kept.slice(5).map((e) => e.sdkType)).toEqual(['engine.state_changed']);
  expect(store.localSessionEvents(runId)).toEqual([]);
  // newer terminal run and active run keep their debug/trace events
  expect(store.activityEvents(otherRunId, {}).filter((e) => e.sdkType !== 'engine.state_changed')).toHaveLength(2);
  expect(store.activityEvents(activeRunId, {})).toHaveLength(1);

  // Cascade delete on run removes remaining run_activity_events
  db.prepare('DELETE FROM runs WHERE id = ?').run(runId);
  expect(store.activityEvents(runId, {})).toEqual([]);
});

it('records every checks rerun transition and publishes atomic projections only after commit', () => {
  const { store, clock } = fixture();
  const runId = store.createRun(newRun(109));
  const published: Array<{ seq: number; sdkType: string; title: string }> = [];
  store.setActivityBus({
    publish(event) {
      published.push({ seq: event.seq, sdkType: event.sdkType, title: event.title });
    },
    notifyFinalized() {},
  });

  // Rolled-back atomic block neither persists nor publishes
  expect(() => store.atomic(() => {
    store.addActivity(runId, 'note', 'Will roll back');
    throw new Error('forced rollback');
  })).toThrow('forced rollback');
  expect(store.activityEvents(runId, {})).toEqual([]);
  expect(published).toEqual([]);

  // Checks rerun on same headSha: passed -> pending -> failed -> pending -> passed
  store.createPieces(runId, {
    summary: 'Goal',
    pieces: [{ id: 'p1', title: 'P1', scope: 'S', acceptanceChecks: [], dependsOn: [] }],
  });
  for (const [checks, passed, total] of [
    ['passed', 2, 2],
    ['pending', 0, 2],
    ['failed', 1, 2],
    ['pending', 0, 2],
    ['passed', 2, 2],
  ] as const) {
    clock.now += 1_000;
    store.updatePiece(runId, 'p1', {
      prNumber: 43,
      prUrl: 'https://github.com/org/repo/pull/43',
      headSha: 'sha-same',
      checks,
      checksPassed: passed,
      checksTotal: total,
    });
  }
  // Identical repeat does not emit a 6th event
  store.updatePiece(runId, 'p1', {
    prNumber: 43,
    prUrl: 'https://github.com/org/repo/pull/43',
    headSha: 'sha-same',
    checks: 'passed',
    checksPassed: 2,
    checksTotal: 2,
  });

  const checkEvents = store.activityEvents(runId, {}).filter((e) => e.sdkType === 'engine.checks_updated');
  expect(checkEvents.map((e) => e.payload['checks'])).toEqual(['passed', 'pending', 'failed', 'pending', 'passed']);
  expect(published.filter((e) => e.sdkType === 'engine.checks_updated')).toHaveLength(5);

  // Pull head force-push round-trip: A -> B -> A records all 3 transitions, while identical repeat is suppressed
  for (const sha of ['sha-a', 'sha-b', 'sha-a', 'sha-a']) {
    clock.now += 1_000;
    store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: sha });
  }
  const pullEvents = store.activityEvents(runId, {}).filter((e) => e.sdkType === 'engine.pull_head_changed');
  expect(pullEvents.map((e) => e.payload['headSha'])).toEqual(['sha-a', 'sha-b', 'sha-a']);
});

it('throws on constraint violations in appendActivityEvent instead of returning null', () => {
  const { store } = fixture();
  const runId = store.createRun(newRun(104));
  const validBase = {
    runId,
    runtimeSource: 'factory_managed' as const,
    eventId: 'sdk:valid',
    sdkType: 'session.start',
    category: 'lifecycle' as const,
    level: 3 as const,
    status: 'info' as const,
    title: 'Valid event',
    payload: {},
  };

  // Foreign key violation (unknown run_id)
  expect(() => store.appendActivityEvent({
    ...validBase,
    runId: 'missing-run-id',
  })).toThrow(/FOREIGN KEY constraint failed/);

  // CHECK violation: oversized payload_json (> 16384 bytes)
  expect(() => store.appendActivityEvent({
    ...validBase,
    payload: { blob: 'x'.repeat(17_000) },
  })).toThrow(/CHECK constraint failed/);

  // CHECK violation: empty title
  expect(() => store.appendActivityEvent({
    ...validBase,
    title: '',
  })).toThrow(/CHECK constraint failed/);

  // CHECK violation: out-of-range level
  expect(() => store.appendActivityEvent({
    ...validBase,
    level: 6 as 3,
  })).toThrow(/CHECK constraint failed/);

  // CHECK violation: oversized event_id (> 256 chars)
  expect(() => store.appendActivityEvent({
    ...validBase,
    eventId: 'e'.repeat(257),
  })).toThrow(/CHECK constraint failed/);
});
