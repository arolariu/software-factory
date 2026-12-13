import { createHash } from 'node:crypto';
import SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ARTIFACT_MANIFEST_PATH,
  buildArtifactManifest,
} from '../../shared/artifacts.js';
import {
  ATTACHMENT_DIRECTORY,
  ATTACHMENT_MAX_BYTES,
  AttachmentUploadResponse,
  type AttachmentMimeType,
  type AttachmentUploadRequest,
} from '../../shared/attachments.js';
import { ApiFailure } from '../http/problems.js';
import { migrate } from '../persistence/migrations.js';
import { createArtifactAttachmentService } from './artifact-attachments.js';
import { createArtifactBranchStore } from './artifact-branch-store.js';
import {
  ArtifactRequestIdReuseError,
  createArtifactEffectStore,
  type ArtifactEffect,
} from './artifact-effects.js';
import { createArtifactGitHubService, type ArtifactGitHubService } from './artifact-github.js';
import type { RepositoryAccess } from './provider.js';

vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: async () => undefined,
}));

const alice = { id: 'alice' };
const bob = { id: 'bob' };
const branchName = 'software-factory-artifacts-arolariu';

const samplePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const sampleGif = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=',
  'base64',
);

const gitBlobSha = (bytes: Buffer) =>
  createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
const fakeSha = (seed: string) =>
  createHash('sha1').update(seed).digest('hex');

const octoConnection: RepositoryAccess = {
  id: 'conn-1',
  repoId: 'repo-1',
  generation: 1,
  grantId: 'grant-1',
  provider: 'github',
  repositoryId: '7',
  scope: 'octo',
  target: { host: 'github.com', scope: 'octo', name: 'repo', project: null },
};

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

interface MockGitCommit {
  sha: string;
  treeSha: string;
  parents: string[];
  message: string;
  files: Map<string, string>;
}

function createFixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('alice'), ('bob');
    INSERT INTO identities (id, user_id, provider, issuer, subject, login) VALUES
      ('id-alice', 'alice', 'github', 'portal:github.com', '1', 'arolariu'),
      ('id-bob', 'bob', 'github', 'portal:github.com', '2', 'bob');
    INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url) VALUES
      ('repo-1', 'github', 'github.com', 'octo', '7', 'https://github.com/octo/repo'),
      ('repo-2', 'github', 'github.com', 'octo', '8', 'https://github.com/octo/other');
    INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at) VALUES
      ('conn-1', 'repo-1', 'alice', 'id-alice', 1),
      ('conn-2', 'repo-2', 'alice', 'id-alice', 2);
  `);

  const clock = { now: 1_700_000_000_000 };
  const branches = createArtifactBranchStore(db, () => clock.now);
  const effects = createArtifactEffectStore(db, () => clock.now);

  const blobs = new Map<string, Buffer>();
  const trees = new Map<string, Map<string, string>>();
  const commits = new Map<string, MockGitCommit>();
  const refs = new Map<string, string>();
  let refCounter = 1;
  let patchMode: 'ok' | 'timeout-commit' | 'timeout-no-commit' | 'rate-limit' = 'ok';
  let tamperedBlobSha: string | null = null;
  let tamperedBlobBytes: Buffer | null = null;

  const json = (data: unknown, status = 200, headers?: Record<string, string>) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  const fetcher: typeof fetch = async (url, init) => {
    const parsed = new URL(String(url));
    const path = parsed.pathname.replace('/repos/octo/repo', '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};

    if (path === '' && method === 'GET') {
      return json({ id: 7, node_id: 'R_kgDO7', default_branch: 'main', permissions: { push: true, pull: true } });
    }
    if (path.startsWith('/git/ref/heads/') && method === 'GET') {
      const branch = decodeURIComponent(path.slice('/git/ref/heads/'.length));
      const head = refs.get(branch);
      if (!head) return json({ message: 'Not Found' }, 404);
      return json({ ref: `refs/heads/${branch}`, object: { sha: head } }, 200, { etag: `W/"etag-${refCounter}"` });
    }
    if (path === '/git/blobs' && method === 'POST') {
      const bytes = Buffer.from(String(body['content']), 'base64');
      const sha = gitBlobSha(bytes);
      blobs.set(sha, bytes);
      return json({ sha }, 201);
    }
    if (path.startsWith('/git/blobs/') && method === 'GET') {
      const sha = path.slice('/git/blobs/'.length);
      const bytes = tamperedBlobSha === sha && tamperedBlobBytes ? tamperedBlobBytes : blobs.get(sha);
      if (!bytes) return json({ message: 'Not Found' }, 404);
      return json({
        sha,
        size: bytes.length,
        encoding: 'base64',
        content: bytes.toString('base64'),
      });
    }
    if (path === '/git/trees' && method === 'POST') {
      const files = new Map<string, string>();
      const baseTree = body['base_tree'];
      if (typeof baseTree === 'string') {
        const baseCommit = commits.get(baseTree);
        const existing = baseCommit ? baseCommit.files : trees.get(baseTree);
        if (existing) {
          for (const [k, v] of existing) files.set(k, v);
        }
      }
      const entries = body['tree'] as Array<{ path: string; sha: string }>;
      for (const entry of entries) files.set(entry.path, entry.sha);
      const treeSha = fakeSha(`tree:${[...files.entries()].sort().map(([k, v]) => `${k}=${v}`).join('|')}`);
      trees.set(treeSha, files);
      return json({ sha: treeSha }, 201);
    }
    if (path === '/git/commits' && method === 'POST') {
      const treeSha = String(body['tree']);
      const parents = (body['parents'] as string[]) ?? [];
      const message = String(body['message']);
      const files = new Map(trees.get(treeSha) ?? []);
      const commitSha = fakeSha(`commit:${treeSha}:${parents.join(',')}:${message}:${commits.size}`);
      commits.set(commitSha, { sha: commitSha, treeSha, parents, message, files });
      return json({ sha: commitSha }, 201);
    }
    if (path.startsWith('/git/commits/') && method === 'GET') {
      const sha = path.slice('/git/commits/'.length);
      const commit = commits.get(sha);
      if (!commit) return json({ message: 'Not Found' }, 404);
      return json({ sha: commit.sha, tree: { sha: commit.treeSha }, parents: commit.parents.map((p) => ({ sha: p })) });
    }
    if (path.startsWith('/git/trees/') && method === 'GET') {
      const tSha = path.slice('/git/trees/'.length);
      const treeFiles = trees.get(tSha);
      if (!treeFiles) return json({ message: 'Not Found' }, 404);
      const topLevel = new Map<string, 'blob' | 'tree'>();
      for (const filePath of treeFiles.keys()) {
        const slash = filePath.indexOf('/');
        if (slash < 0) topLevel.set(filePath, 'blob');
        else topLevel.set(filePath.slice(0, slash), 'tree');
      }
      return json({
        sha: tSha,
        truncated: false,
        tree: [...topLevel.entries()].map(([entryPath, type]) => ({
          path: entryPath,
          type,
          sha: fakeSha(`entry:${tSha}:${entryPath}`),
        })),
      });
    }
    if (path === '/git/refs' && method === 'POST') {
      const ref = String(body['ref']);
      const branch = ref.replace(/^refs\/heads\//, '');
      const sha = String(body['sha']);
      refs.set(branch, sha);
      refCounter += 1;
      return json({ ref, object: { sha } }, 201, { etag: `W/"etag-${refCounter}"` });
    }
    if (parsed.pathname === '/graphql' && method === 'POST') {
      if (patchMode === 'rate-limit') {
        return json({ message: 'rate limit' }, 429, { 'retry-after': '5' });
      }
      if (patchMode === 'timeout-no-commit') {
        throw new Error('network timeout');
      }
      const queryText = String(body['query'] ?? '');
      if (queryText.includes('createCommitOnBranch')) {
        const input = ((body['variables'] as Record<string, unknown> | undefined)?.['input'] ?? {}) as {
          branch?: { branchName?: string };
          message?: { headline?: string };
          fileChanges?: { additions?: Array<{ path: string; contents: string }> };
        };
        const branch = String(input.branch?.branchName ?? '');
        const currentHead = refs.get(branch);
        const baseCommit = currentHead ? commits.get(currentHead) : undefined;
        const files = new Map(baseCommit?.files ?? []);
        for (const addition of input.fileChanges?.additions ?? []) {
          const bytes = Buffer.from(String(addition.contents), 'base64');
          const bSha = gitBlobSha(bytes);
          blobs.set(bSha, bytes);
          files.set(addition.path, bSha);
        }
        const treeSha = fakeSha(`tree:${[...files.entries()].sort().map(([k, v]) => `${k}=${v}`).join('|')}`);
        trees.set(treeSha, files);
        const commitSha = fakeSha(`commit:${treeSha}:${currentHead ?? ''}:${input.message?.headline ?? ''}:${commits.size}`);
        commits.set(commitSha, {
          sha: commitSha,
          treeSha,
          parents: currentHead ? [currentHead] : [],
          message: String(input.message?.headline ?? ''),
          files,
        });
        refs.set(branch, commitSha);
        refCounter += 1;
        if (patchMode === 'timeout-commit') {
          throw new Error('network timeout after remote commit');
        }
        return json({ data: { createCommitOnBranch: { commit: { oid: commitSha } } } }, 200);
      }
      const vars = (body['variables'] ?? {}) as { refName?: string; beforeOid?: string; afterOid?: string };
      const branch = String(vars.refName ?? '').replace(/^refs\/heads\//, '');
      const sha = String(vars.afterOid ?? '');
      refs.set(branch, sha);
      refCounter += 1;
      if (patchMode === 'timeout-commit') {
        throw new Error('network timeout after remote commit');
      }
      return json({ data: { updateRefs: { clientMutationId: null } } }, 200);
    }
    if (path.startsWith('/git/refs/heads/') && method === 'PATCH') {
      const branch = decodeURIComponent(path.slice('/git/refs/heads/'.length));
      const sha = String(body['sha']);
      if (patchMode === 'rate-limit') {
        return json({ message: 'rate limit' }, 429, { 'retry-after': '5' });
      }
      if (patchMode === 'timeout-no-commit') {
        throw new Error('network timeout');
      }
      refs.set(branch, sha);
      refCounter += 1;
      if (patchMode === 'timeout-commit') {
        throw new Error('network timeout after remote commit');
      }
      return json({ ref: `refs/heads/${branch}`, object: { sha } }, 200, { etag: `W/"etag-${refCounter}"` });
    }
    if (path.startsWith('/contents/') && method === 'GET') {
      const filePath = decodeURIComponent(path.slice('/contents/'.length));
      const ref = parsed.searchParams.get('ref') ?? '';
      const commit = commits.get(ref);
      const blobSha = commit?.files.get(filePath);
      if (!blobSha) return json({ message: 'Not Found' }, 404);
      return json({ type: 'file', path: filePath, sha: blobSha });
    }
    return json({ message: 'Not Found' }, 404);
  };

  const artifacts = createArtifactGitHubService({
    branches,
    effects,
    resolve: async (requester, connectionId) => {
      if (requester.id !== 'alice' || connectionId !== 'conn-1') throw new ApiFailure('NOT_FOUND');
      return { connection: octoConnection, token: 'ghu_test_token', subject: '1' };
    },
    resolveOwnerAlias: async () => ({ ownerAlias: 'arolariu' }),
    fetcher,
    now: () => clock.now,
  });

  const service = createArtifactAttachmentService({
    artifacts,
    effects,
    resolveConnection: (requester, connectionId) =>
      requester.id === alice.id && connectionId === octoConnection.id ? octoConnection : undefined,
  });

  function seedReadyBranch() {
    const manifest = buildArtifactManifest({
      ownerAlias: 'arolariu',
      provider: 'github',
      repositoryId: '7',
      createdAt: new Date(clock.now).toISOString(),
    });
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const manifestBlobSha = gitBlobSha(manifestBytes);
    blobs.set(manifestBlobSha, manifestBytes);
    const files = new Map([[ARTIFACT_MANIFEST_PATH, manifestBlobSha]]);
    const treeSha = fakeSha('seed-tree');
    trees.set(treeSha, files);
    const rootSha = fakeSha('seed-root');
    commits.set(rootSha, { sha: rootSha, treeSha, parents: [], message: 'init', files });
    refs.set(branchName, rootSha);
    branches.ensureRecord({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'github.com',
      ownerAlias: 'arolariu',
    });
    branches.markReady('conn-1', {
      rootCommitSha: rootSha,
      lastFactoryCommitSha: rootSha,
      observedHeadSha: rootSha,
      etag: 'W/"etag-1"',
    });
    return { rootSha };
  }

  return {
    db,
    branches,
    effects,
    artifacts,
    service,
    commits,
    blobs,
    refs,
    seedReadyBranch,
    setPatchMode(mode: typeof patchMode) { patchMode = mode; },
    tamperBlob(sha: string, bytes: Buffer) { tamperedBlobSha = sha; tamperedBlobBytes = bytes; },
  };
}

const validUpload = (overrides?: Partial<AttachmentUploadRequest>): AttachmentUploadRequest => ({
  requestId: 'req-1',
  batchId: 'batch-1',
  displayName: 'screen.png',
  mimeType: 'image/png',
  contentBase64: samplePng.toString('base64'),
  ...overrides,
});

describe('createArtifactAttachmentService', () => {
  it('uploads a valid PNG into attachments/<uuid>.png and returns a commit-pinned receipt', async () => {
    const { service, effects } = createFixture();
    const result = await service.upload(alice, 'conn-1', validUpload({ displayName: '../my:screen?.png' }));

    expect(Value.Check(AttachmentUploadResponse, result)).toBe(true);
    const effect = effects.get(result.id)!;
    expect(effect.namespace).toBe('attachments');
    expect(effect.scopeId).toBe('batch-1');
    expect(effect.state).toBe('confirmed');
    expect(effect.repositoryPath).toMatch(
      new RegExp(`^${ATTACHMENT_DIRECTORY}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.png$`),
    );
    expect(result).toEqual({
      id: effect.id,
      url: `https://github.com/octo/repo/raw/${effect.commitSha}/${effect.repositoryPath}`,
      previewUrl: `/api/connections/conn-1/attachments/${effect.id}/preview`,
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      displayName: 'my-screen-.png',
    });
  });

  it('delegates to artifacts.putArtifact with namespace attachments and attachments/<uuid>.<ext>', async () => {
    const { effects } = createFixture();
    const commitSha = 'c'.repeat(40);
    const putArtifact = vi.fn<ArtifactGitHubService['putArtifact']>(async (requester, connectionId, input) => {
      const effect: ArtifactEffect = {
        id: '11111111-1111-4111-8111-111111111111',
        userId: requester.id,
        connectionId,
        scopeId: input.scopeId,
        namespace: input.namespace,
        operation: 'put_artifact',
        requestId: input.requestId,
        branchName,
        repositoryPath: input.repositoryPath,
        displayName: input.displayName,
        mimeType: input.mimeType,
        sizeBytes: input.bytes.length,
        contentDigest: sha256(input.bytes),
        host: octoConnection.target.host,
        referenceUrl: null,
        blobSha: gitBlobSha(input.bytes),
        commitSha,
        attempts: 1,
        state: 'confirmed',
        evidence: null,
        reservedAt: 1,
        updatedAt: 1,
      };
      return {
        effect,
        branch: {
          connectionId,
          userId: requester.id,
          host: 'github.com',
          ownerAlias: 'arolariu',
          branchName,
          manifestVersion: 1,
          state: 'ready',
          reasonCode: null,
          rootCommitSha: commitSha,
          lastFactoryCommitSha: commitSha,
          lastHydratedCommitSha: null,
          observedHeadSha: commitSha,
          etag: null,
          lastVerifiedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        connection: octoConnection,
      };
    });

    const service = createArtifactAttachmentService({
      artifacts: {
        putArtifact,
        readArtifactBlob: vi.fn(),
        recheckEffect: vi.fn(),
        abandonEffect: vi.fn(),
          abandonAttachmentBatch: vi.fn(),
      },
      effects,
    });

    const gifUpload = validUpload({
      requestId: 'req-gif',
      displayName: 'anim.gif',
      mimeType: 'image/gif',
      contentBase64: sampleGif.toString('base64'),
    });
    const receipt = await service.upload(alice, 'conn-1', gifUpload);

    expect(putArtifact).toHaveBeenCalledTimes(1);
    const callInput = putArtifact.mock.calls[0]![2];
    expect(callInput.namespace).toBe('attachments');
    expect(callInput.scopeId).toBe('batch-1');
    expect(callInput.requestId).toBe('req-gif');
    expect(callInput.mimeType).toBe('image/gif');
    expect(callInput.bytes).toEqual(sampleGif);
    expect(callInput.repositoryPath).toMatch(/^attachments\/[0-9a-f-]{36}\.gif$/);
    expect(receipt).toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      url: `https://github.com/octo/repo/raw/${commitSha}/${callInput.repositoryPath}`,
      previewUrl: '/api/connections/conn-1/attachments/11111111-1111-4111-8111-111111111111/preview',
      mimeType: 'image/gif',
      sizeBytes: sampleGif.length,
      displayName: 'anim.gif',
    });
  });

  it('handles idempotent sequential and concurrent retries on same (batchId, requestId) without REQUEST_ID_REUSED', async () => {
    const { service, commits } = createFixture();
    const first = await service.upload(alice, 'conn-1', validUpload({ requestId: 'idem-1' }));
    const commitCountAfterFirst = commits.size;
    const second = await service.upload(alice, 'conn-1', validUpload({ requestId: 'idem-1' }));
    expect(second).toEqual(first);
    expect(commits.size).toBe(commitCountAfterFirst);

    const [a, b] = await Promise.all([
      service.upload(alice, 'conn-1', validUpload({ requestId: 'idem-concurrent' })),
      service.upload(alice, 'conn-1', validUpload({ requestId: 'idem-concurrent' })),
    ]);
    expect(a).toEqual(b);
  });

  it('rejects reusing (batchId, requestId) with different bytes or MIME type as REQUEST_ID_REUSED', async () => {
    const { service } = createFixture();
    const first = await service.upload(alice, 'conn-1', validUpload({ requestId: 'reuse-1' }));

    await expect(service.upload(alice, 'conn-1', validUpload({
      requestId: 'reuse-1',
      mimeType: 'image/gif',
      contentBase64: sampleGif.toString('base64'),
    }))).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED', existingId: first.id });

    await expect(service.upload(alice, 'conn-1', validUpload({
      requestId: 'reuse-1',
      displayName: 'other.png',
    }))).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED', existingId: first.id });
  });

  it('hydrates valid saved receipts in order and reports missing, stale, foreign, and wrong-batch IDs', async () => {
    const { service, effects } = createFixture();
    const first = await service.upload(alice, 'conn-1', validUpload({ requestId: 'saved-1', batchId: 'batch-a' }));
    const second = await service.upload(alice, 'conn-1', validUpload({ requestId: 'saved-2', batchId: 'batch-a' }));
    const wrongBatch = await service.upload(alice, 'conn-1', validUpload({ requestId: 'saved-other', batchId: 'batch-b' }));
    const foreignId = '11111111-2222-4222-8222-111111111111';
    const get = vi.fn((id: string) => {
      if (id === foreignId) return { ...effects.get(second.id)!, id, userId: 'bob' };
      if (id === first.id) return { ...effects.get(first.id)!, state: 'abandoned' as const };
      return effects.get(id);
    });
    const readArtifactBlob = vi.fn();
    const isolated = createArtifactAttachmentService({
      artifacts: {
        putArtifact: vi.fn(),
        readArtifactBlob,
        recheckEffect: vi.fn(),
        abandonEffect: vi.fn(),
        abandonAttachmentBatch: vi.fn(),
      },
      effects: { get, findByKey: vi.fn() },
      resolveConnection: (requester, connectionId) =>
        requester.id === alice.id && connectionId === 'conn-1' ? octoConnection : undefined,
    });

    expect(isolated.resolveReceipts(
      alice,
      'conn-1',
      'batch-a',
      [second.id, 'missing', first.id, foreignId, wrongBatch.id],
    )).toEqual({
      attachmentReceipts: [second],
      unavailableAttachmentReceiptIds: ['missing', first.id, foreignId, wrongBatch.id],
    });
    expect(readArtifactBlob).not.toHaveBeenCalled();
    expect(() => isolated.resolveReceipts(bob, 'conn-1', 'batch-a', [second.id]))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  });

  it('maps invalid image, MIME mismatch, unsupported MIME, >10 MiB, and >10 images per batch to ApiFailure', async () => {
    const { service, seedReadyBranch } = createFixture();
    seedReadyBranch();

    await expect(service.upload(alice, 'conn-1', validUpload({
      contentBase64: Buffer.from('not-an-image').toString('base64'),
    }))).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID_IMAGE' });

    await expect(service.upload(alice, 'conn-1', validUpload({
      mimeType: 'image/jpeg',
      contentBase64: samplePng.toString('base64'),
    }))).rejects.toMatchObject({ code: 'ATTACHMENT_TYPE_MISMATCH' });

    await expect(service.upload(alice, 'conn-1', validUpload({
      mimeType: 'image/svg+xml' as AttachmentMimeType,
      contentBase64: samplePng.toString('base64'),
    }))).rejects.toMatchObject({ code: 'ATTACHMENT_UNSUPPORTED_TYPE' });

    await expect(service.upload(alice, 'conn-1', validUpload({
      contentBase64: Buffer.alloc(ATTACHMENT_MAX_BYTES + 1).toString('base64'),
    }))).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });

    await expect(service.upload(alice, 'conn-1', validUpload({
      contentBase64: Buffer.alloc(ATTACHMENT_MAX_BYTES + 1024).toString('base64'),
    }))).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });

    await expect(service.upload(alice, 'conn-1', validUpload({
      contentBase64: '%%%',
    }))).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(service.upload(alice, 'conn-1', validUpload({
      contentBase64: 'AB==',
    }))).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    for (let i = 0; i < 10; i++) {
      await service.upload(alice, 'conn-1', validUpload({ requestId: `batch-limit-${i}`, batchId: 'full-batch' }));
    }
    await expect(service.upload(alice, 'conn-1', validUpload({
      requestId: 'batch-limit-10',
      batchId: 'full-batch',
    }))).rejects.toMatchObject({ code: 'ATTACHMENT_COUNT_EXCEEDED' });
  });

  it('maps ArtifactRequestIdReuseError and invalid receipts from putArtifact', async () => {
    const { effects } = createFixture();
    const reuseService = createArtifactAttachmentService({
      artifacts: {
        putArtifact: vi.fn().mockRejectedValue(new ArtifactRequestIdReuseError('eff-existing')),
        readArtifactBlob: vi.fn(),
        recheckEffect: vi.fn(),
        abandonEffect: vi.fn(),
          abandonAttachmentBatch: vi.fn(),
      },
      effects,
    });
    await expect(reuseService.upload(alice, 'conn-1', validUpload()))
      .rejects.toMatchObject({ code: 'REQUEST_ID_REUSED', existingId: 'eff-existing' });

    const invalidReceiptService = createArtifactAttachmentService({
      artifacts: {
        putArtifact: vi.fn().mockResolvedValue({
          effect: {
            id: '11111111-1111-4111-8111-111111111111',
            userId: 'alice',
            connectionId: 'conn-1',
            scopeId: 'batch-1',
            namespace: 'attachments',
            operation: 'put_artifact',
            requestId: 'req-1',
            branchName,
            repositoryPath: 'attachments/not-a-uuid.png',
            displayName: 'screen.png',
            mimeType: 'image/png',
            sizeBytes: samplePng.length,
            contentDigest: sha256(samplePng),
            host: 'github.com',
            referenceUrl: null,
            blobSha: gitBlobSha(samplePng),
            commitSha: 'c'.repeat(40),
            attempts: 1,
            state: 'confirmed',
            evidence: null,
            reservedAt: 1,
            updatedAt: 1,
          },
          branch: {} as never,
          connection: octoConnection,
        }),
        readArtifactBlob: vi.fn(),
        recheckEffect: vi.fn(),
        abandonEffect: vi.fn(),
          abandonAttachmentBatch: vi.fn(),
      },
      effects,
    });
    await expect(invalidReceiptService.upload(alice, 'conn-1', validUpload()))
      .rejects.toThrow('Invalid attachment receipt');
  });

  describe('preview', () => {
    it('returns decoded image bytes and mimeType for owned confirmed attachment', async () => {
      const { service } = createFixture();
      const uploaded = await service.upload(alice, 'conn-1', validUpload());
      const result = await service.preview(alice, 'conn-1', uploaded.id);
      expect(result).toEqual({ bytes: samplePng, mimeType: 'image/png' });
    });

    it('rejects non-attachments namespace effects, unconfirmed effects, and foreign users/connections', async () => {
      const { service, effects, seedReadyBranch } = createFixture();
      const { rootSha } = seedReadyBranch();

      const jobEffect = effects.reserve({
        userId: 'alice',
        connectionId: 'conn-1',
        scopeId: 'run-1',
        namespace: 'jobs',
        operation: 'put_artifact',
        requestId: 'job-req-1',
        branchName,
        repositoryPath: 'jobs/run-1/plan.json',
        displayName: 'plan.json',
        mimeType: 'application/json',
        sizeBytes: 2,
        contentDigest: sha256(Buffer.from('{}')),
        host: 'github.com',
      });
      effects.begin(jobEffect.id, branchName);
      effects.confirm(jobEffect.id, {
        kind: 'path_confirmed',
        providerRef: branchName,
        path: jobEffect.repositoryPath,
        blobSha: gitBlobSha(Buffer.from('{}')),
        commitSha: rootSha,
        observedAt: 1,
      });

      const manifestEffect = effects.reserve({
        userId: 'alice',
        connectionId: 'conn-1',
        scopeId: 'conn-1',
        namespace: 'manifest',
        operation: 'init_branch',
        requestId: 'init-req-1',
        branchName,
        repositoryPath: ARTIFACT_MANIFEST_PATH,
        displayName: ARTIFACT_MANIFEST_PATH,
        mimeType: 'application/json',
        sizeBytes: 2,
        contentDigest: sha256(Buffer.from('{}')),
        host: 'github.com',
      });
      effects.begin(manifestEffect.id, branchName);
      effects.confirm(manifestEffect.id, {
        kind: 'path_confirmed',
        providerRef: branchName,
        path: manifestEffect.repositoryPath,
        blobSha: gitBlobSha(Buffer.from('{}')),
        commitSha: rootSha,
        observedAt: 1,
      });

      const reservedAttachment = effects.reserve({
        userId: 'alice',
        connectionId: 'conn-1',
        scopeId: 'batch-unconfirmed',
        namespace: 'attachments',
        operation: 'put_artifact',
        requestId: 'unconfirmed-req',
        branchName,
        displayName: 'pending.png',
        mimeType: 'image/png',
        sizeBytes: samplePng.length,
        contentDigest: sha256(samplePng),
        host: 'github.com',
      });

      const uploaded = await service.upload(alice, 'conn-1', validUpload());

      await expect(service.preview(alice, 'conn-1', 'unknown-id')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.preview(alice, 'conn-1', jobEffect.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.preview(alice, 'conn-1', manifestEffect.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.preview(alice, 'conn-1', reservedAttachment.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.preview(bob, 'conn-1', uploaded.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.preview(alice, 'conn-2', uploaded.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('rejects tampered blob/digest and re-validates decoded image bytes before returning', async () => {
      const { service, effects, tamperBlob, seedReadyBranch } = createFixture();
      const { rootSha } = seedReadyBranch();
      const uploaded = await service.upload(alice, 'conn-1', validUpload());
      const confirmed = effects.get(uploaded.id)!;

      tamperBlob(confirmed.blobSha!, Buffer.from('corrupted-bytes-different-length'));
      await expect(service.preview(alice, 'conn-1', uploaded.id)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

      // Even if readArtifactBlob returns bytes matching sizeBytes + contentDigest, invalid image bytes must fail preview.
      const notAnImage = Buffer.from('this-is-plain-text-not-a-valid-png');
      const forgedEffect = effects.reserve({
        userId: 'alice',
        connectionId: 'conn-1',
        scopeId: 'batch-forged',
        namespace: 'attachments',
        operation: 'put_artifact',
        requestId: 'forged-req',
        branchName,
        displayName: 'forged.png',
        mimeType: 'image/png',
        sizeBytes: notAnImage.length,
        contentDigest: sha256(notAnImage),
        host: 'github.com',
      });
      effects.begin(forgedEffect.id, branchName);
      effects.confirm(forgedEffect.id, {
        kind: 'path_confirmed',
        providerRef: branchName,
        path: forgedEffect.repositoryPath,
        blobSha: gitBlobSha(notAnImage),
        commitSha: rootSha,
        observedAt: 1,
      });

      const forgedService = createArtifactAttachmentService({
        artifacts: {
          putArtifact: vi.fn(),
          readArtifactBlob: vi.fn().mockResolvedValue(notAnImage),
          recheckEffect: vi.fn(),
          abandonEffect: vi.fn(),
          abandonAttachmentBatch: vi.fn(),
        },
        effects,
      });
      await expect(forgedService.preview(alice, 'conn-1', forgedEffect.id))
        .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

      // Also rejects if readArtifactBlob returns bytes whose digest does not match effect.contentDigest.
      const digestMismatchService = createArtifactAttachmentService({
        artifacts: {
          putArtifact: vi.fn(),
          readArtifactBlob: vi.fn().mockResolvedValue(sampleGif),
          recheckEffect: vi.fn(),
          abandonEffect: vi.fn(),
          abandonAttachmentBatch: vi.fn(),
        },
        effects,
      });
      await expect(digestMismatchService.preview(alice, 'conn-1', uploaded.id))
        .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    });
  });

  describe('recheck and cancel', () => {
    it('preserves ATTACHMENT_UNCERTAIN, confirms reconciled uploads, and preserves ATTACHMENT_ABANDONED after cancel', async () => {
      const { service, artifacts, seedReadyBranch, setPatchMode } = createFixture();
      seedReadyBranch();

      // Timeout without remote commit -> uncertain -> recheck stays ATTACHMENT_UNCERTAIN -> cancel -> ATTACHMENT_ABANDONED
      setPatchMode('timeout-no-commit');
      let uncertainId = '';
      try {
        await service.upload(alice, 'conn-1', validUpload({ requestId: 'uncertain-1' }));
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(ApiFailure);
        expect((error as ApiFailure).code).toBe('ATTACHMENT_UNCERTAIN');
        uncertainId = (error as ApiFailure).existingId!;
      }

      setPatchMode('ok');
      await expect(service.recheck(alice, 'conn-1', uncertainId))
        .rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN', existingId: uncertainId });

      await service.cancel(alice, 'conn-1', uncertainId);
      await expect(service.recheck(alice, 'conn-1', uncertainId))
        .rejects.toMatchObject({ code: 'ATTACHMENT_ABANDONED', existingId: uncertainId });
      // Reconcile the branch-level barrier placed by cancelling an uncertain ref update before the next upload.
      await artifacts.inspectBranch(alice, 'conn-1');

      // Timeout after remote commit -> uncertain -> recheck confirms and returns receipt
      setPatchMode('timeout-commit');
      let committedUncertainId = '';
      try {
        await service.upload(alice, 'conn-1', validUpload({ requestId: 'uncertain-committed' }));
        expect.unreachable();
      } catch (error) {
        expect((error as ApiFailure).code).toBe('ATTACHMENT_UNCERTAIN');
        committedUncertainId = (error as ApiFailure).existingId!;
      }

      setPatchMode('ok');
      const confirmed = await service.recheck(alice, 'conn-1', committedUncertainId);
      expect(confirmed.id).toBe(committedUncertainId);
      expect(Value.Check(AttachmentUploadResponse, confirmed)).toBe(true);
    });

    it('preserves ATTACHMENT_RETRYABLE on recheck after retryable failure and allows same-requestId retry', async () => {
      const { service, seedReadyBranch, setPatchMode } = createFixture();
      seedReadyBranch();

      setPatchMode('rate-limit');
      let failedId = '';
      try {
        await service.upload(alice, 'conn-1', validUpload({ requestId: 'retry-1' }));
        expect.unreachable();
      } catch (error) {
        expect((error as ApiFailure).code).toBe('RATE_LIMITED');
        failedId = (error as ApiFailure).existingId!;
      }

      setPatchMode('ok');
      await expect(service.recheck(alice, 'conn-1', failedId))
        .rejects.toMatchObject({ code: 'ATTACHMENT_RETRYABLE', existingId: failedId });

      // Retrying upload with the exact same requestId reuses the reserved effect & path and succeeds!
      const retried = await service.upload(alice, 'conn-1', validUpload({ requestId: 'retry-1' }));
      expect(retried.id).toBe(failedId);
      expect(Value.Check(AttachmentUploadResponse, retried)).toBe(true);
    });

    it('isolates recheck and cancel to owned attachments namespace effects', async () => {
      const { effects } = createFixture();
      const jobEffect = effects.reserve({
        userId: 'alice',
        connectionId: 'conn-1',
        scopeId: 'run-1',
        namespace: 'jobs',
        operation: 'put_artifact',
        requestId: 'job-iso-1',
        branchName,
        repositoryPath: 'jobs/run-1/plan.json',
        displayName: 'plan.json',
        mimeType: 'application/json',
        sizeBytes: 2,
        contentDigest: sha256(Buffer.from('{}')),
        host: 'github.com',
      });

      const recheckEffect = vi.fn();
      const abandonEffect = vi.fn();
      const service = createArtifactAttachmentService({
        artifacts: {
          putArtifact: vi.fn(),
          readArtifactBlob: vi.fn(),
          recheckEffect,
          abandonEffect,
          abandonAttachmentBatch: vi.fn(),
        },
        effects,
      });

      await expect(service.recheck(alice, 'conn-1', jobEffect.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.cancel(alice, 'conn-1', jobEffect.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.recheck(bob, 'conn-1', jobEffect.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.cancel(bob, 'conn-1', jobEffect.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(recheckEffect).not.toHaveBeenCalled();
      expect(abandonEffect).not.toHaveBeenCalled();
    });
  });
});
