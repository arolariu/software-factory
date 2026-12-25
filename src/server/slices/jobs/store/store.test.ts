import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  JobContractDocument,
  JobRunDraft,
  JobRunYamlDocument,
  JobVersionYamlDocument,
  JobYamlDocument,
} from '../../../../shared/slices/jobs/yaml-schema.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { createJobStore, jobDraftPublishFingerprint } from './store.js';

const sha = (ch: string) => ch.repeat(40);

function makeDb(verbose?: () => void) {
  const db = openMigratedTestDb({ verbose });
  db.exec(`
    INSERT INTO users VALUES ('u1');
    INSERT INTO users VALUES ('u2');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i2','u2','github','github.com','99');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('r1','github','github.com','1','101','https://github.com/org/repo-one');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('r2','github','github.com','1','102','https://github.com/org/repo-two');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c2','r2','u2','i2',1);
  `);
  return db;
}

const baseContract: JobContractDocument = {
  cron: '30 7 * * 1-5',
  timezone: 'UTC',
  targetBranch: 'main',
  model: 'gpt-5',
  reasoningEffort: 'medium',
  runtime: 'factory_managed',
  skills: [],
  mcpServers: [],
  outputPolicy: 'draft_issues',
};

function makeJob(overrides: Partial<JobYamlDocument> = {}): JobYamlDocument {
  return {
    schemaVersion: 1,
    kind: 'software-factory-job',
    id: 'daily-digest',
    name: 'Daily Digest',
    description: 'Summarize pull requests',
    status: 'active',
    currentVersion: 2,
    createdAt: '2026-12-10T07:00:00Z',
    updatedAt: '2026-12-10T07:30:00Z',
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
    savedAt: `2026-12-10T07:0${Math.min(version, 9)}:00Z`,
    note: `Version ${version}`,
    contractSnapshot: baseContract,
    instructions: `Run instructions v${version}`,
    ...overrides,
  };
}

function makeRun(
  jobId: string,
  runNumber: number,
  overrides: Partial<JobRunYamlDocument> = {},
): JobRunYamlDocument {
  const padded = String(runNumber).padStart(2, '0');
  const day = String(1 + Math.floor((runNumber - 1) / 24)).padStart(2, '0');
  const hour = String((runNumber - 1) % 24).padStart(2, '0');
  const ts = `2026-12-${day}T${hour}:30:00Z`;
  return {
    schemaVersion: 1,
    kind: 'software-factory-job-run',
    jobId,
    runKey: `sched-202612${day}T${hour}30Z`,
    runNumber,
    trigger: 'schedule',
    scheduledSlot: ts,
    version: 1,
    claimedByInstanceId: 'inst-0123abcd',
    leaseExpiresAt: `2026-12-${day}T${hour}:45:00Z`,
    startedAt: ts,
    finishedAt: `2026-12-${day}T${hour}:31:00Z`,
    durationSec: 60,
    runtime: 'factory_managed',
    model: 'gpt-5',
    reasoningEffort: 'medium',
    outputPolicy: 'draft_issues',
    credits: 0.25,
    outcome: 'succeeded',
    summary: `Run #${padded} summary`,
    errorDetail: null,
    externalRef: null,
    inputSnapshot: {
      targetBranch: 'main',
      instructionsDigest: 'abcd1234',
      contextSummary: 'Snapshot summary',
      contextDigest: '1234abcd',
    },
    output: {
      reportMarkdown: `# Report ${padded}`,
      truncated: false,
    },
    drafts: [],
    ...overrides,
  };
}

