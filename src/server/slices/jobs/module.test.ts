import { createHash } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactBranchStatus } from '../../../shared/slices/artifacts/schemas.js';
import {
  JobDto,
  JobExecutionDto,
  JobsListResponse,
  JobsSyncResponse,
} from '../../../shared/slices/jobs/schemas.js';
import {
  serializeJobVersionYaml,
  serializeJobYaml,
  type JobContractDocument,
  type JobVersionYamlDocument,
  type JobYamlDocument,
} from '../../../shared/slices/jobs/yaml-schema.js';
import { ApiFailure } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import {
  ArtifactStaleHeadError,
  type ArtifactGitHubService,
  type CommitArtifactsInput,
} from '../artifacts/module.js';
import type { FactoryManagedJobExecutor } from './runtimes/factory-managed.js';
import type { GitHubManagedJobExecutor } from './runtimes/github-managed.js';
import { createJobsModule } from './module.js';
import type { JobConnectionInfo } from './sync.js';

const sha = (ch: string) => ch.repeat(40);
const gitBlobSha = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

const requester = { id: 'u1' };

const baseContract: JobContractDocument = {
  cron: '30 7 * * 1-5',
  timezone: 'UTC',
  targetBranch: 'main',
  model: 'claude-sonnet-4.5',
  reasoningEffort: 'medium',
  runtime: 'factory_managed',
  skills: [],
  mcpServers: [],
  outputPolicy: 'draft_issues',
};

const defaultConnections: JobConnectionInfo[] = [
  { id: 'c1', repoId: 'r1', name: 'org/repo-one', provider: 'github', host: 'github.com' },
  { id: 'c2', repoId: 'r2', name: 'org/ado-repo', provider: 'azure_devops', host: 'dev.azure.com' },
];

function makeDb() {
  const db = openMigratedTestDb();
  db.exec(`
    INSERT INTO users VALUES ('u1');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i2','u1','azure_devops','dev.azure.com','77');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('r1','github','github.com','1','101','https://github.com/org/repo-one');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('r2','azure_devops','dev.azure.com','org','202','https://dev.azure.com/org/proj/_git/ado-repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c2','r2','u1','i2',1);
  `);
  return db;
}

class InMemoryBranch {
  headSha = sha('1');
  files = new Map<string, Buffer>();
  counter = 1;

  advanceHead() {
    this.counter += 1;
    this.headSha = this.counter.toString(16).padStart(40, '0');
    return this.headSha;
  }

  branchStatus(connectionId: string): ArtifactBranchStatus {
    return {
      connectionId,
      branchName: 'software-factory-artifacts-alice',
      ownerAlias: 'alice',
      state: 'ready',
      reasonCode: null,
      rootCommitSha: sha('0'),
      lastFactoryCommitSha: this.headSha,
      observedHeadSha: this.headSha,
      lastVerifiedAt: '2026-12-10T08:00:00.000Z',
    };
  }

  asService(): Pick<
    ArtifactGitHubService,
    'commitArtifacts' | 'getBranchStatus' | 'syncBranch' | 'listNamespaceTree' | 'readBlobBySha'
    | 'checkJobCreation' | 'unsettledJobDefinition' | 'hasArtifactWrite'
  > {
    return {
      getBranchStatus: (_req, connectionId) => this.branchStatus(connectionId),
      hasArtifactWrite: () => false,
      unsettledJobDefinition: () => undefined,
      checkJobCreation: async () => 'missing',
      syncBranch: async (_req, connectionId) => this.branchStatus(connectionId),
      listNamespaceTree: async (_req, _connId, namespace) => {
        const prefix = `${namespace}/`;
        return {
          commitSha: this.headSha,
          entries: [...this.files.entries()]
            .filter(([path]) => path.startsWith(prefix))
            .map(([path, bytes]) => ({ path, sha: gitBlobSha(bytes), size: bytes.byteLength })),
        };
      },
      readBlobBySha: async (_req, _connId, blobSha) => {
        for (const bytes of this.files.values()) {
          if (gitBlobSha(bytes) === blobSha) return bytes;
        }
        throw new ApiFailure('NOT_FOUND');
      },
      commitArtifacts: async (_req, connectionId, input: CommitArtifactsInput) => {
        if (input.expectedBaseSha && input.expectedBaseSha !== this.headSha) {
          throw new ArtifactStaleHeadError(connectionId, input.expectedBaseSha, this.headSha);
        }
        const fileShas: Record<string, string> = {};
        for (const file of input.files) {
          this.files.set(file.repositoryPath, file.bytes);
          fileShas[file.repositoryPath] = gitBlobSha(file.bytes);
        }
        const commitSha = this.advanceHead();
        return {
          effect: {} as never,
          branch: {
            connectionId,
            state: 'ready',
            lastFactoryCommitSha: commitSha,
            observedHeadSha: commitSha,
          } as never,
          connection: {} as never,
          commitSha,
          fileShas,
        };
      },
    };
  }
}

