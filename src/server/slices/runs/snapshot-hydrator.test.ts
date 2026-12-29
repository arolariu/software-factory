import { createHash } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { RunBranchSnapshot } from '../../../shared/slices/artifacts/branch-metadata.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from './store/run-effects.js';
import { createRunStore, type NewRun } from './store/store.js';
import { createActivityEventBus, type ActivityStreamMessage } from './activity/bus.js';
import { createActivityIngest } from './activity/ingest.js';
import type { RunConnection } from './capabilities.js';
import { planV2Example } from './instructions/plan-v2.js';
import { upgradePlan } from './legacy-upgrade.js';
import { compactRunBranchSnapshot } from './snapshot-codec.js';
import { hydrateRunSnapshot, type HydratorConnection } from './snapshot-hydrator.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks();
});

const connection: RunConnection = {
  id: 'conn-local',
  repoId: 'repo-local',
  generation: 3,
  grantId: 'grant-local',
  provider: 'github',
  repositoryId: '777',
  scope: '5',
  target: { host: 'github.com', scope: 'org', project: null, name: 'repo' },
  identityId: 'identity-local',
};

const shaOf = (text: string) => createHash('sha1').update(text).digest('hex');
const snapshotSha = (snapshot: RunBranchSnapshot) => shaOf(JSON.stringify(snapshot));

function fixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity-local','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo-local','github','github.com','5','777','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,generation,connected_at)
      VALUES ('conn-local','repo-local','alice','identity-local',3,1);
  `);
  const clock = { now: 1_700_000_000_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  return { db, clock, store, effects };
}

function makeSnapshot(overrides: Partial<RunBranchSnapshot> = {}): RunBranchSnapshot {
  const base: RunBranchSnapshot = {
    schemaVersion: 1,
    kind: 'software-factory-run',
    runId: 'run-remote-1',
    provider: 'github',
    repository: {
      repositoryId: '777',
      owner: 'org',
      name: 'repo',
      defaultBranch: 'main',
    },
    ownership: {
      deviceId: 'device-remote-b',
      deviceName: 'MacBook-Pro',
      epoch: 2,
      claimedAt: '2026-12-10T10:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:05:00.000Z',
    },
    snapshotVersion: 4,
    updatedAt: '2026-12-10T10:05:00.000Z',
    createdAt: '2026-12-10T10:00:00.000Z',
    requester: { login: 'alice', githubId: '14' },
    workItem: {
      key: '42',
      parentIssueNumber: 42,
      title: 'Fix @copilot pagination <!-- forged -->',
      issueUrl: 'https://github.com/org/repo/issues/42',
    },
    config: {
      workMode: 'github_managed',
      customInstructions: 'Follow @copilot rules <!-- hidden -->',
      planner: { model: 'claude-sonnet-5', reasoningEffort: 'medium' },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state: 'working',
      resumeState: null,
      attentionCode: null,
      attentionNote: 'Check @alice note <!-- x -->',
      pendingFeedback: 'Ping @bob <!-- fb -->',
      planCorrectionUsed: false,
      pull: {
        number: 84,
        url: 'https://github.com/org/repo/pull/84',
        headSha: 'a'.repeat(40),
        draft: true,
      },
    },
    revisions: [
      {
        revision: 1,
        plan: {
          schemaVersion: 2,
          issueNumber: 42,
          summary: 'Plan summary mentioning @copilot',
          pieces: [
            {
              id: 'p1',
              title: 'Cursor codec',
              scope: 'Implement codec for @team',
              acceptanceChecks: ['Verify @check passes'],
              dependsOn: [],
            },
          ],
        },
        headSha: 'b'.repeat(40),
        outsideFiles: 0,
        decision: 'request_changes',
        feedback: 'Please fix @reviewer <!-- note -->',
        decidedAt: '2026-12-10T10:02:00.000Z',
        createdAt: '2026-12-10T10:01:00.000Z',
      },
      {
        revision: 2,
        plan: {
          schemaVersion: 2,
          issueNumber: 42,
          summary: 'Revised plan',
          pieces: [
            {
              id: 'p1',
              title: 'Cursor codec',
              scope: 'Implement codec',
              acceptanceChecks: ['All tests pass'],
              dependsOn: [],
            },
          ],
        },
        headSha: 'c'.repeat(40),
        outsideFiles: 0,
        decision: 'approve',
        feedback: null,
        decidedAt: '2026-12-10T10:03:00.000Z',
        createdAt: '2026-12-10T10:02:30.000Z',
      },
    ],
    pieces: [
      {
        pieceId: 'p1',
        ordinal: 1,
        title: 'Piece @copilot title',
        scope: 'Piece scope <!-- comment -->',
        acceptanceChecks: ['Check @org passes'],
        dependsOn: [],
        state: 'in_review',
        blocker: null,
        issueNumber: 57,
        issueId: 'I_57',
        issueUrl: 'https://github.com/org/repo/issues/57',
        prNumber: 84,
        prUrl: 'https://github.com/org/repo/pull/84',
        headSha: 'a'.repeat(40),
        headRef: 'copilot/p1',
        roundsUsed: 1,
        openFindings: 1,
        checks: 'passed',
        checksPassed: 4,
        checksTotal: 4,
        checksWaitStartedAt: null,
        assignedAt: '2026-12-10T10:03:30.000Z',
        attempts: 1,
        retryGuidance: 'Retry with @copilot care <!-- c -->',
        closedPrs: [{ number: 80, url: 'https://github.com/org/repo/pull/80' }],
        updatedAt: '2026-12-10T10:05:00.000Z',
      },
    ],
    sessions: [
      {
        id: 'sess-planner',
        pieceId: null,
        role: 'planner',
        workMode: 'github_managed',
        model: 'claude-sonnet-5',
        modelSource: 'configured',
        reasoningEffort: 'medium',
        sessionId: 'task-planner-1',
        sessionUrl: 'https://github.com/org/repo/copilot/tasks/task-planner-1',
        headSha: 'b'.repeat(40),
        pendingTurnId: null,
        providerState: 'completed',
        observedAt: '2026-12-10T10:02:00.000Z',
        readMarker: null,
        turnEndedAt: '2026-12-10T10:02:00.000Z',
        active: false,
        usageSource: 'tasks_api',
        usage: { aiCredits: 2.5, premiumRequests: 1 },
        createdAt: '2026-12-10T10:00:10.000Z',
        updatedAt: '2026-12-10T10:02:00.000Z',
      },
      {
        id: 'sess-reviewer',
        pieceId: 'p1',
        role: 'reviewer',
        workMode: 'github_managed',
        model: 'auto',
        modelSource: 'provider',
        reasoningEffort: null,
        sessionId: 'task-rev-1',
        sessionUrl: 'https://github.com/org/repo/copilot/tasks/task-rev-1',
        headSha: 'a'.repeat(40),
        pendingTurnId: null,
        providerState: 'completed',
        observedAt: '2026-12-10T10:04:30.000Z',
        readMarker: null,
        turnEndedAt: '2026-12-10T10:04:30.000Z',
        active: false,
        usageSource: 'tasks_api',
        usage: { aiCredits: 1.5, premiumRequests: 1 },
        createdAt: '2026-12-10T10:03:40.000Z',
        updatedAt: '2026-12-10T10:04:30.000Z',
      },
    ],
    reviewRounds: [
      {
        pieceId: 'p1',
        attempt: 1,
        headSha: 'a'.repeat(40),
        reviewerSession: 'sess-reviewer',
        state: 'concluded',
        counted: true,
        verdict: {
          verdict: 'changes_requested',
          findings: [
            {
              severity: 'medium',
              path: 'src/codec.ts',
              line: 10,
              summary: 'Avoid @copilot mention in error',
              suggestion: 'Strip <!-- comment -->',
            },
          ],
        },
        commentId: 'c-1',
        followUpRef: null,
        apiReviewStatus: 'completed',
        apiReviewHeadSha: 'a'.repeat(40),
        apiReviewProviderRef: 'rev-1',
        apiReviewRequestedAt: '2026-12-10T10:03:45.000Z',
        apiReviewCompletedAt: '2026-12-10T10:04:20.000Z',
        apiReviewReason: null,
        apiReviewFindingCount: 1,
        createdAt: '2026-12-10T10:03:45.000Z',
        updatedAt: '2026-12-10T10:04:30.000Z',
      },
    ],
    costCheckpoints: [
      {
        stage: 'planning',
        runSessionId: 'sess-planner',
        source: 'tasks_api',
        sourceId: 'task-planner-1',
        usage: { aiCredits: 2.5, premiumRequests: 1 },
        sourceCoverage: { aiCredits: 2.5, premiumRequests: 1 },
        observationMarker: 100,
        createdAt: '2026-12-10T10:02:00.000Z',
        updatedAt: '2026-12-10T10:02:00.000Z',
      },
      {
        stage: 'review',
        runSessionId: 'sess-reviewer',
        source: 'tasks_api',
        sourceId: 'task-rev-1',
        usage: { aiCredits: 1.5, premiumRequests: 1 },
        sourceCoverage: null,
        observationMarker: 101,
        createdAt: '2026-12-10T10:04:30.000Z',
        updatedAt: '2026-12-10T10:04:30.000Z',
      },
    ],
    conflictStage: {
      outcome: 'failed',
      attempts: 1,
      maxAttempts: 3,
      expectedBaseSha: 'd'.repeat(40),
      expectedHeadSha: 'a'.repeat(40),
      testMergeBaseSha: null,
      testMergeSha: null,
      startedAt: '2026-12-10T10:04:00.000Z',
      deadlineAt: '2026-12-10T10:34:00.000Z',
      problemCode: 'CONFLICT_CHECKS_FAILED',
      manualRecheck: false,
      updatedAt: '2026-12-10T10:05:00.000Z',
    },
    conflictAttempts: [
      {
        attempt: 1,
        trigger: 'owner',
        guidance: 'Keep @alice change',
        mergerModel: 'gpt-5',
        observedModel: 'gpt-5',
        expectedBaseSha: 'd'.repeat(40),
        expectedHeadSha: 'a'.repeat(40),
        state: 'completed',
        outcome: 'failed',
        problemCode: 'CONFLICT_CHECKS_FAILED',
        problemNote: 'Failed near @bot <!-- err -->',
        createdAt: '2026-12-10T10:04:10.000Z',
        updatedAt: '2026-12-10T10:04:50.000Z',
      },
    ],
    effects: [
      {
        id: 'eff-confirmed',
        pieceId: 'p1',
        kind: 'post_comment',
        subject: 'comment:p1:1',
        state: 'confirmed',
        providerRef: 'comment-99',
        problemCode: null,
        attempts: 1,
        reservedAt: '2026-12-10T10:03:00.000Z',
        updatedAt: '2026-12-10T10:03:05.000Z',
      },
      {
        id: 'eff-inflight',
        pieceId: 'p1',
        kind: 'mark_ready',
        subject: 'ready:84',
        state: 'in_flight',
        providerRef: null,
        problemCode: null,
        attempts: 1,
        reservedAt: '2026-12-10T10:04:55.000Z',
        updatedAt: '2026-12-10T10:04:55.000Z',
      },
    ],
    activity: [
      {
        pieceId: 'p1',
        kind: 'note',
        label: 'Mentioned @copilot <!-- act -->',
        occurredAt: '2026-12-10T10:04:59.000Z',
      },
    ],
  };
  return { ...base, ...overrides };
}

it('hydrates all 10 tables with local FK re-binding, neutralized free text, and in_flight effects mapped to uncertain', () => {
  const { store, effects } = fixture();
  const snapshot = makeSnapshot();
  const blobSha = snapshotSha(snapshot);

  const outcome = hydrateRunSnapshot({
    snapshot,
    blobSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  });

  expect(outcome).toBe('inserted');

  const run = store.run('run-remote-1');
  expect(run).toMatchObject({
    id: 'run-remote-1',
    requesterId: 'alice',
    connectionId: 'conn-local',
    repoId: 'repo-local',
    identityId: 'identity-local',
    connectionGeneration: 3,
    copilotAccountId: '',
    syncMode: 'mirrored',
    ownerDeviceId: 'device-remote-b',
    ownerDeviceName: 'MacBook-Pro',
    ownershipEpoch: 2,
    snapshotVersion: 4,
    remoteBlobSha: blobSha,
    title: 'Fix @\u200bcopilot pagination &lt;!-- forged -->',
    customInstructions: 'Follow @\u200bcopilot rules &lt;!-- hidden -->',
    attentionNote: 'Check @\u200balice note &lt;!-- x -->',
    pendingFeedback: 'Ping @\u200bbob &lt;!-- fb -->',
  });

  const revisions = store.revisions('run-remote-1');
  expect(revisions).toHaveLength(2);
  expect(revisions[0]?.feedback).toBe('Please fix @\u200breviewer &lt;!-- note -->');
  expect(revisions[0]?.plan.summary).toBe('Plan summary mentioning @\u200bcopilot');

  const pieces = store.pieces('run-remote-1');
  expect(pieces).toHaveLength(1);
  expect(pieces[0]).toMatchObject({
    pieceId: 'p1',
    title: 'Piece @\u200bcopilot title',
    scope: 'Piece scope &lt;!-- comment -->',
    retryGuidance: 'Retry with @\u200bcopilot care &lt;!-- c -->',
  });
  expect(store.closedPrs('run-remote-1').get('p1')).toEqual([{ number: 80, url: 'https://github.com/org/repo/pull/80' }]);

  const sessions = store.sessions('run-remote-1');
  expect(sessions).toHaveLength(2);
  expect(store.rounds('run-remote-1', 'p1')).toHaveLength(1);
  expect(store.costCheckpoints('run-remote-1')).toHaveLength(2);
  expect(store.conflictStage('run-remote-1')).toMatchObject({ outcome: 'failed', problemCode: 'CONFLICT_CHECKS_FAILED' });
  expect(store.conflictAttempts('run-remote-1')[0]).toMatchObject({
    guidance: 'Keep @\u200balice change',
    problemNote: 'Failed near @\u200bbot &lt;!-- err -->',
  });

  const storedEffects = effects.all('run-remote-1');
  expect(storedEffects.find((e) => e.id === 'eff-confirmed')).toMatchObject({
    state: 'confirmed',
    providerRef: 'comment-99',
    connectionGeneration: 3,
  });
  expect(storedEffects.find((e) => e.id === 'eff-inflight')).toMatchObject({
    state: 'uncertain',
    providerRef: null,
    connectionGeneration: 3,
  });

  const activity = store.activity('run-remote-1', 10);
  expect(activity[0]?.label).toBe('Mentioned @\u200bcopilot &lt;!-- act -->');

  // Re-hydrating same version is ignored; strictly newer snapshotVersion updates atomically.
  expect(hydrateRunSnapshot({
    snapshot,
    blobSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('ignored');

  const newer = makeSnapshot({ snapshotVersion: 5, status: { ...snapshot.status, state: 'ready_for_review' } });
  expect(hydrateRunSnapshot({
    snapshot: newer,
    blobSha: snapshotSha(newer),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('updated');
  expect(store.run('run-remote-1')).toMatchObject({ state: 'ready_for_review', snapshotVersion: 5 });
});

// A run this instance owns at epoch 2, or only mirrors, before `snapshot` arrives.
const hydrateOver = (known: 'owned' | 'mirrored', snapshot: RunBranchSnapshot) => {
  const { db, store } = fixture();
  const hydrate = (next: RunBranchSnapshot) => hydrateRunSnapshot({
    snapshot: next, blobSha: snapshotSha(next), connection, requesterId: 'alice', localInstanceId: 'device-local-a', store,
  });
  expect(hydrate(makeSnapshot())).toBe('inserted');
  if (known === 'owned') {
    db.prepare("UPDATE runs SET sync_mode='owned',owner_device_id='device-local-a' WHERE id='run-remote-1'").run();
    // This device's own snapshot, read back from the branch.
    expect(hydrate({ ...snapshot, ownership: { ...snapshot.ownership, deviceId: 'device-local-a' } })).toBe('ignored');
  }
  const outcome = hydrate({ ...snapshot, snapshotVersion: 9, ownership: { ...snapshot.ownership, epoch: 3 } });
  return { store, outcome };
};

const newerOutcome = { owned: 'stepped_down', mirrored: 'updated' } as const;

// Only an 'invalid' outcome puts an owned run's branch on hold.
it.each(['owned', 'mirrored'] as const)('upgrades the v1 plan and verdict in a snapshot of a run that is %s here', (known) => {
  const base = makeSnapshot();
  const legacyPlan = { summary: 'Encode the cursor.', pieces: [{
    id: 'p1', title: 'Cursor codec', scope: 'Implement codec', acceptanceChecks: ['All tests pass'], dependsOn: [],
  }] };
  const { store, outcome } = hydrateOver(known, { ...base, revisions: [{ ...base.revisions[1]!, plan: legacyPlan }] });
  expect(outcome).toBe(newerOutcome[known]);
  expect(store.revisions('run-remote-1')).toMatchObject([
    { decision: 'approve', decidedAt: Date.parse(base.revisions[1]!.decidedAt!), plan: upgradePlan(legacyPlan, 42) },
  ]);
  expect(store.rounds('run-remote-1', 'p1')[0]!.verdict).toMatchObject({
    schemaVersion: 2, pieceId: 'p1', round: 1, headSha: 'a'.repeat(40), verdict: 'changes_requested', criteriaChecks: [],
  });
});

it.each(['owned', 'mirrored'] as const)('hydrates a snapshot shortened to fit its limit when the run is %s here', (known) => {
  const base = makeSnapshot();
  const full = planV2Example(42);
  const verdict = {
    schemaVersion: 2 as const, pieceId: 'p1', round: 1, headSha: 'a'.repeat(40), verdict: 'approve' as const,
    criteriaChecks: [{ index: 1, status: 'pass' as const, evidence: 'E'.repeat(2_000) }], findings: [],
  };
  const large = {
    ...base, activity: [], reviewRounds: [{ ...base.reviewRounds[0]!, verdict }],
    revisions: base.revisions.map((rev) => ({ ...rev, plan: { ...full, summary: 'S'.repeat(30_000) } })),
    sessions: [...base.sessions, ...Array.from({ length: 104 }, (_, i) => ({
      ...base.sessions[0]!, id: `filler-${i}`, sessionUrl: `https://github.com/${'x'.repeat(4_000)}`,
    }))],
  };
  const { snapshot } = compactRunBranchSnapshot(large, { repositoryId: '777', runId: 'run-remote-1' });
  const shortened = snapshot.revisions.at(-1)!.plan;
  expect(shortened).not.toHaveProperty('goal');
  expect(shortened.pieces[0]).not.toHaveProperty('targetPaths');
  expect(snapshot.reviewRounds[0]!.verdict).not.toHaveProperty('criteriaChecks');

  const { store, outcome } = hydrateOver(known, snapshot);
  expect(outcome).toBe(newerOutcome[known]);
  const stored = store.revisions('run-remote-1').at(-1)!.plan;
  expect(stored).toMatchObject(shortened);
  expect(stored).toMatchObject({ schemaVersion: 2, issueNumber: 42, constraints: [], nonGoals: ['Anything outside the approved pieces.'] });
  expect(stored.pieces[0]).toMatchObject({ targetPaths: [], verification: shortened.pieces[0]!.acceptanceChecks });
  expect(store.rounds('run-remote-1', 'p1')[0]!.verdict).toEqual({ ...verdict, criteriaChecks: [] });
});

