import Value from 'typebox/value';
import { Compile } from 'typebox/schema';
import { describe, expect, it, vi } from 'vitest';
import {
  RUN_METADATA_SCHEMA_PATH,
  WORK_ITEM_METADATA_SCHEMA_PATH,
} from './manifest.js';
import {
  RUN_SNAPSHOT_MAX_ACTIVITY,
  RUN_SNAPSHOT_MAX_BYTES,
  RunBranchSnapshot,
  WORK_ITEM_METADATA_MAX_BYTES,
  WorkItemBranchMetadata,
  getBranchMetadataSchemaArtifacts,
  compileBranchMetadataSchemaArtifact,
  parseBranchMetadataSchemaArtifact,
  parseRunBranchSnapshot,
  parseWorkItemBranchMetadata,
} from './branch-metadata.js';

vi.mock('typebox/schema', { spy: true });

const sha = 'a'.repeat(40);
const at = '2026-12-10T10:15:00.000Z';

function reorderJsonObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(reorderJsonObjectKeys);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).reverse().map(([key, child]) => [key, reorderJsonObjectKeys(child)]),
    );
  }
  return value;
}

function sampleWorkItemMetadata(): WorkItemBranchMetadata {
  return {
    schemaVersion: 1,
    kind: 'software-factory-work-item',
    provider: 'github',
    repositoryId: '123456789',
    workItemKey: '42',
    issueUrl: 'https://github.com/arolariu/software-factory/issues/42',
    title: 'Add cross-device metadata sync',
    createdInFactory: true,
    origin: 'composer',
    createdAt: at,
    updatedAt: '2026-12-10T10:20:00.000Z',
    createdBy: {
      ownerAlias: 'arolariu',
      deviceId: '8f2b1111-2222-4333-8444-555566667777',
      deviceName: 'Alex-Desktop',
    },
    draft: {
      enhancedWithCopilot: true,
      visualEvidenceIncluded: false,
    },
    attachments: [
      {
        repositoryPath: 'attachments/550e8400-e29b-41d4-a716-446655440000.png',
        commitSha: sha,
        mimeType: 'image/png',
        displayName: 'before.png',
      },
    ],
    runs: [
      {
        runId: '550e8400-e29b-41d4-a716-446655440000',
        relation: 'parent',
        state: 'working',
        startedAt: '2026-12-10T10:18:00.000Z',
      },
    ],
  };
}