const openDbs: SQLite.Database[] = [];
afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()!.close();
  }
});

describe('createJobsModule', () => {
  it('assembles full JobsPort lifecycle (list, sync, create, updateContract, saveVersion, setStatus, runNow, publishDraft, discardDraft, delete)', async () => {
    const db = makeDb();
    openDbs.push(db);
    let currentMs = Date.parse('2026-12-10T09:00:00.000Z');
    const branch = new InMemoryBranch();

    const factoryManaged: FactoryManagedJobExecutor = {
      checkAvailability: vi.fn(async () => {}),
      execute: vi.fn(async () => ({
        outcome: 'needs_decision' as const,
        summary: 'Staged 2 drafts.',
        credits: 1.5,
        inputSnapshot: {
          targetBranch: 'main',
          instructionsDigest: 'a'.repeat(64),
          contextSummary: '5 open PRs',
          contextDigest: 'b'.repeat(64),
        },
        output: {
          reportMarkdown: '## Findings\nTwo items.',
          truncated: false,
        },
        drafts: [
          {
            id: 'draft-1',
            kind: 'issue' as const,
            title: 'Issue one',
            summary: 'First issue',
            body: 'Body one',
            labels: ['bug'],
            status: 'pending' as const,
            publishedAt: null,
            publishedUrl: null,
            publishedNumber: null,
          },
          {
            id: 'draft-2',
            kind: 'issue' as const,
            title: 'Issue two',
            summary: 'Second issue',
            body: 'Body two',
            labels: [],
            status: 'pending' as const,
            publishedAt: null,
            publishedUrl: null,
            publishedNumber: null,
          },
        ],
      })),
    };
    const githubManaged: GitHubManagedJobExecutor = {
      checkAvailability: vi.fn(async () => {}),
      launch: vi.fn(async () => ({ issueNumber: 1, issueUrl: 'https://github.com/org/repo-one/issues/1' })),
      reconcileMarkerIssue: vi.fn(async () => null),
      poll: vi.fn(async ({ externalRef }) => ({ done: false as const, externalRef })),
    };
    const createIssue = vi.fn(async () => ({
      number: 501,
      url: 'https://github.com/org/repo-one/issues/501',
    }));

    const jobsModule = createJobsModule({
      db,
      artifacts: branch.asService(),
      listConnections: () => defaultConnections,
      resolveRepository: async () => null,
      resolveCopilotToken: async () => null,
      createIssue,
      factoryManaged,
      githubManaged,
      now: () => currentMs,
      randomHex: () => 'deadbe',
    });

    // 1. Initial list returns both repositories (GitHub with branch status, ADO with null branch) and no jobs.
    const initialList = await jobsModule.port.list(requester);
    expect(Value.Check(JobsListResponse, initialList)).toBe(true);
    expect(initialList.items).toEqual([]);
    expect(initialList.repositories).toHaveLength(2);
    expect(initialList.repositories[0]?.artifactBranch?.state).toBe('ready');
    expect(initialList.repositories[1]?.artifactBranch).toBeNull();

    // 2. Sync all syncs the GitHub connection.
    const syncedAll = await jobsModule.port.sync(requester, {});
    expect(Value.Check(JobsSyncResponse, syncedAll)).toBe(true);
    expect(syncedAll.syncedCount).toBe(1);

    // 3. Create a job.
    currentMs += 1_000;
    const created = await jobsModule.port.create(requester, 'c1', {
      requestId: 'req-create-1',
      name: 'Nightly CI Triage',
      description: 'Triage CI failures',
      contract: baseContract,
      instructions: 'Inspect failing runs and propose fixes.',
    });
    expect(Value.Check(JobDto, created)).toBe(true);
    expect(created.id).toBe('nightly-ci-triage');
    expect(created.currentVersion).toBe(1);

    // 4. Update contract.
    currentMs += 1_000;
    const updated = await jobsModule.port.updateContract(requester, 'c1', created.id, {
      requestId: 'req-contract-1',
      expectedUpdatedAt: created.updatedAt,
      contract: { ...baseContract, cron: '0 8 * * *' },
    });
    expect(updated.contract.cron).toBe('0 8 * * *');

    // 5. Save v2 instructions.
    currentMs += 1_000;
    const v2 = await jobsModule.port.saveVersion(requester, 'c1', created.id, {
      requestId: 'req-v2-1',
      expectedVersion: 1,
      note: 'Add flake filter',
      instructions: 'Inspect failing runs and deduplicate flakes.',
    });
    expect(v2.currentVersion).toBe(2);
    expect(v2.versions).toHaveLength(2);

    // 6. Pause and resume status.
    currentMs += 1_000;
    const paused = await jobsModule.port.setStatus(requester, 'c1', created.id, {
      requestId: 'req-status-1',
      expectedUpdatedAt: v2.updatedAt,
      status: 'paused',
    });
    expect(paused.status).toBe('paused');

    currentMs += 1_000;
    const resumed = await jobsModule.port.setStatus(requester, 'c1', created.id, {
      requestId: 'req-status-2',
      expectedUpdatedAt: paused.updatedAt,
      status: 'active',
    });
    expect(resumed.status).toBe('active');

    // 7. Trigger manual runNow and wait for background completion.
    currentMs += 1_000;
    const execution = await jobsModule.port.runNow(requester, 'c1', created.id, {
      requestId: 'req-run-1',
    });
    expect(Value.Check(JobExecutionDto, execution)).toBe(true);
    expect(execution.outcome).toBe('running');

    await vi.waitFor(async () => {
      const listed = await jobsModule.port.list(requester);
      expect(listed.items[0]?.executions[0]?.outcome).toBe('needs_decision');
    });
    const { waiting, endedSince } = jobsModule.desktop;
    expect(waiting(requester)).toMatchObject([{ jobId: created.id, name: created.name, drafts: 2, runNumber: 1 }]);

    // 8. Publish draft-1 and discard draft-2.
    currentMs += 1_000;
    const afterPublish = await jobsModule.port.publishDraft(
      requester,
      'c1',
      created.id,
      execution.runKey,
      'draft-1',
      { requestId: 'req-pub-1' },
    );
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(afterPublish.executions[0]?.drafts[0]).toMatchObject({
      id: 'draft-1',
      status: 'published',
      publishedNumber: 501,
      publishedUrl: 'https://github.com/org/repo-one/issues/501',
    });
    expect(afterPublish.executions[0]?.outcome).toBe('needs_decision');
    expect(waiting(requester)).toMatchObject([{ jobId: created.id, drafts: 1, runNumber: 1 }]);

    currentMs += 1_000;
    const afterDiscard = await jobsModule.port.discardDraft(
      requester,
      'c1',
      created.id,
      execution.runKey,
      'draft-2',
      { requestId: 'req-disc-1' },
    );
    expect(afterDiscard.executions[0]?.drafts[1]?.status).toBe('discarded');
    expect(afterDiscard.executions[0]?.outcome).toBe('succeeded');
    expect(waiting(requester)).toEqual([]);
    expect(endedSince(requester, execution.startedAt)).toEqual([]);

    // 9. Sync single connection after external seed picks up remote job.
    const remoteJob: JobYamlDocument = {
      schemaVersion: 1,
      kind: 'software-factory-job',
      id: 'remote-job',
      name: 'Remote Job',
      description: 'Added on another instance',
      status: 'active',
      currentVersion: 1,
      createdAt: '2026-12-10T09:05:00.000Z',
      updatedAt: '2026-12-10T09:05:00.000Z',
      deletedAt: null,
      contract: baseContract,
    };
    const remoteVersion: JobVersionYamlDocument = {
      schemaVersion: 1,
      kind: 'software-factory-job-version',
      jobId: 'remote-job',
      version: 1,
      savedAt: remoteJob.createdAt,
      note: 'Initial',
      contractSnapshot: baseContract,
      instructions: 'Do remote work.',
    };
    branch.files.set('jobs/remote-job/job.yaml', serializeJobYaml(remoteJob));
    branch.files.set('jobs/remote-job/versions/v1.yaml', serializeJobVersionYaml(remoteVersion));
    branch.advanceHead();

    const syncedOne = await jobsModule.port.sync(requester, { connectionId: 'c1' });
    expect(syncedOne.syncedCount).toBe(1);
    expect(syncedOne.items.map((item) => item.id).sort()).toEqual(['nightly-ci-triage', 'remote-job']);

    // Re-syncing an unchanged single connection reports syncedCount: 0.
    const syncedAgain = await jobsModule.port.sync(requester, { connectionId: 'c1' });
    expect(syncedAgain.syncedCount).toBe(0);

    // 10. Delete job.
    currentMs += 1_000;
    const deleted = await jobsModule.port.delete(requester, 'c1', created.id, {
      requestId: 'req-del-1',
      expectedUpdatedAt: resumed.updatedAt,
    });
    expect(deleted).toEqual({ deleted: true });

    const finalList = await jobsModule.port.list(requester);
    expect(finalList.items.map((item) => item.id)).toEqual(['remote-job']);

    await jobsModule.recoverInterrupted(requester);
    await jobsModule.tick(requester);
    await jobsModule.close();
  });

  it('constructs default executors with optional hooks, uses custom getConnection, and omits disconnected jobs from list', async () => {
    const db = makeDb();
    openDbs.push(db);
    const branch = new InMemoryBranch();
    let visibleConnections = defaultConnections;

    const jobsModule = createJobsModule({
      db,
      artifacts: branch.asService(),
      listConnections: () => visibleConnections,
      getConnection: (_req, connectionId) => visibleConnections.find((item) => item.id === connectionId),
      resolveRepository: async () => null,
      resolveCopilotToken: async () => null,
      createIssue: async () => ({ number: 1, url: 'https://github.com/org/repo-one/issues/1' }),
      findIssueByMarker: async () => null,
      readDocumentation: async () => [],
      createRuntime: vi.fn() as never,
      fetcher: fetch,
      maxConcurrentLocalRuns: 1,
    });

    const synced = await jobsModule.port.sync(requester);
    expect(synced.syncedCount).toBe(1);

    await jobsModule.port.create(requester, 'c1', {
      requestId: 'req-default-1',
      name: 'Orphanable Job',
      description: 'Will be hidden if connection is disconnected',
      contract: baseContract,
      instructions: 'Inspect repo.',
    });
    expect((await jobsModule.port.list(requester)).items).toHaveLength(1);

    // Simulate c1 being disconnected from active connections; list filters it cleanly.
    visibleConnections = [defaultConnections[1]!];
    const filtered = await jobsModule.port.list(requester);
    expect(filtered.items).toEqual([]);
    await jobsModule.close();
  });

  it('constructs default executors with minimal dependencies', async () => {
    const db = makeDb();
    openDbs.push(db);
    const branch = new InMemoryBranch();

    const jobsModule = createJobsModule({
      db,
      artifacts: branch.asService(),
      listConnections: () => defaultConnections,
      resolveRepository: async () => null,
      resolveCopilotToken: async () => null,
      createIssue: async () => ({ number: 1, url: 'https://github.com/org/repo-one/issues/1' }),
    });

    const listed = await jobsModule.port.list(requester);
    expect(listed.items).toEqual([]);
    await jobsModule.close();
  });
});
