import { randomBytes } from 'node:crypto';
import type { SpanContext } from '@opentelemetry/api';
import type { Requester } from '../../../../shared/core/types.js';
import { dueSlotsInWindow, formatUtcSlotKey, isValidCron, validateTimezone } from '../../../../shared/slices/jobs/cron.js';
import type { JobExecutionDto } from '../../../../shared/slices/jobs/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { domainOperation } from '../../../core/telemetry/domain.js';
import { logEvent } from '../../../core/telemetry/logger.js';
import {
  DEFAULT_CATCH_UP_WINDOW_MS,
  DEFAULT_IDLE_SYNC_INTERVAL_MS,
  DEFAULT_LEASE_DURATION_MS,
  DEFAULT_MAX_CONCURRENT_LOCAL_RUNS,
  MAX_IDEMPOTENCY_ENTRIES,
} from '../constants.js';
import { toJobExecutionDto } from '../crud.js';
import type {
  JobConnectionInfo,
  JobScheduler,
  JobSchedulerDeps,
} from '../types.js';
import { createJobExecutionRunner } from './execution-runner.js';
import { createJobRecoveryCoordinator } from './recovery.js';
import {
  assertBranchWritable,
  createJobSlotClaims,
  formatUtcSec,
  hasActiveRun,
  manualRequestFingerprint,
} from './slot-claims.js';

export type { JobScheduler, JobSchedulerDeps };

interface ManualIdempotencyEntry {
  fingerprint: string;
  promise: Promise<JobExecutionDto> | undefined;
  pinnedClaim: { runKey: string; startedMs: number } | undefined;
}

/**
 * Creates the scheduled and manual job execution scheduler composing CAS slot claims,
 * `factory_managed` and `github_managed` execution runners, and startup/lease recovery.
 */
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
  const activeLocalControllers = new Map<string, AbortController>();
  const activeBackgroundRuns = new Set<string>();
  const githubRunSpanContexts = new Map<string, SpanContext>();
  const manualIdempotency = new Map<string, ManualIdempotencyEntry>();
  const lastSyncByConnection = new Map<string, number>();

  const slotClaims = createJobSlotClaims({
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
    activeLocalControllerCount: () => activeLocalControllers.size,
    githubRunSpanContexts,
  });

  const executionRunner = createJobExecutionRunner({
    store,
    factoryManaged,
    githubManaged,
    slotClaims,
    instanceId,
    maxConcurrentLocalRuns,
    now,
    isClosed: () => closed,
    nextSchedulerRequestId,
    activeLocalControllers,
    activeBackgroundRuns,
    githubRunSpanContexts,
  });

  const recovery = createJobRecoveryCoordinator({
    store,
    sync,
    githubManaged,
    slotClaims,
    executionRunner,
    instanceId,
    leaseDurationMs,
    now,
    nextSchedulerRequestId,
    activeBackgroundRuns,
    githubRunSpanContexts,
  });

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

  async function claimAndDispatchDueJobs(requester: Requester): Promise<void> {
    const activeJobs = store.listActiveJobsForUser(requester.id);
    for (const job of activeJobs) {
      if (!slotClaims.isBranchReady(requester, job.connectionId)) continue;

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
      const { cron, timezone } = job.contract;
      let dueSlots: number[] = [];
      let problem: string | undefined;
      let calendarError: unknown;
      try {
        if (!isValidCron(cron)) problem = 'INVALID_CRON';
        else if (!validateTimezone(timezone)) problem = 'INVALID_TIMEZONE';
        else dueSlots = dueSlotsInWindow(cron, timezone, windowStartMs, currentMs);
      } catch (error) {
        problem = 'INTERNAL_ERROR';
        calendarError = error;
      }
      if (problem) {
        logEvent('warn', 'SCHEDULED_JOB_SLOT_SKIPPED', {
          reasonCode: problem, 'connection.id': job.connectionId, 'job.id': job.jobId,
        }, calendarError);
        store.recordScheduleProblem(job.connectionId, job.jobId, problem, new Date(currentMs).toISOString());
        continue;
      }
      if (dueSlots.length === 0) continue;

      const latestSlotMs = dueSlots[dueSlots.length - 1]!;
      const runKey = `sched-${formatUtcSlotKey(latestSlotMs)}`;
      if (store.getJobRun(job.connectionId, job.jobId, runKey)) continue;

      try {
        await slotClaims.checkJobRuntimeAvailability(requester, job.connectionId, job);

        const claimed = await domainOperation(
          'job.schedule',
          {
            'connection.id': job.connectionId,
            'job.id': job.jobId,
            'execution.id': runKey,
            'job.runtime': job.contract.runtime,
            'job.trigger': 'schedule',
          },
          () =>
            slotClaims.commitSlotClaim({
              requester,
              connectionId: job.connectionId,
              jobId: job.jobId,
              runKey,
              trigger: 'schedule',
              scheduledSlot: new Date(latestSlotMs).toISOString(),
              baseRequestId: nextSchedulerRequestId(`claim:${runKey}:${instanceId}`),
              throwOnConflict: false,
              checkedBlobSha: job.blobSha,
            }),
        );
        if (!claimed) continue;

        executionRunner.dispatchClaimedRun(
          requester,
          job.connectionId,
          claimed.job,
          claimed.run,
          claimed.instructions,
        );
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
      await recovery.flushPendingCompletions(requester);
      await recovery.pollOrExpireRunningRuns(requester);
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

        await slotClaims.checkJobRuntimeAvailability(requester, connectionId, job);

        const currentMs = now();
        if (hasActiveRun(job, currentMs, store.hasPendingCompletionForJob(connectionId, jobId))) {
          throw new ApiFailure('JOB_RUN_ALREADY_ACTIVE');
        }

        entry.pinnedClaim ??= {
          startedMs: currentMs,
          runKey: `manual-${formatUtcSec(currentMs)}-${randomHex(3)}`,
        };
        const pinnedClaim = entry.pinnedClaim;
        const claimed = (await domainOperation(
          'job.schedule',
          {
            'connection.id': connectionId,
            'job.id': jobId,
            'execution.id': pinnedClaim.runKey,
            'job.runtime': job.contract.runtime,
            'job.trigger': 'manual',
          },
          () =>
            slotClaims.commitSlotClaim({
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
            }),
        ))!;

        executionRunner.dispatchClaimedRun(
          requester,
          connectionId,
          claimed.job,
          claimed.run,
          claimed.instructions,
        );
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

    recoverInterrupted: recovery.recoverInterrupted,

    async close() {
      closed = true;
      await executionRunner.stopAndDrain(activeTick);
    },
  };
}