function sampleRunSnapshot(): RunBranchSnapshot {
  return {
    schemaVersion: 1,
    kind: 'software-factory-run',
    runId: '550e8400-e29b-41d4-a716-446655440000',
    provider: 'github',
    repository: {
      repositoryId: '123456789',
      owner: 'arolariu',
      name: 'software-factory',
      defaultBranch: 'main',
    },
    ownership: {
      deviceId: '8f2b1111-2222-4333-8444-555566667777',
      deviceName: 'Alex-Desktop',
      epoch: 1,
      claimedAt: '2026-12-10T10:18:00.000Z',
      lastHeartbeatAt: '2026-12-10T10:32:00.000Z',
    },
    snapshotVersion: 7,
    updatedAt: '2026-12-10T10:32:00.000Z',
    createdAt: '2026-12-10T10:18:00.000Z',
    requester: {
      login: 'arolariu',
      githubId: '12345',
    },
    workItem: {
      key: '42',
      parentIssueNumber: 42,
      title: 'Add cross-device metadata sync',
      issueUrl: 'https://github.com/arolariu/software-factory/issues/42',
    },
    config: {
      workMode: 'github_managed',
      customInstructions: 'Follow ADR 0021 strictly.',
      planner: { model: 'claude-opus-4.6', reasoningEffort: 'high' },
      implementer: { model: 'gpt-5.3-codex', reasoningEffort: null },
      reviewer: { model: 'claude-sonnet-4.6', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5.3-codex', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state: 'working',
      resumeState: null,
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: null,
      planCorrectionUsed: false,
      pull: {
        number: 118,
        url: 'https://github.com/arolariu/software-factory/pull/118',
        headSha: sha,
        draft: true,
      },
    },
    revisions: [
      {
        revision: 1,
        plan: {
          schemaVersion: 2,
          issueNumber: 42,
          summary: 'Implement cross-device metadata sync.',
          goal: 'Keep work items and runs synced via artifact branch.',
          nonGoals: ['Active-active execution'],
          constraints: ['No secrets on branch'],
          risks: [{ risk: 'Drift', mitigation: 'Strict namespace check' }],
          pieces: [
            {
              id: 'p1',
              title: 'Shared schemas',
              scope: 'Add TypeBox contracts.',
              targetPaths: ['src/shared/branch-metadata.ts'],
              acceptanceChecks: ['Schemas reject unknown keys'],
              verification: ['npx vitest run'],
              dependsOn: [],
              visualEvidenceRequired: false,
            },
          ],
        },
        headSha: sha,
        outsideFiles: 0,
        decision: 'approve',
        feedback: null,
        decidedAt: '2026-12-10T10:20:00.000Z',
        createdAt: '2026-12-10T10:19:00.000Z',
      },
    ],
    pieces: [
      {
        pieceId: 'p1',
        ordinal: 1,
        title: 'Shared schemas',
        scope: 'Add TypeBox contracts.',
        acceptanceChecks: ['Schemas reject unknown keys'],
        dependsOn: [],
        state: 'in_review',
        blocker: null,
        issueNumber: 43,
        issueId: 'I_kwDO123',
        issueUrl: 'https://github.com/arolariu/software-factory/issues/43',
        prNumber: 118,
        prUrl: 'https://github.com/arolariu/software-factory/pull/118',
        headSha: sha,
        headRef: 'copilot/piece-p1',
        roundsUsed: 1,
        openFindings: 0,
        checks: 'passed',
        checksPassed: 4,
        checksTotal: 4,
        checksWaitStartedAt: null,
        assignedAt: '2026-12-10T10:21:00.000Z',
        attempts: 1,
        retryGuidance: 'Keep browser-safe.',
        closedPrs: [{ number: 117, url: 'https://github.com/arolariu/software-factory/pull/117' }],
        updatedAt: '2026-12-10T10:30:00.000Z',
      },
    ],
    sessions: [
      {
        id: 'sess-1',
        pieceId: 'p1',
        role: 'implementer',
        workMode: 'github_managed',
        model: 'gpt-5.3-codex',
        modelSource: 'provider',
        reasoningEffort: null,
        sessionId: 'agent-task-1',
        sessionUrl: 'https://github.com/arolariu/software-factory/tasks/agent-task-1',
        headSha: sha,
        pendingTurnId: null,
        providerState: 'completed',
        observedAt: '2026-12-10T10:29:00.000Z',
        active: false,
        usageSource: 'tasks_api',
        usage: { aiCredits: 12.5, premiumRequests: 2 },
        createdAt: '2026-12-10T10:21:00.000Z',
        updatedAt: '2026-12-10T10:29:00.000Z',
      },
    ],
    reviewRounds: [
      {
        pieceId: 'p1',
        attempt: 1,
        headSha: sha,
        reviewerSession: 'sess-1',
        state: 'concluded',
        counted: true,
        verdict: {
          schemaVersion: 2,
          pieceId: 'p1',
          round: 1,
          headSha: sha,
          verdict: 'approve',
          criteriaChecks: [{ index: 1, status: 'pass', evidence: 'Tests pass.' }],
          findings: [
            {
              severity: 'low',
              criterionIndex: 1,
              path: 'src/shared/branch-metadata.ts',
              line: 10,
              summary: 'Minor naming tweak.',
              suggestion: 'Keep consistent naming.',
            },
          ],
        },
        commentId: 'IC_123',
        followUpRef: null,
        apiReviewStatus: 'completed',
        apiReviewHeadSha: sha,
        apiReviewProviderRef: 'PRR_123',
        apiReviewRequestedAt: '2026-12-10T10:28:00.000Z',
        apiReviewCompletedAt: '2026-12-10T10:29:00.000Z',
        apiReviewReason: null,
        apiReviewFindingCount: 0,
        createdAt: '2026-12-10T10:28:00.000Z',
        updatedAt: '2026-12-10T10:30:00.000Z',
      },
    ],
    costCheckpoints: [
      {
        stage: 'implementation',
        runSessionId: 'sess-1',
        source: 'tasks_api',
        sourceId: 'agent-task-1',
        usage: { aiCredits: 12.5, premiumRequests: 2 },
        sourceCoverage: { aiCredits: 12.5, premiumRequests: 2 },
        observationMarker: 1,
        createdAt: '2026-12-10T10:29:00.000Z',
        updatedAt: '2026-12-10T10:29:00.000Z',
      },
    ],
    conflictStage: {
      outcome: 'resolved',
      attempts: 1,
      maxAttempts: 3,
      expectedBaseSha: sha,
      expectedHeadSha: sha,
      testMergeBaseSha: null,
      testMergeSha: null,
      startedAt: '2026-12-10T10:30:00.000Z',
      deadlineAt: '2026-12-10T11:00:00.000Z',
      problemCode: null,
      manualRecheck: false,
      updatedAt: '2026-12-10T10:31:00.000Z',
    },
    conflictAttempts: [
      {
        attempt: 1,
        trigger: 'owner',
        guidance: 'Preserve schema strictness.',
        mergerModel: 'gpt-5.3-codex',
        observedModel: 'gpt-5.3-codex',
        expectedBaseSha: sha,
        expectedHeadSha: sha,
        state: 'completed',
        outcome: 'resolved',
        problemCode: null,
        problemNote: null,
        createdAt: '2026-12-10T10:30:00.000Z',
        updatedAt: '2026-12-10T10:31:00.000Z',
      },
    ],
    effects: [
      {
        id: 'eff-1',
        pieceId: 'p1',
        kind: 'assign_copilot',
        subject: 'issue:43:attempt:1',
        state: 'confirmed',
        providerRef: 'assigned:43',
        problemCode: null,
        attempts: 1,
        reservedAt: '2026-12-10T10:21:00.000Z',
        updatedAt: '2026-12-10T10:21:05.000Z',
      },
    ],
    activity: [
      {
        pieceId: 'p1',
        kind: 'state',
        label: 'Reviewing Shared schemas',
        occurredAt: '2026-12-10T10:28:00.000Z',
      },
    ],
  };
}

describe('branch metadata schemas and parsers', () => {
  it('reuses compiled validators across schema catalog reads', () => {
    getBranchMetadataSchemaArtifacts();
    const compiled = vi.mocked(Compile).mock.calls.length;
    expect(compiled).toBeGreaterThan(0);

    for (let i = 0; i < 2; i += 1) {
      for (const { repositoryPath, bytes } of getBranchMetadataSchemaArtifacts()) {
        compileBranchMetadataSchemaArtifact(repositoryPath, bytes);
      }
    }
    expect(Compile).toHaveBeenCalledTimes(compiled);
  });

  it('materializes deterministic JSON Schema artifacts for both branch metadata records', () => {
    const first = getBranchMetadataSchemaArtifacts();
    const second = getBranchMetadataSchemaArtifacts();
    expect(first.map((artifact) => artifact.repositoryPath)).toEqual([
      WORK_ITEM_METADATA_SCHEMA_PATH,
      RUN_METADATA_SCHEMA_PATH,
    ]);
    expect(first.map((artifact) => artifact.source)).toEqual([
      'WorkItemBranchMetadata',
      'RunBranchSnapshot',
    ]);
    expect(first.map(({ bytes }) => bytes)).toEqual(second.map(({ bytes }) => bytes));

    const workItem = first[0]!;
    const run = first[1]!;
    const parsedWorkItem = parseBranchMetadataSchemaArtifact(workItem.repositoryPath, workItem.bytes);
    const parsedRun = parseBranchMetadataSchemaArtifact(run.repositoryPath, run.bytes);
    expect(parsedWorkItem).toEqual(JSON.parse(JSON.stringify(WorkItemBranchMetadata)));
    expect(parsedRun).toEqual(JSON.parse(JSON.stringify(RunBranchSnapshot)));
    expect(Compile(parsedWorkItem).Check(sampleWorkItemMetadata())).toBe(true);
    expect(Compile(parsedRun).Check(sampleRunSnapshot())).toBe(true);
    expect(Compile(parsedWorkItem).Check({ ...sampleWorkItemMetadata(), schemaVersion: 2 })).toBe(false);
    expect(Compile(parsedRun).Check({ ...sampleRunSnapshot(), kind: 'other' })).toBe(false);
    const validateWorkItem = compileBranchMetadataSchemaArtifact(workItem.repositoryPath, workItem.bytes);
    const validateRun = compileBranchMetadataSchemaArtifact(run.repositoryPath, run.bytes);
    expect(validateWorkItem(JSON.stringify(sampleWorkItemMetadata()))).toBe(true);
    expect(validateRun(JSON.stringify(sampleRunSnapshot()))).toBe(true);
    expect(validateWorkItem(JSON.stringify({ ...sampleWorkItemMetadata(), schemaVersion: 2 }))).toBe(false);
    expect(validateRun('not JSON')).toBe(false);
  });

  it('rejects unsupported, malformed, mismatched and oversized schema artifacts', () => {
    const artifacts = getBranchMetadataSchemaArtifacts();
    const workItem = artifacts[0]!;
    const run = artifacts[1]!;

    expect(() => parseBranchMetadataSchemaArtifact('jobs/schema.json', workItem.bytes))
      .toThrow('Unsupported branch metadata schema path');
    expect(() => parseBranchMetadataSchemaArtifact(workItem.repositoryPath, new Uint8Array()))
      .toThrow('empty');
    expect(() => parseBranchMetadataSchemaArtifact(workItem.repositoryPath, new TextEncoder().encode('{bad')))
      .toThrow('not valid UTF-8 JSON');
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode('{"type":"wat"}'),
    )).toThrow('not a valid JSON Schema');
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode('{"type":"string","minLength":-1}'),
    )).toThrow('not a valid JSON Schema');
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode('{"unknownKeyword":true}'),
    )).toThrow('not a valid JSON Schema');
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode('{}'),
    )).toThrow('not a valid JSON Schema');
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode('{"type":"object","properties":{"bad":{"unknownKeyword":true}}}'),
    )).toThrow('not a valid JSON Schema');
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode('{"type":"object","properties":{"nested":{"type":"string","minLength":-5}}}'),
    )).toThrow('not a valid JSON Schema');
    expect(() => parseBranchMetadataSchemaArtifact(
      run.repositoryPath,
      new TextEncoder().encode('{"type":"array","items":{"anyOf":[{"type":"unknown"}]}}'),
    )).toThrow('not a valid JSON Schema');
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode('null'),
    )).toThrow('not a valid JSON Schema');
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode('{"type":"object","properties":[]}'),
    )).toThrow('not a valid JSON Schema');
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode('{"type":"object","additionalProperties":{"unknownKeyword":true}}'),
    )).toThrow('not a valid JSON Schema');
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode('{"anyOf":"not-an-array"}'),
    )).toThrow('not a valid JSON Schema');
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode('{"type":"string"}'),
    )).toThrow(`does not match ${workItem.source}`);
    expect(() => parseBranchMetadataSchemaArtifact(
      run.repositoryPath,
      new Uint8Array(run.maxBytes + 1),
    )).toThrow(`exceeds ${RUN_SNAPSHOT_MAX_BYTES} bytes`);
  });

  it('accepts reordered schema object keys but preserves array ordering', () => {
    const artifacts = getBranchMetadataSchemaArtifacts();
    for (const artifact of artifacts) {
      const source = JSON.parse(new TextDecoder().decode(artifact.bytes));
      const reordered = reorderJsonObjectKeys(source);
      expect(parseBranchMetadataSchemaArtifact(
        artifact.repositoryPath,
        new TextEncoder().encode(JSON.stringify(reordered)),
      )).toEqual(source);
    }

    const workItem = artifacts.find((artifact) => artifact.namespace === 'work-items')!;
    const schema = JSON.parse(new TextDecoder().decode(workItem.bytes)) as Record<string, unknown>;
    const required = schema['required'] as string[];
    const reorderedArray = { ...schema, required: [...required].reverse() };
    expect(() => parseBranchMetadataSchemaArtifact(
      workItem.repositoryPath,
      new TextEncoder().encode(JSON.stringify(reorderedArray)),
    )).toThrow('does not match');
  });

  it('exports documented size and activity bounds', () => {
    expect(WORK_ITEM_METADATA_MAX_BYTES).toBe(64 * 1024);
    expect(RUN_SNAPSHOT_MAX_BYTES).toBe(512 * 1024);
    expect(RUN_SNAPSHOT_MAX_ACTIVITY).toBe(100);
  });

  it('validates and parses WorkItemBranchMetadata with strict keys, expected identity, and 64 KiB cap', () => {
    const valid = sampleWorkItemMetadata();
    const expected = { provider: 'github' as const, repositoryId: '123456789', workItemKey: '42' };

    expect(Value.Check(WorkItemBranchMetadata, valid)).toBe(true);
    expect(parseWorkItemBranchMetadata(JSON.stringify(valid), expected)).toEqual(valid);
    expect(parseWorkItemBranchMetadata(JSON.stringify({ ...valid, draft: null, origin: 'run_piece' }), expected)).not.toBeNull();

    // Expected identity mismatches
    expect(parseWorkItemBranchMetadata(JSON.stringify(valid), { ...expected, workItemKey: '99' })).toBeNull();
    expect(parseWorkItemBranchMetadata(JSON.stringify(valid), { ...expected, repositoryId: 'other' })).toBeNull();
    expect(parseWorkItemBranchMetadata(JSON.stringify(valid), { ...expected, provider: 'azure_devops' })).toBeNull();

    // Invalid JSON or wrong schemaVersion/kind
    expect(parseWorkItemBranchMetadata('{not-json', expected)).toBeNull();
    expect(parseWorkItemBranchMetadata(JSON.stringify({ ...valid, schemaVersion: 2 }), expected)).toBeNull();
    expect(parseWorkItemBranchMetadata(JSON.stringify({ ...valid, kind: 'wrong' }), expected)).toBeNull();

    // Extra / secret / local-DB properties rejected at root and nested levels
    for (const extra of [
      { accessToken: 'ghu_secret' },
      { userId: 'user-1' },
      { connectionId: 'conn-1' },
      { identityId: 'id-1' },
      { repoId: 'repo-1' },
    ]) {
      expect(parseWorkItemBranchMetadata(JSON.stringify({ ...valid, ...extra }), expected)).toBeNull();
    }
    expect(parseWorkItemBranchMetadata(
      JSON.stringify({ ...valid, createdBy: { ...valid.createdBy, userId: 'user-1' } }),
      expected,
    )).toBeNull();

    // Traversal attachment path rejected
    expect(parseWorkItemBranchMetadata(
      JSON.stringify({
        ...valid,
        attachments: [{ ...valid.attachments[0], repositoryPath: 'attachments/../jobs/evil.yaml' }],
      }),
      expected,
    )).toBeNull();

    // Exceeding 64 KiB rejected (including multi-byte UTF-8)
    const oversized = JSON.stringify(valid) + ' '.repeat(WORK_ITEM_METADATA_MAX_BYTES + 1);
    expect(parseWorkItemBranchMetadata(oversized, expected)).toBeNull();
  });

  it('validates and parses RunBranchSnapshot with strict keys, 100-activity cap, and 512 KiB cap', () => {
    const valid = sampleRunSnapshot();
    const expected = {
      provider: 'github' as const,
      repositoryId: '123456789',
      runId: '550e8400-e29b-41d4-a716-446655440000',
    };

    expect(Value.Check(RunBranchSnapshot, valid)).toBe(true);
    expect(parseRunBranchSnapshot(JSON.stringify(valid), expected)).toEqual(valid);

    const byocSnapshot = {
      ...valid,
      config: { ...valid.config, workMode: 'byoc' as const },
      sessions: valid.sessions.map((session) => ({ ...session, workMode: 'byoc' as const })),
    };
    expect(parseRunBranchSnapshot(JSON.stringify(byocSnapshot), expected)).toEqual(byocSnapshot);

    // Exactly 100 activity items passes; 101 fails
    const activity100 = Array.from({ length: RUN_SNAPSHOT_MAX_ACTIVITY }, (_, i) => ({
      pieceId: null,
      kind: 'note' as const,
      label: `Event ${i + 1}`,
      occurredAt: at,
    }));
    expect(parseRunBranchSnapshot(JSON.stringify({ ...valid, activity: activity100 }), expected)).not.toBeNull();
    expect(parseRunBranchSnapshot(
      JSON.stringify({ ...valid, activity: [...activity100, { pieceId: null, kind: 'note', label: 'Overflow', occurredAt: at }] }),
      expected,
    )).toBeNull();

    // Null conflictStage and pull are valid
    expect(parseRunBranchSnapshot(
      JSON.stringify({ ...valid, conflictStage: null, status: { ...valid.status, pull: null } }),
      expected,
    )).not.toBeNull();

    // Expected identity mismatches
    expect(parseRunBranchSnapshot(JSON.stringify(valid), { ...expected, runId: 'other-run' })).toBeNull();
    expect(parseRunBranchSnapshot(JSON.stringify(valid), { ...expected, repositoryId: 'other-repo' })).toBeNull();
    expect(parseRunBranchSnapshot(JSON.stringify(valid), { ...expected, provider: 'azure_devops' })).toBeNull();

    // Invalid JSON or wrong schemaVersion/kind
    expect(parseRunBranchSnapshot('{bad', expected)).toBeNull();
    expect(parseRunBranchSnapshot(JSON.stringify({ ...valid, schemaVersion: 2 }), expected)).toBeNull();
    expect(parseRunBranchSnapshot(JSON.stringify({ ...valid, kind: 'other' }), expected)).toBeNull();

    // Secret and local-DB IDs rejected at root and nested objects
    for (const forbidden of [
      { copilotAccountId: 'copilot-1' },
      { connectionId: 'conn-1' },
      { userId: 'user-1' },
      { requesterId: 'user-1' },
      { identityId: 'id-1' },
      { repoId: 'repo-1' },
      { accessToken: 'ghu_secret' },
    ]) {
      expect(parseRunBranchSnapshot(JSON.stringify({ ...valid, ...forbidden }), expected)).toBeNull();
    }
    expect(parseRunBranchSnapshot(
      JSON.stringify({ ...valid, effects: [{ ...valid.effects[0], connectionGeneration: 1 }] }),
      expected,
    )).toBeNull();
    expect(parseRunBranchSnapshot(
      JSON.stringify({ ...valid, config: { ...valid.config, copilotAccountId: 'copilot-1' } }),
      expected,
    )).toBeNull();

    // Exceeding 512 KiB rejected
    const oversized = JSON.stringify(valid) + ' '.repeat(RUN_SNAPSHOT_MAX_BYTES + 1);
    expect(parseRunBranchSnapshot(oversized, expected)).toBeNull();
  });

  it('reads the original v1 run schema and permits bounded handoff data, never fix guidance, on new snapshots', () => {
    const old = structuredClone(RunBranchSnapshot);
    Reflect.deleteProperty(old.properties, 'phaseHold');
    Reflect.deleteProperty(old.properties, 'pieceDecisions');
    Reflect.deleteProperty(old.properties.pieces.items.properties, 'reviewControl');
    const legacy = compileBranchMetadataSchemaArtifact(RUN_METADATA_SCHEMA_PATH, new TextEncoder().encode(JSON.stringify(old)));
    const sample = sampleRunSnapshot();
    expect(legacy(JSON.stringify(sample))).toBe(true);
    const decision = {
      id: 'choice', ownershipEpoch: 1, reviewAttempt: 1, reviewedSha: sha, branchHeadSha: sha,
      evidenceDigest: 'd'.repeat(64), reason: 'fix_limit', disposition: 'pending', claimedSessionId: null,
      failingChecks: [{ name: 'build', outcome: 'failure', url: 'https://example.test/check' }], nativeReview: null,
    };
    const control = {
      version: 2, pieceStartSha: null, automaticClosed: true, ownerCycles: 0, lastUnchangedFixAttempt: null, decision,
    };
    const hold = {
      id: 'hold', pass: 'review_piece', sessionRowId: null, pieceId: 'p1', attempt: 1, startSha: sha, baseSha: null,
      observedHeadSha: sha, branchName: 'topic', pullNumber: 1, cause: 'PHASE_SCOPE_INVALID', paths: ['src/extra.ts'],
    };
    const snapshot = { ...sample, phaseHold: hold, pieces: [{ ...sample.pieces[0], reviewControl: control }] };
    expect(legacy(JSON.stringify(snapshot))).toBe(false);
    expect(Value.Check(RunBranchSnapshot, snapshot)).toBe(true);
    for (const patch of [{ guidance: 'private' }, { evidenceDigest: 'bad' }, { reviewedSha: 'main' },
      { failingChecks: [{ name: 'build', outcome: 'failure', url: 'file:///home' }] }]) {
      const reviewControl = { ...control, decision: { ...decision, ...patch } };
      expect(Value.Check(RunBranchSnapshot, { ...snapshot, pieces: [{ ...sample.pieces[0], reviewControl }] })).toBe(false);
    }
    expect(Value.Check(RunBranchSnapshot, { ...snapshot, phaseHold: { ...hold, paths: Array(21).fill('src/a') } })).toBe(false);
  });

  it('keeps verified schema bytes and validators independent of caller mutations', () => {
    const { repositoryPath, bytes } = getBranchMetadataSchemaArtifacts()[0]!;
    const schema = parseBranchMetadataSchemaArtifact(repositoryPath, bytes);
    Object.assign(schema, { type: 'string' });
    bytes[0] = 0xff;
    expect(() => compileBranchMetadataSchemaArtifact(repositoryPath, bytes)).toThrow('not valid UTF-8 JSON');
    const fresh = getBranchMetadataSchemaArtifacts()[0]!;
    expect(parseBranchMetadataSchemaArtifact(repositoryPath, fresh.bytes)).toHaveProperty('type', 'object');
    expect(compileBranchMetadataSchemaArtifact(repositoryPath, fresh.bytes)(JSON.stringify(sampleWorkItemMetadata())))
      .toBe(true);
  });
});
