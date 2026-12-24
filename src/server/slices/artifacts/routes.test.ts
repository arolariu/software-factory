import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type SQLite from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildArtifactManifest } from '../../../shared/slices/artifacts/manifest.js';
import type {
  ArtifactBranchDriftResponse,
  ArtifactBranchStatus,
} from '../../../shared/slices/artifacts/schemas.js';
import type { RepositoryAccess } from '../repositories/types.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { ApiFailure, sendProblem } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { scanArchitectureViolations } from '../../core/architecture-rules.js';
import { createFactoryInstanceStore } from '../settings/instance.js';
import {
  createArtifactsModule,
  createArtifactVisualUploader,
} from './module.js';
import { registerArtifactRoutes, type ArtifactRoutesPort } from './routes.js';

vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: async () => undefined,
}));

const origin = 'https://factory.example';
const cookie = 'factory_session=session-one';
const authHeaders = { cookie };
const writeHeaders = { cookie, origin, 'x-csrf-token': 'csrf-one' };
const requester = { id: 'alice' };

const sampleStatus: ArtifactBranchStatus = {
  connectionId: 'conn-1',
  branchName: 'software-factory-artifacts-alice',
  ownerAlias: 'alice',
  state: 'ready',
  reasonCode: null,
  rootCommitSha: 'a'.repeat(40),
  lastFactoryCommitSha: 'b'.repeat(40),
  observedHeadSha: 'b'.repeat(40),
  lastVerifiedAt: '2026-12-16T00:00:00.000Z',
  pendingMetadataCount: 2,
};

const sampleDrift: ArtifactBranchDriftResponse = {
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  files: [
    {
      path: 'jobs/audit/job.yaml',
      status: 'modified',
      patch: '@@ -1,1 +1,1 @@\n-status: active\n+status: paused',
      valid: true,
      validationError: null,
    },
  ],
  valid: true,
  totalFiles: 1,
  offset: 0,
  limit: 50,
  hasMore: false,
  truncated: false,
  omittedCount: 0,
};

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      results.push(full);
    }
  }
  return results;
}

