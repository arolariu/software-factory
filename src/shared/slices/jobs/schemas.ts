import Type, { type Static } from 'typebox';
import { opaqueIdSegment } from '../../core/opaque-id.js';
import {
  at,
  ByIdParams,
  id,
  names,
  nullable,
  reasonCodeSchema as reasonCode,
  strictObject,
} from '../../core/schemas.js';
import {
  ARTIFACT_BRANCH_PREFIX,
  ARTIFACT_OWNER_ALIAS_PATTERN,
  artifactBranchReasons,
  artifactBranchStates,
} from '../artifacts/manifest.js';
import {
  ArtifactBranchDriftFileDto,
  ArtifactBranchDriftQuery,
  ArtifactBranchDriftResponse,
} from '../artifacts/schemas.js';
import {
  JOB_INSTRUCTIONS_MAX_BYTES,
  JOB_MAX_DRAFTS_PER_RUN,
  JobContractSchema,
  jobIdPattern,
  jobOutputPolicies,
  jobReasoningEfforts,
  JobRunDraftSchema,
  JobRunExternalRefSchema,
  JobRunInputSnapshotSchema,
  jobRunOutcomes,
  JobRunOutputSchema,
  jobRuntimes,
  jobRunTriggers,
  runKeyPattern,
} from './yaml-schema.js';

const nonempty = Type.String({ minLength: 1 });
const count = Type.Integer({ minimum: 0 });
const gitSha = Type.String({ pattern: '^[0-9a-f]{40,64}$' });
const noControlString = (maxLength: number, minLength = 0) =>
  Type.String({ minLength, maxLength, pattern: '^[^\\u0000-\\u001f\\u007f]*$' });

const jobArtifactBranchStatus = Type.Union([
  strictObject({
    connectionId: id,
    branchName: Type.String({ pattern: `^${ARTIFACT_BRANCH_PREFIX}${ARTIFACT_OWNER_ALIAS_PATTERN}$` }),
    ownerAlias: Type.String({ pattern: `^${ARTIFACT_OWNER_ALIAS_PATTERN}$` }),
    state: names(...artifactBranchStates),
    reasonCode: nullable(names(...artifactBranchReasons)),
    rootCommitSha: nullable(gitSha),
    lastFactoryCommitSha: nullable(gitSha),
    observedHeadSha: nullable(gitSha),
    lastVerifiedAt: nullable(at),
  }),
  strictObject({
    connectionId: id,
    branchName: Type.Null(),
    ownerAlias: Type.Null(),
    state: Type.Literal('needs_recovery'),
    reasonCode: Type.Literal('OWNER_ALIAS_UNAVAILABLE'),
    rootCommitSha: Type.Null(),
    lastFactoryCommitSha: Type.Null(),
    observedHeadSha: Type.Null(),
    lastVerifiedAt: nullable(at),
  }),
]);

/** Route parameter schema for `/api/connections/:id/jobs/:jobId*` endpoints. */
export const ByJobParams = strictObject({
  ...ByIdParams.properties,
  jobId: Type.String({ pattern: jobIdPattern }),
});
export type ByJobParamsDto = Static<typeof ByJobParams>;

/** Route parameter schema for `/api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/*` endpoints. */
export const ByJobDraftParams = strictObject({
  ...ByJobParams.properties,
  runKey: Type.String({ pattern: runKeyPattern }),
  draftId: JobRunDraftSchema.properties.id,
});
export type ByJobDraftParamsDto = Static<typeof ByJobDraftParams>;

/** Wire DTO schema for a saved job instruction version. */
export const JobInstructionVersionDto = strictObject({
  version: Type.Integer({ minimum: 1 }),
  savedAt: at,
  note: Type.String({ maxLength: 500 }),
  contractSnapshot: JobContractSchema,
  instructions: Type.String(),
});
export type JobInstructionVersionDto = Static<typeof JobInstructionVersionDto>;

