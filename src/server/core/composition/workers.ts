import { AsyncLocalStorage } from 'node:async_hooks';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { untilAborted } from '../../slices/issues/module.js';
import type { RunRecord } from '../../slices/runs/types.js';
import { JOBS_TICK_INTERVAL_MS, WORKER_TICK_INTERVAL_MS } from '../constants.js';
import { ApiFailure } from '../http/problems.js';
import { recordSafeFailure } from '../telemetry/errors.js';
import { logEvent } from '../telemetry/logger.js';
import type {
  CreatePortalWorkersDeps,
  PortalWorkerContext,
  PortalWorkers,
} from './types.js';

export type { CreatePortalWorkersDeps, PortalWorkerContext, PortalWorkers };

/**
 * Creates the `AsyncLocalStorage<AbortSignal>` context and abort-propagating `fetch` wrapper
 * shared by portal modules and background worker loops.
 */
export function createPortalWorkerContext(fetcher: typeof fetch = fetch): PortalWorkerContext {
  const workerSignal = new AsyncLocalStorage<AbortSignal>();
  const worker = new AbortController();
  const request: typeof fetch = (input, options) => {
    const activeSignal = workerSignal.getStore();
    return activeSignal
      ? fetcher(input, {
          ...options,
          signal: AbortSignal.any(options?.signal ? [activeSignal, options.signal] : [activeSignal]),
        })
      : fetcher(input, options);
  };
  return {
    request,
    runWithSignal: (signal, work) => workerSignal.run(signal, work),
    signal: worker.signal,
    abort: () => worker.abort(),
  };
}

/**
 * Resolves the single Factory owner principal (`management_owner`, `legacy_portal_claims`, or
 * unambiguous single-user legacy grant) for background scheduled-job execution.
 */
export function resolvePortalOwnerRequester(db: SQLite.Database): Requester | null {
  if (!db.open) return null;
  const managed = db.prepare<[], { provider: string; host: string; subject: string; registration_id: string }>(
    'SELECT provider, host, subject, registration_id FROM management_owner LIMIT 1',
  ).get();
  if (managed) {
    const owner = db.prepare<[string, string, string, string], { id: string }>(
      `SELECT i.user_id AS id FROM identities i
       JOIN delegated_grants g ON g.identity_id = i.id AND g.purpose = 'portal'
         AND g.registration_binding = ? AND g.revoked_at IS NULL
       WHERE i.provider = ? AND i.issuer = ? AND i.subject = ? LIMIT 1`,
    ).get(managed.registration_id, managed.provider, `portal:${managed.host}`, managed.subject);
    return owner ? { id: owner.id } : null;
  }
  const legacy = db.prepare<[], { id: string }>(
    'SELECT i.user_id AS id FROM legacy_portal_claims c JOIN identities i ON i.id = c.identity_id ORDER BY c.rowid ASC LIMIT 1',
  ).get();
  if (legacy) return { id: legacy.id };
  const users = db.prepare<[], { id: string }>('SELECT id FROM users ORDER BY rowid ASC LIMIT 2').all();
  if (users.length === 1) return { id: users[0]!.id };
  if (users.length > 1) {
    const portalGrants = db.prepare<[], { id: string }>(
      "SELECT DISTINCT user_id AS id FROM delegated_grants WHERE purpose = 'portal' AND revoked_at IS NULL LIMIT 2",
    ).all();
    if (portalGrants.length === 1) return { id: portalGrants[0]!.id };
  }
  return null;
}

/**
 * Supervises portal startup recovery, artifact-branch initialization/hydration tasks, pre-write
 * run ownership verification, recurring worker ticks (`runs`, `tasks`, `repositories`, `jobs`),
 * and deterministic drain on shutdown.
 */
