import type { SpanContext } from '@opentelemetry/api';
import type { Requester } from '../../../../shared/core/types.js';
import { ApiFailure } from '../../../core/http/problems.js';
import {
  domainOperation,
  observeScheduler,
  withGitHubJobExecuteSpan,
} from '../../../core/telemetry/domain.js';
import { logEvent } from '../../../core/telemetry/logger.js';
import {
  DEFINITE_GITHUB_LAUNCH_REFUSALS,
  MAX_GITHUB_RUN_SPAN_CONTEXTS,
} from '../constants.js';
import type {
  FactoryManagedJobExecutor,
  GitHubManagedJobExecutor,
  HydratedJobRecord,
  HydratedJobRun,
  JobSchedulerDeps,
} from '../types.js';
import {
  computeDurationSec,
  githubRunSpanAttrs,
  ignoreError,
  runExecutionKey,
  safeErrorDetail,
  toRunYamlDocument,
  type JobSlotClaims,
} from './slot-claims.js';

/** Dependencies required to construct {@link createJobExecutionRunner}. */
export interface JobExecutionRunnerDeps {
  store: Pick<
    JobSchedulerDeps['store'],
    | 'getJobRun'
    | 'savePendingCompletion'
    | 'deletePendingCompletion'
    | 'recordPendingCompletionAttempt'
  >;
  factoryManaged: FactoryManagedJobExecutor;
  githubManaged: GitHubManagedJobExecutor;
  slotClaims: Pick<JobSlotClaims, 'commitRunTransition' | 'failRunningRun' | 'recordGitHubLaunchRef'>;
  instanceId: string;
  maxConcurrentLocalRuns: number;
  now: () => number;
  isClosed: () => boolean;
  nextSchedulerRequestId: (prefix: string) => string;
  activeLocalControllers: Map<string, AbortController>;
  activeBackgroundRuns: Set<string>;
  githubRunSpanContexts: Map<string, SpanContext>;
}

/** Background job execution dispatcher and local concurrency semaphore returned by {@link createJobExecutionRunner}. */
export interface JobExecutionRunner {
  rememberGitHubRunSpanContext(key: string, spanContext: SpanContext): void;
  launchAndRecordGitHubRun(params: {
    requester: Requester;
    connectionId: string;
    job: HydratedJobRecord;
    run: HydratedJobRun;
    instructions: string;
  }): Promise<void>;
  dispatchClaimedRun(
    requester: Requester,
    connectionId: string,
    job: HydratedJobRecord,
    run: HydratedJobRun,
    instructions: string,
  ): void;
  stopAndDrain(activeTick: Promise<void> | undefined): Promise<void>;
}

/** Creates the background execution runner, local concurrency semaphore, and scheduler gauge observer. */
export function createJobExecutionRunner(deps: JobExecutionRunnerDeps): JobExecutionRunner {
  const {
    store,
    factoryManaged,
    githubManaged,
    slotClaims,
    instanceId,
    maxConcurrentLocalRuns,
    now,
    isClosed,
    nextSchedulerRequestId,
    activeLocalControllers,
    activeBackgroundRuns,
    githubRunSpanContexts,
  } = deps;

  let activeLocalExecutions = 0;
  const localWaiters: Array<() => void> = [];
  const inFlightTasks = new Set<Promise<void>>();
  const stopObserving = observeScheduler(() => ({
    queued: localWaiters.length,
    inFlight: Math.max(0, activeBackgroundRuns.size - localWaiters.length),
  }));

  function rememberGitHubRunSpanContext(key: string, spanContext: SpanContext): void {
    if (githubRunSpanContexts.has(key)) return;
    if (githubRunSpanContexts.size >= MAX_GITHUB_RUN_SPAN_CONTEXTS) {
      const oldestKey = githubRunSpanContexts.keys().next().value;
      if (oldestKey !== undefined) githubRunSpanContexts.delete(oldestKey);
    }
    githubRunSpanContexts.set(key, spanContext);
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
            await slotClaims
              .failRunningRun({
                requester,
                connectionId,
                jobId: job.jobId,
                runKey: run.runKey,
                baseRequestId: nextSchedulerRequestId(`finish:${run.runKey}:${instanceId}`),
                commitMessage: `Fail GitHub launch for job ${job.jobId} run ${run.runKey}`,
                summary: 'Failed to launch GitHub Copilot job.',
                errorDetail: safeErrorDetail(error, 'Failed to launch GitHub Copilot job.'),
              })
              .catch(ignoreError);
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
          await slotClaims.recordGitHubLaunchRef(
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
          result = await domainOperation(
            'job.execute',
            {
              'connection.id': connectionId,
              'job.id': job.jobId,
              'execution.id': run.runKey,
              'job.runtime': 'factory_managed',
              'job.trigger': run.trigger,
              'session.model': job.contract.model,
            },
            () =>
              factoryManaged.execute(
                {
                  requester,
                  connectionId,
                  job,
                  version: run.version,
                  instructions,
                  runKey: run.runKey,
                },
                controller.signal,
              ),
          );
        } catch (error) {
          if (!isClosed() && !controller.signal.aborted) {
            await slotClaims.failRunningRun({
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
          if (isClosed() || controller.signal.aborted) return;

          try {
            const committed = await slotClaims.commitRunTransition({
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

  async function stopAndDrain(activeTick: Promise<void> | undefined): Promise<void> {
    stopObserving();
    for (const controller of activeLocalControllers.values()) {
      controller.abort();
    }
    await Promise.allSettled([activeTick, ...inFlightTasks]);
    githubRunSpanContexts.clear();
  }

  return {
    rememberGitHubRunSpanContext,
    launchAndRecordGitHubRun,
    dispatchClaimedRun,
    stopAndDrain,
  };
}
