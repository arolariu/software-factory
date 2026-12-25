import type { Requester } from '../../../shared/core/types.js';
import type { ArtifactBranchStatus } from '../../../shared/slices/artifacts/schemas.js';
import type {
  ExecutionOutcome,
  JobRuntime,
  JobStatus,
  OutputPolicy,
  ReasoningEffort,
} from '../../../shared/slices/jobs/constants.js';
import type {
  CreateJobRequest,
  DeleteJobRequest,
  JobDto,
  JobExecutionDto,
  JobScheduleProblemDto,
  SaveJobVersionRequest,
  SetJobStatusRequest,
  TriggerJobRunRequest,
  UpdateJobContractRequest,
} from '../../../shared/slices/jobs/schemas.js';
import type {
  JobArtifactDocument,
  JobContractDocument,
  JobRunDraft,
  JobRunExternalRef,
  JobRunInputSnapshot,
  JobRunOutput,
  JobRunYamlDocument,
  JobVersionYamlDocument,
  JobYamlDocument,
} from '../../../shared/slices/jobs/yaml-schema.js';
import type { DenyPermission } from '../../core/copilot/generation.js';
import type { Runtime, RuntimeFactory } from '../../core/copilot/runtime.js';
import type { ApiFailure } from '../../core/http/problems.js';
import type { ArtifactGitHubService } from '../artifacts/module.js';
import type {
  RepositoryAccess,
  RepositoryDocumentationEntry,
} from '../repositories/types.js';

/** Trigger source (`schedule` or `manual`) on a `runs/<runKey>.yaml` document. */
export type JobTrigger = JobRunYamlDocument['trigger'];

/** Per-connection artifact-branch projection sync cursor stored in `job_branch_sync`. */
export interface JobBranchSyncRecord {
  connectionId: string;
  userId: string;
  syncedHeadSha: string | null;
  lastSyncedAt: number | null;
  syncErrorCode: string | null;
}

/** Hydrated instruction version row from `job_versions`. */
export interface HydratedJobVersion {
  connectionId: string;
  jobId: string;
  version: number;
  blobSha: string;
  savedAt: string;
  note: string;
  contractSnapshot: JobContractDocument;
  instructions: string;
}

/** Hydrated job execution row from `job_runs`. */
export interface HydratedJobRun {
  connectionId: string;
  jobId: string;
  runKey: string;
  blobSha: string;
  runNumber: number;
  trigger: JobTrigger;
  scheduledSlot: string | null;
  version: number;
  claimedByInstanceId: string;
  leaseExpiresAt: string;
  startedAt: string;
  finishedAt: string | null;
  durationSec: number;
  runtime: JobRuntime;
  model: string;
  reasoningEffort: ReasoningEffort;
  outputPolicy: OutputPolicy;
  credits: number | null;
  outcome: ExecutionOutcome;
  summary: string;
  errorDetail: string | null;
  externalRef: JobRunExternalRef | null;
  inputSnapshot: JobRunInputSnapshot | null;
  output: JobRunOutput | null;
  drafts: JobRunDraft[];
}

/** Hydrated job record combining `job_records`, `job_versions`, and recent/pending `job_runs`. */
export interface HydratedJobRecord {
  connectionId: string;
  userId: string;
  jobId: string;
  blobSha: string;
  name: string;
  description: string;
  status: JobStatus;
  currentVersion: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  contract: JobContractDocument;
  versions: HydratedJobVersion[];
  runs: HydratedJobRun[];
  lastScheduleProblem: JobScheduleProblemDto | null;
}

/** Unflushed local execution completion persisted in `job_pending_completions`. */
interface JobPendingCompletion {
  connectionId: string;
  userId: string;
  jobId: string;
  runKey: string;
  runDoc: JobRunYamlDocument;
  attempts: number;
  createdAt: number;
  updatedAt: number;
}

/** Input payload for persisting a completed `factory_managed` run before committing to GitHub. */
interface SavePendingCompletionInput {
  connectionId: string;
  userId: string;
  jobId: string;
  runKey: string;
  runDoc: JobRunYamlDocument;
}

/** Full connection projection snapshot applied atomically by `replaceConnectionProjection`. */
export interface JobConnectionProjectionSnapshot {
  jobs: readonly { blobSha: string; doc: JobYamlDocument }[];
  versions: readonly { blobSha: string; doc: JobVersionYamlDocument }[];
  runs: readonly { blobSha: string; doc: JobRunYamlDocument }[];
  keepPaths?: Iterable<string>;
  syncedAt?: number | null;
  syncErrorCode?: string | null;
  expectedGeneration?: number;
}

/** Counts of stale SQLite projection rows removed by `pruneMissingPaths`. */
export interface PruneMissingPathsResult {
  jobsDeleted: number;
  versionsDeleted: number;
  runsDeleted: number;
}

