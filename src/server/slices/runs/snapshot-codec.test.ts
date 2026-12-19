import { describe, expect, it } from 'vitest';
import {
  parseRunBranchSnapshot,
  RUN_SNAPSHOT_MAX_ACTIVITY,
  RUN_SNAPSHOT_MAX_BYTES,
} from '../../../shared/slices/artifacts/branch-metadata.js';
import type { FactoryInstanceIdentity } from '../settings/types.js';
import { serializeRunSnapshot, type SerializablePiece, type SerializeRunSnapshotInput } from './snapshot-codec.js';
import type {
  ActivityRecord,
  ConflictAttemptRecord,
  ConflictStageRecord,
  EffectRecord,
  RevisionRecord,
  RoundRecord,
  RunCostCheckpoint,
  RunRecord,
  SessionRecord,
} from './types.js';

const instance: FactoryInstanceIdentity = {
  instanceId: 'device-uuid-1',
  deviceLabel: 'Alex-Desktop',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run-550e8400-e29b-41d4-a716-446655440000',
    requesterId: 'local-secret-user-id',
    connectionId: 'local-secret-connection-id',
    repoId: 'local-secret-repo-id',
    identityId: 'local-secret-identity-id',
    connectionGeneration: 7,
    copilotAccountId: 'local-secret-copilot-account-id',
    repoOwner: 'arolariu',
    repoName: 'software-factory',
    providerRepoId: '123456789',
    defaultBranch: 'main',
    requesterLogin: 'arolariu',
    requesterGithubId: '12345',
    workItemKey: '42',
    parentIssueNumber: 42,
    title: 'Add cross-device metadata sync',
    issueUrl: 'https://github.com/arolariu/software-factory/issues/42',
    workMode: 'github_managed',
    customInstructions: 'Follow ADR 0021 strictly.',
    planner: { model: 'claude-opus-4.6', reasoningEffort: 'high' },
    implementer: { model: 'gpt-5.3-codex', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4.6', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5.3-codex', reasoningEffort: null },
    conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    state: 'working',
    resumeState: null,
    attentionCode: null,
    attentionNote: null,
    pendingFeedback: 'Please split migration from service logic.',
    planCorrectionUsed: true,
    pull: {
      number: 118,
      url: 'https://github.com/arolariu/software-factory/pull/118',
      headSha: 'deadbeef0123456789abcdef0123456789abcdef',
      draft: true,
    },
    nextPollAt: 1_700_000_090_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    syncMode: 'owned',
    ownerDeviceId: 'device-uuid-1',
    ownerDeviceName: 'Alex-Desktop',
    ownershipEpoch: 2,
    snapshotVersion: 7,
    syncedSnapshotVersion: 6,
    legacyFreeTextRedacted: false,
    remoteBlobSha: '0123456789abcdef0123456789abcdef01234567',
    activityFinalizedAt: null,
    ...overrides,
  };
}

function makeRevision(overrides: Partial<RevisionRecord> = {}): RevisionRecord {
  return {
    runId: 'run-550e8400-e29b-41d4-a716-446655440000',
    revision: 1,
    plan: {
      schemaVersion: 2,
      issueNumber: 42,
      summary: 'Implement cross-device snapshot codec.',
      goal: 'Sync run state safely across devices.',
      nonGoals: ['Multi-tenant sharing'],
      constraints: ['ADR 0021'],
      risks: [{ risk: 'Oversized snapshot', mitigation: 'Trim activity' }],
      pieces: [
        {
          id: 'p1',
          title: 'Codec',
          scope: 'Serialize run snapshots.',
          targetPaths: ['src/server/runs/snapshot-codec.ts'],
          acceptanceChecks: ['Validates against RunBranchSnapshot'],
          verification: ['npx vitest run'],
          dependsOn: [],
          visualEvidenceRequired: false,
        },
      ],
    },
    headSha: 'abc1234567890abcdef1234567890abcdef12345',
    outsideFiles: 0,
    decision: 'approve',
    feedback: 'Looks great.',
    decidedAt: 1_700_000_020_000,
    createdAt: 1_700_000_010_000,
    ...overrides,
  };
}

function makePiece(overrides: Partial<SerializablePiece> = {}): SerializablePiece {
  return {
    runId: 'run-550e8400-e29b-41d4-a716-446655440000',
    pieceId: 'p1',
    ordinal: 1,
    title: 'Codec',
    scope: 'Serialize run snapshots.',
    acceptanceChecks: ['Validates against RunBranchSnapshot'],
    dependsOn: [],
    state: 'implementing',
    blocker: null,
    issueNumber: 43,
    issueId: 'I_43',
    issueUrl: 'https://github.com/arolariu/software-factory/issues/43',
    prNumber: 118,
    prUrl: 'https://github.com/arolariu/software-factory/pull/118',
    headSha: 'deadbeef0123456789abcdef0123456789abcdef',
    headRef: 'copilot/fix-42',
    roundsUsed: 1,
    openFindings: 0,
    checks: 'passed',
    checksPassed: 3,
    checksTotal: 3,
    checksWaitStartedAt: 1_700_000_030_000,
    assignedAt: 1_700_000_025_000,
    attempts: 2,
    retryGuidance: 'Preserve deterministic ordering.',
    updatedAt: 1_700_000_055_000,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 'sess-1',
    runId: 'run-550e8400-e29b-41d4-a716-446655440000',
    pieceId: 'p1',
    role: 'implementer',
    workMode: 'github_managed',
    model: 'gpt-5.3-codex',
    modelSource: 'provider',
    reasoningEffort: null,
    sessionId: 'task-101',
    sessionUrl: 'https://github.com/arolariu/software-factory/copilot/tasks/task-101',
    headSha: 'deadbeef0123456789abcdef0123456789abcdef',
    pendingTurnId: 'turn-1',
    providerState: 'in_progress',
    observedAt: 1_700_000_050_000,
    readMarker: 1_700_000_045_000,
    turnEndedAt: null,
    active: true,
    usageSource: 'tasks_api',
    usage: { aiCredits: 1.5, premiumRequests: 2 },
    createdAt: 1_700_000_025_000,
    updatedAt: 1_700_000_050_000,
    ...overrides,
  };
}

function makeRound(overrides: Partial<RoundRecord> = {}): RoundRecord {
  return {
    runId: 'run-550e8400-e29b-41d4-a716-446655440000',
    pieceId: 'p1',
    attempt: 1,
    headSha: 'deadbeef0123456789abcdef0123456789abcdef',
    reviewerSession: 'sess-1',
    state: 'concluded',
    counted: true,
    verdict: {
      schemaVersion: 2,
      pieceId: 'p1',
      round: 1,
      headSha: 'deadbeef0123456789abcdef0123456789abcdef',
      verdict: 'approve',
      criteriaChecks: [{ index: 1, status: 'pass', evidence: 'Schema passes.' }],
      findings: [],
    },
    commentId: 'IC_99',
    followUpRef: null,
    apiReviewStatus: 'completed',
    apiReviewHeadSha: 'deadbeef0123456789abcdef0123456789abcdef',
    apiReviewProviderRef: 'rev-1',
    apiReviewRequestedAt: 1_700_000_035_000,
    apiReviewCompletedAt: 1_700_000_040_000,
    apiReviewReason: null,
    apiReviewFindingCount: 0,
    createdAt: 1_700_000_035_000,
    updatedAt: 1_700_000_040_000,
    ...overrides,
  };
}

function makeCostCheckpoint(overrides: Partial<RunCostCheckpoint> = {}): RunCostCheckpoint {
  return {
    runId: 'run-550e8400-e29b-41d4-a716-446655440000',
    stage: 'implementation',
    runSessionId: 'sess-1',
    source: 'tasks_api',
    sourceId: 'task-101',
    usage: { aiCredits: 1.5, premiumRequests: 2 },
    sourceCoverage: { aiCredits: 1.5, premiumRequests: 2 },
    observationMarker: 1_700_000_050_000,
    createdAt: 1_700_000_045_000,
    updatedAt: 1_700_000_050_000,
    ...overrides,
  };
}

function makeConflictStage(overrides: Partial<ConflictStageRecord> = {}): ConflictStageRecord {
  return {
    runId: 'run-550e8400-e29b-41d4-a716-446655440000',
    outcome: 'resolved',
    attempts: 1,
    maxAttempts: 3,
    expectedBaseSha: 'ba5e000000000000000000000000000000000000',
    expectedHeadSha: 'deadbeef0123456789abcdef0123456789abcdef',
    testMergeBaseSha: 'ba5e000000000000000000000000000000000000',
    testMergeSha: 'feedface00000000000000000000000000000000',
    startedAt: 1_700_000_040_000,
    deadlineAt: 1_700_001_840_000,
    problemCode: null,
    manualRecheck: false,
    updatedAt: 1_700_000_055_000,
    ...overrides,
  };
}

