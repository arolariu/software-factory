import { createHash, randomBytes } from 'node:crypto';
import type { SpanContext } from '@opentelemetry/api';
import type { ArtifactBranchStatus } from '../../shared/artifacts.js';
import type { JobExecutionDto, TriggerJobRunRequest } from '../../shared/api/job-schemas.js';
import { dueSlotsInWindow, formatUtcSlotKey } from '../../shared/jobs-cron.js';
import {
  redactForbiddenSecrets,
  serializeJobRunYaml,
  type JobRunExternalRef,
  type JobRunYamlDocument,
} from '../../shared/jobs-schema.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import { logEvent } from '../telemetry/logger.js';
import {
  domainOperation,
  observeScheduler,
  recordJobFinished,
  recordJobStarted,
  withGitHubJobExecuteSpan,
} from '../telemetry/domain.js';
import {
  ArtifactStaleHeadError,
  type ArtifactGitHubService,
} from '../repositories/artifact-github.js';
import { toJobExecutionDto } from './crud.js';
import type { FactoryManagedJobExecutor } from './factory-managed.js';
import type { GitHubManagedJobExecutor } from './github-managed.js';
import type { HydratedJobRecord, HydratedJobRun, JobStore } from './store.js';
import type { JobConnectionInfo, JobSyncService } from './sync.js';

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

const DEFAULT_CATCH_UP_WINDOW_MS = 10 * 60_000;
const DEFAULT_LEASE_DURATION_MS = 45 * 60_000;
const DEFAULT_MAX_CONCURRENT_LOCAL_RUNS = 2;
const DEFAULT_IDLE_SYNC_INTERVAL_MS = 5 * 60_000;
const MAX_IDEMPOTENCY_ENTRIES = 512;
const MAX_GITHUB_RUN_SPAN_CONTEXTS = 1_000;
const MAX_EXPIRED_POLL_FAILURES = 3;
const YAML_MIME_TYPE = 'application/x-yaml';
const RESTART_ERROR_DETAIL = 'Factory server restarted while job was running.';
const LEASE_EXPIRED_ERROR_DETAIL = 'Execution lease expired before completion.';
const POLL_RECOVERY_ERROR_DETAIL = 'Unable to reconcile GitHub Copilot task outcome after lease expiry.';
const DEFINITE_GITHUB_LAUNCH_REFUSALS = new Set<ApiFailure['code']>([
  'CAPABILITY_UNAVAILABLE',
  'ACCESS_DENIED',
  'NOT_FOUND',
  'INVALID_REQUEST',
  'AUTH_REQUIRED',
  'COPILOT_REAUTH_REQUIRED',
  'GRANT_REAUTH_REQUIRED',
]);
const DEFINITE_POLL_FAILURE_CODES = new Set<ApiFailure['code']>([
  'NOT_FOUND',
  'ACCESS_DENIED',
  'AUTH_REQUIRED',
  'COPILOT_REAUTH_REQUIRED',
  'GRANT_REAUTH_REQUIRED',
  'CAPABILITY_UNAVAILABLE',
]);

const runFilePath = (jobId: string, runKey: string) => `jobs/${jobId}/runs/${runKey}.yaml`;
const runExecutionKey = (connectionId: string, jobId: string, runKey: string) =>
  `${connectionId}\0${jobId}\0${runKey}`;
const ignoreError = () => {};

interface ManualIdempotencyEntry {
  fingerprint: string;
  promise: Promise<JobExecutionDto> | undefined;
  pinnedClaim: { runKey: string; startedMs: number } | undefined;
}

