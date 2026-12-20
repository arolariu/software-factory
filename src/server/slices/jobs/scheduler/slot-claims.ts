import { createHash } from 'node:crypto';
import type { SpanContext } from '@opentelemetry/api';
import type { Requester } from '../../../../shared/core/types.js';
import type { ArtifactBranchStatus } from '../../../../shared/slices/artifacts/schemas.js';
import {
  redactForbiddenSecrets,
  serializeJobRunYaml,
  type JobRunExternalRef,
  type JobRunYamlDocument,
} from '../../../../shared/slices/jobs/yaml-schema.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { recordJobFinished, recordJobStarted } from '../../../core/telemetry/domain.js';
import {
  ArtifactStaleHeadError,
  type ArtifactGitHubService,
} from '../../artifacts/module.js';
import { YAML_MIME_TYPE } from '../constants.js';
import type {
  FactoryManagedJobExecutor,
  GitHubManagedJobExecutor,
  HydratedJobRecord,
  HydratedJobRun,
  JobSchedulerDeps,
} from '../types.js';

/** Formats the repository-relative path for a job execution YAML artifact. */
export const runFilePath = (jobId: string, runKey: string) => `jobs/${jobId}/runs/${runKey}.yaml`;

/** Builds the composite in-memory map key for a running job execution. */
export const runExecutionKey = (connectionId: string, jobId: string, runKey: string) =>
  `${connectionId}\0${jobId}\0${runKey}`;

/** No-op error handler used for best-effort background cleanup paths. */
export const ignoreError = () => {};