export function createPortalWorkers(deps: CreatePortalWorkersDeps): PortalWorkers {
  const {
    db, context, factoryInstance, artifactBranches, artifactGitHub,
    metadataStore, metadataSync, repositories, checkAccess,
  } = deps;
  let timer: ReturnType<typeof setInterval> | undefined;
  let jobsTimer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let launching: Promise<void> | undefined;
  let advancing: Promise<void> | undefined;
  let hydrating: Promise<void> | undefined;
  let jobsRecovering: Promise<void> | undefined;
  let jobsTicking: Promise<void> | undefined;
  let hydrationTimer: ReturnType<typeof setImmediate> | undefined;
  let jobsRecoveryTimer: ReturnType<typeof setImmediate> | undefined;
  const pendingArtifactInits = new Set<Promise<void>>();

  function enqueueBackgroundArtifactWork(work: () => Promise<void>): void {
    if (context.signal.aborted) return;
    const task = Promise.resolve()
      .then(() => context.runWithSignal(context.signal, async () => {
        if (!context.signal.aborted) await work();
      }))
      .catch(() => {});
    pendingArtifactInits.add(task);
    void task.finally(() => { pendingArtifactInits.delete(task); });
  }

  function initializeArtifactBranch(requester: Requester, connectionId: string): void {
    enqueueBackgroundArtifactWork(async () => {
      const status = await artifactGitHub.ensureBranch(requester, connectionId);
      if (status.state === 'ready' && status.observedHeadSha && !context.signal.aborted) {
        await metadataSync.hydrateConnection(requester, connectionId, status.observedHeadSha);
      }
    });
  }

  function scheduleMetadataHydration(requester: Requester, connectionId: string, headSha: string): void {
    enqueueBackgroundArtifactWork(() => metadataSync.hydrateConnection(requester, connectionId, headSha).then(() => {}));
  }

  function scheduleConnectionRefresh(requester: Requester, connectionId: string): void {
    enqueueBackgroundArtifactWork(() => metadataSync.refreshConnection(requester, connectionId).then(() => {}));
  }

  async function verifyOwnershipBeforeWrite(
    run: RunRecord,
    signal?: AbortSignal,
    requireFresh = false,
  ): Promise<'owned' | 'stepped_down' | 'unverified'> {
    signal?.throwIfAborted();
    const requester: Requester = { id: run.requesterId };
    const runScoped = <T>(work: () => Promise<T>): Promise<T> =>
      signal ? untilAborted(signal, () => context.runWithSignal(signal, work)) : work();
    try {
      const status = artifactGitHub.getBranchStatus(requester, run.connectionId);
      if (status?.state === 'drifted') return 'unverified';
      if (!status || status.state !== 'ready') return requireFresh && run.remoteBlobSha ? 'unverified' : 'owned';
      const previousHead = artifactBranches.getForUser(run.connectionId, run.requesterId)?.lastFactoryCommitSha;
      const check = await runScoped(() => artifactGitHub.checkRefHead(requester, run.connectionId));
      const teamRuns = deps.getRuns();
      if (check.status === 'not_modified') {
        const latestBranch = artifactBranches.getForUser(run.connectionId, run.requesterId);
        if (latestBranch?.lastFactoryCommitSha && latestBranch.lastHydratedCommitSha !== latestBranch.lastFactoryCommitSha) {
          const hydration = await runScoped(() =>
            metadataSync.hydrateConnection(requester, run.connectionId, latestBranch.lastFactoryCommitSha!),
          ).catch((error: unknown) => {
            if (signal?.aborted) throw error;
            return undefined;
          });
          if (teamRuns?.runSyncMode(run.id) === 'mirrored') {
            metadataStore.cancelOutbox(run.connectionId, 'run', runIdOf(run));
            return 'stepped_down';
          }
          const hydratedBranch = artifactBranches.getForUser(run.connectionId, run.requesterId);
          if (
            !hydration || hydration.schemaRejected || hydratedBranch?.state !== 'ready' ||
            hydratedBranch.lastHydratedCommitSha !== latestBranch.lastFactoryCommitSha
          ) return 'unverified';
        }
        return 'owned';
      }
      if (check.status === 'moved') {
        const refreshed = await runScoped(async () => ({
          hydration: await metadataSync.refreshConnection(requester, run.connectionId),
        })).catch((error: unknown) => {
          if (signal?.aborted) throw error;
          return null;
        });
        if (teamRuns?.runSyncMode(run.id) === 'mirrored') {
          metadataStore.cancelOutbox(run.connectionId, 'run', runIdOf(run));
          return 'stepped_down';
        }
        const refreshedBranch = artifactBranches.getForUser(run.connectionId, run.requesterId);
        if (
          !refreshed || refreshed.hydration?.schemaRejected || refreshedBranch?.state !== 'ready' ||
          !refreshedBranch.lastFactoryCommitSha || refreshedBranch.lastFactoryCommitSha === previousHead ||
          refreshedBranch.observedHeadSha !== refreshedBranch.lastFactoryCommitSha ||
          refreshedBranch.lastFactoryCommitSha !== refreshedBranch.lastHydratedCommitSha
        ) return 'unverified';
        return 'owned';
      }
      if (requireFresh) return 'unverified';
      logEvent('warn', 'ARTIFACT_BRANCH_OWNERSHIP_CHECK_FAILED_OPEN', { outcome: check.status });
      return 'owned';
    } catch (error) {
      if (signal?.aborted) throw error;
      if (requireFresh) return 'unverified';
      logEvent('warn', 'ARTIFACT_BRANCH_OWNERSHIP_CHECK_FAILED_OPEN', {
        reasonCode: error instanceof ApiFailure ? error.code : 'UNAVAILABLE',
      });
      return 'owned';
    }
  }

  function runIdOf(run: RunRecord): string {
    return run.id;
  }

  async function runOwnerJobsTask(owner: Requester, task: (owner: Requester) => Promise<void>): Promise<void> {
    try {
      await checkAccess(owner, null);
    } catch {
      if (!context.signal.aborted) {
        logEvent('warn', 'JOBS_BACKGROUND_ACCESS_CHECK_FAILED', { 'reason.code': 'JOBS_BACKGROUND_ACCESS_CHECK_FAILED' });
      }
    }
    if (!context.signal.aborted) await task(owner);
  }

  const stop = (): void => {
    clearInterval(timer);
    clearInterval(jobsTimer);
    if (hydrationTimer) clearImmediate(hydrationTimer);
    if (jobsRecoveryTimer) clearImmediate(jobsRecoveryTimer);
    context.abort();
    deps.getRuns()?.closeStreams?.();
    void metadataSync.stop();
  };

  return {
    initializeArtifactBranch,
    scheduleMetadataHydration,
    scheduleConnectionRefresh,
    verifyOwnershipBeforeWrite,
    start() {
      if (timer || context.signal.aborted) return;
      const tasksModule = deps.getTasks();
      const teamRuns = deps.getRuns();
      const jobsModule = deps.getJobs();
      factoryInstance.get();
      repositories.recoverInterrupted();
      tasksModule.recoverInterrupted();
      teamRuns?.recoverInterrupted();
      try { metadataSync.enqueueWorkItemBackfill(); }
      catch { recordSafeFailure('WORK_ITEM_METADATA_BACKFILL_FAILED'); }
      try { teamRuns?.enqueueStartupBackfill(); }
      catch { recordSafeFailure('RUN_METADATA_BACKFILL_FAILED'); }
      metadataSync.start();
      for (const target of teamRuns?.pendingTakeoverConnections?.() ?? []) {
        scheduleConnectionRefresh({ id: target.requesterId }, target.connectionId);
      }
      jobsRecoveryTimer = setImmediate(() => {
        jobsRecoveryTimer = undefined;
        if (context.signal.aborted) return;
        const owner = resolvePortalOwnerRequester(db);
        if (!owner) return;
        jobsRecovering = context.runWithSignal(context.signal, () => runOwnerJobsTask(owner, jobsModule.recoverInterrupted))
          .catch(() => { recordSafeFailure('JOBS_STARTUP_RECOVERY_FAILED'); })
          .finally(() => { jobsRecovering = undefined; });
      }).unref();
      if (teamRuns) {
        hydrationTimer = setImmediate(() => {
          hydrationTimer = undefined;
          if (context.signal.aborted) return;
          hydrating = teamRuns.hydrateCosts(context.signal, (sig, work) => context.runWithSignal(sig, work))
            .catch(() => { recordSafeFailure('HYDRATION_FAILED'); })
            .finally(() => { hydrating = undefined; });
        }).unref();
      }
      timer = setInterval(() => {
        if (tasksModule.hasLauncher && !launching) {
          launching = context.runWithSignal(context.signal, () => tasksModule.runNext(context.signal)!)
            .catch(() => { recordSafeFailure('SUPERVISED_TASK_WORKER_FAILED'); })
            .finally(() => { launching = undefined; });
        }
        if (teamRuns && !advancing) {
          advancing = context.runWithSignal(context.signal, () => teamRuns.runNext(context.signal))
            .catch(() => { recordSafeFailure('TEAM_RUN_WORKER_FAILED'); })
            .finally(() => { advancing = undefined; });
        }
        if (running) return;
        running = context.runWithSignal(context.signal, () => repositories.runNextOperation(context.signal))
          .then(() => undefined, () => { recordSafeFailure('REPOSITORY_SYNC_WORKER_FAILED'); })
          .finally(() => { running = undefined; });
      }, WORKER_TICK_INTERVAL_MS).unref();
      jobsTimer = setInterval(() => {
        if (jobsTicking || context.signal.aborted) return;
        const owner = resolvePortalOwnerRequester(db);
        if (!owner) return;
        jobsTicking = context.runWithSignal(context.signal, () => runOwnerJobsTask(owner, jobsModule.tick))
          .catch(() => { recordSafeFailure('JOBS_SCHEDULER_TICK_FAILED'); })
          .finally(() => { jobsTicking = undefined; });
      }, JOBS_TICK_INTERVAL_MS).unref();
    },
    stop,
    async close() {
      stop();
      const teamRuns = deps.getRuns();
      const jobsModule = deps.getJobs();
      await Promise.all([
        jobsModule.close(), running, launching, advancing, hydrating,
        jobsRecovering, jobsTicking, metadataSync.stop(), ...pendingArtifactInits,
      ]);
      await teamRuns?.close?.();
      deps.closeResources();
    },
  };
}