function formatUtcSec(epochMs: number): string {
  const date = new Date(epochMs);
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0');
  const mo = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}${mo}${dd}T${hh}${mi}${ss}Z`;
}

function computeDurationSec(startedAt: string, finishedMs: number): number {
  return Math.max(0, Math.round((finishedMs - Date.parse(startedAt)) / 1_000));
}

function isLeaseExpired(run: Pick<HydratedJobRun, 'leaseExpiresAt'>, nowMs: number): boolean {
  return nowMs > Date.parse(run.leaseExpiresAt);
}

function hasActiveRun(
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

function nextRunNumber(job: Pick<HydratedJobRecord, 'runs'>): number {
  return job.runs.reduce((maxNumber, run) => Math.max(maxNumber, run.runNumber), 0) + 1;
}

function toRunYamlDocument(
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

function assertBranchWritable(branch: ArtifactBranchStatus | null): void {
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

function externalRefEquals(a: JobRunExternalRef | null, b: JobRunExternalRef): boolean {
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

function safeErrorDetail(error: unknown, fallback: string): string {
  const raw = error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : fallback;
  return redactForbiddenSecrets(raw).text.slice(0, 4_000);
}

function manualRequestFingerprint(connectionId: string, jobId: string): string {
  return createHash('sha256').update(JSON.stringify({ op: 'runNow', connectionId, jobId })).digest('hex');
}

export function createJobScheduler(deps: JobSchedulerDeps): JobScheduler {
  const {
    store,
    artifacts,
    sync,
    factoryManaged,
    githubManaged,
    listConnections,
  } = deps;
  const now = deps.now ?? Date.now;
  const randomHex = deps.randomHex ?? ((bytes: number) => randomBytes(bytes).toString('hex'));
  const maxConcurrentLocalRuns = deps.maxConcurrentLocalRuns ?? DEFAULT_MAX_CONCURRENT_LOCAL_RUNS;
  const catchUpWindowMs = deps.catchUpWindowMs ?? DEFAULT_CATCH_UP_WINDOW_MS;
  const leaseDurationMs = deps.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  const idleSyncIntervalMs = deps.idleSyncIntervalMs ?? DEFAULT_IDLE_SYNC_INTERVAL_MS;
  const instanceId = store.instanceId();
  const nextSchedulerRequestId = (prefix: string) => `${prefix}:${randomHex(4)}`;

  let closed = false;
  let activeTick: Promise<void> | undefined;
  let activeLocalExecutions = 0;
  const localWaiters: Array<() => void> = [];
  const activeLocalControllers = new Map<string, AbortController>();
  const activeBackgroundRuns = new Set<string>();
  const inFlightTasks = new Set<Promise<void>>();
  const stopObserving = observeScheduler(() => ({
    queued: localWaiters.length,
    inFlight: Math.max(0, activeBackgroundRuns.size - localWaiters.length),
  }));
  const manualIdempotency = new Map<string, ManualIdempotencyEntry>();
  const lastSyncByConnection = new Map<string, number>();
  const expiredPollFailures = new Map<string, number>();
  const githubRunSpanContexts = new Map<string, SpanContext>();

  const githubRunSpanAttrs = (
    run: Pick<HydratedJobRun, 'connectionId' | 'jobId' | 'runKey' | 'trigger' | 'model'>,
  ) => ({
    'connection.id': run.connectionId,
    'job.id': run.jobId,
    'execution.id': run.runKey,
    'job.runtime': 'github_managed' as const,
    'job.trigger': run.trigger,
    'session.model': run.model,
  });

  function rememberGitHubRunSpanContext(key: string, spanContext: SpanContext): void {
    if (githubRunSpanContexts.has(key)) return;
    if (githubRunSpanContexts.size >= MAX_GITHUB_RUN_SPAN_CONTEXTS) {
      const oldestKey = githubRunSpanContexts.keys().next().value;
      if (oldestKey !== undefined) githubRunSpanContexts.delete(oldestKey);
    }
    githubRunSpanContexts.set(key, spanContext);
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

  async function resolveConnection(
    requester: Requester,
    connectionId: string,
  ): Promise<JobConnectionInfo | undefined> {
    if (deps.getConnection) {
      return deps.getConnection(requester, connectionId);
    }
    const connections = await listConnections(requester);
    return connections.find((item) => item.id === connectionId);
  }

  function isBranchReady(requester: Requester, connectionId: string): boolean {
    return artifacts.getBranchStatus(requester, connectionId)?.state === 'ready';
  }

  function trackBackground(key: string, work: () => Promise<void>): void {
    activeBackgroundRuns.add(key);
    const task = Promise.resolve()
      .then(work)
      .catch(ignoreError)
      .finally(() => {
        activeBackgroundRuns.delete(key);
        inFlightTasks.delete(task);
      });
    inFlightTasks.add(task);
  }

  async function acquireLocalSlot(signal: AbortSignal): Promise<void> {
    if (activeLocalExecutions < maxConcurrentLocalRuns) {
      activeLocalExecutions += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener('abort', onAbort);
        activeLocalExecutions += 1;
        resolve();
      };
      const onAbort = () => {
        localWaiters.splice(localWaiters.indexOf(grant), 1);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      localWaiters.push(grant);
    });
  }

  function releaseLocalSlot(): void {
    activeLocalExecutions = Math.max(0, activeLocalExecutions - 1);
    while (activeLocalExecutions < maxConcurrentLocalRuns && localWaiters.length > 0) {
      localWaiters.shift()!();
    }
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
      buildNextDoc: (current) => toRunYamlDocument(current, {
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
      buildNextDoc: (current) => (
        current.externalRef?.issueNumber === launched.issueNumber
          ? null
          : toRunYamlDocument(current, { externalRef: nextRef })
      ),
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
    let lastCheckedBlobSha = params.checkedBlobSha;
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

      if (store.getJobRun(connectionId, jobId, runKey)) {
        return failOrYield('JOB_RUN_ALREADY_ACTIVE');
      }

      const currentMs = now();
      if (hasActiveRun(job, currentMs, store.hasPendingCompletionForJob(connectionId, jobId))) {
        return failOrYield('JOB_RUN_ALREADY_ACTIVE');
      }

      if (attempt > 0 || job.blobSha !== lastCheckedBlobSha) {
        await checkJobRuntimeAvailability(requester, connectionId, job);
        lastCheckedBlobSha = job.blobSha;
        if (store.getJobRun(connectionId, jobId, runKey)) {
          return failOrYield('JOB_RUN_ALREADY_ACTIVE');
        }
        if (
          trigger === 'schedule'
          && job.contract.runtime === 'factory_managed'
          && activeLocalControllers.size >= maxConcurrentLocalRuns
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

  async function launchAndRecordGitHubRun(params: {
    requester: Requester;
    connectionId: string;
    job: HydratedJobRecord;
    run: HydratedJobRun;
    instructions: string;
  }): Promise<void> {
    const { requester, connectionId, job, run, instructions } = params;
    const key = runExecutionKey(connectionId, job.jobId, run.runKey);
    const existingCtx = githubRunSpanContexts.get(key);
    await withGitHubJobExecuteSpan(
      githubRunSpanAttrs(run),
      { links: existingCtx ? [{ context: existingCtx }] : [] },
      async (span) => {
        rememberGitHubRunSpanContext(key, span.spanContext());
        let launched: { issueNumber: number; issueUrl: string };
        try {
          launched = await githubManaged.launch({
            requester,
            connectionId,
            job,
            runKey: run.runKey,
            instructions,
            startedAt: run.startedAt,
          });
        } catch (error) {
          if (error instanceof ApiFailure && DEFINITE_GITHUB_LAUNCH_REFUSALS.has(error.code)) {
            await failRunningRun({
              requester,
              connectionId,
              jobId: job.jobId,
              runKey: run.runKey,
              baseRequestId: nextSchedulerRequestId(`finish:${run.runKey}:${instanceId}`),
              commitMessage: `Fail GitHub launch for job ${job.jobId} run ${run.runKey}`,
              summary: 'Failed to launch GitHub Copilot job.',
              errorDetail: safeErrorDetail(error, 'Failed to launch GitHub Copilot job.'),
            }).catch(ignoreError);
          } else {
            logEvent('warn', 'GITHUB_JOB_LAUNCH_UNCERTAIN', {
              'connection.id': connectionId,
              'job.id': job.jobId,
              'execution.id': run.runKey,
              'reason.code': 'GITHUB_JOB_LAUNCH_UNCERTAIN',
              reasonCode: 'GITHUB_JOB_LAUNCH_UNCERTAIN',
            });
          }
          return;
        }

        try {
          await recordGitHubLaunchRef(
            requester,
            connectionId,
            job.jobId,
            run.runKey,
            launched,
            `Record GitHub issue #${launched.issueNumber} for job ${job.jobId} run ${run.runKey}`,
          );
        } catch {
          logEvent('warn', 'GITHUB_JOB_TRACKING_FAILED', {
            'connection.id': connectionId,
            'job.id': job.jobId,
            'execution.id': run.runKey,
            'reason.code': 'GITHUB_JOB_TRACKING_FAILED',
            reasonCode: 'GITHUB_JOB_TRACKING_FAILED',
          });
        }
      },
    );
  }

  function dispatchClaimedRun(
    requester: Requester,
    connectionId: string,
    job: HydratedJobRecord,
    run: HydratedJobRun,
    instructions: string,
  ): void {
    const key = runExecutionKey(connectionId, job.jobId, run.runKey);

    if (run.runtime === 'factory_managed') {
      const controller = new AbortController();
      activeLocalControllers.set(key, controller);
      trackBackground(key, async () => {
        let acquired = false;
        let result: Awaited<ReturnType<FactoryManagedJobExecutor['execute']>>;
        try {
          await acquireLocalSlot(controller.signal);
          acquired = true;
          result = await domainOperation('job.execute', {
            'connection.id': connectionId,
            'job.id': job.jobId,
            'execution.id': run.runKey,
            'job.runtime': 'factory_managed',
            'job.trigger': run.trigger,
            'session.model': job.contract.model,
          }, () => factoryManaged.execute(
            {
              requester,
              connectionId,
              job,
              version: run.version,
              instructions,
              runKey: run.runKey,
            },
            controller.signal,
          ));
        } catch (error) {
          if (!closed && !controller.signal.aborted) {
            await failRunningRun({
              requester,
              connectionId,
              jobId: job.jobId,
              runKey: run.runKey,
              baseRequestId: nextSchedulerRequestId(`finish:${run.runKey}:${instanceId}`),
              commitMessage: `Fail job ${job.jobId} run ${run.runKey}`,
              summary: 'Job execution failed.',
              errorDetail: safeErrorDetail(error, 'Job execution failed.'),
            });
          }
          activeLocalControllers.delete(key);
          if (acquired) releaseLocalSlot();
          return;
        }

        try {
          const finishedMs = now();
          const baseRun = store.getJobRun(connectionId, job.jobId, run.runKey) ?? run;
          const finalizedDoc = toRunYamlDocument(baseRun, {
            finishedAt: new Date(finishedMs).toISOString(),
            durationSec: computeDurationSec(baseRun.startedAt, finishedMs),
            outcome: result.outcome,
            summary: result.summary,
            credits: result.credits,
            errorDetail: null,
            inputSnapshot: result.inputSnapshot,
            output: result.output,
            drafts: result.drafts,
          });
          store.savePendingCompletion({
            connectionId,
            userId: requester.id,
            jobId: job.jobId,
            runKey: run.runKey,
            runDoc: finalizedDoc,
          });
          if (closed || controller.signal.aborted) return;

          try {
            const committed = await commitRunTransition({
              requester,
              connectionId,
              jobId: job.jobId,
              runKey: run.runKey,
              baseRequestId: nextSchedulerRequestId(`finish:${run.runKey}:${instanceId}`),
              commitMessage: `Complete job ${job.jobId} run ${run.runKey}`,
              buildNextDoc: () => finalizedDoc,
            });
            if (committed && committed.outcome !== 'running') {
              store.deletePendingCompletion(connectionId, job.jobId, run.runKey);
            } else {
              store.recordPendingCompletionAttempt(connectionId, job.jobId, run.runKey);
              logEvent('warn', 'FACTORY_JOB_COMPLETION_COMMIT_FAILED', {
                'connection.id': connectionId,
                'job.id': job.jobId,
                'execution.id': run.runKey,
                'reason.code': 'FACTORY_JOB_COMPLETION_COMMIT_FAILED',
              });
            }
          } catch {
            store.recordPendingCompletionAttempt(connectionId, job.jobId, run.runKey);
            logEvent('warn', 'FACTORY_JOB_COMPLETION_COMMIT_FAILED', {
              'connection.id': connectionId,
              'job.id': job.jobId,
              'execution.id': run.runKey,
              'reason.code': 'FACTORY_JOB_COMPLETION_COMMIT_FAILED',
            });
          }
        } finally {
          activeLocalControllers.delete(key);
          if (acquired) releaseLocalSlot();
        }
      });
      return;
    }

    if (run.runtime === 'github_managed') {
      trackBackground(key, () =>
        launchAndRecordGitHubRun({
          requester,
          connectionId,
          job,
          run,
          instructions,
        }),
      );
      return;
    }

    /* c8 ignore next 2 */
    throw new ApiFailure('CAPABILITY_UNAVAILABLE');
  }

  async function flushPendingCompletions(requester: Requester): Promise<void> {
    const pendingItems = store.listPendingCompletions(requester.id);
    for (const pending of pendingItems) {
      if (!isBranchReady(requester, pending.connectionId)) continue;

      const current = store.getJobRun(pending.connectionId, pending.jobId, pending.runKey);
      if (!current || current.outcome !== 'running') {
        store.deletePendingCompletion(pending.connectionId, pending.jobId, pending.runKey);
        continue;
      }

      try {
        const committed = await commitRunTransition({
          requester,
          connectionId: pending.connectionId,
          jobId: pending.jobId,
          runKey: pending.runKey,
          baseRequestId: nextSchedulerRequestId(`flush:${pending.runKey}:${instanceId}`),
          commitMessage: `Complete job ${pending.jobId} run ${pending.runKey}`,
          buildNextDoc: () => pending.runDoc,
        });
        if (committed && committed.outcome !== 'running') {
          store.deletePendingCompletion(pending.connectionId, pending.jobId, pending.runKey);
        } else {
          store.recordPendingCompletionAttempt(pending.connectionId, pending.jobId, pending.runKey);
          logEvent('warn', 'FACTORY_JOB_COMPLETION_FLUSH_FAILED', {
            'connection.id': pending.connectionId,
            'job.id': pending.jobId,
            'execution.id': pending.runKey,
            'reason.code': 'FACTORY_JOB_COMPLETION_FLUSH_FAILED',
          });
        }
      } catch {
        store.recordPendingCompletionAttempt(pending.connectionId, pending.jobId, pending.runKey);
        logEvent('warn', 'FACTORY_JOB_COMPLETION_FLUSH_FAILED', {
          'connection.id': pending.connectionId,
          'job.id': pending.jobId,
          'execution.id': pending.runKey,
          'reason.code': 'FACTORY_JOB_COMPLETION_FLUSH_FAILED',
        });
      }
    }
  }

  async function expireRun(requester: Requester, run: HydratedJobRun): Promise<void> {
    await failRunningRun({
      requester,
      connectionId: run.connectionId,
      jobId: run.jobId,
      runKey: run.runKey,
      baseRequestId: nextSchedulerRequestId(`expire:${run.runKey}:${instanceId}`),
      commitMessage: `Expire job ${run.jobId} run ${run.runKey}`,
      summary: LEASE_EXPIRED_ERROR_DETAIL,
      errorDetail: LEASE_EXPIRED_ERROR_DETAIL,
    });
  }

  async function handlePollFailure(
    requester: Requester,
    run: HydratedJobRun,
    key: string,
    expired: boolean,
    error: unknown,
  ): Promise<void> {
    if (!expired) return;
    const isDefinite = error instanceof ApiFailure && DEFINITE_POLL_FAILURE_CODES.has(error.code);
    const failures = (expiredPollFailures.get(key) ?? 0) + 1;
    expiredPollFailures.set(key, failures);
    if (!isDefinite && failures < MAX_EXPIRED_POLL_FAILURES) return;

    expiredPollFailures.delete(key);
    await failRunningRun({
      requester,
      connectionId: run.connectionId,
      jobId: run.jobId,
      runKey: run.runKey,
      baseRequestId: nextSchedulerRequestId(`recover-poll:${run.runKey}:${instanceId}`),
      commitMessage: `Fail unreconcilable job ${run.jobId} run ${run.runKey}`,
      summary: POLL_RECOVERY_ERROR_DETAIL,
      errorDetail: POLL_RECOVERY_ERROR_DETAIL,
    }).catch(ignoreError);
  }

  async function pollGitHubRunInSpan(
    requester: Requester,
    run: HydratedJobRun,
    key: string,
    externalRef: JobRunExternalRef,
    expired: boolean,
  ): Promise<void> {
    const job = store.getJobIncludingDeleted(requester.id, run.connectionId, run.jobId);
    const jobName = job?.name ?? run.jobId;
    try {
      const polled = await githubManaged.poll({
        requester,
        connectionId: run.connectionId,
        jobName,
        outputPolicy: run.outputPolicy,
        startedAt: run.startedAt,
        externalRef,
      });

      expiredPollFailures.delete(key);

      if (polled.done) {
        const finishedMs = now();
        await commitRunTransition({
          requester,
          connectionId: run.connectionId,
          jobId: run.jobId,
          runKey: run.runKey,
          baseRequestId: nextSchedulerRequestId(`finish:${run.runKey}:${instanceId}`),
          commitMessage: `Complete job ${run.jobId} run ${run.runKey}`,
          buildNextDoc: (current) => toRunYamlDocument(current, {
            finishedAt: new Date(finishedMs).toISOString(),
            durationSec: computeDurationSec(current.startedAt, finishedMs),
            outcome: polled.outcome,
            summary: polled.summary,
            credits: polled.credits,
            errorDetail: polled.errorDetail,
            externalRef: polled.externalRef,
          }),
        });
        return;
      }

      const currentMs = now();
      const refreshThresholdMs = Math.floor(leaseDurationMs / 3);
      const needsLeaseRefresh =
        polled.externalRef.taskId !== null
        && Date.parse(run.leaseExpiresAt) - currentMs <= refreshThresholdMs;
      const nextLeaseExpiresAt = needsLeaseRefresh
        ? new Date(currentMs + leaseDurationMs).toISOString()
        : run.leaseExpiresAt;

      if (!externalRefEquals(externalRef, polled.externalRef) || needsLeaseRefresh) {
        await commitRunTransition({
          requester,
          connectionId: run.connectionId,
          jobId: run.jobId,
          runKey: run.runKey,
          baseRequestId: nextSchedulerRequestId(
            `poll:${run.runKey}:${polled.externalRef.taskId}:${polled.externalRef.pullNumber}`,
          ),
          commitMessage: `Update GitHub tracking refs for job ${run.jobId} run ${run.runKey}`,
          buildNextDoc: (current) => (
            externalRefEquals(current.externalRef, polled.externalRef)
            && current.leaseExpiresAt === nextLeaseExpiresAt
              ? null
              : toRunYamlDocument(current, {
                externalRef: polled.externalRef,
                leaseExpiresAt: nextLeaseExpiresAt,
              })
          ),
        });
      }

      if (expired && polled.externalRef.taskId === null) {
        await expireRun(requester, run);
      }
    } catch (error) {
      await handlePollFailure(requester, run, key, expired, error);
    }
  }

  async function pollGitHubRun(
    requester: Requester,
    run: HydratedJobRun,
    key: string,
    externalRef: JobRunExternalRef,
    expired: boolean,
  ): Promise<void> {
    const launchCtx = githubRunSpanContexts.get(key);
    await withGitHubJobExecuteSpan(
      githubRunSpanAttrs(run),
      { links: launchCtx ? [{ context: launchCtx }] : [] },
      () => pollGitHubRunInSpan(requester, run, key, externalRef, expired),
    );
  }

  async function pollOrExpireRunningRuns(requester: Requester): Promise<void> {
    const runningRuns = store.listRunningRuns(requester.id);
    const activeRunKeys = new Set(
      runningRuns.map((run) => runExecutionKey(run.connectionId, run.jobId, run.runKey)),
    );
    for (const trackedKey of expiredPollFailures.keys()) {
      if (!activeRunKeys.has(trackedKey)) {
        expiredPollFailures.delete(trackedKey);
      }
    }
    for (const trackedKey of githubRunSpanContexts.keys()) {
      if (!activeRunKeys.has(trackedKey) && !activeBackgroundRuns.has(trackedKey)) {
        githubRunSpanContexts.delete(trackedKey);
      }
    }

    const pendingKeys = new Set(
      store
        .listPendingCompletions(requester.id)
        .map((item) => runExecutionKey(item.connectionId, item.jobId, item.runKey)),
    );

    for (const run of runningRuns) {
      if (!isBranchReady(requester, run.connectionId)) continue;

      const key = runExecutionKey(run.connectionId, run.jobId, run.runKey);
      const expired = isLeaseExpired(run, now());
      if (activeBackgroundRuns.has(key) && !expired) continue;

      if (run.runtime === 'github_managed') {
        const shouldPoll = run.claimedByInstanceId === instanceId || expired;
        if (!shouldPoll) continue;

        if (run.externalRef?.issueNumber != null) {
          await pollGitHubRun(requester, run, key, run.externalRef, expired);
        } else if (expired) {
          const launchCtx = githubRunSpanContexts.get(key);
          await withGitHubJobExecuteSpan(
            githubRunSpanAttrs(run),
            { links: launchCtx ? [{ context: launchCtx }] : [] },
            async () => {
              try {
                const found = await githubManaged.reconcileMarkerIssue({
                  requester,
                  connectionId: run.connectionId,
                  jobId: run.jobId,
                  runKey: run.runKey,
                  startedAt: run.startedAt,
                });
                if (found !== null) {
                  await recordGitHubLaunchRef(
                    requester,
                    run.connectionId,
                    run.jobId,
                    run.runKey,
                    found,
                    `Reconcile GitHub issue #${found.issueNumber} for job ${run.jobId} run ${run.runKey}`,
                  );
                  const reconciledRef: JobRunExternalRef = {
                    issueNumber: found.issueNumber,
                    issueUrl: found.issueUrl,
                    taskId: null,
                    taskUrl: null,
                    pullNumber: null,
                    pullUrl: null,
                  };
                  await pollGitHubRunInSpan(requester, run, key, reconciledRef, expired);
                } else {
                  expiredPollFailures.delete(key);
                  await expireRun(requester, run).catch(ignoreError);
                }
              } catch (error) {
                await handlePollFailure(requester, run, key, expired, error);
              }
            },
          );
        } else {
          const job = store.getJob(requester.id, run.connectionId, run.jobId);
          const versionDoc = job?.versions.find((item) => item.version === run.version);
          if (!job || !versionDoc) continue;
          await launchAndRecordGitHubRun({
            requester,
            connectionId: run.connectionId,
            job,
            run,
            instructions: versionDoc.instructions,
          });
        }
        continue;
      }

      if (expired && !pendingKeys.has(key)) {
        await expireRun(requester, run).catch(ignoreError);
      }
    }
  }

  async function claimAndDispatchDueJobs(requester: Requester): Promise<void> {
    const activeJobs = store.listActiveJobsForUser(requester.id);
    for (const job of activeJobs) {
      if (!isBranchReady(requester, job.connectionId)) continue;

      // Never fall back from byoc to any other runtime (ADR 0010).
      if (job.contract.runtime === 'byoc') continue;
      if (job.contract.runtime === 'factory_managed' && job.contract.outputPolicy === 'draft_pr') continue;
      if (job.contract.runtime === 'github_managed' && job.contract.outputPolicy !== 'draft_pr') continue;

      if (
        job.contract.runtime === 'factory_managed'
        && activeLocalControllers.size >= maxConcurrentLocalRuns
      ) {
        continue;
      }

      const currentMs = now();
      if (hasActiveRun(job, currentMs, store.hasPendingCompletionForJob(job.connectionId, job.jobId))) {
        continue;
      }

      const createdAtMs = Date.parse(job.createdAt);
      const windowStartMs = Number.isFinite(createdAtMs)
        ? Math.max(currentMs - catchUpWindowMs, createdAtMs)
        : currentMs - catchUpWindowMs;
      const dueSlots = dueSlotsInWindow(
        job.contract.cron,
        job.contract.timezone,
        windowStartMs,
        currentMs,
      );
      if (dueSlots.length === 0) continue;

      const latestSlotMs = dueSlots[dueSlots.length - 1]!;
      const runKey = `sched-${formatUtcSlotKey(latestSlotMs)}`;
      if (store.getJobRun(job.connectionId, job.jobId, runKey)) continue;

      try {
        await checkJobRuntimeAvailability(requester, job.connectionId, job);

        const claimed = await domainOperation('job.schedule', {
          'connection.id': job.connectionId,
          'job.id': job.jobId,
          'execution.id': runKey,
          'job.runtime': job.contract.runtime,
          'job.trigger': 'schedule',
        }, () => commitSlotClaim({
          requester,
          connectionId: job.connectionId,
          jobId: job.jobId,
          runKey,
          trigger: 'schedule',
          scheduledSlot: new Date(latestSlotMs).toISOString(),
          baseRequestId: nextSchedulerRequestId(`claim:${runKey}:${instanceId}`),
          throwOnConflict: false,
          checkedBlobSha: job.blobSha,
        }));
        if (!claimed) continue;

        dispatchClaimedRun(requester, job.connectionId, claimed.job, claimed.run, claimed.instructions);
      } catch (error) {
        const code = error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
        if (code !== 'JOB_RUN_ALREADY_ACTIVE') {
          logEvent('warn', 'SCHEDULED_JOB_SLOT_SKIPPED', {
            reasonCode: code,
            'connection.id': job.connectionId,
            'job.id': job.jobId,
            'execution.id': runKey,
          });
          store.recordScheduleProblem(job.connectionId, job.jobId, code, new Date(now()).toISOString());
        }
      }
    }
  }

  async function syncConnectionsForTick(requester: Requester): Promise<void> {
    const connections = await listConnections(requester);
    const activeConnectionIds = new Set<string>();
    for (const job of store.listActiveJobsForUser(requester.id)) {
      activeConnectionIds.add(job.connectionId);
    }
    for (const run of store.listRunningRuns(requester.id)) {
      activeConnectionIds.add(run.connectionId);
    }
    for (const pending of store.listPendingCompletions(requester.id)) {
      activeConnectionIds.add(pending.connectionId);
    }

    const currentConnectionIds = new Set<string>();
    for (const connection of connections) {
      if (connection.provider !== 'github') continue;
      currentConnectionIds.add(connection.id);
      const isActive = activeConnectionIds.has(connection.id);
      const lastSynced =
        lastSyncByConnection.get(connection.id)
        ?? store.getBranchSync(connection.id)?.lastSyncedAt
        ?? undefined;
      if (!isActive && lastSynced !== undefined && now() - lastSynced < idleSyncIntervalMs) {
        continue;
      }
      try {
        await sync.syncConnection(requester, connection.id);
      } catch {
        // Error code is already persisted in job_branch_sync; continue syncing remaining connections.
      }
      lastSyncByConnection.set(connection.id, now());
    }

    for (const trackedId of lastSyncByConnection.keys()) {
      if (!currentConnectionIds.has(trackedId)) {
        lastSyncByConnection.delete(trackedId);
      }
    }
  }

  async function runTick(requester: Requester): Promise<void> {
    await domainOperation('job.tick', {}, async () => {
      await syncConnectionsForTick(requester);
      await flushPendingCompletions(requester);
      await pollOrExpireRunningRuns(requester);
      if (!closed) {
        await claimAndDispatchDueJobs(requester);
      }
    });
  }

  return {
    async runNow(requester, connectionId, jobId, input) {
      const connection = await resolveConnection(requester, connectionId);
      if (!connection) {
        throw new ApiFailure('NOT_FOUND');
      }
      if (connection.provider !== 'github') {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }

      const fingerprint = manualRequestFingerprint(connectionId, jobId);
      const cacheKey = `${requester.id}\0${connectionId}\0${input.requestId}`;
      const existing = manualIdempotency.get(cacheKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new ApiFailure('REQUEST_ID_REUSED');
        }
        if (existing.promise) {
          return existing.promise;
        }
      }

      if (!existing && manualIdempotency.size >= MAX_IDEMPOTENCY_ENTRIES) {
        manualIdempotency.delete(manualIdempotency.keys().next().value!);
      }

      const entry: ManualIdempotencyEntry = existing ?? {
        fingerprint,
        promise: undefined,
        pinnedClaim: undefined,
      };
      const promise = (async (): Promise<JobExecutionDto> => {
        const { branch } = await sync.syncConnection(requester, connectionId);
        assertBranchWritable(branch);

        const job = store.getJob(requester.id, connectionId, jobId);
        if (!job) {
          throw new ApiFailure('NOT_FOUND');
        }

        // Exhaustive runtime capability check — never fall back from byoc (ADR 0010).
        await checkJobRuntimeAvailability(requester, connectionId, job);

        const currentMs = now();
        if (hasActiveRun(job, currentMs, store.hasPendingCompletionForJob(connectionId, jobId))) {
          throw new ApiFailure('JOB_RUN_ALREADY_ACTIVE');
        }

        entry.pinnedClaim ??= {
          startedMs: currentMs,
          runKey: `manual-${formatUtcSec(currentMs)}-${randomHex(3)}`,
        };
        const pinnedClaim = entry.pinnedClaim;
        const claimed = (await domainOperation('job.schedule', {
          'connection.id': connectionId,
          'job.id': jobId,
          'execution.id': pinnedClaim.runKey,
          'job.runtime': job.contract.runtime,
          'job.trigger': 'manual',
        }, () => commitSlotClaim({
          requester,
          connectionId,
          jobId,
          runKey: pinnedClaim.runKey,
          trigger: 'manual',
          scheduledSlot: null,
          baseRequestId: input.requestId,
          throwOnConflict: true,
          checkedBlobSha: job.blobSha,
          pinnedStartedMs: pinnedClaim.startedMs,
        })))!;

        dispatchClaimedRun(requester, connectionId, claimed.job, claimed.run, claimed.instructions);
        return toJobExecutionDto(claimed.run);
      })();

      entry.promise = promise;
      manualIdempotency.set(cacheKey, entry);
      try {
        return await promise;
      } catch (error) {
        entry.promise = undefined;
        throw error;
      }
    },

    async tick(requester) {
      if (closed || activeTick) return;
      const current = runTick(requester).finally(() => {
        activeTick = undefined;
      });
      activeTick = current;
      return current;
    },

    async recoverInterrupted(requester) {
      store.recoverInterrupted();
      const candidateRuns = store
        .listRunningRuns(requester.id)
        .filter((run) => run.claimedByInstanceId === instanceId);
      const pendingCompletions = store.listPendingCompletions(requester.id);
      if (candidateRuns.length === 0 && pendingCompletions.length === 0) return;

      const connectionIds = new Set<string>([
        ...candidateRuns.map((run) => run.connectionId),
        ...pendingCompletions.map((item) => item.connectionId),
      ]);
      for (const connectionId of connectionIds) {
        await sync.syncConnection(requester, connectionId).catch(ignoreError);
      }

      // Flush durable pending completions BEFORE failing crashed local runs.
      await flushPendingCompletions(requester);

      const remainingPendingKeys = new Set(
        store
          .listPendingCompletions(requester.id)
          .map((item) => runExecutionKey(item.connectionId, item.jobId, item.runKey)),
      );

      const stillRunning = store
        .listRunningRuns(requester.id)
        .filter((run) => run.claimedByInstanceId === instanceId);

      for (const run of stillRunning) {
        if (!isBranchReady(requester, run.connectionId)) continue;
        const key = runExecutionKey(run.connectionId, run.jobId, run.runKey);

        if (run.runtime === 'factory_managed') {
          if (remainingPendingKeys.has(key)) continue;
          await failRunningRun({
            requester,
            connectionId: run.connectionId,
            jobId: run.jobId,
            runKey: run.runKey,
            baseRequestId: nextSchedulerRequestId(`recover:${run.runKey}:${instanceId}`),
            commitMessage: `Mark interrupted job ${run.jobId} run ${run.runKey} failed`,
            summary: RESTART_ERROR_DETAIL,
            errorDetail: RESTART_ERROR_DETAIL,
          }).catch(ignoreError);
          continue;
        }

        if (run.runtime === 'github_managed' && run.externalRef?.issueNumber == null) {
          const job = store.getJob(requester.id, run.connectionId, run.jobId);
          const versionDoc = job?.versions.find((item) => item.version === run.version);
          if (!job || !versionDoc) continue;

          await withGitHubJobExecuteSpan(githubRunSpanAttrs(run), {}, async (span) => {
            rememberGitHubRunSpanContext(key, span.spanContext());
            try {
              const launched = await githubManaged.launch({
                requester,
                connectionId: run.connectionId,
                job,
                runKey: run.runKey,
                instructions: versionDoc.instructions,
                startedAt: run.startedAt,
              });
              await recordGitHubLaunchRef(
                requester,
                run.connectionId,
                run.jobId,
                run.runKey,
                launched,
                `Recover GitHub issue #${launched.issueNumber} for job ${run.jobId} run ${run.runKey}`,
              );
            } catch {
              // Leave running so lease expiry or next startup can reconcile.
            }
          });
        }
      }
    },

    async close() {
      closed = true;
      stopObserving();
      for (const controller of activeLocalControllers.values()) {
        controller.abort();
      }
      await Promise.allSettled([activeTick, ...inFlightTasks]);
      githubRunSpanContexts.clear();
    },
  };
}