/** Wire DTO schema for a single scheduled or manual job execution. */
export const JobExecutionDto = strictObject({
  runKey: Type.String({ pattern: runKeyPattern }),
  number: Type.Integer({ minimum: 1 }),
  trigger: Type.Enum(jobRunTriggers),
  scheduledSlot: nullable(at),
  version: Type.Integer({ minimum: 1 }),
  claimedByInstanceId: Type.String({ pattern: `^${opaqueIdSegment}$` }),
  leaseExpiresAt: at,
  startedAt: at,
  finishedAt: nullable(at),
  durationSec: count,
  runtime: Type.Enum(jobRuntimes),
  model: noControlString(128, 0),
  reasoningEffort: Type.Enum(jobReasoningEfforts),
  outputPolicy: Type.Enum(jobOutputPolicies),
  credits: nullable(Type.Number({ minimum: 0 })),
  outcome: Type.Enum(jobRunOutcomes),
  summary: Type.String({ maxLength: 2000 }),
  errorDetail: nullable(Type.String({ maxLength: 4000 })),
  externalRef: nullable(JobRunExternalRefSchema),
  inputSnapshot: nullable(JobRunInputSnapshotSchema),
  output: nullable(JobRunOutputSchema),
  drafts: Type.Array(JobRunDraftSchema, { maxItems: JOB_MAX_DRAFTS_PER_RUN }),
});
export type JobExecutionDto = Static<typeof JobExecutionDto>;

/** Wire DTO schema for a skipped scheduled slot diagnostic recorded on a job. */
export const JobScheduleProblemDto = strictObject({
  code: reasonCode,
  at,
});
export type JobScheduleProblemDto = Static<typeof JobScheduleProblemDto>;

/** Wire DTO schema for a scheduled job returned by `/api/jobs*` and `/api/connections/:id/jobs*`. */
export const JobDto = strictObject({
  id: Type.String({ pattern: jobIdPattern }),
  connectionId: id,
  repositoryId: id,
  targetRepo: nonempty,
  name: noControlString(128, 1),
  description: Type.String({ maxLength: 2000 }),
  status: names('active', 'paused'),
  currentVersion: Type.Integer({ minimum: 1 }),
  createdAt: at,
  updatedAt: at,
  contract: JobContractSchema,
  versions: Type.Array(JobInstructionVersionDto),
  executions: Type.Array(JobExecutionDto),
  lastScheduleProblem: Type.Optional(nullable(JobScheduleProblemDto)),
});
export type JobDto = Static<typeof JobDto>;

/** Wire DTO schema for per-repository artifact-branch and job-projection sync status. */
export const JobRepositoryStatusDto = strictObject({
  connectionId: id,
  repositoryId: id,
  name: nonempty,
  provider: names('github', 'azure_devops'),
  host: nonempty,
  artifactBranch: nullable(jobArtifactBranchStatus),
  syncedHeadSha: nullable(gitSha),
  lastSyncedAt: nullable(at),
  syncErrorCode: nullable(reasonCode),
  creationCheck: Type.Optional(strictObject({
    requestId: id,
    status: names('retryable', 'unconfirmed', 'closed'),
  })),
});
export type JobRepositoryStatusDto = Static<typeof JobRepositoryStatusDto>;

/** Response schema for `GET /api/jobs`. */
export const JobsListResponse = strictObject({
  items: Type.Array(JobDto),
  repositories: Type.Array(JobRepositoryStatusDto),
});
export type JobsListResponse = Static<typeof JobsListResponse>;

/** Request body schema for `POST /api/jobs/sync`. */
export const JobsSyncRequest = strictObject({
  connectionId: Type.Optional(id),
  pendingCreates: Type.Optional(Type.Array(strictObject({
    connectionId: id,
    name: noControlString(128, 1),
    requestId: id,
  }))),
});
export type JobsSyncRequest = Static<typeof JobsSyncRequest>;