/** Formats a millisecond UTC timestamp as `YYYYMMDDTHHMMSSZ` for manual `runKey` values. */
export function formatUtcSec(epochMs: number): string {
  const date = new Date(epochMs);
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0');
  const mo = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}${mo}${dd}T${hh}${mi}${ss}Z`;
}

/** Computes whole-second elapsed duration between `startedAt` ISO string and `finishedMs`. */
export function computeDurationSec(startedAt: string, finishedMs: number): number {
  return Math.max(0, Math.round((finishedMs - Date.parse(startedAt)) / 1_000));
}

/** Returns `true` when `nowMs` has passed `run.leaseExpiresAt`. */
export function isLeaseExpired(run: Pick<HydratedJobRun, 'leaseExpiresAt'>, nowMs: number): boolean {
  return nowMs > Date.parse(run.leaseExpiresAt);
}

/** Returns `true` when `job` has a non-expired running execution or unflushed pending completion. */
export function hasActiveRun(
  job: Pick<HydratedJobRecord, 'runs'>,
  nowMs: number,
  hasPendingCompletion: boolean,
): boolean {
  if (hasPendingCompletion) return true;
  return job.runs.some((run) => {
    if (run.outcome !== 'running') return false;
    if (run.runtime === 'github_managed') return true;
    return !isLeaseExpired(run, nowMs);
  });
}

/** Computes the next sequential `1`-based execution number for `job`. */
export function nextRunNumber(job: Pick<HydratedJobRecord, 'runs'>): number {
  return job.runs.reduce((maxNumber, run) => Math.max(maxNumber, run.runNumber), 0) + 1;
}

/** Converts a `HydratedJobRun` plus `patch` overrides into a serializable `JobRunYamlDocument`. */
export function toRunYamlDocument(
  run: HydratedJobRun,
  patch: Partial<JobRunYamlDocument>,
): JobRunYamlDocument {
  return {
    schemaVersion: 1,
    kind: 'software-factory-job-run',
    jobId: run.jobId,
    runKey: run.runKey,
    runNumber: run.runNumber,
    trigger: run.trigger,
    scheduledSlot: run.scheduledSlot,
    version: run.version,
    claimedByInstanceId: run.claimedByInstanceId,
    leaseExpiresAt: run.leaseExpiresAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationSec: run.durationSec,
    runtime: run.runtime,
    model: run.model,
    reasoningEffort: run.reasoningEffort,
    outputPolicy: run.outputPolicy,
    credits: run.credits,
    outcome: run.outcome,
    summary: run.summary,
    errorDetail: run.errorDetail,
    externalRef: run.externalRef,
    inputSnapshot: run.inputSnapshot,
    output: run.output,
    drafts: run.drafts,
    ...patch,
  };
}

/** Throws the appropriate `ApiFailure` when `branch` is drifted, recovering, or not ready. */
export function assertBranchWritable(branch: ArtifactBranchStatus | null): void {
  if (branch?.state === 'drifted') {
    throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
  }
  if (branch?.state === 'needs_recovery') {
    throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
  }
  if (branch?.state !== 'ready') {
    throw new ApiFailure('CAPABILITY_UNAVAILABLE');
  }
}

/** Performs value equality comparison between a nullable stored `JobRunExternalRef` and a polled ref. */
export function externalRefEquals(a: JobRunExternalRef | null, b: JobRunExternalRef): boolean {
  return (
    a !== null
    && a.issueNumber === b.issueNumber
    && a.issueUrl === b.issueUrl
    && a.taskId === b.taskId
    && a.taskUrl === b.taskUrl
    && a.pullNumber === b.pullNumber
    && a.pullUrl === b.pullUrl
  );
}

/** Extracts a secret-redacted, bounded (`<= 4,000` chars) error detail string from `error`. */
export function safeErrorDetail(error: unknown, fallback: string): string {
  const raw = error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : fallback;
  return redactForbiddenSecrets(raw).text.slice(0, 4_000);
}

/** Computes the SHA-256 idempotency fingerprint for a manual `runNow` request. */
export function manualRequestFingerprint(connectionId: string, jobId: string): string {
  return createHash('sha256').update(JSON.stringify({ op: 'runNow', connectionId, jobId })).digest('hex');
}

/** Builds OpenTelemetry span attributes for `github_managed` job launch and poll spans. */
export const githubRunSpanAttrs = (
  run: Pick<HydratedJobRun, 'connectionId' | 'jobId' | 'runKey' | 'trigger' | 'model'>,
) => ({
  'connection.id': run.connectionId,
  'job.id': run.jobId,
  'execution.id': run.runKey,
  'job.runtime': 'github_managed' as const,
  'job.trigger': run.trigger,
  'session.model': run.model,
});

/** Dependencies required to construct {@link createJobSlotClaims}. */
export interface JobSlotClaimsDeps {
  store: JobSchedulerDeps['store'];
  artifacts: Pick<ArtifactGitHubService, 'commitArtifacts' | 'getBranchStatus'>;
  sync: Pick<JobSchedulerDeps['sync'], 'syncConnection'>;
  factoryManaged: FactoryManagedJobExecutor;
  githubManaged: GitHubManagedJobExecutor;
  instanceId: string;
  leaseDurationMs: number;
  maxConcurrentLocalRuns: number;
  now: () => number;
  nextSchedulerRequestId: (prefix: string) => string;
  activeLocalControllerCount: () => number;
  githubRunSpanContexts: Map<string, SpanContext>;
}

/** Claimed slot and CAS run-transition helpers returned by {@link createJobSlotClaims}. */
export interface JobSlotClaims {
  isBranchReady(requester: Requester, connectionId: string): boolean;
  checkJobRuntimeAvailability(
    requester: Requester,
    connectionId: string,
    job: Pick<HydratedJobRecord, 'contract'>,
  ): Promise<void>;
  commitRunTransition(params: {
    requester: Requester;
    connectionId: string;
    jobId: string;
    runKey: string;
    baseRequestId: string;
    commitMessage: string;
    buildNextDoc: (current: HydratedJobRun) => JobRunYamlDocument | null;
  }): Promise<HydratedJobRun | null>;
  failRunningRun(params: {
    requester: Requester;
    connectionId: string;
    jobId: string;
    runKey: string;
    baseRequestId: string;
    commitMessage: string;
    summary: string;
    errorDetail: string;
  }): Promise<void>;
  recordGitHubLaunchRef(
    requester: Requester,
    connectionId: string,
    jobId: string,
    runKey: string,
    launched: { issueNumber: number; issueUrl: string },
    commitMessage: string,
  ): Promise<void>;
  commitSlotClaim(params: {
    requester: Requester;
    connectionId: string;
    jobId: string;
    runKey: string;
    trigger: 'schedule' | 'manual';
    scheduledSlot: string | null;
    baseRequestId: string;
    throwOnConflict: boolean;
    checkedBlobSha: string;
    pinnedStartedMs?: number;
  }): Promise<{ job: HydratedJobRecord; run: HydratedJobRun; instructions: string } | null>;
}

/** Creates the CAS-backed job slot claimer and run-state transition writer. */
export function createJobSlotClaims(deps: JobSlotClaimsDeps): JobSlotClaims {
  const {
    store,
    artifacts,
    sync,
    factoryManaged,
    githubManaged,
    instanceId,
    leaseDurationMs,
    maxConcurrentLocalRuns,
    now,
    nextSchedulerRequestId,
    activeLocalControllerCount,
    githubRunSpanContexts,
  } = deps;

  function isBranchReady(requester: Requester, connectionId: string): boolean {
    return artifacts.getBranchStatus(requester, connectionId)?.state === 'ready';
  }

  async function checkJobRuntimeAvailability(
    requester: Requester,
    connectionId: string,
    job: Pick<HydratedJobRecord, 'contract'>,
  ): Promise<void> {
    if (job.contract.runtime === 'factory_managed') {
      await factoryManaged.checkAvailability(requester, connectionId, job);
      return;
    }
    if (job.contract.runtime === 'github_managed') {
      await githubManaged.checkAvailability(requester, connectionId, job);
      return;
    }
    throw new ApiFailure('CAPABILITY_UNAVAILABLE');
  }

  function buildClaimDoc(params: {
    job: HydratedJobRecord;
    runKey: string;
    trigger: 'schedule' | 'manual';
    scheduledSlot: string | null;
    startedMs: number;
  }): JobRunYamlDocument {
    const { job, runKey, trigger, scheduledSlot, startedMs } = params;
    return {
      schemaVersion: 1,
      kind: 'software-factory-job-run',
      jobId: job.jobId,
      runKey,
      runNumber: nextRunNumber(job),
      trigger,
      scheduledSlot,
      version: job.currentVersion,
      claimedByInstanceId: instanceId,
      leaseExpiresAt: new Date(startedMs + leaseDurationMs).toISOString(),
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: null,
      durationSec: 0,
      runtime: job.contract.runtime,
      model: job.contract.model,
      reasoningEffort: job.contract.reasoningEffort,
      outputPolicy: job.contract.outputPolicy,
      credits: null,
      outcome: 'running',
      summary: 'Run started.',
      errorDetail: null,
      externalRef: null,
      inputSnapshot: null,
      output: null,
      drafts: [],
    };
  }

  async function commitRunTransition(params: {
    requester: Requester;
    connectionId: string;
    jobId: string;
    runKey: string;
    baseRequestId: string;
    commitMessage: string;
    buildNextDoc: (current: HydratedJobRun) => JobRunYamlDocument | null;
  }): Promise<HydratedJobRun | null> {
    const { requester, connectionId, jobId, runKey, baseRequestId, commitMessage, buildNextDoc } = params;
    const path = runFilePath(jobId, runKey);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = store.getJobRun(connectionId, jobId, runKey);
      if (!current || current.outcome !== 'running') return current ?? null;

      const nextDoc = buildNextDoc(current);
      if (!nextDoc) return current;

      const bytes = serializeJobRunYaml(nextDoc);
      const expectedBaseSha = store.getBranchSync(connectionId)?.syncedHeadSha ?? null;
      const requestId = attempt === 0 ? baseRequestId : `${baseRequestId}-cas-${attempt}`;

      try {
        const committed = await artifacts.commitArtifacts(requester, connectionId, {
          scopeId: jobId,
          namespace: 'jobs',
          requestId,
          primaryPath: path,
          files: [
            {
              repositoryPath: path,
              displayName: `${runKey}.yaml`,
              mimeType: YAML_MIME_TYPE,
              bytes,
            },
          ],
          commitMessage,
          expectedBaseSha,
        });

        store.upsertJobRun(connectionId, committed.fileShas[path]!, nextDoc);
        store.setBranchSync({
          connectionId,
          userId: requester.id,
          syncedHeadSha: committed.commitSha,
          lastSyncedAt: now(),
          syncErrorCode: null,
        });
        if (current.outcome === 'running' && nextDoc.outcome !== 'running') {
          if (current.runtime !== 'byoc') {
            recordJobFinished(nextDoc.outcome, current.runtime, nextDoc.durationSec, {
              'job.id': jobId,
              'execution.id': runKey,
              'connection.id': connectionId,
            });
          }
          githubRunSpanContexts.delete(runExecutionKey(connectionId, jobId, runKey));
        }
        return store.getJobRun(connectionId, jobId, runKey)!;
      } catch (error) {
        if (!(error instanceof ArtifactStaleHeadError)) {
          throw error;
        }
        if (attempt > 0) {
          return null;
        }
        const synced = await sync.syncConnection(requester, connectionId, { force: true });
        if (synced.branch?.state !== 'ready') {
          return null;
        }
      }
    }

    /* c8 ignore next */
    return null;
  }

  async function failRunningRun(params: {
    requester: Requester;
    connectionId: string;
    jobId: string;
    runKey: string;
    baseRequestId: string;
    commitMessage: string;
    summary: string;
    errorDetail: string;
  }): Promise<void> {
    const finishedMs = now();
    await commitRunTransition({
      requester: params.requester,
      connectionId: params.connectionId,
      jobId: params.jobId,
      runKey: params.runKey,
      baseRequestId: params.baseRequestId,
      commitMessage: params.commitMessage,
      buildNextDoc: (current) =>
        toRunYamlDocument(current, {
          finishedAt: new Date(finishedMs).toISOString(),
          durationSec: computeDurationSec(current.startedAt, finishedMs),
          outcome: 'failed',
          summary: params.summary,
          errorDetail: params.errorDetail,
        }),
    });
  }

  async function recordGitHubLaunchRef(
    requester: Requester,
    connectionId: string,
    jobId: string,
    runKey: string,
    launched: { issueNumber: number; issueUrl: string },
    commitMessage: string,
  ): Promise<void> {
    const nextRef: JobRunExternalRef = {
      issueNumber: launched.issueNumber,
      issueUrl: launched.issueUrl,
      taskId: null,
      taskUrl: null,
      pullNumber: null,
      pullUrl: null,
    };
    await commitRunTransition({
      requester,
      connectionId,
      jobId,
      runKey,
      baseRequestId: nextSchedulerRequestId(`launch:${runKey}:${instanceId}`),
      commitMessage,
      buildNextDoc: (current) =>
        current.externalRef?.issueNumber === launched.issueNumber
          ? null
          : toRunYamlDocument(current, { externalRef: nextRef }),
    });
  }

  async function commitSlotClaim(params: {
    requester: Requester;
    connectionId: string;
    jobId: string;
    runKey: string;
    trigger: 'schedule' | 'manual';
    scheduledSlot: string | null;
    baseRequestId: string;
    throwOnConflict: boolean;
    checkedBlobSha: string;
    pinnedStartedMs?: number;
  }): Promise<{ job: HydratedJobRecord; run: HydratedJobRun; instructions: string } | null> {
    const {
      requester,
      connectionId,
      jobId,
      runKey,
      trigger,
      scheduledSlot,
      baseRequestId,
      throwOnConflict,
      pinnedStartedMs,
    } = params;
    const path = runFilePath(jobId, runKey);
    const failOrYield = (code: ApiFailure['code']): null => {
      if (throwOnConflict) throw new ApiFailure(code);
      return null;
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const job = store.getJob(requester.id, connectionId, jobId);
      if (!job || (trigger === 'schedule' && job.status !== 'active')) {
        return failOrYield('NOT_FOUND');
      }
      // A scheduled minute belongs to the definition that produced it. Re-evaluate edits on the next tick.
      const changed = job.blobSha !== params.checkedBlobSha;
      if (trigger === 'schedule' && changed) return null;

      if (store.getJobRun(connectionId, jobId, runKey)) {
        return failOrYield('JOB_RUN_ALREADY_ACTIVE');
      }

      const currentMs = now();
      if (hasActiveRun(job, currentMs, store.hasPendingCompletionForJob(connectionId, jobId))) {
        return failOrYield('JOB_RUN_ALREADY_ACTIVE');
      }

      // Pin the claim to this same projection, not a newer head synced during the availability check.
      const expectedBaseSha = store.getBranchSync(connectionId)?.syncedHeadSha ?? null;
      if (attempt > 0 || changed) {
        await checkJobRuntimeAvailability(requester, connectionId, job);
        if (store.getJobRun(connectionId, jobId, runKey)) {
          return failOrYield('JOB_RUN_ALREADY_ACTIVE');
        }
        if (
          trigger === 'schedule'
          && job.contract.runtime === 'factory_managed'
          && activeLocalControllerCount() >= maxConcurrentLocalRuns
        ) {
          return null;
        }
      }

      const versionDoc = job.versions.find((item) => item.version === job.currentVersion);
      if (!versionDoc) {
        return failOrYield('JOB_INVALID_YAML');
      }

      const startedMs = attempt === 0 && pinnedStartedMs !== undefined ? pinnedStartedMs : currentMs;
      const claimDoc = buildClaimDoc({
        job,
        runKey,
        trigger,
        scheduledSlot,
        startedMs,
      });
      const bytes = serializeJobRunYaml(claimDoc);
      const requestId = attempt === 0 ? baseRequestId : `${baseRequestId}-cas-${attempt}`;

      try {
        const committed = await artifacts.commitArtifacts(requester, connectionId, {
          scopeId: jobId,
          namespace: 'jobs',
          requestId,
          primaryPath: path,
          files: [
            {
              repositoryPath: path,
              displayName: `${runKey}.yaml`,
              mimeType: YAML_MIME_TYPE,
              bytes,
            },
          ],
          commitMessage: `Start job ${jobId} run ${runKey}`,
          expectedBaseSha,
        });

        store.upsertJobRun(connectionId, committed.fileShas[path]!, claimDoc);
        store.setBranchSync({
          connectionId,
          userId: requester.id,
          syncedHeadSha: committed.commitSha,
          lastSyncedAt: now(),
          syncErrorCode: null,
        });
        store.clearScheduleProblem(connectionId, jobId);
        if (job.contract.runtime !== 'byoc') recordJobStarted(job.contract.runtime);
        return { job, run: store.getJobRun(connectionId, jobId, runKey)!, instructions: versionDoc.instructions };
      } catch (error) {
        if (!(error instanceof ArtifactStaleHeadError)) {
          throw error;
        }
        const synced = await sync.syncConnection(requester, connectionId, { force: true });
        if (throwOnConflict) {
          assertBranchWritable(synced.branch);
        } else if (synced.branch?.state !== 'ready') {
          return null;
        }

        if (store.getJobRun(connectionId, jobId, runKey)) {
          return failOrYield('JOB_RUN_ALREADY_ACTIVE');
        }
        if (attempt > 0) {
          return failOrYield('JOB_CHANGED');
        }
      }
    }

    /* c8 ignore next */
    return null;
  }

  return {
    isBranchReady,
    checkJobRuntimeAvailability,
    commitRunTransition,
    failRunningRun,
    recordGitHubLaunchRef,
    commitSlotClaim,
  };
}