/** Input parameters for reserving a draft-publication effect row. */
export interface BeginDraftPublishInput {
  userId: string;
  connectionId: string;
  jobId: string;
  runKey: string;
  draftId: string;
  requestId: string;
  fingerprint: string;
  retryFailedRequest?: boolean;
}

/** Input parameters for reserving a `github_managed` tracking-issue launch effect row. */
export interface BeginGitHubLaunchInput {
  userId: string;
  connectionId: string;
  jobId: string;
  runKey: string;
}

/** Discriminated state returned when reserving an external GitHub effect in `JobStore`. */
export type StartedJobEffect =
  | { state: 'perform'; id: string }
  | { state: 'confirmed'; id: string; issueNumber: number; issueUrl: string; confirmedAt: number }
  | { state: 'failed'; id: string; code: ApiFailure['code'] }
  | { state: 'uncertain'; id: string; code: ApiFailure['code'] | null }
  | { state: 'pending'; id: string };

/** Discriminated state returned by `beginDraftPublish`. */
export type StartedDraftPublish =
  | { state: 'perform'; id: string }
  | (Exclude<StartedJobEffect, { state: 'perform' }> & { matchedBy: 'request' | 'target' });

/** Counts of in-flight effect rows transitioned to `uncertain` on startup recovery. */
export interface RecoverInterruptedJobsResult {
  draftPublishUncertain: number;
  githubLaunchUncertain: number;
}

/** SQLite persistence port owning all `job_*` tables (`ADR 0021`). */
export interface JobStore {
  instanceId(): string;
  projectionGeneration(connectionId: string): number;
  getBranchSync(connectionId: string): JobBranchSyncRecord | undefined;
  listBranchSyncsForUser(userId: string): JobBranchSyncRecord[];
  setBranchSync(input: JobBranchSyncRecord): JobBranchSyncRecord;
  listCachedBlobShas(connectionId: string): Map<string, string>;
  listCachedDocuments(connectionId: string): Map<string, JobArtifactDocument>;
  replaceConnectionProjection(
    connectionId: string,
    userId: string,
    headSha: string | null,
    snapshot: JobConnectionProjectionSnapshot,
  ): { applied: boolean };
  upsertJobRecord(connectionId: string, userId: string, blobSha: string, doc: JobYamlDocument): void;
  upsertJobVersion(connectionId: string, blobSha: string, doc: JobVersionYamlDocument): void;
  upsertJobRun(connectionId: string, blobSha: string, doc: JobRunYamlDocument): void;
  pruneMissingPaths(connectionId: string, keep: Iterable<string>): PruneMissingPathsResult;
  listJobsForUser(userId: string): HydratedJobRecord[];
  getJob(userId: string, connectionId: string, jobId: string): HydratedJobRecord | undefined;
  getJobIncludingDeleted(userId: string, connectionId: string, jobId: string): HydratedJobRecord | undefined;
  getJobRun(connectionId: string, jobId: string, runKey: string): HydratedJobRun | undefined;
  hasJobSlug(connectionId: string, jobId: string): boolean;
  listActiveJobsForUser(userId: string): HydratedJobRecord[];
  listRunningRuns(userId?: string): HydratedJobRun[];
  recordScheduleProblem(connectionId: string, jobId: string, code: string, atIso: string): void;
  clearScheduleProblem(connectionId: string, jobId: string): void;
  savePendingCompletion(input: SavePendingCompletionInput): void;
  listPendingCompletions(userId: string): JobPendingCompletion[];
  hasPendingCompletionForJob(connectionId: string, jobId: string): boolean;
  recordPendingCompletionAttempt(connectionId: string, jobId: string, runKey: string): void;
  deletePendingCompletion(connectionId: string, jobId: string, runKey: string): void;
  beginDraftPublish(input: BeginDraftPublishInput): StartedDraftPublish;
  confirmDraftPublish(id: string, issueNumber: number, issueUrl: string): number;
  failDraftPublish(id: string, code: ApiFailure['code']): void;
  uncertainDraftPublish(id: string, code: ApiFailure['code']): void;
  beginGitHubLaunch(input: BeginGitHubLaunchInput): StartedJobEffect;
  confirmGitHubLaunch(id: string, issueNumber: number, issueUrl: string): number;
  failGitHubLaunch(id: string, code: ApiFailure['code']): void;
  uncertainGitHubLaunch(id: string, code: ApiFailure['code']): void;
  recoverInterrupted(): RecoverInterruptedJobsResult;
}

/** Connected repository descriptor consumed by job sync, CRUD, and scheduler services. */
export interface JobConnectionInfo {
  id: string;
  repoId: string;
  name: string;
  provider: 'github' | 'azure_devops';
  host: string;
}

