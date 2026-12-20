import { createHmac } from 'node:crypto';
import { ApiFailure } from '../../../core/http/problems.js';
import { domainOperation } from '../../../core/telemetry/domain.js';
import { captureCost, costObservationMarker } from '../costs.js';
import { lostAccess, refusal, RunStopping } from '../effects-runner.js';
import { classifyMergeability, conflictEvidenceCurrent } from '../github/mergeability.js';
import { isAdaptableApprovedPlan } from '../instructions/plan-v2.js';
import { holdVisualEvidence, visualEvidenceProblem } from '../pull-checks.js';
import {
  resolveWorkspacePath,
  workspaceRetentionMs,
} from '../runtimes/factory-managed/context.js';
import {
  costTaskTakenUp,
  emitGithubTaskObservations,
} from '../runtimes/github-managed/copilot-sessions.js';
import { verifiedSessionUrl } from '../session-url.js';
import { isTerminal, isVisualEvidenceSession } from '../states.js';
import { localSessionEventRetentionMs } from '../store/store.js';
import {
  RunAccessLost,
  type EffectKind,
  type PullInfo,
  type RunPorts,
  type RunRecord,
  type RunState,
  type SessionRecord,
} from '../types.js';
import { pickUsage } from '../usage.js';
import {
  ACCESS_LOSS_PROBLEM,
  EVENT_PURGE_INTERVAL_MS,
  FINALIZATION_BACKOFF_MS,
  FINALIZATION_MAX_ATTEMPTS,
  FINALIZATION_MAX_PROVIDER_DRAINS_PER_TICK,
  FINALIZATION_MAX_WINDOW_MS,
} from './constants.js';
import type { createReconcileHelpers } from './reconcile.js';
import type {
  EngineActivityCursor,
  EngineSharedState,
  FinalizationRetryState,
  MergeRunInput,
  MergeRunResult,
} from './types.js';

