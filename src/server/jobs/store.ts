import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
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
} from '../../shared/jobs-schema.js';
import { ApiFailure } from '../http/problems.js';

export type JobRuntime = JobContractDocument['runtime'];
export type ReasoningEffort = JobContractDocument['reasoningEffort'];
export type OutputPolicy = JobContractDocument['outputPolicy'];
export type JobStatus = JobYamlDocument['status'];
export type ExecutionOutcome = JobRunYamlDocument['outcome'];
export type JobTrigger = JobRunYamlDocument['trigger'];

export interface JobBranchSyncRecord {
  connectionId: string;
  userId: string;
  syncedHeadSha: string | null;
  lastSyncedAt: number | null;
  syncErrorCode: string | null;
}

export interface SetJobBranchSyncInput {
  connectionId: string;
  userId: string;
  syncedHeadSha: string | null;
  lastSyncedAt: number | null;
  syncErrorCode: string | null;
}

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

export interface JobScheduleProblem {
  code: string;
  at: string;
}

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
  lastScheduleProblem: JobScheduleProblem | null;
}

export interface JobPendingCompletion {
  connectionId: string;
  userId: string;
  jobId: string;
  runKey: string;
  runDoc: JobRunYamlDocument;
  attempts: number;
  createdAt: number;
  updatedAt: number;
}

export interface SavePendingCompletionInput {
  connectionId: string;
  userId: string;
  jobId: string;
  runKey: string;
  runDoc: JobRunYamlDocument;
}

export interface JobConnectionProjectionSnapshot {
  jobs: readonly { blobSha: string; doc: JobYamlDocument }[];
  versions: readonly { blobSha: string; doc: JobVersionYamlDocument }[];
  runs: readonly { blobSha: string; doc: JobRunYamlDocument }[];
  keepPaths?: Iterable<string>;
  syncedAt?: number | null;
  syncErrorCode?: string | null;
  expectedGeneration?: number;
}

export interface PruneMissingPathsResult {
  jobsDeleted: number;
  versionsDeleted: number;
  runsDeleted: number;
}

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

export interface BeginGitHubLaunchInput {
  userId: string;
  connectionId: string;
  jobId: string;
  runKey: string;
}

export type StartedJobEffect =
  | { state: 'perform'; id: string }
  | { state: 'confirmed'; id: string; issueNumber: number; issueUrl: string; confirmedAt: number }
  | { state: 'failed'; id: string; code: ApiFailure['code'] }
  | { state: 'uncertain'; id: string; code: ApiFailure['code'] | null }
  | { state: 'pending'; id: string };

export type StartedDraftPublish =
  | { state: 'perform'; id: string }
  | (Exclude<StartedJobEffect, { state: 'perform' }> & { matchedBy: 'request' | 'target' });
export type StartedGitHubLaunch = StartedJobEffect;

export interface RecoverInterruptedJobsResult {
  draftPublishUncertain: number;
  githubLaunchUncertain: number;
}

export interface JobStore {
  instanceId(): string;
  projectionGeneration(connectionId: string): number;
  getBranchSync(connectionId: string): JobBranchSyncRecord | undefined;
  listBranchSyncsForUser(userId: string): JobBranchSyncRecord[];
  setBranchSync(input: SetJobBranchSyncInput): JobBranchSyncRecord;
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
  beginGitHubLaunch(input: BeginGitHubLaunchInput): StartedGitHubLaunch;
  confirmGitHubLaunch(id: string, issueNumber: number, issueUrl: string): number;
  failGitHubLaunch(id: string, code: ApiFailure['code']): void;
  uncertainGitHubLaunch(id: string, code: ApiFailure['code']): void;
  recoverInterrupted(): RecoverInterruptedJobsResult;
}

type BranchSyncRow = {
  connection_id: string;
  user_id: string;
  synced_head_sha: string | null;
  last_synced_at: number | null;
  sync_error_code: string | null;
};

type JobRecordRow = {
  connection_id: string;
  user_id: string;
  job_id: string;
  blob_sha: string;
  name: string;
  description: string;
  status: JobStatus;
  current_version: number;
  cron: string;
  timezone: string;
  target_branch: string;
  model: string;
  reasoning_effort: ReasoningEffort;
  runtime: JobRuntime;
  skills_json: string;
  mcp_servers_json: string;
  output_policy: OutputPolicy;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  last_schedule_error_code: string | null;
  last_schedule_error_at: string | null;
};

type PendingCompletionRow = {
  connection_id: string;
  user_id: string;
  job_id: string;
  run_key: string;
  run_doc_json: string;
  attempts: number;
  created_at: number;
  updated_at: number;
};

type JobVersionRow = {
  connection_id: string;
  job_id: string;
  version: number;
  blob_sha: string;
  saved_at: string;
  note: string;
  contract_json: string;
  instructions: string;
};