function makeConflictAttempt(overrides: Partial<ConflictAttemptRecord> = {}): ConflictAttemptRecord {
  return {
    runId: 'run-550e8400-e29b-41d4-a716-446655440000',
    attempt: 1,
    trigger: 'owner',
    guidance: 'Keep base branch migration order.',
    mergerModel: 'gpt-5.3-codex',
    observedModel: 'gpt-5.3-codex',
    expectedBaseSha: 'ba5e000000000000000000000000000000000000',
    expectedHeadSha: 'deadbeef0123456789abcdef0123456789abcdef',
    state: 'completed',
    outcome: 'resolved',
    problemCode: null,
    problemNote: null,
    createdAt: 1_700_000_041_000,
    updatedAt: 1_700_000_055_000,
    ...overrides,
  };
}

function makeEffect(overrides: Partial<EffectRecord> = {}): EffectRecord {
  return {
    id: 'eff-1',
    runId: 'run-550e8400-e29b-41d4-a716-446655440000',
    pieceId: 'p1',
    kind: 'post_comment',
    subject: 'comment:plan',
    state: 'confirmed',
    providerRef: 'IC_99',
    problemCode: null,
    connectionGeneration: 7,
    attempts: 1,
    reservedAt: 1_700_000_020_000,
    updatedAt: 1_700_000_021_000,
    ...overrides,
  };
}

