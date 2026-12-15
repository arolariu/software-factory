import { createHmac, randomUUID } from 'node:crypto';
import type { RunLoadoutRole } from '../capabilities/run-loadouts.js';
import { ApiFailure } from '../http/problems.js';
import { isAdaptableApprovedPlan } from '../instructions/plan-v2.js';
import type { RunEffects } from '../persistence/run-effects.js';
import { localSessionEventRetentionMs, type RunStore } from '../persistence/run-store.js';
import { byocConflicts, enterByocConflictStage } from './byoc/conflicts.js';
import { retireByocSession, type ByocPhaseContext, type ByocRuntimePort } from './byoc/context.js';
import { byocPieces } from './byoc/pieces.js';
import { byocPlanning } from './byoc/planning.js';
import { byocWatch } from './byoc/watch.js';
import {
  createEffectsRunner, describeEffect, lostAccess, reconcileDelayMs, refusal, retryAfterSeconds, RunStopping,
} from './effects-runner.js';
import { enterFactoryConflictStage, factoryConflicts, recoverFactoryVisual } from './factory-managed/conflicts.js';
import {
  resolveWorkspacePath, retireLocalSession, workspaceRetentionMs, type LocalPhaseContext,
} from './factory-managed/context.js';
import type { LocalSessionSupervisor } from './factory-managed/local-sessions.js';
import {
  classifyGitError, formatLocalWorkspaceGitSummary, GitExecError,
} from './factory-managed/git-exec.js';
import { factoryPieces } from './factory-managed/pieces.js';
import { factoryPlanning } from './factory-managed/planning.js';
import type { VisualEvidenceUploader } from './factory-managed/visual-evidence.js';
import { factoryWatch } from './factory-managed/watch.js';
import type { GitWorkspacePort } from './factory-managed/workspace.js';
import { githubPieces, isApiFixSubject } from './github-managed/pieces.js';
import { githubConflicts } from './github-managed/conflicts.js';
import { documentPaths } from './github-managed/documents.js';
import { renderGitHubInstruction } from './github-managed/instructions.js';
import { holdVisualEvidence, visualEvidenceAttention, visualEvidenceProblem } from './pull-checks.js';
import { githubPlanning } from './github-managed/planning.js';
import { githubWatch } from './github-managed/pull.js';
import { mention, retire } from './github-managed/mentions.js';
import { classifyMergeability, conflictEvidenceCurrent } from './github/mergeability.js';
import type { FiledPieceIssue, Phase, PhaseContext, WorkModeStrategy } from './phase.js';
import { isTerminal, isVisualEvidenceSession, visualEvidenceSubjectPrefix } from './states.js';
import {
  RunAccessLost, runStates, type AccessLostCode, type AgentTasksPort, type AgentTaskState, type EffectKind, type EffectRecord,
  type LocalRunAccessPorts, type MergeMethod, type PullInfo, type RunAccess, type RunPorts, type RunRecord, type RunState,
  type SessionRecord, type WorkMode,
} from './types.js';
import { verifiedSessionUrl } from './session-url.js';
import { captureCost, costObservationMarker } from './costs.js';
import type { ActivityIngestPort } from './activity/types.js';
import { costTaskTakenUp, emitGithubTaskObservations, progressOf, runningSession } from './github-managed/copilot-sessions.js';
import { pickUsage } from './usage.js';
import { recordSafeFailure } from '../telemetry/errors.js';
import { domainOperation, markActiveDomainFailure, recordConflictAttempt, recordSessionFinished } from '../telemetry/domain.js';

export const pollMs = { active: 30_000, waiting: 20_000, auth: 60_000, parked: 60_000 } as const;
export const LOCAL_WORKSPACE_MAX_RETRIES = 3;
const LOCAL_FS_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOSPC', 'ENOTEMPTY']);
const FINALIZATION_MAX_ATTEMPTS = 3;
const FINALIZATION_MAX_WINDOW_MS = 60_000;
const FINALIZATION_BACKOFF_MS = [5_000, 15_000, 30_000] as const;
const FINALIZATION_MAX_PROVIDER_DRAINS_PER_TICK = 3;

export interface LocalEngineDeps {
  workspace: GitWorkspacePort;
  supervisor: LocalSessionSupervisor;
  workspacesRoot: string;
  visualUploader?: VisualEvidenceUploader | null;
}

export interface ByocEngineDeps {
  byoc: ByocRuntimePort;
  loadoutDigest: (runId: string, role: RunLoadoutRole) => string;
  onTerminal?: (runId: string) => void;
  timeoutSecs?: number;
}

type PhaseName = 'githubPlanning' | 'githubPieces' | 'githubConflicts' | 'githubWatch';
type LocalPhaseName = 'factoryPlanning' | 'factoryWatch' | 'factoryPieces' | 'factoryConflicts' | 'recoverFactoryVisual';
type LocalPhase = (ctx: LocalPhaseContext) => Promise<void>;
type ByocPhaseName = 'byocPlanning' | 'byocWatch' | 'byocPieces' | 'byocConflicts';
type ByocPhase = (ctx: ByocPhaseContext) => Promise<void>;
// An opened run's context, and whether opening it already settled its effects (after a reconnect).
type Opened = { ctx: PhaseContext; localCtx?: LocalPhaseContext; byocCtx?: ByocPhaseContext; settled: boolean };
const liveStates = runStates.filter((state) => !isTerminal(state));
// A stop always wins: a stopping run is never blocked on the requester again.
const blockableStates: readonly RunState[] = liveStates.filter((state) => state !== 'stopping');
const busyTasks = new Set<AgentTaskState>(['queued', 'in_progress']);
// Planner sessions are the only session effects without a piece. Like a filing write, each is an effect on the whole run,
// but a planner's wait is bounded: one still unknown this long after its reservation is abandoned, and planning then takes
// its refused path.
const plannerEffects = new Set<EffectKind>(['create_session', 'resume_session']);
const plannerWaitMs = 600_000;
// A run parked while every remaining piece waits on the requester. Those blockers clear on GitHub, so it keeps polling.
const parked = ({ state, attentionCode }: RunRecord) => state === 'needs_attention' && attentionCode === 'PIECES_BLOCKED';
const visualWaiting = ({ state, attentionCode }: RunRecord) =>
  state === 'needs_attention' && attentionCode === visualEvidenceAttention;
// A planner waiting for the requester, who answers on GitHub. Planning keeps reading it.
const plannerWaiting = ({ state, attentionCode }: RunRecord) => state === 'needs_attention' && attentionCode === 'PLANNER_WAITING';
// A run held while team runs aren't offered for its repository and work mode.
const disabled = ({ state, attentionCode }: RunRecord) => state === 'needs_attention' && attentionCode === 'RUNS_DISABLED';
// A run in needs_recovery while planning, where only a planner session's effect can hold it: planning makes no other effect
// on the whole run. It keeps polling until the effect settles or is abandoned.
const plannerHeld = ({ state, resumeState, attentionCode }: RunRecord) =>
  state === 'needs_recovery' && resumeState === 'planning' && attentionCode !== 'RUNNER_LOST';
// Runs that wait on the requester, or only on merges and reviews, poll at the slower rate.
const cadence = (run: RunRecord) => run.state === 'awaiting_approval' || run.state === 'ready_for_review' ||
  run.state === 'waiting_for_merge' || parked(run) || visualWaiting(run) || plannerWaiting(run) || disabled(run) || plannerHeld(run)
  ? pollMs.parked : pollMs.active;

const unavailableCall = () => Promise.reject(new ApiFailure('CAPABILITY_UNAVAILABLE'));
const absentTasks: AgentTasksPort = { task: unavailableCall, tasksSince: unavailableCall };
const defaultWorkMode = (): WorkModeStrategy => ({
  conflictResolution: true,
  start: unavailableCall,
  observe: unavailableCall,
  followUp: unavailableCall,
  retry: unavailableCall,
});

// Advances one due run per call, never overlapping. Every provider call runs with the requester's own grants, as opened by
// `access` for the run's connection generation, and every external effect goes through the effect ledger. `offered` says
// whether team runs are still offered for the run's repository and work mode.
export interface MergeRunInput { requestId: string; method: MergeMethod; expectedHeadSha: string }
export interface MergeRunResult { status: 'merged' | 'uncertain' }

const accessLossProblem: Record<AccessLostCode, ApiFailure['code']> = {
  REAUTH_REQUIRED: 'GRANT_REAUTH_REQUIRED',
  ACCESS_LOST: 'ACCESS_DENIED',
  ACCOUNT_CHANGED: 'ACCESS_UNVERIFIED',
  TARGET_GONE: 'NOT_FOUND',
  CONNECTION_REMOVED: 'NOT_FOUND',
  GENERATION_ADVANCED: 'ACTION_UNAVAILABLE',
};