type JobRunRow = {
  connection_id: string;
  job_id: string;
  run_key: string;
  blob_sha: string;
  run_number: number;
  trigger: JobTrigger;
  scheduled_slot: string | null;
  version: number;
  claimed_by_instance_id: string;
  lease_expires_at: string;
  started_at: string;
  finished_at: string | null;
  duration_sec: number;
  runtime: JobRuntime;
  model: string;
  reasoning_effort: ReasoningEffort;
  output_policy: OutputPolicy;
  credits: number | null;
  outcome: ExecutionOutcome;
  summary: string;
  error_detail: string | null;
  external_ref_json: string | null;
  input_snapshot_json: string | null;
  output_json: string | null;
  drafts_json: string;
};

type EffectState = 'in_flight' | 'confirmed' | 'uncertain' | 'failed';

type DraftPublishEffectRow = {
  id: string;
  user_id: string;
  request_hash: string;
  state: EffectState;
  issue_number: number | null;
  issue_url: string | null;
  problem_code: string | null;
  updated_at: number;
};

type GitHubLaunchEffectRow = {
  id: string;
  state: EffectState;
  issue_number: number | null;
  issue_url: string | null;
  problem_code: string | null;
  updated_at: number;
};

const LATEST_RUNS_LIMIT = 20;

const jobPath = (jobId: string) => `jobs/${jobId}/job.yaml`;
const versionPath = (jobId: string, version: number) => `jobs/${jobId}/versions/v${version}.yaml`;
const runPath = (jobId: string, runKey: string) => `jobs/${jobId}/runs/${runKey}.yaml`;

export function jobDraftPublishFingerprint(input: {
  connectionId: string;
  jobId: string;
  runKey: string;
  draftId: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify({
      connectionId: input.connectionId,
      draftId: input.draftId,
      jobId: input.jobId,
      runKey: input.runKey,
    }))
    .digest('hex');
}

const toBranchSync = (row: BranchSyncRow): JobBranchSyncRecord => ({
  connectionId: row.connection_id,
  userId: row.user_id,
  syncedHeadSha: row.synced_head_sha,
  lastSyncedAt: row.last_synced_at,
  syncErrorCode: row.sync_error_code,
});

const toJobVersion = (row: JobVersionRow): HydratedJobVersion => ({
  connectionId: row.connection_id,
  jobId: row.job_id,
  version: row.version,
  blobSha: row.blob_sha,
  savedAt: row.saved_at,
  note: row.note,
  contractSnapshot: JSON.parse(row.contract_json) as JobContractDocument,
  instructions: row.instructions,
});

const toJobYamlDocument = (row: JobRecordRow): JobYamlDocument => ({
  schemaVersion: 1,
  kind: 'software-factory-job',
  id: row.job_id,
  name: row.name,
  description: row.description,
  status: row.status,
  currentVersion: row.current_version,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  deletedAt: row.deleted_at,
  contract: {
    cron: row.cron,
    timezone: row.timezone,
    targetBranch: row.target_branch,
    model: row.model,
    reasoningEffort: row.reasoning_effort,
    runtime: row.runtime,
    skills: JSON.parse(row.skills_json) as string[],
    mcpServers: JSON.parse(row.mcp_servers_json) as string[],
    outputPolicy: row.output_policy,
  },
});

const toJobVersionYamlDocument = (row: JobVersionRow): JobVersionYamlDocument => ({
  schemaVersion: 1,
  kind: 'software-factory-job-version',
  jobId: row.job_id,
  version: row.version,
  savedAt: row.saved_at,
  note: row.note,
  contractSnapshot: JSON.parse(row.contract_json) as JobContractDocument,
  instructions: row.instructions,
});

const toJobRunYamlDocument = (row: JobRunRow): JobRunYamlDocument => ({
  schemaVersion: 1,
  kind: 'software-factory-job-run',
  jobId: row.job_id,
  runKey: row.run_key,
  runNumber: row.run_number,
  trigger: row.trigger,
  scheduledSlot: row.scheduled_slot,
  version: row.version,
  claimedByInstanceId: row.claimed_by_instance_id,
  leaseExpiresAt: row.lease_expires_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  durationSec: row.duration_sec,
  runtime: row.runtime,
  model: row.model,
  reasoningEffort: row.reasoning_effort,
  outputPolicy: row.output_policy,
  credits: row.credits,
  outcome: row.outcome,
  summary: row.summary,
  errorDetail: row.error_detail,
  externalRef: row.external_ref_json ? (JSON.parse(row.external_ref_json) as JobRunExternalRef) : null,
  inputSnapshot: row.input_snapshot_json ? (JSON.parse(row.input_snapshot_json) as JobRunInputSnapshot) : null,
  output: row.output_json ? (JSON.parse(row.output_json) as JobRunOutput) : null,
  drafts: JSON.parse(row.drafts_json) as JobRunDraft[],
});