it('hydrates an upgraded v1 plan that grows close to the storage limit here', () => {
  const text = (length: number, start = '') => start.padEnd(length, 'x');
  const v1 = { summary: '@"'.repeat(1_333), pieces: Array.from({ length: 6 }, (_, i) => ({
    id: `p${i}`, title: text(120), scope: text(2_000), dependsOn: [],
    acceptanceChecks: Array.from({ length: 8 }, () => text(300, '"'.repeat(65))),
  })) };
  const base = makeSnapshot();
  const { store, outcome } = hydrateOver('owned', { ...base, revisions: [{ ...base.revisions[1]!, plan: upgradePlan(v1, 42)! }] });
  expect(outcome).toBe('stepped_down');
  const stored = store.revisions('run-remote-1')[0]!.plan;
  expect(upgradePlan(stored, 42)).toEqual(stored);
  expect(stored.goal).toHaveLength(200);
});

it('accepts a plan and verdict too large to fill, and stores them as published', () => {
  const base = makeSnapshot();
  const plan = { ...base.revisions[1]!.plan, summary: 'S'.repeat(39_600) };
  const verdict = { verdict: 'approve' as const, findings: Array.from({ length: 10 }, () => ({
    severity: 'low' as const, path: 'a.ts', summary: 'S'.repeat(1_980), suggestion: 'S'.repeat(1_950),
  })) };
  expect(JSON.stringify(verdict).length).toBeGreaterThan(39_900);
  const { store, outcome } = hydrateOver('owned', {
    ...base, revisions: [{ ...base.revisions[1]!, plan }], reviewRounds: [{ ...base.reviewRounds[0]!, verdict }],
  });
  expect(outcome).toBe('stepped_down');
  expect(store.revisions('run-remote-1')[0]!.plan).toEqual(plan);
  expect(store.rounds('run-remote-1', 'p1')[0]!.verdict).toEqual(verdict);
});

it.each(['config only', 'config and sessions'])('rejects a newer mirror that switches runtime in %s', (change) => {
  const { store } = fixture();
  const base = makeSnapshot();
  const hydrate = (snapshot: RunBranchSnapshot) => hydrateRunSnapshot({
    snapshot, blobSha: snapshotSha(snapshot), connection, requesterId: 'alice', localInstanceId: 'device-local-a', store,
  });
  expect(hydrate(base)).toBe('inserted');
  const before = store.run(base.runId);
  const sessions = store.sessions(base.runId);
  const activity = store.activity(base.runId, 10);

  expect(hydrate({
    ...base,
    snapshotVersion: 5,
    config: { ...base.config, workMode: 'factory_managed' },
    sessions: change === 'config only' ? base.sessions : base.sessions.map((s) => ({ ...s, workMode: 'factory_managed' })),
  })).toBe('invalid');
  expect(store.run(base.runId)).toEqual(before);
  expect(store.sessions(base.runId)).toEqual(sessions);
  expect(store.activity(base.runId, 10)).toEqual(activity);
});

it('normalizes empty or whitespace-only nullable text fields to null so SQLite CHECK constraints accept valid branch snapshots', () => {
  const { store } = fixture();
  const base = makeSnapshot();
  const snapshot: RunBranchSnapshot = {
    ...base,
    config: { ...base.config, customInstructions: '   ' },
    status: { ...base.status, attentionNote: '' },
    pieces: [{ ...base.pieces[0]!, retryGuidance: '' }],
    conflictAttempts: [{ ...base.conflictAttempts[0]!, problemNote: '   ' }],
  };
  const outcome = hydrateRunSnapshot({
    snapshot,
    blobSha: snapshotSha(snapshot),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  });

  expect(outcome).toBe('inserted');
  expect(store.run('run-remote-1')).toMatchObject({
    customInstructions: null,
    attentionNote: null,
  });
  expect(store.pieces('run-remote-1')[0]?.retryGuidance).toBeNull();
  expect(store.conflictAttempts('run-remote-1')[0]?.problemNote).toBeNull();
});

it('skips invalid or wrong-repository snapshots without blocking a valid sibling', () => {
  const { db, store } = fixture();
  const countRuns = () => (db.prepare('SELECT count(*) AS c FROM runs').get() as { c: number }).c;
  const hydrate = (snapshot: RunBranchSnapshot) => hydrateRunSnapshot({
    snapshot,
    blobSha: snapshotSha(snapshot),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  });

  expect(hydrate(makeSnapshot({ runId: '' }))).toBe('invalid');
  expect(hydrate(makeSnapshot({
    runId: 'run-wrong-repo',
    repository: { repositoryId: '999', owner: 'other', name: 'repo', defaultBranch: 'main' },
  }))).toBe('invalid');
  expect(countRuns()).toBe(0);

  expect(hydrate(makeSnapshot({ runId: 'run-valid-sibling' }))).toBe('inserted');
  expect(countRuns()).toBe(1);
  expect(store.run('run-valid-sibling')?.syncMode).toBe('mirrored');
});

