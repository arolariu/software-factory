import { expect, test } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { buildApp } from '../../../server/core/app.js';
import { ApiFailure } from '../../../server/core/http/problems.js';
import { openCredentialVault } from '../../../server/slices/identity/credentials.js';
import { createRegistry } from '../../../server/slices/identity/github-hosts.js';
import { createConfiguredPortal } from '../../../server/core/composition/portal.js';
import { createJobsModule } from '../../../server/slices/jobs/module.js';
import type { FactoryManagedJobClient } from '../../../server/slices/jobs/runtimes/factory-managed.js';
import { migrate } from '../../../server/core/persistence/migrations.js';
import { openDatabase } from '../../../server/core/persistence/open.js';
import {
  createArtifactBranchStore,
  createArtifactEffectStore,
  createArtifactGitHubService,
} from '../../../server/slices/artifacts/module.js';
import { serializeJobVersionYaml, serializeJobYaml } from '../../../shared/slices/jobs/yaml-schema.js';

interface FakeCommit {
  sha: string;
  treeSha: string;
  parentSha: string | null;
  verified: boolean;
  authorId: number;
  files: Map<string, Buffer>;
  changedFiles: Array<{ filename: string; status: 'added' | 'modified'; patch: string }>;
}

function gitBlobSha(bytes: Buffer): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function shaFromSeed(seed: string): string {
  return createHash('sha1').update(seed).digest('hex');
}

