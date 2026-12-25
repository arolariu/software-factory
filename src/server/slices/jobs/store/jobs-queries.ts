import { randomBytes } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type {
  JobArtifactDocument,
  JobRunYamlDocument,
  JobVersionYamlDocument,
  JobYamlDocument,
} from '../../../../shared/slices/jobs/yaml-schema.js';
import { LATEST_RUNS_LIMIT, OPEN_DRAFT_STATUSES_SQL } from '../constants.js';
import type {
  HydratedJobRecord,
  HydratedJobRun,
  JobConnectionProjectionSnapshot,
  JobStore,
  PruneMissingPathsResult,
} from '../types.js';
import { createJobDrafts } from './job-drafts.js';
import {
  type BranchSyncRow,
  type JobRecordRow,
  type JobRunRow,
  type JobVersionRow,
  toBranchSync,
  toContract,
  toIso,
  toJobVersion,
  toJobVersionYamlDocument,
  toJobYamlDocument,
  toMs,
  toRunFields,
} from './row-mappers.js';

const jobPath = (jobId: string) => `jobs/${jobId}/job.yaml`;
const versionPath = (jobId: string, version: number) => `jobs/${jobId}/versions/v${version}.yaml`;
const runPath = (jobId: string, runKey: string) => `jobs/${jobId}/runs/${runKey}.yaml`;

