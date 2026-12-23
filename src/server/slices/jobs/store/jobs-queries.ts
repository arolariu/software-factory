import { randomBytes } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type {
  ExecutionOutcome,
  JobRuntime,
  JobStatus,
  OutputPolicy,
  ReasoningEffort,
} from '../../../../shared/slices/jobs/constants.js';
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
} from '../../../../shared/slices/jobs/yaml-schema.js';
import { LATEST_RUNS_LIMIT } from '../constants.js';
import type {
  HydratedJobRecord,
  HydratedJobRun,
  HydratedJobVersion,
  JobBranchSyncRecord,
  JobConnectionProjectionSnapshot,
  JobStore,
  JobTrigger,
  PruneMissingPathsResult,
} from '../types.js';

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

const jobPath = (jobId: string) => `jobs/${jobId}/job.yaml`;
const versionPath = (jobId: string, version: number) => `jobs/${jobId}/versions/v${version}.yaml`;
const runPath = (jobId: string, runKey: string) => `jobs/${jobId}/runs/${runKey}.yaml`;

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

/** Subset of {@link JobStore} managing `job_instance_meta`, `job_branch_sync`, `job_records`, `job_versions`, and `job_runs`. */
export type JobsProjectionQueries = Pick<
  JobStore,
  | 'instanceId'
  | 'projectionGeneration'
  | 'getBranchSync'
  | 'listBranchSyncsForUser'
  | 'setBranchSync'
  | 'listCachedBlobShas'
  | 'listCachedDocuments'
  | 'replaceConnectionProjection'
  | 'upsertJobRecord'
  | 'upsertJobVersion'
  | 'upsertJobRun'
  | 'pruneMissingPaths'
  | 'listJobsForUser'
  | 'getJob'
  | 'getJobIncludingDeleted'
  | 'getJobRun'
  | 'hasJobSlug'
  | 'listActiveJobsForUser'
  | 'listRunningRuns'
  | 'recordScheduleProblem'
  | 'clearScheduleProblem'
>;

/** Creates prepared SQLite queries and atomic projection transactions for job definitions, versions, and runs. */
export function createJobsProjectionQueries(db: SQLite.Database, now: () => number): JobsProjectionQueries {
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
      runs: selectLatestRunsForJob
        .all(row.connection_id, row.job_id, LATEST_RUNS_LIMIT, row.connection_id, row.job_id)
        .map(toJobRun),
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

  const replaceConnectionProjection = db.transaction(
    (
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
    },
  ).immediate;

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
  };
}