/** Result of syncing a single connection's `jobs/` tree from its artifact branch. */
export interface JobSyncConnectionResult {
  synced: boolean;
  branch: ArtifactBranchStatus | null;
}

/** Service synchronizing `jobs/` YAML artifacts from GitHub into SQLite projections. */
export interface JobSyncService {
  syncConnection(
    requester: Requester,
    connectionId: string,
    options?: { force?: boolean },
  ): Promise<JobSyncConnectionResult>;
  syncAll(requester: Requester, options?: { force?: boolean }): Promise<{ syncedCount: number }>;
}

/** Repository identity coordinates attached when projecting a `HydratedJobRecord` to `JobDto`. */
export interface JobTargetRepository {
  repositoryId: string;
  targetRepo: string;
}

/** Service handling idempotent CAS-backed job creation, contract/version edits, status toggles, and tombstoning. */
export interface JobCrudService {
  checkCreation(requester: Requester, connectionId: string, jobId: string, requestId: string, headSha: string):
    Promise<'retryable' | 'unconfirmed' | 'closed'>;
  createJob(requester: Requester, connectionId: string, input: CreateJobRequest, checkedHead?: string): Promise<JobDto>;
  updateContract(
    requester: Requester,
    connectionId: string,
    jobId: string,
    input: UpdateJobContractRequest,
  ): Promise<JobDto>;
  saveVersion(
    requester: Requester,
    connectionId: string,
    jobId: string,
    input: SaveJobVersionRequest,
  ): Promise<JobDto>;
  setStatus(
    requester: Requester,
    connectionId: string,
    jobId: string,
    input: SetJobStatusRequest,
  ): Promise<JobDto>;
  deleteJob(
    requester: Requester,
    connectionId: string,
    jobId: string,
    input: DeleteJobRequest,
  ): Promise<{ deleted: true }>;
}

/** Verified repository connection and OAuth access token for job execution. */
export interface JobRepositoryAccess {
  connection: RepositoryAccess;
  token: string;
}

/** Tool-less Copilot SDK session contract for `factory_managed` job runs. */
export interface FactoryManagedJobSession {
  sendAndWait(
    options: { prompt: string },
    timeout?: number,
  ): Promise<{ data?: { content?: string } } | undefined>;
  rpc?: { usage?: { getMetrics(): Promise<unknown> } };
  disconnect(): Promise<void>;
}

/** Copilot SDK runtime client contract for `factory_managed` job runs. */
export interface FactoryManagedJobClient extends Runtime {
  createSession(config: {
    availableTools: [];
    model?: string;
    reasoningEffort?: JobContractDocument['reasoningEffort'];
    onPermissionRequest: () => DenyPermission;
  }): Promise<FactoryManagedJobSession>;
}

/** Dependencies required by `createFactoryManagedJobExecutor`. */
export interface FactoryManagedJobExecutorDeps {
  resolveRepository(
    requester: Requester,
    connectionId: string,
    signal?: AbortSignal,
  ): Promise<JobRepositoryAccess | null>;
  resolveCopilotToken(requester: Requester, signal?: AbortSignal): Promise<string | null>;
  readDocumentation?: (
    input: { connectionId: string; repositoryId: string; host: string; targetBranch: string },
    token: string,
    signal?: AbortSignal,
  ) => Promise<readonly RepositoryDocumentationEntry[]>;
  createRuntime?: RuntimeFactory<FactoryManagedJobClient>;
  fetcher?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  startTimeoutMs?: number;
}

/** Execution input passed to `FactoryManagedJobExecutor.execute`. */
export interface FactoryManagedJobInput {
  requester: Requester;
  connectionId: string;
  job: Pick<HydratedJobRecord, 'jobId' | 'name' | 'description' | 'contract'>;
  version: number;
  instructions: string;
  runKey: string;
}

/** Structured report and draft output produced by `FactoryManagedJobExecutor.execute`. */
export interface FactoryManagedJobResult {
  outcome: 'succeeded' | 'needs_decision';
  summary: string;
  credits: number | null;
  inputSnapshot: JobRunInputSnapshot;
  output: JobRunOutput;
  drafts: JobRunDraft[];
}

/** Runtime executor for `factory_managed` scheduled jobs (`report_only` and `draft_issues`). */
export interface FactoryManagedJobExecutor {
  checkAvailability(
    requester: Requester,
    connectionId: string,
    job: Pick<HydratedJobRecord, 'contract'>,
  ): Promise<void>;
  execute(input: FactoryManagedJobInput, signal?: AbortSignal): Promise<FactoryManagedJobResult>;
}

/** Launch input passed to `GitHubManagedJobExecutor.launch`. */
export interface GitHubManagedLaunchInput {
  requester: Requester;
  connectionId: string;
  job: Pick<HydratedJobRecord, 'jobId' | 'name' | 'description' | 'contract'>;
  runKey: string;
  instructions: string;
  startedAt: string;
}

