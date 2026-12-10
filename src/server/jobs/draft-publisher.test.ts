import { createHash } from 'node:crypto';
import SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactBranchStatus } from '../../shared/artifacts.js';
import { JobDto } from '../../shared/api/job-schemas.js';
import {
  parseJobRunYaml,
  serializeJobRunYaml,
  serializeJobVersionYaml,
  serializeJobYaml,
  type JobContractDocument,
  type JobRunDraft,
  type JobRunYamlDocument,
  type JobVersionYamlDocument,
  type JobYamlDocument,
} from '../../shared/jobs-schema.js';
import { ApiFailure } from '../http/problems.js';
import { migrate } from '../persistence/migrations.js';
import {
  ArtifactRequestIdReuseError,
  createArtifactEffectStore,
} from '../repositories/artifact-effects.js';
import {
  ArtifactStaleHeadError,
  type CommitArtifactsInput,
} from '../repositories/artifact-github.js';
import { createJobDraftPublisher } from './draft-publisher.js';
import { createJobStore, jobDraftPublishFingerprint } from './store.js';
import type { JobConnectionInfo, JobSyncService } from './sync.js';

const sha = (ch: string) => ch.repeat(40);
const gitBlobSha = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

const requester = { id: 'u1' };
const fixedNow = Date.parse('2026-12-10T14:30:00.000Z');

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

