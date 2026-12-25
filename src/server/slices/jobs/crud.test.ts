import { createHash } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactBranchStatus } from '../../../shared/slices/artifacts/schemas.js';
import { JobDto } from '../../../shared/slices/jobs/schemas.js';
import {
  parseJobVersionYaml,
  parseJobYaml,
  serializeJobYaml,
  type JobContractDocument,
  type JobRunYamlDocument,
  type JobVersionYamlDocument,
  type JobYamlDocument,
} from '../../../shared/slices/jobs/yaml-schema.js';
import { ApiFailure } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import {
  ArtifactStaleHeadError,
  type CommitArtifactsInput,
} from '../artifacts/module.js';
import { createJobCrudService, slugifyJobName, toJobDto } from './crud.js';
import { createJobStore } from './store/store.js';
import type { JobConnectionInfo, JobSyncService } from './sync.js';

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

function makeCommitSuccess(commitSha: string, input: CommitArtifactsInput) {
  const fileShas: Record<string, string> = {};
  for (const file of input.files) {
    fileShas[file.repositoryPath] = gitBlobSha(file.bytes);
  }
  return {
    effect: {} as never,
    branch: {
      connectionId: 'c1',
      state: 'ready',
      lastFactoryCommitSha: commitSha,
      observedHeadSha: commitSha,
    } as never,
    connection: {} as never,
    commitSha,
    fileShas,
  };
}

function seedJob(
  store: ReturnType<typeof createJobStore>,
  overrides: Partial<JobYamlDocument> = {},
  headSha = sha('1'),
) {
  const doc: JobYamlDocument = {
    schemaVersion: 1,
    kind: 'software-factory-job',
    id: 'nightly-ci',
    name: 'Nightly CI',
    description: 'Triage nightly CI failures',
    status: 'active',
    currentVersion: 1,
    createdAt: '2026-12-10T07:00:00.000Z',
    updatedAt: '2026-12-10T07:00:00.000Z',
    deletedAt: null,
    contract: baseContract,
    ...overrides,
  };
  const v1: JobVersionYamlDocument = {
    schemaVersion: 1,
    kind: 'software-factory-job-version',
    jobId: doc.id,
    version: 1,
    savedAt: doc.createdAt,
    note: 'Initial version',
    contractSnapshot: doc.contract,
    instructions: '# Nightly CI\nInspect failures.',
  };
  store.upsertJobRecord('c1', 'u1', sha('a'), doc);
  store.upsertJobVersion('c1', sha('b'), v1);
  store.setBranchSync({
    connectionId: 'c1',
    userId: 'u1',
    syncedHeadSha: headSha,
    lastSyncedAt: 1_765_350_000_000,
    syncErrorCode: null,
  });
  return { doc, v1 };
}

describe('toJobDto and slugifyJobName', () => {
  const dbs: SQLite.Database[] = [];
  afterEach(() => {
    while (dbs.length > 0) dbs.pop()!.close();
  });

  it('derives clean slugs matching jobIdPattern', () => {
    expect(slugifyJobName('Nightly CI Failure Triage')).toBe('nightly-ci-failure-triage');
    expect(slugifyJobName('  A__b---C!  ')).toBe('a-b-c');
    expect(slugifyJobName('!!!')).toBe('');
  });

  it('maps HydratedJobRecord including versions and runs to a schema-valid JobDto', () => {
    const db = makeDb();
    dbs.push(db);
    const store = createJobStore(db);
    seedJob(store);
    const run: JobRunYamlDocument = {
      schemaVersion: 1,
      kind: 'software-factory-job-run',
      jobId: 'nightly-ci',
      runKey: 'sched-20261210T0730Z',
      runNumber: 1,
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
      credits: 1.5,
      outcome: 'succeeded',
      summary: 'All green',
      errorDetail: null,
      externalRef: null,
      inputSnapshot: null,
      output: { reportMarkdown: 'OK', truncated: false },
      drafts: [],
    };
    store.upsertJobRun('c1', sha('c'), run);

    const record = store.getJob('u1', 'c1', 'nightly-ci')!;
    const dto = toJobDto(record, { repositoryId: 'r1', targetRepo: 'org/repo-one' });
    expect(Value.Check(JobDto, dto)).toBe(true);
    expect(dto.id).toBe('nightly-ci');
    expect(dto.repositoryId).toBe('r1');
    expect(dto.targetRepo).toBe('org/repo-one');
    expect(dto.versions).toHaveLength(1);
    expect(dto.executions).toHaveLength(1);
    expect(dto.executions[0]!.number).toBe(1);
    expect(dto.lastScheduleProblem).toBeNull();

    store.recordScheduleProblem('c1', 'nightly-ci', 'COPILOT_REAUTH_REQUIRED', '2026-12-10T07:35:00.000Z');
    const dtoWithProblem = toJobDto(store.getJob('u1', 'c1', 'nightly-ci')!, {
      repositoryId: 'r1',
      targetRepo: 'org/repo-one',
    });
    expect(Value.Check(JobDto, dtoWithProblem)).toBe(true);
    expect(dtoWithProblem.lastScheduleProblem).toEqual({
      code: 'COPILOT_REAUTH_REQUIRED',
      at: '2026-12-10T07:35:00.000Z',
    });

    expect(() =>
      toJobDto({ ...record, status: 'deleted', deletedAt: '2026-12-10T09:00:00.000Z' }, {
        repositoryId: 'r1',
        targetRepo: 'org/repo-one',
      }),
    ).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  });
});

