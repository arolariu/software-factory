import type { SpanContext } from '@opentelemetry/api';
import type { Requester } from '../../../../shared/core/types.js';
import type { JobRunExternalRef } from '../../../../shared/slices/jobs/yaml-schema.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { withGitHubJobExecuteSpan } from '../../../core/telemetry/domain.js';
import { logEvent } from '../../../core/telemetry/logger.js';
import {
  DEFINITE_POLL_FAILURE_CODES,
  LEASE_EXPIRED_ERROR_DETAIL,
  MAX_EXPIRED_POLL_FAILURES,
  POLL_RECOVERY_ERROR_DETAIL,
  RESTART_ERROR_DETAIL,
} from '../constants.js';
import type {
  GitHubManagedJobExecutor,
  HydratedJobRun,
  JobSchedulerDeps,
} from '../types.js';
import type { JobExecutionRunner } from './execution-runner.js';
import {
  computeDurationSec,
  externalRefEquals,
  githubRunSpanAttrs,
  ignoreError,
  isLeaseExpired,
  runExecutionKey,
  toRunYamlDocument,
  type JobSlotClaims,
} from './slot-claims.js';

/** Dependencies required to construct {@link createJobRecoveryCoordinator}. */
export interface JobRecoveryCoordinatorDeps {
  store: Pick<
    JobSchedulerDeps['store'],
    | 'getJob'
    | 'getJobIncludingDeleted'
    | 'getJobRun'
    | 'listRunningRuns'
    | 'listPendingCompletions'
    | 'recordPendingCompletionAttempt'
    | 'deletePendingCompletion'
    | 'recoverInterrupted'
  >;
  sync: Pick<JobSchedulerDeps['sync'], 'syncConnection'>;
  githubManaged: GitHubManagedJobExecutor;
  slotClaims: Pick<
    JobSlotClaims,
    'isBranchReady' | 'commitRunTransition' | 'failRunningRun' | 'recordGitHubLaunchRef'
  >;
  executionRunner: Pick<
    JobExecutionRunner,
    'rememberGitHubRunSpanContext' | 'launchAndRecordGitHubRun'
  >;
  instanceId: string;
  leaseDurationMs: number;
  now: () => number;
  nextSchedulerRequestId: (prefix: string) => string;
  activeBackgroundRuns: ReadonlySet<string>;
  githubRunSpanContexts: Map<string, SpanContext>;
}

/** Pending-completion flushing, remote GitHub polling/lease-expiry, and crash recovery operations. */
export interface JobRecoveryCoordinator {
  flushPendingCompletions(requester: Requester): Promise<void>;
  pollOrExpireRunningRuns(requester: Requester): Promise<void>;
  recoverInterrupted(requester: Requester): Promise<void>;
}

/** Creates the recovery coordinator flushing pending completions, polling GitHub runs, and expiring stale leases. */
export function createJobRecoveryCoordinator(deps: JobRecoveryCoordinatorDeps): JobRecoveryCoordinator {
  const {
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
  } = deps;

  const expiredPollFailures = new Map<string, number>();

  async function flushPendingCompletions(requester: Requester): Promise<void> {
    const pendingItems = store.listPendingCompletions(requester.id);
    for (const pending of pendingItems) {
      if (!slotClaims.isBranchReady(requester, pending.connectionId)) continue;

      const current = store.getJobRun(pending.connectionId, pending.jobId, pending.runKey);
      if (!current || current.outcome !== 'running') {
        store.deletePendingCompletion(pending.connectionId, pending.jobId, pending.runKey);
        continue;
      }

      try {
        const committed = await slotClaims.commitRunTransition({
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
    await slotClaims.failRunningRun({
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
    await slotClaims
      .failRunningRun({
        requester,
        connectionId: run.connectionId,
        jobId: run.jobId,
        runKey: run.runKey,
        baseRequestId: nextSchedulerRequestId(`recover-poll:${run.runKey}:${instanceId}`),
        commitMessage: `Fail unreconcilable job ${run.jobId} run ${run.runKey}`,
        summary: POLL_RECOVERY_ERROR_DETAIL,
        errorDetail: POLL_RECOVERY_ERROR_DETAIL,
      })
      .catch(ignoreError);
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
        await slotClaims.commitRunTransition({
          requester,
          connectionId: run.connectionId,
          jobId: run.jobId,
          runKey: run.runKey,
          baseRequestId: nextSchedulerRequestId(`finish:${run.runKey}:${instanceId}`),
          commitMessage: `Complete job ${run.jobId} run ${run.runKey}`,
          buildNextDoc: (current) =>
            toRunYamlDocument(current, {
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
        await slotClaims.commitRunTransition({
          requester,
          connectionId: run.connectionId,
          jobId: run.jobId,
          runKey: run.runKey,
          baseRequestId: nextSchedulerRequestId(
            `poll:${run.runKey}:${polled.externalRef.taskId}:${polled.externalRef.pullNumber}`,
          ),
          commitMessage: `Update GitHub tracking refs for job ${run.jobId} run ${run.runKey}`,
          buildNextDoc: (current) =>
            externalRefEquals(current.externalRef, polled.externalRef)
            && current.leaseExpiresAt === nextLeaseExpiresAt
              ? null
              : toRunYamlDocument(current, {
                  externalRef: polled.externalRef,
                  leaseExpiresAt: nextLeaseExpiresAt,
                }),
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
      if (!slotClaims.isBranchReady(requester, run.connectionId)) continue;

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
                  await slotClaims.recordGitHubLaunchRef(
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
          await executionRunner.launchAndRecordGitHubRun({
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

  async function recoverInterrupted(requester: Requester): Promise<void> {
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
      if (!slotClaims.isBranchReady(requester, run.connectionId)) continue;
      const key = runExecutionKey(run.connectionId, run.jobId, run.runKey);

      if (run.runtime === 'factory_managed') {
        if (remainingPendingKeys.has(key)) continue;
        await slotClaims
          .failRunningRun({
            requester,
            connectionId: run.connectionId,
            jobId: run.jobId,
            runKey: run.runKey,
            baseRequestId: nextSchedulerRequestId(`recover:${run.runKey}:${instanceId}`),
            commitMessage: `Mark interrupted job ${run.jobId} run ${run.runKey} failed`,
            summary: RESTART_ERROR_DETAIL,
            errorDetail: RESTART_ERROR_DETAIL,
          })
          .catch(ignoreError);
        continue;
      }

      if (run.runtime === 'github_managed' && run.externalRef?.issueNumber == null) {
        const job = store.getJob(requester.id, run.connectionId, run.jobId);
        const versionDoc = job?.versions.find((item) => item.version === run.version);
        if (!job || !versionDoc) continue;

        await withGitHubJobExecuteSpan(githubRunSpanAttrs(run), {}, async (span) => {
          executionRunner.rememberGitHubRunSpanContext(key, span.spanContext());
          try {
            const launched = await githubManaged.launch({
              requester,
              connectionId: run.connectionId,
              job,
              runKey: run.runKey,
              instructions: versionDoc.instructions,
              startedAt: run.startedAt,
            });
            await slotClaims.recordGitHubLaunchRef(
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
  }

  return {
    flushPendingCompletions,
    pollOrExpireRunningRuns,
    recoverInterrupted,
  };
}
