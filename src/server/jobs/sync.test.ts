import { createHash } from 'node:crypto';
import SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactBranchStatus } from '../../shared/artifacts.js';
import {
  JOB_RUN_YAML_MAX_BYTES,
  JOB_YAML_MAX_BYTES,
  serializeJobRunYaml,
  serializeJobVersionYaml,
  serializeJobYaml,
  type JobContractDocument,
  type JobRunYamlDocument,
  type JobVersionYamlDocument,
  type JobYamlDocument,
} from '../../shared/jobs-schema.js';
import { ApiFailure } from '../http/problems.js';
import { migrate } from '../persistence/migrations.js';
import type { ArtifactTreeEntry } from '../repositories/artifact-github.js';
import { createJobStore } from './store.js';
import { createJobSyncService, type JobConnectionInfo } from './sync.js';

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

function makeJob(id: string, overrides: Partial<JobYamlDocument> = {}): JobYamlDocument {
  return {
    schemaVersion: 1,
    kind: 'software-factory-job',
    id,
    name: id,
    description: `Description for ${id}`,
    status: 'active',
    currentVersion: 1,
    createdAt: '2026-12-10T07:00:00.000Z',
    updatedAt: '2026-12-10T07:00:00.000Z',
    deletedAt: null,
    contract: baseContract,
    ...overrides,
  };
}

function makeVersion(
  jobId: string,
  version: number,
  overrides: Partial<JobVersionYamlDocument> = {},
): JobVersionYamlDocument {
  return {
    schemaVersion: 1,
    kind: 'software-factory-job-version',
    jobId,
    version,
    savedAt: `2026-12-10T07:0${Math.min(version, 9)}:00.000Z`,
    note: `Version ${version}`,
    contractSnapshot: baseContract,
    instructions: `Instructions for ${jobId} v${version}`,
    ...overrides,
  };
}

function makeRun(
  jobId: string,
  runKey: string,
  runNumber: number,
  overrides: Partial<JobRunYamlDocument> = {},
): JobRunYamlDocument {
  return {
    schemaVersion: 1,
    kind: 'software-factory-job-run',
    jobId,
    runKey,
    runNumber,
    trigger: 'schedule',
    scheduledSlot: '2026-12-10T07:30:00.000Z',
    version: 1,
    claimedByInstanceId: 'inst-0123abcd',
    leaseExpiresAt: '2026-12-10T07:45:00.000Z',
    startedAt: '2026-12-10T07:30:02.000Z',
    finishedAt: '2026-12-10T07:31:02.000Z',
    durationSec: 60,
    runtime: 'factory_managed',
    model: 'claude-sonnet-4.5',
    reasoningEffort: 'medium',
    outputPolicy: 'draft_issues',
    credits: 1.2,
    outcome: 'succeeded',
    summary: `Summary for ${runKey}`,
    errorDetail: null,
    externalRef: null,
    inputSnapshot: null,
    output: { reportMarkdown: '# Report', truncated: false },
    drafts: [],
    ...overrides,
  };
}

function makeBranch(
  connectionId: string,
  overrides: Partial<Extract<ArtifactBranchStatus, { branchName: string }>> = {},
): ArtifactBranchStatus {
  return {
    connectionId,
    branchName: 'software-factory-artifacts-alice',
    ownerAlias: 'alice',
    state: 'ready',
    reasonCode: null,
    rootCommitSha: sha('0'),
    lastFactoryCommitSha: sha('1'),
    observedHeadSha: sha('1'),
    lastVerifiedAt: '2026-12-10T08:00:00.000Z',
    ...overrides,
  };
}

