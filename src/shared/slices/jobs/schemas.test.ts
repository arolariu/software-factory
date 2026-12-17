import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  ArtifactBranchDriftQuery,
  ArtifactBranchDriftResponse,
  ByJobDraftParams,
  ByJobParams,
  CreateJobRequest,
  DeleteJobRequest,
  JobDto,
  JobExecutionDto,
  JobRepositoryStatusDto,
  JobSchemas,
  JobsListResponse,
  JobsSyncRequest,
  JobsSyncResponse,
  ResolveJobDraftRequest,
  SaveJobVersionRequest,
  SetJobStatusRequest,
  TriggerJobRunRequest,
  UpdateJobContractRequest,
} from './schemas.js';

const validContract = {
  cron: '30 7 * * 1-5',
  timezone: 'UTC',
  targetBranch: 'main',
  model: 'claude-sonnet-4.5',
  reasoningEffort: 'medium' as const,
  runtime: 'factory_managed' as const,
  skills: [] as string[],
  mcpServers: [] as string[],
  outputPolicy: 'draft_issues' as const,
};

const validExecution = {
  runKey: 'sched-20261210T0730Z',
  number: 1,
  trigger: 'schedule' as const,
  scheduledSlot: '2026-12-10T07:30:00.000Z',
  version: 1,
  claimedByInstanceId: 'inst-7f4c9a12',
  leaseExpiresAt: '2026-12-10T08:15:00.000Z',
  startedAt: '2026-12-10T07:30:04.000Z',
  finishedAt: '2026-12-10T07:31:22.000Z',
  durationSec: 78,
  runtime: 'factory_managed' as const,
  model: 'claude-sonnet-4.5',
  reasoningEffort: 'medium' as const,
  outputPolicy: 'draft_issues' as const,
  credits: 1.4,
  outcome: 'needs_decision' as const,
  summary: 'Staged 1 draft issue.',
  errorDetail: null,
  externalRef: null,
  inputSnapshot: {
    targetBranch: 'main',
    instructionsDigest: 'e3b0c44298fc1c14',
    contextSummary: '4 failed workflow runs',
    contextDigest: '9b1a7c44298fc1c1',
  },
  output: {
    reportMarkdown: '## Findings\n\nFlaky test.',
    truncated: false,
  },
  drafts: [
    {
      id: 'draft-1',
      kind: 'issue' as const,
      title: 'Fix flaky auth test',
      summary: 'Intermittent timeout.',
      body: 'Details',
      labels: ['bug'],
      status: 'pending' as const,
      publishedAt: null,
      publishedUrl: null,
      publishedNumber: null,
    },
  ],
};

const validJob = {
  id: 'nightly-ci-triage',
  connectionId: 'conn-1',
  repositoryId: 'repo-1',
  targetRepo: 'org/repo',
  name: 'nightly-ci-triage',
  description: 'Triage nightly CI failures.',
  status: 'active' as const,
  currentVersion: 1,
  createdAt: '2026-12-10T08:00:00.000Z',
  updatedAt: '2026-12-10T08:00:00.000Z',
  contract: validContract,
  versions: [
    {
      version: 1,
      savedAt: '2026-12-10T08:00:00.000Z',
      note: 'Initial version',
      contractSnapshot: validContract,
      instructions: '# Nightly CI Triage',
    },
  ],
  executions: [validExecution],
};

const validRepoStatus = {
  connectionId: 'conn-1',
  repositoryId: 'repo-1',
  name: 'org/repo',
  provider: 'github' as const,
  host: 'github.com',
  artifactBranch: {
    connectionId: 'conn-1',
    branchName: 'software-factory-artifacts-owner',
    ownerAlias: 'owner',
    state: 'ready' as const,
    reasonCode: null,
    rootCommitSha: 'a'.repeat(40),
    lastFactoryCommitSha: 'b'.repeat(40),
    observedHeadSha: 'b'.repeat(40),
    lastVerifiedAt: '2026-12-10T08:00:00.000Z',
  },
  syncedHeadSha: 'b'.repeat(40),
  lastSyncedAt: '2026-12-10T08:00:00.000Z',
  syncErrorCode: null,
};

