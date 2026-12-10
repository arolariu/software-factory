import { describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../http/problems.js';
import type { ArtifactBranchRecord } from '../repositories/artifact-branch-store.js';
import type { PutArtifactInput } from '../repositories/artifact-github.js';
import type { RunnerRecord } from './store.js';
import { createWorkerArtifactPublisher } from './worker-artifacts.js';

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

describe('createWorkerArtifactPublisher', () => {
  it('publishes immutable workers/<runner-id>/meta-<rev>.json to every ready branch with zero secrets, IPs, or relay URLs', async () => {
    const calls: Array<{ connectionId: string; input: PutArtifactInput }> = [];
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

    const publisher = createWorkerArtifactPublisher({ branches, artifacts });
    const runner = makeRunner();
    await publisher.publishRunner({ id: 'u-1' }, runner, 'gw-endpoint-id-123');

    expect(calls.map((c) => c.connectionId)).toEqual(['conn-ready-1', 'conn-ready-2']);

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
  });

  it('catches errors per connection, reports non-secret summaries via onError, and never throws', async () => {
    const errors: string[] = [];
    const branches = {
      listForUser: vi.fn(() => [
        makeBranch({ connectionId: 'conn-fail-api', state: 'ready' }),
        makeBranch({ connectionId: 'conn-fail-unexpected', state: 'ready' }),
        makeBranch({ connectionId: 'conn-ok', state: 'ready' }),
      ]),
    };
    const succeeded: string[] = [];
    const artifacts = {
      putArtifact: vi.fn(async (_requester, connectionId: string) => {
        if (connectionId === 'conn-fail-api') throw new ApiFailure('PROVIDER_ERROR');
        if (connectionId === 'conn-fail-unexpected') throw new Error('socket closed ghu_secret_canary');
        succeeded.push(connectionId);
        return {} as never;
      }),
    };

    const publisher = createWorkerArtifactPublisher({
      branches,
      artifacts,
      onError: (msg) => errors.push(msg),
    });

    await expect(publisher.publishRunner({ id: 'u-1' }, makeRunner(), null)).resolves.toBeUndefined();
    expect(succeeded).toEqual(['conn-ok']);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('conn-fail-api');
    expect(errors[0]).toContain('PROVIDER_ERROR');
    expect(errors[1]).toContain('conn-fail-unexpected');
    expect(errors.join('\n')).not.toContain('ghu_secret_canary');
  });

  it('is a no-op when the owner has no ready artifact branches', async () => {
    const branches = {
      listForUser: vi.fn(() => [
        makeBranch({ connectionId: 'conn-drifted', state: 'drifted' }),
      ]),
    };
    const artifacts = { putArtifact: vi.fn() };
    const publisher = createWorkerArtifactPublisher({ branches, artifacts });
    await publisher.publishRunner({ id: 'u-1' }, makeRunner(), 'gw-1');
    expect(artifacts.putArtifact).not.toHaveBeenCalled();
  });
});