describe('serializeRunSnapshot', () => {
  it.each(['failed', 'discarded'] as const)('pins the first planner, the hold and native evidence through %s review retries', (state) => {
    const run = makeRun();
    const publication = run.pull!.headSha;
    const nativeHead = 'b'.repeat(40);
    const earlierDocument = 'c'.repeat(40);
    const base = 'a'.repeat(40);
    const makeRow = (id: string, overrides: Partial<SessionRecord>) => makeSession({
      id, active: false, role: 'reviewer', usage: null, usageSource: null, ...overrides,
    });
    const source = makeRound({ attempt: 1, reviewerSession: 'first', state: 'followed_up', apiReviewHeadSha: nativeHead,
      apiReviewReason: `FEEDBACK_${'d'.repeat(64)}`, apiReviewFindingCount: 1 });
    const failed = makeRound({ attempt: 2, headSha: nativeHead, reviewerSession: 'failed', state: 'failed',
      verdict: null, apiReviewStatus: null, apiReviewHeadSha: null, apiReviewProviderRef: null,
      apiReviewRequestedAt: null, apiReviewCompletedAt: null, apiReviewFindingCount: null,
      followUpRef: `unchanged:${nativeHead}:${earlierDocument}` });
    const retry = { ...failed, attempt: 3, headSha: earlierDocument, reviewerSession: 'retry', state,
      followUpRef: `unchanged:${nativeHead}:${publication}` };
    const missing = Array.from({ length: 201 }, (_, index) => ({
      ...failed, attempt: index + 4, headSha: publication, reviewerSession: `missing-${index}`, followUpRef: null,
    }));
    const latest = { ...failed, attempt: missing.length + 4, headSha: publication, reviewerSession: 'current', state: 'reviewing' as const,
      followUpRef: null };
    const input: SerializeRunSnapshotInput = {
      run, instance, now: run.updatedAt, revisions: [makeRevision()], effects: [], conflictStage: null,
      conflictAttempts: [], costCheckpoints: [], activity: [],
      pieces: [makePiece({ state: 'in_review', reviewControl: { version: 2, pieceStartSha: base,
        ownerCycles: 0, automaticClosed: true, lastUnchangedFixAttempt: 1, decision: null } }), makePiece({ pieceId: 'z', ordinal: 2 })],
      phaseHold: { id: 'scope', pass: 'review_piece', pieceId: 'p1', sessionRowId: 'current', attempt: latest.attempt,
        startSha: publication, observedHeadSha: 'e'.repeat(40), baseSha: null,
        cause: 'PHASE_SCOPE_INVALID', pullNumber: 118, branchName: 'topic', paths: ['src/other.ts'] },
      sessions: [
        makeRow('z-planner', { pieceId: null, role: 'planner', headSha: null }),
        makeRow('a-replan', { pieceId: null, role: 'planner', headSha: 'f'.repeat(40) }),
        makeRow('first', {}), makeRow('failed', { headSha: nativeHead }), makeRow('retry', { headSha: earlierDocument }),
        ...missing.map((r) => makeRow(r.reviewerSession, { headSha: publication })),
        makeRow('current', {}), ...Array.from({ length: 510 }, (_, i) =>
          makeRow(`old-${i}`, { pieceId: 'z', createdAt: run.updatedAt + i })),
      ],
      rounds: [source, failed, retry, ...missing, latest, ...Array.from({ length: 220 }, (_, i) =>
        makeRound({ pieceId: 'z', attempt: i + 1, reviewerSession: `old-${i}`, verdict: null }))],
    };
    const { snapshot, bytes } = serializeRunSnapshot(input);
    expect(bytes.length).toBeLessThanOrEqual(512 * 1024);
    expect(snapshot.phaseHold).toEqual(input.phaseHold);
    expect(snapshot.sessions.find((s) => s.role === 'planner')).toMatchObject({ id: 'z-planner', headSha: null });
    const retained = snapshot.reviewRounds.filter((r) => r.pieceId === 'p1');
    expect(retained.find((r) => r.attempt === 1)).toMatchObject({
      apiReviewStatus: 'completed', apiReviewReason: source.apiReviewReason, apiReviewProviderRef: 'rev-1',
      apiReviewHeadSha: nativeHead, apiReviewFindingCount: 1, verdict: source.verdict,
    });
    expect(retained.find((r) => r.attempt === 2)).toMatchObject({
      headSha: nativeHead, followUpRef: `unchanged:${nativeHead}:${earlierDocument}`,
    });
    expect(retained.find((r) => r.attempt === 3)).toMatchObject({
      state, verdict: null, apiReviewStatus: null, followUpRef: `unchanged:${nativeHead}:${publication}`,
    });
    expect(retained.at(-1)?.attempt).toBe(205);
    const ids = new Set(snapshot.sessions.map((s) => s.id));
    expect(snapshot.reviewRounds.every((r) => ids.has(r.reviewerSession))).toBe(true);
    expect(() => serializeRunSnapshot({
      ...input, phaseHold: { ...input.phaseHold!, startSha: input.phaseHold!.observedHeadSha },
    })).toThrow('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    expect(() => serializeRunSnapshot({
      ...input, rounds: input.rounds.filter((round) => round !== failed),
    })).toThrow('ARTIFACT_BRANCH_NEEDS_RECOVERY');
  });

  it('fails explicitly rather than dropping required cost sessions, an effect or active evidence', () => {
    const run = makeRun();
    const input: SerializeRunSnapshotInput = {
      run, instance, now: run.updatedAt, revisions: [makeRevision()], effects: [], conflictStage: null,
      conflictAttempts: [], costCheckpoints: [], activity: [], rounds: [],
      pieces: [makePiece({ reviewControl: { version: 1, pieceStartSha: null, ownerCycles: 0, automaticClosed: false,
        lastUnchangedFixAttempt: null, decision: null } })], sessions: [],
    };
    const sessions = Array.from({ length: 501 }, (_, i) => makeSession({ id: `s-${i}`, active: false }));
    expect(() => serializeRunSnapshot({ ...input, sessions,
      costCheckpoints: sessions.map((s) => makeCostCheckpoint({ runSessionId: s.id })) })).toThrow('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    expect(() => serializeRunSnapshot({ ...input,
      effects: Array.from({ length: 1001 }, (_, i) => makeEffect({ id: `e-${i}` })) })).toThrow('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    expect(() => serializeRunSnapshot({ ...input, sessions: sessions.slice(0, 400).map((s) =>
      ({ ...s, sessionUrl: `https://example.test/${'x'.repeat(2_000)}` })) })).toThrow('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    const current = makeSession({ id: 'latest', role: 'reviewer', active: true, usage: null, usageSource: null });
    const historical = makeSession({ id: 'old', role: 'reviewer', active: false, usage: null, usageSource: null });
    const rounds = [makeRound({ reviewerSession: historical.id, state: 'discarded' }),
      makeRound({ reviewerSession: current.id, state: 'reviewing', attempt: 2, verdict: null })];
    const { snapshot } = serializeRunSnapshot({ ...input, rounds, sessions: [...sessions.slice(0, 499), current, historical] });
    expect(snapshot.reviewRounds.map((r) => r.attempt)).toEqual([2]);
    expect(snapshot.sessions).toHaveLength(500);
    expect(() => serializeRunSnapshot({ ...input, phaseHold: {
      id: 'hold', pass: 'implement_piece', sessionRowId: 'lost', pieceId: 'p1', attempt: null, startSha: null,
      observedHeadSha: 'd'.repeat(40), branchName: 'topic', baseSha: null, pullNumber: 118,
      cause: 'PHASE_DIFF_INCOMPLETE', paths: [],
    } })).toThrow('ARTIFACT_BRANCH_NEEDS_RECOVERY');
  });

  it('emits allow-listed RunBranchSnapshot passing parseRunBranchSnapshot with zero local keys or secrets', () => {
    const run = makeRun();
    const activity: ActivityRecord[] = [
      { id: 1, runId: run.id, pieceId: null, kind: 'state', label: 'Planning', occurredAt: 1_700_000_000_000 },
      { id: 2, runId: run.id, pieceId: 'p1', kind: 'note', label: 'Piece started', occurredAt: 1_700_000_025_000 },
    ];
    const closedPrs = new Map([['p1', [{ number: 110, url: 'https://github.com/arolariu/software-factory/pull/110' }]]]);

    const { snapshot, bytes } = serializeRunSnapshot({
      run,
      revisions: [makeRevision()],
      pieces: [makePiece()],
      closedPrs,
      sessions: [makeSession()],
      rounds: [makeRound()],
      costCheckpoints: [makeCostCheckpoint()],
      conflictStage: makeConflictStage(),
      conflictAttempts: [makeConflictAttempt()],
      effects: [makeEffect()],
      activity,
      instance,
      now: 1_700_000_065_000,
    });

    const jsonText = bytes.toString('utf8');
    const parsed = parseRunBranchSnapshot(jsonText, {
      provider: 'github',
      repositoryId: run.providerRepoId,
      runId: run.id,
    });
    expect(parsed).toEqual(snapshot);
    expect(snapshot.config.customInstructions).toBe('Follow ADR 0021 strictly.');
    expect(snapshot.status.pendingFeedback).toBe('Please split migration from service logic.');
    expect(snapshot.pieces[0]?.retryGuidance).toBe('Preserve deterministic ordering.');
    expect(snapshot.pieces[0]?.closedPrs).toEqual([
      { number: 110, url: 'https://github.com/arolariu/software-factory/pull/110' },
    ]);
    expect(snapshot.conflictStage).toMatchObject({ outcome: 'resolved', attempts: 1 });
    expect(snapshot.conflictAttempts).toHaveLength(1);
    expect(snapshot.conflictAttempts[0]?.guidance).toBe('Keep base branch migration order.');
    expect(snapshot.costCheckpoints).toHaveLength(1);
    expect(snapshot.effects).toEqual([
      expect.objectContaining({
        id: 'eff-1',
        pieceId: 'p1',
        kind: 'post_comment',
        subject: 'comment:plan',
        state: 'confirmed',
        providerRef: 'IC_99',
      }),
    ]);

    for (const forbidden of [
      'requesterId',
      'connectionId',
      'identityId',
      'copilotAccountId',
      'repoId',
      'connectionGeneration',
      'userId',
      'syncMode',
      'remoteBlobSha',
      'nextPollAt',
      'local-secret-user-id',
      'local-secret-connection-id',
      'local-secret-repo-id',
      'local-secret-identity-id',
      'local-secret-copilot-account-id',
    ]) {
      expect(jsonText).not.toContain(forbidden);
    }
  });

  it('normalizes empty customInstructions, retryGuidance, pendingFeedback, feedback, and guidance to null and falls back to instance identity', () => {
    const run = makeRun({
      customInstructions: '   ',
      pendingFeedback: '',
      ownerDeviceId: null,
      ownerDeviceName: null,
    });

    const { snapshot, bytes } = serializeRunSnapshot({
      run,
      revisions: [makeRevision({ feedback: '' })],
      pieces: [makePiece({ retryGuidance: '' })],
      sessions: [],
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [makeConflictAttempt({ guidance: '  ' })],
      effects: [],
      activity: [],
      instance,
      now: 1_700_000_065_000,
    });

    expect(snapshot.config.customInstructions).toBeNull();
    expect(snapshot.status.pendingFeedback).toBeNull();
    expect(snapshot.revisions[0]?.feedback).toBeNull();
    expect(snapshot.pieces[0]?.retryGuidance).toBeNull();
    expect(snapshot.conflictAttempts[0]?.guidance).toBeNull();
    expect(snapshot.ownership.deviceId).toBe(instance.instanceId);
    expect(snapshot.ownership.deviceName).toBe(instance.deviceLabel);
    expect(
      parseRunBranchSnapshot(bytes.toString('utf8'), {
        provider: 'github',
        repositoryId: run.providerRepoId,
        runId: run.id,
      }),
    ).toEqual(snapshot);
  });

  it('truncates activity > 100 entries to the latest 100 entries in chronological order deterministically', () => {
    const run = makeRun();
    // Provide entries in descending order (just like RunStore.activity) to prove chronological ordering.
    const activity: ActivityRecord[] = Array.from({ length: 140 }, (_, index) => {
      const n = 140 - index;
      return {
        id: n,
        runId: run.id,
        pieceId: null,
        kind: 'note',
        label: `Event #${n}`,
        occurredAt: 1_700_000_000_000 + n * 1_000,
      };
    });

    const first = serializeRunSnapshot({
      run,
      revisions: [],
      pieces: [],
      sessions: [],
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity,
      instance,
      now: 1_700_000_200_000,
    });
    const second = serializeRunSnapshot({
      run,
      revisions: [],
      pieces: [],
      sessions: [],
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [...activity].reverse(),
      instance,
      now: 1_700_000_200_000,
    });

    expect(first.snapshot.activity).toHaveLength(RUN_SNAPSHOT_MAX_ACTIVITY);
    expect(first.snapshot.activity[0]?.label).toBe('Event #41');
    expect(first.snapshot.activity.at(-1)?.label).toBe('Event #140');
    expect(first.bytes.equals(second.bytes)).toBe(true);
  });

  it('trims oldest activity entries when approaching 512 KiB and progressively compacts oversized valid runs instead of throwing', () => {
    const run = makeRun();
    // Build a large valid payload right near 512 KiB by combining 3 revisions with max-length plans and 100 long activity entries.
    const bigSummary = 'S'.repeat(39_000);
    const bigGoal = 'G'.repeat(39_000);
    const bigScope = 'C'.repeat(3_900);
    const bigPieces = Array.from({ length: 18 }, (_, i) => ({
      id: `p${i + 1}`,
      title: `Piece ${i + 1}`,
      scope: bigScope,
      acceptanceChecks: ['A'.repeat(1_000)],
      dependsOn: [],
    }));
    const largeRevisions: RevisionRecord[] = [1, 2, 3].map((rev) =>
      makeRevision({
        revision: rev,
        decision: rev === 2 ? 'approve' : rev === 1 ? 'request_changes' : null,
        decidedAt: rev === 3 ? null : 1_700_000_020_000,
        feedback: rev === 1 ? 'Please revise' : null,
        plan: {
          schemaVersion: 2,
          summary: bigSummary,
          goal: bigGoal,
          pieces: bigPieces,
        },
      }),
    );
    const activity: ActivityRecord[] = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      runId: run.id,
      pieceId: null,
      kind: 'note',
      label: `A${String(i + 1).padStart(3, '0')}-${'x'.repeat(185)}`,
      occurredAt: 1_700_000_000_000 + (i + 1) * 1_000,
    }));

    // Stage 1: Base with all 100 activity entries exceeds 512 KiB, while trimming activity fits under 512 KiB.
    const trimmed = serializeRunSnapshot({
      run,
      revisions: largeRevisions,
      pieces: [],
      sessions: [],
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity,
      instance,
      now: 1_700_000_200_000,
    });
    expect(trimmed.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(trimmed.snapshot.activity.length).toBeLessThan(100);
    expect(trimmed.snapshot.activity.at(-1)?.label).toBe(activity.at(-1)?.label);
    expect(
      parseRunBranchSnapshot(trimmed.bytes.toString('utf8'), {
        provider: 'github',
        repositoryId: run.providerRepoId,
        runId: run.id,
      }),
    ).toEqual(trimmed.snapshot);

    // Stages 2-4: Accumulated plan revisions + verbose review verdicts + conflict attempts exceed 512 KiB even with 0 activity.
    // Progressive compaction MUST succeed (<= 512 KiB), pass schema validation, and preserve critical run invariants.
    const hugePieces = Array.from({ length: 20 }, (_, i) => ({
      id: `p${i + 1}`,
      title: `Piece ${i + 1}`,
      scope: bigScope,
      targetPaths: [`src/piece-${i + 1}.ts`],
      acceptanceChecks: Array.from({ length: 10 }, () => 'K'.repeat(1_800)),
      verification: ['npx vitest run'],
      dependsOn: [],
    }));
    const oversizedRevisions: RevisionRecord[] = [1, 2, 3].map((rev) =>
      makeRevision({
        revision: rev,
        decision: rev === 2 ? 'approve' : rev === 1 ? 'request_changes' : null,
        decidedAt: rev === 3 ? null : 1_700_000_020_000,
        feedback: rev === 1 ? 'F'.repeat(3_500) : null,
        plan: {
          schemaVersion: 2,
          summary: `Rev-${rev}-${'S'.repeat(38_000)}`,
          goal: bigGoal,
          nonGoals: Array.from({ length: 10 }, () => 'N'.repeat(1_000)),
          constraints: Array.from({ length: 10 }, () => 'R'.repeat(1_000)),
          risks: Array.from({ length: 10 }, () => ({ risk: 'X'.repeat(500), mitigation: 'M'.repeat(500) })),
          pieces: hugePieces,
        },
      }),
    );
    const verboseFindings = Array.from({ length: 20 }, (_, i) => ({
      severity: 'high' as const,
      path: `src/file-${i}.ts`,
      line: i + 1,
      summary: 'V'.repeat(1_500),
      suggestion: 'U'.repeat(1_500),
    }));
    const verboseCriteria = Array.from({ length: 20 }, (_, i) => ({
      index: i + 1,
      status: 'pass' as const,
      evidence: 'E'.repeat(1_500),
    }));
    const rounds: RoundRecord[] = [
      makeRound({
        pieceId: 'p1',
        attempt: 1,
        verdict: {
          schemaVersion: 2,
          pieceId: 'p1',
          round: 1,
          headSha: 'a'.repeat(40),
          verdict: 'changes_requested',
          criteriaChecks: verboseCriteria,
          findings: verboseFindings,
        },
      }),
      makeRound({
        pieceId: 'p1',
        attempt: 2,
        verdict: {
          schemaVersion: 2,
          pieceId: 'p1',
          round: 2,
          headSha: 'b'.repeat(40),
          verdict: 'approve',
          criteriaChecks: verboseCriteria,
          findings: verboseFindings,
        },
      }),
    ];
    const conflictAttempts: ConflictAttemptRecord[] = [
      makeConflictAttempt({ attempt: 1, guidance: 'G'.repeat(3_500), outcome: 'failed', problemCode: 'MERGE_CONFLICT', problemNote: 'P'.repeat(3_500) }),
      makeConflictAttempt({ attempt: 2, guidance: 'Latest guidance', outcome: 'resolved', problemCode: null, problemNote: null }),
    ];
    const pieces = [makePiece({ pieceId: 'p1' })];
    const sessions = [makeSession()];
    const costCheckpoints = [makeCostCheckpoint()];
    const effects = [
      makeEffect({ id: 'eff-confirmed', state: 'confirmed', providerRef: 'IC_99' }),
      makeEffect({ id: 'eff-uncertain', state: 'uncertain', providerRef: null }),
    ];

    const compacted = serializeRunSnapshot({
      run,
      revisions: oversizedRevisions,
      pieces,
      sessions,
      rounds,
      costCheckpoints,
      conflictStage: makeConflictStage(),
      conflictAttempts,
      effects,
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });

    expect(compacted.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(
      parseRunBranchSnapshot(compacted.bytes.toString('utf8'), {
        provider: 'github',
        repositoryId: run.providerRepoId,
        runId: run.id,
      }),
    ).toEqual(compacted.snapshot);

    // Core invariants are preserved intact: ownership, state, PR, approved+latest revisions, pieces, sessions, costCheckpoints, effects.
    expect(compacted.snapshot.ownership).toMatchObject({
      deviceId: 'device-uuid-1',
      deviceName: 'Alex-Desktop',
      epoch: 2,
    });
    expect(compacted.snapshot.status.state).toBe('working');
    expect(compacted.snapshot.status.pull).toEqual(run.pull);
    expect(compacted.snapshot.revisions.map((r) => r.revision)).toEqual([2, 3]);
    expect(compacted.snapshot.revisions[0]?.decision).toBe('approve');
    expect(compacted.snapshot.pieces).toHaveLength(1);
    expect(compacted.snapshot.pieces[0]?.pieceId).toBe('p1');
    expect(compacted.snapshot.sessions).toHaveLength(1);
    expect(compacted.snapshot.costCheckpoints).toHaveLength(1);
    expect(compacted.snapshot.effects.map((e) => e.id)).toEqual(['eff-confirmed', 'eff-uncertain']);

    // Exercises compactPlan when optional plan/piece fields are absent and when multiple revisions are moderately sized (keeps optionals while clipping acceptanceChecks)
    const mediumRevisions: RevisionRecord[] = [1, 2].map((rev) =>
      makeRevision({
        revision: rev,
        decision: rev === 1 ? 'approve' : null,
        plan: {
          schemaVersion: 2,
          summary: `Medium-${rev}-${'S'.repeat(30_000)}`,
          goal: 'Short goal',
          nonGoals: ['NG'],
          constraints: ['C1'],
          risks: [{ risk: 'R1', mitigation: 'M1' }],
          pieces: Array.from({ length: 12 }, (_, i) => ({
            id: `m${i + 1}`,
            title: `Piece ${i + 1}`,
            scope: 'X'.repeat(3_500),
            targetPaths: [`src/m${i + 1}.ts`],
            acceptanceChecks: ['K'.repeat(1_800), 'L'.repeat(1_800)],
            verification: ['npm test'],
            dependsOn: [],
          })),
        },
      }),
    );
    const medium = serializeRunSnapshot({
      run,
      revisions: mediumRevisions,
      pieces,
      sessions,
      rounds: [
        makeRound({ pieceId: 'p1', attempt: 1, verdict: null }),
        makeRound({ pieceId: 'p1', attempt: 2, verdict: null }),
      ],
      costCheckpoints,
      conflictStage: null,
      conflictAttempts: [],
      effects,
      activity: Array.from({ length: 100 }, (_, i) => ({
        id: i + 1, runId: run.id, pieceId: null, kind: 'note' as const, label: 'Z'.repeat(300), occurredAt: 1_700_000_000_000 + i,
      })),
      instance,
      now: 1_700_000_200_000,
    });
    expect(medium.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);

    // Compacting a huge plan without optional fields exercises the undefined optional-field branches
    const bareOversizedRevisions: RevisionRecord[] = [1, 2, 3].map((rev) =>
      makeRevision({
        revision: rev,
        decision: rev === 2 ? 'approve' : null,
        plan: {
          schemaVersion: 2,
          summary: 'B'.repeat(39_000),
          pieces: Array.from({ length: 18 }, (_, i) => ({
            id: `b${i + 1}`,
            title: `Bare ${i + 1}`,
            scope: 'S'.repeat(3_900),
            acceptanceChecks: Array.from({ length: 8 }, () => 'C'.repeat(1_800)),
            dependsOn: [],
          })),
        },
      }),
    );
    const bareCompacted = serializeRunSnapshot({
      run,
      revisions: bareOversizedRevisions,
      pieces,
      sessions,
      rounds: [],
      costCheckpoints,
      conflictStage: null,
      conflictAttempts: [],
      effects,
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    expect(bareCompacted.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(compacted.snapshot.reviewRounds.some((r) => r.pieceId === 'p1' && r.attempt === 2 && r.verdict?.verdict === 'approve')).toBe(true);
  });

  it('Stage 2 compacts older review round verdicts before touching latest round or revisions', () => {
    const run = makeRun();
    const verboseFindings = Array.from({ length: 20 }, (_, i) => ({
      severity: 'medium' as const,
      path: `src/f-${i}.ts`,
      summary: 'S'.repeat(1_800),
      suggestion: 'T'.repeat(1_800),
    }));
    const verboseCriteria = Array.from({ length: 20 }, (_, i) => ({
      index: i + 1,
      status: 'fail' as const,
      evidence: 'E'.repeat(1_800),
    }));
    // 8 older rounds on p1 (~800 KiB total) + 1 latest round with distinct finding.
    const rounds: RoundRecord[] = Array.from({ length: 8 }, (_, idx) =>
      makeRound({
        pieceId: 'p1',
        attempt: idx + 1,
        verdict: {
          schemaVersion: 2,
          pieceId: 'p1',
          round: idx + 1,
          headSha: 'a'.repeat(40),
          verdict: 'changes_requested',
          criteriaChecks: verboseCriteria,
          findings: verboseFindings,
        },
      }),
    );
    rounds.push(
      makeRound({
        pieceId: 'p1',
        attempt: 9,
        verdict: {
          schemaVersion: 2,
          pieceId: 'p1',
          round: 9,
          headSha: 'b'.repeat(40),
          verdict: 'approve',
          criteriaChecks: [{ index: 1, status: 'pass', evidence: 'Latest check intact.' }],
          findings: [{ severity: 'low', path: 'src/latest.ts', summary: 'Keep latest', suggestion: 'Keep' }],
        },
      }),
    );

    const compacted = serializeRunSnapshot({
      run,
      revisions: [makeRevision()],
      pieces: [makePiece()],
      sessions: [makeSession()],
      rounds,
      costCheckpoints: [makeCostCheckpoint()],
      conflictStage: null,
      conflictAttempts: [],
      effects: [makeEffect()],
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });

    expect(compacted.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    // Older rounds had criteriaChecks & findings cleared, while latest round (attempt 9) remained completely intact!
    const older = compacted.snapshot.reviewRounds.find((r) => r.attempt === 1)!;
    expect(older.verdict?.verdict).toBe('changes_requested');
    expect(older.verdict?.findings).toEqual([]);
    expect(older.verdict?.criteriaChecks).toBeUndefined();
    const latest = compacted.snapshot.reviewRounds.find((r) => r.attempt === 9)!;
    expect(latest.verdict?.findings).toEqual([
      { severity: 'low', path: 'src/latest.ts', summary: 'Keep latest', suggestion: 'Keep' },
    ]);
    expect(latest.verdict?.criteriaChecks).toEqual([
      { index: 1, status: 'pass', evidence: 'Latest check intact.' },
    ]);
  });

  it('sorts multi-item collections deterministically, serializes verdict findings and null optional fields, clips oversized strings, and rejects invalid run data', () => {
    const run = makeRun({
      title: `Title ${'🚀'.repeat(600)}`,
      pull: null,
    });
    const rev1 = makeRevision({ revision: 1 });
    const rev2 = makeRevision({ revision: 2 });
    const p1 = makePiece({ pieceId: 'p1', ordinal: 1 });
    const p2 = makePiece({ pieceId: 'p2', ordinal: 2, closedPrs: [{ number: 55, url: 'https://github.com/arolariu/software-factory/pull/55' }] });
    const p2b = makePiece({ pieceId: 'p2b', ordinal: 2 });
    const s1 = makeSession({ id: 'sess-a', createdAt: 1_700_000_010_000, usage: null, usageSource: null });
    const s2 = makeSession({ id: 'sess-b', createdAt: 1_700_000_010_000 });
    const r1 = makeRound({
      pieceId: 'p1',
      attempt: 1,
      verdict: {
        schemaVersion: 2,
        pieceId: 'p1',
        round: 1,
        headSha: 'deadbeef0123456789abcdef0123456789abcdef',
        verdict: 'changes_requested',
        criteriaChecks: [{ index: 1, status: 'fail', evidence: 'Missing check.' }],
        findings: [{
          severity: 'high',
          criterionIndex: 1,
          path: 'src/a.ts',
          line: 12,
          summary: 'Missing guard',
          suggestion: 'Add guard',
        }],
      },
    });
    const r2 = makeRound({ pieceId: 'p1', attempt: 2, verdict: null });
    const r3 = makeRound({ pieceId: 'p2', attempt: 1, verdict: null });
    const c1 = makeCostCheckpoint({ stage: 'planning', runSessionId: 'sess-a', sourceCoverage: null, observationMarker: 10, createdAt: 10 });
    const c2 = makeCostCheckpoint({ stage: 'implementation', runSessionId: 'sess-b', observationMarker: 10, createdAt: 10 });
    const ca1 = makeConflictAttempt({ attempt: 1 });
    const ca2 = makeConflictAttempt({ attempt: 2 });
    const e1 = makeEffect({ id: 'eff-a', reservedAt: 1_700_000_020_000 });
    const e2 = makeEffect({ id: 'eff-b', reservedAt: 1_700_000_020_000 });

    const outA = serializeRunSnapshot({
      run,
      revisions: [rev2, rev1],
      pieces: [p2b, p2, p1],
      sessions: [s2, s1],
      rounds: [r3, r2, r1],
      costCheckpoints: [c2, c1],
      conflictStage: null,
      conflictAttempts: [ca2, ca1],
      effects: [e2, e1],
      activity: [
        { id: 2, runId: run.id, pieceId: null, kind: 'note', label: 'b', occurredAt: 1_700_000_010_000 },
        { id: 1, runId: run.id, pieceId: null, kind: 'note', label: 'a', occurredAt: 1_700_000_010_000 },
      ],
      instance,
      now: 1_700_000_200_000,
    });
    const outB = serializeRunSnapshot({
      run,
      revisions: [rev1, rev2],
      pieces: [p1, p2, p2b],
      sessions: [s1, s2],
      rounds: [r1, r2, r3],
      costCheckpoints: [c1, c2],
      conflictStage: null,
      conflictAttempts: [ca1, ca2],
      effects: [e1, e2],
      activity: [
        { id: 1, runId: run.id, pieceId: null, kind: 'note', label: 'a', occurredAt: 1_700_000_010_000 },
        { id: 2, runId: run.id, pieceId: null, kind: 'note', label: 'b', occurredAt: 1_700_000_010_000 },
      ],
      instance,
      now: 1_700_000_200_000,
    });

    expect(outA.bytes.equals(outB.bytes)).toBe(true);
    expect(outA.snapshot.workItem.title.length).toBeLessThanOrEqual(1024);
    expect(outA.snapshot.status.pull).toBeNull();
    expect(outA.snapshot.revisions.map((r) => r.revision)).toEqual([1, 2]);
    expect(outA.snapshot.pieces.map((p) => p.pieceId)).toEqual(['p1', 'p2', 'p2b']);
    expect(outA.snapshot.pieces[1]?.closedPrs).toEqual([
      { number: 55, url: 'https://github.com/arolariu/software-factory/pull/55' },
    ]);
    expect(outA.snapshot.sessions.map((s) => s.id)).toEqual(['sess-a', 'sess-b']);
    expect(outA.snapshot.reviewRounds.map((r) => `${r.pieceId}:${r.attempt}`)).toEqual(['p1:1', 'p1:2', 'p2:1']);
    expect(outA.snapshot.reviewRounds[0]?.verdict?.findings).toHaveLength(1);
    expect(outA.snapshot.conflictAttempts.map((a) => a.attempt)).toEqual([1, 2]);
    expect(outA.snapshot.effects.map((e) => e.id)).toEqual(['eff-a', 'eff-b']);
    expect(outA.snapshot.activity.map((a) => a.label)).toEqual(['a', 'b']);

    // Schema validation fails cleanly if a run has a malformed workItemKey.
    expect(() =>
      serializeRunSnapshot({
        run: makeRun({ workItemKey: 'not-a-number' }),
        revisions: [],
        pieces: [],
        sessions: [],
        rounds: [],
        costCheckpoints: [],
        conflictStage: null,
        conflictAttempts: [],
        effects: [],
        activity: [],
        instance,
        now: 1_700_000_200_000,
      }),
    ).toThrow(/schema validation/i);
  });

  it('redacts all 5 legacy free-text fields when legacyFreeTextRedacted is true while preserving structured metadata and cost checkpoints', () => {
    const run = makeRun({
      legacyFreeTextRedacted: true,
      customInstructions: 'PRIVATE-LEGACY-INSTRUCTIONS',
      pendingFeedback: 'PRIVATE-PENDING-FEEDBACK',
    });
    const rev = makeRevision({
      decision: 'request_changes',
      feedback: 'PRIVATE-REVISION-FEEDBACK',
    });
    const piece = makePiece({
      retryGuidance: 'PRIVATE-PIECE-GUIDANCE',
    });
    const attempt = makeConflictAttempt({
      guidance: 'PRIVATE-CONFLICT-GUIDANCE',
      outcome: 'resolved',
    });
    const session = makeSession();
    const round = makeRound({
      verdict: {
        schemaVersion: 2,
        pieceId: 'p1',
        round: 1,
        headSha: 'deadbeef0123456789abcdef0123456789abcdef',
        verdict: 'approve',
        findings: [],
      },
    });
    const checkpoint = makeCostCheckpoint();
    const conflictStage = makeConflictStage();
    const effect = makeEffect();
    const activity: ActivityRecord[] = [{
      id: 1,
      runId: run.id,
      pieceId: 'p1',
      kind: 'state',
      label: 'Working',
      occurredAt: 1_700_000_010_000,
    }];

    const { snapshot, bytes } = serializeRunSnapshot({
      run,
      revisions: [rev],
      pieces: [piece],
      sessions: [session],
      rounds: [round],
      costCheckpoints: [checkpoint],
      conflictStage,
      conflictAttempts: [attempt],
      effects: [effect],
      activity,
      instance,
      now: 1_700_000_065_000,
    });

    // All 5 legacy free-text fields must be nulled and absent from serialized JSON
    expect(snapshot.config.customInstructions).toBeNull();
    expect(snapshot.status.pendingFeedback).toBeNull();
    expect(snapshot.revisions[0]?.feedback).toBeNull();
    expect(snapshot.pieces[0]?.retryGuidance).toBeNull();
    expect(snapshot.conflictAttempts[0]?.guidance).toBeNull();
    const jsonText = bytes.toString('utf8');
    for (const secret of [
      'PRIVATE-LEGACY-INSTRUCTIONS',
      'PRIVATE-PENDING-FEEDBACK',
      'PRIVATE-REVISION-FEEDBACK',
      'PRIVATE-PIECE-GUIDANCE',
      'PRIVATE-CONFLICT-GUIDANCE',
    ]) {
      expect(jsonText).not.toContain(secret);
    }

    // Structured state, plans, PRs, pieces, sessions, cost checkpoints, verdicts, conflict outcomes, effects, and activity stay intact
    expect(snapshot.status.state).toBe('working');
    expect(snapshot.status.pull).toEqual(run.pull);
    expect(snapshot.revisions[0]?.plan.summary).toBe(rev.plan.summary);
    expect(snapshot.pieces[0]?.prNumber).toBe(118);
    expect(snapshot.sessions).toHaveLength(1);
    expect(snapshot.costCheckpoints).toHaveLength(1);
    expect(snapshot.costCheckpoints[0]?.usage).toEqual(checkpoint.usage);
    expect(snapshot.reviewRounds[0]?.verdict?.verdict).toBe('approve');
    expect(snapshot.conflictStage?.outcome).toBe(conflictStage.outcome);
    expect(snapshot.conflictAttempts[0]?.outcome).toBe('resolved');
    expect(snapshot.effects).toHaveLength(1);
    expect(snapshot.activity).toHaveLength(1);
  });

  it('Stage 1 drops all activity when even 1 activity entry exceeds 512 KiB, and Stage 2 progresses through drop_criteria, clip_findings, and clear_all', () => {
    const run = makeRun();

    // Stage 1 with mid === 0: base with 0 activity is just under 512 KiB, adding even 1 activity entry crosses 512 KiB.
    const almostFullSummary = 'S'.repeat(39_500);
    const almostFullGoal = 'G'.repeat(39_500);
    const makeBigRev = (revision: number, piecesCount: number, checkLen: number) => makeRevision({
      revision,
      decision: revision === 2 ? 'approve' : null,
      decidedAt: revision === 2 ? 1_700_000_020_000 : null,
      feedback: null,
      plan: {
        schemaVersion: 2,
        issueNumber: 42,
        summary: almostFullSummary,
        goal: almostFullGoal,
        pieces: Array.from({ length: piecesCount }, (_, i) => ({
          id: `p${i + 1}`,
          title: `Piece ${i + 1}`,
          scope: 'C'.repeat(3_900),
          acceptanceChecks: ['A'.repeat(checkLen)],
          dependsOn: [],
          visualEvidenceRequired: true,
        })),
      },
    });
    // Measure exact size of 2 big revisions and pad extra acceptanceChecks so 0 activity is ~80 bytes under 512 KiB.
    const padRevChecks = (revs: RevisionRecord[]): RevisionRecord[] => {
      const currentRevs = [revs[0]!, { ...revs[1]!, plan: { ...revs[1]!.plan, pieces: revs[1]!.plan.pieces.map((p) => ({ ...p, acceptanceChecks: [...p.acceptanceChecks] })) } }];
      const measure = () => serializeRunSnapshot({
        run,
        revisions: currentRevs,
        pieces: [],
        sessions: [],
        rounds: [],
        costCheckpoints: [],
        conflictStage: null,
        conflictAttempts: [],
        effects: [],
        activity: [],
        instance,
        now: 1_700_000_200_000,
      }).bytes.length;
      let pieceIdx = 0;
      while (RUN_SNAPSHOT_MAX_BYTES - measure() > 160) {
        const rem = RUN_SNAPSHOT_MAX_BYTES - measure();
        const chunkLen = Math.min(1_950, Math.max(1, rem - 100));
        currentRevs[1]!.plan.pieces[pieceIdx % 20]!.acceptanceChecks.push('P'.repeat(chunkLen));
        pieceIdx += 1;
      }
      return currentRevs;
    };
    const finePadRevs = padRevChecks([makeBigRev(1, 20, 1_900), makeBigRev(2, 20, 1_900)]);
    const droppedAllActivity = serializeRunSnapshot({
      run,
      revisions: finePadRevs,
      pieces: [],
      sessions: [],
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [
        { id: 1, runId: run.id, pieceId: null, kind: 'note', label: 'X'.repeat(190), occurredAt: 1_700_000_001_000 },
        { id: 2, runId: run.id, pieceId: null, kind: 'note', label: 'Y'.repeat(190), occurredAt: 1_700_000_002_000 },
      ],
      instance,
      now: 1_700_000_200_000,
    });
    expect(droppedAllActivity.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(droppedAllActivity.snapshot.activity).toEqual([]);

    // Stage 2a: Latest rounds have huge criteriaChecks + sibling null-verdict round -> drop_criteria succeeds and keeps findings.
    const manyCriteria = Array.from({ length: 50 }, (_, i) => ({
      index: i + 1,
      status: 'pass' as const,
      evidence: 'E'.repeat(1_900),
    }));
    const criteriaRounds: RoundRecord[] = [
      ...Array.from({ length: 6 }, (_, idx) => makeRound({
        pieceId: `p${idx + 1}`,
        attempt: 1,
        verdict: {
          schemaVersion: 2,
          pieceId: `p${idx + 1}`,
          round: 1,
          headSha: 'a'.repeat(40),
          verdict: 'changes_requested',
          criteriaChecks: manyCriteria,
          findings: [{ severity: 'high', path: 'src/a.ts', summary: 'Keep finding', suggestion: 'Keep suggestion' }],
        },
      })),
      makeRound({ pieceId: 'p7', attempt: 1, verdict: null }),
    ];
    const droppedCriteria = serializeRunSnapshot({
      run,
      revisions: [makeRevision()],
      pieces: [],
      sessions: [],
      rounds: criteriaRounds,
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    expect(droppedCriteria.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(droppedCriteria.snapshot.reviewRounds[0]?.verdict?.criteriaChecks).toBeUndefined();
    expect(droppedCriteria.snapshot.reviewRounds[0]?.verdict?.findings).toEqual([
      { severity: 'high', path: 'src/a.ts', summary: 'Keep finding', suggestion: 'Keep suggestion' },
    ]);
    expect(droppedCriteria.snapshot.reviewRounds.find((r) => r.pieceId === 'p7')?.verdict).toBeNull();

    // Stage 2b: Latest rounds have huge finding summaries/suggestions (no criteriaChecks) -> clip_findings succeeds.
    const longFindings = Array.from({ length: 40 }, (_, i) => ({
      severity: 'medium' as const,
      path: `src/f-${i}.ts`,
      summary: 'M'.repeat(1_900),
      suggestion: 'N'.repeat(1_900),
    }));
    const clipFindingsRounds: RoundRecord[] = Array.from({ length: 4 }, (_, idx) => makeRound({
      pieceId: `p${idx + 1}`,
      attempt: 1,
      verdict: {
        schemaVersion: 2,
        pieceId: `p${idx + 1}`,
        round: 1,
        headSha: 'a'.repeat(40),
        verdict: 'changes_requested',
        findings: longFindings,
      },
    }));
    const clippedFindings = serializeRunSnapshot({
      run,
      revisions: [makeRevision()],
      pieces: [],
      sessions: [],
      rounds: clipFindingsRounds,
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    expect(clippedFindings.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(clippedFindings.snapshot.reviewRounds[0]?.verdict?.findings).toHaveLength(40);
    expect(clippedFindings.snapshot.reviewRounds[0]?.verdict?.findings[0]?.summary.length).toBe(200);

    // Stage 2c: Even clipped findings exceed 512 KiB across 20 pieces -> clear_all clears findings on latest rounds.
    const hugeFindings = Array.from({ length: 50 }, (_, i) => ({
      severity: 'high' as const,
      path: `src/${'dir/'.repeat(150)}file-${i}.ts`,
      summary: 'M'.repeat(500),
      suggestion: 'N'.repeat(500),
    }));
    const clearAllRounds: RoundRecord[] = Array.from({ length: 15 }, (_, idx) => makeRound({
      pieceId: `p${idx + 1}`,
      attempt: 1,
      verdict: {
        schemaVersion: 2,
        pieceId: `p${idx + 1}`,
        round: 1,
        headSha: 'a'.repeat(40),
        verdict: 'changes_requested',
        findings: hugeFindings,
      },
    }));
    const clearedAll = serializeRunSnapshot({
      run,
      revisions: [makeRevision()],
      pieces: [],
      sessions: [],
      rounds: clearAllRounds,
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    expect(clearedAll.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(clearedAll.snapshot.reviewRounds[0]?.verdict?.findings).toEqual([]);
  });

  it('Stages 3 and 4 progressively compact superseded revisions, older conflict attempts, preserved revisions, pieces with clipNonEmpty, extreme fallback, and throw if still > 512 KiB', () => {
    const run = makeRun({
      customInstructions: 'I'.repeat(3_800),
      attentionNote: 'A'.repeat(3_800),
      pendingFeedback: 'P'.repeat(3_800),
    });

    const makeHugePlan = (tag: string) => ({
      schemaVersion: 2 as const,
      issueNumber: 42,
      summary: `${tag}-${'S'.repeat(38_000)}`,
      goal: 'G'.repeat(38_000),
      nonGoals: Array.from({ length: 20 }, () => 'N'.repeat(2_000)),
      constraints: Array.from({ length: 20 }, () => 'C'.repeat(2_000)),
      risks: Array.from({ length: 20 }, () => ({ risk: 'R'.repeat(1_000), mitigation: 'M'.repeat(1_000) })),
      pieces: Array.from({ length: 20 }, (_, i) => ({
        id: `p${i + 1}`,
        title: `Piece ${i + 1}`,
        scope: 'O'.repeat(3_800),
        targetPaths: [`src/p${i + 1}.ts`],
        acceptanceChecks: Array.from({ length: 6 }, () => 'K'.repeat(1_800)),
        verification: ['npx vitest run'],
        dependsOn: [],
        visualEvidenceRequired: true,
      })),
    });

    // Stage 3: Superseded revisions 1 & 2 are huge (> 512 KiB combined) while approved revision 3 is compact -> Stage 3 compacts revs 1 & 2 in place (retaining issueNumber & visualEvidenceRequired).
    const stage3 = serializeRunSnapshot({
      run,
      revisions: [
        makeRevision({ revision: 1, decision: 'request_changes', feedback: 'F'.repeat(1_000), plan: makeHugePlan('rev1') }),
        makeRevision({ revision: 2, decision: 'request_changes', feedback: 'F'.repeat(1_000), plan: makeHugePlan('rev2') }),
        makeRevision({ revision: 3, decision: 'approve', feedback: null }),
      ],
      pieces: [],
      sessions: [],
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    expect(stage3.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(stage3.snapshot.revisions.map((r) => r.revision)).toEqual([1, 2, 3]);
    expect(stage3.snapshot.revisions[0]?.plan.issueNumber).toBe(42);
    expect(stage3.snapshot.revisions[0]?.plan.pieces[0]?.visualEvidenceRequired).toBe(true);
    expect(stage3.snapshot.revisions[0]?.plan.summary.length).toBe(256);
    expect(stage3.snapshot.revisions[0]?.feedback?.length).toBe(256);

    // Stage 4.1: Older conflict attempts push total over 512 KiB -> nulls older attempts' guidance/problemNote while preserving latest attempt.
    const manyConflictAttempts: ConflictAttemptRecord[] = Array.from({ length: 90 }, (_, idx) =>
      makeConflictAttempt({
        attempt: idx + 1,
        guidance: `Attempt-${idx + 1}-${'G'.repeat(3_500)}`,
        outcome: idx === 89 ? 'resolved' : 'failed',
        problemCode: idx === 89 ? null : 'CONFLICT_CHECKS_FAILED',
        problemNote: idx === 89 ? null : 'N'.repeat(3_500),
      }),
    );
    const stage4Conflict = serializeRunSnapshot({
      run,
      revisions: [makeRevision({ revision: 1, decision: 'approve' })],
      pieces: [],
      sessions: [],
      rounds: [],
      costCheckpoints: [],
      conflictStage: makeConflictStage(),
      conflictAttempts: manyConflictAttempts,
      effects: [],
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    expect(stage4Conflict.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(stage4Conflict.snapshot.conflictAttempts[0]?.guidance).toBeNull();
    expect(stage4Conflict.snapshot.conflictAttempts[0]?.problemNote).toBeNull();
    expect(stage4Conflict.snapshot.conflictAttempts.at(-1)?.guidance).toContain('Attempt-90-');

    // Stage 4.3: Only preserved revisions (approved + latest) are huge -> compacts preserved revisions keeping clipped acceptanceChecks (256 chars).
    const stage4Preserved = serializeRunSnapshot({
      run,
      revisions: [
        makeRevision({ revision: 1, decision: 'approve', plan: makeHugePlan('approved') }),
        makeRevision({ revision: 2, decision: null, decidedAt: null, feedback: 'F'.repeat(1_000), plan: makeHugePlan('latest') }),
      ],
      pieces: [],
      sessions: [],
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    expect(stage4Preserved.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(stage4Preserved.snapshot.revisions[0]?.plan.summary.length).toBe(2_000);
    expect(stage4Preserved.snapshot.revisions[0]?.plan.pieces[0]?.acceptanceChecks[0]?.length).toBe(256);

    // Stage 4.4: Huge pieces (acceptanceChecks + retryGuidance + padded/blank scopes for clipNonEmpty) push past Stage 4.3 -> Stage 4.4 clears checks & clips scopes/config/status.
    const hugePiecesList: SerializablePiece[] = Array.from({ length: 20 }, (_, i) => makePiece({
      pieceId: `p${i + 1}`,
      ordinal: i + 1,
      scope: i === 0 ? `${' '.repeat(270)}kept-after-trim` : i === 1 ? '   ' : 'S'.repeat(1_900),
      acceptanceChecks: Array.from({ length: 25 }, () => 'C'.repeat(1_500)),
      retryGuidance: 'R'.repeat(3_500),
    }));
    const stage4Deep = serializeRunSnapshot({
      run,
      revisions: [makeRevision({ revision: 1, decision: 'approve', plan: makeHugePlan('deep') })],
      pieces: hugePiecesList,
      sessions: [],
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [makeConflictAttempt({ attempt: 1, guidance: 'G'.repeat(3_000) })],
      effects: [],
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    expect(stage4Deep.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(stage4Deep.snapshot.pieces[0]?.scope).toBe('kept-after-trim');
    expect(stage4Deep.snapshot.pieces[1]?.scope).toBe('...');
    expect(stage4Deep.snapshot.pieces[2]?.scope.length).toBe(256);
    expect(stage4Deep.snapshot.pieces[0]?.acceptanceChecks).toEqual([]);
    expect(stage4Deep.snapshot.pieces[0]?.retryGuidance).toBeNull();
    expect(stage4Deep.snapshot.config.customInstructions?.length).toBe(256);
    expect(stage4Deep.snapshot.status.attentionNote?.length).toBe(256);
    expect(stage4Deep.snapshot.status.pendingFeedback?.length).toBe(256);
    expect(stage4Deep.snapshot.conflictAttempts[0]?.guidance).toBeNull();

    // Stage 4.5 (extreme size fallback): Non-compactable sessions/effects consume ~495 KiB so Stage 4.4 is ~527 KiB (> 512 KiB),
    // and Stage 4.5 clips revision plans to 128/64 and piece scopes to 64 (~7 KiB savings) so the snapshot fits <= 512 KiB.
    const makeExtremeSessions = (count: number): SessionRecord[] => Array.from({ length: count }, (_, i) => makeSession({
      id: `sess-${String(i).padStart(4, '0')}`,
      sessionId: `task-${'x'.repeat(200)}-${i}`,
      sessionUrl: `https://github.com/arolariu/software-factory/copilot/tasks/${'y'.repeat(150)}-${i}`,
    }));
    const makeExtremeEffects = (count: number): EffectRecord[] => Array.from({ length: count }, (_, i) => makeEffect({
      id: `eff-${String(i).padStart(4, '0')}`,
      subject: `subject:${'z'.repeat(80)}:${i}`,
      providerRef: `ref-${'r'.repeat(100)}-${i}`,
    }));
    const extremeRevs = [
      makeRevision({ revision: 1, decision: 'approve', plan: makeHugePlan('extreme-1') }),
      makeRevision({ revision: 2, decision: null, decidedAt: null, plan: makeHugePlan('extreme-2') }),
    ];
    const extremePieces = Array.from({ length: 20 }, (_, i) => makePiece({
      pieceId: `p${i + 1}`,
      ordinal: i + 1,
      scope: 'S'.repeat(1_900),
    }));
    // Binary search effect count so Stage 4.4 barely exceeds 512 KiB while Stage 4.5 fits under 512 KiB.
    const fillerSessions = makeExtremeSessions(250);
    const probeBase = serializeRunSnapshot({
      run,
      revisions: extremeRevs,
      pieces: extremePieces,
      sessions: fillerSessions,
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: makeExtremeEffects(10),
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    const probePlusOne = serializeRunSnapshot({
      run,
      revisions: extremeRevs,
      pieces: extremePieces,
      sessions: fillerSessions,
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: makeExtremeEffects(11),
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    const bytesPerEffect = probePlusOne.bytes.length - probeBase.bytes.length;
    // Note probeBase stopped at Stage 4.3/4.4; calculate target count so Stage 4.4 is ~526 KiB (which triggers Stage 4.5).
    const clippedRunForStage44 = makeRun({
      customInstructions: 'I'.repeat(256),
      attentionNote: 'A'.repeat(256),
      pendingFeedback: 'P'.repeat(256),
    });
    const probeStage44 = serializeRunSnapshot({
      run: clippedRunForStage44,
      revisions: extremeRevs.map((rev) => ({
        ...rev,
        plan: {
          schemaVersion: 2 as const,
          issueNumber: 42,
          summary: 'S'.repeat(512),
          pieces: rev.plan.pieces.map((p) => ({
            id: p.id,
            title: p.title,
            scope: 'O'.repeat(128),
            acceptanceChecks: [],
            dependsOn: p.dependsOn,
            ...(p.visualEvidenceRequired !== undefined && { visualEvidenceRequired: p.visualEvidenceRequired }),
          })),
        },
        feedback: null,
      })),
      pieces: extremePieces.map((p) => ({ ...p, scope: 'S'.repeat(256), acceptanceChecks: [], retryGuidance: null })),
      sessions: fillerSessions,
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: makeExtremeEffects(10),
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    const neededEffects = 10 + Math.ceil((RUN_SNAPSHOT_MAX_BYTES - probeStage44.bytes.length + 2_500) / bytesPerEffect);
    const stage4Extreme = serializeRunSnapshot({
      run,
      revisions: extremeRevs,
      pieces: extremePieces,
      sessions: fillerSessions,
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: makeExtremeEffects(neededEffects),
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });
    expect(stage4Extreme.bytes.length).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
    expect(stage4Extreme.snapshot.revisions[0]?.plan.summary.length).toBe(128);
    expect(stage4Extreme.snapshot.pieces[0]?.scope.length).toBe(64);

    // Hard 512 KiB overflow: 500 huge sessions + 1000 huge effects exceed 512 KiB even after all compaction stages -> throws.
    const overflowSessions: SessionRecord[] = Array.from({ length: 500 }, (_, i) => makeSession({
      id: `sess-${String(i).padStart(4, '0')}`,
      sessionId: `task-${'x'.repeat(240)}-${i}`,
      sessionUrl: `https://github.com/arolariu/software-factory/copilot/tasks/${'y'.repeat(500)}-${i}`,
    }));
    const overflowEffects: EffectRecord[] = Array.from({ length: 1_000 }, (_, i) => makeEffect({
      id: `eff-${String(i).padStart(4, '0')}`,
      subject: `subject:${'z'.repeat(120)}:${i}`,
      providerRef: `ref-${'r'.repeat(180)}-${i}`,
    }));
    expect(() => serializeRunSnapshot({
      run,
      revisions: [],
      pieces: [],
      sessions: overflowSessions,
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: overflowEffects,
      activity: [],
      instance,
      now: 1_700_000_200_000,
    })).toThrow(/exceeds RUN_SNAPSHOT_MAX_BYTES/);
  });

  it('deterministically tie-breaks costCheckpoints by stage, source, and sourceId when marker, createdAt, and session match', () => {
    const run = makeRun();
    const shared = { observationMarker: 50, createdAt: 1_700_000_010_000, runSessionId: 'sess-1' };
    const cp1 = makeCostCheckpoint({ ...shared, stage: 'implementation', source: 'sdk', sourceId: 'src-a' });
    const cp2 = makeCostCheckpoint({ ...shared, stage: 'implementation', source: 'tasks_api', sourceId: 'src-a' });
    const cp3 = makeCostCheckpoint({ ...shared, stage: 'implementation', source: 'tasks_api', sourceId: 'src-b' });
    const cp4 = makeCostCheckpoint({ ...shared, stage: 'review', source: 'sdk', sourceId: 'src-a' });

    const out = serializeRunSnapshot({
      run,
      revisions: [],
      pieces: [],
      sessions: [makeSession()],
      rounds: [],
      costCheckpoints: [cp4, cp3, cp2, cp1],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });

    expect(out.snapshot.costCheckpoints.map((c) => `${c.stage}:${c.source}:${c.sourceId}`)).toEqual([
      'implementation:sdk:src-a',
      'implementation:tasks_api:src-a',
      'implementation:tasks_api:src-b',
      'review:sdk:src-a',
    ]);
  });

  it('round-trips factory_managed local effect kinds and merger reasoningEffort cleanly', () => {
    const run = makeRun({
      workMode: 'factory_managed',
      merger: { model: 'gpt-5', reasoningEffort: 'high' },
    });
    const localEffects: EffectRecord[] = [
      makeEffect({ id: 'eff-push', kind: 'push_branch', subject: 'push:factory/issue-42-abcd1234:deadbeef', providerRef: 'deadbeef', reservedAt: 1_700_000_010_000 }),
      makeEffect({ id: 'eff-pull', kind: 'create_pull', subject: 'pull:factory/issue-42-abcd1234', providerRef: '118', reservedAt: 1_700_000_020_000 }),
      makeEffect({ id: 'eff-body', kind: 'update_pull_body', subject: 'pull-body:118:sha256hash', providerRef: 'sha256hash', reservedAt: 1_700_000_030_000 }),
    ];

    const { snapshot, bytes } = serializeRunSnapshot({
      run,
      revisions: [],
      pieces: [],
      sessions: [],
      rounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: localEffects,
      activity: [],
      instance,
      now: 1_700_000_200_000,
    });

    expect(snapshot.config.workMode).toBe('factory_managed');
    expect(snapshot.config.merger).toEqual({ model: 'gpt-5', reasoningEffort: 'high' });
    expect(snapshot.effects.map((e) => e.kind)).toEqual(['push_branch', 'create_pull', 'update_pull_body']);
    expect(
      parseRunBranchSnapshot(bytes.toString('utf8'), {
        provider: 'github',
        repositoryId: run.providerRepoId,
        runId: run.id,
      }),
    ).toEqual(snapshot);
    const jsonText = bytes.toString('utf8');
    for (const localOnlyKey of ['localSessionEvents', 'errorDetail', 'lastOutputExcerpt', 'statusHistory']) {
      expect(jsonText).not.toContain(localOnlyKey);
    }
  });
});