function createFakeGitHubArtifactRepo() {
  const commits = new Map<string, FakeCommit>();
  const blobs = new Map<string, Buffer>();
  const treeToCommit = new Map<string, string>();
  const publishedIssues: Array<{ number: number; title: string; body: string; labels: string[] }> = [];
  let headSha: string | null = null;
  let commitSeq = 0;

  function storeBlob(bytes: Buffer): string {
    const sha = gitBlobSha(bytes);
    blobs.set(sha, bytes);
    return sha;
  }

  function addCommit(params: {
    parentSha: string | null;
    updates: Record<string, Buffer>;
    verified: boolean;
    authorId: number;
  }): FakeCommit {
    commitSeq += 1;
    const prevFiles = params.parentSha ? new Map(commits.get(params.parentSha)!.files) : new Map<string, Buffer>();
    const changedFiles: Array<{ filename: string; status: 'added' | 'modified'; patch: string }> = [];

    for (const [filePath, bytes] of Object.entries(params.updates)) {
      const prior = prevFiles.get(filePath);
      storeBlob(bytes);
      prevFiles.set(filePath, bytes);
      const beforeText = prior ? prior.toString('utf8') : '';
      const afterText = bytes.toString('utf8');
      const patchLines = [
        ...beforeText.split('\n').filter(Boolean).slice(0, 3).map((line) => `-${line}`),
        ...afterText.split('\n').filter(Boolean).slice(0, 5).map((line) => `+${line}`),
      ];
      changedFiles.push({
        filename: filePath,
        status: prior ? 'modified' : 'added',
        patch: `@@ -1,1 +1,1 @@\n${patchLines.join('\n')}`,
      });
    }

    const sha = shaFromSeed(`commit-${commitSeq}-${params.authorId}-${Object.keys(params.updates).join(',')}`);
    const treeSha = shaFromSeed(`tree-${commitSeq}-${sha}`);
    const commit: FakeCommit = {
      sha,
      treeSha,
      parentSha: params.parentSha,
      verified: params.verified,
      authorId: params.authorId,
      files: prevFiles,
      changedFiles,
    };
    commits.set(sha, commit);
    treeToCommit.set(treeSha, sha);
    headSha = sha;
    return commit;
  }

  // Seed initial orphan artifact branch with valid manifest.json.
  const manifestBytes = Buffer.from(
    `${JSON.stringify({
      schemaVersion: 1,
      kind: 'software-factory-artifacts',
      ownerAlias: 'me',
      provider: 'github',
      repositoryId: '91',
      namespaces: {
        attachments: { path: 'attachments', immutability: 'append-only' },
        jobs: { path: 'jobs', immutability: 'versioned-reviewed' },
        workers: { path: 'workers', immutability: 'versioned-hash-pinned' },
      },
      createdAt: '2026-12-10T00:00:00.000Z',
    }, null, 2)}\n`,
    'utf8',
  );
  addCommit({
    parentSha: null,
    updates: { 'manifest.json': manifestBytes },
    verified: true,
    authorId: 42,
  });

  function pushExternalCommit(params: {
    updates: Record<string, Buffer>;
    verified: boolean;
    authorId: number;
  }): FakeCommit {
    return addCommit({
      parentSha: headSha,
      updates: params.updates,
      verified: params.verified,
      authorId: params.authorId,
    });
  }

  function listCommitsBetween(baseSha: string, targetSha: string): FakeCommit[] | null {
    const chain: FakeCommit[] = [];
    let cursor: string | null = targetSha;
    while (cursor && cursor !== baseSha) {
      const entry = commits.get(cursor);
      if (!entry) return null;
      chain.unshift(entry);
      cursor = entry.parentSha;
    }
    if (cursor !== baseSha) return null;
    return chain;
  }

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);

    if (url.pathname === '/user' && method === 'GET') {
      return Response.json({ id: 42, login: 'me' });
    }
    if (url.pathname === '/repos/me/factory-demo' && method === 'GET') {
      return Response.json({
        id: 91,
        node_id: 'R_kgDO91',
        private: true,
        name: 'factory-demo',
        full_name: 'me/factory-demo',
        default_branch: 'main',
        owner: { id: 42, login: 'me' },
        permissions: { push: true },
      });
    }
    if (url.pathname === '/repos/me/factory-demo/labels' && method === 'GET') {
      return Response.json([{ name: 'ci' }]);
    }
    if (url.pathname === '/user/installations' && method === 'GET') {
      return Response.json({
        installations: [{ id: 13, account: { id: 42 }, permissions: { issues: 'write', pull_requests: 'write' } }],
      });
    }
    if (url.pathname === '/user/installations/13/repositories' && method === 'GET') {
      return Response.json({ repositories: [{ id: 91 }] });
    }
    if (url.pathname === '/repos/me/factory-demo/git/ref/heads/software-factory-artifacts-me' && method === 'GET') {
      if (!headSha) return new Response('', { status: 404 });
      const etag = `"etag-${headSha}"`;
      if (headers.get('if-none-match') === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      return Response.json({ object: { sha: headSha } }, { headers: { etag } });
    }
    if (url.pathname === '/graphql' && method === 'POST') {
      const payload = JSON.parse(String(init?.body)) as {
        variables?: {
          input?: {
            expectedHeadOid?: string;
            fileChanges?: { additions?: Array<{ path: string; contents: string }> };
          };
        };
      };
      const inputData = payload.variables?.input;
      if (!inputData || inputData.expectedHeadOid !== headSha) {
        return Response.json({
          errors: [{ type: 'UNPROCESSABLE', message: 'ExpectedHeadOid mismatch' }],
        });
      }
      const updates: Record<string, Buffer> = {};
      for (const addition of inputData.fileChanges?.additions ?? []) {
        updates[addition.path] = Buffer.from(addition.contents, 'base64');
      }
      const created = addCommit({
        parentSha: headSha,
        updates,
        verified: true,
        authorId: 42,
      });
      return Response.json({
        data: { createCommitOnBranch: { commit: { oid: created.sha } } },
      });
    }
    if (url.pathname.startsWith('/repos/me/factory-demo/git/commits/') && method === 'GET') {
      const sha = url.pathname.slice('/repos/me/factory-demo/git/commits/'.length);
      const entry = commits.get(sha);
      if (!entry) return new Response('', { status: 404 });
      return Response.json({
        sha: entry.sha,
        tree: { sha: entry.treeSha },
        parents: entry.parentSha ? [{ sha: entry.parentSha }] : [],
      });
    }
    if (url.pathname.startsWith('/repos/me/factory-demo/commits/') && method === 'GET') {
      const sha = url.pathname.slice('/repos/me/factory-demo/commits/'.length);
      const entry = commits.get(sha);
      if (!entry) return new Response('', { status: 404 });
      return Response.json({
        sha: entry.sha,
        parents: entry.parentSha ? [{ sha: entry.parentSha }] : [],
        author: { id: entry.authorId, login: entry.authorId === 42 ? 'me' : 'collaborator' },
        committer: { id: entry.authorId, login: entry.authorId === 42 ? 'me' : 'collaborator' },
        commit: { verification: { verified: entry.verified } },
      });
    }
    if (url.pathname.startsWith('/repos/me/factory-demo/git/trees/') && method === 'GET') {
      const treeSha = url.pathname.slice('/repos/me/factory-demo/git/trees/'.length);
      const commitSha = treeToCommit.get(treeSha);
      const entry = commitSha ? commits.get(commitSha) : undefined;
      if (!entry) return new Response('', { status: 404 });
      if (url.searchParams.get('recursive') === '1') {
        const tree = [...entry.files.entries()].map(([path, bytes]) => ({
          path,
          type: 'blob',
          sha: gitBlobSha(bytes),
          size: bytes.length,
        }));
        return Response.json({ sha: treeSha, truncated: false, tree });
      }
      const seenDirs = new Set<string>();
      const topLevel: Array<{ path: string; type: string; sha: string; size?: number }> = [];
      for (const [path, bytes] of entry.files.entries()) {
        const slash = path.indexOf('/');
        if (slash === -1) {
          topLevel.push({ path, type: 'blob', sha: gitBlobSha(bytes), size: bytes.length });
        } else {
          const dir = path.slice(0, slash);
          if (!seenDirs.has(dir)) {
            seenDirs.add(dir);
            topLevel.push({ path: dir, type: 'tree', sha: shaFromSeed(`${treeSha}/${dir}`) });
          }
        }
      }
      return Response.json({ sha: treeSha, truncated: false, tree: topLevel });
    }
    if (url.pathname.startsWith('/repos/me/factory-demo/git/blobs/') && method === 'GET') {
      const blobSha = url.pathname.slice('/repos/me/factory-demo/git/blobs/'.length);
      const bytes = blobs.get(blobSha);
      if (!bytes) return new Response('', { status: 404 });
      return Response.json({
        sha: blobSha,
        size: bytes.length,
        encoding: 'base64',
        content: bytes.toString('base64'),
      });
    }
    const contentsPrefix = '/repos/me/factory-demo/contents/';
    if (url.pathname.startsWith(contentsPrefix) && method === 'GET') {
      const filePath = decodeURIComponent(url.pathname.slice(contentsPrefix.length));
      const refSha = url.searchParams.get('ref') ?? headSha ?? '';
      const entry = commits.get(refSha);
      const bytes = entry?.files.get(filePath);
      if (!bytes) return new Response('', { status: 404 });
      return Response.json({ type: 'file', sha: gitBlobSha(bytes) });
    }
    const comparePrefix = '/repos/me/factory-demo/compare/';
    if (url.pathname.startsWith(comparePrefix) && method === 'GET') {
      const range = decodeURIComponent(url.pathname.slice(comparePrefix.length));
      const [baseSha, targetSha] = range.split('...');
      if (!baseSha || !targetSha) return new Response('', { status: 404 });
      const chain = listCommitsBetween(baseSha, targetSha);
      if (!chain) return new Response('', { status: 404 });
      const byFile = new Map<string, { filename: string; status: 'added' | 'modified'; patch: string }>();
      for (const c of chain) {
        for (const f of c.changedFiles) {
          const prior = byFile.get(f.filename);
          byFile.set(f.filename, {
            filename: f.filename,
            status: prior?.status === 'added' ? 'added' : f.status,
            patch: f.patch,
          });
        }
      }
      return Response.json({
        status: chain.length > 0 ? 'ahead' : 'identical',
        ahead_by: chain.length,
        commits: chain.map((c) => ({
          sha: c.sha,
          parents: c.parentSha ? [{ sha: c.parentSha }] : [],
          author: { id: c.authorId, login: c.authorId === 42 ? 'me' : 'collaborator' },
          committer: { id: c.authorId, login: c.authorId === 42 ? 'me' : 'collaborator' },
          commit: { verification: { verified: c.verified } },
        })),
        files: [...byFile.values()],
      });
    }
    // Factory-managed repo context reads
    if (url.pathname === '/repos/me/factory-demo/pulls' && method === 'GET') {
      return Response.json([
        { number: 11, title: 'Refactor auth session checks', user: { login: 'me' }, draft: false, updated_at: '2026-12-10T08:00:00Z', labels: [] },
      ]);
    }
    if (url.pathname === '/repos/me/factory-demo/issues' && method === 'GET') {
      return Response.json([
        { number: 7, title: 'Intermittent login timeout', updated_at: '2026-12-10T07:00:00Z', labels: [{ name: 'ci' }] },
      ]);
    }
    if (url.pathname === '/repos/me/factory-demo/actions/runs' && method === 'GET') {
      return Response.json({
        workflow_runs: [
          { id: 501, name: 'CI', conclusion: 'failure', head_branch: 'main', created_at: '2026-12-10T07:15:00Z', html_url: 'https://github.com/me/factory-demo/actions/runs/501' },
        ],
      });
    }
    if (url.pathname === '/repos/me/factory-demo/commits' && method === 'GET') {
      return Response.json([
        { sha: '1'.repeat(40), commit: { message: 'fix: retry session cookie', author: { date: '2026-12-10T06:30:00Z' } } },
      ]);
    }
    if (url.pathname === '/repos/me/factory-demo/issues' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { title: string; body?: string; labels?: string[] };
      const number = 142 + publishedIssues.length;
      publishedIssues.push({
        number,
        title: body.title,
        body: body.body ?? '',
        labels: body.labels ?? [],
      });
      return Response.json(
        {
          number,
          title: body.title,
          body: body.body ?? '',
          created_at: '2026-12-10T10:15:00Z',
          updated_at: '2026-12-10T10:15:00Z',
          user: { id: 42, login: 'me' },
          assignees: [],
        },
        { status: 201 },
      );
    }
    return new Response('', { status: 404 });
  };

  return {
    fetcher,
    pushExternalCommit,
    publishedIssues,
    getHeadSha: () => headSha,
    getCommitCount: () => commits.size,
  };
}