describe('artifacts slice routes, module composition, and architectural invariants', () => {
  let app: FastifyInstance | undefined;
  const databases: SQLite.Database[] = [];

  afterEach(async () => {
    await app?.close();
    app = undefined;
    for (const db of databases.splice(0)) db.close();
  });

  async function buildRoutesApp(artifacts?: ArtifactRoutesPort): Promise<FastifyInstance> {
    app = Fastify({
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
      frameworkErrors: sendProblem,
    });
    const guards = createSessionGuards({
      origin,
      resolveRequester: (sid) => (sid === 'session-one' ? requester : null),
      verifyCsrf: (sid, token) => sid === 'session-one' && token === 'csrf-one',
    });
    registerArtifactRoutes(app, { artifacts, guards });
    await app.ready();
    return app;
  }

  it('registers all 5 artifact-branch routes with auth, CSRF, null JSON wire format, and drift pagination', async () => {
    const getBranch = vi.fn<NonNullable<ArtifactRoutesPort['getBranch']>>(() => sampleStatus);
    const getDrift = vi.fn<NonNullable<ArtifactRoutesPort['getDrift']>>(() => sampleDrift);
    const initialize = vi.fn<NonNullable<ArtifactRoutesPort['initialize']>>(() => sampleStatus);
    const recheck = vi.fn<NonNullable<ArtifactRoutesPort['recheck']>>(() => sampleStatus);
    const acknowledgeDrift = vi.fn<NonNullable<ArtifactRoutesPort['acknowledgeDrift']>>(() => sampleStatus);

    const server = await buildRoutesApp({
      getBranch,
      getDrift,
      initialize,
      recheck,
      acknowledgeDrift,
    });

    // Unauthenticated GETs return 401 and HEAD is disabled (404)
    for (const url of [
      '/api/connections/conn-1/artifacts/branch',
      '/api/connections/conn-1/artifacts/branch/drift',
    ]) {
      const unauth = await server.inject({ method: 'GET', url });
      expect(unauth.statusCode).toBe(401);
      expect(unauth.headers['cache-control']).toBe('no-store');
      expect(unauth.json()).toMatchObject({ code: 'AUTH_REQUIRED' });

      const head = await server.inject({ method: 'HEAD', url, headers: authHeaders });
      expect(head.statusCode).toBe(404);
    }

    // GET /branch returns validated status and exact 'null' UTF-8 JSON body when null
    const okBranch = await server.inject({
      method: 'GET',
      url: '/api/connections/conn-1/artifacts/branch',
      headers: authHeaders,
    });
    expect(okBranch.statusCode).toBe(200);
    expect(okBranch.headers['cache-control']).toBe('no-store');
    expect(okBranch.json()).toEqual(sampleStatus);
    expect(getBranch).toHaveBeenCalledExactlyOnceWith(requester, 'conn-1');

    getBranch.mockReturnValueOnce(null);
    const nullBranch = await server.inject({
      method: 'GET',
      url: '/api/connections/conn-1/artifacts/branch',
      headers: authHeaders,
    });
    expect(nullBranch.statusCode).toBe(200);
    expect(nullBranch.headers['cache-control']).toBe('no-store');
    expect(nullBranch.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(nullBranch.body).toBe('null');
    expect(nullBranch.json()).toBeNull();

    // GET /drift forwards optional offset and limit and validates query & output strictly
    const driftDefault = await server.inject({
      method: 'GET',
      url: '/api/connections/conn-1/artifacts/branch/drift',
      headers: authHeaders,
    });
    expect(driftDefault.statusCode).toBe(200);
    expect(driftDefault.json()).toEqual(sampleDrift);
    expect(getDrift).toHaveBeenLastCalledWith(requester, 'conn-1');

    const driftPaged = await server.inject({
      method: 'GET',
      url: '/api/connections/conn-1/artifacts/branch/drift?offset=10&limit=25',
      headers: authHeaders,
    });
    expect(driftPaged.statusCode).toBe(200);
    expect(getDrift).toHaveBeenLastCalledWith(requester, 'conn-1', { offset: 10, limit: 25 });

    for (const badUrl of [
      '/api/connections/conn-1/artifacts/branch/drift?offset=-1',
      '/api/connections/conn-1/artifacts/branch/drift?offset=01',
      '/api/connections/conn-1/artifacts/branch/drift?limit=0',
      '/api/connections/conn-1/artifacts/branch/drift?limit=51',
      '/api/connections/conn-1/artifacts/branch/drift?extra=1',
      '/api/connections/-bad/artifacts/branch/drift',
    ]) {
      const bad = await server.inject({ method: 'GET', url: badUrl, headers: authHeaders });
      expect(bad.statusCode, badUrl).toBe(400);
      expect(bad.json()).toMatchObject({ code: 'INVALID_REQUEST' });
    }

    getDrift.mockReturnValueOnce({ baseSha: 'invalid' } as unknown as ArtifactBranchDriftResponse);
    const malformed = await server.inject({
      method: 'GET',
      url: '/api/connections/conn-1/artifacts/branch/drift',
      headers: authHeaders,
    });
    expect(malformed.statusCode).toBe(500);
    expect(malformed.json()).toMatchObject({ code: 'INTERNAL_ERROR' });

    // POST actions enforce session + CSRF + Origin + empty body schema
    for (const [suffix, fn] of [
      ['initialize', initialize],
      ['recheck', recheck],
      ['acknowledge-drift', acknowledgeDrift],
    ] as const) {
      const url = `/api/connections/conn-1/artifacts/branch/${suffix}`;
      expect((await server.inject({ method: 'POST', url })).statusCode).toBe(401);
      expect((await server.inject({ method: 'POST', url, headers: authHeaders })).statusCode).toBe(403);
      expect(
        (await server.inject({
          method: 'POST',
          url,
          headers: { ...writeHeaders, origin: 'https://evil.example' },
        })).statusCode,
      ).toBe(403);
      expect(
        (await server.inject({
          method: 'POST',
          url,
          headers: writeHeaders,
          payload: { extra: true },
        })).statusCode,
      ).toBe(400);
      expect(fn).not.toHaveBeenCalled();

      const ok = await server.inject({ method: 'POST', url, headers: writeHeaders });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(ok.json()).toEqual(sampleStatus);
      expect(fn).toHaveBeenCalledExactlyOnceWith(requester, 'conn-1');
    }

    acknowledgeDrift.mockImplementationOnce(() => {
      throw new ApiFailure('JOB_INVALID_YAML');
    });
    const invalidYaml = await server.inject({
      method: 'POST',
      url: '/api/connections/conn-1/artifacts/branch/acknowledge-drift',
      headers: writeHeaders,
    });
    expect(invalidYaml.statusCode).toBe(422);
    expect(invalidYaml.json()).toMatchObject({ code: 'JOB_INVALID_YAML' });
  });

  it('distinguishes unconfigured portal (503) from unavailable individual capabilities (409)', async () => {
    const unconfigured = await buildRoutesApp(undefined);
    expect(
      (await unconfigured.inject({
        method: 'GET',
        url: '/api/connections/conn-1/artifacts/branch',
        headers: authHeaders,
      })).json(),
    ).toMatchObject({ status: 503, code: 'TEMPORARILY_UNAVAILABLE' });
    expect(
      (await unconfigured.inject({
        method: 'POST',
        url: '/api/connections/conn-1/artifacts/branch/initialize',
        headers: writeHeaders,
      })).json(),
    ).toMatchObject({ status: 503, code: 'TEMPORARILY_UNAVAILABLE' });
    await unconfigured.close();

    const emptyPort = await buildRoutesApp({});
    for (const req of [
      { method: 'GET' as const, url: '/api/connections/conn-1/artifacts/branch', headers: authHeaders },
      { method: 'GET' as const, url: '/api/connections/conn-1/artifacts/branch/drift', headers: authHeaders },
      { method: 'POST' as const, url: '/api/connections/conn-1/artifacts/branch/initialize', headers: writeHeaders },
      { method: 'POST' as const, url: '/api/connections/conn-1/artifacts/branch/recheck', headers: writeHeaders },
      { method: 'POST' as const, url: '/api/connections/conn-1/artifacts/branch/acknowledge-drift', headers: writeHeaders },
    ]) {
      const res = await emptyPort.inject(req);
      expect(res.statusCode, req.url).toBe(409);
      expect(res.json()).toMatchObject({ status: 409, code: 'CAPABILITY_UNAVAILABLE' });
    }
  });

  it('composes createArtifactsModule, createArtifactVisualUploader, and atomic SQLite batch/effect transactions (Review Focus #4)', async () => {
    const db = openMigratedTestDb();
    databases.push(db);
    db.exec(`
      INSERT INTO users VALUES ('alice');
      INSERT INTO identities (id, user_id, provider, issuer, subject)
        VALUES ('id-alice', 'alice', 'github', 'portal:github.com', '42');
      INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
        VALUES ('repo-1', 'github', 'github.com', 'octo', '777', 'https://github.com/octo/demo');
      INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
        VALUES ('conn-1', 'repo-1', 'alice', 'id-alice', 1000);
    `);

    const connection: RepositoryAccess = {
      id: 'conn-1',
      repoId: 'repo-1',
      generation: 1,
      grantId: 'grant-1',
      provider: 'github',
      repositoryId: '777',
      scope: '42',
      target: { host: 'github.com', scope: 'octo', project: null, name: 'demo' },
      subject: '42',
    };

    const headSha = 'c'.repeat(40);
    const manifest = buildArtifactManifest({
      ownerAlias: 'alice',
      provider: 'github',
      repositoryId: '777',
      createdAt: '2026-12-16T00:00:00.000Z',
    });
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const manifestBlobSha = createHash('sha1')
      .update(`blob ${manifestBytes.length}\0`)
      .update(manifestBytes)
      .digest('hex');

    const hydratedHeads: string[] = [];
    const instance = createFactoryInstanceStore(db);
    const artifactsModule = createArtifactsModule({
      db,
      instance,
      resolve: async () => ({ connection, token: 'ghs_test', subject: '42' }),
      resolveConnection: (id, req) => (id === 'conn-1' && req.id === 'alice' ? connection : undefined),
      resolveOwnerAlias: async () => ({ ownerAlias: 'alice' }),
      onHydrateNeeded: (_req, _connId, sha) => {
        hydratedHeads.push(sha);
      },
      fetcher: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === '/repos/octo/demo') {
          return Response.json({ id: 777, default_branch: 'main', permissions: { push: true } });
        }
        if (pathname === '/repos/octo/demo/git/ref/heads/software-factory-artifacts-alice') {
          return Response.json({ object: { sha: headSha } }, { headers: { etag: '"etag-1"' } });
        }
        if (pathname === '/repos/octo/demo/contents/manifest.json') {
          return Response.json({ type: 'file', sha: manifestBlobSha });
        }
        if (pathname === `/repos/octo/demo/git/blobs/${manifestBlobSha}`) {
          return Response.json({
            sha: manifestBlobSha,
            size: manifestBytes.length,
            encoding: 'base64',
            content: manifestBytes.toString('base64'),
          });
        }
        if (pathname === `/repos/octo/demo/git/commits/${headSha}`) {
          return Response.json({ sha: headSha, tree: { sha: 'd'.repeat(40) }, parents: [] });
        }
        if (pathname === `/repos/octo/demo/git/trees/${'d'.repeat(40)}`) {
          return Response.json({
            truncated: false,
            tree: [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha, size: manifestBytes.length }],
          });
        }
        throw new Error(`Unexpected fetch: ${pathname}`);
      },
    });

    expect(artifactsModule.getBranch(requester, 'conn-1')).toBeNull();
    expect(() => artifactsModule.getBranch(requester, 'unknown')).toThrow(ApiFailure);

    const initialized = await artifactsModule.initializeBranch(requester, 'conn-1');
    expect(initialized).toMatchObject({
      connectionId: 'conn-1',
      branchName: 'software-factory-artifacts-alice',
      state: 'ready',
      observedHeadSha: headSha,
      pendingMetadataCount: 0,
    });
    expect(hydratedHeads).toEqual([headSha]);

    const rechecked = await artifactsModule.recheckBranch(requester, 'conn-1');
    expect(rechecked.state).toBe('ready');
    expect(hydratedHeads).toEqual([headSha, headSha]);

    artifactsModule.branches.markHydrated('conn-1', headSha);
    await artifactsModule.recheckBranch(requester, 'conn-1');
    expect(hydratedHeads).toEqual([headSha, headSha]);

    artifactsModule.branches.markDrifted('conn-1', {
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: headSha,
    });
    const acknowledged = await artifactsModule.acknowledgeDrift(requester, 'conn-1');
    expect(acknowledged.state).toBe('ready');
    expect(hydratedHeads).toEqual([headSha, headSha, headSha]);

    // Review Focus #4: atomic transaction rolls back attachment_batches creation if attachment limit is exceeded or path fails
    for (let i = 0; i < 10; i += 1) {
      const reserved = artifactsModule.effects.reserve({
        userId: 'alice',
        connectionId: 'conn-1',
        scopeId: 'batch-atomic',
        namespace: 'attachments',
        operation: 'put_artifact',
        requestId: `req-${i}`,
        branchName: 'software-factory-artifacts-alice',
        displayName: `img-${i}.png`,
        mimeType: 'image/png',
        sizeBytes: 32,
        contentDigest: 'e'.repeat(64),
        host: 'github.com',
      });
      artifactsModule.effects.begin(reserved.id, 'software-factory-artifacts-alice');
      artifactsModule.effects.confirm(reserved.id, {
        kind: 'path_confirmed',
        providerRef: 'software-factory-artifacts-alice',
        path: reserved.repositoryPath,
        blobSha: 'f'.repeat(40),
        commitSha: headSha,
        observedAt: 2000,
      });
    }
    expect(() =>
      artifactsModule.effects.reserve({
        userId: 'alice',
        connectionId: 'conn-1',
        scopeId: 'batch-rollback-invalid-mime',
        namespace: 'attachments',
        operation: 'put_artifact',
        requestId: 'req-bad',
        branchName: 'software-factory-artifacts-alice',
        displayName: 'bad.svg',
        mimeType: 'image/svg+xml',
        sizeBytes: 32,
        contentDigest: 'e'.repeat(64),
        host: 'github.com',
      }),
    ).toThrow(TypeError);
    // Because reserve runs inside db.transaction(...).immediate, ensureBatchStmt is rolled back when createAttachmentPath throws!
    expect(artifactsModule.effects.getAttachmentBatch('alice', 'conn-1', 'batch-rollback-invalid-mime')).toBeUndefined();

    // Complete batch publish atomically updates attachment_batches and links confirmed artifact_effects.reference_url
    const issueUrl = 'https://github.com/octo/demo/issues/99';
    artifactsModule.effects.completeAttachmentBatchPublish('alice', 'conn-1', 'batch-atomic', issueUrl);
    expect(artifactsModule.effects.getAttachmentBatch('alice', 'conn-1', 'batch-atomic')?.state).toBe('published');
    const linked = db
      .prepare<[string], { count: number }>(
        "SELECT COUNT(*) AS count FROM artifact_effects WHERE scope_id = ? AND reference_url = 'https://github.com/octo/demo/issues/99'",
      )
      .get('batch-atomic');
    expect(linked?.count).toBe(10);

    // Visual uploader builds deterministic jobs/<runId>/visual-evidence/<hex32>.<ext> URL
    const putArtifact = vi.fn(async (_req, _connId, input) => ({
      effect: { commitSha: headSha, repositoryPath: input.repositoryPath } as never,
      branch: {} as never,
      connection,
    }));
    const uploader = createArtifactVisualUploader({ putArtifact });
    const uploaded = await uploader.upload({
      requesterId: 'alice',
      connectionId: 'conn-1',
      runId: 'run-7',
      key: 'before',
      bytes: Buffer.from([1, 2, 3]),
      mimeType: 'image/webp',
      displayName: 'before.webp',
    });
    expect(uploaded.url).toMatch(
      new RegExp(`^https://github\\.com/octo/demo/raw/${headSha}/jobs/run-7/visual-evidence/[0-9a-f]{32}\\.webp$`),
    );

    putArtifact.mockResolvedValueOnce({
      effect: { commitSha: 'invalid-sha', repositoryPath: 'jobs/run-7/visual-evidence/x.png' } as never,
      branch: {} as never,
      connection,
    });
    await expect(
      uploader.upload({
        requesterId: 'alice',
        connectionId: 'conn-1',
        runId: 'run-7',
        key: 'after',
        bytes: Buffer.from([1]),
        mimeType: 'image/png',
        displayName: 'after.png',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  });

  it('enforces <= 750 LOC per implementation file and single-slice SQLite write ownership across artifacts', () => {
    const repoRoot = resolve(import.meta.dirname, '../../../..');
    const serverSliceDir = resolve(repoRoot, 'src/server/slices/artifacts');
    const sharedSliceDir = resolve(repoRoot, 'src/shared/slices/artifacts');

    const violations = scanArchitectureViolations({
      rootDir: repoRoot,
      scopedDirs: ['src/shared/slices/artifacts', 'src/server/slices/artifacts'],
      maxImplementationLines: 750,
    });
    expect(violations).toEqual([]);

    const ownedTables = new Set([
      'artifact_branches',
      'artifact_ownership_holds',
      'artifact_effects',
      'attachment_batches',
      'work_item_metadata',
      'synced_artifact_blobs',
      'artifact_metadata_outbox',
    ]);
    const writeTablePattern =
      /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|(?<!DO\s+)UPDATE(?=\s+[a-z_][a-z0-9_]*\s+SET\b)|DELETE\s+FROM)\s+([a-z_][a-z0-9_]*)\b/gi;

    for (const filePath of collectTsFiles(serverSliceDir)) {
      const content = readFileSync(filePath, 'utf8');
      for (const match of content.matchAll(writeTablePattern)) {
        const table = match[1]!.toLowerCase();
        expect(
          ownedTables.has(table),
          `Unexpected write to "${table}" in ${relative(repoRoot, filePath)}`,
        ).toBe(true);
      }
    }
    expect(collectTsFiles(sharedSliceDir).length).toBeGreaterThanOrEqual(5);
  });
});
