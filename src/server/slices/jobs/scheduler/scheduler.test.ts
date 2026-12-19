import { createHash } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import { context, logs, metrics, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import Value from 'typebox/value';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ArtifactBranchStatus } from '../../../../shared/slices/artifacts/schemas.js';
import * as calendar from '../../../../shared/slices/jobs/cron.js';
import { JobExecutionDto } from '../../../../shared/slices/jobs/schemas.js';
import {
  parseJobRunYaml,
  serializeJobRunYaml,
  serializeJobVersionYaml,
  serializeJobYaml,
  type JobContractDocument,
  type JobRunYamlDocument,
  type JobVersionYamlDocument,
  type JobYamlDocument,
} from '../../../../shared/slices/jobs/yaml-schema.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import {
  ArtifactStaleHeadError,
  type ArtifactGitHubService,
  type CommitArtifactsInput,
} from '../../artifacts/module.js';
import type { FactoryManagedJobExecutor, FactoryManagedJobResult } from '../runtimes/factory-managed.js';
import type { GitHubManagedJobExecutor } from '../runtimes/github-managed.js';
import { createJobScheduler } from './scheduler.js';
import { createJobStore } from '../store/store.js';
import { createJobSyncService, type JobConnectionInfo } from '../sync.js';
import { startBackendTelemetry } from '../../../core/telemetry/sdk.js';
import * as domainTelemetry from '../../../core/telemetry/domain.js';

const sha = (ch: string) => ch.repeat(40);
const gitBlobSha = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

const requester = { id: 'u1' };

const baseContract: JobContractDocument = {
  cron: '30 7 * * *',
  timezone: 'UTC',
  targetBranch: 'main',
  model: 'claude-sonnet-4.5',
  reasoningEffort: 'medium',
  runtime: 'factory_managed',
  skills: [],
  mcpServers: [],
  outputPolicy: 'draft_issues',
};

const githubContract: JobContractDocument = {
  ...baseContract,
  runtime: 'github_managed',
  outputPolicy: 'draft_pr',
};