describe('createJobStore', () => {
  const dbs: SQLite.Database[] = [];
  const open = (verbose?: () => void) => {
    const db = makeDb(verbose);
    dbs.push(db);
    return db;
  };

  afterEach(() => {
    while (dbs.length > 0) dbs.pop()!.close();
  });

  it('lazily seeds and persists a stable inst-<8-hex> instanceId across store instances', () => {
    const db = open();
    const storeA = createJobStore(db, () => 1_700_000_000_000);
    const first = storeA.instanceId();
    expect(first).toMatch(/^inst-[0-9a-f]{8}$/);
    expect(storeA.instanceId()).toBe(first);

    const storeB = createJobStore(db, () => 1_700_000_999_000);
    expect(storeB.instanceId()).toBe(first);
  });

  it('tracks branch sync state per connection and lists sync rows per user', () => {
    const db = open();
    const store = createJobStore(db, () => 10_000);
    expect(store.getBranchSync('c1')).toBeUndefined();

    const saved = store.setBranchSync({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: sha('a'),
      lastSyncedAt: 10_000,
      syncErrorCode: 'PROVIDER_ERROR',
    });
    expect(saved).toEqual({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: sha('a'),
      lastSyncedAt: 10_000,
      syncErrorCode: 'PROVIDER_ERROR',
    });

    const updated = store.setBranchSync({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: sha('b'),
      lastSyncedAt: 20_000,
      syncErrorCode: null,
    });
    expect(updated).toEqual({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: sha('b'),
      lastSyncedAt: 20_000,
      syncErrorCode: null,
    });
    expect(store.getBranchSync('c1')).toEqual(updated);
    expect(store.listBranchSyncsForUser('u1')).toEqual([updated]);
    expect(store.listBranchSyncsForUser('u2')).toEqual([]);
  });

  it('hydrates non-deleted jobs with sorted versions, latest 20 runs ascending, and preserves deleted slugs', () => {
    const db = open();
    const store = createJobStore(db, () => 10_000);

    store.upsertJobRecord('c1', 'u1', sha('1'), makeJob({
      id: 'daily-digest',
      status: 'active',
      contract: {
        ...baseContract,
        outputPolicy: 'report_only',
      },
    }));
    store.upsertJobRecord('c1', 'u1', sha('2'), makeJob({
      id: 'paused-job',
      name: 'Paused Job',
      status: 'paused',
      createdAt: '2026-12-10T08:00:00Z',
    }));
    store.upsertJobRecord('c1', 'u1', sha('3'), makeJob({
      id: 'retired-slug',
      name: 'Retired',
      status: 'deleted',
      deletedAt: '2026-12-10T09:00:00Z',
      createdAt: '2026-12-10T06:00:00Z',
    }));

    // Insert versions out of order
    store.upsertJobVersion('c1', sha('a'), makeVersion('daily-digest', 3));
    store.upsertJobVersion('c1', sha('b'), makeVersion('daily-digest', 1));
    store.upsertJobVersion('c1', sha('c'), makeVersion('daily-digest', 2));

    // Insert 25 runs in reverse/scrambled order
    const runNumbers = [25, 1, 20, 5, 15, 2, 24, 6, 19, 3, 23, 7, 18, 4, 22, 8, 17, 9, 21, 10, 16, 11, 14, 12, 13];
    for (const num of runNumbers) {
      store.upsertJobRun('c1', sha(num.toString(16).slice(-1)), makeRun('daily-digest', num));
    }

    const jobs = store.listJobsForUser('u1');
    expect(jobs.map((j) => j.jobId)).toEqual(['daily-digest', 'paused-job']);

    const digest = jobs[0]!;
    expect(digest.contract).toEqual({ ...baseContract, outputPolicy: 'report_only' });
    expect(digest.versions.map((v) => v.version)).toEqual([1, 2, 3]);
    expect(digest.runs).toHaveLength(20);
    expect(digest.runs.map((r) => r.runNumber)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 6),
    );

    expect(store.getJob('u1', 'c1', 'daily-digest')).toEqual(digest);
    expect(store.getJob('u1', 'c1', 'retired-slug')).toBeUndefined();
    expect(store.getJob('u2', 'c1', 'daily-digest')).toBeUndefined();

    // Tombstoned slug still reserved
    expect(store.hasJobSlug('c1', 'retired-slug')).toBe(true);
    expect(store.hasJobSlug('c1', 'daily-digest')).toBe(true);
    expect(store.hasJobSlug('c1', 'fresh-slug')).toBe(false);

    // Active jobs exclude paused and deleted
    expect(store.listActiveJobsForUser('u1').map((j) => j.jobId)).toEqual(['daily-digest']);

    // Older runs remain accessible by direct lookup
    const oldest = store.getJobRun('c1', 'daily-digest', makeRun('daily-digest', 1).runKey);
    expect(oldest?.runNumber).toBe(1);
    expect(store.getJobRun('c1', 'daily-digest', 'manual-20261210T000000Z-abcdef')).toBeUndefined();
  });

  it('lists running runs globally and scoped by userId', () => {
    const db = open();
    const store = createJobStore(db);

    store.upsertJobRecord('c1', 'u1', sha('1'), makeJob({ id: 'job-a' }));
    store.upsertJobRecord('c2', 'u2', sha('2'), makeJob({ id: 'job-b' }));

    store.upsertJobRun('c1', sha('a'), makeRun('job-a', 1, {
      runKey: 'manual-20261210T070000Z-aaaaaa',
      trigger: 'manual',
      scheduledSlot: null,
      finishedAt: null,
      outcome: 'running',
      externalRef: {
        issueNumber: 12,
        issueUrl: 'https://github.com/org/repo-one/issues/12',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      },
      drafts: [{
        id: 'draft-1',
        kind: 'issue',
        title: 'Follow-up',
        summary: 'Summary',
        body: 'Body',
        labels: ['bug'],
        status: 'pending',
        publishedAt: null,
        publishedUrl: null,
        publishedNumber: null,
      }],
    }));
    store.upsertJobRun('c1', sha('b'), makeRun('job-a', 2, { outcome: 'succeeded' }));
    store.upsertJobRun('c2', sha('c'), makeRun('job-b', 1, {
      runKey: 'manual-20261210T080000Z-bbbbbb',
      trigger: 'manual',
      scheduledSlot: null,
      finishedAt: null,
      outcome: 'running',
      inputSnapshot: null,
      output: null,
    }));

    expect(store.listRunningRuns().map((r) => `${r.connectionId}:${r.runKey}`)).toEqual([
      'c1:manual-20261210T070000Z-aaaaaa',
      'c2:manual-20261210T080000Z-bbbbbb',
    ]);
    const u1Running = store.listRunningRuns('u1');
    expect(u1Running).toHaveLength(1);
    expect(u1Running[0]!.externalRef?.issueNumber).toBe(12);
    expect(u1Running[0]!.drafts).toHaveLength(1);
    const u2Running = store.listRunningRuns('u2');
    expect(u2Running.map((r) => r.jobId)).toEqual(['job-b']);
    expect(u2Running[0]!.inputSnapshot).toBeNull();
    expect(u2Running[0]!.output).toBeNull();
  });

  it('prunes missing paths and atomically replaces or incrementally updates connection projections', () => {
    const db = open();
    const store = createJobStore(db, () => 50_000);

    const jobA = makeJob({ id: 'job-a' });
    const jobB = makeJob({ id: 'job-b', name: 'Job B' });
    const vA1 = makeVersion('job-a', 1);
    const vB1 = makeVersion('job-b', 1);
    const runA1 = makeRun('job-a', 1);
    const runB1 = makeRun('job-b', 1);

    store.replaceConnectionProjection('c1', 'u1', sha('a'), {
      jobs: [
        { blobSha: sha('1'), doc: jobA },
        { blobSha: sha('2'), doc: jobB },
      ],
      versions: [
        { blobSha: sha('3'), doc: vA1 },
        { blobSha: sha('4'), doc: vB1 },
      ],
      runs: [
        { blobSha: sha('5'), doc: runA1 },
        { blobSha: sha('6'), doc: runB1 },
      ],
    });

    const cached = store.listCachedBlobShas('c1');
    expect(cached.get('jobs/job-a/job.yaml')).toBe(sha('1'));
    expect(cached.get('jobs/job-b/versions/v1.yaml')).toBe(sha('4'));
    expect(cached.get(`jobs/job-a/runs/${runA1.runKey}.yaml`)).toBe(sha('5'));
    expect(store.getBranchSync('c1')).toEqual({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: sha('a'),
      lastSyncedAt: 50_000,
      syncErrorCode: null,
    });

    // Incremental projection update: keep job-a unchanged via keepPaths, add v2, drop job-b
    const vA2 = makeVersion('job-a', 2);
    store.replaceConnectionProjection('c1', 'u1', sha('b'), {
      jobs: [],
      versions: [{ blobSha: sha('7'), doc: vA2 }],
      runs: [],
      keepPaths: [
        'jobs/job-a/job.yaml',
        'jobs/job-a/versions/v1.yaml',
        'jobs/job-a/versions/v2.yaml',
        `jobs/job-a/runs/${runA1.runKey}.yaml`,
      ],
      syncedAt: 60_000,
    });

    expect(store.listJobsForUser('u1').map((j) => j.jobId)).toEqual(['job-a']);
    expect(store.getJob('u1', 'c1', 'job-a')?.versions.map((v) => v.version)).toEqual([1, 2]);
    expect(store.hasJobSlug('c1', 'job-b')).toBe(false);

    // Direct pruneMissingPaths removes remaining entries not in keep set
    const pruned = store.pruneMissingPaths('c1', ['jobs/job-a/job.yaml']);
    expect(pruned).toEqual({ jobsDeleted: 0, versionsDeleted: 2, runsDeleted: 1 });
    expect(store.getJob('u1', 'c1', 'job-a')?.versions).toEqual([]);
    expect(store.getJob('u1', 'c1', 'job-a')?.runs).toEqual([]);
  });

  it('enforces draft publish idempotency, double-publish rejection, retry after failure, and crash recovery', () => {
    const db = open();
    let clock = 1_000;
    const store = createJobStore(db, () => ++clock);

    const fp1 = jobDraftPublishFingerprint({
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
    });
    const fp2 = jobDraftPublishFingerprint({
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-2',
    });

    // Reserve draft-1
    const started = store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
      requestId: 'req-1',
      fingerprint: fp1,
    });
    expect(started.state).toBe('perform');
    if (started.state !== 'perform') throw new Error('expected perform');

    // Replay same requestId with same fingerprint -> pending (matchedBy: 'request')
    expect(store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
      requestId: 'req-1',
      fingerprint: fp1,
    })).toEqual({ state: 'pending', id: started.id, matchedBy: 'request' });

    // Reuse same requestId with mismatched fingerprint -> REQUEST_ID_REUSED
    expect(() => store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-2',
      requestId: 'req-1',
      fingerprint: fp2,
    })).toThrow(ApiFailure);
    try {
      store.beginDraftPublish({
        userId: 'u1',
        connectionId: 'c1',
        jobId: 'daily-digest',
        runKey: 'sched-20261210T0730Z',
        draftId: 'draft-2',
        requestId: 'req-1',
        fingerprint: fp2,
      });
    } catch (error) {
      expect((error as ApiFailure).code).toBe('REQUEST_ID_REUSED');
    }

    // Different requestId for same draft and same user while in_flight -> pending (matchedBy: 'target')
    expect(store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
      requestId: 'req-other',
      fingerprint: fp1,
    })).toEqual({ state: 'pending', id: started.id, matchedBy: 'target' });

    // Different user for same draft -> JOB_DRAFT_ALREADY_RESOLVED
    try {
      store.beginDraftPublish({
        userId: 'u2',
        connectionId: 'c1',
        jobId: 'daily-digest',
        runKey: 'sched-20261210T0730Z',
        draftId: 'draft-1',
        requestId: 'req-other-user',
        fingerprint: fp1,
      });
      expect.unreachable();
    } catch (error) {
      expect((error as ApiFailure).code).toBe('JOB_DRAFT_ALREADY_RESOLVED');
    }

    // Confirm and replay
    const confirmedAt1 = store.confirmDraftPublish(started.id, 77, 'https://github.com/org/repo-one/issues/77');
    expect(confirmedAt1).toBe(clock);
    expect(store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
      requestId: 'req-1',
      fingerprint: fp1,
    })).toEqual({
      state: 'confirmed',
      id: started.id,
      issueNumber: 77,
      issueUrl: 'https://github.com/org/repo-one/issues/77',
      confirmedAt: confirmedAt1,
      matchedBy: 'request',
    });

    // Different requestId for same user after confirmed -> confirmed (matchedBy: 'target') so caller can recover uncommitted branch write
    expect(store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
      requestId: 'req-dup-after-confirm',
      fingerprint: fp1,
    })).toEqual({
      state: 'confirmed',
      id: started.id,
      issueNumber: 77,
      issueUrl: 'https://github.com/org/repo-one/issues/77',
      confirmedAt: confirmedAt1,
      matchedBy: 'target',
    });

    // Deterministic failure replays on same requestId, allows clean retry on new requestId
    const failedStart = store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-2',
      requestId: 'req-2',
      fingerprint: fp2,
    });
    if (failedStart.state !== 'perform') throw new Error('expected perform');
    store.failDraftPublish(failedStart.id, 'PROVIDER_ERROR');
    expect(store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-2',
      requestId: 'req-2',
      fingerprint: fp2,
    })).toEqual({ state: 'failed', id: failedStart.id, code: 'PROVIDER_ERROR', matchedBy: 'request' });

    const retryStart = store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-2',
      requestId: 'req-2-retry',
      fingerprint: fp2,
    });
    expect(retryStart.state).toBe('perform');
    if (retryStart.state !== 'perform') throw new Error('expected perform');

    // Explicit uncertain transition + reconciliation to confirmed
    store.uncertainDraftPublish(retryStart.id, 'PROVIDER_ERROR');
    expect(store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-2',
      requestId: 'req-2-retry',
      fingerprint: fp2,
    })).toEqual({ state: 'uncertain', id: retryStart.id, code: 'PROVIDER_ERROR', matchedBy: 'request' });
    expect(store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-2',
      requestId: 'req-2-fresh-while-uncertain',
      fingerprint: fp2,
    })).toEqual({ state: 'uncertain', id: retryStart.id, code: 'PROVIDER_ERROR', matchedBy: 'target' });
    const confirmedAt2 = store.confirmDraftPublish(retryStart.id, 78, 'https://github.com/org/repo-one/issues/78');
    expect(confirmedAt2).toBe(clock);
    expect(store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-2',
      requestId: 'req-2-retry',
      fingerprint: fp2,
    })).toEqual({
      state: 'confirmed',
      id: retryStart.id,
      issueNumber: 78,
      issueUrl: 'https://github.com/org/repo-one/issues/78',
      confirmedAt: confirmedAt2,
      matchedBy: 'request',
    });

    // Crash recovery moves in_flight draft publish -> uncertain
    const fp3 = jobDraftPublishFingerprint({
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-3',
    });
    const inFlightDraft = store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-3',
      requestId: 'req-3',
      fingerprint: fp3,
    });
    if (inFlightDraft.state !== 'perform') throw new Error('expected perform');
    expect(store.recoverInterrupted()).toEqual({ draftPublishUncertain: 1, githubLaunchUncertain: 0 });
    expect(store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-3',
      requestId: 'req-3',
      fingerprint: fp3,
    })).toEqual({ state: 'uncertain', id: inFlightDraft.id, code: 'PROVIDER_ERROR', matchedBy: 'request' });

    // Reconciling an uncertain draft publish as absent transitions uncertain -> failed and allows same-request retry
    store.failDraftPublish(inFlightDraft.id, 'PROVIDER_ERROR');
    expect(store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-3',
      requestId: 'req-3',
      fingerprint: fp3,
    })).toEqual({ state: 'failed', id: inFlightDraft.id, code: 'PROVIDER_ERROR', matchedBy: 'request' });
    const reopened = store.beginDraftPublish({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-3',
      requestId: 'req-3',
      fingerprint: fp3,
      retryFailedRequest: true,
    });
    expect(reopened.state).toBe('perform');
    if (reopened.state !== 'perform') throw new Error('expected perform');
    expect(reopened.id).not.toBe(inFlightDraft.id);
  });

  it('enforces one GitHub launch per (connection_id, job_id, run_key) and recovers interrupted launches', () => {
    const db = open();
    const store = createJobStore(db, () => 2_000);

    const first = store.beginGitHubLaunch({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
    });
    expect(first.state).toBe('perform');
    if (first.state !== 'perform') throw new Error('expected perform');

    expect(store.beginGitHubLaunch({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
    })).toEqual({ state: 'pending', id: first.id });

    const launchConfirmedAt1 = store.confirmGitHubLaunch(first.id, 91, 'https://github.com/org/repo-one/issues/91');
    expect(launchConfirmedAt1).toBe(2_000);
    expect(store.beginGitHubLaunch({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261210T0730Z',
    })).toEqual({
      state: 'confirmed',
      id: first.id,
      issueNumber: 91,
      issueUrl: 'https://github.com/org/repo-one/issues/91',
      confirmedAt: 2_000,
    });

    // Second run: failed state
    const second = store.beginGitHubLaunch({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261211T0730Z',
    });
    if (second.state !== 'perform') throw new Error('expected perform');
    store.failGitHubLaunch(second.id, 'PROVIDER_ERROR');
    expect(store.beginGitHubLaunch({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261211T0730Z',
    })).toEqual({ state: 'failed', id: second.id, code: 'PROVIDER_ERROR' });

    // Third run: explicit uncertain -> reconciled confirm
    const third = store.beginGitHubLaunch({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261212T0730Z',
    });
    if (third.state !== 'perform') throw new Error('expected perform');
    store.uncertainGitHubLaunch(third.id, 'PROVIDER_ERROR');
    expect(store.beginGitHubLaunch({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261212T0730Z',
    })).toEqual({ state: 'uncertain', id: third.id, code: 'PROVIDER_ERROR' });
    const launchConfirmedAt3 = store.confirmGitHubLaunch(third.id, 92, 'https://github.com/org/repo-one/issues/92');
    expect(launchConfirmedAt3).toBe(2_000);
    expect(store.beginGitHubLaunch({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261212T0730Z',
    })).toEqual({
      state: 'confirmed',
      id: third.id,
      issueNumber: 92,
      issueUrl: 'https://github.com/org/repo-one/issues/92',
      confirmedAt: 2_000,
    });

    // Fourth run: interrupted crash recovery
    const fourth = store.beginGitHubLaunch({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261213T0730Z',
    });
    if (fourth.state !== 'perform') throw new Error('expected perform');
    expect(store.recoverInterrupted()).toEqual({ draftPublishUncertain: 0, githubLaunchUncertain: 1 });
    expect(store.beginGitHubLaunch({
      userId: 'u1',
      connectionId: 'c1',
      jobId: 'daily-digest',
      runKey: 'sched-20261213T0730Z',
    })).toEqual({ state: 'uncertain', id: fourth.id, code: 'PROVIDER_ERROR' });
  });

  it('PR #113 Thread #22: retains unresolved older runs (needs_decision, running, pending/publishing drafts) beyond latest-20 window', () => {
    const db = open();
    const store = createJobStore(db, () => 10_000);

    store.upsertJobRecord('c1', 'u1', sha('1'), makeJob({ id: 'daily-digest', currentVersion: 1 }));
    store.upsertJobVersion('c1', sha('2'), makeVersion('daily-digest', 1));

    for (let num = 1; num <= 25; num += 1) {
      const overrides: Partial<JobRunYamlDocument> = num === 2
        ? {
            outcome: 'needs_decision',
            drafts: [{
              id: 'draft-old-2',
              kind: 'issue',
              title: 'Pending draft from run #2',
              summary: 'Needs owner review',
              body: 'Details',
              labels: ['triage'],
              status: 'pending',
              publishedAt: null,
              publishedUrl: null,
              publishedNumber: null,
            }],
          }
        : { outcome: 'succeeded' };
      store.upsertJobRun('c1', sha(num.toString(16).slice(-1)), makeRun('daily-digest', num, overrides));
    }

    const expectedNumbers = [2, ...Array.from({ length: 20 }, (_, i) => i + 6)];
    const listed = store.listJobsForUser('u1');
    expect(listed).toHaveLength(1);
    expect(listed[0]!.runs).toHaveLength(21);
    expect(listed[0]!.runs.map((r) => r.runNumber)).toEqual(expectedNumbers);

    const fetched = store.getJob('u1', 'c1', 'daily-digest');
    expect(fetched?.runs).toHaveLength(21);
    expect(fetched?.runs.map((r) => r.runNumber)).toEqual(expectedNumbers);

    // Also retains an older running run (#1) and a succeeded run with a pending draft (#3), and deduplicates unresolved runs already in latest 20 (#24)
    store.upsertJobRun('c1', sha('e'), makeRun('daily-digest', 1, {
      outcome: 'running',
      finishedAt: null,
    }));
    store.upsertJobRun('c1', sha('f'), makeRun('daily-digest', 3, {
      outcome: 'succeeded',
      drafts: [{
        id: 'draft-old-3',
        kind: 'issue',
        title: 'Pending draft on succeeded run #3',
        summary: 'Needs decision',
        body: 'Details',
        labels: [],
        status: 'pending',
        publishedAt: null,
        publishedUrl: null,
        publishedNumber: null,
      }],
    }));
    store.upsertJobRun('c1', sha('d'), makeRun('daily-digest', 24, { outcome: 'needs_decision' }));

    const updated = store.getJob('u1', 'c1', 'daily-digest')!;
    expect(updated.runs.map((r) => r.runNumber)).toEqual([
      1, 2, 3, ...Array.from({ length: 20 }, (_, i) => i + 6),
    ]);
  });

  const makeDraft = (overrides: Partial<JobRunDraft> = {}): JobRunDraft => ({
    id: 'draft-1', kind: 'issue', title: 'Title', summary: '', body: 'Body', labels: [], status: 'pending',
    publishedAt: null, publishedUrl: null, publishedNumber: null, ...overrides,
  });

  it('returns every job document as it was saved', () => {
    const store = createJobStore(open());
    const job = makeJob({ status: 'deleted', createdAt: '2026-12-10T07:00:00.001Z', updatedAt: '2026-12-10T07:30:00.020Z', deletedAt: '2026-12-10T09:00:00.300Z' });
    const version = makeVersion(job.id, 1, { savedAt: '2026-12-10T07:00:00.400Z', contractSnapshot: { ...baseContract, model: '' } });
    const full = makeRun(job.id, 1, {
      scheduledSlot: '2026-12-10T07:30:00.000Z', leaseExpiresAt: '2026-12-10T07:45:00.005Z', startedAt: '2026-12-10T07:30:01.006Z', finishedAt: '2026-12-10T07:31:00.007Z',
      errorDetail: 'Detail',
      externalRef: {
        issueNumber: 1, issueUrl: 'https://github.com/a/b/issues/1', taskId: 't', taskUrl: 'https://github.com/a/b/tasks/t',
        pullNumber: 2, pullUrl: 'https://github.com/a/b/pull/2',
      },
      output: { reportMarkdown: '', truncated: true },
      drafts: [
        makeDraft({ labels: ['b', 'a', 'b'], status: 'published', publishedAt: '2026-12-10T08:00:00.008Z', publishedUrl: 'https://github.com/a/b/issues/3', publishedNumber: 3 }),
        makeDraft({ id: 'draft-2', kind: 'pr', status: 'publishing', publishClaimedBy: 'inst-0123abcd', publishClaimExpiresAt: '2026-12-10T08:00:00.009Z' }),
        makeDraft({ id: 'draft-3', status: 'discarded' }),
      ],
    });
    const empty = makeRun(job.id, 2, {
      trigger: 'manual', runKey: 'manual-20261210T070000Z-aaaaaa', scheduledSlot: null, leaseExpiresAt: '2026-12-10T07:45:00.000Z',
      startedAt: '2026-12-10T07:30:00.000Z', finishedAt: null, credits: null, inputSnapshot: null, output: null,
    });
    store.upsertJobRecord('c1', 'u1', sha('1'), job);
    store.upsertJobVersion('c1', sha('2'), version);
    store.upsertJobRun('c1', sha('3'), full);
    store.upsertJobRun('c1', sha('4'), empty);

    const documents = store.listCachedDocuments('c1');
    // The text of the published files shows the order of fields too.
    expect([...documents].map(([path, doc]) => [path, JSON.stringify(doc)])).toEqual([
      [`jobs/${job.id}/job.yaml`, JSON.stringify(job)],
      [`jobs/${job.id}/versions/v1.yaml`, JSON.stringify(version)],
      [`jobs/${job.id}/runs/${empty.runKey}.yaml`, JSON.stringify(empty)],
      [`jobs/${job.id}/runs/${full.runKey}.yaml`, JSON.stringify(full)],
    ]);

    store.upsertJobRun('c1', sha('4'), {
      ...empty, startedAt: '2026-12-10T07:30:00Z',
      externalRef: { issueNumber: null, issueUrl: null, taskId: null, taskUrl: null, pullNumber: null, pullUrl: null },
    });
    expect(store.getJobRun('c1', job.id, empty.runKey)).toMatchObject({ startedAt: '2026-12-10T07:30:00.000Z', externalRef: null });
  });

  it('finds a run with an open draft beyond the latest runs', () => {
    const store = createJobStore(open());
    store.upsertJobRecord('c1', 'u1', sha('1'), makeJob());
    const old: Record<number, Partial<JobRunDraft>> = {
      1: { status: 'pending' },
      2: { status: 'publishing', publishClaimedBy: 'inst-0123abcd', publishClaimExpiresAt: '2026-12-10T08:00:00.000Z' },
      3: { status: 'discarded', body: '"status":"pending"' },
    };
    for (let number = 1; number <= 25; number += 1) {
      const drafts = old[number] ? [makeDraft(old[number])] : [];
      store.upsertJobRun('c1', sha('a'), makeRun('daily-digest', number, { drafts }));
    }
    const { runs } = store.getJob('u1', 'c1', 'daily-digest')!;
    expect(runs.map(({ runNumber }) => runNumber)).toEqual([1, 2, ...Array.from({ length: 20 }, (_, index) => index + 6)]);
    expect(runs.slice(0, 3).map(({ drafts }) => drafts.map(({ status }) => status))).toEqual([['pending'], ['publishing'], []]);
  });

  it('reads the drafts of all listed jobs together', () => {
    let statements = 0;
    const store = createJobStore(open(() => { statements += 1; }));
    const add = (id: string) => {
      store.upsertJobRecord('c1', 'u1', sha('1'), makeJob({ id }));
      store.upsertJobRun('c1', sha('2'), makeRun(id, 1, { drafts: [makeDraft({ title: id, labels: [id] })] }));
    };
    const statementsFor = (list: () => unknown) => {
      const before = statements;
      list();
      return statements - before;
    };
    const lists = [() => store.listJobsForUser('u1'), () => store.listActiveJobsForUser('u1')];
    add('job-1');
    const forOne = lists.map(statementsFor);
    for (const id of ['job-2', 'job-3', 'job-4']) add(id);
    // Only the versions and the runs are read for each job.
    expect(lists.map(statementsFor)).toEqual(forOne.map((count) => count + 3 * 2));
    const jobs = store.listJobsForUser('u1');
    expect(jobs.map(({ jobId, runs }) => [jobId, runs[0]!.drafts[0]!.title, runs[0]!.drafts[0]!.labels])).toEqual(
      ['job-1', 'job-2', 'job-3', 'job-4'].map((id) => [id, id, [id]]),
    );
    expect(jobs.map(({ jobId }) => store.getJob('u1', 'c1', jobId))).toEqual(jobs);
  });

  it('replaces drafts and labels with the document', () => {
    const db = open();
    const store = createJobStore(db);
    store.upsertJobRun('c1', sha('a'), makeRun('daily-digest', 1, {
      drafts: [makeDraft({ labels: ['a', 'b'] }), makeDraft({ id: 'draft-2', labels: ['c'] })],
    }));
    store.upsertJobRun('c1', sha('a'), makeRun('daily-digest', 2, { drafts: [makeDraft({ labels: ['other'] })] }));
    const smaller = makeRun('daily-digest', 1, { drafts: [makeDraft({ labels: ['b'] })] });
    store.upsertJobRun('c1', sha('b'), smaller);
    expect(store.getJobRun('c1', 'daily-digest', smaller.runKey)!.drafts).toEqual(smaller.drafts);
    const count = (table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
    expect([count('job_run_drafts'), count('job_run_draft_labels')]).toEqual([2, 2]);

    store.pruneMissingPaths('c1', []);
    expect([count('job_run_drafts'), count('job_run_draft_labels')]).toEqual([0, 0]);
  });

  it('PR #113 Thread #8: tracks per-connection projectionGeneration and rejects stale replaceConnectionProjection snapshots', () => {
    const db = open();
    const store = createJobStore(db, () => 50_000);

    expect(store.projectionGeneration('c1')).toBe(0);

    const jobA = makeJob({ id: 'job-a', currentVersion: 1 });
    const v1 = makeVersion('job-a', 1);
    const applied1 = store.replaceConnectionProjection('c1', 'u1', sha('1'), {
      jobs: [{ blobSha: sha('a'), doc: jobA }],
      versions: [{ blobSha: sha('b'), doc: v1 }],
      runs: [],
      expectedGeneration: 0,
    });
    expect(applied1).toEqual({ applied: true });
    expect(store.projectionGeneration('c1')).toBe(1);

    const startGen = store.projectionGeneration('c1');
    // Simulate concurrent run claim updating cache
    const newRun = makeRun('job-a', 1, { outcome: 'running', finishedAt: null });
    store.upsertJobRun('c1', sha('c'), newRun);
    expect(store.projectionGeneration('c1')).toBe(startGen + 1);
    store.setBranchSync({
      connectionId: 'c1',
      userId: 'u1',
      syncedHeadSha: sha('2'),
      lastSyncedAt: 55_000,
      syncErrorCode: null,
    });
    expect(store.projectionGeneration('c1')).toBe(startGen + 2);

    // Stale projection using startGen must be rejected without pruning newRun or rewinding syncedHeadSha
    const rejected = store.replaceConnectionProjection('c1', 'u1', sha('1'), {
      jobs: [{ blobSha: sha('a'), doc: jobA }],
      versions: [{ blobSha: sha('b'), doc: v1 }],
      runs: [],
      keepPaths: ['jobs/job-a/job.yaml', 'jobs/job-a/versions/v1.yaml'],
      expectedGeneration: startGen,
    });
    expect(rejected).toEqual({ applied: false });
    expect(store.getJobRun('c1', 'job-a', newRun.runKey)?.outcome).toBe('running');
    expect(store.getBranchSync('c1')?.syncedHeadSha).toBe(sha('2'));
    expect(store.projectionGeneration('c1')).toBe(startGen + 2);

    // listCachedDocuments includes jobs, versions, and runs
    const cachedDocs = store.listCachedDocuments('c1');
    expect(cachedDocs.get('jobs/job-a/job.yaml')?.kind).toBe('software-factory-job');
    expect(cachedDocs.get('jobs/job-a/versions/v1.yaml')?.kind).toBe('software-factory-job-version');
    expect(cachedDocs.get(`jobs/job-a/runs/${newRun.runKey}.yaml`)?.kind).toBe('software-factory-job-run');
  });

  it('PR #113 Batch 5: persists pending completions, deleted-job lookups, and schedule problem diagnostics across projection syncs', () => {
    let clock = 10_000;
    const db = open();
    const store = createJobStore(db, () => clock);

    const activeJob = makeJob({ id: 'daily-digest', currentVersion: 1 });
    const deletedJob = makeJob({
      id: 'deleted-job',
      status: 'deleted',
      deletedAt: '2026-12-10T09:00:00.000Z',
      currentVersion: 1,
    });
    store.upsertJobRecord('c1', 'u1', sha('1'), activeJob);
    store.upsertJobRecord('c1', 'u1', sha('2'), deletedJob);
    store.upsertJobVersion('c1', sha('3'), makeVersion('daily-digest', 1));
    store.upsertJobVersion('c1', sha('4'), makeVersion('deleted-job', 1));

    // getJobIncludingDeleted returns deleted jobs while getJob hides them
    expect(store.getJob('u1', 'c1', 'deleted-job')).toBeUndefined();
    expect(store.getJobIncludingDeleted('u1', 'c1', 'deleted-job')?.status).toBe('deleted');

    // recordScheduleProblem / clearScheduleProblem + preserved across replaceConnectionProjection
    expect(store.getJob('u1', 'c1', 'daily-digest')?.lastScheduleProblem).toBeNull();
    store.recordScheduleProblem('c1', 'daily-digest', 'COPILOT_REAUTH_REQUIRED', '2026-12-10T07:31:00.000Z');
    expect(store.getJob('u1', 'c1', 'daily-digest')?.lastScheduleProblem).toEqual({
      code: 'COPILOT_REAUTH_REQUIRED',
      at: '2026-12-10T07:31:00.000Z',
    });

    store.replaceConnectionProjection('c1', 'u1', sha('9'), {
      jobs: [{ blobSha: sha('1'), doc: activeJob }],
      versions: [{ blobSha: sha('3'), doc: makeVersion('daily-digest', 1) }],
      runs: [],
    });
    expect(store.getJob('u1', 'c1', 'daily-digest')?.lastScheduleProblem).toEqual({
      code: 'COPILOT_REAUTH_REQUIRED',
      at: '2026-12-10T07:31:00.000Z',
    });

    store.clearScheduleProblem('c1', 'daily-digest');
    expect(store.getJob('u1', 'c1', 'daily-digest')?.lastScheduleProblem).toBeNull();

    // Durable pending completions lifecycle
    const completedRun = makeRun('daily-digest', 1, { outcome: 'needs_decision', credits: 1.75 });
    expect(store.listPendingCompletions('u1')).toEqual([]);
    expect(store.hasPendingCompletionForJob('c1', 'daily-digest')).toBe(false);

    store.savePendingCompletion({
      connectionId: 'c1',
      userId: 'u1',
      jobId: 'daily-digest',
      runKey: completedRun.runKey,
      runDoc: completedRun,
    });
    expect(store.hasPendingCompletionForJob('c1', 'daily-digest')).toBe(true);
    expect(store.listPendingCompletions('u1')).toEqual([
      {
        connectionId: 'c1',
        userId: 'u1',
        jobId: 'daily-digest',
        runKey: completedRun.runKey,
        runDoc: completedRun,
        attempts: 0,
        createdAt: 10_000,
        updatedAt: 10_000,
      },
    ]);

    clock = 20_000;
    store.recordPendingCompletionAttempt('c1', 'daily-digest', completedRun.runKey);
    expect(store.listPendingCompletions('u1')[0]).toMatchObject({ attempts: 1, updatedAt: 20_000 });

    store.deletePendingCompletion('c1', 'daily-digest', completedRun.runKey);
    expect(store.listPendingCompletions('u1')).toEqual([]);
    expect(store.hasPendingCompletionForJob('c1', 'daily-digest')).toBe(false);
  });
});