it('steps down a locally owned run when a newer remote ownershipEpoch arrives and notifies callback to cancel outbox', () => {
  const { store } = fixture();
  const localRunInput: NewRun = {
    requesterId: 'alice',
    connectionId: 'conn-local',
    repoId: 'repo-local',
    identityId: 'identity-local',
    connectionGeneration: 3,
    copilotAccountId: 'copilot-local',
    repoOwner: 'org',
    repoName: 'repo',
    providerRepoId: '777',
    defaultBranch: 'main',
    requesterLogin: 'alice',
    requesterGithubId: '14',
    workItemKey: '42',
    parentIssueNumber: 42,
    title: 'Original title',
    issueUrl: 'https://github.com/org/repo/issues/42',
    workMode: 'github_managed',
    planner: { model: 'claude-sonnet-5', reasoningEffort: null },
    implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
    ownerDeviceId: 'device-local-a',
    ownerDeviceName: 'Desktop-A',
  };
  const localId = store.createRun(localRunInput);
  expect(store.run(localId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 1 });

  // Same epoch from local device is ignored.
  const sameEpoch = makeSnapshot({
    runId: localId,
    ownership: {
      deviceId: 'device-local-a',
      deviceName: 'Desktop-A',
      epoch: 1,
      claimedAt: '2026-12-10T10:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:05:00.000Z',
    },
    snapshotVersion: 9,
  });
  const onSteppedDown = vi.fn();
  expect(hydrateRunSnapshot({
    snapshot: sameEpoch,
    blobSha: snapshotSha(sameEpoch),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
    onSteppedDown,
  })).toBe('ignored');
  expect(store.run(localId)?.syncMode).toBe('owned');
  expect(onSteppedDown).not.toHaveBeenCalled();

  // Newer epoch from another device steps down locally owned run and triggers callback.
  const takeover = makeSnapshot({
    runId: localId,
    ownership: {
      deviceId: 'device-remote-b',
      deviceName: 'MacBook-Pro',
      epoch: 2,
      claimedAt: '2026-12-10T10:10:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:10:00.000Z',
    },
    snapshotVersion: 2,
  });
  expect(hydrateRunSnapshot({
    snapshot: takeover,
    blobSha: snapshotSha(takeover),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
    onSteppedDown,
  })).toBe('stepped_down');

  expect(onSteppedDown).toHaveBeenCalledExactlyOnceWith(localId);
  expect(store.run(localId)).toMatchObject({
    syncMode: 'mirrored',
    ownerDeviceId: 'device-remote-b',
    ownerDeviceName: 'MacBook-Pro',
    ownershipEpoch: 2,
  });
  expect(store.activity(localId, 5)[0]?.label).toBe('Run taken over by MacBook-Pro');
});