export function createRunEngine(deps: {
  store: RunStore; effects: RunEffects; access: RunAccess; workModes?: (mode: WorkMode) => WorkModeStrategy;
  offered?: (run: RunRecord) => boolean; visualEvidenceEnabled?: () => boolean;
  activityIngest?: ActivityIngestPort;
  local?: LocalEngineDeps;
  byoc?: ByocEngineDeps;
  onRunChanged?: (runId: string, change: { urgent: boolean; stateChanged: boolean; versionBumped?: boolean }) => void;
  onPieceIssueFiled?: (run: RunRecord, issue: FiledPieceIssue) => void;
  verifyOwnershipBeforeWrite?: (run: RunRecord, signal?: AbortSignal) => Promise<'owned' | 'stepped_down' | 'unverified'>;
  requestKey?: Uint8Array; now?: () => number; newId?: () => string;
  phases?: Partial<Record<PhaseName, Phase>>;
  localPhases?: Partial<Record<LocalPhaseName, LocalPhase>>;
  byocPhases?: Partial<Record<ByocPhaseName, ByocPhase>>;
}): {
  runNext(signal?: AbortSignal): Promise<void>;
  refreshRun(runId: string, signal?: AbortSignal): Promise<void>;
  mergeRun(requesterId: string, runId: string, input: MergeRunInput, signal?: AbortSignal): Promise<MergeRunResult>;
  advanceFinalizations(signal?: AbortSignal): Promise<void>;
  cancelRun(runId: string): void;
  recoverInterrupted(): void;
  cleanupWorkspace(runId: string): Promise<void>;
} {
  const {
    store, effects, access, workModes = defaultWorkMode, offered = () => true,
    visualEvidenceEnabled = () => true, activityIngest, local, byoc, requestKey = new Uint8Array(32), now = Date.now, newId = randomUUID,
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
  const githubPhaseFor: Partial<Record<RunState, Phase>> = {
    planning: phases.githubPlanning, awaiting_approval: phases.githubWatch, working: phases.githubPieces,
    resolving_conflicts: phases.githubConflicts,
    ready_for_review: phases.githubWatch,
  };
  const factoryPhaseFor: Partial<Record<RunState, LocalPhase>> = {
    planning: localPhase.factoryPlanning,
    awaiting_approval: localPhase.factoryWatch,
    working: localPhase.factoryPieces,
    resolving_conflicts: localPhase.factoryConflicts,
    ready_for_review: localPhase.factoryWatch,
  };
  const byocPhaseFor: Partial<Record<RunState, ByocPhase>> = {
    planning: byocPhase.byocPlanning,
    awaiting_approval: byocPhase.byocWatch,
    working: byocPhase.byocPieces,
    resolving_conflicts: byocPhase.byocConflicts,
    ready_for_review: byocPhase.byocWatch,
  };
  let running: Promise<void> | undefined;
  const activeRunControllers = new Map<string, Set<AbortController>>();
  const localWorkspaceFailures = new Map<string, number>();
  const STEPPED_DOWN_ABORT = Symbol('run_stepped_down');

  function cancelRun(runId: string): void {
    localWorkspaceFailures.delete(runId);
    const controllers = activeRunControllers.get(runId);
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

  function createRunScope(runId: string, parentSignal: AbortSignal | undefined): {
    controller: AbortController;
    isSteppedDown: () => boolean;
    dispose: () => void;
  } {
    const controller = new AbortController();
    let controllers = activeRunControllers.get(runId);
    if (!controllers) {
      controllers = new Set();
      activeRunControllers.set(runId, controllers);
    }
    controllers.add(controller);

    const onParentAbort = () => {
      if (!controller.signal.aborted) controller.abort(parentSignal?.reason);
    };
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort(parentSignal.reason);
      } else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    return {
      controller,
      isSteppedDown: () => controller.signal.aborted && controller.signal.reason === STEPPED_DOWN_ABORT,
      dispose: () => {
        parentSignal?.removeEventListener('abort', onParentAbort);
        const set = activeRunControllers.get(runId);
        if (set) {
          set.delete(controller);
          if (set.size === 0) activeRunControllers.delete(runId);
        }
      },
    };
  }

  function isOwnershipCurrent(runId: string, expectedEpoch: number): boolean {
    const live = store.run(runId);
    return live !== undefined && live.syncMode === 'owned' && live.ownershipEpoch === expectedEpoch;
  }

  type RunChangeFingerprint = { state: RunState; snapshotVersion: number; milestone: string; routine: string };

  function captureFingerprint(runId: string): RunChangeFingerprint | null {
    const run = store.run(runId);
    if (!run || run.syncMode !== 'owned') return null;
    const revisions = store.revisions(runId);
    const pieces = store.pieces(runId);
    const rounds = pieces.map((piece) => store.rounds(runId, piece.pieceId));
    const stage = store.conflictStage(runId) ?? null;
    const attempts = store.conflictAttempts(runId);
    const sessions = store.sessions(runId);
    const costs = store.costCheckpoints(runId);
    const allEffects = effects.all(runId);

    const milestone = JSON.stringify({
      state: run.state,
      resumeState: run.resumeState,
      attentionCode: run.attentionCode,
      attentionNote: run.attentionNote,
      pendingFeedback: run.pendingFeedback,
      planCorrectionUsed: run.planCorrectionUsed,
      pull: run.pull,
      revisions: revisions.map((r) => [r.revision, r.decision, r.headSha, r.decidedAt]),
      pieces: pieces.map((p) => [
        p.pieceId, p.state, p.blocker, p.issueNumber, p.issueId, p.prNumber, p.headSha,
        p.roundsUsed, p.openFindings, p.attempts, p.retryGuidance,
      ]),
      rounds: rounds.map((pieceRounds) =>
        pieceRounds.map((r) => [r.attempt, r.state, r.counted, r.verdict?.verdict ?? null, r.commentId, r.apiReviewStatus])),
      conflictStage: stage
        ? [stage.outcome, stage.attempts, stage.expectedBaseSha, stage.expectedHeadSha, stage.problemCode, stage.manualRecheck]
        : null,
      conflictAttempts: attempts.map((a) => [a.attempt, a.state, a.outcome, a.problemCode]),
    });

    const routine = JSON.stringify({
      checks: pieces.map((p) => [p.pieceId, p.checks, p.checksPassed, p.checksTotal]),
      sessions: sessions.map((s) => [
        s.id, s.pieceId, s.role, s.model, s.modelSource ?? null, s.sessionId, s.sessionUrl, s.headSha,
        s.pendingTurnId, s.providerState, s.readMarker, s.turnEndedAt, s.active, s.usageSource,
        s.usage?.aiCredits ?? null, s.usage?.premiumRequests ?? null,
      ]),
      costs: costs.map((c) => [
        c.stage, c.runSessionId, c.source, c.sourceId, c.usage.aiCredits, c.usage.premiumRequests,
        c.sourceCoverage?.aiCredits ?? null, c.sourceCoverage?.premiumRequests ?? null,
      ]),
      effects: allEffects.map((e) => [e.id, e.state, e.providerRef, e.problemCode, e.attempts]),
    });

    return { state: run.state, snapshotVersion: run.snapshotVersion, milestone, routine };
  }

  function notifyIfChanged(runId: string, before: RunChangeFingerprint | null): void {
    if (!before || !deps.onRunChanged) return;
    const after = captureFingerprint(runId);
    if (!after) return;
    const versionBumped = after.snapshotVersion !== before.snapshotVersion;
    if (after.milestone !== before.milestone) {
      deps.onRunChanged(runId, { urgent: true, stateChanged: after.state !== before.state, versionBumped });
    } else if (after.routine !== before.routine) {
      deps.onRunChanged(runId, { urgent: false, stateChanged: false, versionBumped });
    }
  }

  const context = (run: RunRecord, ports: RunPorts, signal: AbortSignal | undefined): PhaseContext =>
    ({ run, ports, store, effects: runner, workMode: workModes(run.workMode), now, newId, signal,
      ...(activityIngest && { activityIngest }),
      visualEvidenceEnabled: run.workMode === 'byoc' ? false : visualEvidenceEnabled(),
      ...(deps.onPieceIssueFiled && { onPieceIssueFiled: (issue: FiledPieceIssue) => deps.onPieceIssueFiled!(run, issue) }) });

  const byocContext = (
    run: RunRecord,
    github: RunPorts['github'],
    signal: AbortSignal | undefined,
  ): { ctx: PhaseContext; byocCtx: ByocPhaseContext } => {
    const phaseCtx = context(run, { github, tasks: absentTasks }, signal);
    const byocCtx: ByocPhaseContext = {
      run,
      github,
      byoc: byoc!.byoc,
      loadoutDigest: byoc!.loadoutDigest,
      store,
      effects: runner,
      phaseCtx,
      remoteUrl: `https://github.com/${encodeURIComponent(run.repoOwner)}/${encodeURIComponent(run.repoName)}.git`,
      author: {
        name: run.requesterLogin,
        email: `${run.requesterGithubId}+${run.requesterLogin}@users.noreply.github.com`,
      },
      now,
      newId,
      signal,
      ...(byoc!.timeoutSecs !== undefined && { timeoutSecs: byoc!.timeoutSecs }),
    };
    return { ctx: phaseCtx, byocCtx };
  };

  const localContext = (run: RunRecord, localPorts: LocalRunAccessPorts, signal: AbortSignal | undefined):
    { ctx: PhaseContext; localCtx: LocalPhaseContext } => {
    const phaseCtx = context(run, { github: localPorts.github, tasks: absentTasks }, signal);
    const localCtx: LocalPhaseContext = {
      run,
      host: localPorts.host,
      workspace: local!.workspace,
      supervisor: local!.supervisor,
      store,
      effects: runner,
      phaseCtx,
      visualUploader: local!.visualUploader ?? null,
      workspacesRoot: local!.workspacesRoot,
      remoteUrl: localPorts.remoteUrl,
      gitAuth: localPorts.gitAuth,
      copilotToken: localPorts.copilotToken,
      author: localPorts.author,
      now,
      newId,
      signal,
      visualEvidenceEnabled: visualEvidenceEnabled(),
    };
    return { ctx: phaseCtx, localCtx };
  };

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

  const eventPurgeIntervalMs = 3_600_000;
  let lastEventPurgeAt = -Infinity;

  interface EngineActivityCursor {
    wasFinalized: boolean;
  }

  interface FinalizationRetryState {
    attempts: number;
    backoffOffset: number;
    nextAttemptAt: number;
    startedAt: number;
  }

  const finalizationAttempts = new Map<string, FinalizationRetryState>();
  const pendingImmediateFinalize = new Set<string>();

  function captureEngineActivityCursor(runId: string): EngineActivityCursor | null {
    const run = store.run(runId);
    if (!run || run.syncMode === 'mirrored') return null;
    return {
      wasFinalized: run.activityFinalizedAt !== null,
    };
  }

  function isOwnedTerminalAtEpoch(runId: string, expectedEpoch?: number): RunRecord | null {
    const latest = store.run(runId);
    if (!latest || latest.syncMode !== 'owned' || !isTerminal(latest.state)) return null;
    if (expectedEpoch !== undefined && latest.ownershipEpoch !== expectedEpoch) return null;
    return latest;
  }

  function finalizeRun(runId: string, _state: RunState, at = now(), expectedEpoch?: number): boolean {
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
        payload: {
          reason,
          attempts,
          state: latest.state,
        },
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
      error instanceof ApiFailure
      && (
        error.code === 'NOT_FOUND'
        || error.code === 'ACCESS_DENIED'
        || error.code === 'GRANT_REAUTH_REQUIRED'
        || error.code === 'ACCESS_UNVERIFIED'
      )
    ) {
      return error.code;
    }
    return null;
  }

  function recentGithubSessionsToDrain(runId: string): SessionRecord[] {
    const seenAt = (row: SessionRecord) => row.observedAt ?? row.createdAt;
    const candidates = store.sessions(runId)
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
      const configuredModel = row.role === 'planner' ? run.planner.model
        : row.role === 'implementer' ? run.implementer.model
          : conflictResolver ? run.merger.model
            : row.role === 'resolver' ? 'auto' : run.reviewer.model;
      const providerPicked = (run.workMode === 'github_managed' && row.role !== 'planner') || configuredModel === 'auto';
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
    if (after.workMode === 'factory_managed' && hasLiveLocalSession(after.id)) {
      return;
    }
    if (immediate) {
      finalizeRun(after.id, after.state, now(), epoch);
      return;
    }
    if (after.workMode === 'factory_managed' || after.workMode === 'byoc') {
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
      if (run.syncMode === 'mirrored' || pendingImmediateFinalize.has(run.id)) continue;
      const expectedEpoch = run.ownershipEpoch;
      const current = now();
      const state = finalizationAttempts.get(run.id);
      const startedAt = state?.startedAt ?? current;

      if (state !== undefined && current - state.startedAt >= FINALIZATION_MAX_WINDOW_MS) {
        recordFinalizationIncomplete(run, 'FINALIZATION_TIMEOUT', state.attempts, current, expectedEpoch);
        finalizeRun(run.id, run.state, current, expectedEpoch);
        continue;
      }

      if (state !== undefined && current < state.nextAttemptAt) {
        continue;
      }

      if (run.workMode === 'factory_managed') {
        if (!hasLiveLocalSession(run.id)) {
          finalizeRun(run.id, run.state, current, expectedEpoch);
        }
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

      if (providerDrains >= maxProviderDrains) {
        continue;
      }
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
        const nextAttempts = (state?.attempts ?? 0) + 1;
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
        const backoffOffset = state?.backoffOffset ?? 0;
        const backoffIndex = Math.min(nextAttempts - 1 + backoffOffset, FINALIZATION_BACKOFF_MS.length - 1);
        finalizationAttempts.set(run.id, {
          attempts: nextAttempts,
          backoffOffset,
          nextAttemptAt: attemptAt + FINALIZATION_BACKOFF_MS[backoffIndex]!,
          startedAt,
        });
      }
    }
  }

  function purgeExpiredConsoleEvents(force = false): void {
    const current = now();
    if (!force && current - lastEventPurgeAt < eventPurgeIntervalMs) return;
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

  function end(runId: string, to: 'failed' | 'stopped', code: string) {
    const transitioned = store.atomic(() =>
      store.transition(runId, liveStates, to, { attentionCode: code, attentionNote: null }),
    );
    if (transitioned) pendingImmediateFinalize.add(runId);
  }

  function remediationRound(run: RunRecord, session: SessionRecord) {
    if (run.workMode !== 'github_managed' || !run.pull || session.role !== 'implementer' || session.pieceId === null) return;
    const piece = store.pieces(run.id).find(({ pieceId }) => pieceId === session.pieceId);
    if (!piece) return;
    const effect = session.pendingTurnId === null ? undefined : effects.find(run.id, 'post_comment', session.pendingTurnId);
    const round = store.rounds(run.id, piece.pieceId).findLast((candidate) =>
      candidate.apiReviewStatus === 'completed' && (candidate.apiReviewFindingCount ?? 0) > 0 &&
      (candidate.state === 'followed_up' || (candidate.state === 'posted' &&
        (effect?.state === 'confirmed' || effect?.state === 'uncertain' || effect?.state === 'in_flight'))) &&
      isApiFixSubject(piece, candidate, run.pull!.number, session.pendingTurnId));
    return round ? { piece, round } : undefined;
  }

  function detachRemediation(run: RunRecord, session: SessionRecord) {
    const remediation = remediationRound(run, session);
    retireSession(run.id, session, { ...(remediation && { pendingTurnId: null }) });
    if (remediation) {
      store.updateRound(run.id, remediation.piece.pieceId, remediation.round.attempt, { state: 'discarded' });
      store.addActivity(run.id, 'note', 'Copilot remediation: detached', remediation.piece.pieceId);
    }
  }

  function retireSession(runId: string, session: SessionRecord, patch: Partial<SessionRecord> = {}): void {
    const current = store.sessions(runId).find(({ id }) => id === session.id);
    if (!current) return;
    const mode = store.run(runId)?.workMode ?? current.workMode;
    store.updateSession(session.id, { active: false, ...patch });
    const providerState = current.providerState;
    const outcome = current.turnEndedAt !== null || providerState === 'completed' || providerState === 'idle'
      ? 'success'
      : providerState === 'failed' || providerState === 'timed_out' ? 'failure' : 'cancelled';
    if (mode === 'github_managed' && current.active) {
      queueMicrotask(() => {
        const persisted = store.sessions(runId).find(({ id }) => id === session.id);
        if (persisted && !persisted.active) {
          recordSessionFinished(session.role, outcome, mode);
        }
      });
    }
  }

  // A stopping run whose sessions can't be observed any more stops at once; the sessions finish on their own. Returns
  // false when the run isn't stopping.
  function endStopping(runId: string): boolean {
    const stopped = store.atomic(() => {
      if (!store.transition(runId, ['stopping'], 'stopped', { attentionCode: null, attentionNote: null })) return false;
      const run = store.run(runId) as RunRecord;
      for (const session of store.sessions(runId).filter(({ active }) => active)) detachRemediation(run, session);
      markWorkspaceForCleanup(runId);
      return true;
    });
    if (stopped) pendingImmediateFinalize.add(runId);
    return stopped;
  }

  // Blocks the run on the requester unless, by now, it is stopping or has ended: a stop can land while a tick awaits the
  // provider, and the run's current state decides.
  function hold(runId: string, to: 'needs_auth' | 'needs_recovery', code: string, note: string | null = null): boolean {
    return store.transition(runId, blockableStates, to, { attentionCode: code, attentionNote: note });
  }

  // Holds the run in needs_recovery on an effect whose outcome can't be confirmed, naming it. A run already held on that
  // effect stays as it is, with no transition and no activity row.
  function unconfirmed(run: RunRecord, effect: EffectRecord) {
    const note = `Couldn't confirm: ${describeEffect(effect)}`;
    const held = run.state === 'needs_recovery' && run.attentionCode === 'EFFECT_UNCERTAIN' && run.attentionNote === note;
    if (!held) hold(run.id, 'needs_recovery', 'EFFECT_UNCERTAIN', note);
  }

  function accessLost(runId: string, code: AccessLostCode) {
    // Removing the connection stops the run; its issues and pull requests stay as they are.
    if (code === 'CONNECTION_REMOVED') {
      if (endStopping(runId)) {
        scheduleTerminalWorkspaceCleanup(runId);
        return;
      }
      end(runId, 'stopped', 'CONNECTION_REMOVED');
      scheduleTerminalWorkspaceCleanup(runId);
      return;
    }
    // The requester has already stopped the run, so it never waits for a reconnect.
    if (code !== 'GENERATION_ADVANCED' && endStopping(runId)) {
      scheduleTerminalWorkspaceCleanup(runId);
      return;
    }
    if (code === 'TARGET_GONE') {
      end(runId, 'failed', 'REPOSITORY_GONE');
      scheduleTerminalWorkspaceCleanup(runId);
      return;
    }
    if (hold(runId, 'needs_auth', code)) schedule(runId, now() + pollMs.auth);
  }

  // Settles the run's uncertain effects. One that stays unknown blocks its piece, or, for an effect on the whole run (a filing
  // write or a planner session), the whole run, naming it. A planner effect still unknown 10 minutes after its reservation is
  // abandoned instead, and a run held on its planner resumes once nothing unknown holds it. A stopping run is never blocked or
  // resumed: it makes no new effects. The decisions are made against the run's current state. Returns false while the run is
  // blocked.
  async function settled(ctx: PhaseContext): Promise<boolean> {
    const unknown = await runner.settle(ctx);
    return store.atomic(() => {
      const run = store.run(ctx.run.id);
      if (!run || run.syncMode === 'mirrored' || run.ownershipEpoch !== ctx.run.ownershipEpoch) return false;
      if (!blockableStates.includes(run.state)) return true;
      for (const { pieceId } of unknown) {
        if (pieceId !== null) store.updatePiece(run.id, pieceId, { blocker: 'effect_uncertain' });
      }
      const runWide = unknown.filter(({ pieceId }) => pieceId === null);
      const lapsed = runWide.filter(({ kind, reservedAt }) => plannerEffects.has(kind) && now() - reservedAt >= plannerWaitMs);
      for (const effect of lapsed) runner.abandon(effect);
      const blocking = runWide.find((effect) => !lapsed.includes(effect));
      if (blocking) {
        unconfirmed(run, blocking);
        return false;
      }
      const awaitingMergeReconcile = run.state === 'ready_for_review'
        ? effects.unsettled(run.id).find(({ kind, state }) =>
          (kind === 'merge_pull' || kind === 'mark_ready') && (state === 'in_flight' || state === 'uncertain'))
        : undefined;
      if (awaitingMergeReconcile) {
        unconfirmed(run, awaitingMergeReconcile);
        store.schedule(run.id, awaitingMergeReconcile.updatedAt + reconcileDelayMs);
        return false;
      }
      if (plannerHeld(run)) {
        store.resume(run.id);
        store.schedule(run.id, now() + cadence(store.run(run.id) as RunRecord));
      }
      return true;
    });
  }

  async function openOnce(target: RunRecord, signal: AbortSignal | undefined): Promise<Omit<Opened, 'settled'>> {
    if (target.workMode === 'factory_managed') {
      if (!access.openLocal) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const localPorts = await access.openLocal(target, signal);
      if (!local) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return localContext(target, localPorts, signal);
    }
    if (target.workMode === 'byoc') {
      if (!byoc) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const github = access.openRepository
        ? await access.openRepository(target, signal)
        : (await access.open(target, signal)).github;
      return byocContext(target, github, signal);
    }
    return { ctx: context(target, await access.open(target, signal), signal) };
  }

  // After a verified reconnect, the effects made under the old generation are reconciled with the new grants first, and
  // the run is then reported as settled. It moves to the new generation once every one of them was looked up: an unknown
  // effect on the whole run blocks the run, and an unknown piece effect its piece. A stopping run makes no new effects, so it
  // moves on at once.
  async function open(run: RunRecord, signal: AbortSignal | undefined): Promise<Opened | undefined> {
    try {
      return { ...(await openOnce(run, signal)), settled: false };
    } catch (error) {
      const generation = error instanceof RunAccessLost && error.code === 'GENERATION_ADVANCED' ? error.generation : null;
      if (generation === null) throw error;
      const reopened = { ...run, connectionGeneration: generation };
      const opened = await openOnce(reopened, signal);
      if (!(await settled(opened.ctx))) return undefined;
      const waiting = effects.unsettled(run.id)
        .some(({ state, updatedAt }) => state !== 'failed' && now() - updatedAt < reconcileDelayMs);
      if (run.state !== 'stopping' && waiting) return undefined;
      store.advanceGeneration(run.id, generation);
      return { ...opened, settled: true };
    }
  }

  // A revoked grant can still be read, so a run waiting on auth resumes only once each grant answers a call for the
  // requester. Until then it stays as it is, with no transition and no activity row.
  async function reauthorized(
    ctx: PhaseContext,
    localCtx?: LocalPhaseContext,
    byocCtx?: ByocPhaseContext,
  ): Promise<boolean> {
    const { run, ports } = ctx;
    if (run.workMode === 'byoc' && byocCtx) {
      try {
        if (!(await byocCtx.github.issue(run.parentIssueNumber))) {
          if (!isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
          await endByoc(byocCtx, 'failed', 'ISSUE_GONE');
          return false;
        }
      } catch (error) {
        if (!isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
        if (!(error instanceof RunAccessLost) && !lostAccess(error)) throw error;
        if (endStopping(run.id)) {
          await byocCtx.byoc.revokeRunLeases(run.id, 'RUN_STOPPED');
          byoc?.onTerminal?.(run.id);
        } else {
          schedule(run.id, now() + pollMs.auth);
        }
        return false;
      }
      if (!isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
      store.resume(run.id);
      return true;
    }
    if (run.workMode === 'factory_managed' && localCtx) {
      try {
        if (!(await localCtx.host.issue(run.parentIssueNumber))) {
          if (!isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
          await endLocal(localCtx, 'failed', 'ISSUE_GONE');
          return false;
        }
        await localCtx.copilotToken();
      } catch (error) {
        if (!isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
        if (!(error instanceof RunAccessLost) && !lostAccess(error)) throw error;
        if (endStopping(run.id)) {
          await localCtx.supervisor.abortForRun(run.id);
          await cleanupWorkspace(run.id);
        } else {
          schedule(run.id, now() + pollMs.auth);
        }
        return false;
      }
      if (!isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
      store.resume(run.id);
      return true;
    }
    try {
      if (!(await ports.github.issue(run.parentIssueNumber))) {
        if (!isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
        end(run.id, 'failed', 'ISSUE_GONE');
        return false;
      }
      await ports.tasks.tasksSince(run.requesterGithubId, now());
    } catch (error) {
      if (!isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
      if (!lostAccess(error)) throw error;
      if (!endStopping(run.id)) schedule(run.id, now() + pollMs.auth);
      return false;
    }
    if (!isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
    store.resume(run.id);
    return true;
  }

  async function recoverVisual(ctx: PhaseContext): Promise<void> {
    const { run, store, ports: { github } } = ctx;
    if (!run.pull) return;
    const resolver = store.activeSession(run.id, 'resolver', null);
    const activeVisual = resolver && isVisualEvidenceSession(resolver) ? resolver : undefined;
    const pull = await github.pull(run.pull.number);
    if (!pull || pull.state !== 'open') {
      if (activeVisual) retire(ctx, activeVisual);
      return void await phases.githubWatch(ctx);
    }
    if (ctx.visualEvidenceEnabled === false) {
      store.atomic(() => {
        if (activeVisual) retire(ctx, activeVisual);
        store.resetConflictStage(run.id, pull.headSha, true);
        store.transition(run.id, ['needs_attention'], 'working', { attentionCode: null, attentionNote: null });
        store.addActivity(run.id, 'note', 'Visual evidence check disabled');
      });
      return;
    }
    const resumeVerified = () => {
      store.atomic(() => {
        if (activeVisual) retire(ctx, activeVisual);
        store.resetConflictStage(run.id, pull.headSha, true);
        store.transition(run.id, ['needs_attention'], 'working', { attentionCode: null, attentionNote: null });
        store.addActivity(run.id, 'note', 'Visual evidence rechecked');
      });
    };
    const postVisualFix = async (subject: string, problem: string) => {
      const rendered = renderGitHubInstruction({
        pass: 'fix_visual_evidence',
        pullNumber: pull.number,
        baseBranch: run.defaultBranch,
        planDirectory: documentPaths(run.parentIssueNumber).directory,
        keepDraft: pull.draft,
        problem,
        customInstructions: run.customInstructions,
      });
      if (!rendered.ok) {
        if (activeVisual) retire(ctx, activeVisual);
        holdVisualEvidence(ctx, `${problem} Could not request Copilot automatically. Update the pull request or retry with Copilot.`);
        return;
      }
      const posted = await mention(ctx, pull, {
        role: 'resolver', pieceId: null, subject,
        body: rendered.text,
      });
      if (posted.status === 'sent') {
        store.addActivity(run.id, 'note', 'Requested Copilot to add before/after visual evidence');
        schedule(run.id, now() + pollMs.active);
      } else if (posted.status === 'pending') {
        // Preserve Retry-After scheduling when rate-limited (state stays 'reserved').
        if (effects.find(run.id, 'post_comment', subject)?.state !== 'reserved') schedule(run.id, now() + pollMs.active);
      } else {
        store.addActivity(run.id, 'note', posted.note);
        holdVisualEvidence(ctx, `${problem} Could not request Copilot automatically. Update the pull request or retry with Copilot.`);
      }
    };
    if (activeVisual) {
      const subject = activeVisual.pendingTurnId as string;
      if (ctx.effects.confirmedAt(ctx, 'post_comment', subject) !== null) {
        const progress = await progressOf(ctx, activeVisual, pull);
        if (progress.kind === 'working' || progress.kind === 'waiting') {
          schedule(run.id, now() + pollMs.active);
          return;
        }
        const problem = await visualEvidenceProblem(ctx, pull);
        if (problem === null) {
          resumeVerified();
          return;
        }
        retire(ctx, activeVisual, progress.kind === 'failed' ? 'failure' : undefined);
        if (progress.kind === 'agent_waiting') {
          holdVisualEvidence(ctx, 'Copilot is waiting for input while adding before/after screenshots. Continue on GitHub, then recheck or retry.');
          return;
        }
        if (progress.kind === 'failed') {
          holdVisualEvidence(ctx, `${problem} Copilot failed to add visual evidence. Update the pull request or retry with Copilot.`);
          return;
        }
        holdVisualEvidence(ctx, `${problem} Copilot finished without valid before/after screenshots. Update the pull request or retry with Copilot.`);
        return;
      }
      // Unconfirmed reserved visual-evidence retry: check if screenshots already appeared, or wait if another PR session is running.
      const problem = await visualEvidenceProblem(ctx, pull);
      if (problem === null) {
        resumeVerified();
        return;
      }
      if (!ctx.effects.attempted(ctx, 'post_comment', subject) && (await runningSession(ctx, pull)) !== null) {
        schedule(run.id, now() + pollMs.active);
        return;
      }
      await postVisualFix(subject, problem);
      return;
    }
    const problem = await visualEvidenceProblem(ctx, pull);
    if (problem === null) {
      resumeVerified();
      return;
    }
    const prefix = visualEvidenceSubjectPrefix(pull.number);
    const firstSubject = `${prefix}1`;
    const firstEffect = effects.find(run.id, 'post_comment', firstSubject);
    if (effects.countByPrefix(run.id, 'post_comment', prefix) === 0 || firstEffect?.state === 'reserved') {
      if ((await runningSession(ctx, pull)) !== null) {
        schedule(run.id, now() + pollMs.active);
        return;
      }
      await postVisualFix(firstSubject, problem);
      return;
    }
    holdVisualEvidence(ctx, problem);
  }

  async function stopByoc(byocCtx: ByocPhaseContext): Promise<void> {
    const { run } = byocCtx;
    await byocCtx.byoc.revokeRunLeases(run.id, 'RUN_STOPPED');
    store.atomic(() => {
      for (const session of store.sessions(run.id).filter(({ active }) => active)) retireByocSession(byocCtx, session);
      store.transition(run.id, ['stopping'], 'stopped', { attentionCode: null, attentionNote: null });
    });
    byoc?.onTerminal?.(run.id);
  }

  async function endByoc(byocCtx: ByocPhaseContext, to: 'failed' | 'stopped', code: string): Promise<void> {
    const { run } = byocCtx;
    await byocCtx.byoc.revokeRunLeases(run.id, code);
    store.atomic(() => {
      for (const session of store.sessions(run.id).filter(({ active }) => active)) retireByocSession(byocCtx, session);
      end(run.id, to, code);
    });
    byoc?.onTerminal?.(run.id);
  }

  async function stopLocal(localCtx: LocalPhaseContext): Promise<void> {
    const { run } = localCtx;
    await localCtx.supervisor.abortForRun(run.id);
    const stopped = store.atomic(() => {
      for (const session of store.sessions(run.id).filter(({ active }) => active)) retireLocalSession(localCtx, session);
      const transitioned = store.transition(run.id, ['stopping'], 'stopped', { attentionCode: null, attentionNote: null });
      markWorkspaceForCleanup(run.id);
      return transitioned;
    });
    if (stopped) pendingImmediateFinalize.add(run.id);
    await cleanupWorkspace(run.id);
  }

  async function endLocal(localCtx: LocalPhaseContext, to: 'failed' | 'stopped', code: string): Promise<void> {
    const { run } = localCtx;
    await localCtx.supervisor.abortForRun(run.id);
    const ended = store.atomic(() => {
      for (const session of store.sessions(run.id).filter(({ active }) => active)) retireLocalSession(localCtx, session);
      const transitioned = store.transition(run.id, liveStates, to, { attentionCode: code, attentionNote: null });
      markWorkspaceForCleanup(run.id);
      return transitioned;
    });
    if (ended) pendingImmediateFinalize.add(run.id);
    await cleanupWorkspace(run.id);
  }

  // Stopping never closes issues or pull requests: the run waits until no session is queued or in progress. A run stopped
  // from a blocked state keeps no attention code.
  async function stop(ctx: PhaseContext) {
    const { run, ports } = ctx;
    for (const session of store.sessions(run.id).filter(({ active }) => active)) {
      const observationMarker = costObservationMarker(store, run.id, ctx.now());
      const task = session.sessionId === null ? null : await ports.tasks.task(session.sessionId);
      const measured = task ? pickUsage(task.usage, null) : null;
      const costEligible = task !== null && (session.workMode !== 'github_managed' || costTaskTakenUp(store, session, task));
      if (task) {
        const sessionUrl = verifiedSessionUrl(run, { sessionId: task.id, sessionUrl: task.url });
        const conflictResolver = session.role === 'resolver' && !isVisualEvidenceSession(session);
        const configuredModel = session.role === 'planner' ? run.planner.model
          : session.role === 'implementer' ? run.implementer.model
            : conflictResolver ? run.merger.model
              : session.role === 'resolver' ? 'auto' : run.reviewer.model;
        const providerPicked = (run.workMode === 'github_managed' && session.role !== 'planner') || configuredModel === 'auto';
        const resolvedModel = providerPicked && task.model ? task.model : undefined;
        store.atomic(() => {
          const current = store.sessions(run.id).find((s) => s.id === session.id) ?? session;
          store.updateSession(session.id, {
            providerState: task.state,
            observedAt: ctx.now(),
            sessionUrl,
            ...(resolvedModel !== undefined && { model: resolvedModel, modelSource: 'provider' as const }),
            ...(measured && costEligible && { usageSource: measured.source, usage: measured.usage }),
            ...((task.state === 'completed' || task.state === 'idle') && {
              turnEndedAt: current.turnEndedAt ?? ctx.now(),
            }),
          });
          if (measured && costEligible) {
            captureCost(store, session, measured.source, task.id, measured.usage, observationMarker);
          }
          if (ctx.activityIngest && session.workMode === 'github_managed') {
            emitGithubTaskObservations({
              ingest: ctx.activityIngest,
              row: session,
              task,
              sessionUrl,
              resolvedModel,
              measured,
              costEligible,
              occurredAt: ctx.now(),
              store,
              previousSessionId: current.sessionId,
              previousProviderState: current.providerState,
            });
          }
        });
      }
      if (task && busyTasks.has(task.state)) continue;
      const remediation = remediationRound(run, session);
      if (!remediation) {
        retireSession(run.id, session);
        continue;
      }
      const { piece, round } = remediation;
      let outcome: 'succeeded' | 'failed' | 'detached' = 'detached';
      if (task && ['failed', 'timed_out', 'cancelled'].includes(task.state)) outcome = 'failed';
      if (task && (task.state === 'completed' || task.state === 'idle')) {
        try {
          const pull = await ports.github.pull(run.pull!.number);
          if (pull?.state === 'open') {
            outcome = pull.headSha === session.headSha ? 'failed' : 'succeeded';
            if (outcome === 'succeeded') {
              const compared = await ports.github.compare(session.headSha as string, pull.headSha);
              if (compared.complete && compared.files.length === 0) outcome = 'failed';
            }
          }
        } catch {
          outcome = 'detached';
        }
      }
      store.atomic(() => {
        retireSession(run.id, session, { pendingTurnId: null });
        store.updateRound(run.id, piece.pieceId, round.attempt, {
          state: outcome === 'succeeded' ? 'concluded' : outcome === 'failed' ? 'failed' : 'discarded',
        });
        store.addActivity(run.id, 'note', `Copilot remediation: ${outcome}`, piece.pieceId);
      });
    }
    if (store.sessions(run.id).every(({ active }) => !active)) {
      const stopped = store.atomic(() =>
        store.transition(run.id, ['stopping'], 'stopped', { attentionCode: null, attentionNote: null }),
      );
      if (stopped) pendingImmediateFinalize.add(run.id);
    }
  }

  async function dispatch(ctx: PhaseContext, localCtx?: LocalPhaseContext, byocCtx?: ByocPhaseContext) {
    const { run, ports } = ctx;
    if (run.workMode === 'byoc' && byocCtx) {
      if (run.state === 'stopping') return stopByoc(byocCtx);
      const phase = parked(run) ? byocPhase.byocPieces
        : plannerWaiting(run) ? byocPhase.byocPlanning
        : byocPhaseFor[run.state];
      if (!phase) return;
      if (!(await byocCtx.github.issue(run.parentIssueNumber))) return endByoc(byocCtx, 'failed', 'ISSUE_GONE');
      await phase(byocCtx);
      const latest = store.run(run.id);
      if (latest && isTerminal(latest.state)) byoc?.onTerminal?.(run.id);
      return;
    }
    if (run.workMode === 'factory_managed' && localCtx) {
      if (run.state === 'stopping') return stopLocal(localCtx);
      if (visualWaiting(run)) {
        if (!(await localCtx.host.issue(run.parentIssueNumber))) return endLocal(localCtx, 'failed', 'ISSUE_GONE');
        return localPhase.recoverFactoryVisual(localCtx);
      }
      const phase = parked(run) ? localPhase.factoryPieces
        : plannerWaiting(run) ? localPhase.factoryPlanning
        : factoryPhaseFor[run.state];
      if (!phase) return;
      if (!(await localCtx.host.issue(run.parentIssueNumber))) return endLocal(localCtx, 'failed', 'ISSUE_GONE');
      await domainOperation('run.phase', { 'run.id': run.id, 'run.phase': run.state }, () =>
        phase(localCtx), undefined, false);
      return;
    }
    if (run.state === 'stopping') return stop(ctx);
    if (visualWaiting(run) && !(await ports.github.issue(run.parentIssueNumber))) return end(run.id, 'failed', 'ISSUE_GONE');
    if (visualWaiting(run)) return recoverVisual(ctx);
    const phase = parked(run) ? phases.githubPieces : plannerWaiting(run) ? phases.githubPlanning : githubPhaseFor[run.state];
    if (!phase) return;
    if (!(await ports.github.issue(run.parentIssueNumber))) return end(run.id, 'failed', 'ISSUE_GONE');
    await domainOperation('run.phase', { 'run.id': run.id, 'run.phase': run.state }, () =>
      phase(ctx), undefined, false);
  }

  // A run whose team runs the owner no longer offers is held quietly in needs_attention, with one transition, until they are
  // offered again; it then resumes where it was. A stopping run is never held. Returns false while the run is held.
  function offer(runId: string): boolean {
    const run = store.run(runId) as RunRecord;
    if (run.state === 'stopping') return true;
    if (offered(run)) {
      if (!disabled(run)) return true;
      store.resume(runId);
      schedule(runId, now() + cadence(store.run(runId) as RunRecord));
      return true;
    }
    if (!disabled(run)) store.transition(runId, blockableStates, 'needs_attention', { attentionCode: 'RUNS_DISABLED', attentionNote: null });
    schedule(runId, now() + pollMs.parked);
    return false;
  }

  function localWorkspaceFailureSummary(error: unknown): {
    scope: 'local' | 'remote';
    summary: string;
    lockedPaths: string[];
    subcommand?: string;
  } | null {
    if (error instanceof GitExecError) {
      const classification = classifyGitError(error);
      if (classification.scope === 'remote') {
        return { scope: 'remote', summary: `Git remote ${error.subcommand} failed`, lockedPaths: [], subcommand: error.subcommand };
      }
      return {
        scope: 'local',
        summary: formatLocalWorkspaceGitSummary(error, classification),
        lockedPaths: classification.lockedPaths,
        subcommand: error.subcommand,
      };
    }
    if (error instanceof Error) {
      const fsCode = (error as NodeJS.ErrnoException).code;
      if (typeof fsCode === 'string' && LOCAL_FS_ERROR_CODES.has(fsCode)) {
        return { scope: 'local', summary: `Local workspace filesystem operation failed (${fsCode})`, lockedPaths: [] };
      }
      if (error.message.startsWith('WORKSPACE_ESCAPE:') || error.message.startsWith('FORBIDDEN_PATH_MODIFIED:')) {
        return { scope: 'local', summary: 'Local workspace validation failed', lockedPaths: [] };
      }
    }
    return null;
  }

  function recover(runId: string, error: unknown, signal: AbortSignal | undefined) {
    // A stop landed mid-tick, so the run made no new effect; its next tick runs the stop phase.
    if (error instanceof RunStopping) return;
    if (error instanceof RunAccessLost) return accessLost(runId, error.code);
    const lost = lostAccess(error);
    if (lost) return accessLost(runId, lost);
    if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') {
      return schedule(runId, now() + retryAfterSeconds(error) * 1_000);
    }
    if (signal?.aborted) return;
    markActiveDomainFailure();
    recordSafeFailure('TEAM_RUN_WORKER_FAILED');

    const localFailure = localWorkspaceFailureSummary(error);
    if (localFailure !== null) {
      if (localFailure.scope === 'remote') {
        const note = `${localFailure.summary}; retrying automatically`;
        if (store.activity(runId, 1)[0]?.label !== note) store.addActivity(runId, 'note', note);
        return schedule(runId, now() + pollMs.waiting);
      }

      const failures = (localWorkspaceFailures.get(runId) ?? 0) + 1;
      if (failures >= LOCAL_WORKSPACE_MAX_RETRIES) {
        localWorkspaceFailures.delete(runId);
        const attentionNote = `${localFailure.summary}. Close any process using the workspace, then recheck or retry.`;
        const transitioned = store.atomic(() => {
          const ws = store.workspace(runId);
          if (ws && ws.state !== 'cleaned') {
            store.updateWorkspace(runId, { state: 'retained', retainUntil: now() + workspaceRetentionMs });
          }
          const moved = store.transition(runId, blockableStates, 'needs_attention', {
            attentionCode: 'WORKSPACE_ERROR',
            attentionNote,
          });
          if (moved) store.addActivity(runId, 'note', attentionNote);
          return moved;
        });
        if (transitioned && activityIngest) {
          activityIngest.record({
            runId,
            pieceId: null,
            sessionRowId: null,
            runtimeSource: 'engine',
            eventId: `engine:workspace_error:${newId()}`,
            sdkType: 'engine.workspace_error',
            category: 'error',
            level: 1,
            status: 'failed',
            title: localFailure.summary,
            payload: {
              attentionCode: 'WORKSPACE_ERROR',
              attempts: failures,
              ...(localFailure.subcommand !== undefined && { subcommand: localFailure.subcommand }),
              ...(localFailure.lockedPaths.length > 0 && { lockedPaths: localFailure.lockedPaths }),
            },
            occurredAt: now(),
          });
        }
        return;
      }

      localWorkspaceFailures.set(runId, failures);
      const retryNote = `${localFailure.summary}; retrying automatically`;
      if (store.activity(runId, 1)[0]?.label !== retryNote) {
        store.addActivity(runId, 'note', retryNote);
        if (activityIngest) {
          activityIngest.record({
            runId,
            pieceId: null,
            sessionRowId: null,
            runtimeSource: 'engine',
            eventId: `engine:workspace_retry:${newId()}`,
            sdkType: 'engine.workspace_retry',
            category: 'error',
            level: 2,
            status: 'info',
            title: retryNote,
            payload: {
              attempt: failures,
              maxAttempts: LOCAL_WORKSPACE_MAX_RETRIES,
              ...(localFailure.subcommand !== undefined && { subcommand: localFailure.subcommand }),
              ...(localFailure.lockedPaths.length > 0 && { lockedPaths: localFailure.lockedPaths }),
            },
            occurredAt: now(),
          });
        }
      }
      return schedule(runId, now() + pollMs.waiting);
    }

    const code = error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
    const note = `GitHub status check failed (${code}); retrying automatically`;
    if (store.activity(runId, 1)[0]?.label !== note) store.addActivity(runId, 'note', note);
    schedule(runId, now() + pollMs.waiting);
  }

  function schedule(runId: string, at: number): void {
    const run = store.run(runId);
    const stage = run === undefined ? undefined : store.conflictStage(runId);
    store.schedule(runId, stage?.outcome === 'running' ? Math.min(at, stage.deadlineAt) : at);
  }

  async function expireConflict(runId: string): Promise<boolean> {
    const run = store.run(runId);
    const stage = store.conflictStage(runId);
    if (!run || stage?.outcome !== 'running' || now() < stage.deadlineAt) return false;
    if (run.workMode === 'factory_managed' && local) {
      await local.supervisor.abortForRun(runId);
    }
    if (run.workMode === 'byoc' && byoc) {
      await byoc.byoc.revokeRunLeases(runId, 'CONFLICT_RESOLUTION_TIMEOUT');
    }
    const expiredAttempt = store.atomic(() => {
      const attempt = store.conflictAttempts(runId).findLast(({ state }) => state !== 'completed');
      if (attempt) {
        store.updateConflictAttempt(runId, attempt.attempt, {
          state: 'completed', outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_TIMEOUT',
          problemNote: 'Automatic conflict resolution timed out before the stage completed.',
        });
      }
      const resolver = store.activeSession(runId, 'resolver', null);
      if (resolver) retireSession(runId, resolver);
      store.updateConflictStage(runId, {
        outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_TIMEOUT',
      });
      if (run.workMode === 'factory_managed') {
        const ws = store.workspace(runId);
        if (ws && ws.state !== 'cleaned') {
          store.updateWorkspace(runId, { state: 'retained', retainUntil: now() + workspaceRetentionMs });
        }
      }
      store.transition(runId, ['working', 'resolving_conflicts'], 'needs_attention', {
        attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT',
        attentionNote: 'Automatic conflict resolution timed out before the stage completed.',
      });
      store.addActivity(runId, 'note', 'Automatic conflict resolution timed out before the stage completed.');
      return attempt;
    });
    const persistedAttempt = expiredAttempt && store.conflictAttempts(runId)
      .find(({ attempt }) => attempt === expiredAttempt.attempt);
    if (expiredAttempt && persistedAttempt?.state === 'completed' && persistedAttempt.outcome === 'failed') {
      recordConflictAttempt('failed', expiredAttempt.trigger, Math.max(0, (now() - expiredAttempt.createdAt) / 1000));
    }
    return true;
  }

  async function ensureOwnedBeforeWrite(run: RunRecord, signal: AbortSignal | undefined): Promise<'owned' | 'stepped_down' | 'unverified'> {
    const current = store.run(run.id);
    if (!current || current.syncMode === 'mirrored') return 'stepped_down';
    if (!deps.verifyOwnershipBeforeWrite) return 'owned';
    signal?.throwIfAborted();
    let result: 'owned' | 'stepped_down' | 'unverified';
    try {
      result = await deps.verifyOwnershipBeforeWrite(current, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      return 'owned';
    }
    if (result === 'stepped_down') return 'stepped_down';
    if (result === 'unverified') return 'unverified';
    const after = store.run(run.id);
    return after && after.syncMode !== 'mirrored' ? 'owned' : 'stepped_down';
  }

  async function advanceOne(due: RunRecord, signal: AbortSignal | undefined, propagateErrors = false) {
    if (due.syncMode === 'mirrored') return;
    const before = deps.onRunChanged ? captureFingerprint(due.id) : null;
    const activityCursor = captureEngineActivityCursor(due.id);
    const scope = createRunScope(due.id, signal);
    const linkedSignal = scope.controller.signal;
    let expectedEpoch = due.ownershipEpoch;
    let steppedDown = false;
    let ownershipUnverified = false;
    let openedPorts: RunPorts | undefined;
    try {
      try {
        const ownership = await ensureOwnedBeforeWrite(due, linkedSignal);
        if (ownership === 'unverified') {
          ownershipUnverified = true;
          store.schedule(due.id, now() + pollMs.waiting);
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
        if (await expireConflict(due.id)) return;
        schedule(due.id, now() + cadence(active));
        const opened = await open(active, linkedSignal);
        if (scope.isSteppedDown() || !isOwnershipCurrent(due.id, expectedEpoch)) {
          steppedDown = true;
          return;
        }
        if (!opened) return;
        openedPorts = opened.ctx.ports;
        if (active.state === 'needs_auth') {
          const ok = await reauthorized(opened.ctx, opened.localCtx, opened.byocCtx);
          if (scope.isSteppedDown() || !isOwnershipCurrent(due.id, expectedEpoch)) {
            steppedDown = true;
            return;
          }
          if (!ok) return;
        }
        if (!offer(due.id)) return;
        if (await expireConflict(due.id)) return;
        // The run as it is now: a stop or step-down may have landed while the tick awaited the provider.
        const current = (): { ctx: PhaseContext; localCtx?: LocalPhaseContext; byocCtx?: ByocPhaseContext } => {
          const latestRun = store.run(due.id) as RunRecord;
          const ctx = { ...opened.ctx, run: latestRun };
          return {
            ctx,
            ...(opened.localCtx && { localCtx: { ...opened.localCtx, run: latestRun, phaseCtx: ctx } }),
            ...(opened.byocCtx && { byocCtx: { ...opened.byocCtx, run: latestRun, phaseCtx: ctx } }),
          };
        };
        if (scope.isSteppedDown() || !isOwnershipCurrent(due.id, expectedEpoch)) {
          steppedDown = true;
          return;
        }
        const first = current();
        if (!opened.settled && !(await settled(first.ctx))) return;
        if (scope.isSteppedDown() || !isOwnershipCurrent(due.id, expectedEpoch)) {
          steppedDown = true;
          return;
        }
        const next = current();
        await dispatch(next.ctx, next.localCtx, next.byocCtx);
        localWorkspaceFailures.delete(due.id);
        if (scope.isSteppedDown() || !isOwnershipCurrent(due.id, expectedEpoch)) {
          steppedDown = true;
        }
      } catch (error) {
        if (ownershipUnverified) throw error;
        if (scope.isSteppedDown() || !isOwnershipCurrent(due.id, expectedEpoch)) {
          steppedDown = true;
          return;
        }
        recover(due.id, error, linkedSignal);
        if (propagateErrors && !(error instanceof RunStopping) && !linkedSignal.aborted) {
          if (error instanceof RunAccessLost) throw new ApiFailure(accessLossProblem[error.code]);
          if (error instanceof ApiFailure) throw error;
          throw new ApiFailure('PROVIDER_ERROR');
        }
      }
    } finally {
      scope.dispose();
      const shouldFinalizeImmediately = pendingImmediateFinalize.delete(due.id);
      if (steppedDown && due.workMode === 'factory_managed' && local) {
        await local.supervisor.abortForRun(due.id);
      }
      if (steppedDown && due.workMode === 'byoc' && byoc) {
        await byoc.byoc.revokeRunLeases(due.id, 'RUN_STEPPED_DOWN');
      }
      if (!steppedDown) {
        await finalizeAfterTerminalTick(due.id, activityCursor, openedPorts, shouldFinalizeImmediately, expectedEpoch);
        notifyIfChanged(due.id, before);
      }
    }
  }

  async function advance(signal: AbortSignal | undefined) {
    await sweepExpiredWorkspaces();
    const due = store.nextDue(now());
    if (due) {
      await domainOperation('run.advance', { 'run.id': due.id }, () => advanceOne(due, signal));
    }
    await advanceFinalizations(signal, due ? 1 : FINALIZATION_MAX_PROVIDER_DRAINS_PER_TICK);
  }

  async function serialize<T>(work: () => Promise<T>): Promise<T> {
    while (running) await running;
    let outcome!: T;
    const task = (async () => { outcome = await work(); })();
    running = task.catch(() => {}).finally(() => { running = undefined; });
    await task;
    return outcome;
  }

  function finishMerged(runId: string, requesterId: string, requestId: string, signed: string): MergeRunResult {
    const result = store.atomic(() => {
      for (const row of store.sessions(runId).filter(({ active }) => active)) retireSession(runId, row);
      const current = store.run(runId);
      // Once GitHub has merged the PR, complete the run even if Stop landed concurrently mid-request.
      const moved = current?.state === 'completed' ||
        store.transition(runId, ['ready_for_review', 'stopping'], 'completed', { attentionCode: null, attentionNote: null });
      if (!moved) throw new ApiFailure('ACTION_UNAVAILABLE');
      markWorkspaceForCleanup(runId);
      store.recordRequest(requesterId, requestId, 'action', signed, runId);
      return { status: 'merged' as const };
    });
    pendingImmediateFinalize.add(runId);
    return result;
  }

  function releaseFailed(runId: string, kind: EffectKind, subject: string) {
    const existing = effects.find(runId, kind, subject);
    if (existing?.state === 'failed') effects.release(existing.id);
  }

  // Opens repository-only GitHub access for merge when available so revoking Copilot never blocks merging.
  async function openForMerge(run: RunRecord, signal: AbortSignal | undefined): Promise<Opened | undefined> {
    if (!access.openRepository) return open(run, signal);
    const repoPorts = (github: Awaited<ReturnType<NonNullable<RunAccess['openRepository']>>>): RunPorts => ({
      github,
      tasks: absentTasks,
    });
    try {
      return { ctx: context(run, repoPorts(await access.openRepository(run, signal)), signal), settled: false };
    } catch (error) {
      const generation = error instanceof RunAccessLost && error.code === 'GENERATION_ADVANCED' ? error.generation : null;
      if (generation === null) throw error;
      const reopened = { ...run, connectionGeneration: generation };
      const ctx = context(reopened, repoPorts(await access.openRepository(reopened, signal)), signal);
      if (!(await settled(ctx))) return undefined;
      const waiting = effects.unsettled(run.id)
        .some(({ state, updatedAt }) => state !== 'failed' && now() - updatedAt < reconcileDelayMs);
      if (waiting) return undefined;
      store.advanceGeneration(run.id, generation);
      return { ctx, settled: true };
    }
  }

  async function executeMerge(requesterId: string, runId: string, input: MergeRunInput, signal: AbortSignal | undefined):
    Promise<MergeRunResult> {
    const signed = createHmac('sha256', requestKey)
      .update(JSON.stringify(['merge', runId, input.method, input.expectedHeadSha])).digest('hex');
    const replay = store.receipt(requesterId, input.requestId, 'action', signed);
    if (replay) return { status: store.run(runId)?.state === 'completed' ? 'merged' : 'uncertain' };

    const run = store.run(runId);
    if (!run) throw new ApiFailure('ACTION_UNAVAILABLE');
    if (run.syncMode === 'mirrored') throw new ApiFailure('RUN_MIRRORED');
    if (run.state !== 'ready_for_review' || run.pull === null) throw new ApiFailure('ACTION_UNAVAILABLE');
    const pendingMerge = effects.unsettled(runId).some(({ kind, state }) =>
      (kind === 'mark_ready' || kind === 'merge_pull') && (state === 'in_flight' || state === 'uncertain'));
    if (pendingMerge) throw new ApiFailure('ACTION_UNAVAILABLE');

    const before = deps.onRunChanged ? captureFingerprint(runId) : null;
    const activityCursor = captureEngineActivityCursor(runId);
    const scope = createRunScope(runId, signal);
    const linkedSignal = scope.controller.signal;
    let expectedEpoch = run.ownershipEpoch;
    let steppedDown = false;
    const assertStillOwned = (): RunRecord => {
      const live = store.run(runId);
      if (scope.isSteppedDown() || !live || live.syncMode === 'mirrored' || live.ownershipEpoch !== expectedEpoch) {
        steppedDown = true;
        throw new ApiFailure('RUN_MIRRORED');
      }
      return live;
    };
    try {
      const ownership = await ensureOwnedBeforeWrite(run, linkedSignal);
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
      if (currentRun.state !== 'ready_for_review' || currentRun.pull === null) throw new ApiFailure('ACTION_UNAVAILABLE');
      const opened = await openForMerge(currentRun, linkedSignal);
      const liveAfterOpen = assertStillOwned();
      if (!opened) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
      const ctx = { ...opened.ctx, run: liveAfterOpen };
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
        await cleanupWorkspace(runId);
        if (liveAfterOpen.workMode === 'byoc' && byoc) {
          byoc.onTerminal?.(runId);
          await byoc.byoc.revokeRunLeases(runId, 'RUN_COMPLETED');
        }
        return completed;
      }
      if (!pull || pull.state !== 'open') throw new ApiFailure('ACTION_UNAVAILABLE');
      store.setPullDraft(runId, pull.draft);
      const revalidate = (headSha: string) => store.atomic(() => {
        store.resetConflictStage(runId, headSha, true);
        store.transition(runId, ['ready_for_review'], 'resolving_conflicts',
          { attentionCode: null, attentionNote: null });
        store.addActivity(runId, 'note', 'Pull request changed after conflict validation; resolving conflicts again');
        store.schedule(runId, now());
      });
      const liveStage = store.conflictStage(runId);
      if (pull.headSha !== input.expectedHeadSha) {
        if (liveStage?.expectedHeadSha !== pull.headSha) revalidate(pull.headSha);
        throw new ApiFailure('PULL_HEAD_CHANGED');
      }
      const conflictStage = liveStage;
      const supportedRepairTarget = (current: PullInfo) => conflictStage?.outcome !== 'resolved' ||
        (current.baseRef === run.defaultBranch && current.headRepoId === run.providerRepoId);
      if (conflictStage === undefined ||
        (conflictStage.outcome !== 'skipped' && conflictStage.outcome !== 'resolved') ||
        !conflictEvidenceCurrent(pull, conflictStage) || classifyMergeability(pull) !== 'clean' ||
        !supportedRepairTarget(pull) ||
        (conflictStage.outcome === 'resolved' &&
          (pull.baseRef !== run.defaultBranch || pull.headRepoId !== run.providerRepoId))) {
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
      const mergeSubject = `merge:${pull.number}:${input.expectedHeadSha}`;
      releaseFailed(runId, 'mark_ready', readySubject);
      releaseFailed(runId, 'merge_pull', mergeSubject);

      if (pull.draft) {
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
            unconfirmed(store.run(runId) as RunRecord, marked.effect);
            store.recordRequest(requesterId, input.requestId, 'action', signed, runId);
          });
          return { status: 'uncertain' };
        }
        if (marked.status === 'deferred') throw new ApiFailure('RATE_LIMITED', marked.retryAfter);
        const current = await ctx.ports.github.pull(pull.number);
        assertStillOwned();
        if (current?.state === 'open') store.setPullDraft(runId, current.draft);
        if (!current || current.state !== 'open' || current.headSha !== input.expectedHeadSha ||
          classifyMergeability(current) !== 'clean' ||
          !conflictEvidenceCurrent(current, conflictStage) ||
          !supportedRepairTarget(current) ||
          (conflictStage.outcome === 'resolved' &&
            (current.baseRef !== run.defaultBranch || current.headRepoId !== run.providerRepoId))) {
          if (current?.state === 'open') revalidate(current.headSha);
          throw new ApiFailure(current?.headSha !== input.expectedHeadSha ? 'PULL_HEAD_CHANGED' : 'ACTION_UNAVAILABLE');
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
        await ctx.ports.github.mergePull(pull.number, { method: input.method, sha: input.expectedHeadSha });
        return 'merged';
      });
      assertStillOwned();
      if (merged.status === 'confirmed') {
        const completed = finishMerged(runId, requesterId, input.requestId, signed);
        await cleanupWorkspace(runId);
        if (liveAfterOpen.workMode === 'byoc' && byoc) {
          byoc.onTerminal?.(runId);
          await byoc.byoc.revokeRunLeases(runId, 'RUN_COMPLETED');
        }
        return completed;
      }
      if (merged.status === 'uncertain') {
        store.atomic(() => {
          unconfirmed(store.run(runId) as RunRecord, merged.effect);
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
      if (scope.isSteppedDown() || !isOwnershipCurrent(runId, expectedEpoch)) {
        steppedDown = true;
        throw new ApiFailure('RUN_MIRRORED');
      }
      if (error instanceof RunStopping) throw new ApiFailure('ACTION_UNAVAILABLE');
      if (error instanceof RunAccessLost) {
        accessLost(runId, error.code);
        throw new ApiFailure(accessLossProblem[error.code]);
      }
      throw error;
    } finally {
      scope.dispose();
      const shouldFinalizeImmediately = pendingImmediateFinalize.delete(runId);
      if (!steppedDown) {
        const afterMerge = store.run(runId);
        if (
          afterMerge
          && isTerminal(afterMerge.state)
          && afterMerge.syncMode !== 'mirrored'
          && (
            (shouldFinalizeImmediately && afterMerge.activityFinalizedAt === null)
            || (afterMerge.activityFinalizedAt !== null && activityCursor && !activityCursor.wasFinalized)
          )
        ) {
          finalizeRun(afterMerge.id, afterMerge.state, afterMerge.activityFinalizedAt ?? now());
        }
        notifyIfChanged(runId, before);
      }
    }
  }

  return {
    runNext(signal?: AbortSignal) {
      running ??= advance(signal).finally(() => { running = undefined; });
      return running;
    },
    async refreshRun(runId: string, signal?: AbortSignal) {
      await serialize(async () => {
        const run = store.run(runId);
        if (!run || isTerminal(run.state) || run.syncMode === 'mirrored') return;
        store.schedule(runId, now());
        await domainOperation('run.advance', { 'run.id': runId },
          () => advanceOne(store.run(runId) as RunRecord, signal, true));
      });
    },
    mergeRun(requesterId: string, runId: string, input: MergeRunInput, signal?: AbortSignal) {
      return serialize(() => domainOperation('merge.execute', { 'run.id': runId },
        () => executeMerge(requesterId, runId, input, signal),
        (result) => result.status === 'uncertain' ? 'uncertain' : false));
    },
    advanceFinalizations(signal?: AbortSignal) {
      return serialize(() => advanceFinalizations(signal));
    },
    cancelRun,
    recoverInterrupted() {
      effects.recoverInterrupted();
      purgeExpiredConsoleEvents(true);
      if (local) {
        const orphaned = store.activeLocalTurns().filter(
          (turn) => store.run(turn.runId)?.workMode === 'factory_managed' && !local.supervisor.isLive(turn.sessionRowId),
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
                store.updateWorkspace(run.id, { state: 'retained', retainUntil: now() + workspaceRetentionMs });
              }
            });
            if (transitioned) deps.onRunChanged?.(run.id, { urgent: true, stateChanged: true, versionBumped: true });
          } else if (turn.passKind === 'resolve_conflicts' && run.state === 'resolving_conflicts') {
            let updatedAttempt = false;
            store.atomic(() => {
              const attempt = store.conflictAttempts(run.id).findLast(({ state }) => state !== 'completed');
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
            if (updatedAttempt) deps.onRunChanged?.(run.id, { urgent: true, stateChanged: false, versionBumped: true });
          } else {
            store.schedule(run.id, now());
          }
        }
        for (const ws of store.provisioningWorkspaces()) {
          const hasLiveTurn = store.activeLocalTurns(ws.runId).some((turn) => local.supervisor.isLive(turn.sessionRowId));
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
          if (store.transition(run.id, ['needs_attention'], 'working', { attentionCode: null, attentionNote: null })) {
            store.addActivity(run.id, 'note', 'Resumed legacy plan run');
            store.schedule(run.id, now());
            resumed = true;
          }
        });
        if (resumed) deps.onRunChanged?.(run.id, { urgent: true, stateChanged: true, versionBumped: true });
      }
    },
    cleanupWorkspace,
  };
}