/** Creates workspace cleanup, console-event retention sweeps, and interrupted-run recovery helpers. */
export function createCleanupAndRecoveryHelpers(state: EngineSharedState) {
  const { store, effects, local, byoc, now } = state;
  let lastEventPurgeAt = -Infinity;

  async function cleanupWorkspace(runId: string): Promise<void> {
    if (!local) return;
    const ws = store.workspace(runId);
    if (!ws || ws.state === 'cleaned') return;
    try {
      await local.workspace.cleanup(resolveWorkspacePath(local, ws.workspacePath));
      store.updateWorkspace(runId, { state: 'cleaned', retainUntil: null });
    } catch {
      // Keep the workspace eligible for a later expired-workspace sweep.
    }
  }

  function purgeExpiredConsoleEvents(force = false): void {
    const current = now();
    if (!force && current - lastEventPurgeAt < EVENT_PURGE_INTERVAL_MS) return;
    lastEventPurgeAt = current;
    store.pruneOldActivityEvents(current - localSessionEventRetentionMs);
  }

  async function sweepExpiredWorkspaces(): Promise<void> {
    purgeExpiredConsoleEvents();
    if (!local) return;
    for (const ws of store.expiredWorkspaces(now())) {
      await cleanupWorkspace(ws.runId);
    }
  }

  function markWorkspaceForCleanup(runId: string): void {
    const ws = store.workspace(runId);
    if (ws && ws.state !== 'cleaned') {
      store.updateWorkspace(runId, { state: 'retained', retainUntil: now() });
    }
  }

  function scheduleTerminalWorkspaceCleanup(runId: string): void {
    markWorkspaceForCleanup(runId);
    const current = store.run(runId);
    if (current?.workMode === 'byoc' && byoc) {
      byoc.onTerminal?.(runId);
      void byoc.byoc.revokeRunLeases(runId, 'RUN_TERMINAL').catch(() => {});
    }
    if (!local) return;
    void Promise.resolve()
      .then(async () => {
        await local.supervisor.abortForRun(runId);
        await cleanupWorkspace(runId);
      })
      .catch(() => {});
  }

  function recoverInterrupted(): void {
    effects.recoverInterrupted();
    purgeExpiredConsoleEvents(true);
    if (local) {
      const orphaned = store
        .activeLocalTurns()
        .filter(
          (turn) =>
            store.run(turn.runId)?.workMode === 'factory_managed' &&
            !local.supervisor.isLive(turn.sessionRowId),
        );
      local.supervisor.recoverInterrupted();
      for (const turn of orphaned) {
        const run = store.run(turn.runId);
        if (!run || isTerminal(run.state) || run.syncMode === 'mirrored') continue;
        if (turn.passKind.startsWith('planner_') && run.state === 'planning') {
          let transitioned = false;
          store.atomic(() => {
            transitioned = store.transition(run.id, ['planning'], 'needs_attention', {
              attentionCode: 'PLANNING_FAILED',
              attentionNote: 'Local session was interrupted by a server restart.',
            });
            const ws = store.workspace(run.id);
            if (ws && ws.state !== 'cleaned') {
              store.updateWorkspace(run.id, {
                state: 'retained',
                retainUntil: now() + workspaceRetentionMs,
              });
            }
          });
          if (transitioned) {
            state.onRunChanged?.(run.id, { urgent: true, stateChanged: true, versionBumped: true });
          }
        } else if (turn.passKind === 'resolve_conflicts' && run.state === 'resolving_conflicts') {
          let updatedAttempt = false;
          store.atomic(() => {
            const attempt = store
              .conflictAttempts(run.id)
              .findLast(({ state: s }) => s !== 'completed');
            if (attempt) {
              store.updateConflictAttempt(run.id, attempt.attempt, {
                state: 'completed',
                outcome: 'failed',
                problemCode: 'CONFLICT_RESOLUTION_FAILED',
                problemNote: 'Local session was interrupted by a server restart.',
              });
              updatedAttempt = true;
            }
            store.schedule(run.id, now());
          });
          if (updatedAttempt) {
            state.onRunChanged?.(run.id, { urgent: true, stateChanged: false, versionBumped: true });
          }
        } else {
          store.schedule(run.id, now());
        }
      }
      for (const ws of store.provisioningWorkspaces()) {
        const hasLiveTurn = store
          .activeLocalTurns(ws.runId)
          .some((turn) => local.supervisor.isLive(turn.sessionRowId));
        if (!hasLiveTurn) {
          store.updateWorkspace(ws.runId, { state: 'retained', retainUntil: now() });
        }
      }
      void sweepExpiredWorkspaces();
    }
    for (const run of store.incompatiblePlanRuns()) {
      if (run.workMode !== 'github_managed') continue;
      const pieces = store.pieces(run.id);
      if (pieces.length === 0) continue;
      const approved = store.revisions(run.id).find(({ decision }) => decision === 'approve')?.plan;
      if (!approved || !isAdaptableApprovedPlan(approved)) continue;
      const pieceIds = new Set(approved.pieces.map(({ id }) => id));
      if (!pieces.every(({ pieceId }) => pieceIds.has(pieceId))) continue;
      let resumed = false;
      store.atomic(() => {
        if (
          store.transition(run.id, ['needs_attention'], 'working', {
            attentionCode: null,
            attentionNote: null,
          })
        ) {
          store.addActivity(run.id, 'note', 'Resumed legacy plan run');
          store.schedule(run.id, now());
          resumed = true;
        }
      });
      if (resumed) {
        state.onRunChanged?.(run.id, { urgent: true, stateChanged: true, versionBumped: true });
      }
    }
  }

  return {
    cleanupWorkspace,
    sweepExpiredWorkspaces,
    markWorkspaceForCleanup,
    scheduleTerminalWorkspaceCleanup,
    recoverInterrupted,
  };
}