const toJobRun = (row: JobRunRow): HydratedJobRun => ({
  connectionId: row.connection_id,
  jobId: row.job_id,
  runKey: row.run_key,
  blobSha: row.blob_sha,
  runNumber: row.run_number,
  trigger: row.trigger,
  scheduledSlot: row.scheduled_slot,
  version: row.version,
  claimedByInstanceId: row.claimed_by_instance_id,
  leaseExpiresAt: row.lease_expires_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  durationSec: row.duration_sec,
  runtime: row.runtime,
  model: row.model,
  reasoningEffort: row.reasoning_effort,
  outputPolicy: row.output_policy,
  credits: row.credits,
  outcome: row.outcome,
  summary: row.summary,
  errorDetail: row.error_detail,
  externalRef: row.external_ref_json ? (JSON.parse(row.external_ref_json) as JobRunExternalRef) : null,
  inputSnapshot: row.input_snapshot_json ? (JSON.parse(row.input_snapshot_json) as JobRunInputSnapshot) : null,
  output: row.output_json ? (JSON.parse(row.output_json) as JobRunOutput) : null,
  drafts: JSON.parse(row.drafts_json) as JobRunDraft[],
});

function mapEffectRow(
  row: Pick<GitHubLaunchEffectRow, 'id' | 'state' | 'issue_number' | 'issue_url' | 'problem_code' | 'updated_at'>,
): Exclude<StartedJobEffect, { state: 'perform' }> {
  if (row.state === 'confirmed') {
    return {
      state: 'confirmed',
      id: row.id,
      issueNumber: row.issue_number!,
      issueUrl: row.issue_url!,
      confirmedAt: row.updated_at,
    };
  }
  if (row.state === 'failed') {
    return {
      state: 'failed',
      id: row.id,
      code: row.problem_code as ApiFailure['code'],
    };
  }
  if (row.state === 'uncertain') {
    return {
      state: 'uncertain',
      id: row.id,
      code: row.problem_code as ApiFailure['code'] | null,
    };
  }
  return { state: 'pending', id: row.id };
}