const connections: JobConnectionInfo[] = [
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
    lastVerifiedAt: '2026-12-10T14:00:00.000Z',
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
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c2','r2','u1','i2',1);
  `);
  return db;
}

function makeDraft(id: string, overrides: Partial<JobRunDraft> = {}): JobRunDraft {
  return {
    id,
    kind: 'issue',
    title: `Draft ${id} @copilot`,
    summary: `Summary for ${id}`,
    body: `Details for ${id} <!-- comment --> @alice`,
    labels: ['bug', 'triage'],
    status: 'pending',
    publishedAt: null,
    publishedUrl: null,
    publishedNumber: null,
    ...overrides,
  };
}

function seedJobWithRun(
  store: ReturnType<typeof createJobStore>,
  drafts: JobRunDraft[],
  outcome: JobRunYamlDocument['outcome'] = 'needs_decision',
  headSha = sha('1'),
) {
  const jobDoc: JobYamlDocument = {
    schemaVersion: 1,
    kind: 'software-factory-job',
    id: 'nightly-ci',
    name: 'Nightly CI',
    description: 'Triage CI failures',
    status: 'active',
    currentVersion: 1,
    createdAt: '2026-12-10T08:00:00.000Z',
    updatedAt: '2026-12-10T08:00:00.000Z',
    deletedAt: null,
    contract: baseContract,
  };
  const versionDoc: JobVersionYamlDocument = {
    schemaVersion: 1,
    kind: 'software-factory-job-version',
    jobId: 'nightly-ci',
    version: 1,
    savedAt: '2026-12-10T08:00:00.000Z',
    note: 'Initial version',
    contractSnapshot: baseContract,
    instructions: 'Check CI failures',
  };
  const runDoc: JobRunYamlDocument = {
    schemaVersion: 1,
    kind: 'software-factory-job-run',
    jobId: 'nightly-ci',
    runKey: 'sched-20261210T0730Z',
    runNumber: 1,
    trigger: 'schedule',
    scheduledSlot: '2026-12-10T07:30:00.000Z',
    version: 1,
    claimedByInstanceId: 'inst-1',
    leaseExpiresAt: '2026-12-10T08:15:00.000Z',
    startedAt: '2026-12-10T07:30:00.000Z',
    finishedAt: '2026-12-10T07:31:00.000Z',
    durationSec: 60,
    runtime: 'factory_managed',
    model: 'claude-sonnet-4.5',
    reasoningEffort: 'medium',
    outputPolicy: 'draft_issues',
    credits: 0.4,
    outcome,
    summary: 'Found 2 issues',
    errorDetail: null,
    externalRef: null,
    inputSnapshot: {
      targetBranch: 'main',
      instructionsDigest: 'a'.repeat(64),
      contextSummary: 'org/repo-one @ main',
      contextDigest: 'b'.repeat(64),
    },
    output: { reportMarkdown: '# Report', truncated: false },
    drafts,
  };

  store.replaceConnectionProjection('c1', requester.id, headSha, {
    jobs: [{ blobSha: gitBlobSha(serializeJobYaml(jobDoc)), doc: jobDoc }],
    versions: [{ blobSha: gitBlobSha(serializeJobVersionYaml(versionDoc)), doc: versionDoc }],
    runs: [{ blobSha: gitBlobSha(serializeJobRunYaml(runDoc)), doc: runDoc }],
    syncedAt: fixedNow,
  });

  return runDoc;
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

describe('createJobDraftPublisher', () => {
  const openDbs: SQLite.Database[] = [];
  afterEach(() => {
    while (openDbs.length > 0) openDbs.pop()?.close();
  });

  function setup(drafts: JobRunDraft[] = [makeDraft('draft-1'), makeDraft('draft-2')]) {
    const db = makeDb();
    openDbs.push(db);
    const store = createJobStore(db, () => fixedNow);
    const runDoc = seedJobWithRun(store, drafts);
    let currentBranch: ArtifactBranchStatus = makeBranch('c1');
    const committed: CommitArtifactsInput[] = [];
    let commitSeq = 2;

    const artifacts = {
      getBranchStatus: vi.fn(() => currentBranch),
      commitArtifacts: vi.fn(async (_req, _connId, input: CommitArtifactsInput) => {
        committed.push(input);
        const nextSha = sha(String(commitSeq++));
        currentBranch = makeBranch('c1', { lastFactoryCommitSha: nextSha, observedHeadSha: nextSha });
        return makeCommitSuccess(nextSha, input);
      }),
    };

    const sync: Pick<JobSyncService, 'syncConnection'> = {
      syncConnection: vi.fn(async () => ({ synced: false, branch: currentBranch })),
    };

    let issueCounter = 300;
    const createIssue = vi.fn(async (_req, _connId, _input: { title: string; body: string; labels: string[] }) => {
      const number = ++issueCounter;
      return { number, url: `https://github.com/org/repo-one/issues/${number}` };
    });

    const publisher = createJobDraftPublisher({
      artifacts,
      store,
      sync,
      getConnection: (_req, id) => connections.find((c) => c.id === id),
      createIssue,
      now: () => fixedNow,
    });

    return {
      store,
      runDoc,
      artifacts,
      sync,
      createIssue,
      publisher,
      committed,
      setBranch: (next: ArtifactBranchStatus) => { currentBranch = next; },
    };
  }

  it('publishes a pending draft with neutralized text, updates run YAML, and flips outcome to succeeded when last draft is resolved', async () => {
    const { publisher, createIssue, committed } = setup();

    const afterFirst = await publisher.publishDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-1',
      'req-pub-1',
    );
    expect(Value.Check(JobDto, afterFirst)).toBe(true);
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(createIssue).toHaveBeenCalledWith(requester, 'c1', {
      title: 'Draft draft-1 @\u200bcopilot',
      body: 'Details for draft-1 &lt;!-- comment --> @\u200balice',
      labels: ['bug', 'triage'],
    });

    const firstRun = afterFirst.executions[0]!;
    expect(firstRun.outcome).toBe('needs_decision');
    expect(firstRun.drafts[0]).toMatchObject({
      id: 'draft-1',
      status: 'published',
      publishedAt: '2026-12-10T14:30:00.000Z',
      publishedNumber: 301,
      publishedUrl: 'https://github.com/org/repo-one/issues/301',
    });
    expect(firstRun.drafts[1]?.status).toBe('pending');

    // Publish second (last pending) draft -> outcome flips to 'succeeded'
    const afterSecond = await publisher.publishDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-2',
      'req-pub-2',
    );
    const secondRun = afterSecond.executions[0]!;
    expect(secondRun.outcome).toBe('succeeded');
    expect(secondRun.drafts[1]).toMatchObject({
      id: 'draft-2',
      status: 'published',
      publishedNumber: 302,
      publishedUrl: 'https://github.com/org/repo-one/issues/302',
    });

    const parsedYaml = parseJobRunYaml(committed[1]!.files[0]!.bytes);
    expect(parsedYaml.outcome).toBe('succeeded');
    expect(parsedYaml.drafts.every((d) => d.status === 'published')).toBe(true);
  });

  it('replays same requestId idempotently without creating a duplicate issue and rejects different requestId on resolved draft', async () => {
    const { publisher, createIssue, artifacts } = setup([makeDraft('draft-1')]);

    const first = await publisher.publishDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-1',
      'req-idempotent',
    );
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(artifacts.commitArtifacts).toHaveBeenCalledTimes(1);

    // Same requestId replay -> returns already-published JobDto without calling GitHub or committing again
    const replayed = await publisher.publishDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-1',
      'req-idempotent',
    );
    expect(replayed).toEqual(first);
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(artifacts.commitArtifacts).toHaveBeenCalledTimes(1);

    // Different requestId for already-published draft -> 409 JOB_DRAFT_ALREADY_RESOLVED
    await expect(
      publisher.publishDraft(
        requester,
        'c1',
        'nightly-ci',
        'sched-20261210T0730Z',
        'draft-1',
        'req-different',
      ),
    ).rejects.toMatchObject({ code: 'JOB_DRAFT_ALREADY_RESOLVED' });
    expect(createIssue).toHaveBeenCalledTimes(1);

    // Same requestId reused for a different draft -> 409 REQUEST_ID_REUSED
    await expect(
      publisher.publishDraft(
        requester,
        'c1',
        'nightly-ci',
        'sched-20261210T0730Z',
        'draft-2',
        'req-idempotent',
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' }); // draft-2 doesn't exist in single-draft setup
  });

  it('rejects REQUEST_ID_REUSED when same requestId targets a different existing draft', async () => {
    const { publisher } = setup([makeDraft('draft-1'), makeDraft('draft-2')]);
    await publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-shared');
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-2', 'req-shared'),
    ).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
  });

  it('completes branch commit on replay after crash between confirmDraftPublish and commitArtifacts without re-creating issue', async () => {
    const { publisher, store, createIssue, artifacts } = setup([makeDraft('draft-1')]);
    const fp = jobDraftPublishFingerprint({
      connectionId: 'c1',
      jobId: 'nightly-ci',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
    });
    const started = store.beginDraftPublish({
      userId: requester.id,
      connectionId: 'c1',
      jobId: 'nightly-ci',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
      requestId: 'req-crashed',
      fingerprint: fp,
    });
    expect(started.state).toBe('perform');
    store.confirmDraftPublish(started.id, 444, 'https://github.com/org/repo-one/issues/444');

    const recovered = await publisher.publishDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-1',
      'req-crashed',
    );
    expect(createIssue).toHaveBeenCalledTimes(0);
    expect(artifacts.commitArtifacts).toHaveBeenCalledTimes(1);
    expect(recovered.executions[0]!.outcome).toBe('succeeded');
    expect(recovered.executions[0]!.drafts[0]).toMatchObject({
      status: 'published',
      publishedNumber: 444,
      publishedUrl: 'https://github.com/org/repo-one/issues/444',
    });
  });

  it('recovers uncommitted confirmed draft publish when retried from portal with a fresh requestId without creating a duplicate issue', async () => {
    const { publisher, createIssue, artifacts } = setup([makeDraft('draft-1')]);

    // First attempt confirms createIssue (#301) but commitArtifacts fails transiently.
    artifacts.commitArtifacts.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    await expect(
      publisher.publishDraft(
        requester,
        'c1',
        'nightly-ci',
        'sched-20261210T0730Z',
        'draft-1',
        'req-portal-first',
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(createIssue).toHaveBeenCalledTimes(1);

    // Retry from portal sends a brand-new requestId -> must finish committing runs/<runKey>.yaml without calling createIssue again.
    const recovered = await publisher.publishDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-1',
      'req-portal-fresh-retry',
    );
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(artifacts.commitArtifacts).toHaveBeenCalledTimes(2);
    expect(recovered.executions[0]!.outcome).toBe('succeeded');
    expect(recovered.executions[0]!.drafts[0]).toMatchObject({
      status: 'published',
      publishedNumber: 301,
      publishedUrl: 'https://github.com/org/repo-one/issues/301',
    });

    // Once draft is committed as published, another fresh requestId rejects with JOB_DRAFT_ALREADY_RESOLVED.
    await expect(
      publisher.publishDraft(
        requester,
        'c1',
        'nightly-ci',
        'sched-20261210T0730Z',
        'draft-1',
        'req-portal-after-resolved',
      ),
    ).rejects.toMatchObject({ code: 'JOB_DRAFT_ALREADY_RESOLVED' });
    expect(createIssue).toHaveBeenCalledTimes(1);
  });

  it('preserves ISSUE_UPDATE_PENDING and ISSUE_UPDATE_UNCERTAIN on fresh same-user requestIds instead of JOB_DRAFT_ALREADY_RESOLVED', async () => {
    const { publisher, store, createIssue } = setup([makeDraft('draft-1'), makeDraft('draft-2')]);
    const fp1 = jobDraftPublishFingerprint({
      connectionId: 'c1',
      jobId: 'nightly-ci',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
    });
    store.beginDraftPublish({
      userId: requester.id,
      connectionId: 'c1',
      jobId: 'nightly-ci',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
      requestId: 'req-inflight-1',
      fingerprint: fp1,
    });

    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-fresh-pending'),
    ).rejects.toMatchObject({ code: 'ISSUE_UPDATE_PENDING' });

    createIssue.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-2', 'req-uncertain-1'),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-2', 'req-fresh-uncertain'),
    ).rejects.toMatchObject({ code: 'ISSUE_UPDATE_UNCERTAIN' });
    expect(createIssue).toHaveBeenCalledTimes(1);
  });

  it('recovers from benign CAS stale-head conflict by syncing and retrying commit once without re-creating GitHub issue', async () => {
    const { publisher, store, runDoc, artifacts, sync, createIssue, setBranch } = setup([
      makeDraft('draft-1'),
      makeDraft('draft-2'),
    ]);

    let commitAttempts = 0;
    artifacts.commitArtifacts.mockImplementation(async (_req, _connId, input: CommitArtifactsInput) => {
      commitAttempts += 1;
      if (commitAttempts === 1) {
        throw new ArtifactStaleHeadError('c1', sha('1'), sha('9'));
      }
      const nextSha = sha('a');
      setBranch(makeBranch('c1', { lastFactoryCommitSha: nextSha, observedHeadSha: nextSha }));
      return makeCommitSuccess(nextSha, input);
    });

    // Simulate another instance discarding draft-2 concurrently before our CAS retry syncs
    sync.syncConnection = vi.fn(async (_req, _connId, options) => {
      if (options?.force) {
        const mergedRemoteRun: JobRunYamlDocument = {
          ...runDoc,
          drafts: [
            runDoc.drafts[0]!,
            { ...runDoc.drafts[1]!, status: 'discarded' },
          ],
        };
        store.upsertJobRun('c1', gitBlobSha(serializeJobRunYaml(mergedRemoteRun)), mergedRemoteRun);
        store.setBranchSync({
          connectionId: 'c1',
          userId: requester.id,
          syncedHeadSha: sha('9'),
          lastSyncedAt: fixedNow,
          syncErrorCode: null,
        });
        const advanced = makeBranch('c1', { lastFactoryCommitSha: sha('9'), observedHeadSha: sha('9') });
        setBranch(advanced);
        return { synced: true, branch: advanced };
      }
      return { synced: false, branch: makeBranch('c1') };
    });

    const result = await publisher.publishDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-1',
      'req-cas-retry',
    );

    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(commitAttempts).toBe(2);
    expect(result.executions[0]!.outcome).toBe('succeeded');
    expect(result.executions[0]!.drafts[0]).toMatchObject({ status: 'published', publishedNumber: 301 });
    expect(result.executions[0]!.drafts[1]).toMatchObject({ status: 'discarded' });
  });

  it('marks ledger uncertain on provider error (no blind retry) and failed on definite refusal', async () => {
    const { publisher, createIssue } = setup([makeDraft('draft-1'), makeDraft('draft-2')]);

    createIssue.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-unc'),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    // Replaying same requestId after uncertain failure refuses blind retry
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-unc'),
    ).rejects.toMatchObject({ code: 'ISSUE_UPDATE_UNCERTAIN' });
    expect(createIssue).toHaveBeenCalledTimes(1);

    // Definite refusal on draft-2 marks failed, allowing retry with a fresh requestId
    createIssue.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-2', 'req-denied-1'),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });

    const retried = await publisher.publishDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-2',
      'req-denied-2',
    );
    expect(retried.executions[0]!.drafts[1]?.status).toBe('published');
  });

  it('discards pending drafts, flips outcome to succeeded on last resolution, rejects resolved drafts, and handles CAS retry', async () => {
    const { publisher, committed, artifacts, sync, setBranch } = setup([makeDraft('draft-1'), makeDraft('draft-2')]);

    const afterFirstDiscard = await publisher.discardDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-1',
      'req-disc-1',
    );
    expect(afterFirstDiscard.executions[0]!.outcome).toBe('needs_decision');
    expect(afterFirstDiscard.executions[0]!.drafts[0]?.status).toBe('discarded');

    // Publishing an already-discarded draft with a new requestId rejects with 409 JOB_DRAFT_ALREADY_RESOLVED
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-pub-discarded'),
    ).rejects.toMatchObject({ code: 'JOB_DRAFT_ALREADY_RESOLVED' });

    // Replaying same discard requestId is idempotent
    const replayedDiscard = await publisher.discardDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-1',
      'req-disc-1',
    );
    expect(replayedDiscard).toEqual(afterFirstDiscard);

    // Discarding second draft with a benign CAS retry flips outcome to succeeded
    let attempts = 0;
    artifacts.commitArtifacts.mockImplementation(async (_req, _connId, input: CommitArtifactsInput) => {
      attempts += 1;
      if (attempts === 1) throw new ArtifactStaleHeadError('c1', sha('2'), sha('8'));
      committed.push(input);
      const nextSha = sha('b');
      setBranch(makeBranch('c1', { lastFactoryCommitSha: nextSha, observedHeadSha: nextSha }));
      return makeCommitSuccess(nextSha, input);
    });
    sync.syncConnection = vi.fn(async () => ({
      synced: true,
      branch: makeBranch('c1', { lastFactoryCommitSha: sha('8'), observedHeadSha: sha('8') }),
    }));

    const afterSecondDiscard = await publisher.discardDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-2',
      'req-disc-2',
    );
    expect(afterSecondDiscard.executions[0]!.outcome).toBe('succeeded');
    expect(afterSecondDiscard.executions[0]!.drafts.every((d) => d.status === 'discarded')).toBe(true);
    expect(attempts).toBe(2);

    // Discarding already-discarded draft with a different requestId rejects with JOB_DRAFT_ALREADY_RESOLVED
    await expect(
      publisher.discardDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-2', 'req-disc-3'),
    ).rejects.toMatchObject({ code: 'JOB_DRAFT_ALREADY_RESOLVED' });
  });

  it('rejects drifted/unavailable/needs_recovery/null branch, non-GitHub connection, and missing resources', async () => {
    const { publisher, setBranch, sync } = setup([makeDraft('draft-1')]);

    await expect(
      publisher.publishDraft(requester, 'missing', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'r1'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      publisher.publishDraft(requester, 'c2', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'r2'),
    ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

    await expect(
      publisher.publishDraft(requester, 'c1', 'missing-job', 'sched-20261210T0730Z', 'draft-1', 'r-nojob'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T9999Z', 'draft-1', 'r-norun'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      publisher.discardDraft(requester, 'c1', 'missing-job', 'sched-20261210T0730Z', 'draft-1', 'r-disc-nojob'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      publisher.discardDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T9999Z', 'draft-1', 'r-disc-norun'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      publisher.discardDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-99', 'r-disc-nodraft'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    setBranch(makeBranch('c1', { state: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED' }));
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'r3'),
    ).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
    await expect(
      publisher.discardDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'r4'),
    ).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });

    setBranch(makeBranch('c1', { state: 'needs_recovery', reasonCode: 'BRANCH_DELETED' }));
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'r5'),
    ).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' });

    setBranch(makeBranch('c1', { state: 'unavailable', reasonCode: 'MISSING_WRITE_PERMISSION' }));
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'r6'),
    ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

    sync.syncConnection = vi.fn(async () => ({ synced: false, branch: null }));
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'r7'),
    ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });

  it('handles pending/failed effect replays, double CAS conflict, non-CAS commit failure, already-applied CAS sync, and discard REQUEST_ID_REUSED', async () => {
    const { publisher, store, runDoc, artifacts, sync } = setup([makeDraft('draft-1'), makeDraft('draft-2')]);

    // Pending effect replay throws ISSUE_UPDATE_PENDING
    const fp1 = jobDraftPublishFingerprint({
      connectionId: 'c1',
      jobId: 'nightly-ci',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
    });
    const pending = store.beginDraftPublish({
      userId: requester.id,
      connectionId: 'c1',
      jobId: 'nightly-ci',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
      requestId: 'req-inflight',
      fingerprint: fp1,
    });
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-inflight'),
    ).rejects.toMatchObject({ code: 'ISSUE_UPDATE_PENDING' });

    // Failed effect replay with same requestId throws stored code
    store.failDraftPublish(pending.id, 'ACCESS_DENIED');
    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-inflight'),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });

    // Discard REQUEST_ID_REUSED when reusing same requestId for different draft
    await publisher.discardDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-disc-reuse');
    await expect(
      publisher.discardDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-2', 'req-disc-reuse'),
    ).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });

    // Non-CAS error from commitArtifacts propagates, and retrying same discard requestId after failure succeeds
    artifacts.commitArtifacts.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    await expect(
      publisher.discardDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-2', 'req-disc-err'),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    // Double CAS conflict throws JOB_CHANGED (reusing failed req-disc-err clears and retries)
    artifacts.commitArtifacts.mockRejectedValue(new ArtifactStaleHeadError('c1', sha('1'), sha('9')));
    await expect(
      publisher.discardDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-2', 'req-disc-err'),
    ).rejects.toMatchObject({ code: 'JOB_CHANGED' });

    // Non-ApiFailure error from createIssue marks ledger uncertain with PROVIDER_ERROR
    const { publisher: errPub, createIssue: errCreateIssue } = setup([makeDraft('draft-1')]);
    errCreateIssue.mockRejectedValueOnce(new Error('socket hang up'));
    await expect(
      errPub.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-net-err'),
    ).rejects.toThrow('socket hang up');
    await expect(
      errPub.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-net-err'),
    ).rejects.toMatchObject({ code: 'ISSUE_UPDATE_UNCERTAIN' });

    // Publish CAS retry where forced sync shows draft already published with same issueNumber -> returns JobDto without second commit
    artifacts.commitArtifacts.mockReset();
    artifacts.commitArtifacts.mockRejectedValueOnce(new ArtifactStaleHeadError('c1', sha('1'), sha('9')));
    sync.syncConnection = vi.fn(async (_req, _connId, options) => {
      if (options?.force) {
        const syncedRun: JobRunYamlDocument = {
          ...runDoc,
          outcome: 'succeeded',
          drafts: [
            { ...runDoc.drafts[0]!, status: 'discarded' },
            {
              ...runDoc.drafts[1]!,
              status: 'published',
              publishedAt: '2026-12-10T14:30:00.000Z',
              publishedNumber: 301,
              publishedUrl: 'https://github.com/org/repo-one/issues/301',
            },
          ],
        };
        store.upsertJobRun('c1', gitBlobSha(serializeJobRunYaml(syncedRun)), syncedRun);
      }
      return { synced: Boolean(options?.force), branch: makeBranch('c1') };
    });

    const syncedResult = await publisher.publishDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-2',
      'req-pub-already-synced',
    );
    expect(syncedResult.executions[0]!.drafts[1]?.publishedNumber).toBe(301);
    expect(artifacts.commitArtifacts).toHaveBeenCalledTimes(1);
  });

  it('replays publishDraft after clock advancement with byte-identical YAML and preserved publishedAt against real ArtifactEffectStore', async () => {
    const db = makeDb();
    openDbs.push(db);
    let currentNow = fixedNow;
    const store = createJobStore(db, () => currentNow);
    const effects = createArtifactEffectStore(db, () => currentNow);
    seedJobWithRun(store, [makeDraft('draft-1')]);

    let currentBranch: ArtifactBranchStatus = makeBranch('c1');
    const capturedBytes: Buffer[] = [];
    let crashFirstCommit = true;

    const artifacts = {
      getBranchStatus: vi.fn(() => currentBranch),
      commitArtifacts: vi.fn(async (req, connId, input: CommitArtifactsInput) => {
        const file = input.files[0]!;
        capturedBytes.push(Buffer.from(file.bytes));
        const contentDigest = createHash('sha256').update(file.bytes).digest('hex');
        let effect;
        try {
          effect = effects.reserve({
            userId: req.id,
            connectionId: connId,
            scopeId: input.scopeId,
            namespace: input.namespace,
            operation: 'put_artifact',
            requestId: input.requestId,
            branchName: 'software-factory-artifacts-alice',
            repositoryPath: file.repositoryPath,
            displayName: file.displayName,
            mimeType: file.mimeType,
            sizeBytes: file.bytes.length,
            contentDigest,
            host: 'github.com',
          });
        } catch (error) {
          if (error instanceof ArtifactRequestIdReuseError) {
            throw new ApiFailure('REQUEST_ID_REUSED', undefined, undefined, error.effectId);
          }
          throw error;
        }
        if (crashFirstCommit) {
          crashFirstCommit = false;
          // Simulate remote commit confirmed in artifact_effects before crash prevented local projection update
          effects.begin(effect.id, 'software-factory-artifacts-alice');
          effects.confirm(effect.id, {
            kind: 'path_confirmed',
            providerRef: 'software-factory-artifacts-alice',
            path: file.repositoryPath,
            blobSha: gitBlobSha(file.bytes),
            commitSha: sha('2'),
            observedAt: currentNow,
          });
          throw new Error('simulated crash before local projection update');
        }
        expect(effect.state).toBe('confirmed');
        currentBranch = makeBranch('c1', { lastFactoryCommitSha: effect.commitSha!, observedHeadSha: effect.commitSha! });
        return makeCommitSuccess(effect.commitSha!, input);
      }),
    };

    const sync: Pick<JobSyncService, 'syncConnection'> = {
      syncConnection: vi.fn(async () => ({ synced: false, branch: currentBranch })),
    };

    const createIssue = vi.fn(async () => ({
      number: 501,
      url: 'https://github.com/org/repo-one/issues/501',
    }));

    const publisher = createJobDraftPublisher({
      artifacts,
      store,
      sync,
      getConnection: (_req, id) => connections.find((c) => c.id === id),
      createIssue,
      now: () => currentNow,
    });

    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-clock-replay'),
    ).rejects.toThrow('simulated crash before local projection update');
    expect(createIssue).toHaveBeenCalledTimes(1);

    // Advance clock by 15 minutes before replaying with the same requestId
    currentNow += 15 * 60_000;

    const replayed = await publisher.publishDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-1',
      'req-clock-replay',
    );

    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(capturedBytes).toHaveLength(2);
    expect(capturedBytes[1]!.equals(capturedBytes[0]!)).toBe(true);
    expect(parseJobRunYaml(capturedBytes[1]!).drafts[0]?.publishedAt).toBe(new Date(fixedNow).toISOString());
    expect(replayed.executions[0]!.outcome).toBe('succeeded');
    expect(replayed.executions[0]!.drafts[0]).toMatchObject({
      status: 'published',
      publishedAt: new Date(fixedNow).toISOString(),
      publishedNumber: 501,
      publishedUrl: 'https://github.com/org/repo-one/issues/501',
    });
  });

  it('recovers on replay after a prior failed commitArtifacts without creating a second GitHub issue', async () => {
    const db = makeDb();
    openDbs.push(db);
    let currentNow = fixedNow;
    const store = createJobStore(db, () => currentNow);
    const effects = createArtifactEffectStore(db, () => currentNow);
    seedJobWithRun(store, [makeDraft('draft-1')]);

    let currentBranch: ArtifactBranchStatus = makeBranch('c1');
    const seenRequestIds: string[] = [];
    let failFirstCommit = true;

    const artifacts = {
      getBranchStatus: vi.fn(() => currentBranch),
      commitArtifacts: vi.fn(async (req, connId, input: CommitArtifactsInput) => {
        seenRequestIds.push(input.requestId);
        const file = input.files[0]!;
        const contentDigest = createHash('sha256').update(file.bytes).digest('hex');
        const effect = effects.reserve({
          userId: req.id,
          connectionId: connId,
          scopeId: input.scopeId,
          namespace: input.namespace,
          operation: 'put_artifact',
          requestId: input.requestId,
          branchName: 'software-factory-artifacts-alice',
          repositoryPath: file.repositoryPath,
          displayName: file.displayName,
          mimeType: file.mimeType,
          sizeBytes: file.bytes.length,
          contentDigest,
          host: 'github.com',
        });

        if (effect.state === 'failed') {
          throw new ApiFailure('ATTACHMENT_CONFLICT', undefined, undefined, effect.id);
        }

        if (failFirstCommit) {
          failFirstCommit = false;
          effects.begin(effect.id, 'software-factory-artifacts-alice');
          effects.fail(effect.id, {
            kind: 'path_absent',
            providerRef: 'software-factory-artifacts-alice',
            path: file.repositoryPath,
            blobSha: null,
            commitSha: null,
            observedAt: currentNow,
          });
          throw new ApiFailure('ATTACHMENT_CONFLICT', undefined, undefined, effect.id);
        }

        effects.begin(effect.id, 'software-factory-artifacts-alice');
        effects.confirm(effect.id, {
          kind: 'path_confirmed',
          providerRef: 'software-factory-artifacts-alice',
          path: file.repositoryPath,
          blobSha: gitBlobSha(file.bytes),
          commitSha: sha('3'),
          observedAt: currentNow,
        });
        currentBranch = makeBranch('c1', { lastFactoryCommitSha: sha('3'), observedHeadSha: sha('3') });
        return makeCommitSuccess(sha('3'), input);
      }),
    };

    const sync: Pick<JobSyncService, 'syncConnection'> = {
      syncConnection: vi.fn(async () => ({ synced: false, branch: currentBranch })),
    };

    const createIssue = vi.fn(async () => ({
      number: 502,
      url: 'https://github.com/org/repo-one/issues/502',
    }));

    const publisher = createJobDraftPublisher({
      artifacts,
      store,
      sync,
      getConnection: (_req, id) => connections.find((c) => c.id === id),
      createIssue,
      now: () => currentNow,
    });

    await expect(
      publisher.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-failed-commit'),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
    expect(createIssue).toHaveBeenCalledTimes(1);

    currentNow += 5 * 60_000;

    const recovered = await publisher.publishDraft(
      requester,
      'c1',
      'nightly-ci',
      'sched-20261210T0730Z',
      'draft-1',
      'req-failed-commit',
    );
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(seenRequestIds).toEqual([
      'req-failed-commit',
      'req-failed-commit',
      'req-failed-commit-replay-1',
    ]);
    expect(recovered.executions[0]!.outcome).toBe('succeeded');
    expect(recovered.executions[0]!.drafts[0]).toMatchObject({
      status: 'published',
      publishedAt: new Date(fixedNow).toISOString(),
      publishedNumber: 502,
      publishedUrl: 'https://github.com/org/repo-one/issues/502',
    });

    // Bounded retries: persistent ATTACHMENT_CONFLICT on replay propagates instead of looping forever
    const { publisher: stuckPub, store: stuckStore, artifacts: stuckArtifacts } = setup([makeDraft('draft-1')]);
    const fp = jobDraftPublishFingerprint({
      connectionId: 'c1',
      jobId: 'nightly-ci',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
    });
    const stuckStart = stuckStore.beginDraftPublish({
      userId: requester.id,
      connectionId: 'c1',
      jobId: 'nightly-ci',
      runKey: 'sched-20261210T0730Z',
      draftId: 'draft-1',
      requestId: 'req-always-conflict',
      fingerprint: fp,
    });
    stuckStore.confirmDraftPublish(stuckStart.id, 503, 'https://github.com/org/repo-one/issues/503');
    stuckArtifacts.commitArtifacts
      .mockRejectedValueOnce(new ApiFailure('REQUEST_ID_REUSED'))
      .mockRejectedValue(new ApiFailure('ATTACHMENT_CONFLICT'));
    await expect(
      stuckPub.publishDraft(requester, 'c1', 'nightly-ci', 'sched-20261210T0730Z', 'draft-1', 'req-always-conflict'),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
    expect(stuckArtifacts.commitArtifacts).toHaveBeenCalledTimes(5);
  });
});
