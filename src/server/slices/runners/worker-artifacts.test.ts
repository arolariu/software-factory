import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../core/security/digest.js';
import { ApiFailure } from '../../core/http/problems.js';
import { openCredentialVault, type CredentialVault } from '../identity/credentials.js';
import { migrate } from '../../core/persistence/migrations.js';
import { createArtifactBranchStore, type ArtifactBranchRecord } from '../../repositories/artifact-branch-store.js';
import { createArtifactEffectStore } from '../../repositories/artifact-effects.js';
import { createArtifactGitHubService, type PutArtifactInput } from '../../repositories/artifact-github.js';
import type { RepositoryAccess } from '../../repositories/provider.js';
import { createByocStore, type RunnerRecord } from './store/store.js';
import { createWorkerArtifactPublisher, type WorkerArtifactPublicationStore } from './worker-artifacts.js';

vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: async () => undefined,
}));

const cleanupDirs: string[] = [];
const cleanupDbs: SQLite.Database[] = [];
const cleanupVaults: CredentialVault[] = [];
afterEach(() => {
  for (const vault of cleanupVaults.splice(0)) vault.close();
  for (const db of cleanupDbs.splice(0)) db.close();
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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
    lastHydratedCommitSha: null,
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
    engineAvailable: true,
    copilotTokenLent: false,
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
  snapshots: Map<string, string>;
} {
  const runners = [...initialRunners];
  const revisions = new Map<string, number>(Object.entries(initialRevisions));
  const snapshots = new Map<string, string>();
  const key = (runnerId: string, connectionId: string) => `${runnerId}::${connectionId}`;
  const snapKey = (runnerId: string, revision: number) => `${runnerId}::rev:${revision}`;
  return {
    runners,
    revisions,
    snapshots,
    listAllRunnersForUser: vi.fn((userId: string) => runners.filter((r) => r.userId === userId)),
    getPublishedRevision: vi.fn((runnerId: string, connectionId: string) => revisions.get(key(runnerId, connectionId)) ?? 0),
    recordPublishedRevision: vi.fn((runnerId: string, connectionId: string, revision: number) => {
      const k = key(runnerId, connectionId);
      revisions.set(k, Math.max(revisions.get(k) ?? 0, revision));
    }),
    saveArtifactSnapshot: vi.fn((runnerId: string, revision: number, payloadJson: string) => {
      const k = snapKey(runnerId, revision);
      const existing = snapshots.get(k);
      if (existing !== undefined) return existing;
      snapshots.set(k, payloadJson);
      return payloadJson;
    }),
    getArtifactSnapshot: vi.fn((runnerId: string, revision: number) => snapshots.get(snapKey(runnerId, revision)) ?? null),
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
    // Snapshot is still eagerly captured so later branches receive exact rev bytes
    expect(store.getArtifactSnapshot(runner.id, runner.metadataRevision)).not.toBeNull();
  });

  it('PR #112 r4884890482: persists an immutable snapshot per (runnerId, revision) and reuses exact bytes across retries and repos even after hello/heartbeat/gatewayId changes', async () => {
    const runner = makeRunner({
      id: '44444444-4444-4444-8444-444444444444',
      metadataRevision: 1,
      state: 'needs_copilot',
      version: '0.1.0',
      updatedAt: 1_700_000_000_000,
    });
    const store = createMemoryPublicationStore([runner]);
    const readyBranches = [makeBranch({ connectionId: 'conn-1', state: 'ready' })];
    const branches = {
      listForUser: vi.fn(() => readyBranches),
    };

    let failConn1Once = true;
    const seenByConnection = new Map<string, Buffer[]>();
    const requestDigests = new Map<string, string>();
    const artifacts = {
      putArtifact: vi.fn(async (_requester, connectionId: string, input: PutArtifactInput) => {
        const digest = sha256Hex(input.bytes.toString('utf8'));
        const key = `${connectionId}::${input.requestId}`;
        const prevDigest = requestDigests.get(key);
        if (prevDigest !== undefined && prevDigest !== digest) {
          throw new ApiFailure('REQUEST_ID_REUSED');
        }
        requestDigests.set(key, digest);
        const list = seenByConnection.get(connectionId) ?? [];
        list.push(Buffer.from(input.bytes));
        seenByConnection.set(connectionId, list);
        if (connectionId === 'conn-1' && failConn1Once) {
          failConn1Once = false;
          throw new ApiFailure('PROVIDER_ERROR');
        }
        return {} as never;
      }),
    };

    const publisher = createWorkerArtifactPublisher({ store, branches, artifacts });
    const captured = publisher.captureSnapshot!(runner, 'gw-original');
    await publisher.publishRunner({ id: 'u-1' }, runner, 'gw-original');
    expect(store.getPublishedRevision(runner.id, 'conn-1')).toBe(0);

    // Simulate hello/heartbeat mutating version + updatedAt and a gateway restart changing gatewayId
    // WITHOUT advancing metadataRevision, plus a second repository becoming ready!
    runner.version = '0.9.9';
    runner.updatedAt = 1_700_009_999_000;
    readyBranches.push(makeBranch({ connectionId: 'conn-2', state: 'ready' }));

    await publisher.publishPending({ id: 'u-1' }, 'gw-restarted');

    expect(store.getPublishedRevision(runner.id, 'conn-1')).toBe(1);
    expect(store.getPublishedRevision(runner.id, 'conn-2')).toBe(1);

    const conn1Attempts = seenByConnection.get('conn-1')!;
    const conn2Attempts = seenByConnection.get('conn-2')!;
    expect(conn1Attempts).toHaveLength(2);
    expect(conn2Attempts).toHaveLength(1);

    // Byte-for-byte identical across initial attempt, retry on conn-1, and publication on conn-2!
    expect(conn1Attempts[0]!.equals(captured)).toBe(true);
    expect(conn1Attempts[1]!.equals(captured)).toBe(true);
    expect(conn2Attempts[0]!.equals(captured)).toBe(true);

    const parsed = JSON.parse(conn2Attempts[0]!.toString('utf8')) as Record<string, unknown>;
    expect(parsed['version']).toBe('0.1.0');
    expect(parsed['gatewayId']).toBe('gw-original');
    expect(parsed['updatedAt']).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it('PR #112 r4884890540: end-to-end with real createArtifactGitHubService recovers failed (502 blob) and uncertain (504 updateRefs) unpair publications on publishPending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-worker-int-'));
    cleanupDirs.push(dir);
    const db = new SQLite(':memory:');
    cleanupDbs.push(db);
    db.pragma('foreign_keys = ON');
    migrate(db);
    db.exec(`
      INSERT INTO users VALUES ('u-1');
      INSERT INTO identities (id, user_id, provider, issuer, subject, login)
      VALUES ('id-1', 'u-1', 'github', 'portal:github.com', '1', 'arolariu');
      INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('repo-1', 'github', 'github.com', 'org', '7', 'https://github.com/org/repo');
      INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
      VALUES ('conn-1', 'repo-1', 'u-1', 'id-1', 1);
    `);

    let clock = 1_700_000_000_000;
    const now = () => clock;
    const vault = openCredentialVault(join(dir, 'credentials.sqlite'), Buffer.alloc(32, 0x33));
    cleanupVaults.push(vault);
    const byocStore = createByocStore(db, vault, now);
    const branchStore = createArtifactBranchStore(db, now);
    const effectStore = createArtifactEffectStore(db, now);

    const gitBlobSha = (bytes: Buffer) =>
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const fakeSha = (seed: string) =>
      createHash('sha1').update(seed).digest('hex');

    const blobs = new Map<string, Buffer>();
    const trees = new Map<string, Map<string, string>>();
    const commits = new Map<string, { sha: string; treeSha: string; parents: string[]; files: Map<string, string> }>();
    const refs = new Map<string, string>();
    let seq = 1;
    let failCommitOnce = false;
    let failUpdateRefsOnce = false;

    const fetcher: typeof fetch = async (url, init) => {
      const parsed = new URL(String(url));
      const prefix = '/repos/org/repo';
      const path = parsed.pathname.startsWith(prefix) ? parsed.pathname.slice(prefix.length) : parsed.pathname;
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

      if (path === '' && method === 'GET') {
        return json({ id: 7, node_id: 'R_kgDOrepo_7', default_branch: 'main', permissions: { push: true, pull: true } });
      }
      if (path.startsWith('/git/ref/heads/') && method === 'GET') {
        const branch = decodeURIComponent(path.slice('/git/ref/heads/'.length));
        const head = refs.get(branch);
        if (!head) return json({ message: 'Not Found' }, 404);
        return json({ ref: `refs/heads/${branch}`, object: { sha: head, type: 'commit' } }, 200);
      }
      if (path === '/git/blobs' && method === 'POST') {
        const bytes = Buffer.from(String(body?.['content'] ?? ''), 'base64');
        const bSha = gitBlobSha(bytes);
        blobs.set(bSha, bytes);
        return json({ sha: bSha }, 201);
      }
      if (path.startsWith('/git/blobs/') && method === 'GET') {
        const bSha = path.slice('/git/blobs/'.length);
        const bytes = blobs.get(bSha);
        if (!bytes) return json({ message: 'Not Found' }, 404);
        return json({ sha: bSha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') });
      }
      if (path === '/git/trees' && method === 'POST') {
        const baseTreeId = typeof body?.['base_tree'] === 'string' ? body['base_tree'] : undefined;
        let files = new Map<string, string>();
        if (baseTreeId) {
          const parent = commits.get(baseTreeId);
          files = new Map(parent ? parent.files : (trees.get(baseTreeId) ?? []));
        }
        for (const entry of (body?.['tree'] as Array<{ path: string; sha: string }> | undefined) ?? []) {
          files.set(entry.path, entry.sha);
        }
        const treeSha = fakeSha(`tree:${seq++}`);
        trees.set(treeSha, files);
        return json({ sha: treeSha }, 201);
      }
      if (path.startsWith('/git/trees/') && method === 'GET') {
        const treeSha = path.slice('/git/trees/'.length);
        const files = trees.get(treeSha);
        if (!files) return json({ message: 'Not Found' }, 404);
        return json({
          sha: treeSha,
          truncated: false,
          tree: [...files.entries()].map(([p, sha]) => ({ path: p, mode: '100644', type: 'blob', sha })),
        });
      }
      if (path === '/git/commits' && method === 'POST') {
        const treeSha = String(body?.['tree'] ?? '');
        const files = trees.get(treeSha);
        if (!files) return json({ message: 'Not Found' }, 422);
        const parents = Array.isArray(body?.['parents']) ? body['parents'].map(String) : [];
        const commitSha = fakeSha(`commit:${seq++}`);
        commits.set(commitSha, { sha: commitSha, treeSha, parents, files: new Map(files) });
        return json({ sha: commitSha }, 201);
      }
      if (path.startsWith('/git/commits/') && method === 'GET') {
        const commitSha = path.slice('/git/commits/'.length);
        const commit = commits.get(commitSha);
        if (!commit) return json({ message: 'Not Found' }, 404);
        return json({ sha: commit.sha, tree: { sha: commit.treeSha }, parents: commit.parents.map((sha) => ({ sha })) });
      }
      if (path === '/git/refs' && method === 'POST') {
        const refName = String(body?.['ref'] ?? '');
        const branch = refName.replace(/^refs\/heads\//, '');
        const commitSha = String(body?.['sha'] ?? '');
        refs.set(branch, commitSha);
        return json({ ref: refName, object: { sha: commitSha } }, 201);
      }
      if (parsed.pathname === '/graphql' && method === 'POST') {
        if (failCommitOnce) {
          failCommitOnce = false;
          return json({ message: 'bad request' }, 400);
        }
        if (failUpdateRefsOnce) {
          failUpdateRefsOnce = false;
          return new Response('gateway timeout', { status: 504 });
        }
        const input = ((body?.['variables'] as Record<string, unknown> | undefined)?.['input'] ?? {}) as {
          branch?: { branchName?: string };
          expectedHeadOid?: string;
          fileChanges?: { additions?: Array<{ path: string; contents: string }> };
        };
        const branch = String(input.branch?.branchName ?? '');
        const currentHead = refs.get(branch);
        if (!currentHead || currentHead !== input.expectedHeadOid) {
          return json({ errors: [{ type: 'UNPROCESSABLE', message: 'expectedHeadOid mismatch' }] }, 200);
        }
        const nextFiles = new Map(commits.get(currentHead)?.files ?? []);
        for (const addition of input.fileChanges?.additions ?? []) {
          const bytes = Buffer.from(String(addition.contents), 'base64');
          const bSha = gitBlobSha(bytes);
          blobs.set(bSha, bytes);
          nextFiles.set(addition.path, bSha);
        }
        const treeSha = fakeSha(`tree:${seq++}`);
        trees.set(treeSha, nextFiles);
        const commitSha = fakeSha(`commit:${seq++}`);
        commits.set(commitSha, { sha: commitSha, treeSha, parents: [currentHead], files: nextFiles });
        refs.set(branch, commitSha);
        return json({ data: { createCommitOnBranch: { commit: { oid: commitSha } } } }, 200);
      }
      if (path.startsWith('/contents/') && method === 'GET') {
        const filePath = decodeURIComponent(path.slice('/contents/'.length));
        const ref = parsed.searchParams.get('ref') ?? '';
        const commit = commits.get(ref);
        const bSha = commit?.files.get(filePath);
        if (!bSha) return json({ message: 'Not Found' }, 404);
        return json({ type: 'file', sha: bSha });
      }
      throw new Error(`Unexpected mock GitHub call: ${method} ${parsed.pathname}`);
    };

    const connection: RepositoryAccess = {
      id: 'conn-1',
      repoId: 'repo-1',
      generation: 1,
      grantId: 'grant-1',
      provider: 'github',
      repositoryId: '7',
      scope: 'org',
      target: { host: 'github.com', scope: 'org', name: 'repo', project: null },
    };

    const artifacts = createArtifactGitHubService({
      branches: branchStore,
      effects: effectStore,
      resolve: async () => ({ connection, token: 'ghu_test_token', subject: '1' }),
      resolveOwnerAlias: async () => ({ ownerAlias: 'arolariu' }),
      fetcher,
      now,
    });
    const requester = { id: 'u-1' };
    await artifacts.ensureBranch(requester, 'conn-1');

    const publisher = createWorkerArtifactPublisher({
      store: byocStore,
      branches: branchStore,
      artifacts,
      now,
    });

    // Helper to create & unpair a runner in real SQLite store
    const createUnpairedRunner = (keyByte: string, name: string) => {
      const pairing = byocStore.createPairing('u-1', sha256Hex(`sec-${keyByte}`), now() + 60_000);
      expect(pairing.state).toBe('waiting');
      const claimed = byocStore.claimPairing({
        secretHash: sha256Hex(`sec-${keyByte}`),
        publicKey: keyByte.repeat(64),
        name,
        platform: 'linux',
        arch: 'x64',
        version: '0.3.0',
        protocolVersion: 1,
      });
      if (claimed.kind !== 'claimed') throw new Error('expected claimed');
      clock += 1_000;
      return byocStore.unpairRunner(claimed.runner.id, 'u-1')!.runner;
    };

    // Case 1: Deterministic 400 on GraphQL createCommitOnBranch -> 'failed' effect -> publishPending recovers cleanly with original snapshot bytes
    const r1 = createUnpairedRunner('a', 'Runner Failed');
    expect(r1.metadataRevision).toBe(2);
    failCommitOnce = true;
    await publisher.publishRunner(requester, r1, 'gw-initial-1');
    expect(byocStore.getPublishedRevision(r1.id, 'conn-1')).toBe(0);
    expect(
      effectStore.findByKey('u-1', 'conn-1', `runner:${r1.id}`, 'put_artifact', `runner-meta:${r1.id}:2`)?.state,
    ).toBe('failed');

    // Gateway restarts with new gatewayId; publishPending must reuse original persisted snapshot & confirm on GitHub
    await publisher.publishPending(requester, 'gw-after-restart');
    expect(byocStore.getPublishedRevision(r1.id, 'conn-1')).toBe(2);
    const r1Eff = effectStore.findByKey('u-1', 'conn-1', `runner:${r1.id}`, 'put_artifact', `runner-meta:${r1.id}:2`)!;
    expect(r1Eff).toMatchObject({ state: 'confirmed', attempts: 2 });
    const r1Committed = JSON.parse(blobs.get(r1Eff.blobSha!)!.toString('utf8')) as Record<string, unknown>;
    expect(r1Committed).toMatchObject({
      runnerId: r1.id,
      revision: 2,
      state: 'unpaired',
      gatewayId: 'gw-initial-1',
    });

    // Case 2: Uncertain 504 on GraphQL updateRefs (never landed) -> 'uncertain' effect -> publishPending recovers cleanly
    const r2 = createUnpairedRunner('b', 'Runner Uncertain');
    expect(r2.metadataRevision).toBe(2);
    failUpdateRefsOnce = true;
    await publisher.publishRunner(requester, r2, 'gw-initial-2');
    expect(byocStore.getPublishedRevision(r2.id, 'conn-1')).toBe(0);
    expect(
      effectStore.findByKey('u-1', 'conn-1', `runner:${r2.id}`, 'put_artifact', `runner-meta:${r2.id}:2`)?.state,
    ).toBe('uncertain');

    await publisher.publishPending(requester, 'gw-after-restart-2');
    expect(byocStore.getPublishedRevision(r2.id, 'conn-1')).toBe(2);
    const r2Eff = effectStore.findByKey('u-1', 'conn-1', `runner:${r2.id}`, 'put_artifact', `runner-meta:${r2.id}:2`)!;
    expect(r2Eff).toMatchObject({ state: 'confirmed', attempts: 2 });
    const r2Committed = JSON.parse(blobs.get(r2Eff.blobSha!)!.toString('utf8')) as Record<string, unknown>;
    expect(r2Committed).toMatchObject({
      runnerId: r2.id,
      revision: 2,
      state: 'unpaired',
      gatewayId: 'gw-initial-2',
    });
  });
});