it('binds repoOwner/repoName from verified connection, canonicalizes or verifies URLs, and sanitizes plan targetPaths', () => {
  const { store } = fixture();
  const base = makeSnapshot();
  const spoofed: RunBranchSnapshot = {
    ...base,
    runId: 'run-spoofed-1',
    repository: {
      repositoryId: '777',
      owner: 'spoofed-org',
      name: 'spoofed-repo',
      defaultBranch: 'main',
    },
    workItem: {
      ...base.workItem,
      issueUrl: 'https://evil.example/phish/issues/42',
    },
    status: {
      ...base.status,
      pull: {
        ...base.status.pull!,
        url: 'https://evil.example/phish/pull/84',
      },
    },
    revisions: [
      {
        ...base.revisions[0]!,
        plan: {
          ...planV2Example(42),
          pieces: [
            {
              ...planV2Example(42).pieces[0]!,
              targetPaths: ['src/@copilot/plan<!--x-->.ts\0', 'docs/clean.md'],
            },
          ],
        },
      },
    ],
    pieces: [
      {
        ...base.pieces[0]!,
        issueUrl: 'https://github.com/spoofed-org/spoofed-repo/issues/57',
        prUrl: 'https://evil.example/phish/pull/84',
        closedPrs: [{ number: 80, url: 'https://evil.example/phish/pull/80' }],
      },
    ],
    sessions: [
      {
        ...base.sessions[0]!,
        sessionUrl: 'https://github.com/spoofed-org/spoofed-repo/copilot/tasks/task-planner-1',
      },
      {
        ...base.sessions[1]!,
        sessionUrl: 'https://github.com/copilot/tasks/task-rev-1',
      },
    ],
  };

  expect(hydrateRunSnapshot({
    snapshot: spoofed,
    blobSha: snapshotSha(spoofed),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('inserted');

  expect(store.run('run-spoofed-1')).toMatchObject({
    repoOwner: 'org',
    repoName: 'repo',
    issueUrl: 'https://github.com/org/repo/issues/42',
    pull: {
      number: 84,
      url: 'https://github.com/org/repo/pull/84',
    },
  });

  expect(store.pieces('run-spoofed-1')[0]).toMatchObject({
    issueUrl: 'https://github.com/org/repo/issues/57',
    prUrl: 'https://github.com/org/repo/pull/84',
  });
  expect(store.closedPrs('run-spoofed-1').get('p1')).toEqual([
    { number: 80, url: 'https://github.com/org/repo/pull/80' },
  ]);

  const sessions = store.sessions('run-spoofed-1');
  expect(sessions.find((s) => s.id === 'sess-planner')?.sessionUrl).toBeNull();
  expect(sessions.find((s) => s.id === 'sess-reviewer')?.sessionUrl).toBe(
    'https://github.com/copilot/tasks/task-rev-1',
  );

  expect(store.revisions('run-spoofed-1')[0]?.plan.pieces[0]?.targetPaths).toEqual([
    'src/@\u200bcopilot/plan&lt;!--x-->.ts',
    'docs/clean.md',
  ]);
});

it('hydrates rich optional plan/verdict fields, Azure DevOps canonical URLs, null pull/conflictStage, clipped UTF-16 text, and drops blank activity', () => {
  const { db, store } = fixture();
  db.exec(`
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo-ado','azure_devops','dev.azure.com','org','ado-1','https://dev.azure.com/org/proj/_git/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,generation,connected_at)
      VALUES ('conn-ado','repo-ado','alice','identity-local',2,1);
  `);
  const adoConnection: RunConnection = {
    id: 'conn-ado',
    repoId: 'repo-ado',
    generation: 2,
    grantId: 'grant-ado',
    provider: 'azure_devops',
    repositoryId: 'ado-1',
    scope: 'org',
    target: { host: 'dev.azure.com', scope: 'org', project: 'proj', name: 'repo' },
    identityId: 'identity-local',
  };

  const base = makeSnapshot();
  const emojiTitle = `${'😀'.repeat(600)}tail`;
  const snapshot: RunBranchSnapshot = {
    ...base,
    runId: 'run-ado-1',
    provider: 'azure_devops',
    repository: { repositoryId: 'ado-1', owner: 'org', name: 'repo', defaultBranch: 'main' },
    workItem: { ...base.workItem, title: emojiTitle },
    status: { ...base.status, pull: null },
    revisions: [{
      ...base.revisions[0]!,
      plan: {
        schemaVersion: 2,
        issueNumber: 42,
        summary: 'Summary',
        goal: 'Goal @team',
        nonGoals: ['Non-goal @user'],
        constraints: ['Constraint @bot'],
        risks: [{ risk: 'Risk @x', mitigation: 'Mitigation @y' }],
        pieces: [{
          id: 'p1',
          title: 'Piece',
          scope: 'Scope',
          targetPaths: ['src/a.ts'],
          acceptanceChecks: ['Check'],
          verification: ['npm test @bot'],
          dependsOn: [],
          visualEvidenceRequired: true,
        }],
      },
    }],
    pieces: [{
      ...base.pieces[0]!,
      issueNumber: null,
      issueId: null,
      issueUrl: null,
      prNumber: 9,
      prUrl: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/9',
      closedPrs: [{ number: 5, url: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/5' }],
    }],
    sessions: [
      { ...base.sessions[0]!, usageSource: null, usage: null },
      { ...base.sessions[1]!, usageSource: 'tasks_api', usage: { aiCredits: null, premiumRequests: null } },
    ],
    reviewRounds: [
      {
        ...base.reviewRounds[0]!,
        verdict: {
          schemaVersion: 2,
          pieceId: 'p1',
          round: 1,
          headSha: 'a'.repeat(40),
          verdict: 'approve',
          criteriaChecks: [{ index: 1, status: 'pass', evidence: 'Verified @alice' }],
          findings: [{
            severity: 'low',
            criterionIndex: 1,
            path: 'src/a.ts',
            line: 2,
            summary: 'Minor',
            suggestion: 'Polish',
          }],
        },
      },
      {
        ...base.reviewRounds[0]!,
        attempt: 2,
        verdict: null,
      },
    ],
    conflictStage: null,
    conflictAttempts: [],
    activity: [
      { pieceId: null, kind: 'note', label: '   ', occurredAt: '2026-12-10T10:04:59.000Z' },
      { pieceId: 'p1', kind: 'state', label: 'Valid note', occurredAt: '2026-12-10T10:05:00.000Z' },
    ],
  };

  const outcome = hydrateRunSnapshot({
    snapshot,
    blobSha: shaOf('ado-blob'),
    connection: adoConnection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  });

  expect(outcome).toBe('inserted');
  const hydrated = store.run('run-ado-1')!;
  expect(hydrated.issueUrl).toBe('https://dev.azure.com/org/proj/_workitems/edit/42');
  expect(hydrated.pull).toBeNull();
  expect(hydrated.title.length).toBeLessThanOrEqual(1024);
  expect(store.pieces('run-ado-1')[0]).toMatchObject({
    issueUrl: null,
    prUrl: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/9',
  });
  expect(store.revisions('run-ado-1')[0]?.plan).toMatchObject({
    goal: 'Goal @\u200bteam',
    nonGoals: ['Non-goal @\u200buser'],
    constraints: ['Constraint @\u200bbot'],
    risks: [{ risk: 'Risk @\u200bx', mitigation: 'Mitigation @\u200by' }],
  });
  expect(store.sessions('run-ado-1')[1]?.usageSource).toBeNull();
  expect(store.rounds('run-ado-1', 'p1')).toHaveLength(2);
  expect(store.activity('run-ado-1', 10).map((a) => a.label)).toEqual(['Valid note']);
});

it('rejects snapshots violating structural, referential, or SQLite constraint invariants as invalid', () => {
  const { store } = fixture();
  const base = makeSnapshot();
  const validSha = shaOf('valid');
  const runCheck = (
    snap: RunBranchSnapshot,
    opts?: { blobSha?: string; conn?: HydratorConnection; identityId?: string },
  ) => hydrateRunSnapshot({
    snapshot: snap,
    blobSha: opts?.blobSha ?? validSha,
    connection: opts?.conn ?? connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
    ...(opts?.identityId !== undefined && { identityId: opts.identityId }),
  });

  // Connection & top-level guard checks
  const { identityId: _omitted, ...connWithoutIdentity } = connection;
  expect(runCheck(base, { conn: connWithoutIdentity })).toBe('invalid');
  expect(runCheck(base, { blobSha: 'not-a-sha' })).toBe('invalid');
  expect(runCheck({ ...base, provider: 'azure_devops' })).toBe('invalid');
  expect(runCheck(base, { conn: { ...connection, target: { ...connection.target, host: '' } } })).toBe('invalid');
  expect(runCheck(base, { conn: { ...connection, generation: 0 } })).toBe('invalid');
  expect(runCheck({ ...base, status: { ...base.status, resumeState: 'completed' } })).toBe('invalid');

  // Revision guard checks
  expect(runCheck({ ...base, revisions: [base.revisions[0]!, base.revisions[0]!] })).toBe('invalid');
  expect(runCheck({ ...base, revisions: [{ ...base.revisions[0]!, headSha: null, outsideFiles: 1 }] })).toBe('invalid');
  expect(runCheck({ ...base, revisions: [{ ...base.revisions[0]!, decision: null, decidedAt: '2026-12-10T10:02:00.000Z' }] })).toBe('invalid');
  expect(runCheck({
    ...base,
    revisions: [
      { ...base.revisions[0]!, revision: 1, decision: 'approve', feedback: null },
      { ...base.revisions[1]!, revision: 2, decision: 'approve', feedback: null },
    ],
  })).toBe('invalid');
  expect(runCheck({
    ...base,
    revisions: [{ ...base.revisions[0]!, plan: { ...base.revisions[0]!.plan, summary: 'a'.repeat(39_990) } }],
  })).toBe('invalid');

  // Piece guard checks
  expect(runCheck({ ...base, pieces: [{ ...base.pieces[0]!, ordinal: 7 }] })).toBe('invalid');
  expect(runCheck({ ...base, pieces: [{ ...base.pieces[0]!, roundsUsed: 3 }] })).toBe('invalid');
  expect(runCheck({ ...base, pieces: [base.pieces[0]!, base.pieces[0]!] })).toBe('invalid');
  expect(runCheck({ ...base, pieces: [{ ...base.pieces[0]!, issueNumber: 1, issueId: null }] })).toBe('invalid');
  expect(runCheck({ ...base, pieces: [{ ...base.pieces[0]!, prNumber: 1, headSha: null }] })).toBe('invalid');
  expect(runCheck({ ...base, pieces: [{ ...base.pieces[0]!, checksPassed: 1, checksTotal: null }] })).toBe('invalid');
  expect(runCheck({ ...base, pieces: [{ ...base.pieces[0]!, title: '   ' }] })).toBe('invalid');

  // Session, review round, cost checkpoint guard checks
  expect(runCheck({ ...base, sessions: [base.sessions[0]!, base.sessions[0]!] })).toBe('invalid');
  expect(runCheck({
    ...base, sessions: [base.sessions[0]!, { ...base.sessions[1]!, workMode: 'factory_managed' }],
  })).toBe('invalid');
  expect(runCheck({ ...base, sessions: [{ ...base.sessions[0]!, role: 'planner', pieceId: 'p1' }] })).toBe('invalid');
  expect(runCheck({ ...base, sessions: [{ ...base.sessions[1]!, role: 'reviewer', pieceId: 'missing' }] })).toBe('invalid');
  expect(runCheck({ ...base, reviewRounds: [{ ...base.reviewRounds[0]!, reviewerSession: 'unknown' }] })).toBe('invalid');
  expect(runCheck({
    ...base,
    reviewRounds: [{
      ...base.reviewRounds[0]!,
      verdict: {
        verdict: 'changes_requested',
        findings: Array.from({ length: 25 }, () => ({
          severity: 'high' as const,
          path: 'src/file.ts',
          summary: 's'.repeat(1_800),
          suggestion: 't'.repeat(1_800),
        })),
      },
    }],
  })).toBe('invalid');
  expect(runCheck({ ...base, costCheckpoints: [{ ...base.costCheckpoints[0]!, runSessionId: 'unknown' }] })).toBe('invalid');

  // Conflict stage, conflict attempt, effect guard checks
  expect(runCheck({
    ...base,
    conflictStage: { ...base.conflictStage!, deadlineAt: '2026-12-10T10:00:00.000Z', startedAt: '2026-12-10T10:05:00.000Z' },
  })).toBe('invalid');
  expect(runCheck({
    ...base,
    conflictStage: { ...base.conflictStage!, outcome: 'failed', problemCode: null },
  })).toBe('invalid');
  expect(runCheck({
    ...base,
    conflictAttempts: [{ ...base.conflictAttempts[0]!, state: 'completed', outcome: null }],
  })).toBe('invalid');
  expect(runCheck({
    ...base,
    conflictAttempts: [{ ...base.conflictAttempts[0]!, state: 'completed', outcome: 'resolved', problemCode: 'ERR', problemNote: null }],
  })).toBe('invalid');
  expect(runCheck({
    ...base,
    effects: [{ ...base.effects[0]!, state: 'confirmed', providerRef: null }],
  })).toBe('invalid');

  // SQLITE_CONSTRAINT error maps to invalid; non-constraint error rethrows
  const constraintErr = Object.assign(new Error('constraint'), { code: 'SQLITE_CONSTRAINT_CHECK' });
  const spy = vi.spyOn(store, 'hydrateMirroredRun').mockImplementationOnce(() => { throw constraintErr; });
  expect(runCheck(base)).toBe('invalid');
  spy.mockImplementationOnce(() => { throw new Error('unexpected io error'); });
  expect(() => runCheck(base)).toThrow('unexpected io error');
});

it('rejects snapshots reusing an existing runId from a different repository or requester without altering the existing run', () => {
  const { db, store } = fixture();
  db.exec(`
    INSERT INTO users VALUES ('bob');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity-bob','bob','github','github.com','99');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo-other','github','github.com','5','888','https://github.com/org/other');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,generation,connected_at) VALUES
      ('conn-other','repo-other','alice','identity-local',3,1),
      ('conn-bob','repo-local','bob','identity-bob',3,1);
  `);

  const existingId = store.createRun({
    requesterId: 'alice',
    connectionId: 'conn-local',
    repoId: 'repo-local',
    identityId: 'identity-local',
    connectionGeneration: 3,
    copilotAccountId: 'copilot-local',
    repoOwner: 'org',
    repoName: 'repo',
    providerRepoId: '777',
    defaultBranch: 'main',
    requesterLogin: 'alice',
    requesterGithubId: '14',
    workItemKey: '42',
    parentIssueNumber: 42,
    title: 'Original owned run',
    issueUrl: 'https://github.com/org/repo/issues/42',
    workMode: 'github_managed',
    planner: { model: 'claude-sonnet-5', reasoningEffort: null },
    implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
    ownerDeviceId: 'device-local-a',
    ownerDeviceName: 'Desktop-A',
  });
  const originalRun = store.run(existingId)!;

  // Snapshot published in another repository reusing existingId with higher epoch
  const otherRepoConnection: RunConnection = {
    ...connection,
    id: 'conn-other',
    repoId: 'repo-other',
    repositoryId: '888',
    target: { host: 'github.com', scope: 'org', project: null, name: 'other' },
  };
  const forgedOtherRepo = makeSnapshot({
    runId: existingId,
    repository: { repositoryId: '888', owner: 'org', name: 'other', defaultBranch: 'main' },
    ownership: {
      deviceId: 'device-attacker',
      deviceName: 'Attacker',
      epoch: 9,
      claimedAt: '2026-12-10T10:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:05:00.000Z',
    },
  });
  expect(hydrateRunSnapshot({
    snapshot: forgedOtherRepo,
    blobSha: shaOf('forged-other-repo'),
    connection: otherRepoConnection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('invalid');

  // Snapshot hydrated under a different requester reusing existingId
  const bobConnection: RunConnection = {
    ...connection,
    id: 'conn-bob',
    identityId: 'identity-bob',
  };
  const forgedOtherRequester = makeSnapshot({
    runId: existingId,
    ownership: {
      deviceId: 'device-attacker',
      deviceName: 'Attacker',
      epoch: 9,
      claimedAt: '2026-12-10T10:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:05:00.000Z',
    },
  });
  expect(hydrateRunSnapshot({
    snapshot: forgedOtherRequester,
    blobSha: shaOf('forged-other-requester'),
    connection: bobConnection,
    requesterId: 'bob',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('invalid');

  // Existing run remains completely intact
  expect(store.run(existingId)).toEqual(originalRun);
});

it('imports launch observations as evidence only and rejects inconsistent or malformed observations', () => {
  const { store } = fixture();
  const planningBase = {
    quality: 'stale', source: 'cache', branch: 'main', sha: 'a'.repeat(40), verifiedAt: 1, reason: 'RATE_LIMITED',
  } as const;
  const load = (snapshot: RunBranchSnapshot) => hydrateRunSnapshot({
    snapshot, blobSha: snapshotSha(snapshot), connection, requesterId: 'alice', localInstanceId: 'device-local-a', store,
  });
  expect(load(makeSnapshot({ planningBase: { ...planningBase, branch: 'different' } }))).toBe('invalid');
  expect(load(makeSnapshot({ planningBase: { ...planningBase, sha: 'invalid' } }))).toBe('invalid');
  const snapshot = makeSnapshot({ planningBase });
  expect(load(snapshot)).toBe('inserted');
  const mirror = store.run(snapshot.runId)!;
  expect(mirror).toMatchObject({ syncMode: 'mirrored', planningBase });
  store.setPlanningBase(mirror, { ...planningBase, verifiedAt: 2 });
  expect(store.run(snapshot.runId)).toEqual(mirror);
});

it('reconciles a pending run_takeover_intents record automatically when background hydration observes the committed snapshot', () => {
  const { store } = fixture();
  const initial = makeSnapshot({
    runId: 'run-reconcile-hydrate',
    ownership: {
      deviceId: 'device-remote-b',
      deviceName: 'MacBook-Pro',
      epoch: 1,
      claimedAt: '2026-12-10T10:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:05:00.000Z',
    },
    snapshotVersion: 2,
  });
  const initialSha = snapshotSha(initial);
  expect(hydrateRunSnapshot({
    snapshot: initial,
    blobSha: initialSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('inserted');

  // Committed snapshot landed on GitHub at epoch 2 owned by device-local-a, before process crashed
  expect(store.run(initial.runId)?.planningBase).toBeUndefined();
  const committed = makeSnapshot({
    runId: 'run-reconcile-hydrate',
    planningBase: {
      quality: 'fresh', source: 'origin', branch: 'main', sha: 'a'.repeat(40), verifiedAt: 100, reason: 'CACHE_FULL',
      pullBase: { source: 'github_pr_base', branch: 'main', sha: 'b'.repeat(40), verifiedAt: 200 },
    },
    ownership: {
      deviceId: 'device-local-a',
      deviceName: 'Desktop-A',
      epoch: 2,
      claimedAt: '2026-12-10T10:10:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:10:00.000Z',
    },
    snapshotVersion: 3,
    activity: [{ pieceId: null, kind: 'note', label: 'Taken over by Desktop-A (epoch 2)', occurredAt: '2026-12-10T10:10:00.000Z' }],
  });
  const committedSha = snapshotSha(committed);

  store.saveTakeoverIntent({
    runId: 'run-reconcile-hydrate',
    requesterId: 'alice',
    requestId: 'req-crashed-takeover',
    fingerprint: 'fp-crashed-takeover',
    expectedEpoch: 1,
    targetEpoch: 2,
    expectedBlobSha: initialSha,
    targetBlobSha: committedSha,
    copilotAccountId: 'copilot-local',
    connectionGeneration: 3,
    intent: 'resume',
    clearGuidance: false,
    factoryManagedTransfer: false,
  });

  // Background poll hydrates the committed blob -> finishes claiming local ownership atomically with zero extra epoch bump!
  expect(hydrateRunSnapshot({
    snapshot: committed,
    blobSha: committedSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('updated');

  expect(store.run('run-reconcile-hydrate')).toMatchObject({
    syncMode: 'owned',
    planningBase: committed.planningBase,
    ownerDeviceId: 'device-local-a',
    ownerDeviceName: 'Desktop-A',
    ownershipEpoch: 2,
    snapshotVersion: 3,
    syncedSnapshotVersion: 3,
    copilotAccountId: 'copilot-local',
    remoteBlobSha: committedSha,
  });
  expect(store.getTakeoverIntent('run-reconcile-hydrate')).toBeUndefined();
  expect(store.receipt('alice', 'req-crashed-takeover', 'takeover', 'fp-crashed-takeover')).toMatchObject({
    runId: 'run-reconcile-hydrate',
  });
});

it('prunes a superseded run_takeover_intents record when hydration observes another device winning at or above targetEpoch', () => {
  const { store } = fixture();
  const initial = makeSnapshot({
    runId: 'run-superseded-intent',
    ownership: {
      deviceId: 'device-remote-b',
      deviceName: 'MacBook-Pro',
      epoch: 1,
      claimedAt: '2026-12-10T10:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:05:00.000Z',
    },
    snapshotVersion: 2,
  });
  const initialSha = snapshotSha(initial);
  expect(hydrateRunSnapshot({
    snapshot: initial,
    blobSha: initialSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('inserted');

  store.saveTakeoverIntent({
    runId: 'run-superseded-intent',
    requesterId: 'alice',
    requestId: 'req-lost-race',
    fingerprint: 'fp-lost-race',
    expectedEpoch: 1,
    targetEpoch: 2,
    expectedBlobSha: initialSha,
    targetBlobSha: 'd'.repeat(40),
    copilotAccountId: 'copilot-local',
    connectionGeneration: 3,
    intent: 'resume',
    clearGuidance: false,
    factoryManagedTransfer: false,
  });

  // Same-epoch update (epoch 1 < targetEpoch 2) preserves the pending intent
  const epoch1Update = makeSnapshot({
    ...initial,
    snapshotVersion: 3,
  });
  expect(hydrateRunSnapshot({
    snapshot: epoch1Update,
    blobSha: snapshotSha(epoch1Update),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('updated');
  expect(store.getTakeoverIntent('run-superseded-intent')).toBeDefined();

  // Another device wins at epoch 2 (>= targetEpoch) -> hydrates and prunes superseded takeover intent
  const rivalWon = makeSnapshot({
    runId: 'run-superseded-intent',
    ownership: {
      deviceId: 'device-remote-c',
      deviceName: 'Linux-Box',
      epoch: 2,
      claimedAt: '2026-12-10T10:12:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:12:00.000Z',
    },
    snapshotVersion: 4,
  });
  expect(hydrateRunSnapshot({
    snapshot: rivalWon,
    blobSha: snapshotSha(rivalWon),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('updated');
  expect(store.getTakeoverIntent('run-superseded-intent')).toBeUndefined();
  expect(store.run('run-superseded-intent')).toMatchObject({
    syncMode: 'mirrored',
    ownerDeviceId: 'device-remote-c',
    ownershipEpoch: 2,
  });
});

it('handles hydration-time takeover reconciliation edge cases (RUN_ALREADY_ACTIVE cleanup, blank ownerDeviceName fallback, invalid hydrate result, and unexpected error rethrow)', () => {
  const { store } = fixture();
  const baseRun = makeSnapshot({
    runId: 'run-reconcile-collision',
    workItem: { key: '42', parentIssueNumber: 42, title: 'Colliding', issueUrl: 'https://github.com/org/repo/issues/42' },
    ownership: {
      deviceId: 'device-remote-b',
      deviceName: 'MacBook-Pro',
      epoch: 1,
      claimedAt: '2026-12-10T10:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:05:00.000Z',
    },
    snapshotVersion: 2,
  });
  const baseSha = snapshotSha(baseRun);
  expect(hydrateRunSnapshot({
    snapshot: baseRun,
    blobSha: baseSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
    identityId: 'identity-local',
    now: () => 1_700_000_123_000,
  })).toBe('inserted');

  // Create an active locally-owned run on the SAME issue #42 so claimTakeover(intent: 'resume') throws RUN_ALREADY_ACTIVE.
  const localActiveId = store.createRun({
    requesterId: 'alice',
    connectionId: 'conn-local',
    repoId: 'repo-local',
    identityId: 'identity-local',
    connectionGeneration: 3,
    copilotAccountId: 'copilot-local',
    repoOwner: 'org',
    repoName: 'repo',
    providerRepoId: '777',
    defaultBranch: 'main',
    requesterLogin: 'alice',
    requesterGithubId: '14',
    workItemKey: '42',
    parentIssueNumber: 42,
    title: 'Active local run on 42',
    issueUrl: 'https://github.com/org/repo/issues/42',
    workMode: 'github_managed',
    planner: { model: 'claude-sonnet-5', reasoningEffort: null },
    implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5', reasoningEffort: null },
    ownerDeviceId: 'device-local-a',
    ownerDeviceName: 'Desktop-A',
  });
  expect(localActiveId).toBeTruthy();

  const committed = makeSnapshot({
    runId: 'run-reconcile-collision',
    workItem: { key: '42', parentIssueNumber: 42, title: 'Colliding', issueUrl: 'https://github.com/org/repo/issues/42' },
    ownership: {
      deviceId: 'device-local-a',
      deviceName: '   ',
      epoch: 2,
      claimedAt: '2026-12-10T10:10:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:10:00.000Z',
    },
    snapshotVersion: 3,
  });
  const committedSha = snapshotSha(committed);

  store.saveTakeoverIntent({
    runId: 'run-reconcile-collision',
    requesterId: 'alice',
    requestId: 'req-collide-hydrate',
    fingerprint: 'fp-collide-hydrate',
    expectedEpoch: 1,
    targetEpoch: 2,
    expectedBlobSha: baseSha,
    targetBlobSha: committedSha,
    copilotAccountId: 'copilot-local',
    connectionGeneration: 3,
    intent: 'resume',
    clearGuidance: false,
    factoryManagedTransfer: false,
  });

  // RUN_ALREADY_ACTIVE deletes the stale takeover intent and keeps the hydrated run mirrored without failing hydration.
  expect(hydrateRunSnapshot({
    snapshot: committed,
    blobSha: committedSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('updated');
  expect(store.getTakeoverIntent('run-reconcile-collision')).toBeUndefined();
  expect(store.run('run-reconcile-collision')).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 2 });

  // Blank ownerDeviceName falls back to 'This device' when claimTakeover succeeds (e.g. intent: 'stop').
  const stopCommitted = makeSnapshot({
    runId: 'run-reconcile-collision',
    workItem: { key: '42', parentIssueNumber: 42, title: 'Colliding', issueUrl: 'https://github.com/org/repo/issues/42' },
    ownership: {
      deviceId: 'device-local-a',
      deviceName: '   ',
      epoch: 3,
      claimedAt: '2026-12-10T10:15:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:15:00.000Z',
    },
    snapshotVersion: 4,
    status: { ...committed.status, state: 'stopping' },
  });
  const stopSha = snapshotSha(stopCommitted);
  store.saveTakeoverIntent({
    runId: 'run-reconcile-collision',
    requesterId: 'alice',
    requestId: 'req-stop-blank-name',
    fingerprint: 'fp-stop-blank-name',
    expectedEpoch: 2,
    targetEpoch: 3,
    expectedBlobSha: committedSha,
    targetBlobSha: stopSha,
    copilotAccountId: 'copilot-local',
    connectionGeneration: 3,
    intent: 'stop',
    clearGuidance: false,
    factoryManagedTransfer: false,
  });
  // If hydrateMirroredRun returns 'invalid' inside matchesPendingIntent, it propagates 'invalid'.
  const hydrateSpy = vi.spyOn(store, 'hydrateMirroredRun').mockReturnValueOnce('invalid');
  expect(hydrateRunSnapshot({
    snapshot: stopCommitted,
    blobSha: stopSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('invalid');
  hydrateSpy.mockRestore();

  // Non-RUN_ALREADY_ACTIVE error from claimTakeover is rethrown.
  const claimSpy = vi.spyOn(store, 'claimTakeover').mockImplementationOnce(() => {
    throw new Error('disk full during claim');
  });
  expect(() => hydrateRunSnapshot({
    snapshot: stopCommitted,
    blobSha: stopSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toThrow('disk full during claim');
  claimSpy.mockRestore();

  // Succeeding stop reconciliation uses 'This device' fallback for blank ownerDeviceName.
  expect(hydrateRunSnapshot({
    snapshot: stopCommitted,
    blobSha: stopSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('updated');
  expect(store.run('run-reconcile-collision')).toMatchObject({
    syncMode: 'owned',
    ownerDeviceName: 'This device',
    ownershipEpoch: 3,
    state: 'stopping',
  });
});

it('rejects invalid timestamps, malformed snapshots passed directly to hydrateRunSnapshot, and handles optional ADO/piece/conflict fields', () => {
  const { db, store } = fixture();
  const base = makeSnapshot();
  const validSha = shaOf('ts-check');
  const check = (snap: RunBranchSnapshot) => hydrateRunSnapshot({
    snapshot: snap,
    blobSha: validSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  });

  // Direct Value.Check failure & repositoryId mismatch on hydrateRunSnapshot
  expect(check({ ...base, schemaVersion: 99 as unknown as 1 })).toBe('invalid');
  expect(check({ ...base, repository: { ...base.repository, repositoryId: 'other-repo-id' } })).toBe('invalid');

  // Invalid timestamps across all tables
  expect(check({ ...base, createdAt: 'not-a-date' })).toBe('invalid');
  expect(check({ ...base, revisions: [{ ...base.revisions[0]!, createdAt: 'not-a-date' }] })).toBe('invalid');
  expect(check({ ...base, revisions: [{ ...base.revisions[0]!, decidedAt: 'not-a-date' }] })).toBe('invalid');
  expect(check({ ...base, pieces: [{ ...base.pieces[0]!, assignedAt: 'not-a-date' }] })).toBe('invalid');
  expect(check({ ...base, pieces: [{ ...base.pieces[0]!, updatedAt: 'not-a-date' }] })).toBe('invalid');
  expect(check({ ...base, sessions: [{ ...base.sessions[0]!, observedAt: 'not-a-date' }, base.sessions[1]!] })).toBe('invalid');
  expect(check({ ...base, reviewRounds: [{ ...base.reviewRounds[0]!, apiReviewRequestedAt: 'not-a-date' }] })).toBe('invalid');
  expect(check({ ...base, costCheckpoints: [{ ...base.costCheckpoints[0]!, createdAt: 'not-a-date' }] })).toBe('invalid');
  expect(check({ ...base, conflictStage: { ...base.conflictStage!, startedAt: 'not-a-date' } })).toBe('invalid');
  expect(check({ ...base, conflictAttempts: [{ ...base.conflictAttempts[0]!, createdAt: 'not-a-date' }] })).toBe('invalid');
  expect(check({
    ...base,
    conflictAttempts: [{ ...base.conflictAttempts[0]!, outcome: 'resolved', problemCode: null, problemNote: 'unexpected note' }],
  })).toBe('invalid');
  expect(check({ ...base, effects: [{ ...base.effects[0]!, reservedAt: 'not-a-date' }] })).toBe('invalid');
  expect(check({ ...base, activity: [{ ...base.activity[0]!, occurredAt: 'not-a-date' }] })).toBe('invalid');

  // Optional fields: Azure DevOps with null project, piece with prNumber but null prUrl, conflictStage with omitted manualRecheck
  db.exec(`
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo-ado-null','azure_devops','dev.azure.com','org','ado-null','https://dev.azure.com/org/_git/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,generation,connected_at)
      VALUES ('conn-ado-null','repo-ado-null','alice','identity-local',2,1);
  `);
  const adoNullProject: RunConnection = {
    id: 'conn-ado-null',
    repoId: 'repo-ado-null',
    generation: 2,
    grantId: 'grant-ado-null',
    provider: 'azure_devops',
    repositoryId: 'ado-null',
    scope: 'org',
    target: { host: 'dev.azure.com', scope: 'org', project: null, name: 'repo' },
    identityId: 'identity-local',
  };
  const { manualRecheck: _omitManualRecheck, ...stageWithoutManualRecheck } = base.conflictStage!;
  const optionalSnap: RunBranchSnapshot = {
    ...base,
    runId: 'run-optional-fields',
    provider: 'azure_devops',
    repository: { repositoryId: 'ado-null', owner: 'org', name: 'repo', defaultBranch: 'main' },
    pieces: [{ ...base.pieces[0]!, prUrl: null }],
    conflictStage: stageWithoutManualRecheck as NonNullable<RunBranchSnapshot['conflictStage']>,
  };
  expect(hydrateRunSnapshot({
    snapshot: optionalSnap,
    blobSha: shaOf('optional-fields'),
    connection: adoNullProject,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('inserted');
  expect(store.run('run-optional-fields')?.issueUrl).toBe('https://dev.azure.com/org//_workitems/edit/42');
  expect(store.pieces('run-optional-fields')[0]?.prUrl).toBeNull();
  expect(store.conflictStage('run-optional-fields')?.manualRecheck).toBe(false);
});

it('projects mirrored activity into run_activity_events idempotently with mirror: SHA-256 sourceVersion, notifies bus, and finalizes terminal runs', () => {
  const { store, clock } = fixture();
  const bus = createActivityEventBus();
  const activityIngest = createActivityIngest({ store, bus, now: () => clock.now });
  const received: ActivityStreamMessage[] = [];
  const runId = 'run-mirror-activity-1';
  const unsub = bus.subscribe(runId, (msg) => received.push(msg));

  const snap1 = makeSnapshot({
    runId,
    snapshotVersion: 4,
    status: { ...makeSnapshot().status, state: 'working' },
    activity: [
      { pieceId: null, kind: 'state', label: 'Planning', occurredAt: '2026-12-10T10:00:00.000Z' },
      { pieceId: 'p1', kind: 'note', label: 'Piece 1 started', occurredAt: '2026-12-10T10:02:00.000Z' },
    ],
  });

  expect(hydrateRunSnapshot({
    snapshot: snap1,
    blobSha: shaOf('snap1'),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
    activityIngest,
  })).toBe('inserted');

  const events1 = store.activityEvents(runId, { minLevel: 'trace', limit: 50 });
  expect(events1).toHaveLength(2);
  expect(events1[0]).toMatchObject({
    runtimeSource: 'engine',
    category: 'lifecycle',
    level: 3,
    title: 'Planning',
  });
  expect(events1[0]!.sourceVersion).toMatch(/^lifecycle:[0-9a-f]{64}$/);
  expect(events1[1]!.sourceVersion).toMatch(/^lifecycle:[0-9a-f]{64}$/);
  expect(store.run(runId)?.activityFinalizedAt).toBeNull();
  expect(received.filter((m) => m.type === 'event')).toHaveLength(2);
  expect(received.some((m) => m.type === 'done')).toBe(false);

  // Re-hydrating with a bumped version containing the same activity rows + 1 new row inserts ONLY the 1 new row
  const snap2 = makeSnapshot({
    runId,
    snapshotVersion: 5,
    updatedAt: '2026-12-10T10:10:00.000Z',
    status: { ...makeSnapshot().status, state: 'completed' },
    activity: [
      ...snap1.activity,
      { pieceId: null, kind: 'state', label: 'Completed', occurredAt: '2026-12-10T10:10:00.000Z' },
    ],
  });

  expect(hydrateRunSnapshot({
    snapshot: snap2,
    blobSha: shaOf('snap2'),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
    activityIngest,
  })).toBe('updated');
  unsub();

  const events2 = store.activityEvents(runId, { minLevel: 'trace', limit: 50 });
  expect(events2).toHaveLength(3);
  expect(store.run(runId)?.activityFinalizedAt).toBe(Date.parse('2026-12-10T10:10:00.000Z'));
  expect(received.filter((m) => m.type === 'event')).toHaveLength(3);
  expect(received.at(-1)).toEqual({ type: 'done', runId, state: 'completed', finalized: true });
});

it('does not duplicate lifecycle activity when a local owned run steps down to mirrored and hydrates its own history', () => {
  const { store, clock } = fixture();
  const bus = createActivityEventBus();
  const activityIngest = createActivityIngest({ store, bus, now: () => clock.now });
  clock.now = Date.parse('2026-12-10T10:00:00.000Z');
  const localRunId = store.createRun({
    requesterId: 'alice',
    connectionId: 'conn-local',
    repoId: 'repo-local',
    identityId: 'identity-local',
    connectionGeneration: 3,
    copilotAccountId: 'cop-1',
    repoOwner: 'org',
    repoName: 'repo',
    providerRepoId: '777',
    defaultBranch: 'main',
    requesterLogin: 'alice',
    requesterGithubId: '14',
    workItemKey: '42',
    parentIssueNumber: 42,
    title: 'Owned then stepped down',
    issueUrl: 'https://github.com/org/repo/issues/42',
    workMode: 'github_managed',
    planner: { model: 'gpt-5', reasoningEffort: null },
    implementer: { model: 'auto', reasoningEffort: null },
    reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
    merger: { model: 'auto', reasoningEffort: null },
    ownerDeviceId: 'device-local-a',
    ownerDeviceName: 'Local A',
  });
  store.addActivity(localRunId, 'note', 'Shared note');
  store.addActivity(localRunId, 'tool', 'Edited files');
  store.appendActivityEvent({
    runId: localRunId,
    pieceId: null,
    sessionRowId: 'local-sess-1',
    runtimeSource: 'factory_managed',
    eventId: 'tool:tc-local-1',
    sourceVersion: 'sdk:local-sess-1:tool.execution_start:ev-1',
    sdkType: 'tool.execution_start',
    category: 'tool',
    level: 3,
    status: 'running',
    title: 'edit · started',
    payload: { toolName: 'edit' },
    occurredAt: clock.now,
  });
  const beforeStepDown = store.activityEvents(localRunId, { minLevel: 'trace', limit: 50 });
  expect(beforeStepDown).toHaveLength(2);

  const remoteSnap = makeSnapshot({
    runId: localRunId,
    snapshotVersion: 3,
    activity: [
      { pieceId: null, kind: 'note', label: 'Shared note', occurredAt: '2026-12-10T10:00:00.000Z' },
      { pieceId: null, kind: 'tool', label: 'Edited files', occurredAt: '2026-12-10T10:00:00.000Z' },
      { pieceId: null, kind: 'turn_started', label: 'Turn started', occurredAt: '2026-12-10T10:00:00.000Z' },
    ],
  });
  expect(hydrateRunSnapshot({
    snapshot: remoteSnap,
    blobSha: shaOf('step-down'),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
    activityIngest,
  })).toBe('stepped_down');

  const afterStepDown = store.activityEvents(localRunId, { minLevel: 'trace', limit: 50 });
  expect(afterStepDown.filter((e) => e.title === 'Shared note')).toHaveLength(1);
  // Local SDK history suppresses historical coarse tool/turn_started entries at or before the local SDK watermark
  expect(afterStepDown.some((e) => e.sdkType === 'engine.tool' || e.sdkType === 'engine.turn_started')).toBe(false);

  // Subsequent remote coarse activity produced by the new owner AFTER step-down IS projected cleanly
  const laterRemoteSnap = makeSnapshot({
    runId: localRunId,
    snapshotVersion: 4,
    updatedAt: '2026-12-10T10:15:00.000Z',
    activity: [
      { pieceId: null, kind: 'note', label: 'Shared note', occurredAt: '2026-12-10T10:00:00.000Z' },
      { pieceId: null, kind: 'tool', label: 'Edited files', occurredAt: '2026-12-10T10:00:00.000Z' },
      { pieceId: 'p1', kind: 'tool', label: 'Ran a command', occurredAt: '2026-12-10T10:15:00.000Z' },
    ],
  });
  expect(hydrateRunSnapshot({
    snapshot: laterRemoteSnap,
    blobSha: shaOf('step-down-later'),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
    activityIngest,
  })).toBe('updated');
  const afterLaterUpdate = store.activityEvents(localRunId, { minLevel: 'trace', limit: 50 });
  expect(afterLaterUpdate.filter((e) => e.sdkType === 'engine.tool').map((e) => e.title)).toEqual(['Ran a command']);

  // A fresh mirrored device with no local SDK history still preserves coarse tool/turn entries
  const fresh = fixture();
  const freshSnap = makeSnapshot({
    runId: 'run-fresh-mirror-coarse',
    snapshotVersion: 2,
    activity: [
      { pieceId: null, kind: 'state', label: 'Working', occurredAt: '2026-12-10T10:00:00.000Z' },
      { pieceId: null, kind: 'tool', label: 'Edited files', occurredAt: '2026-12-10T10:01:00.000Z' },
    ],
  });
  expect(hydrateRunSnapshot({
    snapshot: freshSnap,
    blobSha: shaOf('fresh-coarse'),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store: fresh.store,
  })).toBe('inserted');
  const freshEvents = fresh.store.activityEvents('run-fresh-mirror-coarse', { minLevel: 'trace', limit: 50 });
  expect(freshEvents.map((e) => e.sdkType)).toEqual(['engine.state_changed', 'engine.tool']);
});