const byocContract: JobContractDocument = {
  ...baseContract,
  runtime: 'byoc',
  skills: ['triage'],
  mcpServers: ['github-ci'],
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

class InMemoryArtifactBranch {
  headSha = sha('1');
  state: Extract<ArtifactBranchStatus, { branchName: string }>['state'] = 'ready';
  reasonCode: Extract<ArtifactBranchStatus, { branchName: string }>['reasonCode'] = null;
  files = new Map<string, Buffer>();
  blobs = new Map<string, Buffer>();
  commitCounter = 1;
  commitHistory: Array<{ commitSha: string; primaryPath: string; requestId: string; message: string }> = [];
  failNextCommitWithStaleHead: (() => void) | null = null;

  private writeFile(path: string, bytes: Buffer): string {
    const blobSha = gitBlobSha(bytes);
    this.files.set(path, bytes);
    this.blobs.set(blobSha, bytes);
    return blobSha;
  }

  seedJob(job: JobYamlDocument, version: JobVersionYamlDocument, runs: JobRunYamlDocument[] = []) {
    this.writeFile(`jobs/${job.id}/job.yaml`, serializeJobYaml(job));
    this.writeFile(`jobs/${job.id}/versions/v${version.version}.yaml`, serializeJobVersionYaml(version));
    for (const run of runs) {
      this.writeFile(`jobs/${job.id}/runs/${run.runKey}.yaml`, serializeJobRunYaml(run));
    }
    this.advanceHead();
  }

  seedFile(path: string, bytes: Buffer) {
    this.writeFile(path, bytes);
    this.advanceHead();
  }

  private advanceHead(): string {
    this.commitCounter += 1;
    this.headSha = this.commitCounter.toString(16).padStart(40, '0');
    return this.headSha;
  }

  readRun(jobId: string, runKey: string): JobRunYamlDocument | null {
    const bytes = this.files.get(`jobs/${jobId}/runs/${runKey}.yaml`);
    return bytes ? parseJobRunYaml(bytes) : null;
  }

  branchStatus(connectionId: string): ArtifactBranchStatus {
    return {
      connectionId,
      branchName: 'software-factory-artifacts-alice',
      ownerAlias: 'alice',
      state: this.state,
      reasonCode: this.reasonCode,
      rootCommitSha: sha('0'),
      lastFactoryCommitSha: this.state === 'ready' ? this.headSha : sha('0'),
      observedHeadSha: this.headSha,
      lastVerifiedAt: '2026-12-10T07:30:00.000Z',
    };
  }

  asService(): Pick<
    ArtifactGitHubService,
    'commitArtifacts' | 'getBranchStatus' | 'syncBranch' | 'listNamespaceTree' | 'readBlobBySha'
  > {
    return {
      getBranchStatus: (_requester, connectionId) => this.branchStatus(connectionId),
      syncBranch: async (_requester, connectionId) => this.branchStatus(connectionId),
      listNamespaceTree: async (_requester, _connectionId, namespace) => {
        const prefix = `${namespace}/`;
        const entries = [...this.files.entries()]
          .filter(([path]) => path.startsWith(prefix))
          .map(([path, bytes]) => ({ path, sha: gitBlobSha(bytes), size: bytes.byteLength }));
        return { commitSha: this.headSha, entries };
      },
      readBlobBySha: async (_requester, _connectionId, blobSha) => {
        const bytes = this.blobs.get(blobSha);
        if (bytes) return bytes;
        throw new ApiFailure('NOT_FOUND');
      },
      commitArtifacts: async (_requester, connectionId, input: CommitArtifactsInput) => {
        if (this.failNextCommitWithStaleHead) {
          const hook = this.failNextCommitWithStaleHead;
          this.failNextCommitWithStaleHead = null;
          hook();
          throw new ArtifactStaleHeadError(connectionId, input.expectedBaseSha ?? sha('0'), this.headSha);
        }
        if (this.state === 'drifted') {
          throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
        }
        if (this.state !== 'ready') {
          throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        }
        if (input.expectedBaseSha && input.expectedBaseSha !== this.headSha) {
          throw new ArtifactStaleHeadError(connectionId, input.expectedBaseSha, this.headSha);
        }
        const fileShas: Record<string, string> = {};
        for (const file of input.files) {
          fileShas[file.repositoryPath] = this.writeFile(file.repositoryPath, file.bytes);
        }
        const commitSha = this.advanceHead();
        this.commitHistory.push({
          commitSha,
          primaryPath: input.primaryPath,
          requestId: input.requestId,
          message: input.commitMessage,
        });
        return {
          effect: {} as never,
          branch: {
            connectionId,
            state: this.state,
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

function makeJobDoc(
  id: string,
  overrides: Partial<JobYamlDocument> = {},
): JobYamlDocument {
  return {
    schemaVersion: 1,
    kind: 'software-factory-job',
    id,
    name: id,
    description: `Job ${id}`,
    status: 'active',
    currentVersion: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    deletedAt: null,
    contract: baseContract,
    ...overrides,
  };
}

function makeVersionDoc(job: JobYamlDocument, version = 1): JobVersionYamlDocument {
  return {
    schemaVersion: 1,
    kind: 'software-factory-job-version',
    jobId: job.id,
    version,
    savedAt: job.createdAt,
    note: 'Initial version',
    contractSnapshot: job.contract,
    instructions: `Run instructions for ${job.id}`,
  };
}

function makeFactoryResult(overrides: Partial<FactoryManagedJobResult> = {}): FactoryManagedJobResult {
  return {
    outcome: 'needs_decision',
    summary: 'Found 1 actionable issue.',
    credits: 1.25,
    inputSnapshot: {
      targetBranch: 'main',
      instructionsDigest: 'a'.repeat(64),
      contextSummary: '2 open PRs, 3 open issues',
      contextDigest: 'b'.repeat(64),
    },
    output: {
      reportMarkdown: '## Summary\nEverything analyzed.',
      truncated: false,
    },
    drafts: [
      {
        id: 'draft-1',
        kind: 'issue',
        title: 'Fix flaky test',
        summary: 'Intermittent timeout',
        body: '## Details\nTimeout on CI.',
        labels: ['bug'],
        status: 'pending',
        publishedAt: null,
        publishedUrl: null,
        publishedNumber: null,
      },
    ],
    ...overrides,
  };
}

function makeDefaultExecutors() {
  const factoryManaged: FactoryManagedJobExecutor = {
    checkAvailability: vi.fn(async (_req, _conn, job) => {
      if (job.contract.outputPolicy === 'draft_pr') {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
    }),
    execute: vi.fn(async () => makeFactoryResult()),
  };
  const githubManaged: GitHubManagedJobExecutor = {
    checkAvailability: vi.fn(async (_req, _conn, job) => {
      if (job.contract.outputPolicy !== 'draft_pr') {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
    }),
    launch: vi.fn(async () => ({
      issueNumber: 42,
      issueUrl: 'https://github.com/org/repo-one/issues/42',
    })),
    reconcileMarkerIssue: vi.fn(async () => null),
    poll: vi.fn(async ({ externalRef }) => ({
      done: false as const,
      externalRef,
    })),
  };
  return { factoryManaged, githubManaged };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const openDbs: SQLite.Database[] = [];
afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()!.close();
  }
});

function createHarness(options: {
  branch?: InMemoryArtifactBranch;
  now?: () => number;
  factoryManaged?: FactoryManagedJobExecutor;
  githubManaged?: GitHubManagedJobExecutor;
  randomHex?: (bytes: number) => string;
  maxConcurrentLocalRuns?: number;
} = {}) {
  const db = makeDb();
  openDbs.push(db);
  const now = options.now ?? (() => Date.parse('2026-12-10T07:32:00.000Z'));
  const branch = options.branch ?? new InMemoryArtifactBranch();
  const artifacts = branch.asService();
  const store = createJobStore(db, now);
  const sync = createJobSyncService({
    artifacts,
    store,
    listConnections: () => defaultConnections,
    now,
  });
  const defaults = makeDefaultExecutors();
  const factoryManaged = options.factoryManaged ?? defaults.factoryManaged;
  const githubManaged = options.githubManaged ?? defaults.githubManaged;

  const scheduler = createJobScheduler({
    store,
    artifacts,
    sync,
    factoryManaged,
    githubManaged,
    listConnections: () => defaultConnections,
    now,
    ...(options.randomHex ? { randomHex: options.randomHex } : {}),
    ...(options.maxConcurrentLocalRuns !== undefined ? { maxConcurrentLocalRuns: options.maxConcurrentLocalRuns } : {}),
  });

  return { db, branch, artifacts, store, sync, scheduler, factoryManaged, githubManaged };
}

describe('createJobScheduler', () => {
  describe('cron due-slot claiming & 10-minute catch-up window', () => {
    it('claims the most recent due slot within 10 minutes, sets 45m lease, and executes asynchronously', async () => {
      let currentMs = Date.parse('2026-12-10T07:32:00.000Z');
      const gate = deferred<FactoryManagedJobResult>();
      const factoryManaged: FactoryManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        execute: vi.fn(() => gate.promise),
      };
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('nightly-triage', { contract: { ...baseContract, cron: '*/5 * * * *' } });
      branch.seedJob(job, makeVersionDoc(job));

      const { scheduler, store } = createHarness({
        branch,
        now: () => currentMs,
        factoryManaged,
      });

      await scheduler.tick(requester);

      // Should claim ONLY the most recent slot (07:30, NOT 07:25).
      const claimed = branch.readRun('nightly-triage', 'sched-20261210T0730Z');
      expect(claimed).not.toBeNull();
      expect(branch.readRun('nightly-triage', 'sched-20261210T0725Z')).toBeNull();
      expect(claimed).toMatchObject({
        jobId: 'nightly-triage',
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        claimedByInstanceId: store.instanceId(),
        startedAt: '2026-12-10T07:32:00.000Z',
        leaseExpiresAt: '2026-12-10T08:17:00.000Z',
        outcome: 'running',
      });
      expect(factoryManaged.execute).toHaveBeenCalledTimes(1);

      // Advance time and resolve execution.
      currentMs = Date.parse('2026-12-10T07:33:15.000Z');
      gate.resolve(makeFactoryResult());
      await vi.waitFor(() => {
        expect(branch.readRun('nightly-triage', 'sched-20261210T0730Z')?.outcome).toBe('needs_decision');
      });
      await scheduler.close();

      const finalized = branch.readRun('nightly-triage', 'sched-20261210T0730Z');
      expect(finalized).toMatchObject({
        outcome: 'needs_decision',
        finishedAt: '2026-12-10T07:33:15.000Z',
        durationSec: 75,
        credits: 1.25,
        summary: 'Found 1 actionable issue.',
      });
      expect(finalized?.drafts).toHaveLength(1);
    });

    it('never backfills slots older than 10 minutes and does not backfill earlier slots after latest ran', async () => {
      let currentMs = Date.parse('2026-12-10T07:45:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('morning-only', { contract: { ...baseContract, cron: '30 7 * * *' } });
      branch.seedJob(job, makeVersionDoc(job));

      const { scheduler, factoryManaged } = createHarness({
        branch,
        now: () => currentMs,
      });

      await scheduler.tick(requester);
      expect(factoryManaged.execute).not.toHaveBeenCalled();
      expect(branch.commitHistory).toHaveLength(0);

      // Next day at 07:30:05 claims once, and a second tick at 07:31:00 does NOT re-claim.
      currentMs = Date.parse('2026-12-11T07:30:05.000Z');
      await scheduler.tick(requester);
      await vi.waitFor(() => {
        expect(branch.readRun('morning-only', 'sched-20261211T0730Z')?.outcome).toBe('needs_decision');
      });

      currentMs = Date.parse('2026-12-11T07:31:00.000Z');
      await scheduler.tick(requester);
      expect(factoryManaged.execute).toHaveBeenCalledTimes(1);
      await scheduler.close();
    });

    it('clamps the 10-minute catch-up window to job.createdAt so newly created jobs do not retroactively fire past slots', async () => {
      let currentMs = Date.parse('2026-12-10T07:35:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('new-morning-job', {
        createdAt: '2026-12-10T07:32:00.000Z',
        updatedAt: '2026-12-10T07:32:00.000Z',
        contract: { ...baseContract, cron: '30 7 * * 1-5' },
      });
      branch.seedJob(job, makeVersionDoc(job));

      const { scheduler, factoryManaged } = createHarness({
        branch,
        now: () => currentMs,
      });

      // 07:30 UTC is within 10 minutes of 07:35 UTC, but precedes job.createdAt (07:32 UTC) -> must NOT fire.
      await scheduler.tick(requester);
      expect(factoryManaged.execute).not.toHaveBeenCalled();
      expect(branch.readRun('new-morning-job', 'sched-20261210T0730Z')).toBeNull();

      // Next weekday slot (2026-12-11T07:30Z) is after createdAt -> fires normally.
      currentMs = Date.parse('2026-12-11T07:31:00.000Z');
      await scheduler.tick(requester);
      await vi.waitFor(() => {
        expect(branch.readRun('new-morning-job', 'sched-20261211T0730Z')?.outcome).toBe('needs_decision');
      });
      expect(factoryManaged.execute).toHaveBeenCalledTimes(1);
      await scheduler.close();
    });

    it('prevents overlapping ticks', async () => {
      const syncGate = deferred<void>();
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('tick-guard');
      branch.seedJob(job, makeVersionDoc(job));

      const { db, store, factoryManaged, githubManaged } = createHarness({ branch });
      const artifacts = branch.asService();
      const baseSync = createJobSyncService({
        artifacts,
        store,
        listConnections: () => defaultConnections,
      });
      const syncConnSpy = vi.fn(async (req, connId: string, opts?: { force?: boolean }) => {
        await syncGate.promise;
        return baseSync.syncConnection(req, connId, opts);
      });
      const scheduler = createJobScheduler({
        store,
        artifacts,
        sync: { syncConnection: syncConnSpy, syncAll: baseSync.syncAll },
        factoryManaged,
        githubManaged,
        listConnections: () => defaultConnections,
        now: () => Date.parse('2026-12-10T07:31:00.000Z'),
      });
      void db;

      const first = scheduler.tick(requester);
      const second = scheduler.tick(requester);
      await second;
      expect(syncConnSpy).toHaveBeenCalledTimes(1);

      syncGate.resolve();
      await first;
      await scheduler.close();
    });
  });

  describe('multi-instance Git-CAS slot claim races', () => {
    it('records sanitized diagnostics when the calendar unexpectedly fails and skips only that slot', async () => {
      const { branch, scheduler, store } = createHarness({ now: () => Date.parse('2026-12-10T07:31Z') });
      const job = makeJobDoc('calendar-failure');
      branch.seedJob(job, makeVersionDoc(job));
      const exporter = new InMemoryLogRecordExporter();
      const provider = new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] });
      logs.setGlobalLoggerProvider(provider);
      const read = vi.spyOn(calendar, 'dueSlotsInWindow').mockImplementationOnce(() => {
        throw new RangeError(`calendar-canary: ${baseContract.cron}`);
      });
      onTestFinished(async () => {
        read.mockRestore();
        logs.disable();
        await provider.shutdown();
      });

      await scheduler.tick(requester);
      await scheduler.close();
      expect(branch.readRun(job.id, 'sched-20261210T0730Z')).toBeNull();
      expect(store.getJob(requester.id, 'c1', job.id)?.lastScheduleProblem?.code).toBe('INTERNAL_ERROR');
      const warning = exporter.getFinishedLogRecords().find((log) => log.body === 'SCHEDULED_JOB_SLOT_SKIPPED');
      expect(warning?.attributes).toMatchObject({
        reasonCode: 'INTERNAL_ERROR', 'error.type': 'RangeError',
        'error.frames': expect.arrayContaining([expect.stringMatching(/^src\/server\/slices\/jobs\/scheduler\//)]),
      });
      expect(JSON.stringify(warning)).not.toContain('calendar-canary');
      expect(JSON.stringify(warning)).not.toContain(baseContract.cron);
    });

    it('isolates invalid schedules in the local projection and still claims a valid job', async () => {
      const now = () => Date.parse('2026-12-10T07:31Z');
      const { branch, scheduler, sync, store, db } = createHarness({ now });
      for (const id of ['bad-cron', 'bad-zone', 'valid']) {
        const job = makeJobDoc(id);
        branch.seedJob(job, makeVersionDoc(job));
      }
      await sync.syncConnection(requester, 'c1');
      db.exec(`UPDATE job_records SET cron = '@daily' WHERE job_id = 'bad-cron';
        UPDATE job_records SET timezone = 'Mars/Olympus' WHERE job_id = 'bad-zone'`);
      await scheduler.tick(requester);
      await scheduler.close();
      const at = new Date(now()).toISOString();
      expect(store.getJob(requester.id, 'c1', 'bad-cron')?.lastScheduleProblem).toEqual({ code: 'INVALID_CRON', at });
      expect(store.getJob(requester.id, 'c1', 'bad-zone')?.lastScheduleProblem).toEqual({ code: 'INVALID_TIMEZONE', at });
      expect(branch.readRun('valid', 'sched-20261210T0730Z')).not.toBeNull();
    });

    it.each([
      ['2026-12-10T07:31Z', baseContract.cron, 'sched-20261210T0730Z'],
      ['2026-12-01T09:05Z', '0 9 1 * 1', 'sched-20261201T0900Z'],
    ])('allows only one instance to execute when two race at %s for a stored schedule', async (at, cron, slot) => {
      const nowMs = Date.parse(at);
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('shared-triage', {
        createdAt: '2026-11-30T00:00:00.000Z', contract: { ...baseContract, cron },
      });
      branch.seedJob(job, makeVersionDoc(job));
      const initialHeadSha = branch.headSha;

      let arrivedAtBarrier = 0;
      const barrier = deferred<void>();
      const waitAtBarrier = async () => {
        arrivedAtBarrier += 1;
        if (arrivedAtBarrier === 2) {
          barrier.resolve();
        }
        await barrier.promise;
      };

      const execA = vi.fn(async () => makeFactoryResult({ outcome: 'succeeded', drafts: [] }));
      const execB = vi.fn(async () => makeFactoryResult({ outcome: 'succeeded', drafts: [] }));

      const instA = createHarness({
        branch,
        now: () => nowMs,
        factoryManaged: { checkAvailability: vi.fn(waitAtBarrier), execute: execA },
      });
      const instB = createHarness({
        branch,
        now: () => nowMs,
        factoryManaged: { checkAvailability: vi.fn(waitAtBarrier), execute: execB },
      });

      expect(instA.store.instanceId()).not.toBe(instB.store.instanceId());

      const claimOutcomes: Array<{
        instanceId: string;
        expectedBaseSha: string | null | undefined;
        error?: unknown;
      }> = [];
      const wrapCommit = (inst: typeof instA) => {
        const origCommit = inst.artifacts.commitArtifacts;
        vi.spyOn(inst.artifacts, 'commitArtifacts').mockImplementation(async (req, connId, input) => {
          const isClaim = input.requestId.startsWith('claim:');
          try {
            const res = await origCommit(req, connId, input);
            if (isClaim) {
              claimOutcomes.push({ instanceId: inst.store.instanceId(), expectedBaseSha: input.expectedBaseSha });
            }
            return res;
          } catch (error) {
            if (isClaim) {
              claimOutcomes.push({
                instanceId: inst.store.instanceId(),
                expectedBaseSha: input.expectedBaseSha,
                error,
              });
            }
            throw error;
          }
        });
      };
      wrapCommit(instA);
      wrapCommit(instB);
      const syncConnA = vi.spyOn(instA.sync, 'syncConnection');
      const syncConnB = vi.spyOn(instB.sync, 'syncConnection');

      // Run both ticks concurrently; barrier inside checkAvailability holds both
      // after syncAll so both attempt commitArtifacts against the same expectedBaseSha.
      await Promise.all([instA.scheduler.tick(requester), instB.scheduler.tick(requester)]);

      await instA.scheduler.close();
      await instB.scheduler.close();

      expect(claimOutcomes).toHaveLength(2);
      expect(claimOutcomes.every((o) => o.expectedBaseSha === initialHeadSha)).toBe(true);
      const winners = claimOutcomes.filter((o) => o.error === undefined);
      const losers = claimOutcomes.filter((o) => o.error instanceof ArtifactStaleHeadError);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);

      const winnerIsA = winners[0]!.instanceId === instA.store.instanceId();
      const loserSyncSpy = winnerIsA ? syncConnB : syncConnA;
      const loserStore = winnerIsA ? instB.store : instA.store;
      expect(loserSyncSpy).toHaveBeenCalledWith(requester, 'c1', { force: true });
      expect(loserStore.getJobRun('c1', 'shared-triage', slot)?.claimedByInstanceId).toBe(
        winners[0]!.instanceId,
      );

      expect(execA.mock.calls.length + execB.mock.calls.length).toBe(1);
      expect(winnerIsA ? execA : execB).toHaveBeenCalledTimes(1);
      expect(winnerIsA ? execB : execA).not.toHaveBeenCalled();

      const savedRun = branch.readRun('shared-triage', slot);
      expect(savedRun?.claimedByInstanceId).toBe(winners[0]!.instanceId);
      expect(savedRun?.outcome).toBe('succeeded');
    });

    it.each(['stale head', 'availability recheck'])('yields a scheduled minute superseded during %s', async (race) => {
      const { branch, scheduler, sync, factoryManaged } = createHarness({ now: () => Date.parse('2026-12-01T09:05Z') });
      const job = makeJobDoc('edited', { contract: { ...baseContract, cron: '0 9 1 * 1' } });
      branch.seedJob(job, makeVersionDoc(job));
      const correctSchedule = () => branch.seedFile('jobs/edited/job.yaml', serializeJobYaml({
        ...job, contract: { ...job.contract, cron: '0 9 1 * +MON' }, updatedAt: '2026-12-01T09:05:00.000Z',
      }));
      if (race === 'stale head') {
        branch.failNextCommitWithStaleHead = correctSchedule;
      } else {
        branch.failNextCommitWithStaleHead = () => branch.seedFile('attachments/other.txt', Buffer.from('other'));
        vi.mocked(factoryManaged.checkAvailability).mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
          correctSchedule();
          await sync.syncConnection(requester, 'c1', { force: true });
        });
      }
      await scheduler.tick(requester);
      await scheduler.close();
      expect(branch.readRun('edited', 'sched-20261201T0900Z')).toBeNull();
      expect(factoryManaged.execute).not.toHaveBeenCalled();
    });

    it('retries once on benign non-conflicting stale head during claim and finalization', async () => {
      const nowMs = Date.parse('2026-12-10T07:31:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('cas-retry-job');
      const otherJob = makeJobDoc('other-job', { status: 'paused' });
      branch.seedJob(job, makeVersionDoc(job));
      branch.seedJob(otherJob, makeVersionDoc(otherJob));

      const { scheduler, factoryManaged } = createHarness({
        branch,
        now: () => nowMs,
      });

      // Inject a benign competing commit (unrelated file) on the claim commit attempt.
      branch.failNextCommitWithStaleHead = () => {
        branch.seedFile('attachments/other.txt', Buffer.from('hello'));
      };

      await scheduler.tick(requester);
      await vi.waitFor(() => {
        expect(branch.readRun('cas-retry-job', 'sched-20261210T0730Z')?.outcome).toBe('needs_decision');
      });
      expect(factoryManaged.execute).toHaveBeenCalledTimes(1);

      await scheduler.close();
    });
  });

  describe('concurrency & runtime boundaries', () => {
    it('skips byoc jobs silently on cron ticks and rejects runNow with 409 CAPABILITY_UNAVAILABLE', async () => {
      const branch = new InMemoryArtifactBranch();
      const byocJob = makeJobDoc('byoc-job', { contract: byocContract });
      branch.seedJob(byocJob, makeVersionDoc(byocJob));

      const { scheduler, factoryManaged, githubManaged } = createHarness({
        branch,
        now: () => Date.parse('2026-12-10T07:31:00.000Z'),
      });

      await scheduler.tick(requester);
      expect(factoryManaged.execute).not.toHaveBeenCalled();
      expect(githubManaged.launch).not.toHaveBeenCalled();
      expect(branch.commitHistory).toHaveLength(0);

      await expect(
        scheduler.runNow(requester, 'c1', 'byoc-job', { requestId: 'req-byoc-1' }),
      ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
      expect(factoryManaged.execute).not.toHaveBeenCalled();
      expect(githubManaged.launch).not.toHaveBeenCalled();
      await scheduler.close();
    });

    it('rejects runNow with 409 JOB_RUN_ALREADY_ACTIVE when a non-expired running run exists', async () => {
      const nowMs = Date.parse('2026-12-10T07:35:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('active-job');
      const runningRun: JobRunYamlDocument = {
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId: 'active-job',
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version: 1,
        claimedByInstanceId: 'inst-other01',
        leaseExpiresAt: '2026-12-10T08:15:00.000Z',
        startedAt: '2026-12-10T07:30:05.000Z',
        finishedAt: null,
        durationSec: 0,
        runtime: 'factory_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_issues',
        credits: null,
        outcome: 'running',
        summary: 'Running.',
        errorDetail: null,
        externalRef: null,
        inputSnapshot: null,
        output: null,
        drafts: [],
      };
      branch.seedJob(job, makeVersionDoc(job), [runningRun]);

      const { scheduler } = createHarness({ branch, now: () => nowMs });
      await expect(
        scheduler.runNow(requester, 'c1', 'active-job', { requestId: 'req-active-1' }),
      ).rejects.toMatchObject({ code: 'JOB_RUN_ALREADY_ACTIVE' });
      await scheduler.close();
    });

    it('executes manual runNow asynchronously, validates JobExecutionDto, enforces idempotency, and records execution failures', async () => {
      const operations = vi.spyOn(domainTelemetry, 'domainOperation');
      onTestFinished(() => operations.mockRestore());
      let currentMs = Date.parse('2026-12-10T09:00:05.000Z');
      const gate = deferred<FactoryManagedJobResult>();
      const execute = vi.fn(() => gate.promise);
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('manual-job');
      const job2 = makeJobDoc('manual-job-2');
      branch.seedJob(job, makeVersionDoc(job));
      branch.seedJob(job2, makeVersionDoc(job2));

      let hexCounter = 0;
      const { scheduler } = createHarness({
        branch,
        now: () => currentMs,
        randomHex: () => `abc00${++hexCounter}`,
        factoryManaged: { checkAvailability: vi.fn(async () => {}), execute },
      });

      const execution = await scheduler.runNow(requester, 'c1', 'manual-job', { requestId: 'req-man-1' });
      expect(Value.Check(JobExecutionDto, execution)).toBe(true);
      expect(execution).toMatchObject({
        runKey: 'manual-20261210T090005Z-abc001',
        number: 1,
        trigger: 'manual',
        scheduledSlot: null,
        outcome: 'running',
      });

      // Replaying the same requestId for the same job returns the same execution without double-claiming.
      const replayed = await scheduler.runNow(requester, 'c1', 'manual-job', { requestId: 'req-man-1' });
      expect(replayed.runKey).toBe(execution.runKey);
      expect(operations.mock.calls.filter(([name]) => name === 'job.schedule')).toHaveLength(1);

      // Reusing the same requestId for a different job fails with REQUEST_ID_REUSED.
      await expect(
        scheduler.runNow(requester, 'c1', 'manual-job-2', { requestId: 'req-man-1' }),
      ).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });

      // Simulate an execution failure containing a secret-like token; it must be redacted before commit.
      currentMs = Date.parse('2026-12-10T09:00:25.000Z');
      gate.reject(new Error('Upstream failed with token ghp_secret1234567890'));
      await vi.waitFor(() => {
        expect(branch.readRun('manual-job', execution.runKey)?.outcome).toBe('failed');
      });

      const failedRun = branch.readRun('manual-job', execution.runKey);
      expect(failedRun?.errorDetail).not.toContain('ghp_secret1234567890');
      expect(failedRun?.errorDetail).toContain('[REDACTED]');
      expect(failedRun?.durationSec).toBe(20);
      await scheduler.close();
    });

    it('caps local factory_managed runs at 2 concurrent per instance and defers others to next tick', async () => {
      const nowMs = Date.parse('2026-12-10T07:31:00.000Z');
      const branch = new InMemoryArtifactBranch();
      for (const id of ['job-1', 'job-2', 'job-3']) {
        const doc = makeJobDoc(id);
        branch.seedJob(doc, makeVersionDoc(doc));
      }

      const gates = new Map<string, ReturnType<typeof deferred<FactoryManagedJobResult>>>();
      const startedJobs: string[] = [];
      const factoryManaged: FactoryManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        execute: vi.fn((input) => {
          startedJobs.push(input.job.jobId);
          const g = deferred<FactoryManagedJobResult>();
          gates.set(input.job.jobId, g);
          return g.promise;
        }),
      };

      const { scheduler } = createHarness({
        branch,
        now: () => nowMs,
        factoryManaged,
        maxConcurrentLocalRuns: 2,
      });

      await scheduler.tick(requester);
      expect(startedJobs).toEqual(['job-1', 'job-2']);
      expect(branch.readRun('job-3', 'sched-20261210T0730Z')).toBeNull();

      // Finish job-1 so a local slot opens up.
      gates.get('job-1')!.resolve(makeFactoryResult({ outcome: 'succeeded', drafts: [] }));
      await vi.waitFor(() => {
        expect(branch.readRun('job-1', 'sched-20261210T0730Z')?.outcome).toBe('succeeded');
      });

      // Next tick picks up job-3!
      await scheduler.tick(requester);
      expect(startedJobs).toEqual(['job-1', 'job-2', 'job-3']);

      gates.get('job-2')!.resolve(makeFactoryResult({ outcome: 'succeeded', drafts: [] }));
      gates.get('job-3')!.resolve(makeFactoryResult({ outcome: 'succeeded', drafts: [] }));
      await scheduler.close();
    });

    it('launches github_managed runs, persists externalRef, and polls to terminal outcome across ticks with linked job.execute spans', async () => {
      const spans = new InMemorySpanExporter();
      const logExporter = new InMemoryLogRecordExporter();
      const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
        spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
        logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
        instrumentations: [],
      });
      onTestFinished(async () => {
        await telemetry.shutdown();
        trace.disable(); logs.disable(); metrics.disable(); propagation.disable(); context.disable();
      });
      let currentMs = Date.parse('2026-12-10T07:31:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('gh-pr-job', { contract: githubContract });
      branch.seedJob(job, makeVersionDoc(job));

      let pollCount = 0;
      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => {
          return trace.getTracer('test').startActiveSpan('provider.github.request', (child) => {
            child.end();
            return {
              issueNumber: 88,
              issueUrl: 'https://github.com/org/repo-one/issues/88',
            };
          });
        }),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => {
          return trace.getTracer('test').startActiveSpan('provider.github.request', (child) => {
            child.end();
            pollCount += 1;
            if (pollCount === 1) {
              return {
                done: false as const,
                externalRef: {
                  ...externalRef,
                  taskId: 'task-900',
                  taskUrl: 'https://github.com/org/repo-one/tasks/task-900',
                },
              };
            }
            return {
              done: true as const,
              outcome: 'succeeded' as const,
              summary: 'Copilot opened draft PR #99.',
              credits: 3.5,
              errorDetail: null,
              externalRef: {
                ...externalRef,
                taskId: 'task-900',
                taskUrl: 'https://github.com/org/repo-one/tasks/task-900',
                pullNumber: 99,
                pullUrl: 'https://github.com/org/repo-one/pull/99',
              },
            };
          });
        }),
      };

      const { scheduler } = createHarness({
        branch,
        now: () => currentMs,
        githubManaged,
      });

      // Tick 1: claims and launches tracking issue.
      await scheduler.tick(requester);
      await vi.waitFor(() => {
        expect(branch.readRun('gh-pr-job', 'sched-20261210T0730Z')?.externalRef?.issueNumber).toBe(88);
      });

      // Tick 2: discovers taskId (still running).
      currentMs = Date.parse('2026-12-10T07:32:00.000Z');
      await scheduler.tick(requester);
      expect(branch.readRun('gh-pr-job', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'running',
        externalRef: { issueNumber: 88, taskId: 'task-900', pullNumber: null },
      });

      // Tick 3: task finishes with PR #99 and credits.
      currentMs = Date.parse('2026-12-10T07:35:00.000Z');
      await scheduler.tick(requester);
      expect(branch.readRun('gh-pr-job', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'succeeded',
        credits: 3.5,
        durationSec: 240,
        externalRef: {
          issueNumber: 88,
          taskId: 'task-900',
          pullNumber: 99,
          pullUrl: 'https://github.com/org/repo-one/pull/99',
        },
      });
      const finished = spans.getFinishedSpans();
      const executions = finished.filter((span) => span.name === 'job.execute');
      expect(executions).toHaveLength(3);
      const [launchExec, pollExec1, pollExec2] = executions;
      expect(launchExec?.attributes).toMatchObject({
        'job.runtime': 'github_managed',
        'job.id': 'gh-pr-job',
        'execution.id': 'sched-20261210T0730Z',
        'connection.id': 'c1',
        'job.trigger': 'schedule',
        'session.model': githubContract.model,
        'operation.outcome': 'success',
      });
      // Launch and poll provider calls are real child spans of their respective job.execute spans.
      const providerSpans = finished.filter((span) => span.name === 'provider.github.request');
      expect(providerSpans).toHaveLength(3);
      expect(providerSpans[0]?.parentSpanContext?.spanId).toBe(launchExec?.spanContext().spanId);
      expect(providerSpans[1]?.parentSpanContext?.spanId).toBe(pollExec1?.spanContext().spanId);
      expect(providerSpans[2]?.parentSpanContext?.spanId).toBe(pollExec2?.spanContext().spanId);
      // Cross-tick span links connect poll spans back to the launch span.
      expect(pollExec1?.links).toEqual([
        expect.objectContaining({
          context: expect.objectContaining({
            traceId: launchExec?.spanContext().traceId,
            spanId: launchExec?.spanContext().spanId,
          }),
        }),
      ]);
      expect(pollExec2?.links).toEqual([
        expect.objectContaining({
          context: expect.objectContaining({
            traceId: launchExec?.spanContext().traceId,
            spanId: launchExec?.spanContext().spanId,
          }),
        }),
      ]);
      expect(pollExec2?.attributes).toMatchObject({
        'job.runtime': 'github_managed',
        'job.outcome': 'succeeded',
        'operation.outcome': 'success',
      });
      // Subsequent idle tick emits no extra job.execute span.
      await scheduler.tick(requester);
      expect(spans.getFinishedSpans().filter((span) => span.name === 'job.execute')).toHaveLength(3);
      await scheduler.close();
    });

    it('records safe exception and correlated JOB_EXECUTION_FAILED log on failed github_managed poll span', async () => {
      const spans = new InMemorySpanExporter();
      const logExporter = new InMemoryLogRecordExporter();
      const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
        spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
        logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
        instrumentations: [],
      });
      onTestFinished(async () => {
        await telemetry.shutdown();
        trace.disable(); logs.disable(); metrics.disable(); propagation.disable(); context.disable();
      });
      let currentMs = Date.parse('2026-12-10T07:31:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('gh-fail-job', { contract: githubContract });
      branch.seedJob(job, makeVersionDoc(job));

      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => ({
          issueNumber: 91,
          issueUrl: 'https://github.com/org/repo-one/issues/91',
        })),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => ({
          done: true as const,
          outcome: 'failed' as const,
          summary: 'GitHub task failed.',
          credits: null,
          errorDetail: 'Task failed',
          externalRef,
        })),
      };

      const { scheduler } = createHarness({ branch, now: () => currentMs, githubManaged });
      await scheduler.tick(requester);
      await vi.waitFor(() => {
        expect(branch.readRun('gh-fail-job', 'sched-20261210T0730Z')?.externalRef?.issueNumber).toBe(91);
      });

      currentMs = Date.parse('2026-12-10T07:32:00.000Z');
      await scheduler.tick(requester);

      const executions = spans.getFinishedSpans().filter((span) => span.name === 'job.execute');
      expect(executions).toHaveLength(2);
      const [launchExec, failPollExec] = executions;
      expect(failPollExec?.links[0]?.context.spanId).toBe(launchExec?.spanContext().spanId);
      expect(failPollExec?.status).toMatchObject({ code: SpanStatusCode.ERROR, message: 'JOB_EXECUTION_FAILED' });
      expect(failPollExec?.events.some((e) => e.name === 'exception' && e.attributes?.['exception.message'] === 'JOB_EXECUTION_FAILED')).toBe(true);
      expect(logExporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
        severityText: 'ERROR',
        body: 'JOB_EXECUTION_FAILED',
        attributes: expect.objectContaining({
          'job.id': 'gh-fail-job',
          'execution.id': 'sched-20261210T0730Z',
          'connection.id': 'c1',
          trace_id: failPollExec?.spanContext().traceId,
          span_id: failPollExec?.spanContext().spanId,
        }),
      }));
      await scheduler.close();
    });
  });

  describe('startup crash recovery & 45-minute lease expiry', () => {
    it('marks crashed factory_managed runs claimed by thisInstanceId as failed while keeping github_managed runs tracking', async () => {
      const currentMs = Date.parse('2026-12-10T07:40:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const fmJob = makeJobDoc('crashed-local');
      const ghJob = makeJobDoc('surviving-gh', { contract: githubContract });
      const ghPreLaunchJob = makeJobDoc('prelaunch-gh', { contract: githubContract });
      const otherInstJob = makeJobDoc('other-instance-local');

      const { db, store, scheduler, githubManaged } = createHarness({
        branch,
        now: () => currentMs,
      });
      const thisId = store.instanceId();

      const makeRunning = (
        jobId: string,
        runtime: 'factory_managed' | 'github_managed',
        claimedByInstanceId: string,
        externalRef: JobRunYamlDocument['externalRef'] = null,
      ): JobRunYamlDocument => ({
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId,
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version: 1,
        claimedByInstanceId,
        leaseExpiresAt: '2026-12-10T08:15:00.000Z',
        startedAt: '2026-12-10T07:30:10.000Z',
        finishedAt: null,
        durationSec: 0,
        runtime,
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: runtime === 'github_managed' ? 'draft_pr' : 'draft_issues',
        credits: null,
        outcome: 'running',
        summary: 'Run started.',
        errorDetail: null,
        externalRef,
        inputSnapshot: null,
        output: null,
        drafts: [],
      });

      const fmRun = makeRunning('crashed-local', 'factory_managed', thisId);
      const ghRun = makeRunning('surviving-gh', 'github_managed', thisId, {
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      });
      const ghPreLaunchRun = makeRunning('prelaunch-gh', 'github_managed', thisId, null);
      const otherRun = makeRunning('other-instance-local', 'factory_managed', 'inst-remote99');

      branch.seedJob(fmJob, makeVersionDoc(fmJob), [fmRun]);
      branch.seedJob(ghJob, makeVersionDoc(ghJob), [ghRun]);
      branch.seedJob(ghPreLaunchJob, makeVersionDoc(ghPreLaunchJob), [ghPreLaunchRun]);
      branch.seedJob(otherInstJob, makeVersionDoc(otherInstJob), [otherRun]);

      // Seed an in-flight launch effect to verify store.recoverInterrupted() transitions it to uncertain.
      store.beginGitHubLaunch({
        userId: requester.id,
        connectionId: 'c1',
        jobId: 'prelaunch-gh',
        runKey: 'sched-20261210T0730Z',
      });
      // Populate local SQLite cache as it would have been before the server restarted.
      for (const [doc, run] of [
        [fmJob, fmRun],
        [ghJob, ghRun],
        [ghPreLaunchJob, ghPreLaunchRun],
        [otherInstJob, otherRun],
      ] as const) {
        store.upsertJobRecord('c1', requester.id, sha('a'), doc);
        store.upsertJobVersion('c1', sha('b'), makeVersionDoc(doc));
        store.upsertJobRun('c1', sha('c'), run);
      }

      await scheduler.recoverInterrupted(requester);

      expect(branch.readRun('crashed-local', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'failed',
        errorDetail: 'Factory server restarted while job was running.',
        finishedAt: '2026-12-10T07:40:00.000Z',
        durationSec: 590,
      });
      // GitHub-managed run with issueNumber stays running for polling.
      expect(branch.readRun('surviving-gh', 'sched-20261210T0730Z')?.outcome).toBe('running');
      // GitHub-managed run without externalRef reconciled via launch & recorded externalRef.
      expect(githubManaged.launch).toHaveBeenCalledTimes(1);
      expect(branch.readRun('prelaunch-gh', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'running',
        externalRef: { issueNumber: 42, issueUrl: 'https://github.com/org/repo-one/issues/42' },
      });
      // Another instance's run is untouched before lease expiry.
      expect(branch.readRun('other-instance-local', 'sched-20261210T0730Z')?.outcome).toBe('running');

      const effectState = db
        .prepare<[], { state: string }>(
          `SELECT state FROM job_github_launch_effects WHERE job_id = 'prelaunch-gh'`,
        )
        .get();
      expect(effectState?.state).toBe('uncertain');
      await scheduler.close();
    });

    it('reconciles expired github_managed runs via GitHub poll and expires abandoned runs after 45 minutes', async () => {
      const currentMs = Date.parse('2026-12-10T08:20:00.000Z'); // past 08:15 leaseExpiresAt
      const branch = new InMemoryArtifactBranch();
      const abandonedJob = makeJobDoc('abandoned-local', { status: 'paused' });
      const expiredGhJob = makeJobDoc('expired-gh', { status: 'paused', contract: githubContract });
      const stalledGhJob = makeJobDoc('stalled-gh', { status: 'paused', contract: githubContract });

      const makeExpired = (
        jobId: string,
        runtime: 'factory_managed' | 'github_managed',
        externalRef: JobRunYamlDocument['externalRef'],
      ): JobRunYamlDocument => ({
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId,
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version: 1,
        claimedByInstanceId: 'inst-dead0001',
        leaseExpiresAt: '2026-12-10T08:15:00.000Z',
        startedAt: '2026-12-10T07:30:00.000Z',
        finishedAt: null,
        durationSec: 0,
        runtime,
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: runtime === 'github_managed' ? 'draft_pr' : 'draft_issues',
        credits: null,
        outcome: 'running',
        summary: 'Running.',
        errorDetail: null,
        externalRef,
        inputSnapshot: null,
        output: null,
        drafts: [],
      });

      branch.seedJob(abandonedJob, makeVersionDoc(abandonedJob), [
        makeExpired('abandoned-local', 'factory_managed', null),
      ]);
      branch.seedJob(expiredGhJob, makeVersionDoc(expiredGhJob), [
        makeExpired('expired-gh', 'github_managed', {
          issueNumber: 77,
          issueUrl: 'https://github.com/org/repo-one/issues/77',
          taskId: 'task-77',
          taskUrl: 'https://github.com/org/repo-one/tasks/task-77',
          pullNumber: null,
          pullUrl: null,
        }),
      ]);
      branch.seedJob(stalledGhJob, makeVersionDoc(stalledGhJob), [
        makeExpired('stalled-gh', 'github_managed', null),
      ]);

      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => ({ issueNumber: 1, issueUrl: 'https://github.com/org/repo-one/issues/1' })),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => ({
          done: true as const,
          outcome: 'succeeded' as const,
          summary: 'Reconciled terminal GitHub run.',
          credits: 2.0,
          errorDetail: null,
          externalRef: {
            ...externalRef,
            pullNumber: 120,
            pullUrl: 'https://github.com/org/repo-one/pull/120',
          },
        })),
      };

      const { scheduler } = createHarness({
        branch,
        now: () => currentMs,
        githubManaged,
      });

      await scheduler.tick(requester);

      expect(branch.readRun('abandoned-local', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'failed',
        errorDetail: 'Execution lease expired before completion.',
        finishedAt: '2026-12-10T08:20:00.000Z',
        durationSec: 3000,
      });
      expect(branch.readRun('expired-gh', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'succeeded',
        credits: 2.0,
        externalRef: { issueNumber: 77, pullNumber: 120 },
      });
      expect(branch.readRun('stalled-gh', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'failed',
        errorDetail: 'Execution lease expired before completion.',
      });
      await scheduler.close();
    });
  });

  describe('graceful close', () => {
    it('aborts in-flight local runs and drains cleanly on close()', async () => {
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('abortable-job');
      branch.seedJob(job, makeVersionDoc(job));

      let abortedSignal: AbortSignal | undefined;
      const factoryManaged: FactoryManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        execute: vi.fn((_input, signal) => new Promise<FactoryManagedJobResult>((_resolve, reject) => {
          abortedSignal = signal;
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        })),
      };

      const { scheduler } = createHarness({
        branch,
        now: () => Date.parse('2026-12-10T07:31:00.000Z'),
        factoryManaged,
      });

      await scheduler.tick(requester);
      expect(abortedSignal).toBeDefined();
      expect(abortedSignal?.aborted).toBe(false);

      await scheduler.close();
      expect(abortedSignal?.aborted).toBe(true);
      // Still running on the branch so next startup's recoverInterrupted marks it cleanly.
      expect(branch.readRun('abortable-job', 'sched-20261210T0730Z')?.outcome).toBe('running');
    });

    it('queues manual factory_managed runs above concurrency cap, runs them as slots free, and aborts queued waiters on close()', async () => {
      const nowMs = Date.parse('2026-12-10T09:00:00.000Z');
      const branch = new InMemoryArtifactBranch();
      for (const id of ['m-1', 'm-2', 'm-3', 'm-4']) {
        const doc = makeJobDoc(id, { status: 'paused' });
        branch.seedJob(doc, makeVersionDoc(doc));
      }

      const gates = new Map<string, ReturnType<typeof deferred<FactoryManagedJobResult>>>();
      const started: string[] = [];
      const factoryManaged: FactoryManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        execute: vi.fn((input, signal) => {
          started.push(input.job.jobId);
          const g = deferred<FactoryManagedJobResult>();
          gates.set(input.job.jobId, g);
          signal?.addEventListener('abort', () => g.reject(new DOMException('Aborted', 'AbortError')), { once: true });
          return g.promise;
        }),
      };

      const { scheduler } = createHarness({
        branch,
        now: () => nowMs,
        factoryManaged,
        maxConcurrentLocalRuns: 2,
      });

      const r1 = await scheduler.runNow(requester, 'c1', 'm-1', { requestId: 'req-q-1' });
      const r2 = await scheduler.runNow(requester, 'c1', 'm-2', { requestId: 'req-q-2' });
      const r3 = await scheduler.runNow(requester, 'c1', 'm-3', { requestId: 'req-q-3' });
      const r4 = await scheduler.runNow(requester, 'c1', 'm-4', { requestId: 'req-q-4' });
      expect([r1.outcome, r2.outcome, r3.outcome, r4.outcome]).toEqual(['running', 'running', 'running', 'running']);

      await vi.waitFor(() => {
        expect(started).toEqual(['m-1', 'm-2']);
      });

      // Resolve m-1 so queued waiter m-3 starts immediately.
      gates.get('m-1')!.resolve(makeFactoryResult({ outcome: 'succeeded', drafts: [] }));
      await vi.waitFor(() => {
        expect(started).toEqual(['m-1', 'm-2', 'm-3']);
      });
      expect(started).not.toContain('m-4');

      // Closing aborts active runs (m-2, m-3) AND queued waiter (m-4) cleanly without hanging.
      await scheduler.close();
      expect(started).not.toContain('m-4');
    });
  });

  describe('edge cases, validation, and CAS retry resilience', () => {
    it('validates connection, branch state, job existence, and runtime capability on runNow', async () => {
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('valid-job');
      const ghJob = makeJobDoc('gh-fail-job', { contract: githubContract });
      const badPolicyJob = makeJobDoc('bad-policy', {
        contract: { ...baseContract, outputPolicy: 'draft_pr' },
      });
      branch.seedJob(job, makeVersionDoc(job));
      branch.seedJob(ghJob, makeVersionDoc(ghJob));
      branch.seedJob(badPolicyJob, makeVersionDoc(badPolicyJob));

      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => {
          throw new ApiFailure('ACCESS_DENIED');
        }),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => ({ done: false as const, externalRef })),
      };

      const { db, store, sync, factoryManaged } = createHarness({ branch, githubManaged });
      const artifacts = branch.asService();
      const scheduler = createJobScheduler({
        store,
        artifacts,
        sync,
        factoryManaged,
        githubManaged,
        listConnections: () => defaultConnections,
        getConnection: (_req, id) => defaultConnections.find((item) => item.id === id),
        now: () => Date.parse('2026-12-10T09:00:00.000Z'),
      });
      void db;

      await expect(scheduler.runNow(requester, 'missing', 'valid-job', { requestId: 'r-1' }))
        .rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(scheduler.runNow(requester, 'c2', 'valid-job', { requestId: 'r-2' }))
        .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
      await expect(scheduler.runNow(requester, 'c1', 'missing-job', { requestId: 'r-3' }))
        .rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(scheduler.runNow(requester, 'c1', 'bad-policy', { requestId: 'r-4' }))
        .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

      branch.state = 'drifted';
      branch.reasonCode = 'EXTERNAL_COMMITS_DETECTED';
      await expect(scheduler.runNow(requester, 'c1', 'valid-job', { requestId: 'r-5' }))
        .rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });

      branch.state = 'needs_recovery';
      branch.reasonCode = 'OWNER_ALIAS_UNAVAILABLE';
      await expect(scheduler.runNow(requester, 'c1', 'valid-job', { requestId: 'r-6' }))
        .rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' });

      branch.state = 'unavailable';
      branch.reasonCode = 'EMPTY_REPOSITORY';
      await expect(scheduler.runNow(requester, 'c1', 'valid-job', { requestId: 'r-7' }))
        .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

      // Restore ready state and verify github_managed definitive refusal transitions run to failed.
      branch.state = 'ready';
      branch.reasonCode = null;
      const ghRun = await scheduler.runNow(requester, 'c1', 'gh-fail-job', { requestId: 'r-8' });
      await vi.waitFor(() => {
        expect(branch.readRun('gh-fail-job', ghRun.runKey)?.outcome).toBe('failed');
      });
      expect(branch.readRun('gh-fail-job', ghRun.runKey)?.errorDetail).toBe('ACCESS_DENIED');
      await scheduler.close();
    });

    it('keeps github_managed run running when recordGitHubLaunchRef fails transiently and records externalRef on next tick without duplicate issue creation', async () => {
      let currentMs = Date.parse('2026-12-10T07:31:00.000Z');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('gh-record-retry', { contract: githubContract });
      branch.seedJob(job, makeVersionDoc(job));

      let createdIssueCount = 0;
      let confirmedIssue: { issueNumber: number; issueUrl: string } | null = null;
      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => {
          if (!confirmedIssue) {
            createdIssueCount += 1;
            confirmedIssue = { issueNumber: 201, issueUrl: 'https://github.com/org/repo-one/issues/201' };
          }
          return confirmedIssue;
        }),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => ({ done: false as const, externalRef })),
      };

      const { scheduler, artifacts } = createHarness({
        branch,
        now: () => currentMs,
        githubManaged,
      });

      const logExporter = new InMemoryLogRecordExporter();
      logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: logExporter })] }));
      const origCommit = artifacts.commitArtifacts;
      let failedLaunchCommitOnce = false;
      vi.spyOn(artifacts, 'commitArtifacts').mockImplementation(async (req, connId, input) => {
        if (input.requestId.startsWith('launch:') && !failedLaunchCommitOnce) {
          failedLaunchCommitOnce = true;
          throw new ApiFailure('PROVIDER_ERROR');
        }
        return origCommit(req, connId, input);
      });

      // Tick 1: claims run, launches tracking issue #201, then fails transiently when committing externalRef.
      await scheduler.tick(requester);
      await vi.waitFor(() => {
        expect(logExporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
          severityText: 'WARN',
          body: 'GITHUB_JOB_TRACKING_FAILED',
          attributes: expect.objectContaining({ 'reason.code': 'GITHUB_JOB_TRACKING_FAILED' }),
        }));
      });

      const afterFirstTick = branch.readRun('gh-record-retry', 'sched-20261210T0730Z');
      expect(afterFirstTick?.outcome).toBe('running');
      expect(afterFirstTick?.externalRef).toBeNull();
      expect(createdIssueCount).toBe(1);

      // Tick 2 (30s later): retries launch (replaying confirmed #201) and persists externalRef cleanly.
      currentMs = Date.parse('2026-12-10T07:31:30.000Z');
      await scheduler.tick(requester);

      const afterSecondTick = branch.readRun('gh-record-retry', 'sched-20261210T0730Z');
      expect(afterSecondTick?.outcome).toBe('running');
      expect(afterSecondTick?.externalRef).toEqual({
        issueNumber: 201,
        issueUrl: 'https://github.com/org/repo-one/issues/201',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      });
      expect(createdIssueCount).toBe(1);
      logs.disable();
      warnSpy.mockRestore();
      await scheduler.close();
    });

    it('keeps github_managed run running on uncertain launch error and reconciles on next tick instead of failing immediately', async () => {
      let currentMs = Date.parse('2026-12-10T07:31:00.000Z');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const logExporter = new InMemoryLogRecordExporter();
      const spanExporter = new InMemorySpanExporter();
      const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
        spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
        logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
        instrumentations: [],
      });
      onTestFinished(async () => {
        await telemetry.shutdown();
        trace.disable(); logs.disable(); metrics.disable(); propagation.disable(); context.disable();
      });
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('gh-uncertain-launch', { contract: githubContract });
      branch.seedJob(job, makeVersionDoc(job));

      let launchAttempt = 0;
      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => {
          launchAttempt += 1;
          if (launchAttempt === 1) {
            throw new ApiFailure('PROVIDER_ERROR');
          }
          return { issueNumber: 305, issueUrl: 'https://github.com/org/repo-one/issues/305' };
        }),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => ({ done: false as const, externalRef })),
      };

      const { scheduler } = createHarness({
        branch,
        now: () => currentMs,
        githubManaged,
      });

      // Tick 1: launch throws transient PROVIDER_ERROR -> must stay running (not failed) and emit correlated warn without ERROR span.
      await scheduler.tick(requester);
      await vi.waitFor(() => {
        expect(logExporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
          severityText: 'WARN',
          body: 'GITHUB_JOB_LAUNCH_UNCERTAIN',
          attributes: expect.objectContaining({ 'reason.code': 'GITHUB_JOB_LAUNCH_UNCERTAIN' }),
        }));
      });
      const launchSpan = spanExporter.getFinishedSpans().find((s) => s.name === 'job.execute');
      expect(launchSpan?.status.code).not.toBe(SpanStatusCode.ERROR);
      expect(logExporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
        severityText: 'WARN',
        body: 'GITHUB_JOB_LAUNCH_UNCERTAIN',
        attributes: expect.objectContaining({
          trace_id: launchSpan?.spanContext().traceId,
          span_id: launchSpan?.spanContext().spanId,
        }),
      }));
      expect(branch.readRun('gh-uncertain-launch', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'running',
        externalRef: null,
      });

      // Tick 2: reconciles via launch and records externalRef #305.
      currentMs = Date.parse('2026-12-10T07:31:30.000Z');
      await scheduler.tick(requester);
      expect(branch.readRun('gh-uncertain-launch', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'running',
        externalRef: {
          issueNumber: 305,
          issueUrl: 'https://github.com/org/repo-one/issues/305',
        },
      });
      expect(launchAttempt).toBe(2);
      warnSpy.mockRestore();
      await scheduler.close();
    });

    it('handles CAS retry during finalization, skips incompatible jobs on tick, and expires stalled GitHub polls', async () => {
      const nowMs = Date.parse('2026-12-10T08:25:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const fmDraftPr = makeJobDoc('fm-draft-pr', {
        contract: { ...baseContract, cron: '*/5 * * * *', outputPolicy: 'draft_pr' },
      });
      const ghReportOnly = makeJobDoc('gh-report-only', {
        contract: { ...githubContract, cron: '*/5 * * * *', outputPolicy: 'report_only' },
      });
      const unavailableJob = makeJobDoc('unavail-job', {
        contract: { ...baseContract, cron: '*/5 * * * *', model: 'unavailable-model' },
      });
      const finalizeCasJob = makeJobDoc('fin-cas-job', {
        contract: { ...baseContract, cron: '*/5 * * * *' },
      });
      const stalledPollJob = makeJobDoc('stalled-poll-gh', {
        status: 'paused',
        contract: githubContract,
      });
      const transientPollJob = makeJobDoc('transient-poll-gh', {
        status: 'paused',
        contract: githubContract,
      });

      const makeGhRun = (jobId: string, leaseExpiresAt: string): JobRunYamlDocument => ({
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId,
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version: 1,
        claimedByInstanceId: 'inst-other1',
        leaseExpiresAt,
        startedAt: '2026-12-10T07:30:00.000Z',
        finishedAt: null,
        durationSec: 0,
        runtime: 'github_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_pr',
        credits: null,
        outcome: 'running',
        summary: 'Running.',
        errorDetail: null,
        externalRef: {
          issueNumber: 11,
          issueUrl: 'https://github.com/org/repo-one/issues/11',
          taskId: null,
          taskUrl: null,
          pullNumber: null,
          pullUrl: null,
        },
        inputSnapshot: null,
        output: null,
        drafts: [],
      });

      branch.seedJob(fmDraftPr, makeVersionDoc(fmDraftPr));
      branch.seedJob(ghReportOnly, makeVersionDoc(ghReportOnly));
      branch.seedJob(unavailableJob, makeVersionDoc(unavailableJob));
      branch.seedJob(finalizeCasJob, makeVersionDoc(finalizeCasJob));
      branch.seedJob(stalledPollJob, makeVersionDoc(stalledPollJob), [
        makeGhRun('stalled-poll-gh', '2026-12-10T08:15:00.000Z'),
      ]);
      branch.seedJob(transientPollJob, makeVersionDoc(transientPollJob), [
        makeGhRun('transient-poll-gh', '2026-12-10T08:15:00.000Z'),
      ]);

      const factoryManaged: FactoryManagedJobExecutor = {
        checkAvailability: vi.fn(async (_req, _conn, job) => {
          if (job.contract.outputPolicy === 'draft_pr' || job.contract.model === 'unavailable-model') {
            throw new ApiFailure('CAPABILITY_UNAVAILABLE');
          }
        }),
        execute: vi.fn(async (input) => {
          if (input.job.jobId === 'fin-cas-job') {
            // Advance branch head right before finalization commit so commitRunTransition exercises CAS retry.
            branch.failNextCommitWithStaleHead = () => {
              branch.seedFile('attachments/concurrent.txt', Buffer.from('ok'));
            };
          }
          return makeFactoryResult({ outcome: 'succeeded', drafts: [] });
        }),
      };

      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => ({ issueNumber: 1, issueUrl: 'https://github.com/org/repo-one/issues/1' })),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ jobName, externalRef }) => {
          if (jobName === 'transient-poll-gh') {
            throw new Error('GitHub 503');
          }
          return { done: false as const, externalRef };
        }),
      };

      const { scheduler } = createHarness({
        branch,
        now: () => nowMs,
        factoryManaged,
        githubManaged,
      });

      // Verify fast no-op recoverInterrupted when no running runs belong to this instance.
      await scheduler.recoverInterrupted(requester);

      await scheduler.tick(requester);
      await vi.waitFor(() => {
        expect(branch.readRun('fin-cas-job', 'sched-20261210T0825Z')?.outcome).toBe('succeeded');
      });

      // Incompatible jobs were never claimed.
      expect(branch.readRun('fm-draft-pr', 'sched-20261210T0825Z')).toBeNull();
      expect(branch.readRun('gh-report-only', 'sched-20261210T0825Z')).toBeNull();
      expect(branch.readRun('unavail-job', 'sched-20261210T0825Z')).toBeNull();

      // Expired GitHub run with no linked task was marked expired; transient poll error remained running.
      expect(branch.readRun('stalled-poll-gh', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'failed',
        errorDetail: 'Execution lease expired before completion.',
      });
      expect(branch.readRun('transient-poll-gh', 'sched-20261210T0730Z')?.outcome).toBe('running');

      await scheduler.close();
    });

    it('retries manual runNow claim once on benign stale head and rejects with JOB_CHANGED on repeated conflict', async () => {
      const nowMs = Date.parse('2026-12-10T09:00:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('cas-manual', { status: 'paused' });
      const job2 = makeJobDoc('cas-manual-2', { status: 'paused' });
      branch.seedJob(job, makeVersionDoc(job));
      branch.seedJob(job2, makeVersionDoc(job2));

      const { scheduler, artifacts } = createHarness({ branch, now: () => nowMs });

      // Single benign stale head during manual claim retries and succeeds.
      branch.failNextCommitWithStaleHead = () => {
        branch.seedFile('attachments/benign.txt', Buffer.from('ok'));
      };
      const exec = await scheduler.runNow(requester, 'c1', 'cas-manual', { requestId: 'req-cas-m1' });
      expect(exec.outcome).toBe('running');
      await vi.waitFor(() => {
        expect(branch.readRun('cas-manual', exec.runKey)?.outcome).toBe('needs_decision');
      });

      // Repeated stale head on both attempts fails with JOB_CHANGED.
      const originalCommit = artifacts.commitArtifacts;
      artifacts.commitArtifacts = async (_req, connId, input) => {
        throw new ArtifactStaleHeadError(connId, input.expectedBaseSha ?? sha('0'), branch.headSha);
      };
      await expect(
        scheduler.runNow(requester, 'c1', 'cas-manual-2', { requestId: 'req-cas-m2' }),
      ).rejects.toMatchObject({ code: 'JOB_CHANGED' });
      artifacts.commitArtifacts = originalCommit;

      await scheduler.close();
    });

    it('increments runNumber after prior runs, skips in-process/foreign runs and drifted branches, and rejects missing version docs', async () => {
      const nowMs = Date.parse('2026-12-10T07:35:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const gate = deferred<FactoryManagedJobResult>();
      const priorRun: JobRunYamlDocument = {
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId: 'increment-job',
        runKey: 'sched-20261209T0730Z',
        runNumber: 4,
        trigger: 'schedule',
        scheduledSlot: '2026-12-09T07:30:00.000Z',
        version: 1,
        claimedByInstanceId: 'inst-other01',
        leaseExpiresAt: '2026-12-09T08:15:00.000Z',
        startedAt: '2026-12-09T07:30:00.000Z',
        finishedAt: '2026-12-09T07:31:00.000Z',
        durationSec: 60,
        runtime: 'factory_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_issues',
        credits: 1,
        outcome: 'succeeded',
        summary: 'Done',
        errorDetail: null,
        externalRef: null,
        inputSnapshot: null,
        output: null,
        drafts: [],
      };
      const foreignGhRun: JobRunYamlDocument = {
        ...priorRun,
        jobId: 'foreign-gh',
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        runtime: 'github_managed',
        outputPolicy: 'draft_pr',
        outcome: 'running',
        startedAt: '2026-12-10T07:30:00.000Z',
        leaseExpiresAt: '2026-12-10T08:15:00.000Z',
        finishedAt: null,
        durationSec: 0,
        externalRef: {
          issueNumber: 9,
          issueUrl: 'https://github.com/org/repo-one/issues/9',
          taskId: null,
          taskUrl: null,
          pullNumber: null,
          pullUrl: null,
        },
      };
      const orphanedRun: JobRunYamlDocument = {
        ...foreignGhRun,
        jobId: 'deleted-job',
        claimedByInstanceId: 'inst-local-match',
      };

      const incJob = makeJobDoc('increment-job', { contract: { ...baseContract, cron: '*/5 * * * *' } });
      const foreignGhJob = makeJobDoc('foreign-gh', { status: 'paused', contract: githubContract });
      const missingVerJob = makeJobDoc('missing-ver', {
        currentVersion: 2,
        contract: { ...baseContract, cron: '*/5 * * * *' },
      });

      branch.seedJob(incJob, makeVersionDoc(incJob), [priorRun]);
      branch.seedJob(foreignGhJob, makeVersionDoc(foreignGhJob), [foreignGhRun]);

      const factoryManaged: FactoryManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        execute: vi.fn(() => gate.promise),
      };
      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => ({ issueNumber: 1, issueUrl: 'https://github.com/org/repo-one/issues/1' })),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => ({ done: false as const, externalRef })),
      };

      const { scheduler, store, sync } = createHarness({
        branch,
        now: () => nowMs,
        factoryManaged,
        githubManaged,
      });

      // Sync the valid branch first, then seed missing-ver and orphanedRun directly in SQLite
      // to exercise scheduler's defensive guards (sync itself rejects trees missing v<currentVersion>).
      await sync.syncConnection(requester, 'c1');
      store.upsertJobRecord('c1', requester.id, sha('e'), missingVerJob);
      store.upsertJobVersion('c1', sha('d'), makeVersionDoc(missingVerJob, 1));
      store.upsertJobRun('c1', sha('f'), { ...orphanedRun, claimedByInstanceId: store.instanceId() });

      // Tick 1 claims increment-job as runNumber 5, skips missing-ver, skips foreign non-expired GH run,
      // and still polls the locally owned run even when its job record is absent (deleted).
      await scheduler.tick(requester);
      expect(branch.readRun('increment-job', 'sched-20261210T0735Z')?.runNumber).toBe(5);
      expect(branch.readRun('missing-ver', 'sched-20261210T0735Z')).toBeNull();
      expect(githubManaged.poll).toHaveBeenCalledTimes(1);
      expect(githubManaged.poll).toHaveBeenCalledWith(expect.objectContaining({
        jobName: 'deleted-job',
        outputPolicy: 'draft_pr',
      }));

      // Tick 2 while increment-job is still executing in-process skips it cleanly.
      await scheduler.tick(requester);
      expect(factoryManaged.execute).toHaveBeenCalledTimes(1);

      // runNow on missing-ver fails with JOB_INVALID_YAML.
      await expect(
        scheduler.runNow(requester, 'c1', 'missing-ver', { requestId: 'req-missing-ver' }),
      ).rejects.toMatchObject({ code: 'JOB_INVALID_YAML' });

      // When branch is drifted, tick skips polling and claiming cleanly.
      branch.state = 'drifted';
      branch.reasonCode = 'EXTERNAL_COMMITS_DETECTED';
      await scheduler.tick(requester);

      // Restore ready, finish increment-job cleanly.
      branch.state = 'ready';
      branch.reasonCode = null;
      gate.resolve(makeFactoryResult({ outcome: 'succeeded', drafts: [] }));
      await vi.waitFor(() => {
        expect(branch.readRun('increment-job', 'sched-20261210T0735Z')?.outcome).toBe('succeeded');
      });
      await scheduler.close();
    });

    it('yields cleanly when another instance finalizes or drifts the branch during CAS retry, and handles recovery launch errors', async () => {
      const nowMs = Date.parse('2026-12-10T07:35:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const alreadyDoneJob = makeJobDoc('already-done', { contract: { ...baseContract, cron: '*/5 * * * *' } });
      const driftRetryJob = makeJobDoc('drift-retry', { contract: { ...baseContract, cron: '*/5 * * * *' } });
      const ghRecFailJob = makeJobDoc('gh-rec-fail', { status: 'paused', contract: githubContract });

      branch.seedJob(alreadyDoneJob, makeVersionDoc(alreadyDoneJob));
      branch.seedJob(driftRetryJob, makeVersionDoc(driftRetryJob));
      branch.seedJob(ghRecFailJob, makeVersionDoc(ghRecFailJob));

      const factoryManaged: FactoryManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        execute: vi.fn(async (input) => {
          if (input.job.jobId === 'already-done') {
            // Another instance already finalized the run before our finish commit lands.
            branch.failNextCommitWithStaleHead = () => {
              const existing = branch.readRun('already-done', input.runKey)!;
              branch.seedFile(
                `jobs/already-done/runs/${input.runKey}.yaml`,
                serializeJobRunYaml({
                  ...existing,
                  outcome: 'succeeded',
                  finishedAt: '2026-12-10T07:35:05.000Z',
                  durationSec: 5,
                  summary: 'Finalized by peer.',
                }),
              );
            };
          } else if (input.job.jobId === 'drift-retry') {
            // Branch drifts before finish commit lands.
            branch.failNextCommitWithStaleHead = () => {
              branch.state = 'drifted';
              branch.reasonCode = 'EXTERNAL_COMMITS_DETECTED';
            };
          }
          return makeFactoryResult({ outcome: 'succeeded', drafts: [] });
        }),
      };

      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => {
          throw new Error('Temporary GitHub outage');
        }),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => ({ done: false as const, externalRef })),
      };

      const { scheduler, store, artifacts } = createHarness({
        branch,
        now: () => nowMs,
        factoryManaged,
        githubManaged,
      });

      await scheduler.tick(requester);
      await vi.waitFor(() => {
        expect(branch.readRun('already-done', 'sched-20261210T0735Z')?.summary).toBe('Finalized by peer.');
      });
      // drift-retry yielded cleanly without crashing when branch drifted on CAS retry.
      expect(branch.readRun('drift-retry', 'sched-20261210T0735Z')?.outcome).toBe('running');

      // Test recoverInterrupted when branch is ready and githubManaged.launch fails (leaves running).
      branch.state = 'ready';
      branch.reasonCode = null;
      const recRun: JobRunYamlDocument = {
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId: 'gh-rec-fail',
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version: 1,
        claimedByInstanceId: store.instanceId(),
        leaseExpiresAt: '2026-12-10T08:15:00.000Z',
        startedAt: '2026-12-10T07:30:00.000Z',
        finishedAt: null,
        durationSec: 0,
        runtime: 'github_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_pr',
        credits: null,
        outcome: 'running',
        summary: 'Run started.',
        errorDetail: null,
        externalRef: null,
        inputSnapshot: null,
        output: null,
        drafts: [],
      };
      branch.seedFile('jobs/gh-rec-fail/runs/sched-20261210T0730Z.yaml', serializeJobRunYaml(recRun));
      store.upsertJobRun('c1', sha('9'), recRun);

      await scheduler.recoverInterrupted(requester);
      expect(githubManaged.launch).toHaveBeenCalledTimes(1);
      expect(branch.readRun('gh-rec-fail', 'sched-20261210T0730Z')?.outcome).toBe('running');

      // Test non-stale commit error on background transition is handled cleanly (no unhandled rejection).
      const origCommit = artifacts.commitArtifacts;
      artifacts.commitArtifacts = async () => {
        throw new ApiFailure('PROVIDER_ERROR');
      };
      await scheduler.recoverInterrupted(requester);
      artifacts.commitArtifacts = origCommit;

      await scheduler.close();
      // Calling tick after close is a clean no-op.
      await scheduler.tick(requester);
    });

    it('handles repeated stale head on cron claim/finalization, non-Error throws, and non-ready/missing-version recovery', async () => {
      const nowMs = Date.parse('2026-12-10T07:35:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('stale-cron', { contract: { ...baseContract, cron: '*/5 * * * *' } });
      const ghJob = makeJobDoc('gh-already-ref', { status: 'paused', contract: githubContract });
      const ghMissingVer = makeJobDoc('gh-missing-ver', { status: 'paused', contract: githubContract });
      branch.seedJob(job, makeVersionDoc(job));
      branch.seedJob(ghJob, makeVersionDoc(ghJob));
      branch.seedJob(ghMissingVer, makeVersionDoc(ghMissingVer, 1));

      const factoryManaged: FactoryManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        execute: vi.fn(async () => {
          throw 'non-error string failure';
        }),
      };
      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => ({
          issueNumber: 60,
          issueUrl: 'https://github.com/org/repo-one/issues/60',
        })),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => ({ done: false as const, externalRef })),
      };

      const { scheduler, store, artifacts } = createHarness({
        branch,
        now: () => nowMs,
        factoryManaged,
        githubManaged,
      });

      // 1. Repeated stale head during cron claim yields cleanly.
      const origCommit = artifacts.commitArtifacts;
      artifacts.commitArtifacts = async (_req, connId, input) => {
        throw new ArtifactStaleHeadError(connId, input.expectedBaseSha ?? sha('0'), branch.headSha);
      };
      await scheduler.tick(requester);
      expect(branch.readRun('stale-cron', 'sched-20261210T0735Z')).toBeNull();

      // 2. Branch drifts during cron claim CAS retry -> yields cleanly.
      artifacts.commitArtifacts = async (_req, connId, input) => {
        branch.state = 'drifted';
        branch.reasonCode = 'EXTERNAL_COMMITS_DETECTED';
        throw new ArtifactStaleHeadError(connId, input.expectedBaseSha ?? sha('0'), branch.headSha);
      };
      await scheduler.tick(requester);
      expect(branch.readRun('stale-cron', 'sched-20261210T0735Z')).toBeNull();

      // 3. Restore ready + original commit; non-Error throw commits fallback errorDetail, and repeated stale head on finish yields cleanly.
      branch.state = 'ready';
      branch.reasonCode = null;
      artifacts.commitArtifacts = origCommit;
      const exec = await scheduler.runNow(requester, 'c1', 'stale-cron', { requestId: 'req-nonerr-1' });
      await vi.waitFor(() => {
        expect(branch.readRun('stale-cron', exec.runKey)?.outcome).toBe('failed');
      });
      expect(branch.readRun('stale-cron', exec.runKey)?.errorDetail).toBe('Job execution failed.');

      // 4. recoverInterrupted skips non-ready branch and missing version, and no-ops when issueNumber already matches after CAS retry.
      const makeRecRun = (jobId: string, version: number): JobRunYamlDocument => ({
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId,
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version,
        claimedByInstanceId: store.instanceId(),
        leaseExpiresAt: '2026-12-10T08:15:00.000Z',
        startedAt: '2026-12-10T07:30:00.000Z',
        finishedAt: null,
        durationSec: 0,
        runtime: 'github_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_pr',
        credits: null,
        outcome: 'running',
        summary: 'Run started.',
        errorDetail: null,
        externalRef: null,
        inputSnapshot: null,
        output: null,
        drafts: [],
      });
      const recAlreadyRef = makeRecRun('gh-already-ref', 1);
      const recMissingVer = makeRecRun('gh-missing-ver', 99);
      branch.seedFile('jobs/gh-already-ref/runs/sched-20261210T0730Z.yaml', serializeJobRunYaml(recAlreadyRef));
      branch.seedFile('jobs/gh-missing-ver/runs/sched-20261210T0730Z.yaml', serializeJobRunYaml(recMissingVer));
      store.upsertJobRun('c1', sha('8'), recAlreadyRef);
      store.upsertJobRun('c1', sha('7'), recMissingVer);

      // On first commit of launch externalRef, peer already wrote issueNumber: 60 -> CAS retry returns null cleanly.
      branch.failNextCommitWithStaleHead = () => {
        branch.seedFile(
          'jobs/gh-already-ref/runs/sched-20261210T0730Z.yaml',
          serializeJobRunYaml({
            ...recAlreadyRef,
            externalRef: {
              issueNumber: 60,
              issueUrl: 'https://github.com/org/repo-one/issues/60',
              taskId: null,
              taskUrl: null,
              pullNumber: null,
              pullUrl: null,
            },
          }),
        );
      };
      await scheduler.recoverInterrupted(requester);
      expect(branch.readRun('gh-already-ref', 'sched-20261210T0730Z')?.externalRef?.issueNumber).toBe(60);

      // Non-ready branch during recoverInterrupted skips cleanly.
      branch.state = 'drifted';
      branch.reasonCode = 'EXTERNAL_COMMITS_DETECTED';
      await scheduler.recoverInterrupted(requester);

      // Repeated stale head during transition returns null cleanly.
      branch.state = 'ready';
      branch.reasonCode = null;
      const expiredRun: JobRunYamlDocument = {
        ...recAlreadyRef,
        jobId: 'stale-cron',
        runKey: 'sched-20261210T0600Z',
        runtime: 'factory_managed',
        outputPolicy: 'draft_issues',
        leaseExpiresAt: '2026-12-10T06:45:00.000Z',
        startedAt: '2026-12-10T06:00:00.000Z',
      };
      branch.seedFile('jobs/stale-cron/runs/sched-20261210T0600Z.yaml', serializeJobRunYaml(expiredRun));
      artifacts.commitArtifacts = async (_req, connId, input) => {
        throw new ArtifactStaleHeadError(connId, input.expectedBaseSha ?? sha('0'), branch.headSha);
      };
      await scheduler.tick(requester);

      // Non-stale commit error during recoverInterrupted & runNow propagates/handles cleanly.
      store.upsertJobRun('c1', sha('6'), expiredRun);
      artifacts.commitArtifacts = async () => {
        throw new ApiFailure('PROVIDER_ERROR');
      };
      await scheduler.recoverInterrupted(requester);

      // Failed runNow clears cached promise so a retry with the same requestId can proceed once error clears.
      const retryJob = makeJobDoc('retry-job', { status: 'paused', contract: githubContract });
      branch.seedJob(retryJob, makeVersionDoc(retryJob));
      await expect(
        scheduler.runNow(requester, 'c1', 'retry-job', { requestId: 'req-retry-after-fail' }),
      ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
      artifacts.commitArtifacts = origCommit;

      // Competing active run created before CAS retry on manual runNow throws JOB_RUN_ALREADY_ACTIVE.
      branch.failNextCommitWithStaleHead = () => {
        branch.seedFile(
          'jobs/retry-job/runs/manual-20261210T073400Z-ffffff.yaml',
          serializeJobRunYaml({
            ...recAlreadyRef,
            jobId: 'retry-job',
            runKey: 'manual-20261210T073400Z-ffffff',
            trigger: 'manual',
            scheduledSlot: null,
          }),
        );
      };
      await expect(
        scheduler.runNow(requester, 'c1', 'retry-job', { requestId: 'req-retry-after-fail' }),
      ).rejects.toMatchObject({ code: 'JOB_RUN_ALREADY_ACTIVE' });

      // Competing job deletion before CAS retry on manual runNow throws NOT_FOUND.
      const doomedJob = makeJobDoc('doomed-job', { status: 'paused' });
      branch.seedJob(doomedJob, makeVersionDoc(doomedJob));
      branch.failNextCommitWithStaleHead = () => {
        branch.seedFile(
          'jobs/doomed-job/job.yaml',
          serializeJobYaml({ ...doomedJob, status: 'deleted', deletedAt: '2026-12-10T07:35:00.000Z' }),
        );
      };
      await expect(
        scheduler.runNow(requester, 'c1', 'doomed-job', { requestId: 'req-doomed-1' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      // Orphaned running github_managed run whose job is deleted is skipped cleanly during poll.
      branch.seedFile(
        'jobs/doomed-job/runs/sched-20261210T0730Z.yaml',
        serializeJobRunYaml({
          ...recAlreadyRef,
          jobId: 'doomed-job',
          externalRef: {
            issueNumber: 61,
            issueUrl: 'https://github.com/org/repo-one/issues/61',
            taskId: null,
            taskUrl: null,
            pullNumber: null,
            pullUrl: null,
          },
        }),
      );
      await scheduler.tick(requester);

      await scheduler.close();
    });

    it('uses a fresh nonce requestId on retry after transient RATE_LIMITED failure when finishing a completed github_managed run', async () => {
      let currentMs = Date.parse('2026-12-10T07:35:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('gh-retry-finish', { status: 'paused', contract: githubContract });

      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => ({ issueNumber: 88, issueUrl: 'https://github.com/org/repo-one/issues/88' })),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => ({
          done: true as const,
          outcome: 'succeeded' as const,
          summary: 'Copilot opened draft PR #99.',
          credits: 2.5,
          errorDetail: null,
          externalRef: {
            ...externalRef,
            taskId: 'task-900',
            taskUrl: 'https://github.com/org/repo-one/tasks/task-900',
            pullNumber: 99,
            pullUrl: 'https://github.com/org/repo-one/pull/99',
          },
        })),
      };

      const { scheduler, store, artifacts } = createHarness({
        branch,
        now: () => currentMs,
        githubManaged,
      });

      const runningRun: JobRunYamlDocument = {
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId: 'gh-retry-finish',
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version: 1,
        claimedByInstanceId: store.instanceId(),
        leaseExpiresAt: '2026-12-10T08:15:00.000Z',
        startedAt: '2026-12-10T07:30:00.000Z',
        finishedAt: null,
        durationSec: 0,
        runtime: 'github_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_pr',
        credits: null,
        outcome: 'running',
        summary: 'Run started.',
        errorDetail: null,
        externalRef: {
          issueNumber: 88,
          issueUrl: 'https://github.com/org/repo-one/issues/88',
          taskId: 'task-900',
          taskUrl: 'https://github.com/org/repo-one/tasks/task-900',
          pullNumber: null,
          pullUrl: null,
        },
        inputSnapshot: null,
        output: null,
        drafts: [],
      };
      branch.seedJob(job, makeVersionDoc(job), [runningRun]);

      // Simulate ArtifactEffectStore requestId uniqueness + failed-effect rejection.
      const seenRequests = new Map<string, { digest: string; failed: boolean }>();
      const observedRequestIds: string[] = [];
      const origCommit = artifacts.commitArtifacts;
      let shouldRateLimit = true;
      vi.spyOn(artifacts, 'commitArtifacts').mockImplementation(async (req, connId, input) => {
        observedRequestIds.push(input.requestId);
        const contentDigest = createHash('sha256').update(input.files[0]!.bytes).digest('hex');
        const prior = seenRequests.get(input.requestId);
        if (prior) {
          if (prior.digest !== contentDigest) {
            throw new ApiFailure('REQUEST_ID_REUSED');
          }
          if (prior.failed) {
            throw new ApiFailure('ATTACHMENT_CONFLICT');
          }
        }
        if (shouldRateLimit) {
          shouldRateLimit = false;
          seenRequests.set(input.requestId, { digest: contentDigest, failed: true });
          throw new ApiFailure('RATE_LIMITED');
        }
        seenRequests.set(input.requestId, { digest: contentDigest, failed: false });
        return origCommit(req, connId, input);
      });

      // Tick 1 hits transient 429 RATE_LIMITED when committing completion.
      await scheduler.tick(requester);
      expect(branch.readRun('gh-retry-finish', 'sched-20261210T0730Z')?.outcome).toBe('running');

      // Advance clock (so finishedAt/durationSec and contentDigest change) and retry on Tick 2.
      currentMs = Date.parse('2026-12-10T07:36:00.000Z');
      await scheduler.tick(requester);

      expect(observedRequestIds).toHaveLength(2);
      expect(observedRequestIds[0]).not.toBe(observedRequestIds[1]);
      expect(observedRequestIds[0]).toMatch(
        new RegExp(`^finish:sched-20261210T0730Z:${store.instanceId()}:[0-9a-f]{8}$`),
      );
      expect(observedRequestIds[1]).toMatch(
        new RegExp(`^finish:sched-20261210T0730Z:${store.instanceId()}:[0-9a-f]{8}$`),
      );
      expect(branch.readRun('gh-retry-finish', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'succeeded',
        finishedAt: '2026-12-10T07:36:00.000Z',
        durationSec: 360,
        credits: 2.5,
      });
      await scheduler.close();
    });

    it('pins runKey and startedMs across runNow retries with the same requestId after ATTACHMENT_UNCERTAIN', async () => {
      let currentMs = Date.parse('2026-12-10T09:00:05.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('pin-manual-job', { status: 'paused' });
      branch.seedJob(job, makeVersionDoc(job));

      let hexCall = 0;
      const randomHex = vi.fn((bytes: number) => `${++hexCall}`.padStart(bytes * 2, '0'));
      const gate = deferred<FactoryManagedJobResult>();
      const { scheduler, artifacts } = createHarness({
        branch,
        now: () => currentMs,
        randomHex,
        factoryManaged: {
          checkAvailability: vi.fn(async () => {}),
          execute: vi.fn(() => gate.promise),
        },
      });

      const captured: Array<{ requestId: string; primaryPath: string; repositoryPath: string; bytes: Buffer }> = [];
      const origCommit = artifacts.commitArtifacts;
      let failOnce = true;
      vi.spyOn(artifacts, 'commitArtifacts').mockImplementation(async (req, connId, input) => {
        captured.push({
          requestId: input.requestId,
          primaryPath: input.primaryPath,
          repositoryPath: input.files[0]!.repositoryPath,
          bytes: Buffer.from(input.files[0]!.bytes),
        });
        if (failOnce) {
          failOnce = false;
          throw new ApiFailure('ATTACHMENT_UNCERTAIN');
        }
        return origCommit(req, connId, input);
      });

      await expect(
        scheduler.runNow(requester, 'c1', 'pin-manual-job', { requestId: 'req-pin-1' }),
      ).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });

      // Advance wall clock before retrying with the exact same requestId.
      currentMs = Date.parse('2026-12-10T09:00:45.000Z');
      const retried = await scheduler.runNow(requester, 'c1', 'pin-manual-job', { requestId: 'req-pin-1' });

      expect(captured).toHaveLength(2);
      expect(captured[0]!.requestId).toBe('req-pin-1');
      expect(captured[1]!.requestId).toBe('req-pin-1');
      expect(captured[1]!.primaryPath).toBe(captured[0]!.primaryPath);
      expect(captured[1]!.repositoryPath).toBe(captured[0]!.repositoryPath);
      expect(Buffer.compare(captured[0]!.bytes, captured[1]!.bytes)).toBe(0);
      expect(retried.runKey).toBe('manual-20261210T090005Z-000001');
      expect(retried.startedAt).toBe('2026-12-10T09:00:05.000Z');
      expect(randomHex).toHaveBeenCalledTimes(1);

      gate.resolve(makeFactoryResult({ outcome: 'succeeded', drafts: [] }));
      await scheduler.close();
    });

    it('PR #113 Thread #21: syncs active connections every tick and staggers idle connections on idleSyncIntervalMs', async () => {
      let currentMs = Date.parse('2026-12-10T06:00:00.000Z');
      const db = makeDb();
      try {
        db.exec(`
          INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
            VALUES ('r3','github','github.com','1','103','https://github.com/org/repo-idle');
          INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c3','r3','u1','i1',1);
        `);
        const connections: JobConnectionInfo[] = [
          ...defaultConnections,
          { id: 'c3', repoId: 'r3', name: 'org/repo-idle', provider: 'github', host: 'github.com' },
        ];

        const branchActive = new InMemoryArtifactBranch();
        const branchIdle = new InMemoryArtifactBranch();
        const activeJob = makeJobDoc('active-job', {
          contract: { ...baseContract, cron: '30 7 * * *' },
        });
        branchActive.seedJob(activeJob, makeVersionDoc(activeJob));

        const svcActive = branchActive.asService();
        const svcIdle = branchIdle.asService();
        const artifacts: Pick<
          ArtifactGitHubService,
          'commitArtifacts' | 'getBranchStatus' | 'syncBranch' | 'listNamespaceTree' | 'readBlobBySha'
        > = {
          getBranchStatus: (req, connId) =>
            connId === 'c1' ? svcActive.getBranchStatus(req, connId) : svcIdle.getBranchStatus(req, connId),
          syncBranch: (req, connId) =>
            connId === 'c1' ? svcActive.syncBranch(req, connId) : svcIdle.syncBranch(req, connId),
          listNamespaceTree: (req, connId, ns, shaArg) =>
            connId === 'c1'
              ? svcActive.listNamespaceTree(req, connId, ns, shaArg)
              : svcIdle.listNamespaceTree(req, connId, ns, shaArg),
          readBlobBySha: (req, connId, blobSha, maxBytes) =>
            connId === 'c1'
              ? svcActive.readBlobBySha(req, connId, blobSha, maxBytes)
              : svcIdle.readBlobBySha(req, connId, blobSha, maxBytes),
          commitArtifacts: (req, connId, input) =>
            connId === 'c1'
              ? svcActive.commitArtifacts(req, connId, input)
              : svcIdle.commitArtifacts(req, connId, input),
        };

        const store = createJobStore(db, () => currentMs);
        const sync = createJobSyncService({
          artifacts,
          store,
          listConnections: () => connections,
          now: () => currentMs,
        });
        const syncConnSpy = vi.spyOn(sync, 'syncConnection');

        const scheduler = createJobScheduler({
          store,
          artifacts,
          sync,
          factoryManaged: { checkAvailability: vi.fn(async () => {}), execute: vi.fn() },
          githubManaged: {
            checkAvailability: vi.fn(async () => {}),
            launch: vi.fn(),
            reconcileMarkerIssue: vi.fn(async () => null),
            poll: vi.fn(),
          },
          listConnections: () => connections,
          now: () => currentMs,
          idleSyncIntervalMs: 5 * 60_000,
        });

        // Tick 1 (t=0): initial discovery syncs both c1 (active) and c3 (idle); skips ADO c2
        await scheduler.tick(requester);
        expect(syncConnSpy.mock.calls.map((c) => c[1])).toEqual(['c1', 'c3']);
        syncConnSpy.mockClear();

        // Tick 2 (t=+30s): active c1 syncs; idle c3 is staggered (skipped)
        currentMs += 30_000;
        await scheduler.tick(requester);
        expect(syncConnSpy.mock.calls.map((c) => c[1])).toEqual(['c1']);
        syncConnSpy.mockClear();

        // Tick 3 (t=+4m30s): still < 5m -> idle c3 still skipped
        currentMs += 4 * 60_000;
        await scheduler.tick(requester);
        expect(syncConnSpy.mock.calls.map((c) => c[1])).toEqual(['c1']);
        syncConnSpy.mockClear();

        // Another instance adds an active job to c3; at t=+5m idle c3 syncs and discovers it
        const discoveredJob = makeJobDoc('discovered-job', {
          contract: { ...baseContract, cron: '30 7 * * *' },
        });
        branchIdle.seedJob(discoveredJob, makeVersionDoc(discoveredJob));
        currentMs += 30_000;
        await scheduler.tick(requester);
        expect(syncConnSpy.mock.calls.map((c) => c[1])).toEqual(['c1', 'c3']);
        syncConnSpy.mockClear();

        // Tick 5 (t=+5m30s): c3 now has an active job, so it syncs on every 30s tick too!
        currentMs += 30_000;
        await scheduler.tick(requester);
        expect(syncConnSpy.mock.calls.map((c) => c[1])).toEqual(['c1', 'c3']);
        syncConnSpy.mockClear();

        // Removing c3 from connections prunes its lastSyncByConnection entry cleanly; errors on syncConnection are isolated.
        connections.splice(connections.findIndex((c) => c.id === 'c3'), 1);
        syncConnSpy.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
        currentMs += 30_000;
        await scheduler.tick(requester);
        expect(syncConnSpy.mock.calls.map((c) => c[1])).toEqual(['c1']);

        await scheduler.close();
      } finally {
        db.close();
      }
    });
  });

  describe('PR #113 Batch 5 hardening regressions', () => {
    it('Thread #6: preserves completed factory_managed report, credits, and drafts across transient commit failure and double CAS conflict, flushing on next tick/recoverInterrupted with Copilot executed once', async () => {
      let currentMs = Date.parse('2026-12-10T07:31:00.000Z');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const branch = new InMemoryArtifactBranch();
      const jobTransient = makeJobDoc('durable-transient', {
        contract: { ...baseContract, cron: '*/5 * * * *' },
      });
      const jobDoubleCas = makeJobDoc('durable-double-cas', {
        status: 'paused',
        contract: { ...baseContract, cron: '*/5 * * * *' },
      });
      branch.seedJob(jobTransient, makeVersionDoc(jobTransient));
      branch.seedJob(jobDoubleCas, makeVersionDoc(jobDoubleCas));

      const execute = vi.fn(async () => makeFactoryResult({
        outcome: 'needs_decision',
        summary: 'Valuable report with 1 draft.',
        credits: 2.75,
      }));
      const { scheduler, store, artifacts } = createHarness({
        branch,
        now: () => currentMs,
        factoryManaged: { checkAvailability: vi.fn(async () => {}), execute },
      });

      const origCommit = artifacts.commitArtifacts;
      let failFinishTransient = true;
      let failFinishDoubleCasRemaining = 0;
      vi.spyOn(artifacts, 'commitArtifacts').mockImplementation(async (req, connId, input) => {
        if (input.requestId.startsWith('finish:') && input.scopeId === 'durable-transient' && failFinishTransient) {
          failFinishTransient = false;
          throw new ApiFailure('PROVIDER_ERROR');
        }
        if (input.requestId.startsWith('finish:') && input.scopeId === 'durable-double-cas' && failFinishDoubleCasRemaining > 0) {
          failFinishDoubleCasRemaining -= 1;
          throw new ArtifactStaleHeadError(connId, input.expectedBaseSha ?? sha('0'), branch.headSha);
        }
        return origCommit(req, connId, input);
      });

      // 1. Transient failure after execute succeeds: retained in job_pending_completions, NOT marked failed!
      await scheduler.tick(requester);
      await vi.waitFor(() => {
        expect(store.listPendingCompletions(requester.id)).toHaveLength(1);
      });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(branch.readRun('durable-transient', 'sched-20261210T0730Z')?.outcome).toBe('running');
      expect(store.listPendingCompletions(requester.id)[0]?.attempts).toBe(1);

      // Next tick flushes pending completion to Git without re-running Copilot!
      currentMs = Date.parse('2026-12-10T07:32:00.000Z');
      await scheduler.tick(requester);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(store.listPendingCompletions(requester.id)).toEqual([]);
      expect(branch.readRun('durable-transient', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'needs_decision',
        summary: 'Valuable report with 1 draft.',
        credits: 2.75,
      });
      expect(branch.readRun('durable-transient', 'sched-20261210T0730Z')?.drafts).toHaveLength(1);

      // 2. Double CAS conflict on finish: retained and flushed during recoverInterrupted BEFORE failing crashed local runs!
      failFinishDoubleCasRemaining = 2;
      const manual = await scheduler.runNow(requester, 'c1', 'durable-double-cas', { requestId: 'req-cas-durable' });
      await vi.waitFor(() => {
        expect(store.listPendingCompletions(requester.id)).toHaveLength(1);
      });
      expect(execute).toHaveBeenCalledTimes(2);
      expect(branch.readRun('durable-double-cas', manual.runKey)?.outcome).toBe('running');

      // Calling recoverInterrupted must flush the pending completion instead of marking it failed!
      await scheduler.recoverInterrupted(requester);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(store.listPendingCompletions(requester.id)).toEqual([]);
      expect(branch.readRun('durable-double-cas', manual.runKey)).toMatchObject({
        outcome: 'needs_decision',
        summary: 'Valuable report with 1 draft.',
        credits: 2.75,
      });

      // 3. Stale pending completion when remote branch already holds a terminal run is deleted cleanly.
      const alreadyTerminal = branch.readRun('durable-double-cas', manual.runKey)!;
      store.savePendingCompletion({
        connectionId: 'c1',
        userId: requester.id,
        jobId: 'durable-double-cas',
        runKey: manual.runKey,
        runDoc: alreadyTerminal,
      });
      await scheduler.tick(requester);
      expect(store.listPendingCompletions(requester.id)).toEqual([]);

      // 4. Failed flush during recoverInterrupted keeps the pending completion AND skips failing the local run.
      const pendingDuringOutage: JobRunYamlDocument = {
        ...alreadyTerminal,
        jobId: 'durable-double-cas',
        runKey: 'sched-20261210T0735Z',
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:35:00.000Z',
        outcome: 'running',
        finishedAt: null,
      };
      branch.seedFile('jobs/durable-double-cas/runs/sched-20261210T0735Z.yaml', serializeJobRunYaml(pendingDuringOutage));
      store.upsertJobRun('c1', sha('c'), pendingDuringOutage);
      store.savePendingCompletion({
        connectionId: 'c1',
        userId: requester.id,
        jobId: 'durable-double-cas',
        runKey: 'sched-20261210T0735Z',
        runDoc: { ...pendingDuringOutage, outcome: 'succeeded', finishedAt: '2026-12-10T07:36:00.000Z' },
      });

      // When branch is drifted, flushPendingCompletions skips without deleting.
      branch.state = 'drifted';
      branch.reasonCode = 'EXTERNAL_COMMITS_DETECTED';
      await scheduler.recoverInterrupted(requester);
      expect(store.listPendingCompletions(requester.id)).toHaveLength(1);

      // When flush throws transient error, recoverInterrupted retains pending completion and does NOT mark run failed.
      branch.state = 'ready';
      branch.reasonCode = null;
      vi.spyOn(artifacts, 'commitArtifacts').mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
      await scheduler.recoverInterrupted(requester);
      expect(store.listPendingCompletions(requester.id)).toHaveLength(1);
      expect(branch.readRun('durable-double-cas', 'sched-20261210T0735Z')?.outcome).toBe('running');

      // When flush hits double CAS conflict, attempt is recorded and next tick succeeds cleanly.
      vi.spyOn(artifacts, 'commitArtifacts')
        .mockRejectedValueOnce(new ArtifactStaleHeadError('c1', branch.headSha, branch.headSha))
        .mockRejectedValueOnce(new ArtifactStaleHeadError('c1', branch.headSha, branch.headSha));
      await scheduler.tick(requester);
      expect(store.listPendingCompletions(requester.id)).toHaveLength(1);

      await scheduler.tick(requester);
      expect(store.listPendingCompletions(requester.id)).toEqual([]);
      expect(branch.readRun('durable-double-cas', 'sched-20261210T0735Z')?.outcome).toBe('succeeded');

      warnSpy.mockRestore();
      await scheduler.close();
    });

    it('Thread #3: keeps non-terminal github_managed runs blocking cron and runNow past 45m lease expiry and refreshes active task leases', async () => {
      let currentMs = Date.parse('2026-12-10T08:31:00.000Z'); // 61m after 07:30 start (past 45m lease!)
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('long-gh-job', {
        contract: { ...githubContract, cron: '*/30 * * * *' },
      });
      const oldRun: JobRunYamlDocument = {
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId: 'long-gh-job',
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version: 1,
        claimedByInstanceId: 'inst-other01',
        leaseExpiresAt: '2026-12-10T08:15:00.000Z',
        startedAt: '2026-12-10T07:30:00.000Z',
        finishedAt: null,
        durationSec: 0,
        runtime: 'github_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_pr',
        credits: null,
        outcome: 'running',
        summary: 'Run started.',
        errorDetail: null,
        externalRef: {
          issueNumber: 88,
          issueUrl: 'https://github.com/org/repo-one/issues/88',
          taskId: 'task-long-running',
          taskUrl: 'https://github.com/org/repo-one/tasks/task-long-running',
          pullNumber: null,
          pullUrl: null,
        },
        inputSnapshot: null,
        output: null,
        drafts: [],
      };
      branch.seedJob(job, makeVersionDoc(job), [oldRun]);

      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => ({ issueNumber: 99, issueUrl: 'https://github.com/org/repo-one/issues/99' })),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => ({ done: false as const, externalRef })),
      };

      const { scheduler } = createHarness({
        branch,
        now: () => currentMs,
        githubManaged,
      });

      // runNow BEFORE tick (still past 45m lease!) must reject with 409 JOB_RUN_ALREADY_ACTIVE!
      await expect(
        scheduler.runNow(requester, 'c1', 'long-gh-job', { requestId: 'req-blocked-past-lease' }),
      ).rejects.toMatchObject({ code: 'JOB_RUN_ALREADY_ACTIVE' });
      expect(githubManaged.launch).not.toHaveBeenCalled();

      // Cron tick at 08:31 (08:30 slot due, old 07:30 run still active past 45m) must NOT start a duplicate run
      // AND must refresh leaseExpiresAt because taskId is confirmed active!
      await scheduler.tick(requester);
      expect(branch.readRun('long-gh-job', 'sched-20261210T0830Z')).toBeNull();
      expect(githubManaged.launch).not.toHaveBeenCalled();
      const refreshed = branch.readRun('long-gh-job', 'sched-20261210T0730Z')!;
      expect(refreshed.outcome).toBe('running');
      expect(Date.parse(refreshed.leaseExpiresAt)).toBe(currentMs + 45 * 60_000);

      await scheduler.close();
    });

    it('Thread #4: revalidates reloaded contract on CAS retry and rejects with CAPABILITY_UNAVAILABLE without launching githubManaged if edited to byoc', async () => {
      const nowMs = Date.parse('2026-12-10T09:00:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('switch-to-byoc', { status: 'paused', contract: baseContract });
      branch.seedJob(job, makeVersionDoc(job));

      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => ({ issueNumber: 1, issueUrl: 'https://github.com/org/repo-one/issues/1' })),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ externalRef }) => ({ done: false as const, externalRef })),
      };
      const factoryManaged: FactoryManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        execute: vi.fn(async () => makeFactoryResult()),
      };

      const { scheduler } = createHarness({
        branch,
        now: () => nowMs,
        factoryManaged,
        githubManaged,
      });

      // Between initial checkAvailability (factory_managed) and CAS retry, another edit switches job to byoc!
      branch.failNextCommitWithStaleHead = () => {
        branch.seedFile(
          'jobs/switch-to-byoc/job.yaml',
          serializeJobYaml({
            ...job,
            updatedAt: '2026-12-10T09:00:00.000Z',
            contract: byocContract,
          }),
        );
      };

      await expect(
        scheduler.runNow(requester, 'c1', 'switch-to-byoc', { requestId: 'req-switch-byoc' }),
      ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
      expect(githubManaged.launch).not.toHaveBeenCalled();
      expect(factoryManaged.execute).not.toHaveBeenCalled();

      await scheduler.close();
    });

    it('Thread #5: rejects existing runKey on attempt 0 inside commitSlotClaim when peer finishes slot during checkAvailability', async () => {
      const nowMs = Date.parse('2026-12-10T07:31:00.000Z');
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('race-finished-slot', { contract: { ...baseContract, cron: '*/5 * * * *' } });
      branch.seedJob(job, makeVersionDoc(job));

      const execute = vi.fn(async () => makeFactoryResult());
      let injectPeerCompletion = true;

      const { store, sync, artifacts, githubManaged } = createHarness({ branch, now: () => nowMs });
      const scheduler = createJobScheduler({
        store,
        artifacts,
        sync,
        factoryManaged: {
          checkAvailability: vi.fn(async () => {
            if (!injectPeerCompletion) return;
            injectPeerCompletion = false;
            // While checkAvailability awaits, peer finishes sched-20261210T0730Z and sync projects it locally!
            const completedRun: JobRunYamlDocument = {
              schemaVersion: 1,
              kind: 'software-factory-job-run',
              jobId: 'race-finished-slot',
              runKey: 'sched-20261210T0730Z',
              runNumber: 1,
              trigger: 'schedule',
              scheduledSlot: '2026-12-10T07:30:00.000Z',
              version: 1,
              claimedByInstanceId: 'inst-peer9999',
              leaseExpiresAt: '2026-12-10T08:15:00.000Z',
              startedAt: '2026-12-10T07:30:01.000Z',
              finishedAt: '2026-12-10T07:30:40.000Z',
              durationSec: 39,
              runtime: 'factory_managed',
              model: 'claude-sonnet-4.5',
              reasoningEffort: 'medium',
              outputPolicy: 'draft_issues',
              credits: 0.9,
              outcome: 'succeeded',
              summary: 'Completed by peer instance.',
              errorDetail: null,
              externalRef: null,
              inputSnapshot: null,
              output: { reportMarkdown: 'Peer report', truncated: false },
              drafts: [],
            };
            branch.seedFile('jobs/race-finished-slot/runs/sched-20261210T0730Z.yaml', serializeJobRunYaml(completedRun));
            await sync.syncConnection(requester, 'c1', { force: true });
          }),
          execute,
        },
        githubManaged,
        listConnections: () => defaultConnections,
        now: () => nowMs,
      });

      await scheduler.tick(requester);
      expect(execute).not.toHaveBeenCalled();
      expect(branch.readRun('race-finished-slot', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'succeeded',
        claimedByInstanceId: 'inst-peer9999',
        summary: 'Completed by peer instance.',
      });
      await scheduler.close();
    });

    it('Thread #7: reconciles hidden marker issue on cross-instance takeover after lease expiry instead of falsely expiring', async () => {
      const nowMs = Date.parse('2026-12-10T08:20:00.000Z'); // past 08:15 lease expiry
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('cross-inst-gh', { status: 'paused', contract: githubContract });
      const unclaimedRefRun: JobRunYamlDocument = {
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId: 'cross-inst-gh',
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version: 1,
        claimedByInstanceId: 'inst-dead000a',
        leaseExpiresAt: '2026-12-10T08:15:00.000Z',
        startedAt: '2026-12-10T07:30:00.000Z',
        finishedAt: null,
        durationSec: 0,
        runtime: 'github_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_pr',
        credits: null,
        outcome: 'running',
        summary: 'Run started.',
        errorDetail: null,
        externalRef: null,
        inputSnapshot: null,
        output: null,
        drafts: [],
      };
      branch.seedJob(job, makeVersionDoc(job), [unclaimedRefRun]);

      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => ({ issueNumber: 1, issueUrl: 'https://github.com/org/repo-one/issues/1' })),
        reconcileMarkerIssue: vi.fn(async () => ({
          issueNumber: 321,
          issueUrl: 'https://github.com/org/repo-one/issues/321',
        })),
        poll: vi.fn(async ({ externalRef }) => ({
          done: true as const,
          outcome: 'succeeded' as const,
          summary: 'Recovered PR #322 from marker issue #321.',
          credits: 1.5,
          errorDetail: null,
          externalRef: {
            ...externalRef,
            taskId: 'task-321',
            taskUrl: 'https://github.com/org/repo-one/tasks/task-321',
            pullNumber: 322,
            pullUrl: 'https://github.com/org/repo-one/pull/322',
          },
        })),
      };

      const { scheduler, sync } = createHarness({ branch, now: () => nowMs, githubManaged });
      await scheduler.tick(requester);

      expect(githubManaged.reconcileMarkerIssue).toHaveBeenCalledTimes(1);
      expect(githubManaged.poll).toHaveBeenCalledTimes(1);
      expect(branch.readRun('cross-inst-gh', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'succeeded',
        credits: 1.5,
        externalRef: {
          issueNumber: 321,
          taskId: 'task-321',
          pullNumber: 322,
        },
      });

      // Definite error from reconcileMarkerIssue past expiry transitions run to failed recovery state.
      const errRun: JobRunYamlDocument = {
        ...unclaimedRefRun,
        runKey: 'sched-20261210T0735Z',
        scheduledSlot: '2026-12-10T07:35:00.000Z',
        runNumber: 2,
      };
      branch.seedFile('jobs/cross-inst-gh/runs/sched-20261210T0735Z.yaml', serializeJobRunYaml(errRun));
      await sync.syncConnection(requester, 'c1', { force: true });
      (githubManaged.reconcileMarkerIssue as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new ApiFailure('NOT_FOUND'),
      );
      await scheduler.tick(requester);
      expect(branch.readRun('cross-inst-gh', 'sched-20261210T0735Z')).toMatchObject({
        outcome: 'failed',
        errorDetail: 'Unable to reconcile GitHub Copilot task outcome after lease expiry.',
      });
      await scheduler.close();
    });

    it('Threads #18 & #19: polls active github_managed runs after job deletion or outputPolicy edit, and fails explicitly after repeated or definite poll errors past expiry', async () => {
      const nowMs = Date.parse('2026-12-10T08:25:00.000Z'); // past 08:15 expiry
      const branch = new InMemoryArtifactBranch();

      const deletedJob = makeJobDoc('deleted-gh-job', {
        status: 'deleted',
        deletedAt: '2026-12-10T07:45:00.000Z',
        contract: githubContract,
      });
      const editedPolicyJob = makeJobDoc('edited-policy-job', {
        status: 'paused',
        contract: { ...githubContract, runtime: 'factory_managed', outputPolicy: 'report_only' },
      });
      const flakyPollJob = makeJobDoc('flaky-poll-job', { status: 'paused', contract: githubContract });
      const missingRepoJob = makeJobDoc('missing-repo-job', { status: 'paused', contract: githubContract });

      const makeActiveGhRun = (jobId: string, issueNumber: number): JobRunYamlDocument => ({
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId,
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version: 1,
        claimedByInstanceId: 'inst-other01',
        leaseExpiresAt: '2026-12-10T08:15:00.000Z',
        startedAt: '2026-12-10T07:30:00.000Z',
        finishedAt: null,
        durationSec: 0,
        runtime: 'github_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_pr',
        credits: null,
        outcome: 'running',
        summary: 'Run started.',
        errorDetail: null,
        externalRef: {
          issueNumber,
          issueUrl: `https://github.com/org/repo-one/issues/${issueNumber}`,
          taskId: `task-${issueNumber}`,
          taskUrl: `https://github.com/org/repo-one/tasks/task-${issueNumber}`,
          pullNumber: null,
          pullUrl: null,
        },
        inputSnapshot: null,
        output: null,
        drafts: [],
      });

      branch.seedJob(deletedJob, makeVersionDoc(deletedJob), [makeActiveGhRun('deleted-gh-job', 401)]);
      branch.seedJob(editedPolicyJob, makeVersionDoc(editedPolicyJob), [makeActiveGhRun('edited-policy-job', 402)]);
      branch.seedJob(flakyPollJob, makeVersionDoc(flakyPollJob), [makeActiveGhRun('flaky-poll-job', 403)]);
      branch.seedJob(missingRepoJob, makeVersionDoc(missingRepoJob), [makeActiveGhRun('missing-repo-job', 404)]);

      const observedPolicies = new Map<string, string>();
      const githubManaged: GitHubManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {}),
        launch: vi.fn(async () => ({ issueNumber: 1, issueUrl: 'https://github.com/org/repo-one/issues/1' })),
        reconcileMarkerIssue: vi.fn(async () => null),
        poll: vi.fn(async ({ jobName, outputPolicy, externalRef }) => {
          observedPolicies.set(jobName, outputPolicy);
          if (jobName === 'flaky-poll-job') {
            throw new ApiFailure('PROVIDER_ERROR');
          }
          if (jobName === 'missing-repo-job') {
            throw new ApiFailure('NOT_FOUND');
          }
          return {
            done: true as const,
            outcome: 'succeeded' as const,
            summary: `Completed ${jobName}.`,
            credits: 1.0,
            errorDetail: null,
            externalRef,
          };
        }),
      };

      const { scheduler, sync } = createHarness({ branch, now: () => nowMs, githubManaged });

      // Tick 1: deleted-gh-job and edited-policy-job complete (both passed run.outputPolicy === 'draft_pr');
      // missing-repo-job fails immediately on definite NOT_FOUND; flaky-poll-job stays running (1/3 failures).
      await scheduler.tick(requester);
      expect(observedPolicies.get('deleted-gh-job')).toBe('draft_pr');
      expect(observedPolicies.get('edited-policy-job')).toBe('draft_pr');
      expect(branch.readRun('deleted-gh-job', 'sched-20261210T0730Z')?.outcome).toBe('succeeded');
      expect(branch.readRun('edited-policy-job', 'sched-20261210T0730Z')?.outcome).toBe('succeeded');
      expect(branch.readRun('missing-repo-job', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'failed',
        errorDetail: 'Unable to reconcile GitHub Copilot task outcome after lease expiry.',
      });
      expect(branch.readRun('flaky-poll-job', 'sched-20261210T0730Z')?.outcome).toBe('running');

      // Tick 2: flaky-poll-job fails 2/3 -> still running
      await scheduler.tick(requester);
      expect(branch.readRun('flaky-poll-job', 'sched-20261210T0730Z')?.outcome).toBe('running');

      // Tick 3: flaky-poll-job hits 3/3 threshold -> explicit failed recovery state!
      await scheduler.tick(requester);
      expect(branch.readRun('flaky-poll-job', 'sched-20261210T0730Z')).toMatchObject({
        outcome: 'failed',
        errorDetail: 'Unable to reconcile GitHub Copilot task outcome after lease expiry.',
      });

      // Stale expiredPollFailures entry is pruned when a peer finishes the run before next tick.
      const peerRecoveredRun = makeActiveGhRun('flaky-poll-job', 405);
      peerRecoveredRun.runKey = 'sched-20261210T0735Z';
      peerRecoveredRun.scheduledSlot = '2026-12-10T07:35:00.000Z';
      peerRecoveredRun.runNumber = 2;
      branch.seedFile('jobs/flaky-poll-job/runs/sched-20261210T0735Z.yaml', serializeJobRunYaml(peerRecoveredRun));
      await sync.syncConnection(requester, 'c1', { force: true });
      await scheduler.tick(requester); // records failure #1 in expiredPollFailures
      branch.seedFile(
        'jobs/flaky-poll-job/runs/sched-20261210T0735Z.yaml',
        serializeJobRunYaml({ ...peerRecoveredRun, outcome: 'succeeded', finishedAt: '2026-12-10T08:25:00.000Z' }),
      );
      await sync.syncConnection(requester, 'c1', { force: true });
      await scheduler.tick(requester); // prunes stale key cleanly

      await scheduler.close();
    });

    it('Thread #20: records lastScheduleProblem and logs sanitized warning on availability failure, then clears it on successful claim', async () => {
      let currentMs = Date.parse('2026-12-10T07:31:00.000Z');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const branch = new InMemoryArtifactBranch();
      const job = makeJobDoc('diag-job', { contract: { ...baseContract, cron: '*/5 * * * *' } });
      branch.seedJob(job, makeVersionDoc(job));

      let failAvailability = true;
      const factoryManaged: FactoryManagedJobExecutor = {
        checkAvailability: vi.fn(async () => {
          if (failAvailability) {
            throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
          }
        }),
        execute: vi.fn(async () => makeFactoryResult({ outcome: 'succeeded', drafts: [] })),
      };

      const { scheduler, store } = createHarness({
        branch,
        now: () => currentMs,
        factoryManaged,
      });

      // Tick 1: availability fails -> sanitized warning + lastScheduleProblem persisted in SQLite!
      const logExporter = new InMemoryLogRecordExporter();
      logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: logExporter })] }));
      await scheduler.tick(requester);
      expect(logExporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
        severityText: 'WARN',
        body: 'SCHEDULED_JOB_SLOT_SKIPPED',
        attributes: expect.objectContaining({ reasonCode: 'COPILOT_REAUTH_REQUIRED' }),
      }));
      expect(store.getJob(requester.id, 'c1', 'diag-job')?.lastScheduleProblem).toEqual({
        code: 'COPILOT_REAUTH_REQUIRED',
        at: '2026-12-10T07:31:00.000Z',
      });

      // Tick 2: availability succeeds -> claim succeeds and clears lastScheduleProblem!
      failAvailability = false;
      currentMs = Date.parse('2026-12-10T07:32:00.000Z');
      await scheduler.tick(requester);
      await vi.waitFor(() => {
        expect(branch.readRun('diag-job', 'sched-20261210T0730Z')?.outcome).toBe('succeeded');
      });
      expect(store.getJob(requester.id, 'c1', 'diag-job')?.lastScheduleProblem).toBeNull();

      logs.disable();
      warnSpy.mockRestore();
      await scheduler.close();
    });
  });
});
