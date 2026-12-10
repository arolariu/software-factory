import { createHash } from 'node:crypto';
import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { RUN_SNAPSHOT_MAX_BYTES, type RunBranchSnapshot } from '../../shared/branch-metadata.js';
import { migrate } from '../persistence/migrations.js';
import { createRunEffects } from '../persistence/run-effects.js';
import { createRunStore, type NewRun } from '../persistence/run-store.js';
import type { RunConnection } from './capabilities.js';
import { hydrateRunBlob } from './snapshot-hydrator.js';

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

function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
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
  const rawText = JSON.stringify(snapshot);
  const blobSha = shaOf(rawText);

  const outcome = hydrateRunBlob({
    rawText,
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
  expect(hydrateRunBlob({
    rawText,
    blobSha,
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('ignored');

  const newer = makeSnapshot({ snapshotVersion: 5, status: { ...snapshot.status, state: 'ready_for_review' } });
  const newerText = JSON.stringify(newer);
  expect(hydrateRunBlob({
    rawText: newerText,
    blobSha: shaOf(newerText),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('updated');
  expect(store.run('run-remote-1')).toMatchObject({ state: 'ready_for_review', snapshotVersion: 5 });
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
  const rawText = JSON.stringify(snapshot);
  const outcome = hydrateRunBlob({
    rawText,
    blobSha: shaOf(rawText),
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

it('returns invalid without touching SQLite for oversized, malformed, or wrong-repositoryId blobs (Review Focus #4)', () => {
  const { db, store } = fixture();
  const countRuns = () => (db.prepare('SELECT count(*) AS c FROM runs').get() as { c: number }).c;

  // 1. Oversized (> 512 KiB)
  const oversized = JSON.stringify({
    ...makeSnapshot(),
    workItem: { ...makeSnapshot().workItem, title: 'x'.repeat(RUN_SNAPSHOT_MAX_BYTES + 1024) },
  });
  expect(hydrateRunBlob({
    rawText: oversized,
    blobSha: shaOf(oversized),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('invalid');
  expect(countRuns()).toBe(0);

  // 2. Malformed JSON / invalid schema
  expect(hydrateRunBlob({
    rawText: '{not valid json',
    blobSha: shaOf('{not valid json'),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('invalid');
  expect(hydrateRunBlob({
    rawText: JSON.stringify({ schemaVersion: 1, kind: 'software-factory-run', runId: 'bad-run' }),
    blobSha: shaOf('bad'),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('invalid');
  expect(countRuns()).toBe(0);

  // 3. Wrong repositoryId
  const wrongRepo = makeSnapshot({
    runId: 'run-wrong-repo',
    repository: { repositoryId: '999', owner: 'other', name: 'repo', defaultBranch: 'main' },
  });
  const wrongRepoText = JSON.stringify(wrongRepo);
  expect(hydrateRunBlob({
    rawText: wrongRepoText,
    blobSha: shaOf(wrongRepoText),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('invalid');
  expect(countRuns()).toBe(0);

  // 4. Sibling valid blob still hydrates cleanly after invalid blobs
  const valid = makeSnapshot({ runId: 'run-valid-sibling' });
  const validText = JSON.stringify(valid);
  expect(hydrateRunBlob({
    rawText: validText,
    blobSha: shaOf(validText),
    connection,
    requesterId: 'alice',
    localInstanceId: 'device-local-a',
    store,
  })).toBe('inserted');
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
  expect(hydrateRunBlob({
    rawText: JSON.stringify(sameEpoch),
    blobSha: shaOf(JSON.stringify(sameEpoch)),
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
  const takeoverText = JSON.stringify(takeover);
  expect(hydrateRunBlob({
    rawText: takeoverText,
    blobSha: shaOf(takeoverText),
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
          ...base.revisions[0]!.plan,
          pieces: [
            {
              ...base.revisions[0]!.plan.pieces[0]!,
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

  const rawText = JSON.stringify(spoofed);
  expect(hydrateRunBlob({
    rawText,
    blobSha: shaOf(rawText),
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
