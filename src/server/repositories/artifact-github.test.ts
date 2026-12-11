import { createHash } from 'node:crypto';
import SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ARTIFACT_MANIFEST_PATH,
  buildArtifactManifest,
} from '../../shared/artifacts.js';
import type { RunBranchSnapshot, WorkItemBranchMetadata } from '../../shared/branch-metadata.js';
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
  onFastForwardCommitted?: (requester: { id: string }, connectionId: string, headSha: string) => void;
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
    onCreateCommitOnBranch?: ((input: Record<string, unknown>) => Response | undefined) | undefined;
    onGetContent?: ((filePath: string, ref: string | null) => Response | undefined) | undefined;
    onGetBlob?: ((blobSha: string) => Response | undefined) | undefined;
    onGetCommit?: ((commitSha: string) => Response | undefined) | undefined;
    onGetTree?: ((treeOrCommitSha: string, recursive: boolean) => Response | undefined) | undefined;
    onCompare?: ((base: string, head: string) => Response | undefined) | undefined;
    onListCommits?: ((params: URLSearchParams) => Response | undefined) | undefined;
  } = {};
  let compareEnabled = false;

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
      const queryText = String(body?.['query'] ?? '');
      if (queryText.includes('createCommitOnBranch')) {
        const input = ((body?.['variables'] as Record<string, unknown> | undefined)?.['input'] ?? {}) as {
          branch?: { repositoryNameWithOwner?: string; branchName?: string };
          expectedHeadOid?: string;
          message?: { headline?: string };
          fileChanges?: { additions?: Array<{ path: string; contents: string }> };
        };
        const custom = hooks.onCreateCommitOnBranch?.(input as Record<string, unknown>);
        if (custom) return custom;
        const branch = String(input.branch?.branchName ?? '');
        const currentHead = refs.get(branch);
        if (!currentHead) {
          return json({ errors: [{ type: 'NOT_FOUND', message: 'Branch does not exist' }] }, 200);
        }
        const expectedHeadOid = String(input.expectedHeadOid ?? '');
        if (currentHead !== expectedHeadOid) {
          return json({
            errors: [{
              type: 'UNPROCESSABLE',
              message: `Expected branch to point to "${expectedHeadOid}" but was "${currentHead}"`,
            }],
          }, 200);
        }
        const parentCommit = commits.get(currentHead);
        const nextFiles = new Map<string, string>(parentCommit?.files ?? []);
        for (const addition of input.fileChanges?.additions ?? []) {
          const bytes = Buffer.from(addition.contents, 'base64');
          const bSha = gitBlobSha(bytes);
          blobs.set(bSha, bytes);
          nextFiles.set(addition.path, bSha);
        }
        const treeSha = fakeSha(`tree:${refCounter++}`);
        trees.set(treeSha, nextFiles);
        const commitSha = fakeSha(`commit:${refCounter++}`);
        commits.set(commitSha, {
          sha: commitSha,
          treeSha,
          parents: [currentHead],
          message: String(input.message?.headline ?? ''),
          files: nextFiles,
        });
        refs.set(branch, commitSha);
        currentEtag = `W/"etag-${refCounter++}"`;
        return json({ data: { createCommitOnBranch: { commit: { oid: commitSha } } } }, 200);
      }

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
      const recursive = parsed.searchParams.get('recursive') === '1';
      const custom = hooks.onGetTree?.(tSha, recursive);
      if (custom) return custom;
      const commitMatch = commits.get(tSha);
      const treeFiles = trees.get(tSha) ?? commitMatch?.files;
      if (!treeFiles) return json({ message: 'Not Found' }, 404);
      if (recursive) {
        const dirs = new Set<string>();
        const entries: Array<{ path: string; type: 'blob' | 'tree'; sha: string; size?: number }> = [];
        for (const [filePath, bSha] of treeFiles.entries()) {
          const slash = filePath.indexOf('/');
          if (slash > 0) dirs.add(filePath.slice(0, slash));
          entries.push({ path: filePath, type: 'blob', sha: bSha, size: blobs.get(bSha)?.length ?? 0 });
        }
        for (const dir of dirs) {
          entries.push({ path: dir, type: 'tree', sha: fakeSha(`subtree:${tSha}:${dir}`) });
        }
        return json({ sha: tSha, truncated: false, tree: entries });
      }
      const topLevel = new Map<string, { type: 'blob' | 'tree'; sha: string; size?: number }>();
      for (const [filePath, bSha] of treeFiles.entries()) {
        const slash = filePath.indexOf('/');
        if (slash < 0) {
          topLevel.set(filePath, { type: 'blob', sha: bSha, size: blobs.get(bSha)?.length ?? 0 });
        } else {
          const dir = filePath.slice(0, slash);
          if (!topLevel.has(dir)) {
            const subSha = fakeSha(`subtree:${tSha}:${dir}`);
            const subFiles = new Map<string, string>();
            for (const [p, s] of treeFiles.entries()) {
              if (p.startsWith(`${dir}/`)) subFiles.set(p.slice(dir.length + 1), s);
            }
            trees.set(subSha, subFiles);
            topLevel.set(dir, { type: 'tree', sha: subSha });
          }
        }
      }
      return json({
        sha: tSha,
        truncated: false,
        tree: [...topLevel.entries()].map(([entryPath, info]) => ({
          path: entryPath,
          type: info.type,
          sha: info.sha,
          ...(info.size !== undefined ? { size: info.size } : {}),
        })),
      });
    }

    if (path.startsWith('/compare/') && method === 'GET') {
      const range = path.slice('/compare/'.length);
      const [rawBase = '', rawHead = ''] = range.split('...');
      const base = decodeURIComponent(rawBase);
      const head = decodeURIComponent(rawHead);
      const custom = hooks.onCompare?.(base, head);
      if (custom) return custom;
      if (compareEnabled && commits.has(base) && commits.has(head)) {
        // Walk from head back to base to compute commits & file diff
        let cursor: MockGitCommit | undefined = commits.get(head);
        let depth = 0;
        let reachedBase = false;
        const chain: MockGitCommit[] = [];
        while (cursor && depth <= 300) {
          if (cursor.sha === base) { reachedBase = true; break; }
          chain.push(cursor);
          if (cursor.parents.length !== 1) break;
          cursor = commits.get(cursor.parents[0]!);
          depth += 1;
        }
        if (!reachedBase) {
          return json({ status: 'diverged', base_commit: { sha: base }, total_commits: depth, commits: [], files: [] });
        }
        const orderedCommits = chain.reverse().map((entry) => ({
          sha: entry.sha,
          parents: entry.parents.map((parentSha) => ({ sha: parentSha })),
        }));
        const baseFiles = commits.get(base)!.files;
        const headFiles = commits.get(head)!.files;
        const files: Array<{ filename: string; status: string; sha?: string }> = [];
        for (const [filename, bSha] of headFiles.entries()) {
          if (!baseFiles.has(filename)) {
            files.push({ filename, status: 'added', sha: bSha });
          } else if (baseFiles.get(filename) !== bSha) {
            files.push({ filename, status: 'modified', sha: bSha });
          }
        }
        for (const [filename, bSha] of baseFiles.entries()) {
          if (!headFiles.has(filename)) {
            files.push({ filename, status: 'removed', sha: bSha });
          }
        }
        return json({
          status: depth === 0 ? 'identical' : 'ahead',
          base_commit: { sha: base },
          total_commits: depth,
          commits: orderedCommits,
          files,
        });
      }
      return json({ message: 'No common ancestor' }, 404);
    }

    if (path === '/commits' && method === 'GET') {
      const custom = hooks.onListCommits?.(parsed.searchParams);
      if (custom) return custom;
      return json([], 200);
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
    ...(options?.onFastForwardCommitted ? { onFastForwardCommitted: options.onFastForwardCommitted } : {}),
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
    enableCompare: (enabled = true) => { compareEnabled = enabled; },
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

  function sampleV1ManifestText(repoId = '7', alias = 'arolariu', createdAt = '2026-12-01T08:00:00.000Z'): string {
    return `${JSON.stringify({
      schemaVersion: 1,
      kind: 'software-factory-artifacts',
      ownerAlias: alias,
      provider: 'github',
      repositoryId: repoId,
      namespaces: {
        attachments: { path: 'attachments', immutability: 'append-only' },
        jobs: { path: 'jobs', immutability: 'versioned-reviewed' },
        workers: { path: 'workers', immutability: 'versioned-hash-pinned' },
      },
      createdAt,
    }, null, 2)}\n`;
  }

  function sampleWorkItemMetadata(workItemKey = '42', repoId = '7'): WorkItemBranchMetadata {
    return {
      schemaVersion: 1,
      kind: 'software-factory-work-item',
      provider: 'github',
      repositoryId: repoId,
      workItemKey,
      issueUrl: `https://github.com/org/repo/issues/${workItemKey}`,
      title: `Work item #${workItemKey}`,
      createdInFactory: true,
      origin: 'composer',
      createdAt: '2026-12-10T10:00:00.000Z',
      updatedAt: '2026-12-10T10:05:00.000Z',
      createdBy: {
        ownerAlias: 'arolariu',
        deviceId: 'device-a',
        deviceName: 'Alex-Desktop',
      },
      attachments: [],
      runs: [],
    };
  }

  function sampleRunSnapshot(runId = 'r1', repoId = '7'): RunBranchSnapshot {
    return {
      schemaVersion: 1,
      kind: 'software-factory-run',
      runId,
      provider: 'github',
      repository: {
        repositoryId: repoId,
        owner: 'org',
        name: 'repo',
        defaultBranch: 'main',
      },
      ownership: {
        deviceId: 'device-a',
        deviceName: 'Alex-Desktop',
        epoch: 1,
        claimedAt: '2026-12-10T10:00:00.000Z',
        lastHeartbeatAt: '2026-12-10T10:05:00.000Z',
      },
      snapshotVersion: 1,
      updatedAt: '2026-12-10T10:05:00.000Z',
      createdAt: '2026-12-10T10:00:00.000Z',
      requester: {
        login: 'arolariu',
        githubId: '1',
      },
      workItem: {
        key: '42',
        parentIssueNumber: 42,
        title: 'Work item #42',
        issueUrl: 'https://github.com/org/repo/issues/42',
      },
      config: {
        workMode: 'github_managed',
        customInstructions: null,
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
        pull: null,
      },
      revisions: [],
      pieces: [],
      sessions: [],
      reviewRounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [],
    };
  }

  it('Task 4.1: adopts v1 manifest branch cleanly and upgrades manifest v1->v2 preserving original createdAt in one createCommitOnBranch mutation', async () => {
    const f = createFixture();
    const originalCreatedAt = '2026-12-01T08:00:00.000Z';
    const v1Head = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: sampleV1ManifestText('7', 'arolariu', originalCreatedAt),
    });

    const adopted = await f.service.ensureBranch(alice, 'conn-1');
    expect(adopted).toMatchObject({ state: 'ready', reasonCode: null, lastFactoryCommitSha: v1Head });
    expect(f.branches.get('conn-1')?.manifestVersion).toBe(1);

    const inspected = await f.service.inspectBranch(alice, 'conn-1');
    expect(inspected).toMatchObject({ state: 'ready', reasonCode: null });

    const workItemBytes = Buffer.from(JSON.stringify(sampleWorkItemMetadata('42'), null, 2), 'utf8');
    const result = await f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'work-items/42.json', bytes: workItemBytes }],
      commitMessage: 'Sync work item 42',
      upgradeManifestIfV1: true,
    });

    expect(result.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(result.commitSha).not.toBe(v1Head);
    expect(f.branches.get('conn-1')?.manifestVersion).toBe(2);
    expect(f.branches.get('conn-1')?.lastFactoryCommitSha).toBe(result.commitSha);

    const graphqlRequests = f.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/graphql'));
    expect(graphqlRequests).toHaveLength(1);
    const gqlInput = (graphqlRequests[0]!.body?.['variables'] as {
      input: {
        branch: { repositoryNameWithOwner: string; branchName: string };
        expectedHeadOid: string;
        message: { headline: string };
        fileChanges: { additions: Array<{ path: string; contents: string }> };
      };
    }).input;
    expect(gqlInput.branch).toEqual({ repositoryNameWithOwner: 'org/repo', branchName });
    expect(gqlInput.expectedHeadOid).toBe(v1Head);
    expect(gqlInput.message.headline).toBe('Sync work item 42');
    expect(gqlInput.fileChanges.additions.map((a) => a.path)).toEqual([ARTIFACT_MANIFEST_PATH, 'work-items/42.json']);

    const upgradedManifest = JSON.parse(
      Buffer.from(gqlInput.fileChanges.additions[0]!.contents, 'base64').toString('utf8'),
    ) as Record<string, unknown>;
    expect(upgradedManifest['schemaVersion']).toBe(2);
    expect(upgradedManifest['createdAt']).toBe(originalCreatedAt);
    expect(result.blobs).toContainEqual({
      repositoryPath: 'work-items/42.json',
      blobSha: gitBlobSha(workItemBytes),
    });

    // Second write with upgradeManifestIfV1 does NOT rewrite manifest.json
    const workItem43Bytes = Buffer.from(JSON.stringify(sampleWorkItemMetadata('43'), null, 2), 'utf8');
    await f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'work-items/43.json', bytes: workItem43Bytes }],
      commitMessage: 'Sync work item 43',
      upgradeManifestIfV1: true,
    });
    const secondGql = f.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/graphql')).at(-1)!;
    const secondAdditions = ((secondGql.body?.['variables'] as { input: { fileChanges: { additions: Array<{ path: string }> } } }).input)
      .fileChanges.additions;
    expect(secondAdditions.map((a) => a.path)).toEqual(['work-items/43.json']);
  });

  it('Task 4.2: safe-namespace fast-forward advances head for work-items, runs, added attachments, and valid v1->v2 manifest upgrades', async () => {
    const f = createFixture();
    f.enableCompare(true);
    const originalCreatedAt = '2026-12-01T08:00:00.000Z';
    const v1Head = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: sampleV1ManifestText('7', 'arolariu', originalCreatedAt),
    });
    await f.service.ensureBranch(alice, 'conn-1');
    expect(f.branches.get('conn-1')?.manifestVersion).toBe(1);

    const v2Manifest = `${JSON.stringify(buildArtifactManifest({
      ownerAlias: 'arolariu',
      provider: 'github',
      repositoryId: '7',
      createdAt: originalCreatedAt,
    }), null, 2)}\n`;
    const remoteHead = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: v2Manifest,
      'work-items/42.json': JSON.stringify(sampleWorkItemMetadata('42')),
      'runs/r1.json': JSON.stringify(sampleRunSnapshot('r1')),
      'attachments/11111111-1111-4111-8111-111111111111.png': samplePng,
    }, [v1Head]);
    f.setEtag('W/"etag-ff-1"');

    const delta = await f.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(delta).toMatchObject({
      headChanged: true,
      fastForwarded: true,
      headSha: remoteHead,
      status: {
        state: 'ready',
        reasonCode: null,
        lastFactoryCommitSha: remoteHead,
        observedHeadSha: remoteHead,
      },
    });
    expect(f.branches.get('conn-1')?.manifestVersion).toBe(2);

    // putArtifact also benefits from safe-namespace fast-forward when a metadata commit raced its CAS ref update
    let racedOnce = false;
    let racedHead = '';
    const origPatchRef = f.hooks.onPatchRef;
    f.hooks.onPatchRef = () => {
      if (!racedOnce) {
        racedOnce = true;
        racedHead = f.seedBranch(branchName, {
          [ARTIFACT_MANIFEST_PATH]: v2Manifest,
          'work-items/42.json': JSON.stringify(sampleWorkItemMetadata('42')),
          'runs/r1.json': JSON.stringify(sampleRunSnapshot('r1')),
          'runs/r2.json': JSON.stringify(sampleRunSnapshot('r2')),
          'attachments/11111111-1111-4111-8111-111111111111.png': samplePng,
        }, [remoteHead]);
        f.setEtag('W/"etag-ff-race"');
        return Response.json({ errors: [{ type: 'UNPROCESSABLE', message: 'beforeOid mismatch' }] }, { status: 200 });
      }
      return origPatchRef?.(branchName, {});
    };

    const uploaded = await f.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-ff',
      namespace: 'attachments',
      requestId: 'req-ff-attach',
      repositoryPath: 'attachments/22222222-2222-4222-8222-222222222222.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add attachment after safe race',
    });
    expect(racedOnce).toBe(true);
    expect(uploaded.effect.state).toBe('confirmed');
    expect(uploaded.branch.state).toBe('ready');
    expect(f.commits.get(uploaded.effect.commitSha!)?.parents).toEqual([racedHead]);
  });

  it('Task 4.3 (Review Focus #2): mixed commit, attachment modify/delete, unknown root file, invalid metadata, or unauthorized manifest edit halts in drifted without advancing head', async () => {
    // Case A: Mixed commit touching BOTH runs/r1.json AND jobs/nightly.yaml -> EXTERNAL_COMMITS_DETECTED
    const f1 = createFixture();
    f1.enableCompare(true);
    const init1 = await f1.service.ensureBranch(alice, 'conn-1');
    const mixedHead = f1.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f1.validManifestText(),
      'runs/r1.json': JSON.stringify(sampleRunSnapshot('r1')),
      'jobs/nightly.yaml': 'schedule: "0 0 * * *"\n',
    }, [init1.lastFactoryCommitSha!]);
    f1.setEtag('W/"etag-mixed"');

    const res1 = await f1.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(res1).toMatchObject({
      headChanged: false,
      fastForwarded: false,
      headSha: mixedHead,
      status: {
        state: 'drifted',
        reasonCode: 'EXTERNAL_COMMITS_DETECTED',
        lastFactoryCommitSha: init1.lastFactoryCommitSha,
        observedHeadSha: mixedHead,
      },
    });

    // Case B: Modifying an existing attachments/<uuid>.png -> EXTERNAL_COMMITS_DETECTED
    const f2 = createFixture();
    f2.enableCompare(true);
    await f2.service.ensureBranch(alice, 'conn-1');
    const attPath = 'attachments/11111111-1111-4111-8111-111111111111.png';
    const up2 = await f2.service.putArtifact(alice, 'conn-1', {
      scopeId: 'b2',
      namespace: 'attachments',
      requestId: 'r2',
      repositoryPath: attPath,
      displayName: 'a.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add attachment',
    });
    const modifiedAttHead = f2.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f2.validManifestText(),
      [attPath]: Buffer.concat([samplePng, Buffer.from('tamper')]),
    }, [up2.effect.commitSha!]);
    f2.setEtag('W/"etag-mod-att"');

    const res2 = await f2.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(res2.fastForwarded).toBe(false);
    expect(res2.status).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: up2.effect.commitSha,
      observedHeadSha: modifiedAttHead,
    });

    // Case C: Deleting an existing attachments/<uuid>.png -> EXTERNAL_COMMITS_DETECTED
    const f3 = createFixture();
    f3.enableCompare(true);
    await f3.service.ensureBranch(alice, 'conn-1');
    const up3 = await f3.service.putArtifact(alice, 'conn-1', {
      scopeId: 'b3',
      namespace: 'attachments',
      requestId: 'r3',
      repositoryPath: attPath,
      displayName: 'a.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Add attachment',
    });
    const deletedAttHead = f3.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f3.validManifestText(),
    }, [up3.effect.commitSha!]);
    f3.setEtag('W/"etag-del-att"');

    const res3 = await f3.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(res3.fastForwarded).toBe(false);
    expect(res3.status).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: up3.effect.commitSha,
      observedHeadSha: deletedAttHead,
    });

    // Case D: Adding an unknown root file evil.txt -> FOREIGN_BRANCH_CONTENT (drifted, not advanced)
    const f4 = createFixture();
    f4.enableCompare(true);
    const init4 = await f4.service.ensureBranch(alice, 'conn-1');
    const evilHead = f4.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f4.validManifestText(),
      'evil.txt': 'nope',
    }, [init4.lastFactoryCommitSha!]);
    f4.setEtag('W/"etag-evil"');

    const res4 = await f4.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(res4.fastForwarded).toBe(false);
    expect(res4.status).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      lastFactoryCommitSha: init4.lastFactoryCommitSha,
      observedHeadSha: evilHead,
    });

    // Case E: Schema-invalid JSON in runs/r1.json -> EXTERNAL_COMMITS_DETECTED
    const f5 = createFixture();
    f5.enableCompare(true);
    const init5 = await f5.service.ensureBranch(alice, 'conn-1');
    const invalidJsonHead = f5.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f5.validManifestText(),
      'runs/r1.json': JSON.stringify({ broken: true }),
    }, [init5.lastFactoryCommitSha!]);
    f5.setEtag('W/"etag-invalid-run"');

    const res5 = await f5.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(res5.fastForwarded).toBe(false);
    expect(res5.status).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: init5.lastFactoryCommitSha,
      observedHeadSha: invalidJsonHead,
    });

    // Case F: Compare total_commits > 250 or manifest v2 createdAt tampering -> EXTERNAL_COMMITS_DETECTED
    const f6 = createFixture();
    const init6 = await f6.service.ensureBranch(alice, 'conn-1');
    const tooManyHead = f6.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f6.validManifestText(),
      'work-items/42.json': JSON.stringify(sampleWorkItemMetadata('42')),
    }, [init6.lastFactoryCommitSha!]);
    f6.hooks.onCompare = () => Response.json({
      status: 'ahead',
      base_commit: { sha: init6.lastFactoryCommitSha },
      total_commits: 251,
      files: [{ filename: 'work-items/42.json', status: 'added' }],
    });
    f6.setEtag('W/"etag-251"');
    const res6 = await f6.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(res6.status).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: init6.lastFactoryCommitSha,
      observedHeadSha: tooManyHead,
    });
    // Case G: Unauthorized manifest.json edit (tampering createdAt on v2 manifest) -> EXTERNAL_COMMITS_DETECTED
    const f7 = createFixture();
    f7.enableCompare(true);
    const init7 = await f7.service.ensureBranch(alice, 'conn-1');
    const tamperedManifestHead = f7.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f7.validManifestText(), // different createdAt than init7's clock.now
      'work-items/42.json': JSON.stringify(sampleWorkItemMetadata('42')),
    }, [init7.lastFactoryCommitSha!]);
    f7.setEtag('W/"etag-tamper-manifest"');
    const res7 = await f7.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(res7.status).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: init7.lastFactoryCommitSha,
      observedHeadSha: tamperedManifestHead,
    });
  });

  it('Task 4.4: putMetadataBatch retries CAS mismatch after safe-namespace fast-forward and invokes onFastForward to drop superseded files', async () => {
    const f = createFixture();
    f.enableCompare(true);
    const init = await f.service.ensureBranch(alice, 'conn-1');
    const baseSha = init.lastFactoryCommitSha!;
    const baseManifestBytes = f.blobs.get(f.commits.get(baseSha)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;

    // Simulate another device pushing work-items/42.json right before our first createCommitOnBranch
    const remoteHead = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: baseManifestBytes,
      'work-items/42.json': JSON.stringify(sampleWorkItemMetadata('42')),
    }, [baseSha]);
    f.setEtag('W/"etag-other-device"');

    const item42Bytes = Buffer.from(JSON.stringify(sampleWorkItemMetadata('42')), 'utf8');
    const item43Bytes = Buffer.from(JSON.stringify(sampleWorkItemMetadata('43')), 'utf8');

    const observedDeltas: Array<{ previousHeadSha: string; newHeadSha: string; changedPaths: string[] }> = [];
    const result = await f.service.putMetadataBatch(alice, 'conn-1', {
      files: [
        { repositoryPath: 'work-items/42.json', bytes: item42Bytes },
        { repositoryPath: 'work-items/43.json', bytes: item43Bytes },
      ],
      commitMessage: 'Sync work items 42 and 43',
      onFastForward: async (delta) => {
        observedDeltas.push({
          previousHeadSha: delta.previousHeadSha,
          newHeadSha: delta.newHeadSha,
          changedPaths: delta.changedPaths,
        });
        // Drop work-items/42.json because remote already wrote it
        return [{ repositoryPath: 'work-items/43.json', bytes: item43Bytes }];
      },
    });

    expect(observedDeltas).toEqual([{
      previousHeadSha: baseSha,
      newHeadSha: remoteHead,
      changedPaths: ['work-items/42.json'],
    }]);
    expect(result.blobs).toEqual([{ repositoryPath: 'work-items/43.json', blobSha: gitBlobSha(item43Bytes) }]);
    expect(f.commits.get(result.commitSha)?.parents).toEqual([remoteHead]);
    expect(f.branches.get('conn-1')?.lastFactoryCommitSha).toBe(result.commitSha);

    // If onFastForward returns null (all files superseded), no second commit is issued
    const remoteHead2 = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: baseManifestBytes,
      'work-items/42.json': JSON.stringify(sampleWorkItemMetadata('42')),
      'work-items/43.json': JSON.stringify(sampleWorkItemMetadata('43')),
      'runs/r1.json': JSON.stringify(sampleRunSnapshot('r1')),
    }, [result.commitSha]);
    f.setEtag('W/"etag-superseded"');
    const gqlCountBefore = f.requests.filter((r) => r.url.endsWith('/graphql')).length;
    const superseded = await f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'runs/r1.json', bytes: Buffer.from(JSON.stringify(sampleRunSnapshot('r1')), 'utf8') }],
      commitMessage: 'Sync run r1',
      onFastForward: async () => null,
    });
    expect(superseded).toEqual({ commitSha: remoteHead2, headEtag: 'W/"etag-superseded"', blobs: [] });
    expect(f.requests.filter((r) => r.url.endsWith('/graphql')).length).toBe(gqlCountBefore + 1);

    // Exhausting all 3 CAS attempts throws ATTACHMENT_CONFLICT
    let raceCount = 0;
    let latestHead = remoteHead2;
    f.hooks.onCreateCommitOnBranch = () => {
      raceCount += 1;
      const prevFiles: Record<string, Buffer> = {};
      for (const [p, bSha] of f.commits.get(latestHead)!.files.entries()) {
        prevFiles[p] = f.blobs.get(bSha)!;
      }
      prevFiles[`runs/race-${raceCount}.json`] = Buffer.from(
        JSON.stringify(sampleRunSnapshot(`race-${raceCount}`)),
        'utf8',
      );
      latestHead = f.seedBranch(branchName, prevFiles, [latestHead]);
      return Response.json({
        errors: [{ type: 'UNPROCESSABLE', message: 'Expected branch to point to old sha' }],
      });
    };
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'runs/r99.json', bytes: Buffer.from(JSON.stringify(sampleRunSnapshot('r99')), 'utf8') }],
      commitMessage: 'Sync r99',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
    expect(raceCount).toBe(3);
  });

  it('Task 4.5 (Review Focus #4): listMetadataTree handles truncated recursive trees via subtree walk and readBlobBySha enforces maxBytes', async () => {
    const f = createFixture();
    const wiBytes = Buffer.from(JSON.stringify(sampleWorkItemMetadata('42')), 'utf8');
    const runBytes = Buffer.from(JSON.stringify(sampleRunSnapshot('r1')), 'utf8');
    const head = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f.validManifestText(),
      'work-items/42.json': wiBytes,
      'runs/r1.json': runBytes,
      'attachments/11111111-1111-4111-8111-111111111111.png': samplePng,
    });

    // Normal recursive=1 listing returns only valid work-items/*.json and runs/*.json
    const normal = await f.service.listMetadataTree(alice, 'conn-1', head);
    expect(normal).toEqual([
      { repositoryPath: 'runs/r1.json', blobSha: gitBlobSha(runBytes), size: runBytes.length },
      { repositoryPath: 'work-items/42.json', blobSha: gitBlobSha(wiBytes), size: wiBytes.length },
    ]);

    // When recursive=1 returns truncated: true, listMetadataTree walks work-items and runs subtrees individually
    f.hooks.onGetTree = (tSha, recursive) => {
      if (recursive && tSha === head) {
        return Response.json({ sha: head, truncated: true, tree: [] });
      }
      return undefined;
    };
    const walked = await f.service.listMetadataTree(alice, 'conn-1', head);
    expect(walked).toEqual([
      { repositoryPath: 'runs/r1.json', blobSha: gitBlobSha(runBytes), size: runBytes.length },
      { repositoryPath: 'work-items/42.json', blobSha: gitBlobSha(wiBytes), size: wiBytes.length },
    ]);
    f.hooks.onGetTree = undefined;

    // readBlobBySha returns verified bytes within maxBytes, and null when exceeding maxBytes or missing
    const okBytes = await f.service.readBlobBySha(alice, 'conn-1', gitBlobSha(wiBytes), wiBytes.length + 10);
    expect(okBytes?.equals(wiBytes)).toBe(true);

    const tooBig = await f.service.readBlobBySha(alice, 'conn-1', gitBlobSha(wiBytes), 16);
    expect(tooBig).toBeNull();

    // Stream exceeding responseLimit is cleanly rejected as null without buffering unbounded data
    const hugeBlobSha = fakeSha('huge-blob');
    f.hooks.onGetBlob = (bSha) => {
      if (bSha !== hugeBlobSha) return undefined;
      return new Response('x'.repeat(200_000), {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': '200000' },
      });
    };
    expect(await f.service.readBlobBySha(alice, 'conn-1', hugeBlobSha, 64)).toBeNull();
    f.hooks.onGetBlob = undefined;

    expect(await f.service.readBlobBySha(alice, 'conn-1', fakeSha('missing-blob'), 1024)).toBeNull();
  });

  it('Task 4.6: inspectFileCommitProvenance verifies GitHub signature + owner id and checkRefHead uses zero-quota ETag checks', async () => {
    const f = createFixture();
    const init = await f.service.ensureBranch(alice, 'conn-1');
    const cSha = init.lastFactoryCommitSha!;

    // checkRefHead: 304 Not Modified without calling GET /repos/...
    const reqCountBefore = f.requests.length;
    expect(await f.service.checkRefHead(alice, 'conn-1')).toEqual({ status: 'not_modified' });
    const headRequests = f.requests.slice(reqCountBefore);
    expect(headRequests).toHaveLength(1);
    expect(headRequests[0]!.path).toBe(`/git/ref/heads/${branchName}`);
    expect(headRequests[0]!.headers.get('if-none-match')).toBeTruthy();

    // checkRefHead: moved
    const movedSha = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: f.validManifestText(),
      'runs/r1.json': JSON.stringify(sampleRunSnapshot('r1')),
    }, [cSha]);
    f.setEtag('W/"etag-moved"');
    expect(await f.service.checkRefHead(alice, 'conn-1')).toEqual({
      status: 'moved',
      headSha: movedSha,
      etag: 'W/"etag-moved"',
    });

    // checkRefHead: missing (404)
    f.refs.delete(branchName);
    expect(await f.service.checkRefHead(alice, 'conn-1')).toEqual({ status: 'missing' });

    // checkRefHead: provider error -> unavailable (fail-open)
    f.hooks.onGetRef = () => new Response('error', { status: 502 });
    expect(await f.service.checkRefHead(alice, 'conn-1')).toEqual({ status: 'unavailable' });
    f.hooks.onGetRef = undefined;

    // Provenance: verified + matching ownerGithubId + matching committer -> verified_owner
    f.hooks.onListCommits = (params) => {
      expect(params.get('path')).toBe('runs/r1.json');
      expect(params.get('per_page')).toBe('1');
      expect(params.get('sha')).toBe(branchName);
      return Response.json([{
        sha: movedSha,
        author: { id: 12345, login: 'arolariu' },
        committer: { id: 12345, login: 'arolariu' },
        commit: { verification: { verified: true } },
      }]);
    };
    expect(await f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', '12345')).toEqual({
      verified: true,
      reason: 'verified_owner',
      commitSha: movedSha,
      authorLogin: 'arolariu',
    });

    // Provenance with explicit atCommitSha queries that exact commit SHA instead of branchName
    f.hooks.onListCommits = (params) => {
      expect(params.get('path')).toBe('runs/r1.json');
      expect(params.get('per_page')).toBe('1');
      expect(params.get('sha')).toBe(movedSha);
      return Response.json([{
        sha: movedSha,
        author: { id: 12345, login: 'arolariu' },
        committer: { id: 19864447, login: 'web-flow' },
        commit: { verification: { verified: true } },
      }]);
    };
    expect(await f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', '12345', movedSha)).toEqual({
      verified: true,
      reason: 'verified_owner',
      commitSha: movedSha,
      authorLogin: 'arolariu',
    });
    await expect(f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', '12345', 'not-a-sha'))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Provenance: GraphQL createCommitOnBranch signed by GitHub (committer.login === 'web-flow') -> verified_owner
    f.hooks.onListCommits = () => Response.json([{
      sha: movedSha,
      author: { id: 12345, login: 'arolariu' },
      committer: { id: 19864447, login: 'web-flow' },
      commit: { verification: { verified: true } },
    }]);
    expect(await f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', '12345')).toEqual({
      verified: true,
      reason: 'verified_owner',
      commitSha: movedSha,
      authorLogin: 'arolariu',
    });

    // Provenance: spoofed author (author.id === owner) signed by another committer -> different_author
    f.hooks.onListCommits = () => Response.json([{
      sha: movedSha,
      author: { id: 12345, login: 'arolariu' },
      committer: { id: 99999, login: 'collaborator' },
      commit: { verification: { verified: true } },
    }]);
    expect(await f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', '12345')).toEqual({
      verified: false,
      reason: 'different_author',
      commitSha: movedSha,
      authorLogin: 'arolariu',
    });

    // Provenance: verifyRepository() failure fails closed as provider_error without calling /commits
    let commitsCalledOnBadRepo = false;
    f.hooks.onRepo = () => Response.json({ id: 999999, permissions: { push: true } });
    f.hooks.onListCommits = () => {
      commitsCalledOnBadRepo = true;
      return Response.json([]);
    };
    expect(await f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', '12345')).toEqual({
      verified: false,
      reason: 'provider_error',
      commitSha: null,
      authorLogin: null,
    });
    expect(commitsCalledOnBadRepo).toBe(false);
    f.hooks.onRepo = undefined;

    // Provenance: unsigned even when author.id === ownerGithubId -> unsigned_commit
    f.hooks.onListCommits = () => Response.json([{
      sha: movedSha,
      author: { id: 12345, login: 'arolariu' },
      committer: { id: 12345, login: 'arolariu' },
      commit: { verification: { verified: false } },
    }]);
    expect(await f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', '12345')).toEqual({
      verified: false,
      reason: 'unsigned_commit',
      commitSha: movedSha,
      authorLogin: 'arolariu',
    });

    // Provenance: signed by different author -> different_author
    f.hooks.onListCommits = () => Response.json([{
      sha: movedSha,
      author: { id: 99999, login: 'collaborator' },
      committer: { id: 99999, login: 'collaborator' },
      commit: { verification: { verified: true } },
    }]);
    expect(await f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', '12345')).toEqual({
      verified: false,
      reason: 'different_author',
      commitSha: movedSha,
      authorLogin: 'collaborator',
    });

    // Provenance: empty commits -> not_found; provider 502 -> provider_error
    f.hooks.onListCommits = () => Response.json([]);
    expect(await f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', '12345')).toEqual({
      verified: false,
      reason: 'not_found',
      commitSha: null,
      authorLogin: null,
    });

    f.hooks.onListCommits = () => new Response('down', { status: 502 });
    expect(await f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', '12345')).toEqual({
      verified: false,
      reason: 'provider_error',
      commitSha: null,
      authorLogin: null,
    });
  });

  it('Task 4.7: covers input validation, error handling, and edge cases across putMetadataBatch, listMetadataTree, readBlobBySha, checkRefHead, and provenance', async () => {
    const f = createFixture();
    const wiBytes = Buffer.from(JSON.stringify(sampleWorkItemMetadata('42')), 'utf8');

    // putMetadataBatch input validation
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'work-items/42.json', bytes: wiBytes }],
      commitMessage: '   ',
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: [],
      commitMessage: 'Empty',
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'jobs/evil.yaml', bytes: wiBytes }],
      commitMessage: 'Bad namespace',
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'work-items/../escape.json', bytes: wiBytes }],
      commitMessage: 'Traversal',
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'runs/bad/nested.json', bytes: wiBytes }],
      commitMessage: 'Nested run',
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: [
        { repositoryPath: 'work-items/42.json', bytes: wiBytes },
        { repositoryPath: 'work-items/42.json', bytes: wiBytes },
      ],
      commitMessage: 'Duplicate',
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'work-items/42.json', bytes: Buffer.alloc(65 * 1024, 'a') }],
      commitMessage: 'Too big work item',
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // checkRefHead on non-ready branch -> unavailable; on ADO -> unavailable
    expect(await f.service.checkRefHead(alice, 'conn-1')).toEqual({ status: 'unavailable' });
    const adoFixture = createFixture({ connection: adoConnection });
    expect(await adoFixture.service.checkRefHead(alice, 'conn-ado')).toEqual({ status: 'unavailable' });

    // inspectFileCommitProvenance validation & no-branch/404 cases
    await expect(f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', ''))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(f.service.inspectFileCommitProvenance(alice, 'conn-1', 'jobs/nightly.yaml', '12345'))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(await f.service.inspectFileCommitProvenance(alice, 'conn-1', 'runs/r1.json', '12345')).toEqual({
      verified: false,
      reason: 'not_found',
      commitSha: null,
      authorLogin: null,
    });

    // listMetadataTree & readBlobBySha input validation
    await expect(f.service.listMetadataTree(alice, 'conn-1', 'not-a-sha'))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(f.service.readBlobBySha(alice, 'conn-1', 'not-a-sha', 1024))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(f.service.readBlobBySha(alice, 'conn-1', fakeSha('ok'), 0))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Initialize branch via putMetadataBatch auto-ensure
    const first = await f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'work-items/42.json', bytes: wiBytes }],
      commitMessage: 'Auto-init and sync',
    });
    expect(first.commitSha).toMatch(/^[0-9a-f]{40}$/);

    // checkRefHead 200 OK with unchanged SHA -> not_modified
    f.setEtag('W/"etag-refreshed"');
    expect(await f.service.checkRefHead(alice, 'conn-1')).toEqual({ status: 'not_modified' });

    // inspectFileCommitProvenance 404 -> not_found
    f.hooks.onListCommits = () => Response.json({ message: 'Not Found' }, { status: 404 });
    expect(await f.service.inspectFileCommitProvenance(alice, 'conn-1', 'work-items/42.json', '12345')).toEqual({
      verified: false,
      reason: 'not_found',
      commitSha: null,
      authorLogin: null,
    });
    f.hooks.onListCommits = undefined;

    // listMetadataTree truncated when neither work-items nor runs exist
    const emptyManifestHead = f.seedBranch('temp-empty', { [ARTIFACT_MANIFEST_PATH]: f.validManifestText() });
    f.hooks.onGetTree = (tSha, recursive) => {
      if (recursive && tSha === emptyManifestHead) return Response.json({ sha: tSha, truncated: true, tree: [] });
      return undefined;
    };
    expect(await f.service.listMetadataTree(alice, 'conn-1', emptyManifestHead)).toEqual([]);
    f.hooks.onGetTree = undefined;

    // listMetadataTree and readBlobBySha propagate 502 provider errors
    f.hooks.onGetTree = () => new Response('down', { status: 502 });
    await expect(f.service.listMetadataTree(alice, 'conn-1', first.commitSha))
      .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    f.hooks.onGetTree = undefined;
    f.hooks.onGetBlob = () => new Response('down', { status: 502 });
    await expect(f.service.readBlobBySha(alice, 'conn-1', gitBlobSha(wiBytes), 1024))
      .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    f.hooks.onGetBlob = undefined;

    // putMetadataBatch error classifications: 403 forbidden -> unavailable, 422 ruleset -> unavailable, 404 -> drifted
    const errF1 = createFixture();
    await errF1.service.ensureBranch(alice, 'conn-1');
    errF1.hooks.onCreateCommitOnBranch = () => Response.json({
      errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }],
    });
    await expect(errF1.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'work-items/42.json', bytes: wiBytes }],
      commitMessage: '403 test',
    })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(errF1.branches.get('conn-1')).toMatchObject({ state: 'unavailable', reasonCode: 'MISSING_WRITE_PERMISSION' });

    const errF2 = createFixture();
    await errF2.service.ensureBranch(alice, 'conn-1');
    errF2.hooks.onCreateCommitOnBranch = () => Response.json({
      errors: [{ type: 'UNPROCESSABLE', message: 'Repository rule violations found: ruleset blocked' }],
    });
    await expect(errF2.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'work-items/42.json', bytes: wiBytes }],
      commitMessage: 'Ruleset test',
    })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(errF2.branches.get('conn-1')).toMatchObject({ state: 'unavailable', reasonCode: 'RULESET_BLOCKED' });

    const errF3 = createFixture();
    await errF3.service.ensureBranch(alice, 'conn-1');
    errF3.hooks.onCreateCommitOnBranch = () => Response.json({
      errors: [{ type: 'NOT_FOUND', message: 'Branch does not exist' }],
    });
    await expect(errF3.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'work-items/42.json', bytes: wiBytes }],
      commitMessage: '404 test',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
    expect(errF3.branches.get('conn-1')).toMatchObject({ state: 'drifted', reasonCode: 'BRANCH_DELETED' });

    // putMetadataBatch CAS 422 where remote deleted branch or had unsafe drift -> ARTIFACT_BRANCH_DRIFTED
    const errF4 = createFixture();
    errF4.enableCompare(true);
    const init4 = await errF4.service.ensureBranch(alice, 'conn-1');
    const baseManifest4 = errF4.blobs.get(errF4.commits.get(init4.lastFactoryCommitSha!)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    errF4.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: baseManifest4,
      'jobs/unsafe.yaml': 'bad: true',
    }, [init4.lastFactoryCommitSha!]);
    await expect(errF4.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'work-items/42.json', bytes: wiBytes }],
      commitMessage: 'Unsafe race',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
    expect(errF4.branches.get('conn-1')).toMatchObject({ state: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED' });

    // putMetadataBatch pushAllowed === false -> CAPABILITY_UNAVAILABLE
    const roF = createFixture({ permissions: { push: false, pull: true } });
    roF.seedBranch(branchName, { [ARTIFACT_MANIFEST_PATH]: roF.validManifestText() });
    await roF.service.ensureBranch(alice, 'conn-1');
    await expect(roF.service.putMetadataBatch(alice, 'conn-1', {
      files: [{ repositoryPath: 'work-items/42.json', bytes: wiBytes }],
      commitMessage: 'Read-only repo',
    })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(roF.branches.get('conn-1')).toMatchObject({ state: 'unavailable', reasonCode: 'MISSING_WRITE_PERMISSION' });

    // Compare fallback when Compare omits file.sha (uses pathBlob lookup) + invalid work-item metadata rejected
    const noShaF = createFixture();
    const initNoSha = await noShaF.service.ensureBranch(alice, 'conn-1');
    const noShaManifest = noShaF.blobs.get(noShaF.commits.get(initNoSha.lastFactoryCommitSha!)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    const noShaHead = noShaF.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: noShaManifest,
      'work-items/42.json': wiBytes,
    }, [initNoSha.lastFactoryCommitSha!]);
    noShaF.hooks.onCompare = () => Response.json({
      status: 'ahead',
      base_commit: { sha: initNoSha.lastFactoryCommitSha },
      total_commits: 1,
      commits: [{ sha: noShaHead, parents: [{ sha: initNoSha.lastFactoryCommitSha }] }],
      files: [{ filename: 'work-items/42.json', status: 'added' }], // sha intentionally omitted
    });
    noShaF.setEtag('W/"etag-nosha"');
    const noShaDelta = await noShaF.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(noShaDelta).toMatchObject({ fastForwarded: true, headChanged: true, headSha: noShaHead });

    // Invalid work-item JSON fails fast-forward
    const badWiHead = noShaF.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: noShaManifest,
      'work-items/42.json': '{"not":"valid"}',
    }, [noShaHead]);
    noShaF.hooks.onCompare = () => Response.json({
      status: 'ahead',
      base_commit: { sha: noShaHead },
      total_commits: 1,
      commits: [{ sha: badWiHead, parents: [{ sha: noShaHead }] }],
      files: [{ filename: 'work-items/42.json', status: 'modified' }],
    });
    noShaF.setEtag('W/"etag-badwi"');
    const badWiDelta = await noShaF.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(badWiDelta.status).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: noShaHead,
      observedHeadSha: badWiHead,
    });
  });

  it('Task 4 Fix Round 1.1: putArtifact post-422 conflict, transient error, foreign drift, and CAS exhaustion preserve failed artifact_effects state', async () => {
    // 1. Post-422 safe fast-forward finds attachment path already exists -> effect is failed (not uncertain) + ATTACHMENT_CONFLICT
    const fConflict = createFixture();
    fConflict.enableCompare(true);
    const init1 = await fConflict.service.ensureBranch(alice, 'conn-1');
    const manifest1 = fConflict.blobs.get(fConflict.commits.get(init1.lastFactoryCommitSha!)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    const attPath = 'attachments/11111111-1111-4111-8111-111111111111.png';
    fConflict.hooks.onPatchRef = () => {
      fConflict.seedBranch(branchName, {
        [ARTIFACT_MANIFEST_PATH]: manifest1,
        [attPath]: samplePng,
      }, [init1.lastFactoryCommitSha!]);
      return Response.json({ errors: [{ type: 'UNPROCESSABLE', message: 'beforeOid mismatch' }] }, { status: 200 });
    };
    await expect(fConflict.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-r1-1',
      namespace: 'attachments',
      requestId: 'req-post422-conflict',
      repositoryPath: attPath,
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Race same attachment path',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
    expect(fConflict.effects.findByKey('alice', 'conn-1', 'batch-r1-1', 'put_artifact', 'req-post422-conflict')?.state)
      .toBe('failed');

    // 2. Post-422 transient 5xx on api.ref -> effect is failed (not uncertain) + PROVIDER_ERROR (not ATTACHMENT_UNCERTAIN)
    const fTransientRef = createFixture();
    fTransientRef.enableCompare(true);
    await fTransientRef.service.ensureBranch(alice, 'conn-1');
    fTransientRef.hooks.onPatchRef = () => {
      fTransientRef.hooks.onGetRef = () => new Response('upstream error', { status: 502 });
      return Response.json({ errors: [{ type: 'UNPROCESSABLE', message: 'beforeOid mismatch' }] }, { status: 200 });
    };
    await expect(fTransientRef.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-r1-2',
      namespace: 'attachments',
      requestId: 'req-post422-ref502',
      repositoryPath: 'attachments/22222222-2222-4222-8222-222222222222.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Race then ref 502',
    })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(fTransientRef.effects.findByKey('alice', 'conn-1', 'batch-r1-2', 'put_artifact', 'req-post422-ref502')?.state)
      .toBe('failed');
    expect(fTransientRef.branches.get('conn-1')?.state).toBe('ready');

    // 3. Post-422 transient 5xx during trySafeNamespaceFastForward (Compare 503) -> failed + PROVIDER_ERROR
    const fTransientFf = createFixture();
    fTransientFf.enableCompare(true);
    const init3 = await fTransientFf.service.ensureBranch(alice, 'conn-1');
    const manifest3 = fTransientFf.blobs.get(fTransientFf.commits.get(init3.lastFactoryCommitSha!)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    fTransientFf.hooks.onPatchRef = () => {
      fTransientFf.seedBranch(branchName, {
        [ARTIFACT_MANIFEST_PATH]: manifest3,
        'runs/r1.json': JSON.stringify(sampleRunSnapshot('r1')),
      }, [init3.lastFactoryCommitSha!]);
      fTransientFf.hooks.onCompare = () => new Response('service unavailable', { status: 503 });
      return Response.json({ errors: [{ type: 'UNPROCESSABLE', message: 'beforeOid mismatch' }] }, { status: 200 });
    };
    await expect(fTransientFf.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-r1-3',
      namespace: 'attachments',
      requestId: 'req-post422-ff503',
      repositoryPath: 'attachments/33333333-3333-4333-8333-333333333333.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Race then compare 503',
    })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(fTransientFf.effects.findByKey('alice', 'conn-1', 'batch-r1-3', 'put_artifact', 'req-post422-ff503')?.state)
      .toBe('failed');

    // 3b. Post-422 transient 5xx on api.pathBlob after safe fast-forward -> failed + PROVIDER_ERROR
    const fTransientBlob = createFixture();
    fTransientBlob.enableCompare(true);
    const init3b = await fTransientBlob.service.ensureBranch(alice, 'conn-1');
    const manifest3b = fTransientBlob.blobs.get(fTransientBlob.commits.get(init3b.lastFactoryCommitSha!)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    const attPath3b = 'attachments/33333333-3333-4333-8333-33333333333b.png';
    fTransientBlob.hooks.onPatchRef = () => {
      fTransientBlob.seedBranch(branchName, {
        [ARTIFACT_MANIFEST_PATH]: manifest3b,
        'runs/r1.json': JSON.stringify(sampleRunSnapshot('r1')),
      }, [init3b.lastFactoryCommitSha!]);
      fTransientBlob.hooks.onGetContent = (p) => (p === attPath3b ? new Response('boom', { status: 502 }) : undefined);
      return Response.json({ errors: [{ type: 'UNPROCESSABLE', message: 'beforeOid mismatch' }] }, { status: 200 });
    };
    await expect(fTransientBlob.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-r1-3b',
      namespace: 'attachments',
      requestId: 'req-post422-pathblob502',
      repositoryPath: attPath3b,
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Race then pathBlob 502',
    })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(fTransientBlob.effects.findByKey('alice', 'conn-1', 'batch-r1-3b', 'put_artifact', 'req-post422-pathblob502')?.state)
      .toBe('failed');

    // 4. Post-422 foreign content (evil.txt alongside valid manifest.json) -> FOREIGN_BRANCH_CONTENT + failed effect + no redundant ref/manifest calls
    const fForeign = createFixture();
    fForeign.enableCompare(true);
    const init4 = await fForeign.service.ensureBranch(alice, 'conn-1');
    const manifest4 = fForeign.blobs.get(fForeign.commits.get(init4.lastFactoryCommitSha!)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    let refReadsAfterCas = 0;
    let evilHead = '';
    fForeign.hooks.onPatchRef = () => {
      evilHead = fForeign.seedBranch(branchName, {
        [ARTIFACT_MANIFEST_PATH]: manifest4,
        'evil.txt': 'nope',
      }, [init4.lastFactoryCommitSha!]);
      fForeign.hooks.onGetRef = () => {
        refReadsAfterCas += 1;
        return undefined;
      };
      return Response.json({ errors: [{ type: 'UNPROCESSABLE', message: 'beforeOid mismatch' }] }, { status: 200 });
    };
    await expect(fForeign.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-r1-4',
      namespace: 'attachments',
      requestId: 'req-post422-foreign',
      repositoryPath: 'attachments/44444444-4444-4444-8444-444444444444.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Race with foreign file',
    })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
    expect(fForeign.effects.findByKey('alice', 'conn-1', 'batch-r1-4', 'put_artifact', 'req-post422-foreign')?.state)
      .toBe('failed');
    expect(fForeign.branches.get('conn-1')).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      observedHeadSha: evilHead,
    });
    expect(refReadsAfterCas).toBe(1);

    // 5. Post-422 CAS retry exhaustion across 3 safe fast-forward races -> failed effect + ATTACHMENT_CONFLICT
    const fExhaust = createFixture();
    fExhaust.enableCompare(true);
    const init5 = await fExhaust.service.ensureBranch(alice, 'conn-1');
    const manifest5 = fExhaust.blobs.get(fExhaust.commits.get(init5.lastFactoryCommitSha!)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    let latestHead = init5.lastFactoryCommitSha!;
    let casCalls = 0;
    const accumulatedFiles: Record<string, Buffer | string> = {
      [ARTIFACT_MANIFEST_PATH]: manifest5,
    };
    fExhaust.hooks.onPatchRef = () => {
      casCalls += 1;
      accumulatedFiles[`runs/race-${casCalls}.json`] = JSON.stringify(sampleRunSnapshot(`race-${casCalls}`));
      latestHead = fExhaust.seedBranch(branchName, { ...accumulatedFiles }, [latestHead]);
      return Response.json({ errors: [{ type: 'UNPROCESSABLE', message: 'beforeOid mismatch' }] }, { status: 200 });
    };
    await expect(fExhaust.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-r1-5',
      namespace: 'attachments',
      requestId: 'req-post422-exhaust',
      repositoryPath: 'attachments/55555555-5555-4555-8555-555555555555.png',
      displayName: 'shot.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Exhaust CAS retries',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
    expect(casCalls).toBe(3);
    expect(fExhaust.effects.findByKey('alice', 'conn-1', 'batch-r1-5', 'put_artifact', 'req-post422-exhaust')?.state)
      .toBe('failed');
  });

  it('Task 4 Fix Round 1.2: safe-namespace fast-forward verifies linear Compare commit chain without ancestry walk and rejects merge commits at depth 21..250', async () => {
    // 1. Mature branch with 30 historical commits: fast-forward makes only 1 GET /git/commits (for verifySafeTreeAt) and 0 default-branch compares
    const f = createFixture();
    f.enableCompare(true);
    const init = await f.service.ensureBranch(alice, 'conn-1');
    const manifestBytes = f.blobs.get(f.commits.get(init.lastFactoryCommitSha!)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    let head = init.lastFactoryCommitSha!;
    const matureFiles: Record<string, Buffer | string> = {
      [ARTIFACT_MANIFEST_PATH]: manifestBytes,
    };
    for (let i = 1; i <= 30; i += 1) {
      matureFiles[`runs/hist-${i}.json`] = JSON.stringify(sampleRunSnapshot(`hist-${i}`));
      head = f.seedBranch(branchName, { ...matureFiles }, [head]);
    }
    f.branches.advanceHead('conn-1', { commitSha: head, etag: 'W/"etag-mature"' });

    // Land 2 new safe commits on top of the 30-commit branch
    matureFiles['work-items/101.json'] = JSON.stringify(sampleWorkItemMetadata('101'));
    const c31 = f.seedBranch(branchName, { ...matureFiles }, [head]);
    matureFiles['work-items/102.json'] = JSON.stringify(sampleWorkItemMetadata('102'));
    const c32 = f.seedBranch(branchName, { ...matureFiles }, [c31]);
    f.setEtag('W/"etag-mature-ff"');

    const reqStart = f.requests.length;
    const res = await f.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(res).toMatchObject({
      fastForwarded: true,
      headChanged: true,
      headSha: c32,
      status: { state: 'ready', lastFactoryCommitSha: c32 },
    });
    const ffRequests = f.requests.slice(reqStart);
    const commitLookups = ffRequests.filter((r) => r.method === 'GET' && r.path.startsWith('/git/commits/'));
    expect(commitLookups.map((r) => r.path)).toEqual([`/git/commits/${c32}`]);
    const defaultBranchCompares = ffRequests.filter((r) => r.method === 'GET' && r.path.startsWith('/compare/main...'));
    expect(defaultBranchCompares).toHaveLength(0);

    // 2. Merge commit sitting at depth 25 (between 21 and 250) in Compare commits -> rejected as FOREIGN_BRANCH_CONTENT
    const mergeFixture = createFixture();
    const initM = await mergeFixture.service.ensureBranch(alice, 'conn-1');
    const baseM = initM.lastFactoryCommitSha!;
    const manifestM = mergeFixture.blobs.get(mergeFixture.commits.get(baseM)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    const wiBytes = Buffer.from(JSON.stringify(sampleWorkItemMetadata('42')), 'utf8');
    const syntheticCommits: Array<{ sha: string; parents: Array<{ sha: string }> }> = [];
    let prevSha = baseM;
    for (let i = 1; i <= 25; i += 1) {
      const nextSha = fakeSha(`depth-${i}`);
      const parents = i === 1
        ? [{ sha: prevSha }, { sha: fakeSha('merged-main-tip') }] // merge commit 25 commits behind head!
        : [{ sha: prevSha }];
      syntheticCommits.push({ sha: nextSha, parents });
      prevSha = nextSha;
    }
    const mergeHead = mergeFixture.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: manifestM,
      'work-items/42.json': wiBytes,
    }, [prevSha]);
    syntheticCommits.push({ sha: mergeHead, parents: [{ sha: prevSha }] });
    mergeFixture.hooks.onCompare = () => Response.json({
      status: 'ahead',
      base_commit: { sha: baseM },
      total_commits: syntheticCommits.length,
      commits: syntheticCommits,
      files: [{ filename: 'work-items/42.json', status: 'added', sha: gitBlobSha(wiBytes) }],
    });
    mergeFixture.setEtag('W/"etag-deep-merge"');

    const mergeRes = await mergeFixture.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(mergeRes.fastForwarded).toBe(false);
    expect(mergeRes.status).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      lastFactoryCommitSha: baseM,
      observedHeadSha: mergeHead,
    });

    // 3. Non-linear parent chain in Compare response -> rejected as EXTERNAL_COMMITS_DETECTED
    const brokenChain = createFixture();
    const initB = await brokenChain.service.ensureBranch(alice, 'conn-1');
    const baseB = initB.lastFactoryCommitSha!;
    const manifestB = brokenChain.blobs.get(brokenChain.commits.get(baseB)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    const brokenHead = brokenChain.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: manifestB,
      'work-items/42.json': wiBytes,
    }, [baseB]);
    brokenChain.hooks.onCompare = () => Response.json({
      status: 'ahead',
      base_commit: { sha: baseB },
      total_commits: 1,
      commits: [{ sha: brokenHead, parents: [{ sha: fakeSha('wrong-parent') }] }],
      files: [{ filename: 'work-items/42.json', status: 'added', sha: gitBlobSha(wiBytes) }],
    });
    brokenChain.setEtag('W/"etag-broken-chain"');

    const brokenRes = await brokenChain.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(brokenRes.fastForwarded).toBe(false);
    expect(brokenRes.status).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      lastFactoryCommitSha: baseB,
      observedHeadSha: brokenHead,
    });
  });

  it('Task 4 Fix Round 1.3: putMetadataBatch enforces 25-file and 4 MiB caps after prepending manifest.json on v1 upgrade', async () => {
    const f = createFixture();
    const originalCreatedAt = '2026-12-01T08:00:00.000Z';
    f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: sampleV1ManifestText('7', 'arolariu', originalCreatedAt),
    });
    await f.service.ensureBranch(alice, 'conn-1');
    expect(f.branches.get('conn-1')?.manifestVersion).toBe(1);

    // 1. 25 files + upgradeManifestIfV1 on v1 branch -> 26 additions -> INVALID_REQUEST before createCommitOnBranch
    const files25 = Array.from({ length: 25 }, (_, i) => ({
      repositoryPath: `work-items/${i + 1}.json`,
      bytes: Buffer.from(JSON.stringify(sampleWorkItemMetadata(String(i + 1))), 'utf8'),
    }));
    const gqlBefore25 = f.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/graphql')).length;
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: files25,
      commitMessage: 'Too many files with v1 manifest upgrade',
      upgradeManifestIfV1: true,
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/graphql')).length).toBe(gqlBefore25);
    expect(f.branches.get('conn-1')?.manifestVersion).toBe(1);

    // 2. 8 x 512 KiB (= 4 MiB exact) + upgradeManifestIfV1 on v1 branch -> exceeds 4 MiB after prepending manifest.json -> INVALID_REQUEST before createCommitOnBranch
    const exact512KiB = Buffer.alloc(512 * 1024, 'a');
    const files4MiB = Array.from({ length: 8 }, (_, i) => ({
      repositoryPath: `runs/big-${i + 1}.json`,
      bytes: exact512KiB,
    }));
    const gqlBefore4MiB = f.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/graphql')).length;
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: files4MiB,
      commitMessage: 'Exceeds 4 MiB with v1 manifest upgrade',
      upgradeManifestIfV1: true,
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/graphql')).length).toBe(gqlBefore4MiB);
    expect(f.branches.get('conn-1')?.manifestVersion).toBe(1);

    // 3. 24 files + upgradeManifestIfV1 on v1 branch -> 25 additions total -> succeeds and upgrades manifest to v2
    const okResult = await f.service.putMetadataBatch(alice, 'conn-1', {
      files: files25.slice(0, 24),
      commitMessage: 'Fits exactly 25 additions with v1 manifest upgrade',
      upgradeManifestIfV1: true,
    });
    expect(okResult.blobs).toHaveLength(25);
    expect(f.branches.get('conn-1')?.manifestVersion).toBe(2);
  });

  it('Task 10 Fix Round 1: putMetadataBatch enforces expectedHeadSha CAS guard under the lock and allows unrelated onFastForward retries', async () => {
    const f = createFixture();
    f.enableCompare(true);
    const initial = await f.service.ensureBranch(alice, 'conn-1');
    const head1 = initial.lastFactoryCommitSha!;
    const wi1 = {
      repositoryPath: 'work-items/1.json',
      bytes: Buffer.from(JSON.stringify(sampleWorkItemMetadata('1')), 'utf8'),
    };

    // 1. Malformed expectedHeadSha -> INVALID_REQUEST
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: [wi1],
      commitMessage: 'Bad expected head',
      expectedHeadSha: 'not-a-sha',
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // 2. Advance head locally -> stale expectedHeadSha fails with RUN_STATE_CHANGED before calling GraphQL
    const firstCommit = await f.service.putMetadataBatch(alice, 'conn-1', {
      files: [wi1],
      commitMessage: 'Advance head to head2',
      expectedHeadSha: head1,
    });
    const head2 = firstCommit.commitSha;
    expect(head2).not.toBe(head1);

    const gqlBeforeMismatch = f.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/graphql')).length;
    await expect(f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{
        repositoryPath: 'work-items/2.json',
        bytes: Buffer.from(JSON.stringify(sampleWorkItemMetadata('2')), 'utf8'),
      }],
      commitMessage: 'Stale expectedHeadSha must fail before GraphQL',
      expectedHeadSha: head1,
    })).rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
    expect(f.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/graphql')).length).toBe(gqlBeforeMismatch);

    // 3. Matching expectedHeadSha + concurrent remote commit on unrelated path -> onFastForward retries cleanly on attempt 2
    const manifestBytes = f.blobs.get(f.commits.get(head2)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    const remoteOtherHead = f.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: manifestBytes,
      'work-items/1.json': wi1.bytes,
      'work-items/99.json': Buffer.from(JSON.stringify(sampleWorkItemMetadata('99')), 'utf8'),
    }, [head2]);
    let sawFastForward: string[] = [];
    const retried = await f.service.putMetadataBatch(alice, 'conn-1', {
      files: [{
        repositoryPath: 'work-items/2.json',
        bytes: Buffer.from(JSON.stringify(sampleWorkItemMetadata('2')), 'utf8'),
      }],
      commitMessage: 'Retry after unrelated fast-forward',
      expectedHeadSha: head2,
      onFastForward: async (delta) => {
        sawFastForward = delta.changedPaths;
        return [{
          repositoryPath: 'work-items/2.json',
          bytes: Buffer.from(JSON.stringify(sampleWorkItemMetadata('2')), 'utf8'),
        }];
      },
    });
    expect(sawFastForward).toEqual(['work-items/99.json']);
    expect(retried.commitSha).not.toBe(remoteOtherHead);
    expect(f.branches.get('conn-1')?.lastFactoryCommitSha).toBe(retried.commitSha);
  });

  it('Final Review Fixes #1, #2c, #4: caps Compare at < 300 files, classifies oversized/missing manifest as FOREIGN_BRANCH_CONTENT, and notifies after putArtifact fast-forward outside the lock', async () => {
    // 1. Compare API returning exactly 300 files (GitHub silent truncation cap) halts in drifted (EXTERNAL_COMMITS_DETECTED)
    const f300 = createFixture();
    const init300 = await f300.service.ensureBranch(alice, 'conn-1');
    const base300 = init300.lastFactoryCommitSha!;
    const manifest300 = f300.blobs.get(f300.commits.get(base300)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    const wiBytes = Buffer.from(JSON.stringify(sampleWorkItemMetadata('1')), 'utf8');
    const head300 = f300.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: manifest300,
      'work-items/1.json': wiBytes,
    }, [base300]);
    f300.hooks.onCompare = () => Response.json({
      status: 'ahead',
      base_commit: { sha: base300 },
      total_commits: 1,
      commits: [{ sha: head300, parents: [{ sha: base300 }] }],
      files: Array.from({ length: 300 }, (_, i) => ({
        filename: `work-items/${i + 1}.json`,
        status: 'added',
        sha: gitBlobSha(wiBytes),
      })),
    });
    f300.setEtag('W/"etag-300"');
    const res300 = await f300.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(res300).toMatchObject({
      headChanged: false,
      fastForwarded: false,
      status: {
        state: 'drifted',
        reasonCode: 'EXTERNAL_COMMITS_DETECTED',
        lastFactoryCommitSha: base300,
        observedHeadSha: head300,
      },
    });

    // 2. Oversized manifest.json (> 64 KiB -> ResponseTooLargeError) or 404 manifest blob classifies as FOREIGN_BRANCH_CONTENT, never 502
    const fOversized = createFixture();
    const initOv = await fOversized.service.ensureBranch(alice, 'conn-1');
    const baseOv = initOv.lastFactoryCommitSha!;
    const hugeManifestHead = fOversized.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: Buffer.alloc(100, 'm'),
    }, [baseOv]);
    const hugeManifestBlobSha = fOversized.commits.get(hugeManifestHead)!.files.get(ARTIFACT_MANIFEST_PATH)!;
    fOversized.hooks.onGetBlob = (bSha) => {
      if (bSha !== hugeManifestBlobSha) return undefined;
      return new Response('x'.repeat(1_000_000), {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': '1000000' },
      });
    };
    fOversized.setEtag('W/"etag-oversized-manifest"');
    const resOv = await fOversized.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(resOv.status).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      lastFactoryCommitSha: baseOv,
      observedHeadSha: hugeManifestHead,
    });

    // 404 on manifest.json blob also classifies cleanly as FOREIGN_BRANCH_CONTENT
    const fMissingBlob = createFixture();
    const initMb = await fMissingBlob.service.ensureBranch(alice, 'conn-1');
    const baseMb = initMb.lastFactoryCommitSha!;
    const missingBlobHead = fMissingBlob.seedBranch(branchName, {
      [ARTIFACT_MANIFEST_PATH]: Buffer.from('{"stale":true}'),
    }, [baseMb]);
    const missingBlobSha = fMissingBlob.commits.get(missingBlobHead)!.files.get(ARTIFACT_MANIFEST_PATH)!;
    fMissingBlob.hooks.onGetBlob = (bSha) => (
      bSha === missingBlobSha ? Response.json({ message: 'Not Found' }, { status: 404 }) : undefined
    );
    fMissingBlob.setEtag('W/"etag-missing-manifest-blob"');
    const resMb = await fMissingBlob.service.inspectBranchWithDelta(alice, 'conn-1');
    expect(resMb.status).toMatchObject({
      state: 'drifted',
      reasonCode: 'FOREIGN_BRANCH_CONTENT',
      lastFactoryCommitSha: baseMb,
      observedHeadSha: missingBlobHead,
    });

    // 3. putArtifact invokes onFastForwardCommitted AFTER releasing its branch lock so hydration can re-enter without deadlocking
    const fastForwardEvents: Array<{ connectionId: string; headSha: string; treeCount: number }> = [];
    const pendingHydrations: Promise<void>[] = [];
    let fPut!: ReturnType<typeof createFixture>;
    fPut = createFixture({
      onFastForwardCommitted: (requester, connectionId, headSha) => {
        // Re-enter a locked artifactGitHub method to prove the lock was already released!
        pendingHydrations.push(
          fPut.service.listMetadataTree(requester, connectionId, headSha).then((entries) => {
            fastForwardEvents.push({ connectionId, headSha, treeCount: entries.length });
          }),
        );
      },
    });
    fPut.enableCompare(true);
    const initPut = await fPut.service.ensureBranch(alice, 'conn-1');
    const basePut = initPut.lastFactoryCommitSha!;
    const basePutManifest = fPut.blobs.get(fPut.commits.get(basePut)!.files.get(ARTIFACT_MANIFEST_PATH)!)!;
    let raced = false;
    let racedHead = '';
    const origPatch = fPut.hooks.onPatchRef;
    fPut.hooks.onPatchRef = () => {
      if (!raced) {
        raced = true;
        racedHead = fPut.seedBranch(branchName, {
          [ARTIFACT_MANIFEST_PATH]: basePutManifest,
          'runs/r-intervening.json': JSON.stringify(sampleRunSnapshot('r-intervening')),
        }, [basePut]);
        fPut.setEtag('W/"etag-put-raced"');
        return Response.json({ errors: [{ type: 'UNPROCESSABLE', message: 'beforeOid mismatch' }] });
      }
      return origPatch?.(branchName, {});
    };

    const uploaded = await fPut.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-ff-hook',
      namespace: 'attachments',
      requestId: 'req-ff-hook',
      repositoryPath: 'attachments/33333333-3333-4333-8333-333333333333.png',
      displayName: 'ff.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Upload after intervening run commit',
    });
    await Promise.all(pendingHydrations);
    expect(racedHead).toMatch(/^[0-9a-f]{40}$/);
    expect(fastForwardEvents).toEqual([
      { connectionId: 'conn-1', headSha: uploaded.effect.commitSha!, treeCount: 1 },
    ]);

    // When a subsequent retry fails after fast-forwarding, onFastForwardCommitted still fires with the fast-forwarded headSha
    fastForwardEvents.length = 0;
    pendingHydrations.length = 0;
    let failOnSecondRace = 0;
    let ffHeadBeforeFail = '';
    fPut.hooks.onPatchRef = () => {
      failOnSecondRace += 1;
      if (failOnSecondRace === 1) {
        ffHeadBeforeFail = fPut.seedBranch(branchName, {
          [ARTIFACT_MANIFEST_PATH]: basePutManifest,
          'attachments/33333333-3333-4333-8333-333333333333.png': samplePng,
          'runs/r-intervening.json': JSON.stringify(sampleRunSnapshot('r-intervening')),
          'work-items/77.json': JSON.stringify(sampleWorkItemMetadata('77')),
        }, [uploaded.effect.commitSha!]);
        fPut.setEtag('W/"etag-put-raced-2"');
        return Response.json({ errors: [{ type: 'UNPROCESSABLE', message: 'beforeOid mismatch' }] });
      }
      return Response.json({ message: 'Conflict' }, { status: 409 });
    };
    await expect(fPut.service.putArtifact(alice, 'conn-1', {
      scopeId: 'batch-ff-hook-2',
      namespace: 'attachments',
      requestId: 'req-ff-hook-2',
      repositoryPath: 'attachments/44444444-4444-4444-8444-444444444444.png',
      displayName: 'ff2.png',
      mimeType: 'image/png',
      bytes: samplePng,
      commitMessage: 'Upload failing after fast-forward',
    })).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
    await Promise.all(pendingHydrations);
    expect(fastForwardEvents).toEqual([
      { connectionId: 'conn-1', headSha: ffHeadBeforeFail, treeCount: 2 },
    ]);
  });
});