test('runs full scheduled jobs lifecycle across artifact branch, multi-instance sync, execution, draft publication, and drift review', async ({ page, context }) => {
  const listener = createServer();
  await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>((done, reject) => listener.close((error) => (error ? reject(error) : done())));
  const origin = `http://127.0.0.1:${port}`;

  const root = mkdtempSync(resolve('.playwright-jobs-e2e-'));
  const db = openDatabase(join(root, 'factory.sqlite'));
  migrate(db);
  const githubRepo = createFakeGitHubArtifactRepo();

  const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'fixture-app' }]);
  const vault = openCredentialVault(join(root, 'credentials.sqlite'), randomBytes(32));
  const auth = createConfiguredPortal(db, { origin, registry }, vault, randomBytes(32), githubRepo.fetcher);

  const artifactBranches = createArtifactBranchStore(db);
  const artifactEffects = createArtifactEffectStore(db);
  const artifactGitHub = createArtifactGitHubService({
    branches: artifactBranches,
    effects: artifactEffects,
    resolveOwnerAlias: auth.identity.resolveOwnerAlias,
    fetcher: githubRepo.fetcher,
    async resolve(requester, connectionId) {
      const connection = auth.identity.repositoryContext(connectionId, requester);
      if (!connection) throw new ApiFailure('NOT_FOUND');
      const { accessToken } = await auth.identity.readTokens(connection.grantId, requester);
      return { connection, token: accessToken, subject: connection.subject };
    },
  });

  const fakeCopilotRuntime = async (): Promise<FactoryManagedJobClient> => ({
    async start() {},
    async forceStop() {},
    async getAuthStatus() {
      return { isAuthenticated: true, authType: 'token', login: 'me' };
    },
    async listModels() {
      return [{ policy: { state: 'enabled' } }];
    },
    async createSession() {
      return {
        async sendAndWait() {
          return {
            data: {
              content: JSON.stringify({
                summary: 'Found 1 flaky login workflow failure for @alice.',
                reportMarkdown: '### Audit Report\n\nInvestigated failure for @alice.<script>alert(1)</script>',
                drafts: [
                  {
                    title: 'Fix flaky login timeout',
                    summary: 'Observed in CI run 501.',
                    body: 'Please follow up with @bob on login retry stability.',
                    labels: ['ci'],
                  },
                ],
              }),
            },
          };
        },
        rpc: {
          usage: {
            async getMetrics() {
              return { totalPremiumRequests: 1, totalNanoCredits: 1_500_000_000 };
            },
          },
        },
        async disconnect() {},
      };
    },
  });

  const jobsModule = createJobsModule({
    db,
    artifacts: artifactGitHub,
    listConnections(requester) {
      return auth.identity.connections(requester).items.flatMap((item) =>
        item.provider === 'github' || item.provider === 'azure_devops'
          ? [{ id: item.id, repoId: item.repoId, name: item.name, provider: item.provider, host: item.host }]
          : [],
      );
    },
    async resolveRepository(requester, connectionId) {
      const connection = auth.identity.repositoryContext(connectionId, requester);
      if (!connection) return null;
      const { accessToken } = await auth.identity.readTokens(connection.grantId, requester);
      return { connection, token: accessToken };
    },
    async resolveCopilotToken() {
      return 'fixture-copilot-token';
    },
    async readDocumentation() {
      return [];
    },
    createRuntime: fakeCopilotRuntime,
    async createIssue(requester, connectionId, input) {
      const created = await auth.portal.slices.issues.createIssue!(requester, connectionId, {
        title: input.title,
        body: input.body,
        ...(input.labels.length > 0 && { labels: input.labels }),
      });
      return { number: Number(created.issue.key), url: created.issue.url };
    },
    fetcher: githubRepo.fetcher,
  });

  const server = await buildApp({
    db,
    staticRoot: resolve('dist/web'),
    build: { revision: null, builtAt: null, runUrl: null },
    portal: {
      ...auth.portal,
      slices: {
        ...auth.portal.slices,
        artifacts: {
          getBranch: (requester, connectionId) => artifactGitHub.getBranchStatus(requester, connectionId),
          getDrift: artifactGitHub.getDriftDiff,
          initialize: (requester, connectionId) =>
            artifactGitHub.ensureBranch(requester, connectionId, { allowReinitAfterDelete: true }),
          recheck: (requester, connectionId) => artifactGitHub.inspectBranch(requester, connectionId),
          acknowledgeDrift: artifactGitHub.acknowledgeDrift,
        },
        jobs: jobsModule.port,
      },
    },
  });

  try {
    const { identity } = auth;
    const pre = identity.csrf(undefined).sessionId!;
    const person = {
      subject: '42',
      label: 'me',
      avatarUrl: null,
      tokens: { accessToken: 'fixture-access', refreshToken: null, expiresAt: null },
    };
    const signIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
    const signed = identity.persistAuthorization(pre, signIn.pending, signIn.registration, person).sessionId!;
    const principal = identity.resolveRequester(signed)!;
    const connect = identity.selectAuthorization(
      'github',
      { intent: 'connect', repositoryUrl: 'https://github.com/me/factory-demo' },
      signed,
      principal,
    );
    identity.persistAuthorization(signed, connect.pending, connect.registration, {
      ...person,
      repo: { id: '91', scope: '42', name: 'factory-demo', host: 'github.com', url: 'https://github.com/me/factory-demo' },
    });
    const connection = identity.connections(principal).items[0]!;
    const contextRecord = identity.repositoryContext(connection.id, principal)!;
    identity.markConnectionVerified(connection.id, principal, contextRecord.generation);
    await artifactGitHub.ensureBranch(principal, connection.id);

    await server.listen({ host: '127.0.0.1', port });
    await context.addCookies([{ name: 'factory_session', value: signed, url: origin, httpOnly: true, sameSite: 'Lax' }]);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/jobs`);
    await expect(page.getByRole('heading', { level: 1, name: 'Jobs' })).toBeVisible();
    await expect(page.getByText('No scheduled jobs yet')).toBeVisible();

    // 1. Create a new scheduled job persisted to the artifact branch (without localStorage).
    await page.getByRole('button', { name: 'New job', exact: true }).click();
    await page.getByLabel('Job name').fill('nightly-audit');
    await page.getByLabel('Short description').fill('Inspect failed CI workflows and stage draft issues.');
    await page.getByRole('group', { name: 'New job runtime' }).getByRole('button', { name: 'Factory-managed' }).click();
    await page.getByRole('group', { name: 'New job output policy' }).getByRole('button', { name: 'Draft issues' }).click();
    await page.getByLabel('Session instructions (Markdown · saved as v1)').fill('# Nightly Audit\n\nCheck failed runs.');
    await page.getByRole('button', { name: 'Create job', exact: true }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'nightly-audit' })).toBeVisible();
    expect(await page.evaluate(() => window.localStorage.length)).toBe(0);

    // 2. Reload page and confirm persistence without localStorage.
    await page.reload();
    await expect(page.getByRole('heading', { level: 2, name: 'nightly-audit' })).toBeVisible();
    expect(await page.evaluate(() => window.localStorage.length)).toBe(0);

    // 3. Edit contract and save.
    await page.getByLabel('Target branch').fill('release');
    await page.getByRole('button', { name: 'Save contract', exact: true }).click();
    await expect(page.getByText('Contract synced')).toBeVisible();

    // 4. Edit instructions, save v2, and inspect line diff.
    await page.getByLabel('Session instructions in Markdown').fill('# Nightly Audit\n\nCheck failed runs.\nGroup flaky suites.');
    await page.getByLabel('Version change note').fill('Add flake grouping');
    await page.getByRole('tab', { name: 'Last job runs' }).click();
    await page.getByRole('tab', { name: 'Instructions (v1)' }).click();
    await expect(page.getByLabel('Version change note')).toHaveValue('Add flake grouping');
    await expect(page.getByLabel('Session instructions in Markdown')).toHaveValue(/Group flaky suites\.$/);
    await page.getByRole('button', { name: 'Save as v2', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'Instructions (v2)' })).toBeVisible();
    await page.getByRole('tab', { name: /Diff v1 → v2/ }).click();
    const diffRegion = page.getByRole('region', { name: 'Instruction line diff' });
    await expect(diffRegion).toBeVisible();
    await expect(diffRegion).toContainText('Group flaky suites.');

    // 5. Simulate a second Software Factory instance committing a verified owner job, then click Sync.
    const secondJobContract = {
      cron: '0 8 * * *',
      timezone: 'UTC',
      targetBranch: 'main',
      model: '',
      reasoningEffort: 'medium' as const,
      runtime: 'factory_managed' as const,
      skills: [],
      mcpServers: [],
      outputPolicy: 'report_only' as const,
    };
    const notes = Array.from({ length: 130 }, (_, i) => `# Note ${i}\n`);
    const secondJobYaml = serializeJobYaml({
      schemaVersion: 1,
      kind: 'software-factory-job',
      id: 'second-instance-sweep',
      name: 'second-instance-sweep',
      description: 'Synced from second factory instance.',
      status: 'active',
      currentVersion: 1,
      createdAt: '2026-12-10T09:00:00.000Z',
      updatedAt: '2026-12-10T09:00:00.000Z',
      deletedAt: null,
      contract: secondJobContract,
    });
    const secondVersionYaml = serializeJobVersionYaml({
      schemaVersion: 1,
      kind: 'software-factory-job-version',
      jobId: 'second-instance-sweep',
      version: 1,
      savedAt: '2026-12-10T09:00:00.000Z',
      note: 'Created on second instance',
      contractSnapshot: secondJobContract,
      instructions: '# Second Instance Sweep\n\nReview open PRs.',
    });
    githubRepo.pushExternalCommit({
      verified: true,
      authorId: 42,
      updates: {
        'jobs/second-instance-sweep/job.yaml': Buffer.concat([Buffer.from(notes.join('')), secondJobYaml]),
        'jobs/second-instance-sweep/versions/v1.yaml': secondVersionYaml,
      },
    });
    await page.getByRole('button', { name: 'Sync', exact: true }).click();
    await expect(page.getByRole('button', { name: /second-instance-sweep/ })).toBeVisible();

    // 6. Run now -> inspect neutralized output & publish staged draft issue.
    await page.getByRole('button', { name: /nightly-audit/ }).click();
    await page.getByRole('button', { name: 'Run now', exact: true }).click();
    await page.getByRole('tab', { name: 'Last Run', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Latest execution' })).toContainText('Execution #1');
    await expect(page.getByRole('button', { name: 'Publish to GitHub', exact: true })).toBeVisible({ timeout: 15_000 });
    const inspector = page.getByRole('region', { name: 'Job inspector' });
    await expect(inspector).toContainText('Audit Report');
    await expect(inspector).toContainText(`@\u200Balice`);
    expect(await inspector.locator('script').count()).toBe(0);

    await page.getByRole('button', { name: 'Publish to GitHub', exact: true }).click();
    await expect(page.getByRole('link', { name: /#142/ })).toBeVisible();
    expect(githubRepo.publishedIssues).toHaveLength(1);
    expect(githubRepo.publishedIssues[0]!.title).toBe('Fix flaky login timeout');
    expect(githubRepo.publishedIssues[0]!.body).toContain(`@\u200Bbob`);
    expect(githubRepo.publishedIssues[0]!.body).not.toContain('fixture-access');
    expect(githubRepo.publishedIssues[0]!.body).not.toContain('fixture-copilot-token');

    // 7. Reversing the notes exceeds the edit budget without invalidating the YAML.
    const reviewedBase = githubRepo.getHeadSha();
    const driftedJobYaml = serializeJobYaml({
      schemaVersion: 1,
      kind: 'software-factory-job',
      id: 'second-instance-sweep',
      name: 'second-instance-sweep',
      description: 'Updated by collaborator review.',
      status: 'active',
      currentVersion: 1,
      createdAt: '2026-12-10T09:00:00.000Z',
      updatedAt: '2026-12-10T10:30:00.000Z',
      deletedAt: null,
      contract: secondJobContract,
    });
    githubRepo.pushExternalCommit({
      verified: false,
      authorId: 999,
      updates: {
        'jobs/second-instance-sweep/job.yaml': Buffer.concat([Buffer.from(notes.toReversed().join('')), driftedJobYaml]),
      },
    });
    await page.getByRole('button', { name: 'Sync', exact: true }).click();
    const branchBanner = page.getByRole('region', { name: 'Artifact branch status' });
    await expect(branchBanner).toBeVisible();
    await branchBanner.getByRole('button', { name: 'Review drift', exact: true }).click();
    const driftPanel = page.getByRole('dialog', { name: /^Drift review/ });
    await expect(driftPanel).toBeVisible();
    await expect(driftPanel).toContainText('jobs/second-instance-sweep/job.yaml');
    const acknowledge = driftPanel.getByRole('button', { name: 'Acknowledge drift', exact: true });
    await expect(acknowledge).toBeDisabled();
    await expect(driftPanel).toContainText('Diff unavailable');
    await expect(driftPanel.getByRole('link', { name: 'Compare on GitHub' }))
      .toHaveAttribute('href', `https://github.com/me/factory-demo/compare/${reviewedBase}..${githubRepo.getHeadSha()}`);
    await driftPanel.getByRole('checkbox', { name: /I reviewed/ }).check();
    await acknowledge.click();
    await expect(driftPanel).toBeHidden();
    await expect(branchBanner).toBeHidden();
    await page.getByRole('button', { name: /second-instance-sweep/ }).click();
    await expect(page.getByText('Updated by collaborator review.')).toBeVisible();
  } finally {
    await jobsModule.close();
    await server.close();
    await auth.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