/** Creates post-terminal activity finalization and merge-execution controllers for the run engine. */
export function createCompletionHelpers(
  state: EngineSharedState,
  reconcile: ReturnType<typeof createReconcileHelpers>,
  cleanupHelpers: ReturnType<typeof createCleanupAndRecoveryHelpers>,
  createRunScope: (
    runId: string,
    parentSignal: AbortSignal | undefined,
  ) => {
    controller: AbortController;
    isSteppedDown: () => boolean;
    dispose: () => void;
  },
) {
  const { store, effects, runner, access, activityIngest, local, byoc, requestKey, now } = state;
  const finalizationAttempts = new Map<string, FinalizationRetryState>();

  function captureEngineActivityCursor(runId: string): EngineActivityCursor | null {
    const run = store.run(runId);
    if (!run || run.syncMode === 'mirrored') return null;
    return { wasFinalized: run.activityFinalizedAt !== null };
  }

  function isOwnedTerminalAtEpoch(runId: string, expectedEpoch?: number): RunRecord | null {
    const latest = store.run(runId);
    if (!latest || latest.syncMode !== 'owned' || !isTerminal(latest.state)) return null;
    if (expectedEpoch !== undefined && latest.ownershipEpoch !== expectedEpoch) return null;
    return latest;
  }

  function finalizeRun(
    runId: string,
    _state: RunState,
    at = now(),
    expectedEpoch?: number,
  ): boolean {
    finalizationAttempts.delete(runId);
    return store.atomic(() => {
      const latest = isOwnedTerminalAtEpoch(runId, expectedEpoch);
      if (!latest) return false;
      if (activityIngest) {
        activityIngest.finalize(runId, latest.state, at);
      } else {
        store.markActivityFinalized(runId, at);
      }
      return true;
    });
  }

  function recordFinalizationIncomplete(
    run: RunRecord,
    reason: string,
    attempts: number,
    at = now(),
    expectedEpoch?: number,
  ): boolean {
    if (!activityIngest) return false;
    return store.atomic(() => {
      const latest = isOwnedTerminalAtEpoch(run.id, expectedEpoch);
      if (!latest) return false;
      activityIngest.record({
        runId: latest.id,
        pieceId: null,
        sessionRowId: null,
        runtimeSource: 'engine',
        eventId: `engine:finalization_incomplete:${latest.id}`,
        sourceVersion: `engine:finalization_incomplete:${latest.id}`,
        sdkType: 'engine.finalization_incomplete',
        category: 'lifecycle',
        level: 2,
        status: 'info',
        title: 'Activity finalization completed with incomplete observations',
        payload: { reason, attempts, state: latest.state },
        occurredAt: at,
      });
      return true;
    });
  }

  function isPermanentFinalizationError(error: unknown): string | null {
    if (error instanceof RunAccessLost) return error.code;
    const lost = lostAccess(error);
    if (lost) return lost;
    if (
      error instanceof ApiFailure &&
      (error.code === 'NOT_FOUND' ||
        error.code === 'ACCESS_DENIED' ||
        error.code === 'GRANT_REAUTH_REQUIRED' ||
        error.code === 'ACCESS_UNVERIFIED')
    ) {
      return error.code;
    }
    return null;
  }

  function recentGithubSessionsToDrain(runId: string): SessionRecord[] {
    const seenAt = (row: SessionRecord) => row.observedAt ?? row.createdAt;
    const candidates = store
      .sessions(runId)
      .filter((row) => row.workMode === 'github_managed' && row.sessionId !== null)
      .sort((a, b) => seenAt(b) - seenAt(a));
    const unique: SessionRecord[] = [];
    const seenTaskIds = new Set<string>();
    for (const row of candidates) {
      const taskId = row.sessionId as string;
      if (seenTaskIds.has(taskId)) continue;
      seenTaskIds.add(taskId);
      unique.push(row);
      if (unique.length >= 3) break;
    }
    return unique;
  }

  async function drainGithubFinalObservations(
    ports: RunPorts,
    run: RunRecord,
    expectedEpoch: number,
  ): Promise<boolean> {
    if (!isOwnedTerminalAtEpoch(run.id, expectedEpoch)) return false;
    const sessions = recentGithubSessionsToDrain(run.id);
    if (sessions.length === 0) return true;
    const at = now();
    const observationMarker = costObservationMarker(store, run.id, at);
    for (const row of sessions) {
      if (!isOwnedTerminalAtEpoch(run.id, expectedEpoch)) return false;
      const task = await ports.tasks.task(row.sessionId as string);
      if (!task) continue;
      const sessionUrl = verifiedSessionUrl(run, { sessionId: task.id, sessionUrl: task.url });
      const measured = pickUsage(task.usage, null);
      const costEligible = costTaskTakenUp(store, row, task);
      const conflictResolver = row.role === 'resolver' && !isVisualEvidenceSession(row);
      const configuredModel =
        row.role === 'planner'
          ? run.planner.model
          : row.role === 'implementer'
            ? run.implementer.model
            : conflictResolver
              ? run.merger.model
              : row.role === 'resolver'
                ? 'auto'
                : run.reviewer.model;
      const providerPicked =
        (run.workMode === 'github_managed' && row.role !== 'planner') || configuredModel === 'auto';
      const resolvedModel = providerPicked && task.model ? task.model : undefined;
      const stillOwned = store.atomic(() => {
        if (!isOwnedTerminalAtEpoch(run.id, expectedEpoch)) return false;
        const current = store.sessions(run.id).find((s) => s.id === row.id) ?? row;
        store.updateSession(row.id, {
          sessionId: task.id,
          sessionUrl,
          providerState: task.state,
          observedAt: at,
          ...(resolvedModel !== undefined && { model: resolvedModel }),
          ...(providerPicked && resolvedModel !== undefined && { modelSource: 'provider' as const }),
        });
        if (measured && costEligible) {
          captureCost(store, row, measured.source, task.id, measured.usage, observationMarker);
        }
        if (activityIngest) {
          emitGithubTaskObservations({
            ingest: activityIngest,
            row,
            task,
            sessionUrl,
            resolvedModel,
            measured,
            costEligible,
            occurredAt: at,
            store,
            previousSessionId: current.sessionId,
            previousProviderState: current.providerState,
          });
        }
        return true;
      });
      if (!stillOwned) return false;
    }
    return isOwnedTerminalAtEpoch(run.id, expectedEpoch) !== null;
  }

  function hasLiveLocalSession(runId: string): boolean {
    if (!local) return false;
    return store.activeLocalTurns(runId).some((turn) => local.supervisor.isLive(turn.sessionRowId));
  }

  async function finalizeAfterTerminalTick(
    runId: string,
    cursor: EngineActivityCursor | null,
    openedPorts: RunPorts | undefined,
    immediate = false,
    expectedEpoch?: number,
  ): Promise<void> {
    const after = isOwnedTerminalAtEpoch(runId, expectedEpoch);
    if (!after) return;
    const epoch = expectedEpoch ?? after.ownershipEpoch;
    if (after.activityFinalizedAt !== null) {
      if (cursor && !cursor.wasFinalized) {
        finalizeRun(after.id, after.state, after.activityFinalizedAt, epoch);
      }
      return;
    }
    if (after.workMode === 'factory_managed' && hasLiveLocalSession(after.id)) return;
    if (immediate || after.workMode === 'factory_managed' || after.workMode === 'byoc') {
      finalizeRun(after.id, after.state, now(), epoch);
      return;
    }
    if (after.workMode === 'github_managed') {
      const sessions = recentGithubSessionsToDrain(after.id);
      if (sessions.length === 0) {
        finalizeRun(after.id, after.state, now(), epoch);
        return;
      }
      if (!openedPorts) return;
      try {
        const stillOwned = await drainGithubFinalObservations(openedPorts, after, epoch);
        if (!stillOwned) {
          finalizationAttempts.delete(after.id);
          return;
        }
        finalizeRun(after.id, after.state, now(), epoch);
      } catch (error) {
        if (!isOwnedTerminalAtEpoch(after.id, epoch)) {
          finalizationAttempts.delete(after.id);
          return;
        }
        const permanent = isPermanentFinalizationError(error);
        if (permanent !== null) {
          const at = now();
          recordFinalizationIncomplete(after, permanent, 1, at, epoch);
          finalizeRun(after.id, after.state, at, epoch);
          return;
        }
        const at = now();
        finalizationAttempts.set(after.id, {
          attempts: 0,
          backoffOffset: 1,
          nextAttemptAt: at + FINALIZATION_BACKOFF_MS[0],
          startedAt: at,
        });
      }
    }
  }

  async function advanceFinalizations(
    signal?: AbortSignal,
    maxProviderDrains = FINALIZATION_MAX_PROVIDER_DRAINS_PER_TICK,
  ): Promise<void> {
    const pending = store.runsPendingActivityFinalization();
    let providerDrains = 0;
    for (const run of pending) {
      if (signal?.aborted) return;
      if (run.syncMode === 'mirrored' || state.pendingImmediateFinalize.has(run.id)) continue;
      const expectedEpoch = run.ownershipEpoch;
      const current = now();
      const retryState = finalizationAttempts.get(run.id);
      const startedAt = retryState?.startedAt ?? current;

      if (retryState !== undefined && current - retryState.startedAt >= FINALIZATION_MAX_WINDOW_MS) {
        recordFinalizationIncomplete(
          run,
          'FINALIZATION_TIMEOUT',
          retryState.attempts,
          current,
          expectedEpoch,
        );
        finalizeRun(run.id, run.state, current, expectedEpoch);
        continue;
      }

      if (retryState !== undefined && current < retryState.nextAttemptAt) continue;

      if (run.workMode === 'factory_managed') {
        if (!hasLiveLocalSession(run.id)) finalizeRun(run.id, run.state, current, expectedEpoch);
        continue;
      }
      if (run.workMode === 'byoc') {
        finalizeRun(run.id, run.state, current, expectedEpoch);
        continue;
      }

      const sessions = recentGithubSessionsToDrain(run.id);
      if (sessions.length === 0) {
        finalizeRun(run.id, run.state, current, expectedEpoch);
        continue;
      }

      if (providerDrains >= maxProviderDrains) continue;
      providerDrains += 1;

      try {
        const stillOwned = await domainOperation(
          'run.finalize_activity',
          { 'run.id': run.id, 'run.mode': run.workMode },
          async () => {
            const ports = await access.open(run, signal);
            return await drainGithubFinalObservations(ports, run, expectedEpoch);
          },
        );
        if (!stillOwned) {
          finalizationAttempts.delete(run.id);
          continue;
        }
        finalizeRun(run.id, run.state, now(), expectedEpoch);
      } catch (error) {
        if (signal?.aborted) return;
        if (!isOwnedTerminalAtEpoch(run.id, expectedEpoch)) {
          finalizationAttempts.delete(run.id);
          continue;
        }
        const attemptAt = now();
        const nextAttempts = (retryState?.attempts ?? 0) + 1;
        const permanent = isPermanentFinalizationError(error);
        if (permanent !== null) {
          recordFinalizationIncomplete(run, permanent, nextAttempts, attemptAt, expectedEpoch);
          finalizeRun(run.id, run.state, attemptAt, expectedEpoch);
          continue;
        }
        const elapsed = attemptAt - startedAt;
        if (nextAttempts >= FINALIZATION_MAX_ATTEMPTS || elapsed >= FINALIZATION_MAX_WINDOW_MS) {
          const reason = error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
          recordFinalizationIncomplete(run, reason, nextAttempts, attemptAt, expectedEpoch);
          finalizeRun(run.id, run.state, attemptAt, expectedEpoch);
          continue;
        }
        const backoffOffset = retryState?.backoffOffset ?? 0;
        const backoffIndex = Math.min(
          nextAttempts - 1 + backoffOffset,
          FINALIZATION_BACKOFF_MS.length - 1,
        );
        finalizationAttempts.set(run.id, {
          attempts: nextAttempts,
          backoffOffset,
          nextAttemptAt: attemptAt + FINALIZATION_BACKOFF_MS[backoffIndex]!,
          startedAt,
        });
      }
    }
  }

  function finishMerged(
    runId: string,
    requesterId: string,
    requestId: string,
    signed: string,
  ): MergeRunResult {
    const result = store.atomic(() => {
      for (const row of store.sessions(runId).filter(({ active }) => active)) {
        reconcile.retireSession(runId, row);
      }
      const current = store.run(runId);
      const moved =
        current?.state === 'completed' ||
        store.transition(runId, ['ready_for_review', 'stopping'], 'completed', {
          attentionCode: null,
          attentionNote: null,
        });
      if (!moved) throw new ApiFailure('ACTION_UNAVAILABLE');
      cleanupHelpers.markWorkspaceForCleanup(runId);
      store.recordRequest(requesterId, requestId, 'action', signed, runId);
      return { status: 'merged' as const };
    });
    state.pendingImmediateFinalize.add(runId);
    return result;
  }

  function releaseFailed(runId: string, kind: EffectKind, subject: string): void {
    const existing = effects.find(runId, kind, subject);
    if (existing?.state === 'failed') effects.release(existing.id);
  }

  async function executeMerge(
    requesterId: string,
    runId: string,
    input: MergeRunInput,
    signal: AbortSignal | undefined,
  ): Promise<MergeRunResult> {
    const confirmation = input.expectedBaseSha === undefined && input.expectedEpoch === undefined
      ? [] : [input.expectedBaseSha, input.expectedEpoch];
    const signed = createHmac('sha256', requestKey)
      .update(JSON.stringify(['merge', runId, input.method, input.expectedHeadSha, ...confirmation]))
      .digest('hex');
    const replay = store.receipt(requesterId, input.requestId, 'action', signed);
    if (replay) return { status: store.run(runId)?.state === 'completed' ? 'merged' : 'uncertain' };

    const run = store.run(runId);
    if (!run) throw new ApiFailure('ACTION_UNAVAILABLE');
    if (run.syncMode === 'mirrored') throw new ApiFailure('RUN_MIRRORED');
    if (run.state !== 'ready_for_review' || run.pull === null) throw new ApiFailure('ACTION_UNAVAILABLE');
    const pendingMerge = effects
      .unsettled(runId)
      .some(
        ({ kind, state: effState }) =>
          (kind === 'mark_ready' || kind === 'merge_pull') &&
          (effState === 'in_flight' || effState === 'uncertain'),
      );
    if (pendingMerge) throw new ApiFailure('ACTION_UNAVAILABLE');

    const before = state.onRunChanged ? reconcile.captureFingerprint(runId) : null;
    const activityCursor = captureEngineActivityCursor(runId);
    const scope = createRunScope(runId, signal);
    const linkedSignal = scope.controller.signal;
    let expectedEpoch = run.ownershipEpoch;
    let steppedDown = false;
    const assertStillOwned = (): RunRecord => {
      const live = store.run(runId);
      if (
        scope.isSteppedDown() ||
        !live ||
        live.syncMode === 'mirrored' ||
        live.ownershipEpoch !== expectedEpoch
      ) {
        steppedDown = true;
        throw new ApiFailure('RUN_MIRRORED');
      }
      return live;
    };

    try {
      const ownership = await reconcile.ensureOwnedBeforeWrite(run, linkedSignal);
      if (ownership === 'unverified') throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
      if (ownership === 'stepped_down') {
        steppedDown = true;
        throw new ApiFailure('RUN_MIRRORED');
      }
      const currentRun = store.run(runId);
      if (scope.isSteppedDown() || !currentRun || currentRun.syncMode === 'mirrored') {
        steppedDown = true;
        throw new ApiFailure('RUN_MIRRORED');
      }
      expectedEpoch = currentRun.ownershipEpoch;
      if (currentRun.state !== 'ready_for_review' || currentRun.pull === null) {
        throw new ApiFailure('ACTION_UNAVAILABLE');
      }
      const opened = await reconcile.openForMerge(currentRun, linkedSignal);
      const liveAfterOpen = assertStillOwned();
      if (!opened) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
      const ctx = { ...opened.ctx, run: liveAfterOpen };
      const { reviewedMerge } = ctx.ports.github;
      if (reviewedMerge) {
        if (input.method !== 'merge') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        if (input.expectedEpoch !== expectedEpoch) throw new ApiFailure('RUN_STATE_CHANGED');
        const stage = store.conflictStage(runId);
        if (!input.expectedBaseSha || input.expectedBaseSha !== stage?.expectedBaseSha ||
          stage.expectedHeadSha !== input.expectedHeadSha || run.pull.headSha !== input.expectedHeadSha) {
          throw new ApiFailure('PULL_HEAD_CHANGED');
        }
        await reviewedMerge.observe(run.pull.number, input.expectedBaseSha, input.expectedHeadSha);
        assertStillOwned();
      }
      const pull = await ctx.ports.github.pull(run.pull.number);
      assertStillOwned();
      if (pull?.merged === true) {
        const problem = await visualEvidenceProblem(ctx, pull);
        assertStillOwned();
        if (problem !== null) {
          holdVisualEvidence(ctx, problem);
          throw new ApiFailure('ACTION_UNAVAILABLE');
        }
        const completed = finishMerged(runId, requesterId, input.requestId, signed);
        await cleanupHelpers.cleanupWorkspace(runId);
        if (liveAfterOpen.workMode === 'byoc' && byoc) {
          byoc.onTerminal?.(runId);
          await byoc.byoc.revokeRunLeases(runId, 'RUN_COMPLETED');
        }
        return completed;
      }
      if (!pull || pull.state !== 'open') throw new ApiFailure('ACTION_UNAVAILABLE');
      store.setPullDraft(runId, pull.draft);
      const revalidate = (headSha: string) =>
        store.atomic(() => {
          store.resetConflictStage(runId, headSha, true);
          store.transition(runId, ['ready_for_review'], 'resolving_conflicts', {
            attentionCode: null,
            attentionNote: null,
          });
          store.addActivity(
            runId,
            'note',
            'Pull request changed after conflict validation; resolving conflicts again',
          );
          store.schedule(runId, now());
        });
      const liveStage = store.conflictStage(runId);
      if (pull.headSha !== input.expectedHeadSha) {
        if (liveStage?.expectedHeadSha !== pull.headSha) revalidate(pull.headSha);
        throw new ApiFailure('PULL_HEAD_CHANGED');
      }
      if (reviewedMerge && pull.baseSha !== input.expectedBaseSha) {
        revalidate(pull.headSha);
        throw new ApiFailure('PULL_HEAD_CHANGED');
      }
      const conflictStage = liveStage;
      const supportedRepairTarget = (current: PullInfo) =>
        conflictStage?.outcome !== 'resolved' ||
        (current.baseRef === run.defaultBranch && current.headRepoId === run.providerRepoId);
      if (
        conflictStage === undefined ||
        (conflictStage.outcome !== 'skipped' && conflictStage.outcome !== 'resolved') ||
        !conflictEvidenceCurrent(pull, conflictStage) ||
        classifyMergeability(pull) !== 'clean' ||
        !supportedRepairTarget(pull) ||
        (conflictStage.outcome === 'resolved' &&
          (pull.baseRef !== run.defaultBranch || pull.headRepoId !== run.providerRepoId))
      ) {
        revalidate(pull.headSha);
        throw new ApiFailure('ACTION_UNAVAILABLE');
      }
      const visualProblem = await visualEvidenceProblem(ctx, pull);
      assertStillOwned();
      if (visualProblem !== null) {
        holdVisualEvidence(ctx, visualProblem);
        throw new ApiFailure('ACTION_UNAVAILABLE');
      }

      const readySubject = `ready:${pull.number}:${input.requestId}`;
      const mergeSubject = `merge:${pull.number}:${input.expectedHeadSha}` +
        (reviewedMerge ? `:${input.expectedBaseSha}:${expectedEpoch}` : '');
      releaseFailed(runId, 'mark_ready', readySubject);
      releaseFailed(runId, 'merge_pull', mergeSubject);

      if (pull.draft && !reviewedMerge) {
        assertStillOwned();
        const readyEffect = { pieceId: null, kind: 'mark_ready', subject: readySubject } as const;
        const marked = await runner.perform(ctx, readyEffect, async () => {
          await ctx.ports.github.markReadyForReview(pull.number);
          return 'ready';
        });
        assertStillOwned();
        if (marked.status === 'failed') {
          store.addActivity(runId, 'note', refusal(readyEffect, marked.code));
          throw new ApiFailure(marked.code as ApiFailure['code']);
        }
        if (marked.status === 'uncertain') {
          store.atomic(() => {
            reconcile.unconfirmed(store.run(runId) as RunRecord, marked.effect);
            store.recordRequest(requesterId, input.requestId, 'action', signed, runId);
          });
          return { status: 'uncertain' };
        }
        if (marked.status === 'deferred') throw new ApiFailure('RATE_LIMITED', marked.retryAfter);
        const current = await ctx.ports.github.pull(pull.number);
        assertStillOwned();
        if (current?.state === 'open') store.setPullDraft(runId, current.draft);
        if (
          !current ||
          current.state !== 'open' ||
          current.headSha !== input.expectedHeadSha ||
          classifyMergeability(current) !== 'clean' ||
          !conflictEvidenceCurrent(current, conflictStage) ||
          !supportedRepairTarget(current) ||
          (conflictStage.outcome === 'resolved' &&
            (current.baseRef !== run.defaultBranch || current.headRepoId !== run.providerRepoId))
        ) {
          if (current?.state === 'open') revalidate(current.headSha);
          throw new ApiFailure(
            current?.headSha !== input.expectedHeadSha ? 'PULL_HEAD_CHANGED' : 'ACTION_UNAVAILABLE',
          );
        }
        const problem = await visualEvidenceProblem(ctx, current);
        assertStillOwned();
        if (problem !== null) {
          holdVisualEvidence(ctx, problem);
          throw new ApiFailure('ACTION_UNAVAILABLE');
        }
      }

      assertStillOwned();
      const mergeEffect = { pieceId: null, kind: 'merge_pull', subject: mergeSubject } as const;
      const merged = await runner.perform(ctx, mergeEffect, async () => {
        if (reviewedMerge && input.expectedBaseSha) {
          const result = await reviewedMerge.merge(pull.number, input.expectedBaseSha, input.expectedHeadSha, input.requestId);
          return result.sha;
        }
        await ctx.ports.github.mergePull(pull.number, {
          method: input.method,
          sha: input.expectedHeadSha,
        });
        return 'merged';
      });
      assertStillOwned();
      if (merged.status === 'confirmed') {
        const completed = finishMerged(runId, requesterId, input.requestId, signed);
        await cleanupHelpers.cleanupWorkspace(runId);
        if (liveAfterOpen.workMode === 'byoc' && byoc) {
          byoc.onTerminal?.(runId);
          await byoc.byoc.revokeRunLeases(runId, 'RUN_COMPLETED');
        }
        return completed;
      }
      if (merged.status === 'uncertain') {
        store.atomic(() => {
          reconcile.unconfirmed(store.run(runId) as RunRecord, merged.effect);
          store.recordRequest(requesterId, input.requestId, 'action', signed, runId);
        });
        return { status: 'uncertain' };
      }
      if (merged.status === 'deferred') throw new ApiFailure('RATE_LIMITED', merged.retryAfter);
      store.addActivity(runId, 'note', refusal(mergeEffect, merged.code));
      throw new ApiFailure(merged.code as ApiFailure['code']);
    } catch (error) {
      if (error instanceof ApiFailure && error.code === 'RUN_MIRRORED') {
        steppedDown = true;
        throw error;
      }
      if (scope.isSteppedDown() || !reconcile.isOwnershipCurrent(runId, expectedEpoch)) {
        steppedDown = true;
        throw new ApiFailure('RUN_MIRRORED');
      }
      if (error instanceof RunStopping) throw new ApiFailure('ACTION_UNAVAILABLE');
      if (error instanceof RunAccessLost) {
        reconcile.accessLost(runId, error.code);
        throw new ApiFailure(ACCESS_LOSS_PROBLEM[error.code]);
      }
      throw error;
    } finally {
      scope.dispose();
      const shouldFinalizeImmediately = state.pendingImmediateFinalize.delete(runId);
      if (!steppedDown) {
        const afterMerge = store.run(runId);
        if (
          afterMerge &&
          isTerminal(afterMerge.state) &&
          afterMerge.syncMode !== 'mirrored' &&
          ((shouldFinalizeImmediately && afterMerge.activityFinalizedAt === null) ||
            (afterMerge.activityFinalizedAt !== null &&
              activityCursor &&
              !activityCursor.wasFinalized))
        ) {
          finalizeRun(afterMerge.id, afterMerge.state, afterMerge.activityFinalizedAt ?? now());
        }
        reconcile.notifyIfChanged(runId, before);
      }
    }
  }

  return {
    captureEngineActivityCursor,
    finalizeAfterTerminalTick,
    advanceFinalizations,
    executeMerge,
  };
}
