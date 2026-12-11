import { createHash } from 'node:crypto';
import SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ARTIFACT_MANIFEST_PATH,
  buildArtifactManifest,
} from '../../shared/artifacts.js';
import { ATTACHMENT_MAX_BYTES } from '../../shared/attachments.js';
import { ApiFailure } from '../http/problems.js';
import { migrate } from '../persistence/migrations.js';
import { createArtifactBranchStore } from './artifact-branch-store.js';
import { ARTIFACT_CANDIDATE_REF, createArtifactEffectStore } from './artifact-effects.js';
import { createArtifactGitHubService } from './artifact-github.js';
import type { RepositoryAccess } from './provider.js';

vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: async () => undefined,
}));

const alice = { id: 'alice' };
const bob = { id: 'bob' };
const branchName = 'software-factory-artifacts-arolariu';

const gitBlobSha = (bytes: Buffer) =>
  createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
const fakeSha = (seed: string) =>
  createHash('sha1').update(seed).digest('hex');

const samplePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const githubConnection: RepositoryAccess = {
  id: 'conn-1',
  repoId: 'repo-1',
  generation: 1,
  grantId: 'grant-1',
  provider: 'github',
  repositoryId: '7',
  scope: 'org',
  target: { host: 'github.com', scope: 'org', name: 'repo', project: null },
};

const adoConnection: RepositoryAccess = {
  id: 'conn-ado',
  repoId: 'repo-ado',
  generation: 1,
  grantId: 'grant-ado',
  provider: 'azure_devops',
  repositoryId: '11111111-1111-1111-1111-111111111111',
  scope: 'contoso',
  target: { host: 'dev.azure.com', scope: 'contoso', name: 'service', project: 'proj' },
};

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  headers: Headers;
  body: Record<string, unknown> | undefined;
}

interface MockGitCommit {
  sha: string;
  treeSha: string;
  parents: string[];
  message: string;
  files: Map<string, string>; // path -> blobSha
}