/** Subset of {@link JobStore} managing `job_instance_meta`, `job_branch_sync`, `job_records`, `job_versions`, and `job_runs`. */
type JobsProjectionQueries = Pick<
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

  const drafts = createJobDrafts(db);

  const upsertJobStmt = db.prepare(
    `INSERT INTO job_records (
        connection_id, user_id, job_id, blob_sha, name, description, status, current_version,
        cron, timezone, target_branch, model, reasoning_effort, runtime,
        output_policy, created_at, updated_at, deleted_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        output_policy = excluded.output_policy,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at`,
  );

  const upsertVersionStmt = db.prepare(
    `INSERT INTO job_versions (
        connection_id, job_id, version, blob_sha, saved_at, note,
        cron, timezone, target_branch, model, reasoning_effort, runtime, output_policy, instructions
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(connection_id, job_id, version) DO UPDATE SET
        blob_sha = excluded.blob_sha,
        saved_at = excluded.saved_at,
        note = excluded.note,
        cron = excluded.cron,
        timezone = excluded.timezone,
        target_branch = excluded.target_branch,
        model = excluded.model,
        reasoning_effort = excluded.reasoning_effort,
        runtime = excluded.runtime,
        output_policy = excluded.output_policy,
        instructions = excluded.instructions`,
  );

  const upsertRunStmt = db.prepare(
    `INSERT INTO job_runs (
        connection_id, job_id, run_key, blob_sha, run_number, trigger, scheduled_slot, version,
        claimed_by_instance_id, lease_expires_at, started_at, finished_at, duration_sec,
        runtime, model, reasoning_effort, output_policy, credits, outcome, summary, error_detail,
        ref_issue_number, ref_issue_url, ref_task_id, ref_task_url, ref_pull_number, ref_pull_url,
        input_target_branch, input_instructions_digest, input_context_summary, input_context_digest,
        report_markdown, report_truncated
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        ref_issue_number = excluded.ref_issue_number,
        ref_issue_url = excluded.ref_issue_url,
        ref_task_id = excluded.ref_task_id,
        ref_task_url = excluded.ref_task_url,
        ref_pull_number = excluded.ref_pull_number,
        ref_pull_url = excluded.ref_pull_url,
        input_target_branch = excluded.input_target_branch,
        input_instructions_digest = excluded.input_instructions_digest,
        input_context_summary = excluded.input_context_summary,
        input_context_digest = excluded.input_context_digest,
        report_markdown = excluded.report_markdown,
        report_truncated = excluded.report_truncated`,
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
  const updateScheduleProblemStmt = db.prepare<[string, number, string, string]>(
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
  const selectLatestRunsForJob = db.prepare<{ connectionId: string; jobId: string; limit: number }, JobRunRow>(
    `SELECT * FROM job_runs
      WHERE connection_id = @connectionId AND job_id = @jobId
        AND (
          outcome IN ('running', 'needs_decision')
          OR run_key IN (
            SELECT run_key FROM job_runs
            WHERE connection_id = @connectionId AND job_id = @jobId
            ORDER BY run_number DESC, started_at DESC, run_key DESC
            LIMIT @limit
          )
          OR run_key IN (
            SELECT run_key FROM job_run_drafts
            WHERE connection_id = @connectionId AND job_id = @jobId AND status IN ${OPEN_DRAFT_STATUSES_SQL}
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
      doc.contract.outputPolicy,
      toMs(doc.createdAt),
      toMs(doc.updatedAt),
      toMs(doc.deletedAt),
    );
  }

  function upsertJobVersionRaw(connectionId: string, blobSha: string, doc: JobVersionYamlDocument): void {
    upsertVersionStmt.run(
      connectionId,
      doc.jobId,
      doc.version,
      blobSha,
      toMs(doc.savedAt),
      doc.note,
      doc.contractSnapshot.cron,
      doc.contractSnapshot.timezone,
      doc.contractSnapshot.targetBranch,
      doc.contractSnapshot.model,
      doc.contractSnapshot.reasoningEffort,
      doc.contractSnapshot.runtime,
      doc.contractSnapshot.outputPolicy,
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
      toMs(doc.scheduledSlot),
      doc.version,
      doc.claimedByInstanceId,
      toMs(doc.leaseExpiresAt),
      toMs(doc.startedAt),
      toMs(doc.finishedAt),
      doc.durationSec,
      doc.runtime,
      doc.model,
      doc.reasoningEffort,
      doc.outputPolicy,
      doc.credits,
      doc.outcome,
      doc.summary,
      doc.errorDetail,
      doc.externalRef?.issueNumber,
      doc.externalRef?.issueUrl,
      doc.externalRef?.taskId,
      doc.externalRef?.taskUrl,
      doc.externalRef?.pullNumber,
      doc.externalRef?.pullUrl,
      doc.inputSnapshot?.targetBranch,
      doc.inputSnapshot?.instructionsDigest,
      doc.inputSnapshot?.contextSummary,
      doc.inputSnapshot?.contextDigest,
      doc.output?.reportMarkdown,
      doc.output && Number(doc.output.truncated),
    );
    drafts.save(connectionId, doc);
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

  function hydrateRuns(rows: readonly JobRunRow[]): HydratedJobRun[] {
    const draftsOf = drafts.ofRuns(rows);
    return rows.map((row) => ({ connectionId: row.connection_id, blobSha: row.blob_sha, ...toRunFields(row, draftsOf(row)) }));
  }

  function hydrateJobs(rows: readonly JobRecordRow[]): HydratedJobRecord[] {
    const runs = hydrateRuns(rows.flatMap((row) =>
      selectLatestRunsForJob.all({ connectionId: row.connection_id, jobId: row.job_id, limit: LATEST_RUNS_LIMIT })));
    const runsOf = Map.groupBy(runs, (run) => `${run.connectionId}/${run.jobId}`);
    return rows.map((row) => hydrateJob(row, runsOf.get(`${row.connection_id}/${row.job_id}`) ?? []));
  }

  function hydrateJob(row: JobRecordRow, runs: HydratedJobRun[]): HydratedJobRecord {
    return {
      connectionId: row.connection_id,
      userId: row.user_id,
      jobId: row.job_id,
      blobSha: row.blob_sha,
      name: row.name,
      description: row.description,
      status: row.status,
      currentVersion: row.current_version,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
      deletedAt: toIso(row.deleted_at),
      contract: toContract(row),
      versions: selectVersionsForJob.all(row.connection_id, row.job_id).map(toJobVersion),
      runs,
      lastScheduleProblem:
        row.last_schedule_error_code !== null && row.last_schedule_error_at !== null
          ? { code: row.last_schedule_error_code, at: toIso(row.last_schedule_error_at) }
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

  const upsertJobRun = db.transaction((connectionId: string, blobSha: string, doc: JobRunYamlDocument): void => {
    upsertJobRunRaw(connectionId, blobSha, doc);
    bumpGeneration(connectionId);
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
      const runs = selectRunsForConnection.all(connectionId);
      const draftsOf = drafts.ofRuns(runs);
      for (const row of runs) {
        map.set(runPath(row.job_id, row.run_key), {
          schemaVersion: 1, kind: 'software-factory-job-run', ...toRunFields(row, draftsOf(row)),
        });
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
    upsertJobRun,
    pruneMissingPaths,
    listJobsForUser(userId) {
      return hydrateJobs(selectJobsForUser.all(userId));
    },
    getJob(userId, connectionId, jobId) {
      const row = selectJobForUser.get(userId, connectionId, jobId);
      return row && hydrateJobs([row])[0];
    },
    getJobIncludingDeleted(userId, connectionId, jobId) {
      const row = selectJobForUserIncludingDeleted.get(userId, connectionId, jobId);
      return row && hydrateJobs([row])[0];
    },
    getJobRun(connectionId, jobId, runKey) {
      const row = selectJobRun.get(connectionId, jobId, runKey);
      return row && hydrateRuns([row])[0];
    },
    hasJobSlug(connectionId, jobId) {
      return selectSlugExists.get(connectionId, jobId) !== undefined;
    },
    listActiveJobsForUser(userId) {
      return hydrateJobs(selectActiveJobsForUser.all(userId));
    },
    listRunningRuns(userId) {
      return hydrateRuns(userId === undefined ? selectAllRunningRuns.all() : selectUserRunningRuns.all(userId));
    },
    recordScheduleProblem(connectionId, jobId, code, atIso) {
      updateScheduleProblemStmt.run(code, Date.parse(atIso), connectionId, jobId);
    },
    clearScheduleProblem(connectionId, jobId) {
      clearScheduleProblemStmt.run(connectionId, jobId);
    },
  };
}