export function createJobStore(db: SQLite.Database, now: () => number = Date.now): JobStore {
  const selectInstanceMeta = db.prepare<[], { instance_id: string }>(
    'SELECT instance_id FROM job_instance_meta WHERE id = 1',
  );
  const insertInstanceMeta = db.prepare<[string, number]>(
    'INSERT OR IGNORE INTO job_instance_meta (id, instance_id, created_at) VALUES (1, ?, ?)',
  );

  const selectBranchSync = db.prepare<[string], BranchSyncRow>(
    'SELECT * FROM job_branch_sync WHERE connection_id = ?',
  );
  const selectBranchSyncsByUser = db.prepare<[string], BranchSyncRow>(
    'SELECT * FROM job_branch_sync WHERE user_id = ? ORDER BY connection_id ASC',
  );
  const upsertBranchSyncStmt = db.prepare<[string, string, string | null, number | null, string | null], BranchSyncRow>(
    `INSERT INTO job_branch_sync (connection_id, user_id, synced_head_sha, last_synced_at, sync_error_code)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(connection_id) DO UPDATE SET
        user_id = excluded.user_id,
        synced_head_sha = excluded.synced_head_sha,
        last_synced_at = excluded.last_synced_at,
        sync_error_code = excluded.sync_error_code
      RETURNING *`,
  );

  const upsertJobStmt = db.prepare(
    `INSERT INTO job_records (
        connection_id, user_id, job_id, blob_sha, name, description, status, current_version,
        cron, timezone, target_branch, model, reasoning_effort, runtime,
        skills_json, mcp_servers_json, output_policy, created_at, updated_at, deleted_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(connection_id, job_id) DO UPDATE SET
        user_id = excluded.user_id,
        blob_sha = excluded.blob_sha,
        name = excluded.name,
        description = excluded.description,
        status = excluded.status,
        current_version = excluded.current_version,
        cron = excluded.cron,
        timezone = excluded.timezone,
        target_branch = excluded.target_branch,
        model = excluded.model,
        reasoning_effort = excluded.reasoning_effort,
        runtime = excluded.runtime,
        skills_json = excluded.skills_json,
        mcp_servers_json = excluded.mcp_servers_json,
        output_policy = excluded.output_policy,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at`,
  );

  const upsertVersionStmt = db.prepare(
    `INSERT INTO job_versions (
        connection_id, job_id, version, blob_sha, saved_at, note, contract_json, instructions
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(connection_id, job_id, version) DO UPDATE SET
        blob_sha = excluded.blob_sha,
        saved_at = excluded.saved_at,
        note = excluded.note,
        contract_json = excluded.contract_json,
        instructions = excluded.instructions`,
  );

  const upsertRunStmt = db.prepare(
    `INSERT INTO job_runs (
        connection_id, job_id, run_key, blob_sha, run_number, trigger, scheduled_slot, version,
        claimed_by_instance_id, lease_expires_at, started_at, finished_at, duration_sec,
        runtime, model, reasoning_effort, output_policy, credits, outcome, summary, error_detail,
        external_ref_json, input_snapshot_json, output_json, drafts_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(connection_id, job_id, run_key) DO UPDATE SET
        blob_sha = excluded.blob_sha,
        run_number = excluded.run_number,
        trigger = excluded.trigger,
        scheduled_slot = excluded.scheduled_slot,
        version = excluded.version,
        claimed_by_instance_id = excluded.claimed_by_instance_id,
        lease_expires_at = excluded.lease_expires_at,
        started_at = excluded.started_at,
        finished_at = excluded.finished_at,
        duration_sec = excluded.duration_sec,
        runtime = excluded.runtime,
        model = excluded.model,
        reasoning_effort = excluded.reasoning_effort,
        output_policy = excluded.output_policy,
        credits = excluded.credits,
        outcome = excluded.outcome,
        summary = excluded.summary,
        error_detail = excluded.error_detail,
        external_ref_json = excluded.external_ref_json,
        input_snapshot_json = excluded.input_snapshot_json,
        output_json = excluded.output_json,
        drafts_json = excluded.drafts_json`,
  );

  const selectJobShas = db.prepare<[string], { job_id: string; blob_sha: string }>(
    'SELECT job_id, blob_sha FROM job_records WHERE connection_id = ?',
  );
  const selectVersionShas = db.prepare<[string], { job_id: string; version: number; blob_sha: string }>(
    'SELECT job_id, version, blob_sha FROM job_versions WHERE connection_id = ?',
  );
  const selectRunShas = db.prepare<[string], { job_id: string; run_key: string; blob_sha: string }>(
    'SELECT job_id, run_key, blob_sha FROM job_runs WHERE connection_id = ?',
  );
  const selectJobsForConnection = db.prepare<[string], JobRecordRow>(
    'SELECT * FROM job_records WHERE connection_id = ?',
  );
  const selectVersionsForConnection = db.prepare<[string], JobVersionRow>(
    'SELECT * FROM job_versions WHERE connection_id = ?',
  );
  const selectRunsForConnection = db.prepare<[string], JobRunRow>(
    'SELECT * FROM job_runs WHERE connection_id = ?',
  );

  const deleteJobStmt = db.prepare<[string, string]>(
    'DELETE FROM job_records WHERE connection_id = ? AND job_id = ?',
  );
  const deleteVersionStmt = db.prepare<[string, string, number]>(
    'DELETE FROM job_versions WHERE connection_id = ? AND job_id = ? AND version = ?',
  );
  const deleteRunStmt = db.prepare<[string, string, string]>(
    'DELETE FROM job_runs WHERE connection_id = ? AND job_id = ? AND run_key = ?',
  );

  const selectJobsForUser = db.prepare<[string], JobRecordRow>(
    `SELECT * FROM job_records
      WHERE user_id = ? AND status <> 'deleted'
      ORDER BY created_at ASC, connection_id ASC, job_id ASC`,
  );
  const selectActiveJobsForUser = db.prepare<[string], JobRecordRow>(
    `SELECT * FROM job_records
      WHERE user_id = ? AND status = 'active'
      ORDER BY created_at ASC, connection_id ASC, job_id ASC`,
  );
  const selectJobForUser = db.prepare<[string, string, string], JobRecordRow>(
    `SELECT * FROM job_records
      WHERE user_id = ? AND connection_id = ? AND job_id = ? AND status <> 'deleted'`,
  );
  const selectJobForUserIncludingDeleted = db.prepare<[string, string, string], JobRecordRow>(
    `SELECT * FROM job_records
      WHERE user_id = ? AND connection_id = ? AND job_id = ?`,
  );
  const updateScheduleProblemStmt = db.prepare<[string, string, string, string]>(
    `UPDATE job_records
      SET last_schedule_error_code = ?, last_schedule_error_at = ?
      WHERE connection_id = ? AND job_id = ?`,
  );
  const clearScheduleProblemStmt = db.prepare<[string, string]>(
    `UPDATE job_records
      SET last_schedule_error_code = NULL, last_schedule_error_at = NULL
      WHERE connection_id = ? AND job_id = ?`,
  );
  const upsertPendingCompletionStmt = db.prepare<
    [string, string, string, string, string, number, number]
  >(
    `INSERT INTO job_pending_completions (
        connection_id, user_id, job_id, run_key, run_doc_json, attempts, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(connection_id, job_id, run_key) DO UPDATE SET
        user_id = excluded.user_id,
        run_doc_json = excluded.run_doc_json,
        updated_at = excluded.updated_at`,
  );
  const selectPendingCompletionsForUser = db.prepare<[string], PendingCompletionRow>(
    `SELECT * FROM job_pending_completions
      WHERE user_id = ?
      ORDER BY created_at ASC, connection_id ASC, job_id ASC, run_key ASC`,
  );
  const selectPendingCompletionForJob = db.prepare<[string, string], { present: number }>(
    `SELECT 1 AS present FROM job_pending_completions
      WHERE connection_id = ? AND job_id = ?
      LIMIT 1`,
  );
  const incrementPendingCompletionAttemptStmt = db.prepare<[number, string, string, string]>(
    `UPDATE job_pending_completions
      SET attempts = attempts + 1, updated_at = ?
      WHERE connection_id = ? AND job_id = ? AND run_key = ?`,
  );
  const deletePendingCompletionStmt = db.prepare<[string, string, string]>(
    'DELETE FROM job_pending_completions WHERE connection_id = ? AND job_id = ? AND run_key = ?',
  );
  const selectSlugExists = db.prepare<[string, string], { present: number }>(
    'SELECT 1 AS present FROM job_records WHERE connection_id = ? AND job_id = ?',
  );
  const selectVersionsForJob = db.prepare<[string, string], JobVersionRow>(
    'SELECT * FROM job_versions WHERE connection_id = ? AND job_id = ? ORDER BY version ASC',
  );
  const selectLatestRunsForJob = db.prepare<[string, string, number, string, string], JobRunRow>(
    `SELECT * FROM (
        SELECT * FROM (
          SELECT * FROM job_runs
          WHERE connection_id = ? AND job_id = ?
          ORDER BY run_number DESC, started_at DESC, run_key DESC
          LIMIT ?
        )
        UNION
        SELECT * FROM job_runs
        WHERE connection_id = ? AND job_id = ?
          AND (
            outcome IN ('running', 'needs_decision')
            OR drafts_json LIKE '%"status":"pending"%'
            OR drafts_json LIKE '%"status":"publishing"%'
          )
      )
      ORDER BY run_number ASC, started_at ASC, run_key ASC`,
  );
  const selectJobRun = db.prepare<[string, string, string], JobRunRow>(
    'SELECT * FROM job_runs WHERE connection_id = ? AND job_id = ? AND run_key = ?',
  );
  const selectAllRunningRuns = db.prepare<[], JobRunRow>(
    `SELECT * FROM job_runs
      WHERE outcome = 'running'
      ORDER BY started_at ASC, run_number ASC, run_key ASC`,
  );
  const selectUserRunningRuns = db.prepare<[string], JobRunRow>(
    `SELECT jr.* FROM job_runs jr
      JOIN repo_connections rc ON rc.id = jr.connection_id
      WHERE jr.outcome = 'running' AND rc.user_id = ?
      ORDER BY jr.started_at ASC, jr.run_number ASC, jr.run_key ASC`,
  );

  const findDraftByRequest = db.prepare<[string, string], DraftPublishEffectRow>(
    'SELECT id, user_id, request_hash, state, issue_number, issue_url, problem_code, updated_at FROM job_draft_publish_effects WHERE user_id = ? AND request_id = ?',
  );
  const findDraftByTarget = db.prepare<[string, string, string, string], DraftPublishEffectRow>(
    'SELECT id, user_id, request_hash, state, issue_number, issue_url, problem_code, updated_at FROM job_draft_publish_effects WHERE connection_id = ? AND job_id = ? AND run_key = ? AND draft_id = ?',
  );
  const insertDraftEffect = db.prepare(
    `INSERT INTO job_draft_publish_effects (
        id, user_id, connection_id, job_id, run_key, draft_id, request_id, request_hash,
        state, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in_flight', ?, ?)`,
  );
  const resetFailedDraftEffect = db.prepare(
    `UPDATE job_draft_publish_effects
      SET id = ?, request_id = ?, request_hash = ?, state = 'in_flight', problem_code = NULL, updated_at = ?
      WHERE id = ? AND state = 'failed'`,
  );
  const confirmDraftEffect = db.prepare(
    `UPDATE job_draft_publish_effects
      SET state = 'confirmed', issue_number = ?, issue_url = ?, problem_code = NULL, updated_at = ?
      WHERE id = ? AND state IN ('in_flight', 'uncertain')`,
  );
  const failDraftEffect = db.prepare(
    `UPDATE job_draft_publish_effects
      SET state = 'failed', problem_code = ?, updated_at = ?
      WHERE id = ? AND state IN ('in_flight', 'uncertain')`,
  );
  const uncertainDraftEffect = db.prepare(
    `UPDATE job_draft_publish_effects
      SET state = 'uncertain', problem_code = ?, updated_at = ?
      WHERE id = ? AND state = 'in_flight'`,
  );
  const recoverDraftEffects = db.prepare(
    `UPDATE job_draft_publish_effects
      SET state = 'uncertain', problem_code = 'PROVIDER_ERROR', updated_at = ?
      WHERE state = 'in_flight'`,
  );

  const findLaunchByTarget = db.prepare<[string, string, string], GitHubLaunchEffectRow>(
    'SELECT id, state, issue_number, issue_url, problem_code, updated_at FROM job_github_launch_effects WHERE connection_id = ? AND job_id = ? AND run_key = ?',
  );
  const insertLaunchEffect = db.prepare(
    `INSERT INTO job_github_launch_effects (
        id, user_id, connection_id, job_id, run_key, state, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, 'in_flight', ?, ?)`,
  );
  const confirmLaunchEffect = db.prepare(
    `UPDATE job_github_launch_effects
      SET state = 'confirmed', issue_number = ?, issue_url = ?, problem_code = NULL, updated_at = ?
      WHERE id = ? AND state IN ('in_flight', 'uncertain')`,
  );
  const failLaunchEffect = db.prepare(
    `UPDATE job_github_launch_effects
      SET state = 'failed', problem_code = ?, updated_at = ?
      WHERE id = ? AND state IN ('in_flight', 'uncertain')`,
  );
  const uncertainLaunchEffect = db.prepare(
    `UPDATE job_github_launch_effects
      SET state = 'uncertain', problem_code = ?, updated_at = ?
      WHERE id = ? AND state = 'in_flight'`,
  );
  const recoverLaunchEffects = db.prepare(
    `UPDATE job_github_launch_effects
      SET state = 'uncertain', problem_code = 'PROVIDER_ERROR', updated_at = ?
      WHERE state = 'in_flight'`,
  );

  function upsertJobRecordRaw(connectionId: string, userId: string, blobSha: string, doc: JobYamlDocument): void {
    upsertJobStmt.run(
      connectionId,
      userId,
      doc.id,
      blobSha,
      doc.name,
      doc.description,
      doc.status,
      doc.currentVersion,
      doc.contract.cron,
      doc.contract.timezone,
      doc.contract.targetBranch,
      doc.contract.model,
      doc.contract.reasoningEffort,
      doc.contract.runtime,
      JSON.stringify(doc.contract.skills),
      JSON.stringify(doc.contract.mcpServers),
      doc.contract.outputPolicy,
      doc.createdAt,
      doc.updatedAt,
      doc.deletedAt,
    );
  }

  function upsertJobVersionRaw(connectionId: string, blobSha: string, doc: JobVersionYamlDocument): void {
    upsertVersionStmt.run(
      connectionId,
      doc.jobId,
      doc.version,
      blobSha,
      doc.savedAt,
      doc.note,
      JSON.stringify(doc.contractSnapshot),
      doc.instructions,
    );
  }

  function upsertJobRunRaw(connectionId: string, blobSha: string, doc: JobRunYamlDocument): void {
    upsertRunStmt.run(
      connectionId,
      doc.jobId,
      doc.runKey,
      blobSha,
      doc.runNumber,
      doc.trigger,
      doc.scheduledSlot,
      doc.version,
      doc.claimedByInstanceId,
      doc.leaseExpiresAt,
      doc.startedAt,
      doc.finishedAt,
      doc.durationSec,
      doc.runtime,
      doc.model,
      doc.reasoningEffort,
      doc.outputPolicy,
      doc.credits,
      doc.outcome,
      doc.summary,
      doc.errorDetail,
      doc.externalRef ? JSON.stringify(doc.externalRef) : null,
      doc.inputSnapshot ? JSON.stringify(doc.inputSnapshot) : null,
      doc.output ? JSON.stringify(doc.output) : null,
      JSON.stringify(doc.drafts),
    );
  }

  function pruneRaw(connectionId: string, keepSet: ReadonlySet<string>): PruneMissingPathsResult {
    let jobsDeleted = 0;
    let versionsDeleted = 0;
    let runsDeleted = 0;
    for (const row of selectJobShas.all(connectionId)) {
      if (!keepSet.has(jobPath(row.job_id))) {
        jobsDeleted += deleteJobStmt.run(connectionId, row.job_id).changes;
      }
    }
    for (const row of selectVersionShas.all(connectionId)) {
      if (!keepSet.has(versionPath(row.job_id, row.version))) {
        versionsDeleted += deleteVersionStmt.run(connectionId, row.job_id, row.version).changes;
      }
    }
    for (const row of selectRunShas.all(connectionId)) {
      if (!keepSet.has(runPath(row.job_id, row.run_key))) {
        runsDeleted += deleteRunStmt.run(connectionId, row.job_id, row.run_key).changes;
      }
    }
    return { jobsDeleted, versionsDeleted, runsDeleted };
  }

  function hydrateJob(row: JobRecordRow): HydratedJobRecord {
    return {
      connectionId: row.connection_id,
      userId: row.user_id,
      jobId: row.job_id,
      blobSha: row.blob_sha,
      name: row.name,
      description: row.description,
      status: row.status,
      currentVersion: row.current_version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at,
      contract: {
        cron: row.cron,
        timezone: row.timezone,
        targetBranch: row.target_branch,
        model: row.model,
        reasoningEffort: row.reasoning_effort,
        runtime: row.runtime,
        skills: JSON.parse(row.skills_json) as string[],
        mcpServers: JSON.parse(row.mcp_servers_json) as string[],
        outputPolicy: row.output_policy,
      },
      versions: selectVersionsForJob.all(row.connection_id, row.job_id).map(toJobVersion),
      runs: selectLatestRunsForJob.all(
        row.connection_id,
        row.job_id,
        LATEST_RUNS_LIMIT,
        row.connection_id,
        row.job_id,
      ).map(toJobRun),
      lastScheduleProblem:
        row.last_schedule_error_code !== null && row.last_schedule_error_at !== null
          ? { code: row.last_schedule_error_code, at: row.last_schedule_error_at }
          : null,
    };
  }

  const connectionGenerations = new Map<string, number>();
  const getGeneration = (connectionId: string): number => connectionGenerations.get(connectionId) ?? 0;
  const bumpGeneration = (connectionId: string): number => {
    const next = getGeneration(connectionId) + 1;
    connectionGenerations.set(connectionId, next);
    return next;
  };

  const ensureInstanceId = db.transaction((): string => {
    const existing = selectInstanceMeta.get();
    if (existing) return existing.instance_id;
    const candidate = `inst-${randomBytes(4).toString('hex')}`;
    insertInstanceMeta.run(candidate, now());
    return selectInstanceMeta.get()!.instance_id;
  }).immediate;

  const pruneMissingPaths = db.transaction((connectionId: string, keep: Iterable<string>): PruneMissingPathsResult => {
    const result = pruneRaw(connectionId, new Set(keep));
    bumpGeneration(connectionId);
    return result;
  }).immediate;

  const replaceConnectionProjection = db.transaction((
    connectionId: string,
    userId: string,
    headSha: string | null,
    snapshot: JobConnectionProjectionSnapshot,
  ): { applied: boolean } => {
    if (snapshot.expectedGeneration !== undefined && getGeneration(connectionId) !== snapshot.expectedGeneration) {
      return { applied: false };
    }
    const keepSet = snapshot.keepPaths ? new Set(snapshot.keepPaths) : new Set<string>();
    for (const item of snapshot.jobs) {
      upsertJobRecordRaw(connectionId, userId, item.blobSha, item.doc);
      keepSet.add(jobPath(item.doc.id));
    }
    for (const item of snapshot.versions) {
      upsertJobVersionRaw(connectionId, item.blobSha, item.doc);
      keepSet.add(versionPath(item.doc.jobId, item.doc.version));
    }
    for (const item of snapshot.runs) {
      upsertJobRunRaw(connectionId, item.blobSha, item.doc);
      keepSet.add(runPath(item.doc.jobId, item.doc.runKey));
    }
    pruneRaw(connectionId, keepSet);
    upsertBranchSyncStmt.get(
      connectionId,
      userId,
      headSha,
      snapshot.syncedAt === undefined ? now() : snapshot.syncedAt,
      snapshot.syncErrorCode ?? null,
    );
    bumpGeneration(connectionId);
    return { applied: true };
  }).immediate;

  const beginDraftPublish = db.transaction((input: BeginDraftPublishInput): StartedDraftPublish => {
    const byRequest = findDraftByRequest.get(input.userId, input.requestId);
    if (byRequest) {
      if (byRequest.request_hash !== input.fingerprint) {
        throw new ApiFailure('REQUEST_ID_REUSED');
      }
      if (input.retryFailedRequest && byRequest.state === 'failed') {
        const nextId = randomUUID();
        resetFailedDraftEffect.run(nextId, input.requestId, input.fingerprint, now(), byRequest.id);
        return { state: 'perform', id: nextId };
      }
      return { ...mapEffectRow(byRequest), matchedBy: 'request' };
    }

    const byTarget = findDraftByTarget.get(input.connectionId, input.jobId, input.runKey, input.draftId);
    if (byTarget) {
      if (byTarget.user_id !== input.userId) {
        throw new ApiFailure('JOB_DRAFT_ALREADY_RESOLVED');
      }
      if (byTarget.state !== 'failed') {
        return { ...mapEffectRow(byTarget), matchedBy: 'target' };
      }
      const nextId = randomUUID();
      resetFailedDraftEffect.run(nextId, input.requestId, input.fingerprint, now(), byTarget.id);
      return { state: 'perform', id: nextId };
    }

    const id = randomUUID();
    const at = now();
    insertDraftEffect.run(
      id,
      input.userId,
      input.connectionId,
      input.jobId,
      input.runKey,
      input.draftId,
      input.requestId,
      input.fingerprint,
      at,
      at,
    );
    return { state: 'perform', id };
  }).immediate;

  const beginGitHubLaunch = db.transaction((input: BeginGitHubLaunchInput): StartedGitHubLaunch => {
    const existing = findLaunchByTarget.get(input.connectionId, input.jobId, input.runKey);
    if (existing) {
      return mapEffectRow(existing);
    }
    const id = randomUUID();
    const at = now();
    insertLaunchEffect.run(id, input.userId, input.connectionId, input.jobId, input.runKey, at, at);
    return { state: 'perform', id };
  }).immediate;

  const recoverInterrupted = db.transaction((): RecoverInterruptedJobsResult => {
    const at = now();
    const draftPublishUncertain = recoverDraftEffects.run(at).changes;
    const githubLaunchUncertain = recoverLaunchEffects.run(at).changes;
    return { draftPublishUncertain, githubLaunchUncertain };
  }).immediate;

  return {
    instanceId: ensureInstanceId,
    projectionGeneration: getGeneration,
    getBranchSync(connectionId) {
      const row = selectBranchSync.get(connectionId);
      return row && toBranchSync(row);
    },
    listBranchSyncsForUser(userId) {
      return selectBranchSyncsByUser.all(userId).map(toBranchSync);
    },
    setBranchSync(input) {
      const row = upsertBranchSyncStmt.get(
        input.connectionId,
        input.userId,
        input.syncedHeadSha,
        input.lastSyncedAt,
        input.syncErrorCode,
      )!;
      bumpGeneration(input.connectionId);
      return toBranchSync(row);
    },
    listCachedBlobShas(connectionId) {
      const map = new Map<string, string>();
      for (const row of selectJobShas.all(connectionId)) {
        map.set(jobPath(row.job_id), row.blob_sha);
      }
      for (const row of selectVersionShas.all(connectionId)) {
        map.set(versionPath(row.job_id, row.version), row.blob_sha);
      }
      for (const row of selectRunShas.all(connectionId)) {
        map.set(runPath(row.job_id, row.run_key), row.blob_sha);
      }
      return map;
    },
    listCachedDocuments(connectionId) {
      const map = new Map<string, JobArtifactDocument>();
      for (const row of selectJobsForConnection.all(connectionId)) {
        map.set(jobPath(row.job_id), toJobYamlDocument(row));
      }
      for (const row of selectVersionsForConnection.all(connectionId)) {
        map.set(versionPath(row.job_id, row.version), toJobVersionYamlDocument(row));
      }
      for (const row of selectRunsForConnection.all(connectionId)) {
        map.set(runPath(row.job_id, row.run_key), toJobRunYamlDocument(row));
      }
      return map;
    },
    replaceConnectionProjection,
    upsertJobRecord(connectionId, userId, blobSha, doc) {
      upsertJobRecordRaw(connectionId, userId, blobSha, doc);
      bumpGeneration(connectionId);
    },
    upsertJobVersion(connectionId, blobSha, doc) {
      upsertJobVersionRaw(connectionId, blobSha, doc);
      bumpGeneration(connectionId);
    },
    upsertJobRun(connectionId, blobSha, doc) {
      upsertJobRunRaw(connectionId, blobSha, doc);
      bumpGeneration(connectionId);
    },
    pruneMissingPaths,
    listJobsForUser(userId) {
      return selectJobsForUser.all(userId).map(hydrateJob);
    },
    getJob(userId, connectionId, jobId) {
      const row = selectJobForUser.get(userId, connectionId, jobId);
      return row && hydrateJob(row);
    },
    getJobIncludingDeleted(userId, connectionId, jobId) {
      const row = selectJobForUserIncludingDeleted.get(userId, connectionId, jobId);
      return row && hydrateJob(row);
    },
    getJobRun(connectionId, jobId, runKey) {
      const row = selectJobRun.get(connectionId, jobId, runKey);
      return row && toJobRun(row);
    },
    hasJobSlug(connectionId, jobId) {
      return selectSlugExists.get(connectionId, jobId) !== undefined;
    },
    listActiveJobsForUser(userId) {
      return selectActiveJobsForUser.all(userId).map(hydrateJob);
    },
    listRunningRuns(userId) {
      return (userId === undefined ? selectAllRunningRuns.all() : selectUserRunningRuns.all(userId)).map(toJobRun);
    },
    recordScheduleProblem(connectionId, jobId, code, atIso) {
      updateScheduleProblemStmt.run(code, atIso, connectionId, jobId);
    },
    clearScheduleProblem(connectionId, jobId) {
      clearScheduleProblemStmt.run(connectionId, jobId);
    },
    savePendingCompletion(input) {
      const at = now();
      upsertPendingCompletionStmt.run(
        input.connectionId,
        input.userId,
        input.jobId,
        input.runKey,
        JSON.stringify(input.runDoc),
        at,
        at,
      );
    },
    listPendingCompletions(userId) {
      return selectPendingCompletionsForUser.all(userId).map((row) => ({
        connectionId: row.connection_id,
        userId: row.user_id,
        jobId: row.job_id,
        runKey: row.run_key,
        runDoc: JSON.parse(row.run_doc_json) as JobRunYamlDocument,
        attempts: row.attempts,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
    },
    hasPendingCompletionForJob(connectionId, jobId) {
      return selectPendingCompletionForJob.get(connectionId, jobId) !== undefined;
    },
    recordPendingCompletionAttempt(connectionId, jobId, runKey) {
      incrementPendingCompletionAttemptStmt.run(now(), connectionId, jobId, runKey);
    },
    deletePendingCompletion(connectionId, jobId, runKey) {
      deletePendingCompletionStmt.run(connectionId, jobId, runKey);
    },
    beginDraftPublish,
    confirmDraftPublish(id, issueNumber, issueUrl) {
      const confirmedAt = now();
      confirmDraftEffect.run(issueNumber, issueUrl, confirmedAt, id);
      return confirmedAt;
    },
    failDraftPublish(id, code) {
      failDraftEffect.run(code, now(), id);
    },
    uncertainDraftPublish(id, code) {
      uncertainDraftEffect.run(code, now(), id);
    },
    beginGitHubLaunch,
    confirmGitHubLaunch(id, issueNumber, issueUrl) {
      const confirmedAt = now();
      confirmLaunchEffect.run(issueNumber, issueUrl, confirmedAt, id);
      return confirmedAt;
    },
    failGitHubLaunch(id, code) {
      failLaunchEffect.run(code, now(), id);
    },
    uncertainGitHubLaunch(id, code) {
      uncertainLaunchEffect.run(code, now(), id);
    },
    recoverInterrupted,
  };
}