function makeDb() {
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('u1');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i2','u1','azure_devops','dev.azure.com','77');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('r1','github','github.com','1','101','https://github.com/org/repo-one');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('r2','azure_devops','dev.azure.com','org','202','https://dev.azure.com/org/proj/_git/ado-repo');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('r3','github','github.com','1','103','https://github.com/org/repo-three');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c2','r2','u1','i2',1);
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c3','r3','u1','i1',1);
  `);
  return db;
}

const defaultConnections: JobConnectionInfo[] = [
  { id: 'c1', repoId: 'r1', name: 'org/repo-one', provider: 'github', host: 'github.com' },
  { id: 'c2', repoId: 'r2', name: 'org/ado-repo', provider: 'azure_devops', host: 'dev.azure.com' },
  { id: 'c3', repoId: 'r3', name: 'org/repo-three', provider: 'github', host: 'github.com' },
];

describe('createJobSyncService', () => {
  const dbs: SQLite.Database[] = [];
  const open = () => {
    const db = makeDb();
    dbs.push(db);
    return db;
  };

  afterEach(() => {
    while (dbs.length > 0) dbs.pop()!.close();
  });

  it('skips listNamespaceTree when synced_head_sha matches branch.lastFactoryCommitSha and !force', async () => {
    const db = open();
    let nowMs = 1_765_350_000_000;
    const store = createJobStore(db, () => nowMs);
    store.setBranchSync({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: sha('1'),
      lastSyncedAt: 1_765_340_000_000,
      syncErrorCode: null,
    });

    const branch = makeBranch('c1', { lastFactoryCommitSha: sha('1'), observedHeadSha: sha('1') });
    const syncBranch = vi.fn().mockResolvedValue(branch);
    const listNamespaceTree = vi.fn();
    const readBlobBySha = vi.fn();

    const sync = createJobSyncService({
      artifacts: { syncBranch, listNamespaceTree, readBlobBySha },
      store,
      listConnections: () => defaultConnections,
      now: () => nowMs,
    });

    const result = await sync.syncConnection(requester, 'c1');
    expect(result).toEqual({ synced: false, branch });
    expect(syncBranch).toHaveBeenCalledWith(requester, 'c1');
    expect(listNamespaceTree).not.toHaveBeenCalled();
    expect(readBlobBySha).not.toHaveBeenCalled();
    expect(store.getBranchSync('c1')).toMatchObject({
      syncedHeadSha: sha('1'),
      lastSyncedAt: nowMs,
      syncErrorCode: null,
    });

    // With force: true, listNamespaceTree IS called even for the same head SHA.
    listNamespaceTree.mockResolvedValue({ commitSha: sha('1'), entries: [] });
    nowMs += 5_000;
    const forced = await sync.syncConnection(requester, 'c1', { force: true });
    expect(forced).toEqual({ synced: true, branch });
    expect(listNamespaceTree).toHaveBeenCalledWith(requester, 'c1', 'jobs', sha('1'));
  });

  it('incrementally fetches only new or changed blobs, projects jobs/versions/runs, and prunes removed entries', async () => {
    const db = open();
    let nowMs = 1_765_350_000_000;
    const store = createJobStore(db, () => nowMs);

    const jobA = makeJob('job-a', { currentVersion: 1 });
    const jobABytes = serializeJobYaml(jobA);
    const jobASha = gitBlobSha(jobABytes);

    const jobAV1 = makeVersion('job-a', 1);
    const jobAV1Bytes = serializeJobVersionYaml(jobAV1);
    const jobAV1Sha = gitBlobSha(jobAV1Bytes);

    const jobARun1 = makeRun('job-a', 'sched-20261210T0730Z', 1);
    const jobARun1Bytes = serializeJobRunYaml(jobARun1);
    const jobARun1Sha = gitBlobSha(jobARun1Bytes);

    const jobB = makeJob('job-b', { currentVersion: 1 });
    const jobBBytes = serializeJobYaml(jobB);
    const jobBSha = gitBlobSha(jobBBytes);

    // Pre-seed SQLite with head sha('1') containing job-a (v1, run1) and job-b
    store.replaceConnectionProjection('c1', 'u1', sha('1'), {
      jobs: [
        { blobSha: jobASha, doc: jobA },
        { blobSha: jobBSha, doc: jobB },
      ],
      versions: [{ blobSha: jobAV1Sha, doc: jobAV1 }],
      runs: [{ blobSha: jobARun1Sha, doc: jobARun1 }],
    });

    // Head moves to sha('2'):
    // - job-a/job.yaml CHANGED (currentVersion: 2, updatedAt changed)
    // - job-a/versions/v1.yaml UNCHANGED (same blobSha -> MUST NOT be fetched!)
    // - job-a/versions/v2.yaml NEW
    // - job-a/runs/sched-20261210T0730Z.yaml UNCHANGED (same blobSha -> MUST NOT be fetched!)
    // - job-a/runs/manual-20261210T090000Z-a1b2c3.yaml NEW
    // - job-b/job.yaml REMOVED (must be pruned!)
    // - jobs/README.md ignored cleanly
    const jobAUpdated = makeJob('job-a', {
      currentVersion: 2,
      updatedAt: '2026-12-10T08:30:00.000Z',
    });
    const jobAUpdatedBytes = serializeJobYaml(jobAUpdated);
    const jobAUpdatedSha = gitBlobSha(jobAUpdatedBytes);

    const jobAV2 = makeVersion('job-a', 2);
    const jobAV2Bytes = serializeJobVersionYaml(jobAV2);
    const jobAV2Sha = gitBlobSha(jobAV2Bytes);

    const jobARun2 = makeRun('job-a', 'manual-20261210T090000Z-a1b2c3', 2, {
      trigger: 'manual',
      scheduledSlot: null,
      version: 2,
      startedAt: '2026-12-10T09:00:00.000Z',
      finishedAt: '2026-12-10T09:01:00.000Z',
    });
    const jobARun2Bytes = serializeJobRunYaml(jobARun2);
    const jobARun2Sha = gitBlobSha(jobARun2Bytes);

    const blobs = new Map<string, Buffer>([
      [jobAUpdatedSha, jobAUpdatedBytes],
      [jobAV2Sha, jobAV2Bytes],
      [jobARun2Sha, jobARun2Bytes],
    ]);

    const entries: ArtifactTreeEntry[] = [
      { path: 'jobs/job-a/job.yaml', sha: jobAUpdatedSha, size: jobAUpdatedBytes.byteLength },
      { path: 'jobs/job-a/versions/v1.yaml', sha: jobAV1Sha, size: jobAV1Bytes.byteLength },
      { path: 'jobs/job-a/versions/v2.yaml', sha: jobAV2Sha, size: jobAV2Bytes.byteLength },
      { path: 'jobs/job-a/runs/sched-20261210T0730Z.yaml', sha: jobARun1Sha, size: jobARun1Bytes.byteLength },
      { path: 'jobs/job-a/runs/manual-20261210T090000Z-a1b2c3.yaml', sha: jobARun2Sha, size: jobARun2Bytes.byteLength },
      { path: 'jobs/README.md', sha: sha('e'), size: 20 },
    ];

    const branch = makeBranch('c1', { lastFactoryCommitSha: sha('2'), observedHeadSha: sha('2') });
    const syncBranch = vi.fn().mockResolvedValue(branch);
    const listNamespaceTree = vi.fn().mockResolvedValue({ commitSha: sha('2'), entries });
    const readBlobBySha = vi.fn().mockImplementation(async (_req, _connId, blobSha: string) => {
      const bytes = blobs.get(blobSha);
      if (!bytes) throw new Error(`Unexpected blob fetch: ${blobSha}`);
      return bytes;
    });

    const sync = createJobSyncService({
      artifacts: { syncBranch, listNamespaceTree, readBlobBySha },
      store,
      listConnections: () => defaultConnections,
      now: () => nowMs,
    });

    nowMs += 10_000;
    const result = await sync.syncConnection(requester, 'c1');
    expect(result).toEqual({ synced: true, branch });

    // Only the 3 new/changed blobs were fetched, with the right byte caps!
    expect(readBlobBySha).toHaveBeenCalledTimes(3);
    expect(readBlobBySha).toHaveBeenCalledWith(requester, 'c1', jobAUpdatedSha, JOB_YAML_MAX_BYTES);
    expect(readBlobBySha).toHaveBeenCalledWith(requester, 'c1', jobAV2Sha, JOB_YAML_MAX_BYTES);
    expect(readBlobBySha).toHaveBeenCalledWith(requester, 'c1', jobARun2Sha, JOB_RUN_YAML_MAX_BYTES);

    // SQLite projection updated atomically and job-b pruned
    const jobs = store.listJobsForUser('u1');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.jobId).toBe('job-a');
    expect(jobs[0]!.currentVersion).toBe(2);
    expect(jobs[0]!.versions.map((v) => v.version)).toEqual([1, 2]);
    expect(jobs[0]!.runs.map((r) => r.runKey)).toEqual([
      'sched-20261210T0730Z',
      'manual-20261210T090000Z-a1b2c3',
    ]);
    expect(store.hasJobSlug('c1', 'job-b')).toBe(false);
    expect(store.getBranchSync('c1')).toMatchObject({
      syncedHeadSha: sha('2'),
      lastSyncedAt: nowMs,
      syncErrorCode: null,
    });
  });

  it.each([
    { state: 'drifted' as const, reasonCode: 'EXTERNAL_COMMITS_DETECTED' as const, expectedError: 'EXTERNAL_COMMITS_DETECTED' },
    { state: 'drifted' as const, reasonCode: null, expectedError: 'ARTIFACT_BRANCH_DRIFTED' },
    { state: 'unavailable' as const, reasonCode: 'MISSING_WRITE_PERMISSION' as const, expectedError: 'MISSING_WRITE_PERMISSION' },
    { state: 'unavailable' as const, reasonCode: null, expectedError: 'CAPABILITY_UNAVAILABLE' },
    { state: 'needs_recovery' as const, reasonCode: 'PROVISIONING_UNCERTAIN' as const, expectedError: 'PROVISIONING_UNCERTAIN' },
    { state: 'needs_recovery' as const, reasonCode: null, expectedError: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' },
  ])('records sync_error_code for $state ($reasonCode) without wiping cached projection', async ({
    state,
    reasonCode,
    expectedError,
  }) => {
    const db = open();
    const store = createJobStore(db, () => 1_765_350_000_000);
    const cachedJob = makeJob('cached-job');
    store.replaceConnectionProjection('c1', 'u1', sha('1'), {
      jobs: [{ blobSha: gitBlobSha(serializeJobYaml(cachedJob)), doc: cachedJob }],
      versions: [],
      runs: [],
      syncedAt: 1_765_340_000_000,
    });

    const branch = makeBranch('c1', { state, reasonCode });
    const listNamespaceTree = vi.fn();
    const sync = createJobSyncService({
      artifacts: {
        syncBranch: vi.fn().mockResolvedValue(branch),
        listNamespaceTree,
        readBlobBySha: vi.fn(),
      },
      store,
      listConnections: () => defaultConnections,
      now: () => 1_765_350_000_000,
    });

    const result = await sync.syncConnection(requester, 'c1');
    expect(result).toEqual({ synced: false, branch });
    expect(listNamespaceTree).not.toHaveBeenCalled();

    // Cached read-only state preserved!
    expect(store.listJobsForUser('u1')).toHaveLength(1);
    expect(store.getBranchSync('c1')).toEqual({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: sha('1'),
      lastSyncedAt: 1_765_340_000_000,
      syncErrorCode: expectedError,
    });
  });

  it('handles pending branch without recording a sync error', async () => {
    const db = open();
    const store = createJobStore(db, () => 1_765_350_000_000);
    const branch = makeBranch('c1', {
      state: 'pending',
      reasonCode: null,
      rootCommitSha: null,
      lastFactoryCommitSha: null,
      observedHeadSha: null,
    });
    const sync = createJobSyncService({
      artifacts: {
        syncBranch: vi.fn().mockResolvedValue(branch),
        listNamespaceTree: vi.fn(),
        readBlobBySha: vi.fn(),
      },
      store,
      listConnections: () => defaultConnections,
      now: () => 1_765_350_000_000,
    });

    const result = await sync.syncConnection(requester, 'c1');
    expect(result).toEqual({ synced: false, branch });
    expect(store.getBranchSync('c1')).toEqual({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: null,
      lastSyncedAt: null,
      syncErrorCode: null,
    });
  });

  it('records JOB_INVALID_YAML and preserves cached state when a job YAML blob is malformed or mismatched', async () => {
    const db = open();
    const store = createJobStore(db, () => 1_765_350_000_000);
    const cachedJob = makeJob('good-job');
    store.replaceConnectionProjection('c1', 'u1', sha('1'), {
      jobs: [{ blobSha: gitBlobSha(serializeJobYaml(cachedJob)), doc: cachedJob }],
      versions: [],
      runs: [],
      syncedAt: 1_765_340_000_000,
    });

    const badJob = makeJob('wrong-id');
    const badBytes = serializeJobYaml(badJob);
    const badSha = gitBlobSha(badBytes);

    const branch = makeBranch('c1', { lastFactoryCommitSha: sha('2'), observedHeadSha: sha('2') });
    const sync = createJobSyncService({
      artifacts: {
        syncBranch: vi.fn().mockResolvedValue(branch),
        listNamespaceTree: vi.fn().mockResolvedValue({
          commitSha: sha('2'),
          entries: [{ path: 'jobs/good-job/job.yaml', sha: badSha, size: badBytes.byteLength }],
        }),
        readBlobBySha: vi.fn().mockResolvedValue(badBytes),
      },
      store,
      listConnections: () => defaultConnections,
      now: () => 1_765_350_000_000,
    });

    await expect(sync.syncConnection(requester, 'c1')).rejects.toMatchObject({ code: 'JOB_INVALID_YAML' });
    expect(store.listJobsForUser('u1')).toHaveLength(1);
    expect(store.getBranchSync('c1')).toEqual({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: sha('1'),
      lastSyncedAt: 1_765_340_000_000,
      syncErrorCode: 'JOB_INVALID_YAML',
    });
  });

  it('rejects oversized tree entries with JOB_INVALID_YAML before fetching the blob', async () => {
    const db = open();
    const store = createJobStore(db, () => 1_765_350_000_000);
    const readBlobBySha = vi.fn();
    const branch = makeBranch('c1', { lastFactoryCommitSha: sha('2'), observedHeadSha: sha('2') });
    const sync = createJobSyncService({
      artifacts: {
        syncBranch: vi.fn().mockResolvedValue(branch),
        listNamespaceTree: vi.fn().mockResolvedValue({
          commitSha: sha('2'),
          entries: [{ path: 'jobs/big-job/job.yaml', sha: sha('9'), size: JOB_YAML_MAX_BYTES + 1 }],
        }),
        readBlobBySha,
      },
      store,
      listConnections: () => defaultConnections,
      now: () => 1_765_350_000_000,
    });

    await expect(sync.syncConnection(requester, 'c1')).rejects.toMatchObject({ code: 'JOB_INVALID_YAML' });
    expect(readBlobBySha).not.toHaveBeenCalled();
    expect(store.getBranchSync('c1')?.syncErrorCode).toBe('JOB_INVALID_YAML');
  });

  it('skips non-GitHub connections cleanly without throwing and throws NOT_FOUND for unknown connections', async () => {
    const db = open();
    const store = createJobStore(db);
    const syncBranch = vi.fn();
    const sync = createJobSyncService({
      artifacts: {
        syncBranch,
        listNamespaceTree: vi.fn(),
        readBlobBySha: vi.fn(),
      },
      store,
      listConnections: () => defaultConnections,
    });

    const adoResult = await sync.syncConnection(requester, 'c2');
    expect(adoResult).toEqual({ synced: false, branch: null });
    expect(syncBranch).not.toHaveBeenCalled();

    await expect(sync.syncConnection(requester, 'missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('syncAll skips non-GitHub connections, isolates per-connection errors, and counts synced GitHub repos', async () => {
    const db = open();
    const store = createJobStore(db, () => 1_765_350_000_000);
    const jobC3 = makeJob('nightly-check');
    const jobC3Bytes = serializeJobYaml(jobC3);
    const jobC3Sha = gitBlobSha(jobC3Bytes);

    const syncBranch = vi.fn().mockImplementation(async (_req, connId: string) => {
      if (connId === 'c1') throw new ApiFailure('PROVIDER_ERROR');
      return makeBranch(connId, { lastFactoryCommitSha: sha('3'), observedHeadSha: sha('3') });
    });
    const listNamespaceTree = vi.fn().mockResolvedValue({
      commitSha: sha('3'),
      entries: [{ path: 'jobs/nightly-check/job.yaml', sha: jobC3Sha, size: jobC3Bytes.byteLength }],
    });
    const readBlobBySha = vi.fn().mockResolvedValue(jobC3Bytes);

    const sync = createJobSyncService({
      artifacts: { syncBranch, listNamespaceTree, readBlobBySha },
      store,
      listConnections: () => defaultConnections,
      now: () => 1_765_350_000_000,
    });

    const summary = await sync.syncAll(requester);
    expect(summary).toEqual({ syncedCount: 1 });
    expect(syncBranch).toHaveBeenCalledTimes(2);
    expect(syncBranch).not.toHaveBeenCalledWith(requester, 'c2');
    expect(store.getBranchSync('c1')?.syncErrorCode).toBe('PROVIDER_ERROR');
    expect(store.getBranchSync('c3')?.syncedHeadSha).toBe(sha('3'));
    expect(store.getJob('u1', 'c3', 'nightly-check')?.name).toBe('nightly-check');
  });

  it('rejects mismatched version/run YAML, corrupt YAML syntax, and non-ApiFailure errors cleanly', async () => {
    const db = open();
    const store = createJobStore(db, () => 1_765_350_000_000);
    const branch = makeBranch('c1', { lastFactoryCommitSha: sha('2'), observedHeadSha: sha('2') });
    const getConnection = vi.fn().mockImplementation((_req, id: string) =>
      defaultConnections.find((c) => c.id === id),
    );

    // Mismatched version number in path vs YAML
    const v2Bytes = serializeJobVersionYaml(makeVersion('job-a', 2));
    const v2Sha = gitBlobSha(v2Bytes);
    const syncVersionMismatch = createJobSyncService({
      artifacts: {
        syncBranch: vi.fn().mockResolvedValue(branch),
        listNamespaceTree: vi.fn().mockResolvedValue({
          commitSha: sha('2'),
          entries: [{ path: 'jobs/job-a/versions/v1.yaml', sha: v2Sha, size: v2Bytes.byteLength }],
        }),
        readBlobBySha: vi.fn().mockResolvedValue(v2Bytes),
      },
      store,
      listConnections: () => defaultConnections,
      getConnection,
      now: () => 1_765_350_000_000,
    });
    await expect(syncVersionMismatch.syncConnection(requester, 'c1')).rejects.toMatchObject({
      code: 'JOB_INVALID_YAML',
    });
    expect(getConnection).toHaveBeenCalledWith(requester, 'c1');

    // Mismatched runKey in path vs YAML
    const runBytes = serializeJobRunYaml(makeRun('job-a', 'sched-20261210T0730Z', 1));
    const runSha = gitBlobSha(runBytes);
    const syncRunMismatch = createJobSyncService({
      artifacts: {
        syncBranch: vi.fn().mockResolvedValue(branch),
        listNamespaceTree: vi.fn().mockResolvedValue({
          commitSha: sha('2'),
          entries: [{ path: 'jobs/job-a/runs/sched-20261210T0800Z.yaml', sha: runSha, size: runBytes.byteLength }],
        }),
        readBlobBySha: vi.fn().mockResolvedValue(runBytes),
      },
      store,
      listConnections: () => defaultConnections,
    });
    await expect(syncRunMismatch.syncConnection(requester, 'c1')).rejects.toMatchObject({
      code: 'JOB_INVALID_YAML',
    });

    // Corrupt YAML syntax
    const badYaml = Buffer.from('schemaVersion: [unclosed', 'utf8');
    const badSha = gitBlobSha(badYaml);
    const syncCorrupt = createJobSyncService({
      artifacts: {
        syncBranch: vi.fn().mockResolvedValue(branch),
        listNamespaceTree: vi.fn().mockResolvedValue({
          commitSha: sha('2'),
          entries: [{ path: 'jobs/job-a/job.yaml', sha: badSha, size: badYaml.byteLength }],
        }),
        readBlobBySha: vi.fn().mockResolvedValue(badYaml),
      },
      store,
      listConnections: () => defaultConnections,
    });
    await expect(syncCorrupt.syncConnection(requester, 'c1')).rejects.toMatchObject({
      code: 'JOB_INVALID_YAML',
    });

    // Non-ApiFailure transport error in syncBranch and listNamespaceTree records PROVIDER_ERROR
    const syncTransportErr = createJobSyncService({
      artifacts: {
        syncBranch: vi.fn().mockRejectedValue(new Error('socket hang up')),
        listNamespaceTree: vi.fn(),
        readBlobBySha: vi.fn(),
      },
      store,
      listConnections: () => defaultConnections,
    });
    await expect(syncTransportErr.syncConnection(requester, 'c1')).rejects.toThrow('socket hang up');
    expect(store.getBranchSync('c1')?.syncErrorCode).toBe('PROVIDER_ERROR');

    const syncTreeErr = createJobSyncService({
      artifacts: {
        syncBranch: vi.fn().mockResolvedValue(branch),
        listNamespaceTree: vi.fn().mockRejectedValue(new Error('timeout')),
        readBlobBySha: vi.fn(),
      },
      store,
      listConnections: () => defaultConnections,
    });
    await expect(syncTreeErr.syncConnection(requester, 'c1')).rejects.toThrow('timeout');
    expect(store.getBranchSync('c1')?.syncErrorCode).toBe('PROVIDER_ERROR');
  });
});