describe('jobs slice wire DTO TypeBox schemas', () => {
  it('validates read DTOs, route params, and rejects unknown properties', () => {
    expect(Value.Check(ByJobParams, { id: 'conn-1', jobId: 'nightly-ci-triage' })).toBe(true);
    expect(Value.Check(ByJobParams, { id: 'conn-1', jobId: 'Invalid_Slug' })).toBe(false);
    expect(
      Value.Check(ByJobDraftParams, {
        id: 'conn-1',
        jobId: 'nightly-ci-triage',
        runKey: 'sched-20261210T0730Z',
        draftId: 'draft-1',
      }),
    ).toBe(true);

    expect(Value.Check(JobExecutionDto, validExecution)).toBe(true);
    expect(Value.Check(JobExecutionDto, { ...validExecution, extra: true })).toBe(false);

    expect(Value.Check(JobDto, validJob)).toBe(true);
    expect(Value.Check(JobDto, { ...validJob, status: 'deleted' })).toBe(false);
    expect(Value.Check(JobDto, { ...validJob, extra: true })).toBe(false);

    expect(Value.Check(JobRepositoryStatusDto, validRepoStatus)).toBe(true);
    expect(Value.Check(JobRepositoryStatusDto, { ...validRepoStatus, artifactBranch: null })).toBe(true);
    expect(Value.Check(JobRepositoryStatusDto, { ...validRepoStatus, extra: true })).toBe(false);

    const listResp = { items: [validJob], repositories: [validRepoStatus] };
    expect(Value.Check(JobsListResponse, listResp)).toBe(true);
    expect(Value.Check(JobsListResponse, { ...listResp, extra: 1 })).toBe(false);

    expect(Value.Check(JobsSyncRequest, {})).toBe(true);
    expect(Value.Check(JobsSyncRequest, { connectionId: 'conn-1' })).toBe(true);
    expect(Value.Check(JobsSyncRequest, { connectionId: 'conn-1', extra: true })).toBe(false);

    expect(Value.Check(JobsSyncResponse, { ...listResp, syncedCount: 1 })).toBe(true);
    expect(Value.Check(JobsSyncResponse, { ...listResp, syncedCount: -1 })).toBe(false);
  });

  it('validates mutation requests with required requestId and additionalProperties: false', () => {
    const createReq = {
      requestId: 'req-1',
      name: 'nightly-ci-triage',
      description: 'Triage CI',
      contract: validContract,
      instructions: '# Instructions',
      versionNote: 'Initial',
    };
    expect(Value.Check(CreateJobRequest, createReq)).toBe(true);
    expect(Value.Check(CreateJobRequest, { ...createReq, requestId: undefined })).toBe(false);
    expect(Value.Check(CreateJobRequest, { ...createReq, extra: 1 })).toBe(false);

    const updateReq = {
      requestId: 'req-2',
      expectedUpdatedAt: '2026-12-10T08:00:00.000Z',
      contract: validContract,
    };
    expect(Value.Check(UpdateJobContractRequest, updateReq)).toBe(true);
    expect(Value.Check(UpdateJobContractRequest, { ...updateReq, requestId: undefined })).toBe(false);
    expect(Value.Check(UpdateJobContractRequest, { ...updateReq, extra: 1 })).toBe(false);

    const saveVersionReq = {
      requestId: 'req-3',
      expectedVersion: 1,
      note: 'Updated prompt',
      instructions: '# v2',
    };
    expect(Value.Check(SaveJobVersionRequest, saveVersionReq)).toBe(true);
    expect(Value.Check(SaveJobVersionRequest, { ...saveVersionReq, expectedVersion: 0 })).toBe(false);
    expect(Value.Check(SaveJobVersionRequest, { ...saveVersionReq, requestId: undefined })).toBe(false);
    expect(Value.Check(SaveJobVersionRequest, { ...saveVersionReq, extra: 1 })).toBe(false);

    const statusReq = {
      requestId: 'req-4',
      expectedUpdatedAt: '2026-12-10T08:00:00.000Z',
      status: 'paused',
    };
    expect(Value.Check(SetJobStatusRequest, statusReq)).toBe(true);
    expect(Value.Check(SetJobStatusRequest, { ...statusReq, status: 'deleted' })).toBe(false);
    expect(Value.Check(SetJobStatusRequest, { ...statusReq, requestId: undefined })).toBe(false);
    expect(Value.Check(SetJobStatusRequest, { ...statusReq, extra: 1 })).toBe(false);

    const deleteReq = {
      requestId: 'req-5',
      expectedUpdatedAt: '2026-12-10T08:00:00.000Z',
    };
    expect(Value.Check(DeleteJobRequest, deleteReq)).toBe(true);
    expect(Value.Check(DeleteJobRequest, { ...deleteReq, requestId: undefined })).toBe(false);
    expect(Value.Check(DeleteJobRequest, { ...deleteReq, extra: 1 })).toBe(false);

    expect(Value.Check(TriggerJobRunRequest, { requestId: 'req-6' })).toBe(true);
    expect(Value.Check(TriggerJobRunRequest, {})).toBe(false);
    expect(Value.Check(TriggerJobRunRequest, { requestId: 'req-6', extra: true })).toBe(false);

    expect(Value.Check(ResolveJobDraftRequest, { requestId: 'req-7' })).toBe(true);
    expect(Value.Check(ResolveJobDraftRequest, {})).toBe(false);
    expect(Value.Check(ResolveJobDraftRequest, { requestId: 'req-7', extra: true })).toBe(false);
  });

  it('validates ArtifactBranchDriftResponse, ArtifactBranchDriftQuery, and JobSchemas registry', () => {
    const drift = {
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      files: [
        {
          path: 'jobs/nightly-ci-triage/job.yaml',
          status: 'modified',
          patch: '@@ -1,1 +1,1 @@\n-status: active\n+status: paused',
          valid: true,
          validationError: null,
        },
        {
          path: 'jobs/nightly-ci-triage/versions/v2.yaml',
          status: 'added',
          patch: null,
          valid: false,
          validationError: 'Invalid cron expression.',
        },
      ],
      valid: false,
      totalFiles: 52,
      offset: 0,
      limit: 50,
      hasMore: true,
      truncated: true,
      omittedCount: 50,
    };
    expect(Value.Check(ArtifactBranchDriftResponse, drift)).toBe(true);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, extra: true })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, limit: 0 })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, limit: 51 })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, offset: -1 })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, totalFiles: -1 })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftResponse, { ...drift, omittedCount: -1 })).toBe(false);
    expect(Value.Check(JobSchemas.jobsList, { items: [validJob], repositories: [validRepoStatus] })).toBe(true);

    expect(Value.Check(ArtifactBranchDriftQuery, {})).toBe(true);
    expect(Value.Check(ArtifactBranchDriftQuery, { offset: '0', limit: '50' })).toBe(true);
    expect(Value.Check(ArtifactBranchDriftQuery, { offset: '50', limit: '1' })).toBe(true);
    expect(Value.Check(ArtifactBranchDriftQuery, { offset: '-1' })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftQuery, { offset: '01' })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftQuery, { limit: '0' })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftQuery, { limit: '51' })).toBe(false);
    expect(Value.Check(ArtifactBranchDriftQuery, { extra: '1' })).toBe(false);
  });
});