/** Response schema for `POST /api/jobs/sync`. */
export const JobsSyncResponse = strictObject({
  items: Type.Array(JobDto),
  repositories: Type.Array(JobRepositoryStatusDto),
  syncedCount: count,
});
export type JobsSyncResponse = Static<typeof JobsSyncResponse>;

/** Request body schema for `POST /api/connections/:id/jobs`. */
export const CreateJobRequest = strictObject({
  requestId: id,
  name: noControlString(128, 1),
  description: Type.String({ maxLength: 2000 }),
  contract: JobContractSchema,
  instructions: Type.String({ minLength: 1, maxLength: JOB_INSTRUCTIONS_MAX_BYTES }),
  versionNote: Type.Optional(Type.String({ maxLength: 500 })),
});
export type CreateJobRequest = Static<typeof CreateJobRequest>;

/** Request body schema for `PATCH /api/connections/:id/jobs/:jobId/contract`. */
export const UpdateJobContractRequest = strictObject({
  requestId: id,
  expectedUpdatedAt: at,
  contract: JobContractSchema,
});
export type UpdateJobContractRequest = Static<typeof UpdateJobContractRequest>;

/** Request body schema for `POST /api/connections/:id/jobs/:jobId/versions`. */
export const SaveJobVersionRequest = strictObject({
  requestId: id,
  expectedVersion: Type.Integer({ minimum: 1 }),
  note: Type.String({ maxLength: 500 }),
  instructions: Type.String({ minLength: 1, maxLength: JOB_INSTRUCTIONS_MAX_BYTES }),
});
export type SaveJobVersionRequest = Static<typeof SaveJobVersionRequest>;

/** Request body schema for `POST /api/connections/:id/jobs/:jobId/status`. */
export const SetJobStatusRequest = strictObject({
  requestId: id,
  expectedUpdatedAt: at,
  status: names('active', 'paused'),
});
export type SetJobStatusRequest = Static<typeof SetJobStatusRequest>;

/** Request body schema for `DELETE /api/connections/:id/jobs/:jobId`. */
export const DeleteJobRequest = strictObject({
  requestId: id,
  expectedUpdatedAt: at,
});
export type DeleteJobRequest = Static<typeof DeleteJobRequest>;

/** Response schema for `DELETE /api/connections/:id/jobs/:jobId`. */
export const DeleteJobResponse = strictObject({
  deleted: Type.Literal(true),
});
export type DeleteJobResponse = Static<typeof DeleteJobResponse>;

/** Request body schema for `POST /api/connections/:id/jobs/:jobId/run`. */
export const TriggerJobRunRequest = strictObject({
  requestId: id,
});
export type TriggerJobRunRequest = Static<typeof TriggerJobRunRequest>;

/** Request body schema for `POST .../drafts/:draftId/publish` and `POST .../drafts/:draftId/discard`. */
export const ResolveJobDraftRequest = strictObject({
  requestId: id,
});
export type ResolveJobDraftRequest = Static<typeof ResolveJobDraftRequest>;

/** Grouped TypeBox schema registry for the `jobs` vertical slice. */
export const JobSchemas = {
  job: JobDto,
  jobExecution: JobExecutionDto,
  jobRepositoryStatus: JobRepositoryStatusDto,
  jobsList: JobsListResponse,
  jobsSyncRequest: JobsSyncRequest,
  jobsSyncResponse: JobsSyncResponse,
  createJob: CreateJobRequest,
  updateJobContract: UpdateJobContractRequest,
  saveJobVersion: SaveJobVersionRequest,
  setJobStatus: SetJobStatusRequest,
  deleteJob: DeleteJobRequest,
  deleteJobResponse: DeleteJobResponse,
  triggerJobRun: TriggerJobRunRequest,
  resolveJobDraft: ResolveJobDraftRequest,
} as const;

export {
  ArtifactBranchDriftFileDto,
  ArtifactBranchDriftQuery,
  ArtifactBranchDriftResponse,
};
