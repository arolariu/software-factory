import { randomUUID } from 'node:crypto';
import { ApiFailure } from '../../../core/http/problems.js';
import { domainOperation } from '../../../core/telemetry/domain.js';
import { createEffectsRunner, RunStopping } from '../effects-runner.js';
import type { PhaseContext } from '../phase.js';
import { byocConflicts, enterByocConflictStage } from '../runtimes/byoc/conflicts.js';
import type { ByocPhaseContext } from '../runtimes/byoc/context.js';
import { byocPieces } from '../runtimes/byoc/pieces.js';
import { byocPlanning } from '../runtimes/byoc/planning.js';
import { byocWatch } from '../runtimes/byoc/watch.js';
import {
  enterFactoryConflictStage,
  factoryConflicts,
  recoverFactoryVisual,
} from '../runtimes/factory-managed/conflicts/resolver.js';
import type { LocalPhaseContext } from '../runtimes/factory-managed/context.js';
import { factoryPieces } from '../runtimes/factory-managed/pieces/pieces.js';
import { factoryPlanning } from '../runtimes/factory-managed/planning.js';
import { factoryWatch } from '../runtimes/factory-managed/watch.js';
import { githubConflicts } from '../runtimes/github-managed/conflicts.js';
import { githubPieces } from '../runtimes/github-managed/pieces.js';
import { githubPlanning } from '../runtimes/github-managed/planning.js';
import { githubWatch } from '../runtimes/github-managed/pull.js';
import { isTerminal } from '../states.js';
import { RunAccessLost, type RunPorts, type RunRecord } from '../types.js';
import {
  createCleanupAndRecoveryHelpers,
  createCompletionHelpers,
} from './completion.js';
import {
  ACCESS_LOSS_PROBLEM,
  FINALIZATION_MAX_PROVIDER_DRAINS_PER_TICK,
  LOCAL_WORKSPACE_MAX_RETRIES,
  POLL_MS,
  pollMs,
  STEPPED_DOWN_ABORT,
} from './constants.js';
import { createDispatchHelpers } from './dispatch.js';
import { ABSENT_TASKS, createReconcileHelpers, defaultWorkMode, pollCadence } from './reconcile.js';
import type {
  ByocEngineDeps,
  ByocPhase,
  ByocPhaseName,
  EngineSharedState,
  LocalEngineDeps,
  LocalPhase,
  LocalPhaseName,
  MergeRunInput,
  MergeRunResult,
  RunEngine,
  RunEngineDeps,
} from './types.js';

export {
  LOCAL_WORKSPACE_MAX_RETRIES,
  POLL_MS,
  pollMs,
  type ByocEngineDeps,
  type LocalEngineDeps,
  type MergeRunInput,
  type MergeRunResult,
  type RunEngine,
  type RunEngineDeps,
};

/**
 * Creates the serialized Software Factory run engine advancing `github_managed`, `factory_managed`,
 * and `byoc` runs through planning, implementation, review, conflict resolution, and merge.
 */