describe('createJobCrudService', () => {
  const dbs: SQLite.Database[] = [];
  const open = () => {
    const db = makeDb();
    dbs.push(db);
    return db;
  };

  afterEach(() => {
    while (dbs.length > 0) dbs.pop()!.close();
  });

  function setup(initialNowMs = Date.parse('2026-12-10T08:00:00.000Z')) {
    const db = open();
    let nowMs = initialNowMs;
    const store = createJobStore(db, () => nowMs);
    let commitSeq = 2;
    const commitArtifacts = vi.fn().mockImplementation(
      async (_req, _connId, input: CommitArtifactsInput) => {
        const nextSha = String(commitSeq++).padStart(40, '0');
        return makeCommitSuccess(nextSha, input);
      },
    );
    const getBranchStatus = vi.fn().mockReturnValue(makeBranch('c1'));
    const syncConnection = vi.fn().mockResolvedValue({ synced: false, branch: makeBranch('c1') });
    const syncAll = vi.fn().mockResolvedValue({ syncedCount: 0 });
    const sync: JobSyncService = { syncConnection, syncAll };

    const crud = createJobCrudService({
      artifacts: { commitArtifacts, getBranchStatus, hasArtifactWrite: () => false, checkJobCreation: async () => 'missing' },
      store,
      sync,
      getConnection: (_req, connectionId) => defaultConnections.find((c) => c.id === connectionId),
      now: () => nowMs,
    });

    return {
      db,
      store,
      crud,
      commitArtifacts,
      getBranchStatus,
      syncConnection,
      advanceClock: (ms: number) => { nowMs += ms; },
      setClock: (ms: number) => { nowMs = ms; },
    };
  }

  it('createJob validates inputs, atomically commits v1 + job.yaml, updates SQLite, and is idempotent on requestId', async () => {
    const { store, crud, commitArtifacts, advanceClock } = setup();
    store.setBranchSync({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: sha('1'),
      lastSyncedAt: 1_765_350_000_000,
      syncErrorCode: null,
    });

    const input = {
      requestId: 'req-create-1',
      name: 'Nightly CI Triage',
      description: 'Cluster failed workflows.',
      contract: baseContract,
      instructions: '# Nightly CI\nInspect failed workflows.',
      versionNote: 'Initial draft',
    };

    const created = await crud.createJob(requester, 'c1', input);
    expect(Value.Check(JobDto, created)).toBe(true);
    expect(created.id).toBe('nightly-ci-triage');
    expect(created.repositoryId).toBe('r1');
    expect(created.targetRepo).toBe('org/repo-one');
    expect(created.status).toBe('active');
    expect(created.currentVersion).toBe(1);
    expect(created.createdAt).toBe('2026-12-10T08:00:00.000Z');
    expect(created.updatedAt).toBe('2026-12-10T08:00:00.000Z');
    expect(created.versions).toHaveLength(1);
    expect(created.versions[0]!.note).toBe('Initial draft');

    // Verify commitArtifacts received [versions/v1.yaml, job.yaml] atomically
    expect(commitArtifacts).toHaveBeenCalledTimes(1);
    const callInput = commitArtifacts.mock.calls[0]![2] as CommitArtifactsInput;
    expect(callInput.namespace).toBe('jobs');
    expect(callInput.scopeId).toBe('nightly-ci-triage');
    expect(callInput.requestId).toBe('req-create-1');
    expect(callInput.primaryPath).toBe('jobs/nightly-ci-triage/job.yaml');
    expect(callInput.expectedBaseSha).toBe(sha('1'));
    expect(callInput.files.map((f) => f.repositoryPath)).toEqual([
      'jobs/nightly-ci-triage/versions/v1.yaml',
      'jobs/nightly-ci-triage/job.yaml',
    ]);
    const parsedV1 = parseJobVersionYaml(callInput.files[0]!.bytes);
    const parsedJob = parseJobYaml(callInput.files[1]!.bytes);
    expect(parsedV1.jobId).toBe('nightly-ci-triage');
    expect(parsedV1.version).toBe(1);
    expect(parsedJob.id).toBe('nightly-ci-triage');
    expect(parsedJob.createdAt).toBe('2026-12-10T08:00:00.000Z');

    // SQLite projection updated immediately
    expect(store.getJob('u1', 'c1', 'nightly-ci-triage')?.currentVersion).toBe(1);

    // Repeating same requestId with same payload (even after clock moves) is idempotent
    advanceClock(15_000);
    const replayed = await crud.createJob(requester, 'c1', input);
    expect(replayed).toEqual(created);
    expect(commitArtifacts).toHaveBeenCalledTimes(1);

    // Reusing the same requestId with a different payload throws REQUEST_ID_REUSED
    await expect(
      crud.createJob(requester, 'c1', { ...input, name: 'Different Job' }),
    ).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });

    // Creating a duplicate slug with a new requestId throws JOB_NAME_TAKEN
    await expect(
      crud.createJob(requester, 'c1', { ...input, requestId: 'req-create-2' }),
    ).rejects.toMatchObject({ code: 'JOB_NAME_TAKEN' });
  });

  it('createJob rejects invalid slug, cron, timezone, unsupported resources, secrets, and previously deleted slugs', async () => {
    const { store, crud, commitArtifacts } = setup();
    store.setBranchSync({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: sha('1'),
      lastSyncedAt: 1_765_350_000_000,
      syncErrorCode: null,
    });

    // Seed a deleted tombstone slug
    seedJob(store, {
      id: 'old-tombstone',
      status: 'deleted',
      deletedAt: '2026-12-10T07:30:00.000Z',
    });

    const baseInput = {
      requestId: 'req-val',
      name: 'Valid Job',
      description: 'Valid',
      contract: baseContract,
      instructions: '# Valid',
    };

    // Previously deleted slug -> 409 JOB_NAME_TAKEN
    await expect(
      crud.createJob(requester, 'c1', { ...baseInput, requestId: 'req-del-slug', name: 'Old Tombstone' }),
    ).rejects.toMatchObject({ code: 'JOB_NAME_TAKEN' });

    // Invalid slug
    await expect(
      crud.createJob(requester, 'c1', { ...baseInput, requestId: 'req-slug', name: '!!!' }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Invalid cron
    await expect(
      crud.createJob(requester, 'c1', {
        ...baseInput,
        requestId: 'req-cron',
        contract: { ...baseContract, cron: '99 99 * * *' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST', fields: [{ field: 'contract.cron', code: 'INVALID_CRON' }] });

    // Invalid timezone
    await expect(
      crud.createJob(requester, 'c1', {
        ...baseInput,
        requestId: 'req-tz',
        contract: { ...baseContract, timezone: 'Mars/Olympus' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST', fields: [{ field: 'contract.timezone', code: 'INVALID_TIMEZONE' }] });

    await expect(
      crud.createJob(requester, 'c1', {
        ...baseInput,
        requestId: 'req-resources',
        contract: { ...baseContract, runtime: 'factory_managed', skills: ['triage'] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Forbidden secret in instructions rejected before committing
    await expect(
      crud.createJob(requester, 'c1', {
        ...baseInput,
        requestId: 'req-secret',
        instructions: 'Use token ghp_1234567890abcdef123456',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Non-GitHub connection -> CAPABILITY_UNAVAILABLE; unknown connection -> NOT_FOUND
    await expect(
      crud.createJob(requester, 'c2', { ...baseInput, requestId: 'req-ado' }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    await expect(
      crud.createJob(requester, 'missing', { ...baseInput, requestId: 'req-missing' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(commitArtifacts).not.toHaveBeenCalled();
  });

  it('refuses unsupported selections on edit without a commit', async () => {
    const { store, crud, commitArtifacts } = setup();
    seedJob(store, { contract: baseContract });
    for (const resources of [{ skills: ['triage'] }, { mcpServers: ['tracker'] }]) {
      await expect(crud.updateContract(requester, 'c1', 'nightly-ci', {
        requestId: 'edit',
        expectedUpdatedAt: '2026-12-10T07:00:00.000Z',
        contract: { ...baseContract, ...resources },
      })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
    expect(commitArtifacts).not.toHaveBeenCalled();
  });

  it('updateContract enforces expectedUpdatedAt and keeps currentVersion unchanged', async () => {
    const { store, crud, commitArtifacts } = setup(Date.parse('2026-12-10T09:00:00.000Z'));
    seedJob(store);

    // Stale expectedUpdatedAt -> 409 JOB_CHANGED
    await expect(
      crud.updateContract(requester, 'c1', 'nightly-ci', {
        requestId: 'req-stale',
        expectedUpdatedAt: '2026-12-10T06:00:00.000Z',
        contract: baseContract,
      }),
    ).rejects.toMatchObject({ code: 'JOB_CHANGED' });

    const updated = await crud.updateContract(requester, 'c1', 'nightly-ci', {
      requestId: 'req-upd-1',
      expectedUpdatedAt: '2026-12-10T07:00:00.000Z',
      contract: {
        ...baseContract,
        runtime: 'github_managed',
        cron: '0 8 * * *',
        timezone: 'Europe/Bucharest',
      },
    });

    expect(Value.Check(JobDto, updated)).toBe(true);
    expect(updated.currentVersion).toBe(1);
    expect(updated.updatedAt).toBe('2026-12-10T09:00:00.000Z');
    expect(updated.contract.runtime).toBe('github_managed');
    expect(updated.contract.skills).toEqual([]);
    expect(updated.contract.mcpServers).toEqual([]);
    expect(updated.contract.cron).toBe('0 8 * * *');
    expect(updated.contract.timezone).toBe('Europe/Bucharest');

    expect(commitArtifacts).toHaveBeenCalledTimes(1);
    const callInput = commitArtifacts.mock.calls[0]![2] as CommitArtifactsInput;
    expect(callInput.files).toHaveLength(1);
    expect(callInput.files[0]!.repositoryPath).toBe('jobs/nightly-ci/job.yaml');
    const parsed = parseJobYaml(callInput.files[0]!.bytes);
    expect(parsed.currentVersion).toBe(1);
    expect(parsed.contract.skills).toEqual([]);
    expect(parsed.contract.mcpServers).toEqual([]);
  });

  it('saveVersion enforces expectedVersion and atomically commits versions/v<N+1>.yaml + job.yaml', async () => {
    const { store, crud, commitArtifacts } = setup(Date.parse('2026-12-10T09:15:00.000Z'));
    seedJob(store);

    // Stale expectedVersion -> 409 JOB_CHANGED
    await expect(
      crud.saveVersion(requester, 'c1', 'nightly-ci', {
        requestId: 'req-v-stale',
        expectedVersion: 2,
        note: 'Stale',
        instructions: '# v3',
      }),
    ).rejects.toMatchObject({ code: 'JOB_CHANGED' });

    const saved = await crud.saveVersion(requester, 'c1', 'nightly-ci', {
      requestId: 'req-v2',
      expectedVersion: 1,
      note: 'Tighten flake filter',
      instructions: '# Nightly CI v2\nSkip known flakes.',
    });

    expect(Value.Check(JobDto, saved)).toBe(true);
    expect(saved.currentVersion).toBe(2);
    expect(saved.updatedAt).toBe('2026-12-10T09:15:00.000Z');
    expect(saved.versions).toHaveLength(2);
    expect(saved.versions[1]).toMatchObject({
      version: 2,
      savedAt: '2026-12-10T09:15:00.000Z',
      note: 'Tighten flake filter',
      instructions: '# Nightly CI v2\nSkip known flakes.',
    });

    const callInput = commitArtifacts.mock.calls[0]![2] as CommitArtifactsInput;
    expect(callInput.files.map((f) => f.repositoryPath)).toEqual([
      'jobs/nightly-ci/versions/v2.yaml',
      'jobs/nightly-ci/job.yaml',
    ]);
    const parsedV2 = parseJobVersionYaml(callInput.files[0]!.bytes);
    const parsedJob = parseJobYaml(callInput.files[1]!.bytes);
    expect(parsedV2.version).toBe(2);
    expect(parsedJob.currentVersion).toBe(2);
  });

  it('setStatus and deleteJob enforce expectedUpdatedAt and commit updated job.yaml', async () => {
    const { store, crud, commitArtifacts, setClock } = setup(Date.parse('2026-12-10T10:00:00.000Z'));
    seedJob(store);

    // Invalid status value rejected cleanly
    await expect(
      crud.setStatus(requester, 'c1', 'nightly-ci', {
        requestId: 'req-status-bad',
        expectedUpdatedAt: '2026-12-10T07:00:00.000Z',
        status: 'deleted' as 'active',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Stale expectedUpdatedAt on setStatus -> JOB_CHANGED
    await expect(
      crud.setStatus(requester, 'c1', 'nightly-ci', {
        requestId: 'req-status-stale',
        expectedUpdatedAt: '2026-12-10T06:00:00.000Z',
        status: 'paused',
      }),
    ).rejects.toMatchObject({ code: 'JOB_CHANGED' });

    // Pause
    const paused = await crud.setStatus(requester, 'c1', 'nightly-ci', {
      requestId: 'req-pause',
      expectedUpdatedAt: '2026-12-10T07:00:00.000Z',
      status: 'paused',
    });
    expect(paused.status).toBe('paused');
    expect(paused.updatedAt).toBe('2026-12-10T10:00:00.000Z');

    // Stale expectedUpdatedAt on delete -> JOB_CHANGED
    await expect(
      crud.deleteJob(requester, 'c1', 'nightly-ci', {
        requestId: 'req-del-stale',
        expectedUpdatedAt: '2026-12-10T07:00:00.000Z',
      }),
    ).rejects.toMatchObject({ code: 'JOB_CHANGED' });

    // Delete with current updatedAt
    setClock(Date.parse('2026-12-10T10:05:00.000Z'));
    const deleted = await crud.deleteJob(requester, 'c1', 'nightly-ci', {
      requestId: 'req-del-1',
      expectedUpdatedAt: '2026-12-10T10:00:00.000Z',
    });
    expect(deleted).toEqual({ deleted: true });

    const delCall = commitArtifacts.mock.calls[1]![2] as CommitArtifactsInput;
    const parsedDeleted = parseJobYaml(delCall.files[0]!.bytes);
    expect(parsedDeleted.status).toBe('deleted');
    expect(parsedDeleted.deletedAt).toBe('2026-12-10T10:05:00.000Z');

    // Omitted from getJob/listJobsForUser, but tombstone slug remains reserved
    expect(store.getJob('u1', 'c1', 'nightly-ci')).toBeUndefined();
    expect(store.hasJobSlug('c1', 'nightly-ci')).toBe(true);

    // Repeating deleteJob with same requestId is idempotent
    expect(
      await crud.deleteJob(requester, 'c1', 'nightly-ci', {
        requestId: 'req-del-1',
        expectedUpdatedAt: '2026-12-10T10:00:00.000Z',
      }),
    ).toEqual({ deleted: true });
    expect(commitArtifacts).toHaveBeenCalledTimes(2);
  });

  it('retries once on benign stale-head race when another instance committed a different job or run', async () => {
    const { store, crud, commitArtifacts, syncConnection } = setup(Date.parse('2026-12-10T11:00:00.000Z'));
    seedJob(store);

    const otherJob: JobYamlDocument = {
      schemaVersion: 1,
      kind: 'software-factory-job',
      id: 'other-job',
      name: 'Other Job',
      description: 'Added by Instance B',
      status: 'active',
      currentVersion: 1,
      createdAt: '2026-12-10T10:59:00.000Z',
      updatedAt: '2026-12-10T10:59:00.000Z',
      deletedAt: null,
      contract: baseContract,
    };

    // First commitArtifacts hits ArtifactStaleHeadError (head moved from sha('1') to sha('2'))
    commitArtifacts
      .mockRejectedValueOnce(new ArtifactStaleHeadError('c1', sha('1'), sha('2'), 'eff-1'))
      .mockImplementationOnce(async (_req, _connId, input: CommitArtifactsInput) =>
        makeCommitSuccess(sha('3'), input),
      );

    // syncConnection projects other-job at sha('2'), leaving nightly-ci untouched at updatedAt 07:00:00.000Z
    syncConnection.mockImplementationOnce(async () => {
      store.upsertJobRecord('c1', 'u1', gitBlobSha(serializeJobYaml(otherJob)), otherJob);
      store.setBranchSync({
        connectionId: 'c1',
        userId: 'u1',
        syncedHeadSha: sha('2'),
        lastSyncedAt: Date.parse('2026-12-10T11:00:00.000Z'),
        syncErrorCode: null,
      });
      return {
        synced: true,
        branch: makeBranch('c1', { lastFactoryCommitSha: sha('2'), observedHeadSha: sha('2') }),
      };
    });

    const updated = await crud.setStatus(requester, 'c1', 'nightly-ci', {
      requestId: 'req-cas-ok',
      expectedUpdatedAt: '2026-12-10T07:00:00.000Z',
      status: 'paused',
    });

    expect(updated.status).toBe('paused');
    expect(syncConnection).toHaveBeenCalledWith(requester, 'c1', { force: true });
    expect(commitArtifacts).toHaveBeenCalledTimes(2);
    expect((commitArtifacts.mock.calls[0]![2] as CommitArtifactsInput).expectedBaseSha).toBe(sha('1'));
    expect((commitArtifacts.mock.calls[1]![2] as CommitArtifactsInput).expectedBaseSha).toBe(sha('2'));
    // Both attempts emitted identical YAML bytes so artifact_effects contentDigest matches on retry!
    const bytes0 = (commitArtifacts.mock.calls[0]![2] as CommitArtifactsInput).files[0]!.bytes;
    const bytes1 = (commitArtifacts.mock.calls[1]![2] as CommitArtifactsInput).files[0]!.bytes;
    expect(bytes1.equals(bytes0)).toBe(true);
    expect(store.getBranchSync('c1')?.syncedHeadSha).toBe(sha('3'));
  });

  it('throws 409 JOB_CHANGED after stale-head sync when another instance edited the same job.yaml', async () => {
    const { store, crud, commitArtifacts, syncConnection } = setup(Date.parse('2026-12-10T11:00:00.000Z'));
    const { doc } = seedJob(store);

    commitArtifacts.mockRejectedValueOnce(new ArtifactStaleHeadError('c1', sha('1'), sha('2'), 'eff-1'));
    syncConnection.mockImplementationOnce(async () => {
      // Another instance updated the SAME nightly-ci job
      const concurrent: JobYamlDocument = {
        ...doc,
        updatedAt: '2026-12-10T10:59:30.000Z',
        status: 'paused',
      };
      store.upsertJobRecord('c1', 'u1', gitBlobSha(serializeJobYaml(concurrent)), concurrent);
      store.setBranchSync({
        connectionId: 'c1',
        userId: 'u1',
        syncedHeadSha: sha('2'),
        lastSyncedAt: Date.parse('2026-12-10T11:00:00.000Z'),
        syncErrorCode: null,
      });
      return {
        synced: true,
        branch: makeBranch('c1', { lastFactoryCommitSha: sha('2'), observedHeadSha: sha('2') }),
      };
    });

    await expect(
      crud.updateContract(requester, 'c1', 'nightly-ci', {
        requestId: 'req-cas-conflict',
        expectedUpdatedAt: '2026-12-10T07:00:00.000Z',
        contract: baseContract,
      }),
    ).rejects.toMatchObject({ code: 'JOB_CHANGED' });

    expect(syncConnection).toHaveBeenCalledTimes(1);
    expect(commitArtifacts).toHaveBeenCalledTimes(1);
  });

  it('throws 409 JOB_CHANGED when saveVersion races with a concurrent updateContract/setStatus on the same job', async () => {
    const { store, crud, commitArtifacts, syncConnection } = setup(Date.parse('2026-12-10T11:00:00.000Z'));
    const { doc } = seedJob(store);

    // Case 1: saveVersion races with concurrent updateContract + setStatus (currentVersion stays 1, blobSha changes)
    commitArtifacts.mockRejectedValueOnce(new ArtifactStaleHeadError('c1', sha('1'), sha('2'), 'eff-1'));
    syncConnection.mockImplementationOnce(async () => {
      const concurrent: JobYamlDocument = {
        ...doc,
        status: 'paused',
        updatedAt: '2026-12-10T10:59:30.000Z',
        contract: baseContract,
      };
      store.upsertJobRecord('c1', 'u1', gitBlobSha(serializeJobYaml(concurrent)), concurrent);
      store.setBranchSync({
        connectionId: 'c1',
        userId: 'u1',
        syncedHeadSha: sha('2'),
        lastSyncedAt: Date.parse('2026-12-10T11:00:00.000Z'),
        syncErrorCode: null,
      });
      return {
        synced: true,
        branch: makeBranch('c1', { lastFactoryCommitSha: sha('2'), observedHeadSha: sha('2') }),
      };
    });

    await expect(
      crud.saveVersion(requester, 'c1', 'nightly-ci', {
        requestId: 'req-save-vs-contract',
        expectedVersion: 1,
        note: 'v2 notes',
        instructions: '# Nightly CI v2',
      }),
    ).rejects.toMatchObject({ code: 'JOB_CHANGED' });

    expect(syncConnection).toHaveBeenCalledTimes(1);
    expect(commitArtifacts).toHaveBeenCalledTimes(1);

    // Case 2: updateContract races with an edit to job.yaml that leaves updatedAt unchanged (only blobSha changes)
    const current = store.getJob('u1', 'c1', 'nightly-ci')!;
    commitArtifacts.mockRejectedValueOnce(new ArtifactStaleHeadError('c1', sha('2'), sha('3'), 'eff-2'));
    syncConnection.mockImplementationOnce(async () => {
      const sameTimestampEdit: JobYamlDocument = {
        schemaVersion: 1,
        kind: 'software-factory-job',
        id: current.jobId,
        name: current.name,
        description: 'Edited externally without changing updatedAt',
        status: current.status,
        currentVersion: current.currentVersion,
        createdAt: current.createdAt,
        updatedAt: current.updatedAt,
        deletedAt: null,
        contract: current.contract,
      };
      store.upsertJobRecord('c1', 'u1', gitBlobSha(serializeJobYaml(sameTimestampEdit)), sameTimestampEdit);
      store.setBranchSync({
        connectionId: 'c1',
        userId: 'u1',
        syncedHeadSha: sha('3'),
        lastSyncedAt: Date.parse('2026-12-10T11:00:05.000Z'),
        syncErrorCode: null,
      });
      return {
        synced: true,
        branch: makeBranch('c1', { lastFactoryCommitSha: sha('3'), observedHeadSha: sha('3') }),
      };
    });

    await expect(
      crud.updateContract(requester, 'c1', 'nightly-ci', {
        requestId: 'req-upd-same-ts',
        expectedUpdatedAt: current.updatedAt,
        contract: baseContract,
      }),
    ).rejects.toMatchObject({ code: 'JOB_CHANGED' });

    expect(syncConnection).toHaveBeenCalledTimes(2);
    expect(commitArtifacts).toHaveBeenCalledTimes(2);
  });

  it('preserves timestampIso and fingerprint across retries after ATTACHMENT_UNCERTAIN when clock advances', async () => {
    const { store, crud, commitArtifacts, advanceClock } = setup(Date.parse('2026-12-10T12:00:00.000Z'));
    seedJob(store);

    const request = {
      requestId: 'req-uncertain-retry',
      expectedVersion: 1,
      note: 'Retry after uncertain commit',
      instructions: '# Nightly CI v2\nReconcile cleanly.',
    };

    // First attempt fails with ATTACHMENT_UNCERTAIN after artifact_effects reserved requestId with T1
    commitArtifacts
      .mockRejectedValueOnce(new ApiFailure('ATTACHMENT_UNCERTAIN'))
      .mockImplementationOnce(async (_req, _connId, input: CommitArtifactsInput) =>
        makeCommitSuccess(sha('4'), input),
      );

    await expect(crud.saveVersion(requester, 'c1', 'nightly-ci', request)).rejects.toMatchObject({
      code: 'ATTACHMENT_UNCERTAIN',
    });

    // Clock moves forward before the client retries with the same requestId
    advanceClock(45_000);

    // Reusing the failed requestId with a different payload must be rejected as REQUEST_ID_REUSED
    await expect(
      crud.saveVersion(requester, 'c1', 'nightly-ci', {
        ...request,
        instructions: '# Different payload',
      }),
    ).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
    expect(commitArtifacts).toHaveBeenCalledTimes(1);

    // Retrying with the exact same payload serializes byte-identical YAML (preserving T1) and succeeds
    const reconciled = await crud.saveVersion(requester, 'c1', 'nightly-ci', request);
    expect(reconciled.currentVersion).toBe(2);
    expect(reconciled.updatedAt).toBe('2026-12-10T12:00:00.000Z');
    expect(reconciled.versions[1]!.savedAt).toBe('2026-12-10T12:00:00.000Z');
    expect(commitArtifacts).toHaveBeenCalledTimes(2);

    const attempt0Files = (commitArtifacts.mock.calls[0]![2] as CommitArtifactsInput).files;
    const attempt1Files = (commitArtifacts.mock.calls[1]![2] as CommitArtifactsInput).files;
    expect(attempt1Files).toHaveLength(attempt0Files.length);
    for (let i = 0; i < attempt0Files.length; i += 1) {
      expect(attempt1Files[i]!.repositoryPath).toBe(attempt0Files[i]!.repositoryPath);
      expect(attempt1Files[i]!.bytes.equals(attempt0Files[i]!.bytes)).toBe(true);
    }

    // Subsequent replay with the same requestId returns the cached result without committing again
    advanceClock(15_000);
    const replayed = await crud.saveVersion(requester, 'c1', 'nightly-ci', request);
    expect(replayed).toEqual(reconciled);
    expect(commitArtifacts).toHaveBeenCalledTimes(2);
  });

  it('throws 409 ARTIFACT_BRANCH_DRIFTED when the competing commit caused branch drift', async () => {
    const { store, crud, commitArtifacts, syncConnection } = setup();
    seedJob(store);

    // Case 1: commitArtifacts directly surfaces ARTIFACT_BRANCH_DRIFTED
    commitArtifacts.mockRejectedValueOnce(new ApiFailure('ARTIFACT_BRANCH_DRIFTED'));
    await expect(
      crud.setStatus(requester, 'c1', 'nightly-ci', {
        requestId: 'req-drift-direct',
        expectedUpdatedAt: '2026-12-10T07:00:00.000Z',
        status: 'paused',
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
    expect(syncConnection).not.toHaveBeenCalled();

    // Case 2: commitArtifacts throws ArtifactStaleHeadError and syncConnection observes drifted branch
    commitArtifacts.mockRejectedValueOnce(new ArtifactStaleHeadError('c1', sha('1'), sha('2')));
    syncConnection.mockResolvedValueOnce({
      synced: false,
      branch: makeBranch('c1', { state: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED' }),
    });
    await expect(
      crud.setStatus(requester, 'c1', 'nightly-ci', {
        requestId: 'req-drift-sync',
        expectedUpdatedAt: '2026-12-10T07:00:00.000Z',
        status: 'paused',
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
    expect(syncConnection).toHaveBeenCalledTimes(1);
    expect(commitArtifacts).toHaveBeenCalledTimes(2);
  });

  it('handles unsynced connections, non-ready branch states, concurrent deletion, exhausted retry, and input bounds', async () => {
    const { store, crud, commitArtifacts, getBranchStatus, syncConnection } = setup();

    // Unsynced connection triggers upfront syncConnection before createJob
    syncConnection.mockResolvedValueOnce({ synced: true, branch: makeBranch('c1') });
    const created = await crud.createJob(requester, 'c1', {
      requestId: 'req-initial-sync',
      name: 'Fresh Job',
      description: 'First job on unsynced repo',
      contract: baseContract,
      instructions: '# Fresh',
    });
    expect(syncConnection).toHaveBeenCalledWith(requester, 'c1');
    expect(created.contract).toEqual(baseContract);

    // Unavailable / needs_recovery branch states fail before committing
    getBranchStatus.mockReturnValueOnce(makeBranch('c1', { state: 'unavailable', reasonCode: 'RULESET_BLOCKED' }));
    await expect(
      crud.setStatus(requester, 'c1', 'fresh-job', {
        requestId: 'req-unavail',
        expectedUpdatedAt: created.updatedAt,
        status: 'paused',
      }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

    getBranchStatus.mockReturnValueOnce(makeBranch('c1', { state: 'needs_recovery', reasonCode: 'PROVISIONING_UNCERTAIN' }));
    await expect(
      crud.setStatus(requester, 'c1', 'fresh-job', {
        requestId: 'req-recov',
        expectedUpdatedAt: created.updatedAt,
        status: 'paused',
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' });

    // Invalid jobId or missing job throws NOT_FOUND
    await expect(
      crud.setStatus(requester, 'c1', '../bad', {
        requestId: 'req-bad-id',
        expectedUpdatedAt: created.updatedAt,
        status: 'paused',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      crud.setStatus(requester, 'c1', 'nonexistent', {
        requestId: 'req-missing-job',
        expectedUpdatedAt: created.updatedAt,
        status: 'paused',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Validation bounds: blank name, bad targetBranch, bad model, secret in skills, empty instructions, oversized description/note
    await expect(
      crud.createJob(requester, 'c1', {
        requestId: 'req-blank-name',
        name: '   ',
        description: '',
        contract: baseContract,
        instructions: '# ok',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      crud.updateContract(requester, 'c1', 'fresh-job', {
        requestId: 'req-bad-branch',
        expectedUpdatedAt: created.updatedAt,
        contract: { ...baseContract, targetBranch: '   ' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      crud.updateContract(requester, 'c1', 'fresh-job', {
        requestId: 'req-bad-model',
        expectedUpdatedAt: created.updatedAt,
        contract: { ...baseContract, model: 'bad\u0007model' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      crud.updateContract(requester, 'c1', 'fresh-job', {
        requestId: 'req-secret-skill',
        expectedUpdatedAt: created.updatedAt,
        contract: { ...baseContract, skills: ['ghp_1234567890abcdef'] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      crud.saveVersion(requester, 'c1', 'fresh-job', {
        requestId: 'req-empty-inst',
        expectedVersion: 1,
        note: 'Empty',
        instructions: '   ',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      crud.createJob(requester, 'c1', {
        requestId: 'req-oversized-desc',
        name: 'Oversized Desc',
        description: 'x'.repeat(2005),
        contract: baseContract,
        instructions: '# ok',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      crud.saveVersion(requester, 'c1', 'fresh-job', {
        requestId: 'req-oversized-note',
        expectedVersion: 1,
        note: 'n'.repeat(505),
        instructions: '# ok',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Stale-head retry when branch becomes pending (non-ready) throws ARTIFACT_BRANCH_NEEDS_RECOVERY
    commitArtifacts.mockRejectedValueOnce(new ArtifactStaleHeadError('c1', sha('1'), sha('2')));
    syncConnection.mockResolvedValueOnce({
      synced: false,
      branch: makeBranch('c1', { state: 'pending', lastFactoryCommitSha: null, observedHeadSha: null }),
    });
    await expect(
      crud.setStatus(requester, 'c1', 'fresh-job', {
        requestId: 'req-pending-after-race',
        expectedUpdatedAt: created.updatedAt,
        status: 'paused',
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' });

    // Stale-head retry when another instance concurrently deleted this job throws JOB_CHANGED
    const existing = store.getJob('u1', 'c1', 'fresh-job')!;
    commitArtifacts.mockRejectedValueOnce(new ArtifactStaleHeadError('c1', sha('1'), sha('2')));
    syncConnection.mockImplementationOnce(async () => {
      const tombstoned: JobYamlDocument = {
        schemaVersion: 1,
        kind: 'software-factory-job',
        id: existing.jobId,
        name: existing.name,
        description: existing.description,
        status: 'deleted',
        currentVersion: existing.currentVersion,
        createdAt: existing.createdAt,
        updatedAt: '2026-12-10T11:30:00.000Z',
        deletedAt: '2026-12-10T11:30:00.000Z',
        contract: existing.contract,
      };
      store.upsertJobRecord('c1', 'u1', gitBlobSha(serializeJobYaml(tombstoned)), tombstoned);
      return { synced: true, branch: makeBranch('c1', { lastFactoryCommitSha: sha('2'), observedHeadSha: sha('2') }) };
    });
    await expect(
      crud.setStatus(requester, 'c1', 'fresh-job', {
        requestId: 'req-concurrent-delete',
        expectedUpdatedAt: created.updatedAt,
        status: 'paused',
      }),
    ).rejects.toMatchObject({ code: 'JOB_CHANGED' });

    // Stale-head retry exhausted (2 consecutive ArtifactStaleHeadErrors) throws JOB_CHANGED
    seedJob(store, { id: 'retry-exhaust' });
    commitArtifacts
      .mockRejectedValueOnce(new ArtifactStaleHeadError('c1', sha('1'), sha('2')))
      .mockRejectedValueOnce(new ArtifactStaleHeadError('c1', sha('2'), sha('3')));
    syncConnection.mockResolvedValueOnce({
      synced: true,
      branch: makeBranch('c1', { lastFactoryCommitSha: sha('2'), observedHeadSha: sha('2') }),
    });
    await expect(
      crud.setStatus(requester, 'c1', 'retry-exhaust', {
        requestId: 'req-exhaust-retry',
        expectedUpdatedAt: '2026-12-10T07:00:00.000Z',
        status: 'paused',
      }),
    ).rejects.toMatchObject({ code: 'JOB_CHANGED' });

    // Default clock (omitted now) emits valid ISO UTC timestamps
    const defaultClockCrud = createJobCrudService({
      artifacts: { commitArtifacts, getBranchStatus, hasArtifactWrite: () => false, checkJobCreation: async () => 'missing' },
      store,
      sync: { syncConnection },
      getConnection: (_req, connectionId) => defaultConnections.find((c) => c.id === connectionId),
    });
    const createdDefaultClock = await defaultClockCrud.createJob(requester, 'c1', {
      requestId: 'req-default-clock',
      name: 'Default Clock Job',
      description: 'Uses Date.now',
      contract: baseContract,
      instructions: '# Default clock',
    });
    expect(createdDefaultClock.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z$/);
  });
});