function createFixture(options?: {
  connection?: RepositoryAccess;
  token?: string;
  ownerAlias?: string | (() => Promise<{ ownerAlias: string }>);
  permissions?: { push?: boolean; pull?: boolean } | null;
  repoIdOnRemote?: string;
  etag?: string | null;
}) {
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
      ('repo-1', 'github', 'github.com', 'org', '7', 'https://github.com/org/repo'),
      ('repo-ghe', 'github', 'acme.ghe.com', 'org', '8', 'https://acme.ghe.com/org/repo'),
      ('repo-ado', 'azure_devops', 'dev.azure.com', 'contoso', '11111111-1111-1111-1111-111111111111', 'https://dev.azure.com/contoso/proj/_git/service');
    INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at) VALUES
      ('conn-1', 'repo-1', 'alice', 'id-alice', 1),
      ('conn-ghe', 'repo-ghe', 'alice', 'id-alice', 2),
      ('conn-ado', 'repo-ado', 'alice', 'id-alice', 3);
  `);

  const clock = { now: 1_700_000_000_000 };
  const branches = createArtifactBranchStore(db, () => clock.now);
  const effects = createArtifactEffectStore(db, () => clock.now);

  const blobs = new Map<string, Buffer>();
  const trees = new Map<string, Map<string, string>>();
  const commits = new Map<string, MockGitCommit>();
  const refs = new Map<string, string>();
  const requests: RecordedRequest[] = [];

  let currentConnection = options?.connection ?? githubConnection;
  let currentToken = options?.token ?? 'ghu_secret_token_never_log';
  let refCounter = 1;
  let currentEtag: string | null = options?.etag === undefined ? 'W/"etag-1"' : options.etag;

  const hooks: {
    onRepo?: (() => Response | undefined) | undefined;
    onGetRef?: ((branch: string, headers: Headers) => Response | undefined) | undefined;
    onPostBlob?: ((body: Record<string, unknown>) => Response | undefined) | undefined;
    onPostTree?: ((body: Record<string, unknown>) => Response | undefined) | undefined;
    onPostCommit?: ((body: Record<string, unknown>) => Response | undefined) | undefined;
    onPostRef?: ((body: Record<string, unknown>) => Response | undefined) | undefined;
    onPatchRef?: ((branch: string, body: Record<string, unknown>) => Response | undefined) | undefined;
    onGetContent?: ((filePath: string, ref: string | null) => Response | undefined) | undefined;
    onGetBlob?: ((blobSha: string) => Response | undefined) | undefined;
    onGetCommit?: ((commitSha: string) => Response | undefined) | undefined;
  } = {};

  function seedBranch(targetBranch: string, files: Record<string, Buffer | string>, parents: string[] = []): string {
    const fileMap = new Map<string, string>();
    for (const [filePath, content] of Object.entries(files)) {
      const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
      const bSha = gitBlobSha(bytes);
      blobs.set(bSha, bytes);
      fileMap.set(filePath, bSha);
    }
    const treeSha = fakeSha(`tree:${refCounter++}`);
    trees.set(treeSha, fileMap);
    const commitSha = fakeSha(`commit:${refCounter++}`);
    commits.set(commitSha, { sha: commitSha, treeSha, parents, message: 'seed', files: fileMap });
    refs.set(targetBranch, commitSha);
    return commitSha;
  }

  function validManifestText(repoId = currentConnection.repositoryId, alias = 'arolariu'): string {
    return `${JSON.stringify(buildArtifactManifest({
      ownerAlias: alias,
      provider: 'github',
      repositoryId: repoId,
      createdAt: '2026-12-09T00:00:00.000Z',
    }), null, 2)}\n`;
  }

  const fetcher: typeof fetch = async (url, init) => {
    const parsed = new URL(String(url));
    const prefix = `/repos/${encodeURIComponent(currentConnection.target.scope)}/${encodeURIComponent(currentConnection.target.name)}`;
    const path = parsed.pathname.startsWith(prefix) ? parsed.pathname.slice(prefix.length) : parsed.pathname;
    const method = init?.method ?? 'GET';
    const reqHeaders = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    requests.push({ method, url: String(url), path, headers: reqHeaders, body });

    const json = (data: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json', ...extraHeaders },
      });

    if (path === '' && method === 'GET') {
      const custom = hooks.onRepo?.();
      if (custom) return custom;
      const repoId = Number(options?.repoIdOnRemote ?? currentConnection.repositoryId);
      const permissions = options?.permissions === undefined ? { push: true, pull: true } : options.permissions;
      return json({
        id: repoId,
        node_id: `R_kgDOrepo_${repoId}`,
        default_branch: 'main',
        ...(permissions === null ? {} : { permissions }),
      });
    }

    if (path.startsWith('/git/ref/heads/') && method === 'GET') {
      const branch = decodeURIComponent(path.slice('/git/ref/heads/'.length));
      const custom = hooks.onGetRef?.(branch, reqHeaders);
      if (custom) return custom;
      const head = refs.get(branch);
      if (!head) return json({ message: 'Not Found' }, 404);
      const ifNoneMatch = reqHeaders.get('if-none-match');
      if (ifNoneMatch && currentEtag && ifNoneMatch === currentEtag) {
        return new Response(null, { status: 304, headers: { etag: currentEtag } });
      }
      return json(
        { ref: `refs/heads/${branch}`, object: { sha: head, type: 'commit' } },
        200,
        currentEtag ? { etag: currentEtag } : {},
      );
    }

    if (path === '/git/blobs' && method === 'POST') {
      const custom = hooks.onPostBlob?.(body ?? {});
      if (custom) return custom;
      const bytes = Buffer.from(String(body?.['content'] ?? ''), 'base64');
      const bSha = gitBlobSha(bytes);
      blobs.set(bSha, bytes);
      return json({ sha: bSha }, 201);
    }

    if (path === '/git/trees' && method === 'POST') {
      const custom = hooks.onPostTree?.(body ?? {});
      if (custom) return custom;
      const baseTreeId = typeof body?.['base_tree'] === 'string' ? body['base_tree'] : undefined;
      let baseFiles = new Map<string, string>();
      if (baseTreeId) {
        const parentCommit = commits.get(baseTreeId);
        const parentTree = trees.get(baseTreeId);
        if (parentCommit) baseFiles = new Map(parentCommit.files);
        else if (parentTree) baseFiles = new Map(parentTree);
        else return json({ message: 'Base tree not found' }, 422);
      }
      const entries = (body?.['tree'] as Array<{ path: string; sha: string }> | undefined) ?? [];
      for (const entry of entries) {
        baseFiles.set(entry.path, entry.sha);
      }
      const treeSha = fakeSha(`tree:${refCounter++}`);
      trees.set(treeSha, baseFiles);
      return json({ sha: treeSha }, 201);
    }

    if (path === '/git/commits' && method === 'POST') {
      const custom = hooks.onPostCommit?.(body ?? {});
      if (custom) return custom;
      const treeSha = String(body?.['tree'] ?? '');
      const treeFiles = trees.get(treeSha);
      if (!treeFiles) return json({ message: 'Tree not found' }, 422);
      const parents = Array.isArray(body?.['parents']) ? body['parents'].map(String) : [];
      const commitSha = fakeSha(`commit:${refCounter++}`);
      commits.set(commitSha, {
        sha: commitSha,
        treeSha,
        parents,
        message: String(body?.['message'] ?? ''),
        files: new Map(treeFiles),
      });
      return json({ sha: commitSha }, 201);
    }

    if (path === '/git/refs' && method === 'POST') {
      const custom = hooks.onPostRef?.(body ?? {});
      if (custom) return custom;
      const refName = String(body?.['ref'] ?? '');
      const branch = refName.replace(/^refs\/heads\//, '');
      const commitSha = String(body?.['sha'] ?? '');
      if (refs.has(branch)) return json({ message: 'Reference already exists' }, 422);
      refs.set(branch, commitSha);
      currentEtag = `W/"etag-${refCounter++}"`;
      return json({ ref: refName, object: { sha: commitSha } }, 201, { etag: currentEtag });
    }

    if (parsed.pathname === '/graphql' && method === 'POST') {
      const vars = (body?.['variables'] ?? {}) as {
        repositoryId?: string;
        refName?: string;
        beforeOid?: string;
        afterOid?: string;
      };
      const branch = String(vars.refName ?? '').replace(/^refs\/heads\//, '');
      const custom = hooks.onPatchRef?.(branch, {
        sha: vars.afterOid,
        beforeOid: vars.beforeOid,
        force: false,
      });
      if (custom) return custom;
      const currentHead = refs.get(branch);
      if (!currentHead) {
        return json({ errors: [{ type: 'NOT_FOUND', message: 'Reference does not exist' }] }, 200);
      }
      const targetSha = String(vars.afterOid ?? '');
      const beforeOid = String(vars.beforeOid ?? '');
      const targetCommit = commits.get(targetSha);
      if (!targetCommit) {
        return json({ errors: [{ type: 'UNPROCESSABLE', message: 'Commit not found' }] }, 200);
      }
      if (currentHead !== beforeOid) {
        return json({
          errors: [{ type: 'UNPROCESSABLE', message: 'beforeOid mismatch: reference cannot be updated' }],
        }, 200);
      }
      if (!targetCommit.parents.includes(currentHead)) {
        return json({ errors: [{ type: 'UNPROCESSABLE', message: 'Update is not a fast forward' }] }, 200);
      }
      refs.set(branch, targetSha);
      currentEtag = `W/"etag-${refCounter++}"`;
      return json({ data: { updateRefs: { clientMutationId: null } } }, 200);
    }

    if (path.startsWith('/git/refs/heads/') && method === 'PATCH') {
      const branch = decodeURIComponent(path.slice('/git/refs/heads/'.length));
      const custom = hooks.onPatchRef?.(branch, body ?? {});
      if (custom) return custom;
      const currentHead = refs.get(branch);
      if (!currentHead) return json({ message: 'Reference does not exist' }, 404);
      const targetSha = String(body?.['sha'] ?? '');
      const targetCommit = commits.get(targetSha);
      const force = Boolean(body?.['force']);
      if (!targetCommit) return json({ message: 'Commit not found' }, 422);
      if (!force && !targetCommit.parents.includes(currentHead)) {
        return json({ message: 'Update is not a fast forward' }, 422);
      }
      refs.set(branch, targetSha);
      currentEtag = `W/"etag-${refCounter++}"`;
      return json({ ref: `refs/heads/${branch}`, object: { sha: targetSha } }, 200, { etag: currentEtag });
    }

    if (path.startsWith('/contents/') && method === 'GET') {
      const filePath = decodeURIComponent(path.slice('/contents/'.length));
      const ref = parsed.searchParams.get('ref');
      const custom = hooks.onGetContent?.(filePath, ref);
      if (custom) return custom;
      const commitObj = ref ? commits.get(ref) : undefined;
      const bSha = commitObj?.files.get(filePath);
      if (!bSha) return json({ message: 'Not Found' }, 404);
      const bytes = blobs.get(bSha);
      if (!bytes) return json({ message: 'Not Found' }, 404);
      return json({
        type: 'file',
        name: filePath.split('/').at(-1),
        path: filePath,
        sha: bSha,
        size: bytes.length,
        encoding: 'none',
        content: '',
      });
    }

    if (path.startsWith('/git/blobs/') && method === 'GET') {
      const bSha = path.slice('/git/blobs/'.length);
      const custom = hooks.onGetBlob?.(bSha);
      if (custom) return custom;
      const bytes = blobs.get(bSha);
      if (!bytes) return json({ message: 'Not Found' }, 404);
      return json({
        sha: bSha,
        size: bytes.length,
        encoding: 'base64',
        content: bytes.toString('base64'),
      });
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

    if (path.startsWith('/compare/') && method === 'GET') {
      return json({ message: 'No common ancestor' }, 404);
    }

    if (path.startsWith('/git/commits/') && method === 'GET') {
      const cSha = path.slice('/git/commits/'.length);
      const custom = hooks.onGetCommit?.(cSha);
      if (custom) return custom;
      const commitObj = commits.get(cSha);
      if (!commitObj) return json({ message: 'Not Found' }, 404);
      return json({
        sha: commitObj.sha,
        tree: { sha: commitObj.treeSha },
        parents: commitObj.parents.map((parentSha) => ({ sha: parentSha })),
        message: commitObj.message,
      });
    }

    return json({ message: 'Unexpected endpoint' }, 404);
  };

  let resolveImpl = async (requester: { id: string }, connectionId: string) => {
    if (requester.id !== 'alice' || connectionId !== currentConnection.id) {
      throw new ApiFailure('NOT_FOUND');
    }
    return { connection: currentConnection, token: currentToken };
  };

  const initialOwnerAlias = options?.ownerAlias;
  let resolveOwnerAliasImpl: (requester: { id: string }) => Promise<{ ownerAlias: string }> =
    typeof initialOwnerAlias === 'function'
      ? () => initialOwnerAlias()
      : async () => ({ ownerAlias: initialOwnerAlias ?? 'arolariu' });

  const service = createArtifactGitHubService({
    branches,
    effects,
    resolve: (requester, connectionId) => resolveImpl(requester, connectionId),
    resolveOwnerAlias: (requester) => resolveOwnerAliasImpl(requester),
    fetcher,
    now: () => clock.now,
  });

  return {
    db,
    clock,
    branches,
    effects,
    blobs,
    trees,
    commits,
    refs,
    requests,
    hooks,
    service,
    seedBranch,
    validManifestText,
    setConnection: (next: RepositoryAccess) => { currentConnection = next; },
    setToken: (next: string) => { currentToken = next; },
    setEtag: (next: string | null) => { currentEtag = next; },
    setResolve: (fn: typeof resolveImpl) => { resolveImpl = fn; },
    setResolveOwnerAlias: (fn: typeof resolveOwnerAliasImpl) => { resolveOwnerAliasImpl = fn; },
  };
}

describe('artifact-github', () => {
  it('ensureBranch creates a true orphan branch with manifest.json, verifies read-back, and reports status', async () => {
    const f = createFixture();
    expect(f.service.getBranchStatus(alice, 'conn-1')).toBeNull();

    const status = await f.service.ensureBranch(alice, 'conn-1', { requestId: 'init-req-1' });
    expect(status).toMatchObject({
      connectionId: 'conn-1',
      ownerAlias: 'arolariu',
      branchName,
      state: 'ready',
      reasonCode: null,
      rootCommitSha: expect.stringMatching(/^[0-9a-f]{40}$/),
      lastFactoryCommitSha: expect.stringMatching(/^[0-9a-f]{40}$/),
      observedHeadSha: expect.stringMatching(/^[0-9a-f]{40}$/),
      lastVerifiedAt: new Date(f.clock.now).toISOString(),
    });
    expect(status.rootCommitSha).toBe(status.lastFactoryCommitSha);
    expect(f.service.getBranchStatus(alice, 'conn-1')).toEqual(status);
    expect(f.service.getBranchStatus(bob, 'conn-1')).toBeNull();

    // Verify exact Git Data API orphan-branch sequence
    const postTree = f.requests.find((r) => r.method === 'POST' && r.path === '/git/trees');
    expect(postTree?.body).toBeDefined();
    expect(postTree?.body).not.toHaveProperty('base_tree');

    const postCommit = f.requests.find((r) => r.method === 'POST' && r.path === '/git/commits');
    expect(postCommit?.body?.['parents']).toEqual([]);

    const postRef = f.requests.find((r) => r.method === 'POST' && r.path === '/git/refs');
    expect(postRef?.body).toEqual({
      ref: `refs/heads/${branchName}`,
      sha: status.rootCommitSha,
    });

    // Verify no PUT /contents was ever issued
    expect(f.requests.some((r) => r.method === 'PUT')).toBe(false);

    // Verify read-back of manifest.json happened
    expect(f.requests.some((r) => r.method === 'GET' && r.path === `/contents/${ARTIFACT_MANIFEST_PATH}`)).toBe(true);

    // Verify init_branch effect is confirmed
    const initEffect = f.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', 'init-req-1');
    expect(initEffect?.state).toBe('confirmed');
    expect(initEffect?.commitSha).toBe(status.rootCommitSha);

    // Subsequent ensureBranch on ready branch is idempotent without writes
    const countBefore = f.requests.length;
    const second = await f.service.ensureBranch(alice, 'conn-1');
    expect(second).toEqual(status);
    expect(f.requests.length).toBe(countBefore);
  });

  it('normalizes oversized ETags (> 512 chars) to null before storing', async () => {
    const f = createFixture({ etag: `"${'x'.repeat(600)}"` });
    f.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: f.validManifestText() });

    const status = await f.service.ensureBranch(alice, 'conn-1');
    expect(status.state).toBe('ready');
    expect(f.branches.get('conn-1')?.etag).toBeNull();
  });

  it('adopts an existing branch with matching manifest.json and refuses foreign/mismatched branches without writes', async () => {
    const f = createFixture();
    const existingHead = f.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: f.validManifestText() });

    const adopted = await f.service.ensureBranch(alice, 'conn-1');
    expect(adopted).toMatchObject({
      state: 'ready',
      reasonCode: null,
      rootCommitSha: existingHead,
      lastFactoryCommitSha: existingHead,
      observedHeadSha: existingHead,
    });
    expect(f.requests.every((r) => r.method === 'GET')).toBe(true);

    // Mismatched repositoryId in manifest -> drifted (FOREIGN_BRANCH_CONTENT), zero writes
    const foreign1 = createFixture();
    const foreignHead1 = foreign1.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: foreign1.validManifestText('999999'),
    });
    const status1 = await foreign1.service.ensureBranch(alice, 'conn-1');
    expect(status1).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      observedHeadSha: foreignHead1,
      lastFactoryCommitSha: null,
    });
    expect(foreign1.requests.every((r) => r.method === 'GET')).toBe(true);

    // Missing manifest.json on existing branch -> drifted (FOREIGN_BRANCH_CONTENT), zero writes
    const foreign2 = createFixture();
    foreign2.seedBranch(branchName, { 'README.md': 'unrelated branch' });
    const status2 = await foreign2.service.ensureBranch(alice, 'conn-1');
    expect(status2).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
    });
    expect(foreign2.requests.every((r) => r.method === 'GET')).toBe(true);

    // After owner deletes the foreign branch on GitHub, ensureBranch creates a fresh orphan branch
    foreign2.refs.delete(branchName);
    const recovered = await foreign2.service.ensureBranch(alice, 'conn-1');
    expect(recovered.state).toBe('ready');
  });

  it('Review Focus #4: marks EMPTY_REPOSITORY on 0-commit repo 409 without ever touching main', async () => {
    const f = createFixture();
    f.hooks.onPostBlob = () => Response.json({ message: 'Git Repository is empty.' }, { status: 409 });

    const status = await f.service.ensureBranch(alice, 'conn-1', { requestId: 'empty-init' });
    expect(status).toMatchObject({
      state: 'unavailable',
      reasonCode: 'EMPTY_REPOSITORY',
      lastFactoryCommitSha: null,
    });
    expect(f.requests.some((r) => r.url.includes('main'))).toBe(false);
    expect(f.requests.some((r) => r.method === 'PUT')).toBe(false);
    expect(f.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', 'empty-init')?.state).toBe('failed');
  });

  it('Review Focus #2: marks unavailable on permissions.push=false or write-only 403 without throwing ACCESS_DENIED', async () => {
    // Case A: permissions.push === false
    const readOnly = createFixture({ permissions: { push: false, pull: true } });
    const statusA = await readOnly.service.ensureBranch(alice, 'conn-1');
    expect(statusA).toMatchObject({
      state: 'unavailable',
      reasonCode: 'MISSING_WRITE_PERMISSION',
    });
    expect(readOnly.requests.every((r) => r.method === 'GET')).toBe(true);

    // Case B: POST /git/refs returns 403 while GET /repos succeeds -> MISSING_WRITE_PERMISSION
    const writeDenied = createFixture({ permissions: null });
    writeDenied.hooks.onPostRef = () => Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
    const statusB = await writeDenied.service.ensureBranch(alice, 'conn-1');
    expect(statusB).toMatchObject({
      state: 'unavailable',
      reasonCode: 'MISSING_WRITE_PERMISSION',
    });

    // Case C: POST /git/refs returns 403 ruleset refusal while GET /repos succeeds -> RULESET_BLOCKED
    const rulesetDenied = createFixture();
    rulesetDenied.hooks.onPostRef = () =>
      Response.json({ message: 'Repository rule violations found: branch creation blocked by ruleset' }, { status: 403 });
    const statusC = await rulesetDenied.service.ensureBranch(alice, 'conn-1');
    expect(statusC).toMatchObject({
      state: 'unavailable',
      reasonCode: 'RULESET_BLOCKED',
    });

    // Case D: GET /repos itself fails with 403 -> still propagates ACCESS_DENIED
    const repoDenied = createFixture();
    repoDenied.hooks.onRepo = () => Response.json({ message: 'Forbidden' }, { status: 403 });
    await expect(repoDenied.service.ensureBranch(alice, 'conn-1')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('Review Focus #3: marks needs_recovery (OWNER_ALIAS_UNAVAILABLE) on transient resolveOwnerAlias error without GitHub writes', async () => {
    const f = createFixture({
      ownerAlias: async () => { throw new ApiFailure('PROVIDER_ERROR'); },
    });

    const status = await f.service.ensureBranch(alice, 'conn-1');
    expect(status).toEqual({
      connectionId: 'conn-1',
      branchName: null,
      ownerAlias: null,
      state: 'needs_recovery',
      reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
      rootCommitSha: null,
      lastFactoryCommitSha: null,
      observedHeadSha: null,
      lastVerifiedAt: null,
    });
    expect(f.requests).toHaveLength(0);
    expect(f.service.getBranchStatus(alice, 'conn-1')).toEqual(status);

    // Once resolveOwnerAlias recovers, ensureBranch binds the alias and initializes
    f.setResolveOwnerAlias(async () => ({ ownerAlias: 'arolariu' }));
    const ready = await f.service.ensureBranch(alice, 'conn-1');
    expect(ready).toMatchObject({
      branchName,
      ownerAlias: 'arolariu',
      state: 'ready',
      reasonCode: null,
    });
  });

  it('inspectBranch uses If-None-Match (304 keeps ready), detects BRANCH_DELETED (404), EXTERNAL_COMMITS_DETECTED, and FOREIGN_BRANCH_CONTENT', async () => {
    const f = createFixture();
    const initial = await f.service.ensureBranch(alice, 'conn-1');
    const savedEtag = f.branches.get('conn-1')!.etag!;
    expect(savedEtag).toBeTruthy();

    // 304 Not Modified keeps ready and updates lastVerifiedAt
    f.clock.now += 5_000;
    const stillReady = await f.service.inspectBranch(alice, 'conn-1');
    expect(stillReady).toMatchObject({
      state: 'ready',
      lastFactoryCommitSha: initial.lastFactoryCommitSha,
      observedHeadSha: initial.observedHeadSha,
      lastVerifiedAt: new Date(f.clock.now).toISOString(),
    });
    const refReq = f.requests.filter((r) => r.method === 'GET' && r.path === `/git/ref/heads/${branchName}`).at(-1);
    expect(refReq?.headers.get('if-none-match')).toBe(savedEtag);

    // External commit with valid manifest -> EXTERNAL_COMMITS_DETECTED
    const externalHead = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f.validManifestText(),
      'jobs/manual.yaml': 'name: manual',
    }, [initial.lastFactoryCommitSha!]);
    f.setEtag('W/"etag-ext"');
    const extDrifted = await f.service.inspectBranch(alice, 'conn-1');
    expect(extDrifted).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: initial.lastFactoryCommitSha,
      observedHeadSha: externalHead,
    });

    // External commit with corrupted manifest -> FOREIGN_BRANCH_CONTENT
    const corruptedHead = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: '{not-valid-json',
    }, [externalHead]);
    f.setEtag('W/"etag-corrupt"');
    const corruptDrifted = await f.service.inspectBranch(alice, 'conn-1');
    expect(corruptDrifted).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      observedHeadSha: corruptedHead,
    });

    // Branch deleted (404) -> BRANCH_DELETED
    f.refs.delete(branchName);
    const deleted = await f.service.inspectBranch(alice, 'conn-1');
    expect(deleted).toMatchObject({
      state: 'drifted',
      reasonCode: 'BRANCH_DELETED',
      observedHeadSha: null,
    });
  });

  it('Review Focus #5: acknowledgeDrift accepts EXTERNAL_COMMITS_DETECTED, refuses FOREIGN_BRANCH_CONTENT, and allowReinitAfterDelete preserves confirmed effects', async () => {
    const f = createFixture();
    const initial = await f.service.ensureBranch(alice, 'conn-1');

    // Upload an attachment so we have a confirmed effect
    const uploaded = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-1',
      namespace: 'attachments',
      requestId: 'req-keep',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'keep.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add attachment',
    });
    expect(uploaded.effect.state).toBe('confirmed');

    // External commit with valid manifest -> acknowledgeDrift advances lastFactoryCommitSha to observedHeadSha
    const extHead = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f.validManifestText(),
    }, [uploaded.effect.commitSha!]);
    f.setEtag('W/"etag-after-ext"');
    expect((await f.service.inspectBranch(alice, 'conn-1')).reasonCode).toBe('EXTERNAL_COMMITS_DETECTED');

    const acked = await f.service.acknowledgeDrift(alice, 'conn-1');
    expect(acked).toMatchObject({
      state: 'ready',
      reasonCode: null,
      rootCommitSha: initial.rootCommitSha,
      lastFactoryCommitSha: extHead,
      observedHeadSha: extHead,
    });
    // Idempotent when already ready
    expect(await f.service.acknowledgeDrift(alice, 'conn-1')).toEqual(acked);

    // Corrupted manifest -> acknowledgeDrift MUST refuse with ARTIFACT_BRANCH_DRIFTED
    f.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: 'corrupted' }, [extHead]);
    f.setEtag('W/"etag-bad"');
    expect((await f.service.inspectBranch(alice, 'conn-1')).reasonCode).toBe('FOREIGN_BRANCH_CONTENT');
    await expect(f.service.acknowledgeDrift(alice, 'conn-1')).rejects.toMatchObject({
      code: 'ARTIFACT_BRANCH_DRIFTED',
    });

    // Branch deleted -> acknowledgeDrift refuses; ensureBranch without allowReinitAfterDelete stays drifted
    f.refs.delete(branchName);
    expect((await f.service.inspectBranch(alice, 'conn-1')).reasonCode).toBe('BRANCH_DELETED');
    await expect(f.service.acknowledgeDrift(alice, 'conn-1')).rejects.toMatchObject({
      code: 'ARTIFACT_BRANCH_DRIFTED',
    });
    expect((await f.service.ensureBranch(alice, 'conn-1')).reasonCode).toBe('BRANCH_DELETED');

    // ensureBranch({ allowReinitAfterDelete: true }) creates fresh orphan branch without mutating prior confirmed effect
    const reinit = await f.service.ensureBranch(alice, 'conn-1', { allowReinitAfterDelete: true });
    expect(reinit.state).toBe('ready');
    expect(reinit.rootCommitSha).not.toBe(initial.rootCommitSha);
    expect(f.effects.get(uploaded.effect.id)).toEqual(uploaded.effect);
  });

  it('Review Focus #1: putArtifact uses Git Data API CAS (force:false) and handles TOCTOU 422 drift without advancing lastFactoryCommitSha', async () => {
    const f = createFixture();
    const initial = await f.service.ensureBranch(alice, 'conn-1');
    const baseSha = initial.lastFactoryCommitSha!;

    const firstWrite = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-1',
      namespace: 'attachments',
      requestId: 'req-1',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add work-item attachment',
    });

    expect(firstWrite.effect.state).toBe('confirmed');
    expect(firstWrite.effect.blobSha).toBe(gitBlobSha(samplePng));
    expect(firstWrite.branch.lastFactoryCommitSha).toBe(firstWrite.effect.commitSha);

    // Assert exact Git Data API sequence and NO PUT /contents or force:true
    expect(f.requests.some((r) => r.method === 'PUT')).toBe(false);
    const treeReq = f.requests.filter((r) => r.method === 'POST' && r.path === '/git/trees').at(-1);
    expect(treeReq?.body?.['base_tree']).toBe(baseSha);
    const commitReq = f.requests.filter((r) => r.method === 'POST' && r.path === '/git/commits').at(-1);
    expect(commitReq?.body?.['parents']).toEqual([baseSha]);
    const gqlReq = f.requests.filter((r) => r.method === 'POST' && r.path === '/graphql').at(-1);
    expect(gqlReq?.body?.['variables']).toMatchObject({
      refName: `refs/heads/${branchName}`,
      beforeOid: baseSha,
      afterOid: firstWrite.effect.commitSha,
    });
    expect(String(gqlReq?.body?.['query'])).toContain('force: false');

    // Simulate concurrent external commit landing right before PATCH /git/refs (TOCTOU race)
    const beforeRaceSha = firstWrite.branch.lastFactoryCommitSha!;
    let racedSha = '';
    f.hooks.onPatchRef = () => {
      racedSha = f.seedBranch(branchName, {
        [ARTIFACT_MANIFEST_PATH]: f.validManifestText(),
        'jobs/raced.yaml': 'name: raced',
      }, [beforeRaceSha]);
      return Response.json({ message: 'Update is not a fast forward' }, { status: 422 });
    };

    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-1',
      namespace: 'attachments',
      requestId: 'req-2',
      repositoryPath: 'attachments/22222222-2222-2222-2222-222222222222.png',
      displayName: 'shot2.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add second attachment',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });

    const branchAfterRace = f.branches.get('conn-1')!;
    expect(branchAfterRace.state).toBe('drifted');
    expect(branchAfterRace.reasonCode).toBe('EXTERNAL_COMMITS_DETECTED');
    expect(branchAfterRace.lastFactoryCommitSha).toBe(beforeRaceSha);
    expect(branchAfterRace.observedHeadSha).toBe(racedSha);
  });

  it('putArtifact refuses writes when drifted, unavailable, or needs_recovery (after read-only reconciliation)', async () => {
    const f = createFixture();
    await f.service.ensureBranch(alice, 'conn-1');
    const makeInput = (requestId: string, uuid: string) => ({
      scopeId: 'batch-1',
      namespace: 'attachments' as const,
      requestId,
      repositoryPath: `attachments/${uuid}.png`,
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add attachment',
    });

    // Drifted -> ARTIFACT_BRANCH_DRIFTED
    f.branches.markDrifted('conn-1', {
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: fakeSha('ext'),
    });
    await expect(f.service.putArtifact(alice, 'conn-1', makeInput('r-drift', '11111111-1111-1111-1111-111111111111')))
      .rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });

    // Unavailable -> CAPABILITY_UNAVAILABLE
    f.branches.markUnavailable('conn-1', 'MISSING_WRITE_PERMISSION');
    await expect(f.service.putArtifact(alice, 'conn-1', makeInput('r-unavail', '22222222-2222-2222-2222-222222222222')))
      .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

    // needs_recovery when remote branch is still missing -> ARTIFACT_BRANCH_NEEDS_RECOVERY
    const f2 = createFixture();
    f2.branches.ensureRecord({ connectionId: 'conn-1', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    f2.branches.markNeedsRecovery('conn-1', 'PROVISIONING_UNCERTAIN');
    await expect(f2.service.putArtifact(alice, 'conn-1', makeInput('r-rec', '33333333-3333-3333-3333-333333333333')))
      .rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' });

    // needs_recovery when remote branch DID materialize -> read-only reconciliation confirms ready, write succeeds!
    f2.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: f2.validManifestText() });
    const recoveredWrite = await f2.service.putArtifact(
      alice,
      'conn-1',
      makeInput('r-rec-ok', '44444444-4444-4444-4444-444444444444'),
    );
    expect(recoveredWrite.effect.state).toBe('confirmed');
    expect(recoveredWrite.branch.state).toBe('ready');
  });

  it('putArtifact verifies git-blob SHA-1 and SHA-256 on read-back, serializes concurrent calls, and supports idempotent retries', async () => {
    const f = createFixture();
    await f.service.ensureBranch(alice, 'conn-1');

    // Concurrent calls on the same repo are serialized so the second fast-forwards on top of the first
    const [res1, res2] = await Promise.all([
      f.service.putArtifact(alice, 'conn-1', {
        scopeId: 'batch-1',
        namespace: 'attachments',
        requestId: 'conc-1',
        repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
        displayName: 'one.png',
        mimeType: 'image/png',
        bytes: samplePng,
        commitMessage: 'Add one',
      }),
      f.service.putArtifact(alice, 'conn-1', {
        scopeId: 'batch-1',
        namespace: 'attachments',
        requestId: 'conc-2',
        repositoryPath: 'attachments/22222222-2222-2222-2222-222222222222.png',
        displayName: 'two.png',
        mimeType: 'image/png',
        bytes: Buffer.from([1, 2, 3, 4]),
        commitMessage: 'Add two',
      }),
    ]);
    expect(res1.effect.state).toBe('confirmed');
    expect(res2.effect.state).toBe('confirmed');
    expect(f.commits.get(res2.effect.commitSha!)?.parents).toEqual([res1.effect.commitSha]);

    // Idempotent retry returns confirmed receipt without new writes
    const countBefore = f.requests.length;
    const repeated = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-1',
      namespace: 'attachments',
      requestId: 'conc-1',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'one.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add one',
    });
    expect(repeated.effect).toEqual(res1.effect);
    expect(f.requests.length).toBe(countBefore);

    // Reused requestId with different bytes throws REQUEST_ID_REUSED
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-1',
      namespace: 'attachments',
      requestId: 'conc-1',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'one.png',
      mimeType: 'image/png',
      bytes: Buffer.from([9, 9, 9]),
      commitMessage: 'Add one',
    })).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED', existingId: res1.effect.id });

    // Tampered read-back blob (wrong bytes for SHA) fails with ATTACHMENT_UNCERTAIN/CONFLICT and does not confirm
    const bad = createFixture();
    await bad.service.ensureBranch(alice, 'conn-1');
    bad.hooks.onGetBlob = (bSha) =>
      Response.json({
        sha: bSha,
        size: 4,
        encoding: 'base64',
        content: Buffer.from('evil').toString('base64'),
      });
    await expect(bad.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-1',
      namespace: 'attachments',
      requestId: 'tampered',
      repositoryPath: 'attachments/33333333-3333-3333-3333-333333333333.png',
      displayName: 'tampered.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add tampered',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    const uncertainEffect = bad.effects.findByKey('alice', 'conn-1', 'batch-1', 'put_artifact', 'tampered');
    expect(uncertainEffect?.state).toBe('uncertain');
    expect(uncertainEffect?.evidence?.providerRef).toBe(ARTIFACT_CANDIDATE_REF);
  });

  it('readArtifactBlob, recheckEffect, and abandonEffect enforce integrity, ownership, and stream limits', async () => {
    const f = createFixture();
    const { effect } = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-1',
      namespace: 'attachments',
      requestId: 'read-1',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add shot',
    });

    // Verified blob read succeeds
    const readBytes = await f.service.readArtifactBlob(alice, 'conn-1', effect);
    expect(readBytes.equals(samplePng)).toBe(true);

    // Rejects tampered blob content on read
    f.hooks.onGetBlob = () => Response.json({
      sha: effect.blobSha,
      size: effect.sizeBytes,
      encoding: 'base64',
      content: Buffer.alloc(effect.sizeBytes, 0xff).toString('base64'),
    });
    await expect(f.service.readArtifactBlob(alice, 'conn-1', effect)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    // Rejects oversized Content-Length stream response
    f.hooks.onGetBlob = () => new Response('x', {
      status: 200,
      headers: { 'content-length': String(ATTACHMENT_MAX_BYTES * 4) },
    });
    await expect(f.service.readArtifactBlob(alice, 'conn-1', effect)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    f.hooks.onGetBlob = undefined;

    // Abandoning confirmed effect leaves it confirmed
    await f.service.abandonEffect(alice, 'conn-1', effect.id);
    expect(f.effects.get(effect.id)?.state).toBe('confirmed');

    // Simulate read-back failure after PATCH -> uncertain candidate -> recheckEffect confirms and advances head!
    let failReadOnce = true;
    f.hooks.onGetBlob = () => {
      if (failReadOnce) {
        failReadOnce = false;
        return new Response('boom', { status: 502 });
      }
      return undefined;
    };
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-1',
      namespace: 'attachments',
      requestId: 'recheck-1',
      repositoryPath: 'attachments/22222222-2222-2222-2222-222222222222.png',
      displayName: 'recheck.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add recheck',
    })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    const pending = f.effects.findByKey('alice', 'conn-1', 'batch-1', 'put_artifact', 'recheck-1')!;
    expect(pending.state).toBe('uncertain');
    const rechecked = await f.service.recheckEffect(alice, 'conn-1', pending.id);
    expect(rechecked.effect.state).toBe('confirmed');
    expect(f.branches.get('conn-1')?.lastFactoryCommitSha).toBe(rechecked.effect.commitSha);

    // Failed effect with absent path -> recheckEffect releases for retry (ATTACHMENT_RETRYABLE), then abandonEffect works
    const reserved = f.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'batch-1',
      namespace: 'attachments',
      operation: 'put_artifact',
      requestId: 'retry-1',
      repositoryPath: 'attachments/33333333-3333-3333-3333-333333333333.png',
      branchName,
      displayName: 'retry.png',
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      contentDigest: sha256(samplePng),
      host: 'github.com',
    });
    f.effects.begin(reserved.id, branchName);
    f.effects.fail(reserved.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: f.clock.now,
    });
    await expect(f.service.recheckEffect(alice, 'conn-1', reserved.id)).rejects.toMatchObject({
      code: 'ATTACHMENT_RETRYABLE',
      existingId: reserved.id,
    });
    await f.service.abandonEffect(alice, 'conn-1', reserved.id);
    expect(f.effects.get(reserved.id)?.state).toBe('abandoned');
    await expect(f.service.recheckEffect(alice, 'conn-1', reserved.id)).rejects.toMatchObject({
      code: 'ATTACHMENT_ABANDONED',
      existingId: reserved.id,
    });
  });

  it('enforces sameConnection/token guard before every non-GET and verifyRepository ID check without leaking tokens', async () => {
    // Repo ID mismatch
    const wrongRepo = createFixture({ repoIdOnRemote: '999' });
    await expect(wrongRepo.service.ensureBranch(alice, 'conn-1')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Token rotation mid-flight aborts before dispatching POST /git/blobs
    const rotating = createFixture();
    let resolveCount = 0;
    rotating.setResolve(async () => {
      resolveCount += 1;
      // Calls 1 & 2 are outer/inner withAccess; call 3 is before POST /git/blobs
      return {
        connection: githubConnection,
        token: resolveCount >= 3 ? 'ghu_rotated_token' : 'ghu_secret_token_never_log',
      };
    });
    let caught: unknown;
    try {
      await rotating.service.ensureBranch(alice, 'conn-1');
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'ACCESS_UNVERIFIED' });
    expect(String(caught)).not.toContain('ghu_');
    expect(rotating.requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it('degrades cleanly on non-GitHub (Azure DevOps) connections without crashing', async () => {
    const f = createFixture({ connection: adoConnection });

    const ensured = await f.service.ensureBranch(alice, 'conn-ado');
    expect(ensured).toMatchObject({
      connectionId: 'conn-ado',
      branchName,
      ownerAlias: 'arolariu',
      state: 'unavailable',
      reasonCode: 'PLATFORM_UNSUPPORTED',
    });

    const inspected = await f.service.inspectBranch(alice, 'conn-ado');
    expect(inspected).toMatchObject({
      state: 'unavailable',
      reasonCode: 'PLATFORM_UNSUPPORTED',
    });

    await expect(f.service.acknowledgeDrift(alice, 'conn-ado')).rejects.toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE',
    });
    await expect(f.service.putArtifact(alice, 'conn-ado', {
      scopeId: 'batch-1',
      namespace: 'attachments',
      requestId: 'ado-1',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add shot',
    })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    await expect(f.service.recheckEffect(alice, 'conn-ado', 'effect-1')).rejects.toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE',
    });
    await expect(f.service.abandonEffect(alice, 'conn-ado', 'effect-1')).rejects.toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE',
    });
    expect(f.requests).toHaveLength(0);

    // Non-GitHub inspectBranch when resolveOwnerAlias fails transiently -> OWNER_ALIAS_UNAVAILABLE
    const f2 = createFixture({
      connection: adoConnection,
      ownerAlias: async () => { throw new ApiFailure('PROVIDER_ERROR'); },
    });
    expect(await f2.service.inspectBranch(alice, 'conn-ado')).toMatchObject({
      state: 'needs_recovery',
      reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
    });
  });

  it('ensureBranch handles concurrent 422 races, ruleset 422, read-denied 403, network failure, and GHE hosts', async () => {
    // Concurrent creation race: POST /git/refs 422 with valid manifest -> adopts branch
    const raceValid = createFixture();
    let racedValidSha = '';
    raceValid.hooks.onPostRef = () => {
      racedValidSha = raceValid.seedBranch(branchName, {
        [ARTIFACT_MANIFEST_PATH]: raceValid.validManifestText(),
      });
      return Response.json({ message: 'Reference already exists' }, { status: 422 });
    };
    const adopted = await raceValid.service.ensureBranch(alice, 'conn-1');
    expect(adopted).toMatchObject({
      state: 'ready',
      lastFactoryCommitSha: racedValidSha,
    });

    // Concurrent creation race: POST /git/refs 422 with foreign branch -> FOREIGN_BRANCH_CONTENT
    const raceForeign = createFixture();
    raceForeign.hooks.onPostRef = () => {
      raceForeign.seedBranch(branchName, { 'README.md': 'foreign' });
      return Response.json({ message: 'Reference already exists' }, { status: 422 });
    };
    expect(await raceForeign.service.ensureBranch(alice, 'conn-1')).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
    });

    // POST /git/refs 422 with ruleset message -> RULESET_BLOCKED
    const ruleset422 = createFixture();
    ruleset422.hooks.onPostRef = () =>
      Response.json({ message: 'Repository rule violations found' }, { status: 422 });
    expect(await ruleset422.service.ensureBranch(alice, 'conn-1')).toMatchObject({
      state: 'unavailable',
      reasonCode: 'RULESET_BLOCKED',
    });

    // POST /git/refs 422 with ref still missing -> RULESET_BLOCKED
    const missing422 = createFixture();
    missing422.hooks.onPostRef = () => Response.json({ message: 'Validation failed' }, { status: 422 });
    expect(await missing422.service.ensureBranch(alice, 'conn-1')).toMatchObject({
      state: 'unavailable',
      reasonCode: 'RULESET_BLOCKED',
    });

    // POST /git/refs 403 when read check ALSO fails with 403 -> throws ACCESS_DENIED
    const bothDenied = createFixture();
    let repoChecks = 0;
    bothDenied.hooks.onRepo = () => {
      repoChecks += 1;
      if (repoChecks >= 2) return Response.json({ message: 'Forbidden' }, { status: 403 });
      return undefined;
    };
    bothDenied.hooks.onPostRef = () => Response.json({ message: 'Forbidden' }, { status: 403 });
    await expect(bothDenied.service.ensureBranch(alice, 'conn-1')).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    expect(bothDenied.branches.get('conn-1')?.state).toBe('needs_recovery');

    // POST /git/refs 502 -> PROVISIONING_UNCERTAIN
    const serverError = createFixture();
    serverError.hooks.onPostRef = () => new Response('bad gateway', { status: 502 });
    expect(await serverError.service.ensureBranch(alice, 'conn-1')).toMatchObject({
      state: 'needs_recovery',
      reasonCode: 'PROVISIONING_UNCERTAIN',
    });

    // Enterprise *.ghe.com host routes to https://api.<host>
    const gheConnection: RepositoryAccess = {
      id: 'conn-ghe',
      repoId: 'repo-ghe',
      generation: 1,
      grantId: 'grant-ghe',
      provider: 'github',
      repositoryId: '8',
      scope: 'org',
      target: { host: 'acme.ghe.com', scope: 'org', name: 'repo', project: null },
    };
    const ghe = createFixture({ connection: gheConnection });
    const gheStatus = await ghe.service.ensureBranch(alice, 'conn-ghe');
    expect(gheStatus.state).toBe('ready');
    expect(ghe.requests.every((r) => r.url.startsWith('https://api.acme.ghe.com/'))).toBe(true);
  });

  it('inspectBranch covers 200 steady-state, deleted foreign branch, unavailable 404, reverted head, and alias failures', async () => {
    const f = createFixture({ etag: null });
    await f.service.ensureBranch(alice, 'conn-1');
    // Steady-state 200 (no etag stored) refreshes lastVerifiedAt
    f.clock.now += 2_000;
    const checked = await f.service.inspectBranch(alice, 'conn-1');
    expect(checked).toMatchObject({
      state: 'ready',
      lastVerifiedAt: new Date(f.clock.now).toISOString(),
    });

    // Reverted head matching lastFactoryCommitSha after drift -> re-verifies manifest -> ready
    f.branches.markDrifted('conn-1', {
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: fakeSha('temp'),
    });
    expect((await f.service.inspectBranch(alice, 'conn-1')).state).toBe('ready');

    // Reverted head matching lastFactoryCommitSha but manifest unreadable -> FOREIGN_BRANCH_CONTENT
    f.branches.markDrifted('conn-1', {
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: fakeSha('temp2'),
    });
    f.hooks.onGetContent = () => Response.json({ message: 'Not Found' }, { status: 404 });
    expect((await f.service.inspectBranch(alice, 'conn-1')).reasonCode).toBe('FOREIGN_BRANCH_CONTENT');
    f.hooks.onGetContent = undefined;

    // Foreign branch removed by owner (no prior lastFactoryCommitSha) -> needs_recovery
    const f2 = createFixture();
    f2.seedBranch(branchName, { 'README.md': 'foreign' });
    expect((await f2.service.inspectBranch(alice, 'conn-1')).reasonCode).toBe('FOREIGN_BRANCH_CONTENT');
    f2.refs.delete(branchName);
    expect(await f2.service.inspectBranch(alice, 'conn-1')).toMatchObject({
      state: 'pending',
      reasonCode: null,
    });

    // Unavailable stays unavailable on 404
    f2.branches.markUnavailable('conn-1', 'EMPTY_REPOSITORY');
    expect(await f2.service.inspectBranch(alice, 'conn-1')).toMatchObject({
      state: 'unavailable',
      reasonCode: 'EMPTY_REPOSITORY',
    });

    // Previously never-initialized branch appearing on remote with valid manifest -> adopts as ready
    f2.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: f2.validManifestText() });
    expect((await f2.service.inspectBranch(alice, 'conn-1')).state).toBe('ready');

    // inspectBranch propagates repo read errors
    f2.hooks.onRepo = () => Response.json({ message: 'Forbidden' }, { status: 403 });
    await expect(f2.service.inspectBranch(alice, 'conn-1')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('acknowledgeDrift enforces all preconditions and guards against mid-flight remote changes', async () => {
    const f = createFixture();
    // Missing record -> NOT_FOUND
    await expect(f.service.acknowledgeDrift(alice, 'conn-1')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const initial = await f.service.ensureBranch(alice, 'conn-1');
    // Unavailable -> CAPABILITY_UNAVAILABLE
    f.branches.markUnavailable('conn-1', 'MISSING_WRITE_PERMISSION');
    await expect(f.service.acknowledgeDrift(alice, 'conn-1')).rejects.toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE',
    });

    // needs_recovery -> ARTIFACT_BRANCH_NEEDS_RECOVERY
    f.branches.markNeedsRecovery('conn-1', 'PROVISIONING_UNCERTAIN');
    await expect(f.service.acknowledgeDrift(alice, 'conn-1')).rejects.toMatchObject({
      code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY',
    });

    // Another commit landed between inspectBranch and acknowledgeDrift -> updates observedHeadSha & throws ARTIFACT_BRANCH_DRIFTED
    const ext1 = f.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: f.validManifestText() }, [initial.lastFactoryCommitSha!]);
    f.branches.markDrifted('conn-1', { reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: ext1 });
    const ext2 = f.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: f.validManifestText() }, [ext1]);
    await expect(f.service.acknowledgeDrift(alice, 'conn-1')).rejects.toMatchObject({
      code: 'ARTIFACT_BRANCH_DRIFTED',
    });
    expect(f.branches.get('conn-1')?.observedHeadSha).toBe(ext2);

    // Manifest corrupted right before acknowledgeDrift -> marks FOREIGN_BRANCH_CONTENT & throws ARTIFACT_BRANCH_DRIFTED
    const corrupt = f.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: 'bad' }, [ext2]);
    f.branches.markDrifted('conn-1', { reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: corrupt });
    await expect(f.service.acknowledgeDrift(alice, 'conn-1')).rejects.toMatchObject({
      code: 'ARTIFACT_BRANCH_DRIFTED',
    });
    expect(f.branches.get('conn-1')?.reasonCode).toBe('FOREIGN_BRANCH_CONTENT');

    // Branch deleted right before acknowledgeDrift -> marks BRANCH_DELETED & throws ARTIFACT_BRANCH_DRIFTED
    f.branches.markDrifted('conn-1', { reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: ext2 });
    f.refs.delete(branchName);
    await expect(f.service.acknowledgeDrift(alice, 'conn-1')).rejects.toMatchObject({
      code: 'ARTIFACT_BRANCH_DRIFTED',
    });
    expect(f.branches.get('conn-1')?.reasonCode).toBe('BRANCH_DELETED');
  });

  it('putArtifact covers validation, non-attachment namespaces, write errors, 404/403/409/429/ruleset, and effect reconciliation', async () => {
    const f = createFixture();
    await f.service.ensureBranch(alice, 'conn-1');
    const baseInput = {
      scopeId: 'batch-1',
      namespace: 'attachments' as const,
      requestId: 'req-a',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add shot',
    };

    // Empty / invalid path
    await expect(f.service.putArtifact(alice, 'conn-1', { ...baseInput, bytes: Buffer.alloc(0) }))
      .rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
    await expect(f.service.putArtifact(alice, 'conn-1', { ...baseInput, repositoryPath: 'attachments/../evil.png' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Non-attachment namespace (jobs/) writes & updates cleanly
    const job1 = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'job-1',
      namespace: 'jobs',
      requestId: 'job-req-1',
      repositoryPath: 'jobs/nightly.yaml',
      displayName: 'nightly.yaml',
      mimeType: 'application/x-yaml',
      bytes: Buffer.from('schedule: daily\n'),
      commitMessage: 'Save nightly job',
    });
    expect(job1.effect.state).toBe('confirmed');
    const job2 = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'job-1',
      namespace: 'jobs',
      requestId: 'job-req-2',
      repositoryPath: 'jobs/nightly.yaml',
      displayName: 'nightly.yaml',
      mimeType: 'application/x-yaml',
      bytes: Buffer.from('schedule: hourly\n'),
      commitMessage: 'Update nightly job',
    });
    expect(job2.effect.state).toBe('confirmed');

    // Pre-existing attachment path collision -> ATTACHMENT_CONFLICT
    const firstAtt = await f.service.putArtifact(alice, 'conn-1', baseInput);
    expect(firstAtt.effect.state).toBe('confirmed');
    await expect(f.service.putArtifact(alice, 'conn-1', {
      ...baseInput,
      requestId: 'req-dup-path',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });

    // PATCH 422 ruleset -> RULESET_BLOCKED + CAPABILITY_UNAVAILABLE
    f.hooks.onPatchRef = () =>
      Response.json({ message: 'Repository rule violations found' }, { status: 422 });
    await expect(f.service.putArtifact(alice, 'conn-1', {
      ...baseInput,
      requestId: 'req-ruleset',
      repositoryPath: 'attachments/22222222-2222-2222-2222-222222222222.png',
    })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(f.branches.get('conn-1')?.reasonCode).toBe('RULESET_BLOCKED');

    // Re-ready and test PATCH 404 -> BRANCH_DELETED + ARTIFACT_BRANCH_DRIFTED
    const curHead = f.refs.get(branchName)!;
    f.branches.markReady('conn-1', { lastFactoryCommitSha: curHead, observedHeadSha: curHead });
    f.hooks.onPatchRef = () => Response.json({ message: 'Not Found' }, { status: 404 });
    await expect(f.service.putArtifact(alice, 'conn-1', {
      ...baseInput,
      requestId: 'req-404',
      repositoryPath: 'attachments/33333333-3333-3333-3333-333333333333.png',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
    expect(f.branches.get('conn-1')?.reasonCode).toBe('BRANCH_DELETED');

    // Re-ready and test PATCH 403 write-only -> MISSING_WRITE_PERMISSION + CAPABILITY_UNAVAILABLE
    f.branches.markReady('conn-1', { lastFactoryCommitSha: curHead, observedHeadSha: curHead });
    f.hooks.onPatchRef = () => Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
    await expect(f.service.putArtifact(alice, 'conn-1', {
      ...baseInput,
      requestId: 'req-403',
      repositoryPath: 'attachments/44444444-4444-4444-4444-444444444444.png',
    })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(f.branches.get('conn-1')?.reasonCode).toBe('MISSING_WRITE_PERMISSION');

    // Re-ready and test POST /git/blobs 409 -> EMPTY_REPOSITORY + CAPABILITY_UNAVAILABLE
    f.branches.markReady('conn-1', { lastFactoryCommitSha: curHead, observedHeadSha: curHead });
    f.hooks.onPatchRef = undefined;
    f.hooks.onPostBlob = () => Response.json({ message: 'Git Repository is empty.' }, { status: 409 });
    await expect(f.service.putArtifact(alice, 'conn-1', {
      ...baseInput,
      requestId: 'req-409',
      repositoryPath: 'attachments/55555555-5555-5555-5555-555555555555.png',
    })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(f.branches.get('conn-1')?.reasonCode).toBe('EMPTY_REPOSITORY');

    // Re-ready and test POST /git/blobs 429 -> RATE_LIMITED
    f.branches.markReady('conn-1', { lastFactoryCommitSha: curHead, observedHeadSha: curHead });
    f.hooks.onPostBlob = () => new Response('{}', { status: 429, headers: { 'retry-after': '12' } });
    await expect(f.service.putArtifact(alice, 'conn-1', {
      ...baseInput,
      requestId: 'req-429',
      repositoryPath: 'attachments/66666666-6666-6666-6666-666666666666.png',
    })).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 12 });

    // Re-ready and test PATCH 500 -> ATTACHMENT_UNCERTAIN
    f.hooks.onPostBlob = undefined;
    f.hooks.onPatchRef = () => new Response('err', { status: 500 });
    await expect(f.service.putArtifact(alice, 'conn-1', {
      ...baseInput,
      requestId: 'req-500',
      repositoryPath: 'attachments/77777777-7777-7777-7777-777777777777.png',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    const uncertain500 = f.effects.findByKey('alice', 'conn-1', 'batch-1', 'put_artifact', 'req-500')!;
    await f.service.abandonEffect(alice, 'conn-1', uncertain500.id);
    f.hooks.onPatchRef = undefined;
    await f.service.inspectBranch(alice, 'conn-1');

    // Retrying an abandoned effect -> ATTACHMENT_ABANDONED; retrying a failed effect -> ATTACHMENT_CONFLICT
    const failedEffect = f.effects.findByKey('alice', 'conn-1', 'batch-1', 'put_artifact', 'req-429')!;
    await expect(f.service.putArtifact(alice, 'conn-1', {
      ...baseInput,
      requestId: 'req-429',
      repositoryPath: 'attachments/66666666-6666-6666-6666-666666666666.png',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT', existingId: failedEffect.id });

    await f.service.abandonEffect(alice, 'conn-1', failedEffect.id);
    await expect(f.service.putArtifact(alice, 'conn-1', {
      ...baseInput,
      requestId: 'req-429',
      repositoryPath: 'attachments/66666666-6666-6666-6666-666666666666.png',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_ABANDONED', existingId: failedEffect.id });

    // permissions.push === false during putArtifact -> MISSING_WRITE_PERMISSION + CAPABILITY_UNAVAILABLE
    f.hooks.onPatchRef = undefined;
    f.hooks.onRepo = () => Response.json({ id: 7, default_branch: 'main', permissions: { push: false } });
    await expect(f.service.putArtifact(alice, 'conn-1', {
      ...baseInput,
      requestId: 'req-ro',
      repositoryPath: 'attachments/88888888-8888-8888-8888-888888888888.png',
    })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });

  it('enforces stream chunk limits, readArtifactBlob validation, recheckEffect edge cases, and connection-immutability locks', async () => {
    const f = createFixture();
    const { effect } = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-1',
      namespace: 'attachments',
      requestId: 'stream-1',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add shot',
    });

    // Chunked stream overflow without Content-Length header
    f.hooks.onGetBlob = () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(100_000));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    };
    await expect(f.service.readArtifactBlob(alice, 'conn-1', effect)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
    });
    f.hooks.onGetBlob = undefined;

    // readArtifactBlob rejects unconfirmed or bad-path or mismatched-owner effects with NOT_FOUND
    await expect(f.service.readArtifactBlob(alice, 'conn-1', { ...effect, state: 'uncertain' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(f.service.readArtifactBlob(alice, 'conn-1', { ...effect, repositoryPath: 'bad/path' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });

    // recheckEffect on unknown effect -> NOT_FOUND
    await expect(f.service.recheckEffect(alice, 'conn-1', 'nonexistent')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    // recheckEffect on uncertain effect without candidate: stays uncertain if absent, confirms if present on remote head
    const unc = f.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'batch-1',
      namespace: 'attachments',
      operation: 'put_artifact',
      requestId: 'unc-no-cand',
      repositoryPath: 'attachments/99999999-9999-9999-9999-999999999999.png',
      branchName,
      displayName: 'unc.png',
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      contentDigest: sha256(samplePng),
      host: 'github.com',
    });
    f.effects.begin(unc.id, branchName);
    f.effects.uncertain(unc.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: f.clock.now,
    });
    await expect(f.service.recheckEffect(alice, 'conn-1', unc.id)).rejects.toMatchObject({
      code: 'ATTACHMENT_UNCERTAIN',
      existingId: unc.id,
    });
    // Now place the file on remote head and recheck -> confirms!
    f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f.validManifestText(),
      [unc.repositoryPath]: samplePng,
    });
    const confirmedUnc = await f.service.recheckEffect(alice, 'conn-1', unc.id);
    expect(confirmedUnc.effect.state).toBe('confirmed');

    // Failed effect when file DID appear on remote head -> ATTACHMENT_CONFLICT
    const failedConflict = f.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'batch-1',
      namespace: 'attachments',
      operation: 'put_artifact',
      requestId: 'fail-conflict',
      repositoryPath: unc.repositoryPath,
      branchName,
      displayName: 'dup.png',
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      contentDigest: sha256(samplePng),
      host: 'github.com',
    });
    f.effects.begin(failedConflict.id, branchName);
    f.effects.fail(failedConflict.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: f.clock.now,
    });
    await expect(f.service.recheckEffect(alice, 'conn-1', failedConflict.id)).rejects.toMatchObject({
      code: 'ATTACHMENT_CONFLICT',
      existingId: failedConflict.id,
    });

    // Connection mutated between pre-lock and inside-lock -> ACCESS_UNVERIFIED
    const mut = createFixture();
    let calls = 0;
    mut.setResolve(async () => {
      calls += 1;
      return {
        connection: { ...githubConnection, generation: calls },
        token: 'ghu_secret',
      };
    });
    await expect(mut.service.ensureBranch(alice, 'conn-1')).rejects.toMatchObject({
      code: 'ACCESS_UNVERIFIED',
    });

    // Invalid GitHub connection target (e.g. non-github host or empty token) -> NOT_FOUND
    const badTarget = createFixture({
      connection: { ...githubConnection, target: { ...githubConnection.target, host: 'evil.example' } },
    });
    await expect(badTarget.service.ensureBranch(alice, 'conn-1')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    // Connection ID mismatch from resolve -> NOT_FOUND
    const mismatch = createFixture();
    mismatch.setResolve(async () => ({ connection: { ...githubConnection, id: 'other' }, token: 'ghu_x' }));
    await expect(mismatch.service.ensureBranch(alice, 'conn-1')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('covers batch limits, BeforeDispatchFailure on putArtifact, PATCH 422 drift variants, and read/observe conflicts', async () => {
    const f = createFixture();
    await f.service.ensureBranch(alice, 'conn-1');

    // Attachment batch count limit (10) -> ATTACHMENT_COUNT_EXCEEDED
    for (let i = 0; i < 10; i += 1) {
      f.effects.reserve({
        userId: 'alice',
        connectionId: 'conn-1',
        scopeId: 'full-batch',
        namespace: 'attachments',
        operation: 'put_artifact',
        requestId: `fill-${i}`,
        repositoryPath: `attachments/00000000-0000-0000-0000-${String(i).padStart(12, '0')}.png`,
        branchName,
        displayName: `f${i}.png`,
        mimeType: 'image/png',
        sizeBytes: samplePng.length,
        contentDigest: sha256(samplePng),
        host: 'github.com',
      });
    }
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'full-batch',
      namespace: 'attachments',
      requestId: 'fill-11',
      repositoryPath: 'attachments/ffffffff-ffff-ffff-ffff-ffffffffffff.png',
      displayName: 'overflow.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Overflow',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_COUNT_EXCEEDED' });

    // BeforeDispatchFailure during putArtifact -> ACCESS_UNVERIFIED + failed effect
    const rot = createFixture();
    await rot.service.ensureBranch(alice, 'conn-1');
    let calls = 0;
    rot.setResolve(async () => {
      calls += 1;
      return { connection: githubConnection, token: calls >= 3 ? 'ghu_rotated' : 'ghu_secret_token_never_log' };
    });
    await expect(rot.service.putArtifact(alice, 'conn-1', {
      scopeId: 'b-rot',
      namespace: 'attachments',
      requestId: 'rot-1',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'rot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Rot',
    })).rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
    expect(rot.effects.findByKey('alice', 'conn-1', 'b-rot', 'put_artifact', 'rot-1')?.state).toBe('failed');

    // PATCH 422 when remote branch was deleted -> BRANCH_DELETED; when manifest corrupted -> FOREIGN_BRANCH_CONTENT
    const d1 = createFixture();
    await d1.service.ensureBranch(alice, 'conn-1');
    d1.hooks.onPatchRef = () => {
      d1.refs.delete(branchName);
      return Response.json({ message: 'Not fast forward' }, { status: 422 });
    };
    await expect(d1.service.putArtifact(alice, 'conn-1', {
      scopeId: 'b-del',
      namespace: 'attachments',
      requestId: 'del-1',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'del.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Del',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
    expect(d1.branches.get('conn-1')?.reasonCode).toBe('BRANCH_DELETED');

    const d2 = createFixture();
    await d2.service.ensureBranch(alice, 'conn-1');
    d2.hooks.onPatchRef = () => {
      d2.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: 'not-json' });
      return Response.json({ message: 'Not fast forward' }, { status: 422 });
    };
    await expect(d2.service.putArtifact(alice, 'conn-1', {
      scopeId: 'b-corrupt',
      namespace: 'attachments',
      requestId: 'corrupt-1',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'corrupt.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Corrupt',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
    expect(d2.branches.get('conn-1')?.reasonCode).toBe('FOREIGN_BRANCH_CONTENT');

    // PATCH 403 when read check ALSO fails -> throws ACCESS_DENIED
    const d3 = createFixture();
    await d3.service.ensureBranch(alice, 'conn-1');
    let d3Repo = 0;
    d3.hooks.onRepo = () => {
      d3Repo += 1;
      return d3Repo >= 2 ? Response.json({ message: 'Forbidden' }, { status: 403 }) : undefined;
    };
    d3.hooks.onPatchRef = () => Response.json({ message: 'Forbidden' }, { status: 403 });
    await expect(d3.service.putArtifact(alice, 'conn-1', {
      scopeId: 'b-403',
      namespace: 'attachments',
      requestId: 'forb-1',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'forb.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Forb',
    })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });

    // putArtifact retrying an uncertain candidate that now verifies on GitHub confirms seamlessly
    const rec = createFixture();
    await rec.service.ensureBranch(alice, 'conn-1');
    let failOnce = true;
    rec.hooks.onGetBlob = () => {
      if (failOnce) {
        failOnce = false;
        return new Response('err', { status: 502 });
      }
      return undefined;
    };
    const recInput = {
      scopeId: 'b-rec',
      namespace: 'attachments' as const,
      requestId: 'rec-retry',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'rec.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Rec',
    };
    await expect(rec.service.putArtifact(alice, 'conn-1', recInput)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    const confirmedRetry = await rec.service.putArtifact(alice, 'conn-1', recInput);
    expect(confirmedRetry.effect.state).toBe('confirmed');

    // observeEffect directory collision (type: 'dir') -> ATTACHMENT_CONFLICT; readArtifactBlob manifest & missing path
    const dirCheck = createFixture();
    const { effect: okEff } = await dirCheck.service.putArtifact(alice, 'conn-1', recInput);
    dirCheck.hooks.onGetContent = () => Response.json({ type: 'dir', sha: fakeSha('dir') });
    await expect(dirCheck.service.readArtifactBlob(alice, 'conn-1', okEff)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
    });
    dirCheck.hooks.onGetContent = undefined;
    const initEff = dirCheck.effects.get(
      dirCheck.db.prepare<[], { id: string }>("SELECT id FROM artifact_effects WHERE operation = 'init_branch'").get()!.id,
    )!;
    const manifestBytes = await dirCheck.service.readArtifactBlob(alice, 'conn-1', initEff);
    expect(manifestBytes.toString('utf8')).toContain('"software-factory-artifacts"');

    // Bad blob SHA response from GitHub POST /git/blobs -> marks init_branch uncertain / needs_recovery
    const badSha = createFixture();
    badSha.hooks.onPostBlob = () => Response.json({ sha: 'not-a-sha' }, { status: 201 });
    expect(await badSha.service.ensureBranch(alice, 'conn-1')).toMatchObject({
      state: 'needs_recovery',
      reasonCode: 'PROVISIONING_UNCERTAIN',
    });

    // Blob SHA mismatch (valid hex, wrong hash) from POST /git/blobs -> needs_recovery
    const wrongSha = createFixture();
    wrongSha.hooks.onPostBlob = () => Response.json({ sha: 'f'.repeat(40) }, { status: 201 });
    expect(await wrongSha.service.ensureBranch(alice, 'conn-1')).toMatchObject({
      state: 'needs_recovery',
      reasonCode: 'PROVISIONING_UNCERTAIN',
    });

    // Invalid ref SHA / content SHA from GitHub -> PROVIDER_ERROR
    const badRef = createFixture();
    badRef.hooks.onGetRef = () => Response.json({ object: { sha: 'bad-sha' } });
    await expect(badRef.service.ensureBranch(alice, 'conn-1')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    const badContent = createFixture();
    badContent.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: badContent.validManifestText() });
    badContent.hooks.onGetContent = () => Response.json({ type: 'file', sha: 'bad-sha' });
    await expect(badContent.service.ensureBranch(alice, 'conn-1')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    // observeEffect conflicts: directory at path during read-back & digest mismatch during observe
    const obs = createFixture();
    await obs.service.ensureBranch(alice, 'conn-1');
    obs.hooks.onGetContent = (p, ref) =>
      p === recInput.repositoryPath && ref !== obs.refs.get(branchName)
        ? Response.json({ type: 'dir', sha: fakeSha('dir') })
        : undefined;
    // Wait: during read-back ref IS the new head; simulate directory only after PATCH
    let patchDone = false;
    obs.hooks.onGetContent = (p) => (patchDone && p === recInput.repositoryPath
      ? Response.json({ type: 'dir', sha: fakeSha('dir') })
      : undefined);
    obs.hooks.onPatchRef = () => { patchDone = true; return undefined; };
    await expect(obs.service.putArtifact(alice, 'conn-1', recInput)).rejects.toMatchObject({
      code: 'ATTACHMENT_CONFLICT',
    });

    // observeEffect digest mismatch (valid git-blob SHA for different bytes) -> ATTACHMENT_CONFLICT
    const diffBytes = Buffer.from('different-content');
    const diffPath = 'attachments/55555555-5555-5555-5555-555555555555.png';
    const uncDiff = obs.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'b-diff',
      namespace: 'attachments',
      operation: 'put_artifact',
      requestId: 'diff-1',
      repositoryPath: diffPath,
      branchName,
      displayName: 'diff.png',
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      contentDigest: sha256(samplePng),
      host: 'github.com',
    });
    obs.effects.begin(uncDiff.id, branchName);
    obs.effects.uncertain(uncDiff.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: obs.clock.now,
    });
    obs.hooks.onGetContent = undefined;
    obs.hooks.onPatchRef = undefined;
    obs.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: obs.validManifestText(), [diffPath]: diffBytes });
    await expect(obs.service.recheckEffect(alice, 'conn-1', uncDiff.id)).rejects.toMatchObject({
      code: 'ATTACHMENT_CONFLICT',
      existingId: uncDiff.id,
    });

    // recheckEffect on confirmed returns immediately; on failed when branch missing -> ATTACHMENT_CONFLICT;
    // on uncertain candidate missing on remote -> ATTACHMENT_UNCERTAIN; on retry putArtifact stays uncertain
    const rec2 = createFixture();
    const { effect: conf2 } = await rec2.service.putArtifact(alice, 'conn-1', recInput);
    expect((await rec2.service.recheckEffect(alice, 'conn-1', conf2.id)).effect.state).toBe('confirmed');

    const candMissing = rec2.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'b-cm',
      namespace: 'attachments',
      operation: 'put_artifact',
      requestId: 'cm-1',
      repositoryPath: 'attachments/66666666-6666-6666-6666-666666666666.png',
      branchName,
      displayName: 'cm.png',
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      contentDigest: sha256(samplePng),
      host: 'github.com',
    });
    rec2.effects.begin(candMissing.id, branchName);
    rec2.effects.recordCandidate(candMissing.id, gitBlobSha(samplePng), fakeSha('missing-commit'));
    rec2.effects.uncertain(candMissing.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: rec2.clock.now,
    });
    await expect(rec2.service.recheckEffect(alice, 'conn-1', candMissing.id)).rejects.toMatchObject({
      code: 'ATTACHMENT_UNCERTAIN',
      existingId: candMissing.id,
    });
    await expect(rec2.service.putArtifact(alice, 'conn-1', {
      scopeId: 'b-cm',
      namespace: 'attachments',
      requestId: 'cm-1',
      repositoryPath: 'attachments/66666666-6666-6666-6666-666666666666.png',
      displayName: 'cm.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'CM',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN', existingId: candMissing.id });

    // recheckEffect on failed effect when branch is gone -> ATTACHMENT_CONFLICT; when provider errors -> PROVIDER_ERROR
    const failedGone = rec2.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'b-fg',
      namespace: 'attachments',
      operation: 'put_artifact',
      requestId: 'fg-1',
      repositoryPath: 'attachments/77777777-7777-7777-7777-777777777777.png',
      branchName,
      displayName: 'fg.png',
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      contentDigest: sha256(samplePng),
      host: 'github.com',
    });
    rec2.effects.begin(failedGone.id, branchName);
    rec2.effects.fail(failedGone.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: rec2.clock.now,
    });
    rec2.refs.delete(branchName);
    await expect(rec2.service.recheckEffect(alice, 'conn-1', failedGone.id)).rejects.toMatchObject({
      code: 'ATTACHMENT_CONFLICT',
      existingId: failedGone.id,
    });

    // recheckEffect on failed effect when batch is full -> ATTACHMENT_COUNT_EXCEEDED
    const fullCheck = createFixture();
    await fullCheck.service.ensureBranch(alice, 'conn-1');
    const failedToRelease = fullCheck.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'full-recheck',
      namespace: 'attachments',
      operation: 'put_artifact',
      requestId: 'fr-0',
      repositoryPath: 'attachments/00000000-0000-0000-0000-000000000099.png',
      branchName,
      displayName: 'fr.png',
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      contentDigest: sha256(samplePng),
      host: 'github.com',
    });
    fullCheck.effects.begin(failedToRelease.id, branchName);
    fullCheck.effects.fail(failedToRelease.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: fullCheck.clock.now,
    });
    for (let i = 0; i < 10; i += 1) {
      fullCheck.effects.reserve({
        userId: 'alice',
        connectionId: 'conn-1',
        scopeId: 'full-recheck',
        namespace: 'attachments',
        operation: 'put_artifact',
        requestId: `fr-fill-${i}`,
        repositoryPath: `attachments/00000000-0000-0000-0000-${String(i).padStart(12, '0')}.png`,
        branchName,
        displayName: `f${i}.png`,
        mimeType: 'image/png',
        sizeBytes: samplePng.length,
        contentDigest: sha256(samplePng),
        host: 'github.com',
      });
    }
    await expect(fullCheck.service.recheckEffect(alice, 'conn-1', failedToRelease.id)).rejects.toMatchObject({
      code: 'ATTACHMENT_COUNT_EXCEEDED',
      existingId: failedToRelease.id,
    });

    // putArtifact on a pre-seeded 'pending' branch initializes it automatically; recheckEffect propagates provider errors
    const pend = createFixture();
    pend.branches.ensureRecord({ connectionId: 'conn-1', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    const pendRes = await pend.service.putArtifact(alice, 'conn-1', recInput);
    expect(pendRes.effect.state).toBe('confirmed');
    expect(pendRes.branch.state).toBe('ready');

    // readArtifactBlob rejects invalid base64 content and non-matching size
    pend.hooks.onGetBlob = () => Response.json({
      sha: pendRes.effect.blobSha,
      size: pendRes.effect.sizeBytes,
      encoding: 'base64',
      content: '!!!not-base64!!!',
    });
    await expect(pend.service.readArtifactBlob(alice, 'conn-1', pendRes.effect))
      .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    pend.hooks.onGetBlob = () => Response.json({
      sha: pendRes.effect.blobSha,
      size: pendRes.effect.sizeBytes,
      encoding: 'base64',
      content: Buffer.from('a').toString('base64'),
    });
    await expect(pend.service.readArtifactBlob(alice, 'conn-1', pendRes.effect))
      .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    // recheckEffect propagates provider 502 error
    pend.hooks.onGetBlob = undefined;
    pend.hooks.onRepo = () => new Response('down', { status: 502 });
    const uncErr = pend.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'b-err',
      namespace: 'attachments',
      operation: 'put_artifact',
      requestId: 'err-502',
      repositoryPath: 'attachments/88888888-8888-8888-8888-888888888888.png',
      branchName,
      displayName: 'e.png',
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      contentDigest: sha256(samplePng),
      host: 'github.com',
    });
    pend.effects.begin(uncErr.id, branchName);
    pend.effects.uncertain(uncErr.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: pend.clock.now,
    });
    await expect(pend.service.recheckEffect(alice, 'conn-1', uncErr.id))
      .rejects.toMatchObject({ code: 'PROVIDER_ERROR', existingId: uncErr.id });
  });

  it('Fix #1: reconcileEffectLocked verifies manifest and single-parent ancestry before advancing lastFactoryCommitSha on non-candidate path', async () => {
    // Case A: direct single-parent child of lastFactoryCommitSha with valid manifest -> confirms & advances head
    const direct = createFixture();
    const initA = await direct.service.ensureBranch(alice, 'conn-1');
    const baseShaA = initA.lastFactoryCommitSha!;
    const pathA = 'attachments/11111111-1111-1111-1111-111111111111.png';
    direct.hooks.onPatchRef = (b, body) => {
      // Simulate PATCH succeeding on GitHub before timing out / returning 500
      const targetSha = String(body['sha']);
      direct.refs.set(b, targetSha);
      direct.setEtag('W/"etag-direct"');
      return new Response('timeout', { status: 500 });
    };
    await expect(direct.service.putArtifact(alice, 'conn-1', {
      scopeId: 'b-fix1',
      namespace: 'attachments',
      requestId: 'fix1-direct',
      repositoryPath: pathA,
      displayName: 'direct.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add direct',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    direct.hooks.onPatchRef = undefined;

    const directEffect = direct.effects.findByKey('alice', 'conn-1', 'b-fix1', 'put_artifact', 'fix1-direct')!;
    expect(directEffect.state).toBe('uncertain');
    const directHead = direct.refs.get(branchName)!;
    const recheckedDirect = await direct.service.recheckEffect(alice, 'conn-1', directEffect.id);
    expect(recheckedDirect.effect.state).toBe('confirmed');
    expect(direct.branches.get('conn-1')).toMatchObject({
      state: 'ready',
      reasonCode: null,
      lastFactoryCommitSha: directHead,
      observedHeadSha: directHead,
    });
    expect(direct.branches.get('conn-1')?.lastFactoryCommitSha).not.toBe(baseShaA);

    // Case B: external commit landed on top of factory commit (valid manifest) -> confirms effect, marks drifted, does NOT advance lastFactoryCommitSha
    const ext = createFixture();
    const initB = await ext.service.ensureBranch(alice, 'conn-1');
    const baseShaB = initB.lastFactoryCommitSha!;
    const pathB = 'attachments/22222222-2222-2222-2222-222222222222.png';
    let factoryShaB = '';
    ext.hooks.onPatchRef = (b, body) => {
      factoryShaB = String(body['sha']);
      ext.refs.set(b, factoryShaB);
      return new Response('err', { status: 500 });
    };
    await expect(ext.service.putArtifact(alice, 'conn-1', {
      scopeId: 'b-fix1',
      namespace: 'attachments',
      requestId: 'fix1-ext',
      repositoryPath: pathB,
      displayName: 'ext.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add before external commit',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    ext.hooks.onPatchRef = undefined;

    const externalHeadB = ext.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: ext.validManifestText(),
      [pathB]: samplePng,
      'jobs/manual.yaml': 'manual: true\n',
    }, [factoryShaB]);
    ext.setEtag('W/"etag-ext-b"');

    const extEffect = ext.effects.findByKey('alice', 'conn-1', 'b-fix1', 'put_artifact', 'fix1-ext')!;
    const recheckedExt = await ext.service.recheckEffect(alice, 'conn-1', extEffect.id);
    expect(recheckedExt.effect.state).toBe('confirmed');
    expect(ext.branches.get('conn-1')).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: baseShaB,
      observedHeadSha: externalHeadB,
    });

    // Case C: merge commit (2 parents including lastFactoryCommitSha) -> marks drifted, does NOT advance lastFactoryCommitSha
    const merge = createFixture();
    const initC = await merge.service.ensureBranch(alice, 'conn-1');
    const baseShaC = initC.lastFactoryCommitSha!;
    const pathC = 'attachments/33333333-3333-3333-3333-333333333333.png';
    const mergeUnc = merge.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'b-fix1',
      namespace: 'attachments',
      operation: 'put_artifact',
      requestId: 'fix1-merge',
      repositoryPath: pathC,
      branchName,
      displayName: 'merge.png',
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      contentDigest: sha256(samplePng),
      host: 'github.com',
    });
    merge.effects.begin(mergeUnc.id, branchName);
    merge.effects.uncertain(mergeUnc.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: merge.clock.now,
    });
    const mergeHead = merge.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: merge.validManifestText(),
      [pathC]: samplePng,
    }, [baseShaC, fakeSha('other-branch')]);
    const recheckedMerge = await merge.service.recheckEffect(alice, 'conn-1', mergeUnc.id);
    expect(recheckedMerge.effect.state).toBe('confirmed');
    expect(merge.branches.get('conn-1')).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: baseShaC,
      observedHeadSha: mergeHead,
    });

    // Case D: external commit corrupted/deleted manifest.json -> marks FOREIGN_BRANCH_CONTENT, leaves effect uncertain, does NOT advance lastFactoryCommitSha
    const corrupt = createFixture();
    const initD = await corrupt.service.ensureBranch(alice, 'conn-1');
    const baseShaD = initD.lastFactoryCommitSha!;
    const pathD = 'attachments/44444444-4444-4444-4444-444444444444.png';
    const corruptUnc = corrupt.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'b-fix1',
      namespace: 'attachments',
      operation: 'put_artifact',
      requestId: 'fix1-corrupt',
      repositoryPath: pathD,
      branchName,
      displayName: 'corrupt.png',
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      contentDigest: sha256(samplePng),
      host: 'github.com',
    });
    corrupt.effects.begin(corruptUnc.id, branchName);
    corrupt.effects.uncertain(corruptUnc.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: corrupt.clock.now,
    });
    const corruptHead = corrupt.seedBranch(branchName, {
      [pathD]: samplePng,
    }, [baseShaD]);
    await expect(corrupt.service.recheckEffect(alice, 'conn-1', corruptUnc.id)).rejects.toMatchObject({
      code: 'ATTACHMENT_UNCERTAIN',
      existingId: corruptUnc.id,
    });
    expect(corrupt.effects.get(corruptUnc.id)?.state).toBe('uncertain');
    expect(corrupt.branches.get('conn-1')).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      lastFactoryCommitSha: baseShaD,
      observedHeadSha: corruptHead,
    });

    // Case E: uncertain init_branch non-candidate effect on orphan root -> confirms & marks ready; invalid commit parents -> PROVIDER_ERROR
    const initRec = createFixture();
    initRec.hooks.onPostRef = (body) => {
      const commitSha = String(body['sha']);
      initRec.refs.set(branchName, commitSha);
      return new Response('err', { status: 502 });
    };
    const recStatus = await initRec.service.ensureBranch(alice, 'conn-1', { requestId: 'init-unc' });
    expect(recStatus).toMatchObject({ state: 'needs_recovery', reasonCode: 'PROVISIONING_UNCERTAIN' });
    initRec.hooks.onPostRef = undefined;
    const initUncEffect = initRec.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', 'init-unc')!;
    const recheckedInit = await initRec.service.recheckEffect(alice, 'conn-1', initUncEffect.id);
    expect(recheckedInit.effect.state).toBe('confirmed');
    expect(initRec.branches.get('conn-1')).toMatchObject({
      state: 'ready',
      lastFactoryCommitSha: initRec.refs.get(branchName),
    });

    // Case F: uncertain init_branch when external commit landed on top of orphan root -> marks drifted, does NOT advance lastFactoryCommitSha
    const initExt = createFixture();
    let rootShaF = '';
    initExt.hooks.onPostRef = (body) => {
      rootShaF = String(body['sha']);
      initExt.refs.set(branchName, rootShaF);
      return new Response('err', { status: 502 });
    };
    await initExt.service.ensureBranch(alice, 'conn-1', { requestId: 'init-unc-ext' });
    initExt.hooks.onPostRef = undefined;
    const initExtEffect = initExt.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', 'init-unc-ext')!;
    const initManifest = buildArtifactManifest({
      ownerAlias: 'arolariu',
      provider: 'github',
      repositoryId: '7',
      createdAt: new Date(initExt.branches.get('conn-1')!.createdAt).toISOString(),
    });
    const initExtHead = initExt.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: `${JSON.stringify(initManifest, null, 2)}\n`,
      'jobs/extra.yaml': 'extra: true\n',
    }, [rootShaF]);
    const recheckedInitExt = await initExt.service.recheckEffect(alice, 'conn-1', initExtEffect.id);
    expect(recheckedInitExt.effect.state).toBe('confirmed');
    expect(initExt.branches.get('conn-1')).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: null,
      observedHeadSha: initExtHead,
    });

    // Case G: uncertain put_artifact where remote head is still lastFactoryCommitSha (same-content jobs/ file) -> confirms & keeps ready
    const sameHead = createFixture();
    const jobWrite = await sameHead.service.putArtifact(alice, 'conn-1', {
      scopeId: 'job-same',
      namespace: 'jobs',
      requestId: 'job-same-1',
      repositoryPath: 'jobs/same.yaml',
      displayName: 'same.yaml',
      mimeType: 'application/x-yaml',
      bytes: Buffer.from('schedule: daily\n'),
      commitMessage: 'Initial job',
    });
    const sameUnc = sameHead.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'job-same',
      namespace: 'jobs',
      operation: 'put_artifact',
      requestId: 'job-same-2',
      repositoryPath: 'jobs/same.yaml',
      branchName,
      displayName: 'same.yaml',
      mimeType: 'application/x-yaml',
      sizeBytes: Buffer.from('schedule: daily\n').length,
      contentDigest: sha256(Buffer.from('schedule: daily\n')),
      host: 'github.com',
    });
    sameHead.effects.begin(sameUnc.id, branchName);
    sameHead.effects.uncertain(sameUnc.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: sameHead.clock.now,
    });
    const recheckedSame = await sameHead.service.recheckEffect(alice, 'conn-1', sameUnc.id);
    expect(recheckedSame.effect.state).toBe('confirmed');
    expect(sameHead.branches.get('conn-1')).toMatchObject({
      state: 'ready',
      lastFactoryCommitSha: jobWrite.branch.lastFactoryCommitSha,
    });

    // Invalid GET /git/commits response (non-array parents) -> PROVIDER_ERROR
    const badCommit = createFixture();
    await badCommit.service.ensureBranch(alice, 'conn-1');
    const badUnc = badCommit.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'b-fix1',
      namespace: 'attachments',
      operation: 'put_artifact',
      requestId: 'fix1-bad-commit',
      repositoryPath: pathA,
      branchName,
      displayName: 'bad.png',
      mimeType: 'image/png',
      sizeBytes: samplePng.length,
      contentDigest: sha256(samplePng),
      host: 'github.com',
    });
    badCommit.effects.begin(badUnc.id, branchName);
    badCommit.effects.uncertain(badUnc.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: badCommit.clock.now,
    });
    badCommit.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: badCommit.validManifestText(),
      [pathA]: samplePng,
    });
    badCommit.hooks.onGetCommit = () => Response.json({ sha: badCommit.refs.get(branchName), parents: 'invalid' });
    await expect(badCommit.service.recheckEffect(alice, 'conn-1', badUnc.id)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      existingId: badUnc.id,
    });
  });

  it('Fix #2: putArtifact treats definitive PATCH /git/refs rejections (400, 401, 409, 429, 403 rate-limit) as failed effects, not ATTACHMENT_UNCERTAIN', async () => {
    const f = createFixture();
    await f.service.ensureBranch(alice, 'conn-1');
    const makeInput = (requestId: string, uuid: string) => ({
      scopeId: 'b-fix2',
      namespace: 'attachments' as const,
      requestId,
      repositoryPath: `attachments/${uuid}.png`,
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add shot',
    });

    // PATCH 401 -> AUTH_REQUIRED + failed effect
    f.hooks.onPatchRef = () => Response.json({ message: 'Bad credentials' }, { status: 401 });
    await expect(f.service.putArtifact(alice, 'conn-1', makeInput('p-401', '11111111-1111-1111-1111-111111111111')))
      .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(f.effects.findByKey('alice', 'conn-1', 'b-fix2', 'put_artifact', 'p-401')?.state).toBe('failed');

    // PATCH 429 -> RATE_LIMITED with retryAfter preserved + failed effect
    f.hooks.onPatchRef = () => new Response('{}', { status: 429, headers: { 'retry-after': '17' } });
    await expect(f.service.putArtifact(alice, 'conn-1', makeInput('p-429', '22222222-2222-2222-2222-222222222222')))
      .rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 17 });
    expect(f.effects.findByKey('alice', 'conn-1', 'b-fix2', 'put_artifact', 'p-429')?.state).toBe('failed');

    // PATCH 403 rate-limit -> RATE_LIMITED with retryAfter preserved + failed effect (branch stays ready)
    f.hooks.onPatchRef = () => Response.json(
      { message: 'You have exceeded a secondary rate limit' },
      { status: 403, headers: { 'retry-after': '25' } },
    );
    await expect(f.service.putArtifact(alice, 'conn-1', makeInput('p-403rl', '33333333-3333-3333-3333-333333333333')))
      .rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 25 });
    expect(f.effects.findByKey('alice', 'conn-1', 'b-fix2', 'put_artifact', 'p-403rl')?.state).toBe('failed');
    expect(f.branches.get('conn-1')?.state).toBe('ready');

    // PATCH 400 -> INVALID_REQUEST + failed effect
    f.hooks.onPatchRef = () => Response.json({ message: 'Problems parsing JSON' }, { status: 400 });
    await expect(f.service.putArtifact(alice, 'conn-1', makeInput('p-400', '44444444-4444-4444-4444-444444444444')))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.effects.findByKey('alice', 'conn-1', 'b-fix2', 'put_artifact', 'p-400')?.state).toBe('failed');

    // PATCH 409 -> ATTACHMENT_CONFLICT + failed effect (must NOT falsely mark EMPTY_REPOSITORY)
    f.hooks.onPatchRef = () => Response.json({ message: 'Reference update conflict' }, { status: 409 });
    await expect(f.service.putArtifact(alice, 'conn-1', makeInput('p-409', '55555555-5555-5555-5555-555555555555')))
      .rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
    expect(f.effects.findByKey('alice', 'conn-1', 'b-fix2', 'put_artifact', 'p-409')?.state).toBe('failed');
    expect(f.branches.get('conn-1')?.state).toBe('ready');
  });

  it('Fix #3: ensureBranch retries with caller-supplied requestId cleanly across clock ticks and handles non-retryable effect states', async () => {
    // Retry after EMPTY_REPOSITORY (409) with later timestamp -> releases failed effect & confirms it
    const f = createFixture();
    f.hooks.onPostBlob = () => Response.json({ message: 'Git Repository is empty.' }, { status: 409 });
    const emptyStatus = await f.service.ensureBranch(alice, 'conn-1', { requestId: 'init-retry-1' });
    expect(emptyStatus).toMatchObject({ state: 'unavailable', reasonCode: 'EMPTY_REPOSITORY' });
    const firstEff = f.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', 'init-retry-1')!;
    expect(firstEff.state).toBe('failed');
    expect(firstEff.attempts).toBe(1);

    // Advance clock significantly, clear empty-repo error, and retry with the same requestId
    f.clock.now += 60_000;
    f.hooks.onPostBlob = undefined;
    const readyStatus = await f.service.ensureBranch(alice, 'conn-1', { requestId: 'init-retry-1' });
    expect(readyStatus.state).toBe('ready');
    const confirmedEff = f.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', 'init-retry-1')!;
    expect(confirmedEff.id).toBe(firstEff.id);
    expect(confirmedEff.state).toBe('confirmed');
    expect(confirmedEff.attempts).toBe(2);
    expect(confirmedEff.commitSha).toBe(readyStatus.rootCommitSha);

    // Retry after BeforeDispatchFailure (token rotation) with later timestamp -> releases failed effect & confirms it
    const rotRetry = createFixture();
    let rotCalls = 0;
    rotRetry.setResolve(async () => {
      rotCalls += 1;
      return {
        connection: githubConnection,
        token: rotCalls === 3 ? 'ghu_rotated_once' : 'ghu_secret_token_never_log',
      };
    });
    await expect(rotRetry.service.ensureBranch(alice, 'conn-1', { requestId: 'init-rot-retry' }))
      .rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
    expect(rotRetry.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', 'init-rot-retry')?.state).toBe('failed');
    rotRetry.clock.now += 15_000;
    const rotReady = await rotRetry.service.ensureBranch(alice, 'conn-1', { requestId: 'init-rot-retry' });
    expect(rotReady.state).toBe('ready');
    expect(rotRetry.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', 'init-rot-retry')).toMatchObject({
      state: 'confirmed',
      attempts: 2,
      commitSha: rotReady.rootCommitSha,
    });

    // Adopting an existing branch with a caller-supplied requestId that has no prior effect succeeds cleanly
    const adoptWithReqId = createFixture();
    adoptWithReqId.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: adoptWithReqId.validManifestText() });
    expect((await adoptWithReqId.service.ensureBranch(alice, 'conn-1', { requestId: 'adopt-req-1' })).state).toBe('ready');

    // Reusing an already-confirmed requestId after branch deletion refuses writes with ATTACHMENT_CONFLICT
    f.refs.delete(branchName);
    expect((await f.service.inspectBranch(alice, 'conn-1')).reasonCode).toBe('BRANCH_DELETED');
    const reqCountBeforeConfirmedReuse = f.requests.length;
    await expect(f.service.ensureBranch(alice, 'conn-1', {
      requestId: 'init-retry-1',
      allowReinitAfterDelete: true,
    })).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT', existingId: confirmedEff.id });
    expect(f.requests.slice(reqCountBeforeConfirmedReuse).every((r) => r.method === 'GET')).toBe(true);

    // Retry after PROVISIONING_UNCERTAIN (502):
    // (a) remote branch proven absent (404) -> reconciles & reuses the original init_branch effect (attempts: 2, no duplicate row)
    const unc = createFixture();
    unc.hooks.onPostRef = () => new Response('bad gateway', { status: 502 });
    expect(await unc.service.ensureBranch(alice, 'conn-1', { requestId: 'init-unc-retry' })).toMatchObject({
      state: 'needs_recovery',
      reasonCode: 'PROVISIONING_UNCERTAIN',
    });
    const uncEff = unc.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', 'init-unc-retry')!;
    expect(uncEff.state).toBe('uncertain');
    unc.clock.now += 30_000;
    unc.hooks.onPostRef = undefined;
    const retriedAfterAbsence = await unc.service.ensureBranch(alice, 'conn-1', { requestId: 'init-unc-retry' });
    expect(retriedAfterAbsence.state).toBe('ready');
    expect(unc.effects.get(uncEff.id)).toMatchObject({ state: 'confirmed', attempts: 2 });

    // (b) remote branch DID materialize with matching manifest -> adopts branch AND confirms uncertain init_branch effect
    const uncAdopted = createFixture();
    uncAdopted.hooks.onPostRef = (body) => {
      uncAdopted.refs.set(branchName, String(body['sha']));
      return new Response('bad gateway', { status: 502 });
    };
    expect(await uncAdopted.service.ensureBranch(alice, 'conn-1', { requestId: 'init-unc-adopt' })).toMatchObject({
      state: 'needs_recovery',
      reasonCode: 'PROVISIONING_UNCERTAIN',
    });
    uncAdopted.clock.now += 45_000;
    uncAdopted.hooks.onPostRef = undefined;
    const adoptedStatus = await uncAdopted.service.ensureBranch(alice, 'conn-1', { requestId: 'init-unc-adopt' });
    expect(adoptedStatus.state).toBe('ready');
    expect(uncAdopted.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', 'init-unc-adopt')?.state).toBe('confirmed');

    // Abandoned init_branch effect -> ATTACHMENT_ABANDONED without writes
    const aband = createFixture();
    aband.hooks.onPostRef = () => new Response('bad gateway', { status: 502 });
    await aband.service.ensureBranch(alice, 'conn-1', { requestId: 'init-aband' });
    const abandEff = aband.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', 'init-aband')!;
    aband.hooks.onPostRef = undefined;
    await aband.service.abandonEffect(alice, 'conn-1', abandEff.id);
    const reqBeforeAbandon = aband.requests.length;
    await expect(aband.service.ensureBranch(alice, 'conn-1', { requestId: 'init-aband' }))
      .rejects.toMatchObject({ code: 'ATTACHMENT_ABANDONED', existingId: abandEff.id });
    expect(aband.requests.slice(reqBeforeAbandon).every((r) => r.method === 'GET')).toBe(true);

    // Exhausted retry budget (3 failed attempts) -> ATTACHMENT_CONFLICT without 4th write
    const exhausted = createFixture();
    exhausted.hooks.onPostBlob = () => Response.json({ message: 'Git Repository is empty.' }, { status: 409 });
    for (let i = 0; i < 3; i += 1) {
      exhausted.clock.now += 10_000;
      expect((await exhausted.service.ensureBranch(alice, 'conn-1', { requestId: 'init-max-retry' })).reasonCode)
        .toBe('EMPTY_REPOSITORY');
    }
    const reqBefore4th = exhausted.requests.length;
    await expect(exhausted.service.ensureBranch(alice, 'conn-1', { requestId: 'init-max-retry' }))
      .rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
    expect(exhausted.requests.slice(reqBefore4th).every((r) => r.method === 'GET')).toBe(true);

    // Pre-existing init_branch effect with different contentDigest -> ApiFailure('REQUEST_ID_REUSED'), not raw error
    const reused = createFixture();
    reused.branches.ensureRecord({ connectionId: 'conn-1', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    const foreignInit = reused.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'conn-1',
      namespace: 'manifest',
      operation: 'init_branch',
      requestId: 'reused-init-id',
      branchName,
      repositoryPath: ARTIFACT_MANIFEST_PATH,
      displayName: ARTIFACT_MANIFEST_PATH,
      mimeType: 'application/json',
      sizeBytes: 10,
      contentDigest: sha256(Buffer.from('other-manifest')),
      host: 'github.com',
    });
    await expect(reused.service.ensureBranch(alice, 'conn-1', { requestId: 'reused-init-id' }))
      .rejects.toMatchObject({ code: 'REQUEST_ID_REUSED', existingId: foreignInit.id });
  });

  it('final-review #1: post-POST /git/refs verification 403/409/422 marks init_branch uncertain (not in_flight) and branch needs_recovery', async () => {
    for (const status of [403, 409, 422] as const) {
      const f = createFixture();
      let getRefCalls = 0;
      f.hooks.onGetRef = () => {
        getRefCalls += 1;
        // First GET /git/ref checks whether branch already exists (returns 404).
        // Second GET /git/ref is the post-POST verification read-back -> fail with 403/409/422.
        if (getRefCalls === 2) {
          return Response.json({ message: `Post-create read-back ${status}` }, { status });
        }
        return undefined;
      };

      const requestId = `init-post-verify-${status}`;
      const result = await f.service.ensureBranch(alice, 'conn-1', { requestId });
      expect(result).toMatchObject({
        state: 'needs_recovery',
        reasonCode: 'PROVISIONING_UNCERTAIN',
      });
      expect(f.branches.get('conn-1')).toMatchObject({
        state: 'needs_recovery',
        reasonCode: 'PROVISIONING_UNCERTAIN',
      });

      const initEffect = f.effects.findByKey('alice', 'conn-1', 'conn-1', 'init_branch', requestId)!;
      expect(initEffect.state).toBe('uncertain');
      expect(initEffect.evidence?.providerRef).toBe(ARTIFACT_CANDIDATE_REF);
      expect(initEffect.evidence?.commitSha).toBe(f.refs.get(branchName));
    }
  });

  it('final-review #2: recheckEffect clears false-positive EXTERNAL_COMMITS_DETECTED drift after timed-out PATCH + inspectBranch, without clearing foreign or mismatched drift', async () => {
    // Non-candidate path: PATCH lands on GitHub (C0 -> C1) then times out -> inspectBranch marks drifted -> recheckEffect restores ready at C1
    const f = createFixture();
    const initial = await f.service.ensureBranch(alice, 'conn-1');
    const c0 = initial.lastFactoryCommitSha!;
    const path1 = 'attachments/11111111-1111-1111-1111-111111111111.png';
    let c1 = '';
    f.hooks.onPatchRef = (b, body) => {
      c1 = String(body['sha']);
      f.refs.set(b, c1);
      f.setEtag('W/"etag-c1"');
      return new Response('gateway timeout', { status: 504 });
    };
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-drift',
      namespace: 'attachments',
      requestId: 'req-timeout-drift',
      repositoryPath: path1,
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add shot before timeout',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    f.hooks.onPatchRef = undefined;

    const eff = f.effects.findByKey('alice', 'conn-1', 'batch-drift', 'put_artifact', 'req-timeout-drift')!;
    expect(eff.state).toBe('uncertain');
    expect(f.branches.get('conn-1')?.lastFactoryCommitSha).toBe(c0);

    // If a branch is already marked drifted at c1 (EXTERNAL_COMMITS_DETECTED), recheckEffect confirms c1 and restores ready.
    f.branches.markDrifted('conn-1', { reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: c1 });
    const rechecked = await f.service.recheckEffect(alice, 'conn-1', eff.id);
    expect(rechecked.effect.state).toBe('confirmed');
    expect(rechecked.effect.commitSha).toBe(c1);
    expect(f.branches.get('conn-1')).toMatchObject({
      state: 'ready',
      reasonCode: null,
      lastFactoryCommitSha: c1,
      observedHeadSha: c1,
    });

    // Candidate path (ARTIFACT_CANDIDATE_REF): ref update returns 200, read-back fails -> inspectBranch reconciles directly to ready
    const cand = createFixture();
    await cand.service.ensureBranch(alice, 'conn-1');
    let failBlobOnce = true;
    cand.hooks.onGetBlob = () => {
      if (failBlobOnce) {
        failBlobOnce = false;
        return new Response('err', { status: 502 });
      }
      return undefined;
    };
    await expect(cand.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-cand-drift',
      namespace: 'attachments',
      requestId: 'req-cand-drift',
      repositoryPath: path1,
      displayName: 'cand.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add cand',
    })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    const candEff = cand.effects.findByKey('alice', 'conn-1', 'batch-cand-drift', 'put_artifact', 'req-cand-drift')!;
    expect(candEff.evidence?.providerRef).toBe(ARTIFACT_CANDIDATE_REF);
    const candHead = cand.refs.get(branchName)!;

    expect(await cand.service.inspectBranch(alice, 'conn-1')).toMatchObject({
      state: 'ready',
      reasonCode: null,
      lastFactoryCommitSha: candHead,
      observedHeadSha: candHead,
    });
    expect(cand.effects.get(candEff.id)).toMatchObject({ state: 'confirmed', commitSha: candHead });

    // Guard: must NOT clear FOREIGN_BRANCH_CONTENT or EXTERNAL_COMMITS_DETECTED with a different observedHeadSha
    const guarded = createFixture();
    await guarded.service.ensureBranch(alice, 'conn-1');
    let failGuardBlob = true;
    guarded.hooks.onGetBlob = () => {
      if (failGuardBlob) {
        failGuardBlob = false;
        return new Response('err', { status: 502 });
      }
      return undefined;
    };
    await expect(guarded.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-guard',
      namespace: 'attachments',
      requestId: 'req-guard-foreign',
      repositoryPath: path1,
      displayName: 'g.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add g',
    })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    const guardHead = guarded.refs.get(branchName)!;
    const guardEff = guarded.effects.findByKey('alice', 'conn-1', 'batch-guard', 'put_artifact', 'req-guard-foreign')!;
    guarded.branches.markDrifted('conn-1', {
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      observedHeadSha: guardHead,
    });
    await guarded.service.recheckEffect(alice, 'conn-1', guardEff.id);
    expect(guarded.branches.get('conn-1')).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
    });

    // Mismatched observedHeadSha on EXTERNAL_COMMITS_DETECTED must remain drifted
    const mismatch = createFixture();
    await mismatch.service.ensureBranch(alice, 'conn-1');
    let failMisBlob = true;
    mismatch.hooks.onGetBlob = () => {
      if (failMisBlob) {
        failMisBlob = false;
        return new Response('err', { status: 502 });
      }
      return undefined;
    };
    await expect(mismatch.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-mis',
      namespace: 'attachments',
      requestId: 'req-guard-mismatch',
      repositoryPath: path1,
      displayName: 'm.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add m',
    })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    const misEff = mismatch.effects.findByKey('alice', 'conn-1', 'batch-mis', 'put_artifact', 'req-guard-mismatch')!;
    const otherObserved = fakeSha('some-other-head');
    mismatch.branches.markDrifted('conn-1', {
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: otherObserved,
    });
    await mismatch.service.recheckEffect(alice, 'conn-1', misEff.id);
    expect(mismatch.branches.get('conn-1')).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: otherObserved,
    });
  });

  it('PR #109 Thread 1: rejects branches containing .github/workflows or non-orphan ancestry on adoption and drift acknowledgement', async () => {
    // 1. Adoption rejects a branch with a valid manifest alongside .github/workflows/ci.yml
    const wf = createFixture();
    const wfSha = wf.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: wf.validManifestText(),
      '.github/workflows/ci.yml': 'on: push\njobs: {}',
    });
    const adoptedWf = await wf.service.ensureBranch(alice, 'conn-1');
    expect(adoptedWf).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      observedHeadSha: wfSha,
      lastFactoryCommitSha: null,
    });

    // 2. Adoption rejects non-orphan history whose root contains source files (even if HEAD stripped them)
    const nonOrphan = createFixture();
    const mainRoot = nonOrphan.seedBranch('main', { 'README.md': '# app', '.github/workflows/ci.yml': 'on: push' });
    const strippedHead = nonOrphan.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: nonOrphan.validManifestText(),
    }, [mainRoot]);
    const adoptedNonOrphan = await nonOrphan.service.ensureBranch(alice, 'conn-1');
    expect(adoptedNonOrphan).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      observedHeadSha: strippedHead,
      lastFactoryCommitSha: null,
    });

    // 3. acknowledgeDrift rejects a drifted commit containing .github/workflows/ci.yml
    const ackWf = createFixture();
    const ready = await ackWf.service.ensureBranch(alice, 'conn-1');
    const c0 = ready.lastFactoryCommitSha!;
    const badExt = ackWf.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: ackWf.validManifestText(),
      '.github/workflows/evil.yml': 'on: push',
    }, [c0]);
    ackWf.branches.markDrifted('conn-1', {
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: badExt,
    });
    await expect(ackWf.service.acknowledgeDrift(alice, 'conn-1')).rejects.toMatchObject({
      code: 'ARTIFACT_BRANCH_DRIFTED',
    });
    expect(ackWf.branches.get('conn-1')).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      lastFactoryCommitSha: c0,
      observedHeadSha: badExt,
    });
  });

  it('PR #109 Thread 2: reconciles original init_branch effect on Recheck and reuses it on Initialize', async () => {
    // Case A: uncertain POST /git/refs that actually landed -> Recheck confirms original init_branch effect
    const landed = createFixture();
    let createdRefSha: string | null = null;
    landed.hooks.onPostRef = (body) => {
      createdRefSha = String(body['sha']);
      landed.refs.set(branchName, createdRefSha);
      return new Response('gateway timeout', { status: 504 });
    };
    const uncertainStatus = await landed.service.ensureBranch(alice, 'conn-1');
    expect(uncertainStatus).toMatchObject({ state: 'needs_recovery', reasonCode: 'PROVISIONING_UNCERTAIN' });
    const unsettledBefore = landed.effects.listUnsettled('conn-1', 'init_branch');
    expect(unsettledBefore).toHaveLength(1);
    const originalInitId = unsettledBefore[0]!.id;
    landed.hooks.onPostRef = undefined;

    const rechecked = await landed.service.inspectBranch(alice, 'conn-1');
    expect(rechecked).toMatchObject({ state: 'ready', lastFactoryCommitSha: createdRefSha });
    expect(landed.effects.get(originalInitId)).toMatchObject({
      state: 'confirmed',
      commitSha: createdRefSha,
    });
    expect(landed.effects.listUnsettled('conn-1', 'init_branch')).toHaveLength(0);

    // Case B: uncertain POST /git/refs that did NOT land -> Recheck releases original effect without writing,
    // and Initialize reuses that exact init_branch effect rather than creating a fresh one.
    const missed = createFixture();
    missed.hooks.onPostRef = () => new Response('gateway timeout', { status: 504 });
    expect(await missed.service.ensureBranch(alice, 'conn-1')).toMatchObject({
      state: 'needs_recovery',
      reasonCode: 'PROVISIONING_UNCERTAIN',
    });
    const [missedInit] = missed.effects.listUnsettled('conn-1', 'init_branch');
    expect(missedInit).toBeDefined();
    missed.hooks.onPostRef = undefined;

    const postsBeforeRecheck = missed.requests.filter((r) => r.method === 'POST').length;
    const afterRecheck = await missed.service.inspectBranch(alice, 'conn-1');
    expect(afterRecheck).toMatchObject({ state: 'pending', reasonCode: null });
    expect(missed.requests.filter((r) => r.method === 'POST')).toHaveLength(postsBeforeRecheck);
    expect(missed.effects.get(missedInit!.id)).toMatchObject({ state: 'reserved', attempts: 1 });

    const afterInit = await missed.service.ensureBranch(alice, 'conn-1', { allowReinitAfterDelete: true });
    expect(afterInit.state).toBe('ready');
    expect(missed.effects.get(missedInit!.id)).toMatchObject({ state: 'confirmed', attempts: 2 });
    const allInits = missed.db.prepare("SELECT id FROM artifact_effects WHERE connection_id='conn-1' AND operation='init_branch'").all();
    expect(allInits).toHaveLength(1);
  });

  it('PR #109 Thread 4: blocks new putArtifact writes while a prior ref write is unsettled (including after restart) and reconciles first', async () => {
    const f = createFixture();
    await f.service.ensureBranch(alice, 'conn-1');

    // First upload times out on PATCH /git/refs without landing on GitHub -> effect stays uncertain
    f.hooks.onPatchRef = () => new Response('timeout', { status: 504 });
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-race',
      namespace: 'attachments',
      requestId: 'req-1',
      repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
      displayName: 'first.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'First',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    const firstEff = f.effects.findByKey('alice', 'conn-1', 'batch-race', 'put_artifact', 'req-1')!;
    expect(firstEff.state).toBe('uncertain');
    f.hooks.onPatchRef = undefined;

    // Simulate restart recovery and verify a second upload is BLOCKED instead of racing a sibling commit
    f.effects.recoverInterrupted();
    const patchesBefore = f.requests.filter((r) => r.method === 'PATCH').length;
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-race',
      namespace: 'attachments',
      requestId: 'req-2',
      repositoryPath: 'attachments/22222222-2222-2222-2222-222222222222.png',
      displayName: 'second.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Second',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY', existingId: firstEff.id });
    expect(f.requests.filter((r) => r.method === 'PATCH')).toHaveLength(patchesBefore);

    // If the prior write actually landed on GitHub, the next upload reconciles it first and chains cleanly on its commit
    const landed = createFixture();
    await landed.service.ensureBranch(alice, 'conn-1');
    let firstCommitSha = '';
    landed.hooks.onPatchRef = (branch, body) => {
      firstCommitSha = String(body['sha']);
      landed.refs.set(branch, firstCommitSha);
      return new Response('timeout', { status: 504 });
    };
    await expect(landed.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-chain',
      namespace: 'attachments',
      requestId: 'req-1',
      repositoryPath: 'attachments/33333333-3333-3333-3333-333333333333.png',
      displayName: 'first.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'First',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    landed.hooks.onPatchRef = undefined;

    const second = await landed.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-chain',
      namespace: 'attachments',
      requestId: 'req-2',
      repositoryPath: 'attachments/44444444-4444-4444-4444-444444444444.png',
      displayName: 'second.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Second',
    });
    expect(second.effect.state).toBe('confirmed');
    const firstReconciled = landed.effects.findByKey('alice', 'conn-1', 'batch-chain', 'put_artifact', 'req-1')!;
    expect(firstReconciled).toMatchObject({ state: 'confirmed', commitSha: firstCommitSha });
    const secondCommit = landed.commits.get(second.effect.commitSha!)!;
    expect(secondCommit.parents).toEqual([firstCommitSha]);
  });

  it('PR #109 Thread 7: Initialize on unavailable branch compares remote head against lastFactoryCommitSha and preserves drift', async () => {
    const f = createFixture();
    const ready = await f.service.ensureBranch(alice, 'conn-1');
    const c0 = ready.lastFactoryCommitSha!;

    // Permissions temporarily blocked -> branch marked unavailable (retaining lastFactoryCommitSha = c0)
    f.branches.markUnavailable('conn-1', 'MISSING_WRITE_PERMISSION');
    // External commit lands on GitHub with valid manifest
    const c1 = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f.validManifestText(),
      'attachments/ext.png': samplePng,
    }, [c0]);

    const afterInit = await f.service.ensureBranch(alice, 'conn-1', { allowReinitAfterDelete: true });
    expect(afterInit).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: c0,
      observedHeadSha: c1,
    });
  });

  it('PR #109 Thread 10: rejects rewound ancestor head atomically via GraphQL updateRefs beforeOid instead of restoring commits', async () => {
    const f = createFixture();
    const ready = await f.service.ensureBranch(alice, 'conn-1');
    const c0 = ready.lastFactoryCommitSha!;
    const first = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-rewind',
      namespace: 'attachments',
      requestId: 'req-1',
      repositoryPath: 'attachments/11111111-1111-4111-8111-111111111111.png',
      displayName: 'first.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'First',
    });
    const c1 = first.effect.commitSha!;
    expect(f.refs.get(branchName)).toBe(c1);

    // Externally rewind remote branch back to ancestor c0.
    // A naive REST PATCH with force: false would fast-forward c0 -> c2 and silently restore c1.
    // GraphQL updateRefs with beforeOid: c1 atomically rejects and marks branch drifted.
    f.refs.set(branchName, c0);
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-rewind',
      namespace: 'attachments',
      requestId: 'req-2',
      repositoryPath: 'attachments/22222222-2222-4222-8222-222222222222.png',
      displayName: 'second.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Second',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });

    expect(f.refs.get(branchName)).toBe(c0);
    expect(f.branches.get('conn-1')).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: c1,
      observedHeadSha: c0,
    });
  });

  it('PR #109 Thread 11: marks pre-ref-update 5xx/timeout during blob/tree/commit creation as failed (recoverable, non-blocking)', async () => {
    const f = createFixture();
    await f.service.ensureBranch(alice, 'conn-1');

    // Timeout/500 during POST /git/commits BEFORE updateRefs is dispatched.
    f.hooks.onPostCommit = () => new Response('gateway timeout', { status: 504 });
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-pre-ref',
      namespace: 'attachments',
      requestId: 'req-commit-504',
      repositoryPath: 'attachments/33333333-3333-4333-8333-333333333333.png',
      displayName: 'pre.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Pre',
    })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    f.hooks.onPostCommit = undefined;

    const failed = f.effects.findByKey('alice', 'conn-1', 'batch-pre-ref', 'put_artifact', 'req-commit-504')!;
    expect(failed.state).toBe('failed');
    expect(f.effects.listUnsettled('conn-1')).toHaveLength(0);

    // Recheck releases it via path_absent -> retryable, and a different upload is NOT blocked.
    await expect(f.service.recheckEffect(alice, 'conn-1', failed.id))
      .rejects.toMatchObject({ code: 'ATTACHMENT_RETRYABLE', existingId: failed.id });
    const retried = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-pre-ref',
      namespace: 'attachments',
      requestId: 'req-commit-504',
      repositoryPath: 'attachments/33333333-3333-4333-8333-333333333333.png',
      displayName: 'pre.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Pre',
    });
    expect(retried.effect.state).toBe('confirmed');
  });

  it('PR #109 Threads 2 & 5: retains branch-level recovery barrier after cancelling uncertain upload or composer batch until Recheck', async () => {
    // Thread 2: abandonEffect on an uncertain ref update persists needs_recovery across restarts until inspectBranch reconciles.
    const f = createFixture();
    await f.service.ensureBranch(alice, 'conn-1');
    f.hooks.onPatchRef = () => new Response('timeout', { status: 504 });
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-cancel',
      namespace: 'attachments',
      requestId: 'req-cancel-unc',
      repositoryPath: 'attachments/44444444-4444-4444-8444-444444444444.png',
      displayName: 'u.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Unc',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    f.hooks.onPatchRef = undefined;
    const unc = f.effects.findByKey('alice', 'conn-1', 'batch-cancel', 'put_artifact', 'req-cancel-unc')!;

    await f.service.abandonEffect(alice, 'conn-1', unc.id);
    expect(f.effects.get(unc.id)?.state).toBe('abandoned');
    expect(f.branches.get('conn-1')).toMatchObject({ state: 'needs_recovery', reasonCode: 'PROVISIONING_UNCERTAIN' });

    // Even after restart, next upload is blocked until explicit inspectBranch (Recheck) reconciles!
    f.branches.recoverInterrupted();
    f.effects.recoverInterrupted();
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-next',
      namespace: 'attachments',
      requestId: 'req-next',
      repositoryPath: 'attachments/55555555-5555-4555-8555-555555555555.png',
      displayName: 'n.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Next',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' });

    expect(await f.service.inspectBranch(alice, 'conn-1')).toMatchObject({ state: 'ready', reasonCode: null });
    const afterRecheck = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-next',
      namespace: 'attachments',
      requestId: 'req-next',
      repositoryPath: 'attachments/55555555-5555-4555-8555-555555555555.png',
      displayName: 'n.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Next',
    });
    expect(afterRecheck.effect.state).toBe('confirmed');

    // Thread 5: abandonAttachmentBatch with an uncertain upload marks effect abandoned + sets barrier, recoverable via inspectBranch.
    const f2 = createFixture();
    await f2.service.ensureBranch(alice, 'conn-1');
    f2.hooks.onPatchRef = () => new Response('timeout', { status: 504 });
    await expect(f2.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-abandon',
      namespace: 'attachments',
      requestId: 'req-ab',
      repositoryPath: 'attachments/66666666-6666-4666-8666-666666666666.png',
      displayName: 'a.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Ab',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    f2.hooks.onPatchRef = undefined;

    await f2.service.abandonAttachmentBatch(alice, 'conn-1', 'batch-abandon');
    expect(f2.effects.getAttachmentBatch('alice', 'conn-1', 'batch-abandon')?.state).toBe('abandoned');
    expect(f2.effects.listUnsettled('conn-1')).toHaveLength(0);
    expect(f2.branches.get('conn-1')).toMatchObject({ state: 'needs_recovery', reasonCode: 'PROVISIONING_UNCERTAIN' });
    await expect(f2.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-fresh',
      namespace: 'attachments',
      requestId: 'req-fresh',
      repositoryPath: 'attachments/77777777-7777-4777-8777-777777777777.png',
      displayName: 'f.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Fresh',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' });
    expect(await f2.service.inspectBranch(alice, 'conn-1')).toMatchObject({ state: 'ready', reasonCode: null });
  });

  it('scopes reconcilePriorUnsettled by namespace: uncertain workers/ never blocks attachments/ and auto-abandons on subsequent workers/ write', async () => {
    const f = createFixture();
    await f.service.ensureBranch(alice, 'conn-1');

    // Insert a stale uncertain workers/r1/meta-1.json effect (e.g., timed-out PATCH that never landed)
    const workerMeta1 = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 1, runnerId: 'r1' }), 'utf8');
    const staleWorker = f.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'runner:r1',
      namespace: 'workers',
      operation: 'put_artifact',
      requestId: 'runner-meta:r1:1',
      repositoryPath: 'workers/r1/meta-1.json',
      branchName,
      displayName: 'meta-1.json',
      mimeType: 'application/json',
      sizeBytes: workerMeta1.length,
      contentDigest: sha256(workerMeta1),
      host: 'github.com',
    });
    f.effects.begin(staleWorker.id, branchName);
    f.effects.uncertain(staleWorker.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: f.clock.now,
    });

    // Attachment upload must succeed without ARTIFACT_BRANCH_NEEDS_RECOVERY!
    const attachmentRes = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-isolated',
      namespace: 'attachments',
      requestId: 'att-1',
      repositoryPath: 'attachments/11111111-1111-4111-8111-111111111111.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Upload attachment',
    });
    expect(attachmentRes.effect.state).toBe('confirmed');
    // Stale worker effect is untouched by attachment write
    expect(f.effects.get(staleWorker.id)?.state).toBe('uncertain');

    // Next workers/ write reconciles prior workers/ effects, auto-abandons stale uncertain one, and commits cleanly
    const workerMeta2 = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 2, runnerId: 'r1' }), 'utf8');
    const meta2Res = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:r1',
      namespace: 'workers',
      requestId: 'runner-meta:r1:2',
      repositoryPath: 'workers/r1/meta-2.json',
      displayName: 'meta-2.json',
      mimeType: 'application/json',
      bytes: workerMeta2,
      commitMessage: 'chore(byoc): record runner metadata rev 2',
    });
    expect(meta2Res.effect.state).toBe('confirmed');
    expect(f.effects.get(staleWorker.id)?.state).toBe('abandoned');

    // Conflicting uncertain workers/ effect (candidate blob SHA mismatch) is also auto-abandoned on next workers/ write
    const workerMeta3 = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 3, runnerId: 'r1' }), 'utf8');
    const conflictingWorker = f.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'runner:r1',
      namespace: 'workers',
      operation: 'put_artifact',
      requestId: 'runner-meta:r1:3',
      repositoryPath: 'workers/r1/meta-2.json',
      branchName,
      displayName: 'meta-2.json',
      mimeType: 'application/json',
      sizeBytes: workerMeta3.length,
      contentDigest: sha256(workerMeta3),
      host: 'github.com',
    });
    f.effects.begin(conflictingWorker.id, branchName);
    f.effects.recordCandidate(conflictingWorker.id, fakeSha('mismatched-blob'), meta2Res.effect.commitSha!);
    f.effects.uncertain(conflictingWorker.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: f.clock.now,
    });

    const workerMeta4 = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 4, runnerId: 'r1' }), 'utf8');
    const meta4Res = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:r1',
      namespace: 'workers',
      requestId: 'runner-meta:r1:4',
      repositoryPath: 'workers/r1/meta-4.json',
      displayName: 'meta-4.json',
      mimeType: 'application/json',
      bytes: workerMeta4,
      commitMessage: 'chore(byoc): record runner metadata rev 4',
    });
    expect(meta4Res.effect.state).toBe('confirmed');
    expect(f.effects.get(conflictingWorker.id)?.state).toBe('abandoned');

    // Prior uncertain workers/ effect that actually landed on GitHub is confirmed (not abandoned) on next workers/ write
    const workerMeta5 = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 5, runnerId: 'r1' }), 'utf8');
    f.hooks.onPatchRef = (b, body) => {
      f.refs.set(b, String(body['sha']));
      return new Response('timeout', { status: 504 });
    };
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:r1',
      namespace: 'workers',
      requestId: 'runner-meta:r1:5',
      repositoryPath: 'workers/r1/meta-5.json',
      displayName: 'meta-5.json',
      mimeType: 'application/json',
      bytes: workerMeta5,
      commitMessage: 'rev 5',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    f.hooks.onPatchRef = undefined;
    const landedWorker = f.effects.findByKey('alice', 'conn-1', 'runner:r1', 'put_artifact', 'runner-meta:r1:5')!;
    expect(landedWorker.state).toBe('uncertain');

    // Transient provider error while reconciling prior workers/ effect propagates (does not silently abandon)
    f.hooks.onRepo = () => new Response('down', { status: 502 });
    const workerMeta6 = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 6, runnerId: 'r1' }), 'utf8');
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:r1',
      namespace: 'workers',
      requestId: 'runner-meta:r1:6',
      repositoryPath: 'workers/r1/meta-6.json',
      displayName: 'meta-6.json',
      mimeType: 'application/json',
      bytes: workerMeta6,
      commitMessage: 'rev 6',
    })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    f.hooks.onRepo = undefined;

    // Once GitHub recovers, rev 6 reconciles & confirms rev 5 and commits rev 6 cleanly
    const meta6Res = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:r1',
      namespace: 'workers',
      requestId: 'runner-meta:r1:6',
      repositoryPath: 'workers/r1/meta-6.json',
      displayName: 'meta-6.json',
      mimeType: 'application/json',
      bytes: workerMeta6,
      commitMessage: 'rev 6',
    });
    expect(meta6Res.effect.state).toBe('confirmed');
    expect(f.effects.get(landedWorker.id)?.state).toBe('confirmed');

    // Non-workers / non-attachments namespace ('jobs') preserves existing reconciliation behavior
    const uncJob = f.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'job-scope',
      namespace: 'jobs',
      operation: 'put_artifact',
      requestId: 'job-unc-1',
      repositoryPath: 'jobs/stale.yaml',
      branchName,
      displayName: 'stale.yaml',
      mimeType: 'application/x-yaml',
      sizeBytes: 10,
      contentDigest: sha256(Buffer.from('stale: 1\n\n')),
      host: 'github.com',
    });
    f.effects.begin(uncJob.id, branchName);
    f.effects.uncertain(uncJob.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: f.clock.now,
    });
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'job-scope',
      namespace: 'jobs',
      requestId: 'job-next-2',
      repositoryPath: 'jobs/next.yaml',
      displayName: 'next.yaml',
      mimeType: 'application/x-yaml',
      bytes: Buffer.from('next: 2\n'),
      commitMessage: 'Next job',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY', existingId: uncJob.id });
  });

  it('acknowledgeDrift succeeds even when an uncertain workers/ effect exists on the connection', async () => {
    const f = createFixture();
    const ready = await f.service.ensureBranch(alice, 'conn-1');
    const c0 = ready.lastFactoryCommitSha!;

    // Insert a stale uncertain workers/ effect on the same connection
    const workerMeta = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 1, runnerId: 'r1' }), 'utf8');
    const staleWorker = f.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'runner:r1',
      namespace: 'workers',
      operation: 'put_artifact',
      requestId: 'runner-meta:r1:1',
      repositoryPath: 'workers/r1/meta-1.json',
      branchName,
      displayName: 'meta-1.json',
      mimeType: 'application/json',
      sizeBytes: workerMeta.length,
      contentDigest: sha256(workerMeta),
      host: 'github.com',
    });
    f.effects.begin(staleWorker.id, branchName);
    f.effects.uncertain(staleWorker.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: f.clock.now,
    });

    // External commit with valid manifest causes EXTERNAL_COMMITS_DETECTED drift
    const externalHead = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f.validManifestText(),
      'attachments/ext-note.txt': 'external note\n',
    }, [c0]);
    f.branches.markDrifted('conn-1', {
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: externalHead,
    });

    // acknowledgeDrift must NOT deadlock on the uncertain workers/ effect
    const acked = await f.service.acknowledgeDrift(alice, 'conn-1');
    expect(acked).toMatchObject({
      state: 'ready',
      reasonCode: null,
      lastFactoryCommitSha: externalHead,
      observedHeadSha: externalHead,
    });
    expect(f.effects.get(staleWorker.id)?.state).toBe('uncertain');
  });

  it('reconciles landed uncertain workers/ commits before attachments/ and jobs/ writes without drifting, and never blocks them on conflicting workers/', async () => {
    // Case A: landed workers/ commit reconciled before an attachments/ write
    const fAtt = createFixture();
    await fAtt.service.ensureBranch(alice, 'conn-1');
    const workerBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 1, runnerId: 'r1' }), 'utf8');
    let landedWorkerShaA = '';
    fAtt.hooks.onPatchRef = (b, body) => {
      landedWorkerShaA = String(body['sha']);
      fAtt.refs.set(b, landedWorkerShaA);
      return new Response('timeout', { status: 504 });
    };
    await expect(fAtt.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:r1',
      namespace: 'workers',
      requestId: 'runner-meta:r1:1',
      repositoryPath: 'workers/r1/meta-1.json',
      displayName: 'meta-1.json',
      mimeType: 'application/json',
      bytes: workerBytes,
      commitMessage: 'rev 1',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    fAtt.hooks.onPatchRef = undefined;

    const landedWorkerEffA = fAtt.effects.findByKey('alice', 'conn-1', 'runner:r1', 'put_artifact', 'runner-meta:r1:1')!;
    expect(landedWorkerEffA.state).toBe('uncertain');
    expect(fAtt.branches.get('conn-1')?.lastFactoryCommitSha).not.toBe(landedWorkerShaA);

    const attRes = await fAtt.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-after-worker',
      namespace: 'attachments',
      requestId: 'att-after-worker-1',
      repositoryPath: 'attachments/11111111-1111-4111-8111-111111111111.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Upload after landed worker',
    });
    expect(attRes.effect.state).toBe('confirmed');
    expect(fAtt.effects.get(landedWorkerEffA.id)?.state).toBe('confirmed');
    expect(fAtt.branches.get('conn-1')).toMatchObject({
      state: 'ready',
      reasonCode: null,
      lastFactoryCommitSha: attRes.effect.commitSha,
    });
    // Attachment commit parent must be the reconciled worker commit SHA
    expect(fAtt.commits.get(attRes.effect.commitSha!)?.parents).toEqual([landedWorkerShaA]);

    // Conflicting uncertain workers/ effect does not block attachments/ write
    const conflictWorker = fAtt.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'runner:r1',
      namespace: 'workers',
      operation: 'put_artifact',
      requestId: 'runner-meta:r1:conflict',
      repositoryPath: 'workers/r1/meta-1.json',
      branchName,
      displayName: 'meta-1.json',
      mimeType: 'application/json',
      sizeBytes: workerBytes.length,
      contentDigest: sha256(workerBytes),
      host: 'github.com',
    });
    fAtt.effects.begin(conflictWorker.id, branchName);
    fAtt.effects.recordCandidate(conflictWorker.id, fakeSha('bad-worker-blob'), attRes.effect.commitSha!);
    fAtt.effects.uncertain(conflictWorker.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: fAtt.clock.now,
    });
    const attAfterConflict = await fAtt.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-after-worker',
      namespace: 'attachments',
      requestId: 'att-after-worker-2',
      repositoryPath: 'attachments/22222222-2222-4222-8222-222222222222.png',
      displayName: 'shot2.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Upload despite conflicting worker',
    });
    expect(attAfterConflict.effect.state).toBe('confirmed');
    expect(fAtt.effects.get(conflictWorker.id)?.state).toBe('uncertain');

    // Case B: landed workers/ commit reconciled before a jobs/ write (and unlanded worker does not block jobs/)
    const fJobs = createFixture();
    await fJobs.service.ensureBranch(alice, 'conn-1');
    let landedWorkerShaB = '';
    fJobs.hooks.onPatchRef = (b, body) => {
      landedWorkerShaB = String(body['sha']);
      fJobs.refs.set(b, landedWorkerShaB);
      return new Response('timeout', { status: 504 });
    };
    await expect(fJobs.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:r1',
      namespace: 'workers',
      requestId: 'runner-meta:r1:1',
      repositoryPath: 'workers/r1/meta-1.json',
      displayName: 'meta-1.json',
      mimeType: 'application/json',
      bytes: workerBytes,
      commitMessage: 'rev 1',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    fJobs.hooks.onPatchRef = undefined;

    const landedWorkerEffB = fJobs.effects.findByKey('alice', 'conn-1', 'runner:r1', 'put_artifact', 'runner-meta:r1:1')!;
    const jobRes = await fJobs.service.putArtifact(alice, 'conn-1', {
      scopeId: 'job-after-worker',
      namespace: 'jobs',
      requestId: 'job-after-worker-1',
      repositoryPath: 'jobs/nightly.yaml',
      displayName: 'nightly.yaml',
      mimeType: 'application/x-yaml',
      bytes: Buffer.from('schedule: nightly\n'),
      commitMessage: 'Add job after landed worker',
    });
    expect(jobRes.effect.state).toBe('confirmed');
    expect(fJobs.effects.get(landedWorkerEffB.id)?.state).toBe('confirmed');
    expect(fJobs.branches.get('conn-1')).toMatchObject({
      state: 'ready',
      reasonCode: null,
      lastFactoryCommitSha: jobRes.effect.commitSha,
    });
    expect(fJobs.commits.get(jobRes.effect.commitSha!)?.parents).toEqual([landedWorkerShaB]);
  });

  it('enforces immutable existing-path digest check for workers/: rejects different bytes with ATTACHMENT_CONFLICT and confirms identical bytes idempotently', async () => {
    const f = createFixture();
    const firstBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 1, runnerId: 'r1', name: 'Original' }), 'utf8');
    const firstRes = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:r1',
      namespace: 'workers',
      requestId: 'runner-meta:r1:1',
      repositoryPath: 'workers/r1/meta-1.json',
      displayName: 'meta-1.json',
      mimeType: 'application/json',
      bytes: firstBytes,
      commitMessage: 'chore(byoc): record runner metadata rev 1',
    });
    expect(firstRes.effect.state).toBe('confirmed');
    const headBefore = f.refs.get(branchName)!;
    const originalBlobSha = firstRes.effect.blobSha!;

    // Different bytes at the same workers/ path (e.g. after restoring an older SQLite backup) -> fails effect & throws ATTACHMENT_CONFLICT without overwriting!
    const differentBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 1, runnerId: 'r1', name: 'Diverged' }), 'utf8');
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:r1',
      namespace: 'workers',
      requestId: 'runner-meta:r1:1-after-restore',
      repositoryPath: 'workers/r1/meta-1.json',
      displayName: 'meta-1.json',
      mimeType: 'application/json',
      bytes: differentBytes,
      commitMessage: 'chore(byoc): record runner metadata rev 1',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });

    const failedEff = f.effects.findByKey('alice', 'conn-1', 'runner:r1', 'put_artifact', 'runner-meta:r1:1-after-restore')!;
    expect(failedEff.state).toBe('failed');
    expect(f.refs.get(branchName)).toBe(headBefore);
    expect(await f.service.readArtifactBlob(alice, 'conn-1', firstRes.effect)).toEqual(firstBytes);

    // Non-file collision (directory at workers/r1/meta-1.json) -> fails effect & throws ATTACHMENT_CONFLICT
    f.hooks.onGetContent = (p) => (p === 'workers/r1/meta-1.json'
      ? Response.json({ type: 'dir', sha: fakeSha('dir') })
      : undefined);
    await expect(f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:r1',
      namespace: 'workers',
      requestId: 'runner-meta:r1:1-dir',
      repositoryPath: 'workers/r1/meta-1.json',
      displayName: 'meta-1.json',
      mimeType: 'application/json',
      bytes: firstBytes,
      commitMessage: 'rev 1 dir collision',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
    expect(f.effects.findByKey('alice', 'conn-1', 'runner:r1', 'put_artifact', 'runner-meta:r1:1-dir')?.state).toBe('failed');
    f.hooks.onGetContent = undefined;

    // Identical bytes at the same workers/ path with a fresh requestId -> confirms idempotently with existing blobSha & baseCommitSha (no new commit)
    const idempotentRes = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:r1',
      namespace: 'workers',
      requestId: 'runner-meta:r1:1-same-bytes',
      repositoryPath: 'workers/r1/meta-1.json',
      displayName: 'meta-1.json',
      mimeType: 'application/json',
      bytes: firstBytes,
      commitMessage: 'chore(byoc): record runner metadata rev 1',
    });
    expect(idempotentRes.effect).toMatchObject({
      state: 'confirmed',
      blobSha: originalBlobSha,
      commitSha: headBefore,
    });
    expect(f.refs.get(branchName)).toBe(headBefore);
  });

  it('PR #112 r4884890606: scopes worker auto-abandonment strictly to older snapshots of the SAME runner', async () => {
    const f = createFixture();
    await f.service.ensureBranch(alice, 'conn-1');

    // Seed an uncertain snapshot for runner-a (rev 3) that never landed on GitHub
    const runnerABytes = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 3, runnerId: 'runner-a' }), 'utf8');
    const runnerAEffect = f.effects.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'runner:runner-a',
      namespace: 'workers',
      operation: 'put_artifact',
      requestId: 'runner-meta:runner-a:3',
      repositoryPath: 'workers/runner-a/meta-3.json',
      branchName,
      displayName: 'meta-3.json',
      mimeType: 'application/json',
      sizeBytes: runnerABytes.length,
      contentDigest: sha256(runnerABytes),
      host: 'github.com',
    });
    f.effects.begin(runnerAEffect.id, branchName);
    f.effects.uncertain(runnerAEffect.id, {
      kind: 'provider_unavailable',
      providerRef: branchName,
      path: null,
      blobSha: null,
      commitSha: null,
      observedAt: f.clock.now,
    });

    // Runner B publishes its own meta-1.json -> succeeds cleanly AND must NOT abandon runner A's effect!
    const runnerBBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 1, runnerId: 'runner-b' }), 'utf8');
    const runnerBRes = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:runner-b',
      namespace: 'workers',
      requestId: 'runner-meta:runner-b:1',
      repositoryPath: 'workers/runner-b/meta-1.json',
      displayName: 'meta-1.json',
      mimeType: 'application/json',
      bytes: runnerBBytes,
      commitMessage: 'chore(byoc): record runner metadata rev 1',
    });
    expect(runnerBRes.effect.state).toBe('confirmed');
    expect(f.effects.get(runnerAEffect.id)?.state).toBe('uncertain');

    // Runner A retries its own rev 3 with the exact same requestId -> recovers via path absence and confirms cleanly!
    const runnerARetry = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'runner:runner-a',
      namespace: 'workers',
      requestId: 'runner-meta:runner-a:3',
      repositoryPath: 'workers/runner-a/meta-3.json',
      displayName: 'meta-3.json',
      mimeType: 'application/json',
      bytes: runnerABytes,
      commitMessage: 'chore(byoc): record runner metadata rev 3',
    });
    expect(runnerARetry.effect).toMatchObject({
      id: runnerAEffect.id,
      state: 'confirmed',
      attempts: 2,
    });
    expect(f.commits.get(runnerARetry.effect.commitSha!)?.parents).toEqual([runnerBRes.effect.commitSha]);
  });

  it('PR #112 r4884890540: recovers failed and non-landed uncertain workers/ effects on retry via evidence-based absence verification', async () => {
    // Case A: transient blob creation 502 -> effect becomes 'failed' -> same requestId retry releases & confirms
    const fFailed = createFixture();
    await fFailed.service.ensureBranch(alice, 'conn-1');
    const bytesA = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 1, runnerId: 'r1', state: 'unpaired' }), 'utf8');
    const inputA = {
      scopeId: 'runner:r1',
      namespace: 'workers' as const,
      requestId: 'runner-meta:r1:1',
      repositoryPath: 'workers/r1/meta-1.json',
      displayName: 'meta-1.json',
      mimeType: 'application/json',
      bytes: bytesA,
      commitMessage: 'chore(byoc): record runner metadata rev 1',
    };

    fFailed.hooks.onPostBlob = () => new Response('bad gateway', { status: 502 });
    await expect(fFailed.service.putArtifact(alice, 'conn-1', inputA))
      .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    fFailed.hooks.onPostBlob = undefined;

    const failedEff = fFailed.effects.findByKey('alice', 'conn-1', 'runner:r1', 'put_artifact', 'runner-meta:r1:1')!;
    expect(failedEff.state).toBe('failed');
    expect(failedEff.attempts).toBe(1);

    const recoveredA = await fFailed.service.putArtifact(alice, 'conn-1', inputA);
    expect(recoveredA.effect).toMatchObject({
      id: failedEff.id,
      state: 'confirmed',
      attempts: 2,
    });
    expect(await fFailed.service.readArtifactBlob(alice, 'conn-1', recoveredA.effect)).toEqual(bytesA);

    // Exhausted retry budget (3 failed attempts) refuses a 4th write with ATTACHMENT_CONFLICT
    const fExhausted = createFixture();
    await fExhausted.service.ensureBranch(alice, 'conn-1');
    fExhausted.hooks.onPostBlob = () => new Response('bad gateway', { status: 502 });
    for (let i = 0; i < 3; i += 1) {
      await expect(fExhausted.service.putArtifact(alice, 'conn-1', inputA))
        .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    }
    fExhausted.hooks.onPostBlob = undefined;
    await expect(fExhausted.service.putArtifact(alice, 'conn-1', inputA))
      .rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });

    // Case B: uncertain CAS updateRefs timeout that never landed -> same requestId retry verifies path absence, releases & confirms
    const fUncertain = createFixture();
    await fUncertain.service.ensureBranch(alice, 'conn-1');
    fUncertain.hooks.onPatchRef = () => new Response('gateway timeout', { status: 504 });
    await expect(fUncertain.service.putArtifact(alice, 'conn-1', inputA))
      .rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    fUncertain.hooks.onPatchRef = undefined;

    const uncEff = fUncertain.effects.findByKey('alice', 'conn-1', 'runner:r1', 'put_artifact', 'runner-meta:r1:1')!;
    expect(uncEff.state).toBe('uncertain');
    expect(uncEff.attempts).toBe(1);

    const recoveredB = await fUncertain.service.putArtifact(alice, 'conn-1', inputA);
    expect(recoveredB.effect).toMatchObject({
      id: uncEff.id,
      state: 'confirmed',
      attempts: 2,
    });
    expect(await fUncertain.service.readArtifactBlob(alice, 'conn-1', recoveredB.effect)).toEqual(bytesA);

    // Case C: uncertain CAS updateRefs timeout that ACTUALLY landed -> same requestId retry confirms without creating a duplicate commit
    const fLanded = createFixture();
    await fLanded.service.ensureBranch(alice, 'conn-1');
    let landedSha = '';
    fLanded.hooks.onPatchRef = (b, body) => {
      landedSha = String(body['sha']);
      fLanded.refs.set(b, landedSha);
      return new Response('gateway timeout', { status: 504 });
    };
    await expect(fLanded.service.putArtifact(alice, 'conn-1', inputA))
      .rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    fLanded.hooks.onPatchRef = undefined;

    const recoveredC = await fLanded.service.putArtifact(alice, 'conn-1', inputA);
    expect(recoveredC.effect).toMatchObject({
      state: 'confirmed',
      commitSha: landedSha,
      attempts: 1,
    });
    expect(fLanded.refs.get(branchName)).toBe(landedSha);

    // Exhausted uncertain retry budget (3 uncertain attempts) throws ATTACHMENT_UNCERTAIN without a 4th write
    const fUncExhausted = createFixture();
    await fUncExhausted.service.ensureBranch(alice, 'conn-1');
    fUncExhausted.hooks.onPatchRef = () => new Response('gateway timeout', { status: 504 });
    for (let i = 0; i < 3; i += 1) {
      await expect(fUncExhausted.service.putArtifact(alice, 'conn-1', inputA))
        .rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
    }
    fUncExhausted.hooks.onPatchRef = undefined;
    await expect(fUncExhausted.service.putArtifact(alice, 'conn-1', inputA))
      .rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
  });
});