export function createRunEngine(deps: RunEngineDeps): RunEngine {
  const {
    store,
    effects,
    access,
    workModes = defaultWorkMode,
    offered = () => true,
    visualEvidenceEnabled = () => true,
    activityIngest,
    local,
    byoc,
    requestKey = new Uint8Array(32),
    now = Date.now,
    newId = randomUUID,
  } = deps;

  const phases = { githubPlanning, githubPieces, githubConflicts, githubWatch, ...deps.phases };
  const localPhase: Record<LocalPhaseName, LocalPhase> = {
    factoryPlanning,
    factoryWatch,
    factoryPieces: (ctx) => factoryPieces(ctx, enterFactoryConflictStage),
    factoryConflicts,
    recoverFactoryVisual,
    ...deps.localPhases,
  };
  const byocPhase: Record<ByocPhaseName, ByocPhase> = {
    byocPlanning,
    byocWatch,
    byocPieces: (ctx) => byocPieces(ctx, enterByocConflictStage),
    byocConflicts,
    ...deps.byocPhases,
  };

  const runner = createEffectsRunner({ effects, store, now });
  const shared: EngineSharedState = {
    store,
    effects,
    runner,
    access,
    workModes,
    offered,
    currentBinding: deps.currentBinding,
    visualEvidenceEnabled,
    activityIngest,
    local,
    byoc,
    onRunChanged: deps.onRunChanged,
    onPieceIssueFiled: deps.onPieceIssueFiled,
    verifyOwnershipBeforeWrite: deps.verifyOwnershipBeforeWrite,
    requestKey,
    now,
    newId,
    phases,
    localPhase,
    byocPhase,
    activeRunControllers: new Map(),
    localWorkspaceFailures: new Map(),
    pendingImmediateFinalize: new Set(),
  };

  function cancelRun(runId: string): void {
    shared.localWorkspaceFailures.delete(runId);
    const controllers = shared.activeRunControllers.get(runId);
    if (controllers) {
      for (const controller of controllers) {
        if (!controller.signal.aborted) controller.abort(STEPPED_DOWN_ABORT);
      }
    }
    if (local) void local.supervisor.abortForRun(runId);
    if (byoc && store.run(runId)?.workMode === 'byoc') {
      void byoc.byoc.revokeRunLeases(runId, 'RUN_CANCELLED').catch(() => {});
    }
  }

  function createRunScope(
    runId: string,
    parentSignal: AbortSignal | undefined,
  ): {
    controller: AbortController;
    isSteppedDown: () => boolean;
    dispose: () => void;
  } {
    const controller = new AbortController();
    let controllers = shared.activeRunControllers.get(runId);
    if (!controllers) {
      controllers = new Set();
      shared.activeRunControllers.set(runId, controllers);
    }
    controllers.add(controller);

    const onParentAbort = () => {
      if (!controller.signal.aborted) controller.abort(parentSignal?.reason);
    };
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort(parentSignal.reason);
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    return {
      controller,
      isSteppedDown: () =>
        controller.signal.aborted && controller.signal.reason === STEPPED_DOWN_ABORT,
      dispose: () => {
        parentSignal?.removeEventListener('abort', onParentAbort);
        const set = shared.activeRunControllers.get(runId);
        if (set) {
          set.delete(controller);
          if (set.size === 0) shared.activeRunControllers.delete(runId);
        }
      },
    };
  }

  const cleanupHelpers = createCleanupAndRecoveryHelpers(shared);
  const reconcile = createReconcileHelpers(shared, cleanupHelpers);
  const dispatcher = createDispatchHelpers(shared, reconcile, cleanupHelpers);
  const completion = createCompletionHelpers(shared, reconcile, cleanupHelpers, createRunScope);

  let running: Promise<void> | undefined;

  async function advanceOne(
    due: RunRecord,
    signal: AbortSignal | undefined,
    propagateErrors = false,
  ): Promise<void> {
    if (due.syncMode === 'mirrored') return;
    const before = deps.onRunChanged ? reconcile.captureFingerprint(due.id) : null;
    const activityCursor = completion.captureEngineActivityCursor(due.id);
    const scope = createRunScope(due.id, signal);
    const linkedSignal = scope.controller.signal;
    let expectedEpoch = due.ownershipEpoch;
    let steppedDown = false;
    let ownershipUnverified = false;
    let openedPorts: RunPorts | undefined;
    try {
      try {
        const grant = due.state !== 'stopping' && store.pieces(due.id).some(({ pieceId, state }) => {
          if (state !== 'in_review') return false;
          const choice = store.reviewControl(due.id, pieceId)?.decision;
          return choice?.disposition === 'requested' || choice?.disposition === 'claimed';
        });
        const ownership = await reconcile.ensureOwnedBeforeWrite(due, linkedSignal, grant);
        if (ownership === 'unverified') {
          ownershipUnverified = true;
          store.schedule(due.id, now() + POLL_MS.waiting);
          if (propagateErrors) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
          return;
        }
        if (ownership === 'stepped_down') {
          steppedDown = true;
          return;
        }
        const active = store.run(due.id);
        if (scope.isSteppedDown() || !active || active.syncMode === 'mirrored') {
          steppedDown = true;
          return;
        }
        expectedEpoch = active.ownershipEpoch;
        if (await reconcile.expireConflict(due.id)) return;
        reconcile.schedule(due.id, now() + pollCadence(active));
        const opened = await reconcile.open(active, linkedSignal);
        if (scope.isSteppedDown() || !reconcile.isOwnershipCurrent(due.id, expectedEpoch)) {
          steppedDown = true;
          return;
        }
        if (!opened) return;
        openedPorts = opened.ctx.ports;
        if (active.state === 'needs_auth') {
          const ok = await dispatcher.reauthorized(opened.ctx, opened.localCtx, opened.byocCtx);
          if (scope.isSteppedDown() || !reconcile.isOwnershipCurrent(due.id, expectedEpoch)) {
            steppedDown = true;
            return;
          }
          if (!ok) return;
        }
        if (!reconcile.offer(due.id)) return;
        if (await reconcile.expireConflict(due.id)) return;
        const current = (): {
          ctx: PhaseContext;
          localCtx?: LocalPhaseContext;
          byocCtx?: ByocPhaseContext;
        } => {
          const latestRun = store.run(due.id) as RunRecord;
          const ctx = { ...opened.ctx, run: latestRun };
          return {
            ctx,
            ...(opened.localCtx && {
              localCtx: { ...opened.localCtx, run: latestRun, phaseCtx: ctx },
            }),
            ...(opened.byocCtx && {
              byocCtx: { ...opened.byocCtx, run: latestRun, phaseCtx: ctx },
            }),
          };
        };
        if (scope.isSteppedDown() || !reconcile.isOwnershipCurrent(due.id, expectedEpoch)) {
          steppedDown = true;
          return;
        }
        const first = current();
        if (!opened.settled && !(await reconcile.settled(first.ctx))) return;
        if (scope.isSteppedDown() || !reconcile.isOwnershipCurrent(due.id, expectedEpoch)) {
          steppedDown = true;
          return;
        }
        const next = current();
        await dispatcher.dispatch(next.ctx, next.localCtx, next.byocCtx);
        shared.localWorkspaceFailures.delete(due.id);
        if (scope.isSteppedDown() || !reconcile.isOwnershipCurrent(due.id, expectedEpoch)) {
          steppedDown = true;
        }
      } catch (error) {
        if (ownershipUnverified) throw error;
        if (scope.isSteppedDown() || !reconcile.isOwnershipCurrent(due.id, expectedEpoch)) {
          steppedDown = true;
          return;
        }
        reconcile.recover(due.id, error, linkedSignal);
        if (propagateErrors && !(error instanceof RunStopping) && !linkedSignal.aborted) {
          if (error instanceof RunAccessLost) throw new ApiFailure(ACCESS_LOSS_PROBLEM[error.code]);
          if (error instanceof ApiFailure) throw error;
          throw new ApiFailure('PROVIDER_ERROR');
        }
      }
    } finally {
      scope.dispose();
      const shouldFinalizeImmediately = shared.pendingImmediateFinalize.delete(due.id);
      if (steppedDown && due.workMode === 'factory_managed' && local) {
        await local.supervisor.abortForRun(due.id);
      }
      if (steppedDown && due.workMode === 'byoc' && byoc) {
        await byoc.byoc.revokeRunLeases(due.id, 'RUN_STEPPED_DOWN');
      }
      if (!steppedDown) {
        await completion.finalizeAfterTerminalTick(
          due.id,
          activityCursor,
          openedPorts,
          shouldFinalizeImmediately,
          expectedEpoch,
        );
        reconcile.notifyIfChanged(due.id, before);
      }
    }
  }

  async function advance(signal: AbortSignal | undefined): Promise<void> {
    await cleanupHelpers.sweepExpiredWorkspaces();
    const due = store.nextDue(now());
    if (due) {
      await domainOperation('run.advance', { 'run.id': due.id }, () => advanceOne(due, signal));
    }
    await completion.advanceFinalizations(
      signal,
      due ? 1 : FINALIZATION_MAX_PROVIDER_DRAINS_PER_TICK,
    );
  }

  async function serialize<T>(work: () => Promise<T>): Promise<T> {
    while (running) await running;
    let outcome!: T;
    const task = (async () => {
      outcome = await work();
    })();
    running = task
      .catch(() => {})
      .finally(() => {
        running = undefined;
      });
    await task;
    return outcome;
  }

  // A checked command shares the tick mutex, not the tick's authority to settle effects, approve workflows or start work.
  async function withCurrentRun<T>(
    runId: string, work: (ctx: PhaseContext) => Promise<T>, replay?: () => T | undefined,
  ): Promise<T> {
    return serialize(async () => {
      const run = store.run(runId);
      if (!run) throw new ApiFailure('ACTION_UNAVAILABLE');
      if (run.syncMode === 'mirrored') throw new ApiFailure('RUN_MIRRORED');
      // The command ahead of us may have committed. Its receipt needs neither a live run nor provider access.
      const queued = replay?.();
      if (queued !== undefined) return queued;
      if (isTerminal(run.state) || run.state === 'stopping') throw new ApiFailure('ACTION_UNAVAILABLE');
      const scope = createRunScope(runId, undefined);
      const { signal } = scope.controller;
      function current(expected: RunRecord): RunRecord {
        const live = store.run(runId);
        if (signal.aborted || live?.syncMode === 'mirrored') throw new ApiFailure('RUN_MIRRORED');
        if (!live || live.ownershipEpoch !== expected.ownershipEpoch || live.state !== expected.state ||
            live.connectionGeneration !== expected.connectionGeneration || !offered(live)) {
          throw new ApiFailure('ACTION_UNAVAILABLE');
        }
        return live;
      }
      try {
        const ownership = await reconcile.ensureOwnedBeforeWrite(run, signal, true);
        if (ownership === 'stepped_down') throw new ApiFailure('RUN_MIRRORED');
        if (ownership === 'unverified') throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
        const owned = current(run);
        const github = access.openRepository
          ? await access.openRepository(owned, signal)
          : (await access.open(owned, signal)).github;
        return await work(reconcile.context(current(owned), { github, tasks: ABSENT_TASKS }, signal));
      } catch (error) {
        if (scope.isSteppedDown()) throw new ApiFailure('RUN_MIRRORED');
        if (error instanceof RunAccessLost) throw new ApiFailure(ACCESS_LOSS_PROBLEM[error.code]);
        throw error;
      } finally {
        scope.dispose();
      }
    });
  }

  return {
    withCurrentRun,
    runNext(signal?: AbortSignal) {
      running ??= advance(signal).finally(() => {
        running = undefined;
      });
      return running;
    },
    async refreshRun(runId, signal, expectedState) {
      await serialize(async () => {
        const run = store.run(runId);
        if (!run || isTerminal(run.state) || run.syncMode === 'mirrored' ||
          (expectedState && expectedState !== run.state)) return;
        store.schedule(runId, now());
        await domainOperation('run.advance', { 'run.id': runId }, () =>
          advanceOne(store.run(runId) as RunRecord, signal, true),
        );
      });
    },
    mergeRun(requesterId: string, runId: string, input: MergeRunInput, signal?: AbortSignal) {
      return serialize(() =>
        domainOperation(
          'merge.execute',
          { 'run.id': runId },
          () => completion.executeMerge(requesterId, runId, input, signal),
          (result) => (result.status === 'uncertain' ? 'uncertain' : false),
        ),
      );
    },
    advanceFinalizations(signal?: AbortSignal) {
      return serialize(() => completion.advanceFinalizations(signal));
    },
    cancelRun,
    recoverInterrupted: cleanupHelpers.recoverInterrupted,
    cleanupWorkspace: cleanupHelpers.cleanupWorkspace,
  };
}