/** Tracking-issue coordinates returned when a `github_managed` job launches on GitHub.com. */
interface GitHubManagedLaunchResult {
  issueNumber: number;
  issueUrl: string;
}

/** Poll input passed to `GitHubManagedJobExecutor.poll`. */
export interface GitHubManagedPollInput {
  requester: Requester;
  connectionId: string;
  jobName: string;
  outputPolicy: JobContractDocument['outputPolicy'];
  startedAt: string;
  externalRef: JobRunExternalRef;
}

/** Marker reconciliation input passed to `GitHubManagedJobExecutor.reconcileMarkerIssue`. */
interface GitHubManagedReconcileMarkerInput {
  requester: Requester;
  connectionId: string;
  jobId: string;
  runKey: string;
  startedAt: string;
}

/** Poll result returned by `GitHubManagedJobExecutor.poll`. */
type GitHubManagedPollResult =
  | {
      done: false;
      externalRef: JobRunExternalRef;
    }
  | {
      done: true;
      outcome: 'succeeded' | 'failed';
      summary: string;
      credits: number | null;
      errorDetail: string | null;
      externalRef: JobRunExternalRef;
    };

/** Runtime executor for `github_managed` scheduled jobs (`draft_pr`). */
export interface GitHubManagedJobExecutor {
  checkAvailability(
    requester: Requester,
    connectionId: string,
    job: Pick<HydratedJobRecord, 'contract'>,
  ): Promise<void>;
  launch(input: GitHubManagedLaunchInput): Promise<GitHubManagedLaunchResult>;
  reconcileMarkerIssue(input: GitHubManagedReconcileMarkerInput): Promise<GitHubManagedLaunchResult | null>;
  poll(input: GitHubManagedPollInput): Promise<GitHubManagedPollResult>;
}

/** Dependencies required to construct `createJobScheduler`. */
export interface JobSchedulerDeps {
  store: Pick<
    JobStore,
    | 'instanceId'
    | 'getBranchSync'
    | 'setBranchSync'
    | 'listActiveJobsForUser'
    | 'listRunningRuns'
    | 'getJob'
    | 'getJobIncludingDeleted'
    | 'getJobRun'
    | 'upsertJobRun'
    | 'recordScheduleProblem'
    | 'clearScheduleProblem'
    | 'savePendingCompletion'
    | 'listPendingCompletions'
    | 'hasPendingCompletionForJob'
    | 'recordPendingCompletionAttempt'
    | 'deletePendingCompletion'
    | 'recoverInterrupted'
  >;
  artifacts: Pick<ArtifactGitHubService, 'commitArtifacts' | 'getBranchStatus'>;
  sync: Pick<JobSyncService, 'syncConnection' | 'syncAll'>;
  factoryManaged: FactoryManagedJobExecutor;
  githubManaged: GitHubManagedJobExecutor;
  listConnections(requester: Requester): readonly JobConnectionInfo[] | Promise<readonly JobConnectionInfo[]>;
  getConnection?(
    requester: Requester,
    connectionId: string,
  ): JobConnectionInfo | undefined | Promise<JobConnectionInfo | undefined>;
  now?: () => number;
  randomHex?: (bytes: number) => string;
  maxConcurrentLocalRuns?: number;
  catchUpWindowMs?: number;
  leaseDurationMs?: number;
  idleSyncIntervalMs?: number;
}

/** Scheduled and manual job execution coordinator interface. */
export interface JobScheduler {
  runNow(
    requester: Requester,
    connectionId: string,
    jobId: string,
    input: TriggerJobRunRequest,
  ): Promise<JobExecutionDto>;
  tick(requester: Requester): Promise<void>;
  recoverInterrupted(requester: Requester): Promise<void>;
  close(): Promise<void>;
}

/** A job with drafts to publish. */
export interface WaitingJob {
  connectionId: string;
  jobId: string;
  name: string;
  /** Drafts left to publish, over all its runs. */
  drafts: number;
  /** The newest run that has any of them. */
  runNumber: number;
  /** When the oldest run that has any of them ended. */
  since: string;
}

/** A job run that ended without drafts to publish. */
export interface EndedJobRun {
  connectionId: string;
  jobId: string;
  name: string;
  runKey: string;
  outcome: 'failed' | 'finished';
  endedAt: string;
}

/**
 * The jobs that the desktop app shows. It asks every five seconds, so these only read the database.
 * They include jobs in repositories the owner is denied, because this slice can't tell. The caller leaves those out.
 */
export interface JobDesktopReads {
  waiting(requester: Requester): WaitingJob[];
  /** Runs that ended at or after `iso`, oldest first. Another computer can have done them. */
  endedSince(requester: Requester, iso: string): EndedJobRun[];
  localSessions(): number;
}
