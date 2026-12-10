import { describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../http/problems.js';
import type { ArtifactBranchRecord } from '../repositories/artifact-branch-store.js';
import type { PutArtifactInput } from '../repositories/artifact-github.js';
import type { RunnerRecord } from './store.js';
import { createWorkerArtifactPublisher, type WorkerArtifactPublicationStore } from './worker-artifacts.js';

function makeBranch(overrides: Partial<ArtifactBranchRecord> & { connectionId: string }): ArtifactBranchRecord {
  return {
    userId: 'u-1',
    host: 'github.com',
    ownerAlias: 'arolariu',
    branchName: 'software-factory-artifacts-arolariu',
    manifestVersion: 1,
    state: 'ready',
    reasonCode: null,
    rootCommitSha: 'a'.repeat(40),
    lastFactoryCommitSha: 'b'.repeat(40),
    observedHeadSha: 'b'.repeat(40),
    etag: null,
    lastVerifiedAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeRunner(overrides?: Partial<RunnerRecord>): RunnerRecord {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    userId: 'u-1',
    publicKey: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    name: 'Dev Workstation',
    platform: 'windows',
    arch: 'x64',
    version: '0.2.1',
    protocolVersion: 1,
    state: 'paired',
    isDefault: true,
    metadataRevision: 3,
    capacity: 2,
    runningSessions: 0,
    parkedSessions: 0,
    linkPath: 'direct',
    connectedAt: 1_700_000_001_000,
    lastHeartbeatAt: 1_700_000_002_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_005_000,
    unpairedAt: null,
    copilotGrantState: 'active',
    ...overrides,
  };
}

function createMemoryPublicationStore(
  initialRunners: RunnerRecord[] = [],
  initialRevisions: Record<string, number> = {},
): WorkerArtifactPublicationStore & {
  runners: RunnerRecord[];
  revisions: Map<string, number>;
} {
  const runners = [...initialRunners];
  const revisions = new Map<string, number>(Object.entries(initialRevisions));
  const key = (runnerId: string, connectionId: string) => `${runnerId}::${connectionId}`;
  return {
    runners,
    revisions,
    listAllRunnersForUser: vi.fn((userId: string) => runners.filter((r) => r.userId === userId)),
    getPublishedRevision: vi.fn((runnerId: string, connectionId: string) => revisions.get(key(runnerId, connectionId)) ?? 0),
    recordPublishedRevision: vi.fn((runnerId: string, connectionId: string, revision: number) => {
      const k = key(runnerId, connectionId);
      revisions.set(k, Math.max(revisions.get(k) ?? 0, revision));
    }),
  };
}

describe('createWorkerArtifactPublisher', () => {
  it('publishes immutable workers/<runner-id>/meta-<rev>.json to every ready branch with zero secrets, IPs, or relay URLs and records published_revision', async () => {
    const calls: Array<{ connectionId: string; input: PutArtifactInput }> = [];
    const runner = makeRunner();
    const store = createMemoryPublicationStore([runner]);
    const branches = {
      listForUser: vi.fn(() => [
        makeBranch({ connectionId: 'conn-ready-1', state: 'ready' }),
        makeBranch({ connectionId: 'conn-drifted', state: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED' }),
        makeBranch({ connectionId: 'conn-unavailable', state: 'unavailable', reasonCode: 'PLATFORM_UNSUPPORTED' }),
        makeBranch({ connectionId: 'conn-no-branch', state: 'ready', branchName: null }),
        makeBranch({ connectionId: 'conn-ready-2', state: 'ready' }),
      ]),
    };
    const artifacts = {
      putArtifact: vi.fn(async (_requester, connectionId: string, input: PutArtifactInput) => {
        calls.push({ connectionId, input });
        return {} as never;
      }),
    };

    const publisher = createWorkerArtifactPublisher({ store, branches, artifacts });
    await publisher.publishRunner({ id: 'u-1' }, runner, 'gw-endpoint-id-123');

    expect(calls.map((c) => c.connectionId)).toEqual(['conn-ready-1', 'conn-ready-2']);
    expect(store.getPublishedRevision(runner.id, 'conn-ready-1')).toBe(3);
    expect(store.getPublishedRevision(runner.id, 'conn-ready-2')).toBe(3);

    const first = calls[0]!.input;
    expect(first.scopeId).toBe(`runner:${runner.id}`);
    expect(first.namespace).toBe('workers');
    expect(first.requestId).toBe(`runner-meta:${runner.id}:3`);
    expect(first.repositoryPath).toBe(`workers/${runner.id}/meta-3.json`);
    expect(first.displayName).toBe('meta-3.json');
    expect(first.mimeType).toBe('application/json');
    expect(first.commitMessage).toBe('chore(byoc): record runner metadata rev 3');

    const rawJson = first.bytes.toString('utf8');
    const payload = JSON.parse(rawJson) as Record<string, unknown>;
    expect(payload).toEqual({
      schemaVersion: 1,
      revision: 3,
      runnerId: runner.id,
      name: 'Dev Workstation',
      publicKey: runner.publicKey,
      gatewayId: 'gw-endpoint-id-123',
      platform: 'windows',
      arch: 'x64',
      version: '0.2.1',
      state: 'paired',
      pairedAt: new Date(runner.createdAt).toISOString(),
      updatedAt: new Date(runner.updatedAt).toISOString(),
    });

    // Strict key allowlist ensures no direct IPs, relay URLs, secrets, or tokens leak
    expect(Object.keys(payload).sort()).toEqual([
      'arch',
      'gatewayId',
      'name',
      'pairedAt',
      'platform',
      'publicKey',
      'revision',
      'runnerId',
      'schemaVersion',
      'state',
      'updatedAt',
      'version',
    ]);
    expect(rawJson).not.toMatch(/\bdirect\b|\brelay\b|192\.168\.|127\.0\.0\.1|https?:\/\//i);

    // Repeating publishRunner for the already-published revision is a no-op
    calls.length = 0;
    await publisher.publishRunner({ id: 'u-1' }, runner, 'gw-endpoint-id-123');
    expect(calls).toHaveLength(0);

    // Concurrent publication advancing branch 2 while branch 1 is in flight skips branch 2 cleanly
    const nextRunner = makeRunner({ metadataRevision: 4 });
    const concurrentCalls: string[] = [];
    const concurrentPublisher = createWorkerArtifactPublisher({
      store,
      branches: {
        listForUser: () => [
          makeBranch({ connectionId: 'conn-ready-1', state: 'ready' }),
          makeBranch({ connectionId: 'conn-ready-2', state: 'ready' }),
        ],
      },
      artifacts: {
        putArtifact: vi.fn(async (_requester, connectionId: string) => {
          concurrentCalls.push(connectionId);
          if (connectionId === 'conn-ready-1') {
            store.recordPublishedRevision(nextRunner.id, 'conn-ready-2', 4);
          }
          return {} as never;
        }),
      },
    });
    await concurrentPublisher.publishRunner({ id: 'u-1' }, nextRunner, 'gw-endpoint-id-123');
    expect(concurrentCalls).toEqual(['conn-ready-1']);
  });

  it('catches errors per connection, leaves published_revision unchanged on failure/conflict, reports non-secret summaries via onError, and never throws', async () => {
    const errors: string[] = [];
    const runner = makeRunner();
    const store = createMemoryPublicationStore([runner]);
    const branches = {
      listForUser: vi.fn(() => [
        makeBranch({ connectionId: 'conn-fail-api', state: 'ready' }),
        makeBranch({ connectionId: 'conn-fail-conflict', state: 'ready' }),
        makeBranch({ connectionId: 'conn-fail-unexpected', state: 'ready' }),
        makeBranch({ connectionId: 'conn-ok', state: 'ready' }),
      ]),
    };
    const succeeded: string[] = [];
    const artifacts = {
      putArtifact: vi.fn(async (_requester, connectionId: string) => {
        if (connectionId === 'conn-fail-api') throw new ApiFailure('PROVIDER_ERROR');
        if (connectionId === 'conn-fail-conflict') throw new ApiFailure('ATTACHMENT_CONFLICT');
        if (connectionId === 'conn-fail-unexpected') throw new Error('socket closed ghu_secret_canary');
        succeeded.push(connectionId);
        return {} as never;
      }),
    };

    const publisher = createWorkerArtifactPublisher({
      store,
      branches,
      artifacts,
      onError: (msg) => errors.push(msg),
    });

    await expect(publisher.publishRunner({ id: 'u-1' }, runner, null)).resolves.toBeUndefined();
    expect(succeeded).toEqual(['conn-ok']);
    expect(store.getPublishedRevision(runner.id, 'conn-ok')).toBe(3);
    expect(store.getPublishedRevision(runner.id, 'conn-fail-api')).toBe(0);
    expect(store.getPublishedRevision(runner.id, 'conn-fail-conflict')).toBe(0);
    expect(store.getPublishedRevision(runner.id, 'conn-fail-unexpected')).toBe(0);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toContain('conn-fail-api');
    expect(errors[0]).toContain('PROVIDER_ERROR');
    expect(errors[1]).toContain('Immutable runner metadata conflict');
    expect(errors[1]).toContain('ATTACHMENT_CONFLICT');
    expect(errors[2]).toContain('conn-fail-unexpected');
    expect(errors.join('\n')).not.toContain('ghu_secret_canary');
  });

  it('retries failed unpaired runner snapshot via publishPending after transient GitHub failure and advances published_revision', async () => {
    const unpairedRunner = makeRunner({
      id: '22222222-2222-4222-8222-222222222222',
      state: 'unpaired',
      isDefault: false,
      metadataRevision: 3,
      unpairedAt: 1_700_000_010_000,
    });
    const upToDateRunner = makeRunner({
      id: '33333333-3333-4333-8333-333333333333',
      state: 'paired',
      metadataRevision: 2,
    });
    const store = createMemoryPublicationStore(
      [unpairedRunner, upToDateRunner],
      {
        [`${unpairedRunner.id}::conn-1`]: 2,
        [`${upToDateRunner.id}::conn-1`]: 2,
      },
    );
    const branches = {
      listForUser: vi.fn(() => [makeBranch({ connectionId: 'conn-1', state: 'ready' })]),
    };

    let githubDown = true;
    const publishedCalls: Array<{ connectionId: string; path: string; state: string }> = [];
    const artifacts = {
      putArtifact: vi.fn(async (_requester, connectionId: string, input: PutArtifactInput) => {
        if (githubDown) throw new ApiFailure('PROVIDER_ERROR');
        const parsed = JSON.parse(input.bytes.toString('utf8')) as { state: string };
        publishedCalls.push({ connectionId, path: input.repositoryPath, state: parsed.state });
        return {} as never;
      }),
    };

    const publisher = createWorkerArtifactPublisher({ store, branches, artifacts });

    // Initial unpair publish fails transiently -> published_revision remains 2
    await publisher.publishRunner({ id: 'u-1' }, unpairedRunner, 'gw-1');
    expect(store.getPublishedRevision(unpairedRunner.id, 'conn-1')).toBe(2);
    expect(publishedCalls).toHaveLength(0);

    // GitHub recovers -> publishPending retries the unpaired runner's meta-3.json and skips up-to-date runner
    githubDown = false;
    await publisher.publishPending({ id: 'u-1' }, 'gw-1');
    expect(publishedCalls).toEqual([
      {
        connectionId: 'conn-1',
        path: `workers/${unpairedRunner.id}/meta-3.json`,
        state: 'unpaired',
      },
    ]);
    expect(store.getPublishedRevision(unpairedRunner.id, 'conn-1')).toBe(3);

    // Subsequent publishPending is a no-op
    publishedCalls.length = 0;
    await publisher.publishPending({ id: 'u-1' }, 'gw-1');
    expect(publishedCalls).toHaveLength(0);
  });

  it('is a no-op for both publishRunner and publishPending when the owner has no ready artifact branches', async () => {
    const runner = makeRunner();
    const store = createMemoryPublicationStore([runner]);
    const branches = {
      listForUser: vi.fn(() => [
        makeBranch({ connectionId: 'conn-drifted', state: 'drifted' }),
      ]),
    };
    const artifacts = { putArtifact: vi.fn() };
    const publisher = createWorkerArtifactPublisher({ store, branches, artifacts });
    await publisher.publishRunner({ id: 'u-1' }, runner, 'gw-1');
    await publisher.publishPending({ id: 'u-1' }, 'gw-1');
    expect(artifacts.putArtifact).not.toHaveBeenCalled();
  });
});
