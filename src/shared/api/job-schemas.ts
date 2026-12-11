import Type, { type Static, type TSchema } from 'typebox';
import {
  ARTIFACT_BRANCH_PREFIX,
  ARTIFACT_OWNER_ALIAS_PATTERN,
  artifactBranchReasons,
  artifactBranchStates,
} from '../artifacts.js';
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
} from '../jobs-schema.js';
import { opaqueIdSegment } from './opaque-id.js';

const strictObject = <P extends Record<string, TSchema>>(properties: P) =>
  Type.Object(properties, { additionalProperties: false });
const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const names = <const T extends readonly string[]>(...values: T) => Type.Enum(values);

const id = Type.String({ pattern: `^${opaqueIdSegment}$` });
const nonempty = Type.String({ minLength: 1 });
const at = Type.String({
  format: 'date-time',
  pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z$',
});
const count = Type.Integer({ minimum: 0 });
const reasonCode = Type.String({ pattern: '^[A-Z][A-Z0-9_]*$', maxLength: 80 });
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

export const JobInstructionVersionDto = strictObject({
  version: Type.Integer({ minimum: 1 }),
  savedAt: at,
  note: Type.String({ maxLength: 500 }),
  contractSnapshot: JobContractSchema,
  instructions: Type.String(),
});
export type JobInstructionVersionDto = Static<typeof JobInstructionVersionDto>;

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

export const JobScheduleProblemDto = strictObject({
  code: reasonCode,
  at,
});
export type JobScheduleProblemDto = Static<typeof JobScheduleProblemDto>;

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
});
export type JobRepositoryStatusDto = Static<typeof JobRepositoryStatusDto>;

export const JobsListResponse = strictObject({
  items: Type.Array(JobDto),
  repositories: Type.Array(JobRepositoryStatusDto),
});
export type JobsListResponse = Static<typeof JobsListResponse>;

export const JobsSyncRequest = strictObject({
  connectionId: Type.Optional(id),
});
export type JobsSyncRequest = Static<typeof JobsSyncRequest>;

export const JobsSyncResponse = strictObject({
  items: Type.Array(JobDto),
  repositories: Type.Array(JobRepositoryStatusDto),
  syncedCount: count,
});
export type JobsSyncResponse = Static<typeof JobsSyncResponse>;

export const CreateJobRequest = strictObject({
  requestId: id,
  name: noControlString(128, 1),
  description: Type.String({ maxLength: 2000 }),
  contract: JobContractSchema,
  instructions: Type.String({ minLength: 1, maxLength: JOB_INSTRUCTIONS_MAX_BYTES }),
  versionNote: Type.Optional(Type.String({ maxLength: 500 })),
});
export type CreateJobRequest = Static<typeof CreateJobRequest>;

export const UpdateJobContractRequest = strictObject({
  requestId: id,
  expectedUpdatedAt: at,
  contract: JobContractSchema,
});
export type UpdateJobContractRequest = Static<typeof UpdateJobContractRequest>;

export const SaveJobVersionRequest = strictObject({
  requestId: id,
  expectedVersion: Type.Integer({ minimum: 1 }),
  note: Type.String({ maxLength: 500 }),
  instructions: Type.String({ minLength: 1, maxLength: JOB_INSTRUCTIONS_MAX_BYTES }),
});
export type SaveJobVersionRequest = Static<typeof SaveJobVersionRequest>;

export const SetJobStatusRequest = strictObject({
  requestId: id,
  expectedUpdatedAt: at,
  status: names('active', 'paused'),
});
export type SetJobStatusRequest = Static<typeof SetJobStatusRequest>;

export const DeleteJobRequest = strictObject({
  requestId: id,
  expectedUpdatedAt: at,
});
export type DeleteJobRequest = Static<typeof DeleteJobRequest>;

export const DeleteJobResponse = strictObject({
  deleted: Type.Literal(true),
});
export type DeleteJobResponse = Static<typeof DeleteJobResponse>;

export const TriggerJobRunRequest = strictObject({
  requestId: id,
});
export type TriggerJobRunRequest = Static<typeof TriggerJobRunRequest>;

export const ResolveJobDraftRequest = strictObject({
  requestId: id,
});
export type ResolveJobDraftRequest = Static<typeof ResolveJobDraftRequest>;

export const ArtifactBranchDriftQuery = strictObject({
  offset: Type.Optional(Type.String({ pattern: '^(?:0|[1-9][0-9]{0,5})$' })),
  limit: Type.Optional(Type.String({ pattern: '^(?:[1-9]|[1-4][0-9]|50)$' })),
});
export type ArtifactBranchDriftQuery = Static<typeof ArtifactBranchDriftQuery>;

export const ArtifactBranchDriftFileDto = strictObject({
  path: Type.String({ minLength: 1, maxLength: 512 }),
  status: names('added', 'modified', 'removed', 'renamed'),
  patch: nullable(Type.String({ maxLength: 65_536 })),
  valid: Type.Boolean(),
  validationError: nullable(Type.String({ maxLength: 1000 })),
});
export type ArtifactBranchDriftFileDto = Static<typeof ArtifactBranchDriftFileDto>;

export const ArtifactBranchDriftResponse = strictObject({
  baseSha: nullable(gitSha),
  headSha: nullable(gitSha),
  files: Type.Array(ArtifactBranchDriftFileDto, { maxItems: 50 }),
  valid: Type.Boolean(),
  totalFiles: count,
  offset: count,
  limit: Type.Integer({ minimum: 1, maximum: 50 }),
  hasMore: Type.Boolean(),
  truncated: Type.Boolean(),
  omittedCount: count,
});
export type ArtifactBranchDriftResponse = Static<typeof ArtifactBranchDriftResponse>;
