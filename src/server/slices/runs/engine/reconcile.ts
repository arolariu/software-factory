import { ApiFailure } from '../../../core/http/problems.js';
import {
  markActiveDomainFailure,
  recordConflictAttempt,
  recordSessionFinished,
} from '../../../core/telemetry/domain.js';
import { recordSafeFailure } from '../../../core/telemetry/errors.js';
import {
  describeEffect,
  lostAccess,
  reconcileDelayMs,
  retryAfterSeconds,
  RunStopping,
} from '../effects-runner.js';
import type { FiledPieceIssue, PhaseContext, WorkModeStrategy } from '../phase.js';
import { holdScope, pendingPlanPublication, restorePieceDecision } from '../phase-handoffs.js';
import { visualEvidenceAttention } from '../pull-checks.js';
import { InvalidInstructionPin, type ByocPhaseContext } from '../runtimes/byoc/context.js';
import {
  workspaceRetentionMs,
  type LocalPhaseContext,
} from '../runtimes/factory-managed/context.js';
import {
  classifyGitError,
  formatLocalWorkspaceGitSummary,
  GitExecError,
} from '../runtimes/factory-managed/git-exec.js';
import { isApiFixSubject } from '../runtimes/github-managed/pieces.js';
import { isPieceDecision, isVisualEvidenceSession } from '../states.js';
import {
  RunAccessLost,
  type AccessLostCode,
  type AgentTasksPort,
  type EffectRecord,
  type LocalRunAccessPorts,
  type RunAccess,
  type RunPorts,
  type RunRecord,
  type SessionRecord,
} from '../types.js';
import {
  BLOCKABLE_RUN_STATES,
  LIVE_RUN_STATES,
  LOCAL_FS_ERROR_CODES,
  LOCAL_WORKSPACE_MAX_RETRIES,
  PLANNER_SESSION_EFFECTS,
  PLANNER_WAIT_MS,
  POLL_MS,
} from './constants.js';
import type { EngineSharedState, OpenedRunContext, RunChangeFingerprint } from './types.js';

const unavailableCall = () => Promise.reject(new ApiFailure('CAPABILITY_UNAVAILABLE'));

/** Stub `AgentTasksPort` used when opening repository-only or local/BYOC contexts. */
export const ABSENT_TASKS: AgentTasksPort = { task: unavailableCall, tasksSince: unavailableCall };

/** Default work-mode strategy rejecting legacy multi-PR work-mode calls with `CAPABILITY_UNAVAILABLE`. */
export const defaultWorkMode = (): WorkModeStrategy => ({
  conflictResolution: true,
  start: unavailableCall,
  observe: unavailableCall,
  followUp: unavailableCall,
  retry: unavailableCall,
});

/** Returns `true` when `run` is parked on `PIECES_BLOCKED`. */
export const isRunParked = ({ state, attentionCode }: RunRecord): boolean =>
  state === 'needs_attention' && attentionCode === 'PIECES_BLOCKED';

/** Returns `true` when `run` is waiting on `VISUAL_EVIDENCE_INVALID`. */
export const isRunVisualWaiting = ({ state, attentionCode }: RunRecord): boolean =>
  state === 'needs_attention' && attentionCode === visualEvidenceAttention;

/** Returns `true` when `run` is waiting on `PLANNER_WAITING`. */
export const isRunPlannerWaiting = ({ state, attentionCode }: RunRecord): boolean =>
  state === 'needs_attention' && attentionCode === 'PLANNER_WAITING';

/** Returns `true` when `run` is held on `RUNS_DISABLED`. */
export const isRunDisabled = ({ state, attentionCode }: RunRecord): boolean =>
  state === 'needs_attention' && attentionCode === 'RUNS_DISABLED';

/** Returns `true` when `run` is in `needs_recovery` while planning (excluding `RUNNER_LOST`). */
export const isRunPlannerHeld = ({ state, resumeState, attentionCode }: RunRecord): boolean =>
  state === 'needs_recovery' && resumeState === 'planning' && attentionCode !== 'RUNNER_LOST';

/** Computes the next poll cadence (`parked` vs `active`) for `run`. */
export const pollCadence = (run: RunRecord): number =>
  run.state === 'awaiting_approval' ||
  run.state === 'ready_for_review' ||
  run.state === 'waiting_for_merge' ||
  isRunParked(run) ||
  isRunVisualWaiting(run) ||
  isRunPlannerWaiting(run) ||
  isRunDisabled(run) ||
  isRunPlannerHeld(run)
    ? POLL_MS.parked
    : POLL_MS.active;

/** Creates the reconciliation, access-opening, fingerprinting, and error-recovery helpers for the engine. */
export function createReconcileHelpers(
  state: EngineSharedState,
  cleanupHelpers: {
    cleanupWorkspace: (runId: string) => Promise<void>;
    markWorkspaceForCleanup: (runId: string) => void;
    scheduleTerminalWorkspaceCleanup: (runId: string) => void;
  },
) {
  const { store, effects, runner, access, workModes, offered, visualEvidenceEnabled, activityIngest, local, byoc, now, newId } =
    state;

  function isOwnershipCurrent(runId: string, expectedEpoch: number): boolean {
    const live = store.run(runId);
    return live !== undefined && live.syncMode === 'owned' && live.ownershipEpoch === expectedEpoch;
  }

  function schedule(runId: string, at: number): void {
    const run = store.run(runId);
    const stage = run === undefined ? undefined : store.conflictStage(runId);
    store.schedule(runId, stage?.outcome === 'running' ? Math.min(at, stage.deadlineAt) : at);
  }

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
        p.pieceId, p.state, p.blocker, p.issueNumber, p.issueId, p.prNumber,
        p.headSha, p.roundsUsed, p.openFindings, p.attempts, p.retryGuidance,
        store.reviewControl(runId, p.pieceId)?.version,
      ]),
      rounds: rounds.map((pieceRounds) =>
        pieceRounds.map((r) => [
          r.attempt, r.state, r.counted, r.verdict?.verdict ?? null, r.commentId, r.apiReviewStatus,
        ]),
      ),
      conflictStage: stage
        ? [stage.outcome, stage.attempts, stage.expectedBaseSha, stage.expectedHeadSha, stage.problemCode, stage.manualRecheck]
        : null,
      conflictAttempts: attempts.map((a) => [a.attempt, a.state, a.outcome, a.problemCode]),
    });

    const routine = JSON.stringify({
      checks: pieces.map((p) => [p.pieceId, p.checks, p.checksPassed, p.checksTotal]),
      sessions: sessions.map((s) => [
        s.id, s.pieceId, s.role, s.model, s.modelSource ?? null, s.sessionId, s.sessionUrl,
        s.headSha, s.pendingTurnId, s.providerState, s.readMarker, s.turnEndedAt, s.active,
        s.usageSource, s.usage?.aiCredits ?? null, s.usage?.premiumRequests ?? null,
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
    if (!before || !state.onRunChanged) return;
    const after = captureFingerprint(runId);
    if (!after) return;
    const versionBumped = after.snapshotVersion !== before.snapshotVersion;
    if (after.milestone !== before.milestone) {
      state.onRunChanged(runId, {
        urgent: true,
        stateChanged: after.state !== before.state,
        versionBumped,
      });
    } else if (after.routine !== before.routine) {
      state.onRunChanged(runId, { urgent: false, stateChanged: false, versionBumped });
    }
  }

  function context(run: RunRecord, ports: RunPorts, signal: AbortSignal | undefined): PhaseContext {
    return {
      run,
      ports,
      store,
      effects: runner,
      workMode: workModes(run.workMode),
      ownerFixAvailable: (live) => offered(live) && state.currentBinding?.(live) !== false,
      now,
      newId,
      signal,
      ...(activityIngest && { activityIngest }),
      visualEvidenceEnabled: run.workMode === 'byoc' ? false : visualEvidenceEnabled(),
      ...(state.onPieceIssueFiled && {
        onPieceIssueFiled: (issue: FiledPieceIssue) => state.onPieceIssueFiled!(run, issue),
      }),
    };
  }

  function byocContext(
    run: RunRecord,
    github: RunPorts['github'],
    signal: AbortSignal | undefined,
  ): { ctx: PhaseContext; byocCtx: ByocPhaseContext } {
    const phaseCtx = context(run, { github, tasks: ABSENT_TASKS }, signal);
    const byocCtx: ByocPhaseContext = {
      run,
      github,
      byoc: byoc!.byoc,
      instructionPin: byoc!.instructionPin,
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
  }

  function localContext(
    run: RunRecord,
    localPorts: LocalRunAccessPorts,
    signal: AbortSignal | undefined,
  ): { ctx: PhaseContext; localCtx: LocalPhaseContext } {
    const phaseCtx = context(run, { github: localPorts.github, tasks: ABSENT_TASKS }, signal);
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
  }

  function end(runId: string, to: 'failed' | 'stopped', code: string): void {
    const transitioned = store.atomic(() =>
      store.transition(runId, LIVE_RUN_STATES, to, { attentionCode: code, attentionNote: null }),
    );
    if (transitioned) state.pendingImmediateFinalize.add(runId);
  }

  function remediationRound(run: RunRecord, session: SessionRecord) {
    if (
      run.workMode !== 'github_managed' ||
      !run.pull ||
      session.role !== 'implementer' ||
      session.pieceId === null
    ) {
      return undefined;
    }
    const piece = store.pieces(run.id).find(({ pieceId }) => pieceId === session.pieceId);
    if (!piece) return undefined;
    const grant = store.reviewControl(run.id, piece.pieceId)?.decision;
    const effect =
      session.pendingTurnId === null
        ? undefined
        : effects.find(run.id, 'post_comment', session.pendingTurnId);
    const round = store.rounds(run.id, piece.pieceId).findLast(
      (candidate) =>
        candidate.apiReviewStatus === 'completed' &&
        (candidate.apiReviewFindingCount ?? 0) > 0 &&
        (candidate.state === 'followed_up' ||
          (candidate.state === 'posted' &&
            (effect?.state === 'confirmed' ||
              effect?.state === 'uncertain' ||
              effect?.state === 'in_flight'))) &&
        isApiFixSubject(piece, candidate, run.pull!.number, session.pendingTurnId, grant?.id),
    );
    return round ? { piece, round } : undefined;
  }

  function retireSession(
    runId: string,
    session: SessionRecord,
    patch: Partial<SessionRecord> = {},
  ): void {
    const current = store.sessions(runId).find(({ id }) => id === session.id);
    if (!current) return;
    const mode = store.run(runId)?.workMode ?? current.workMode;
    store.updateSession(session.id, { active: false, ...patch });
    const providerState = current.providerState;
    const outcome =
      current.turnEndedAt !== null || providerState === 'completed' || providerState === 'idle'
        ? 'success'
        : providerState === 'failed' || providerState === 'timed_out'
          ? 'failure'
          : 'cancelled';
    if (mode === 'github_managed' && current.active) {
      queueMicrotask(() => {
        const persisted = store.sessions(runId).find(({ id }) => id === session.id);
        if (persisted && !persisted.active) {
          recordSessionFinished(session.role, outcome, mode);
        }
      });
    }
  }

  function detachRemediation(run: RunRecord, session: SessionRecord): void {
    const remediation = remediationRound(run, session);
    retireSession(run.id, session, { ...(remediation && { pendingTurnId: null }) });
    if (remediation) {
      store.updateRound(run.id, remediation.piece.pieceId, remediation.round.attempt, {
        state: 'discarded',
      });
      store.addActivity(run.id, 'note', 'Copilot remediation: detached', remediation.piece.pieceId);
    }
  }

  function endStopping(runId: string): boolean {
    const stopped = store.atomic(() => {
      if (
        !store.transition(runId, ['stopping'], 'stopped', {
          attentionCode: null,
          attentionNote: null,
        })
      ) {
        return false;
      }
      const run = store.run(runId) as RunRecord;
      for (const session of store.sessions(runId).filter(({ active }) => active)) {
        detachRemediation(run, session);
      }
      cleanupHelpers.markWorkspaceForCleanup(runId);
      return true;
    });
    if (stopped) state.pendingImmediateFinalize.add(runId);
    return stopped;
  }

  function hold(
    runId: string,
    to: 'needs_auth' | 'needs_recovery' | 'needs_attention',
    code: string,
    note: string | null = null,
  ): boolean {
    return store.transition(runId, BLOCKABLE_RUN_STATES, to, {
      attentionCode: code,
      attentionNote: note,
    });
  }

  function unconfirmed(run: RunRecord, effect: EffectRecord): void {
    const note = `Couldn't confirm: ${describeEffect(effect)}`;
    const held =
      run.state === 'needs_recovery' &&
      run.attentionCode === 'EFFECT_UNCERTAIN' &&
      run.attentionNote === note;
    if (!held) hold(run.id, 'needs_recovery', 'EFFECT_UNCERTAIN', note);
  }

  function accessLost(runId: string, code: AccessLostCode): void {
    if (code === 'CONNECTION_REMOVED') {
      if (endStopping(runId)) {
        cleanupHelpers.scheduleTerminalWorkspaceCleanup(runId);
        return;
      }
      end(runId, 'stopped', 'CONNECTION_REMOVED');
      cleanupHelpers.scheduleTerminalWorkspaceCleanup(runId);
      return;
    }
    if (code !== 'GENERATION_ADVANCED' && endStopping(runId)) {
      cleanupHelpers.scheduleTerminalWorkspaceCleanup(runId);
      return;
    }
    if (code === 'TARGET_GONE') {
      end(runId, 'failed', 'REPOSITORY_GONE');
      cleanupHelpers.scheduleTerminalWorkspaceCleanup(runId);
      return;
    }
    if (hold(runId, 'needs_auth', code)) schedule(runId, now() + POLL_MS.auth);
  }

  async function settled(ctx: PhaseContext): Promise<boolean> {
    const unknown = await runner.settle(ctx);
    return store.atomic(() => {
      const run = store.run(ctx.run.id);
      if (!run || run.syncMode === 'mirrored' || run.ownershipEpoch !== ctx.run.ownershipEpoch) {
        return false;
      }
      if (!BLOCKABLE_RUN_STATES.includes(run.state)) return true;
      for (const { pieceId } of unknown) {
        if (pieceId !== null) store.updatePiece(run.id, pieceId, { blocker: 'effect_uncertain' });
      }
      const runWide = unknown.filter(({ pieceId }) => pieceId === null);
      const lapsed = runWide.filter(
        ({ kind, reservedAt }) =>
          PLANNER_SESSION_EFFECTS.has(kind) && now() - reservedAt >= PLANNER_WAIT_MS,
      );
      for (const effect of lapsed) runner.abandon(effect);
      const blocking = runWide.find((effect) => !lapsed.includes(effect));
      if (blocking) {
        unconfirmed(run, blocking);
        return false;
      }
      const awaitingMergeReconcile =
        run.state === 'ready_for_review'
          ? effects
              .unsettled(run.id)
              .find(
                ({ kind, state: effState }) =>
                  (kind === 'merge_pull' || kind === 'mark_ready') &&
                  (effState === 'in_flight' || effState === 'uncertain'),
              )
          : undefined;
      if (awaitingMergeReconcile) {
        unconfirmed(run, awaitingMergeReconcile);
        store.schedule(run.id, awaitingMergeReconcile.updatedAt + reconcileDelayMs);
        return false;
      }
      if (isRunPlannerHeld(run)) {
        store.resume(run.id);
        store.schedule(run.id, now() + pollCadence(store.run(run.id) as RunRecord));
      }
      // Restoring access or settling an effect does not clear the independent phase hold.
      const scope = store.scopeHold(run.id);
      if (scope && scope.cause !== pendingPlanPublication) {
        holdScope(ctx, scope);
        return false;
      }
      // An already-held decision does not prevent the reconciled grant generation from being advanced.
      return isPieceDecision(run) || !restorePieceDecision(ctx);
    });
  }

  async function openOnce(
    target: RunRecord,
    signal: AbortSignal | undefined,
  ): Promise<Omit<OpenedRunContext, 'settled'>> {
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

  async function open(
    run: RunRecord,
    signal: AbortSignal | undefined,
  ): Promise<OpenedRunContext | undefined> {
    try {
      return { ...(await openOnce(run, signal)), settled: false };
    } catch (error) {
      const generation =
        error instanceof RunAccessLost && error.code === 'GENERATION_ADVANCED'
          ? error.generation
          : null;
      if (generation === null) throw error;
      const reopened = { ...run, connectionGeneration: generation };
      const opened = await openOnce(reopened, signal);
      if (!(await settled(opened.ctx))) return undefined;
      const waiting = effects
        .unsettled(run.id)
        .some(({ state: effState, updatedAt }) => effState !== 'failed' && now() - updatedAt < reconcileDelayMs);
      if (run.state !== 'stopping' && waiting) return undefined;
      store.advanceGeneration(run.id, generation);
      return { ...opened, settled: true };
    }
  }

  async function openForMerge(
    run: RunRecord,
    signal: AbortSignal | undefined,
  ): Promise<OpenedRunContext | undefined> {
    if (!access.openRepository) return open(run, signal);
    const repoPorts = (
      github: Awaited<ReturnType<NonNullable<RunAccess['openRepository']>>>,
    ): RunPorts => ({
      github,
      tasks: ABSENT_TASKS,
    });
    try {
      return { ctx: context(run, repoPorts(await access.openRepository(run, signal)), signal), settled: false };
    } catch (error) {
      const generation =
        error instanceof RunAccessLost && error.code === 'GENERATION_ADVANCED'
          ? error.generation
          : null;
      if (generation === null) throw error;
      const reopened = { ...run, connectionGeneration: generation };
      const ctx = context(reopened, repoPorts(await access.openRepository(reopened, signal)), signal);
      if (!(await settled(ctx))) return undefined;
      const waiting = effects
        .unsettled(run.id)
        .some(({ state: effState, updatedAt }) => effState !== 'failed' && now() - updatedAt < reconcileDelayMs);
      if (waiting) return undefined;
      store.advanceGeneration(run.id, generation);
      return { ctx, settled: true };
    }
  }

  function resumeAfterGate(run: RunRecord): void {
    store.atomic(() => {
      if (store.run(run.id)?.state !== run.state) return;
      if (!restorePieceDecision({ run, store, effects: runner, signal: undefined }, true)) store.resume(run.id);
    });
  }

  function offer(runId: string): boolean {
    const run = store.run(runId) as RunRecord;
    if (run.state === 'stopping') return true;
    if (offered(run)) {
      if (!isRunDisabled(run)) return true;
      resumeAfterGate(run);
      schedule(runId, now() + pollCadence(store.run(runId) as RunRecord));
      return true;
    }
    if (!isRunDisabled(run)) {
      store.transition(runId, BLOCKABLE_RUN_STATES, 'needs_attention', {
        attentionCode: 'RUNS_DISABLED',
        attentionNote: null,
      });
    }
    schedule(runId, now() + POLL_MS.parked);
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
        return {
          scope: 'remote',
          summary: `Git remote ${error.subcommand} failed`,
          lockedPaths: [],
          subcommand: error.subcommand,
        };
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
        return {
          scope: 'local',
          summary: `Local workspace filesystem operation failed (${fsCode})`,
          lockedPaths: [],
        };
      }
      if (
        error.message.startsWith('WORKSPACE_ESCAPE:') ||
        error.message.startsWith('FORBIDDEN_PATH_MODIFIED:')
      ) {
        return { scope: 'local', summary: 'Local workspace validation failed', lockedPaths: [] };
      }
    }
    return null;
  }

  function recover(runId: string, error: unknown, signal: AbortSignal | undefined): void {
    if (error instanceof RunStopping) return;
    if (error instanceof RunAccessLost) return accessLost(runId, error.code);
    const lost = lostAccess(error);
    if (lost) return accessLost(runId, lost);
    if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') {
      return schedule(runId, now() + retryAfterSeconds(error) * 1_000);
    }
    if (signal?.aborted) return;
    if (error instanceof InvalidInstructionPin) {
      hold(runId, 'needs_attention', error.attentionCode, error.note);
      return;
    }
    markActiveDomainFailure();
    recordSafeFailure('TEAM_RUN_WORKER_FAILED');

    const localFailure = localWorkspaceFailureSummary(error);
    if (localFailure !== null) {
      if (localFailure.scope === 'remote') {
        const note = `${localFailure.summary}; retrying automatically`;
        if (store.activity(runId, 1)[0]?.label !== note) store.addActivity(runId, 'note', note);
        return schedule(runId, now() + POLL_MS.waiting);
      }

      const failures = (state.localWorkspaceFailures.get(runId) ?? 0) + 1;
      if (failures >= LOCAL_WORKSPACE_MAX_RETRIES) {
        state.localWorkspaceFailures.delete(runId);
        const attentionNote = `${localFailure.summary}. Close any process using the workspace, then recheck or retry.`;
        const transitioned = store.atomic(() => {
          const ws = store.workspace(runId);
          if (ws && ws.state !== 'cleaned') {
            store.updateWorkspace(runId, { state: 'retained', retainUntil: now() + workspaceRetentionMs });
          }
          const moved = store.transition(runId, BLOCKABLE_RUN_STATES, 'needs_attention', {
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

      state.localWorkspaceFailures.set(runId, failures);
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
      return schedule(runId, now() + POLL_MS.waiting);
    }

    const code = error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
    const note = `GitHub status check failed (${code}); retrying automatically`;
    if (store.activity(runId, 1)[0]?.label !== note) store.addActivity(runId, 'note', note);
    schedule(runId, now() + POLL_MS.waiting);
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
      const attempt = store.conflictAttempts(runId).findLast(({ state: s }) => s !== 'completed');
      if (attempt) {
        store.updateConflictAttempt(runId, attempt.attempt, {
          state: 'completed',
          outcome: 'failed',
          problemCode: 'CONFLICT_RESOLUTION_TIMEOUT',
          problemNote: 'Automatic conflict resolution timed out before the stage completed.',
        });
      }
      const resolver = store.activeSession(runId, 'resolver', null);
      if (resolver) retireSession(runId, resolver);
      store.updateConflictStage(runId, {
        outcome: 'failed',
        problemCode: 'CONFLICT_RESOLUTION_TIMEOUT',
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
      store.addActivity(
        runId,
        'note',
        'Automatic conflict resolution timed out before the stage completed.',
      );
      return attempt;
    });
    const persistedAttempt =
      expiredAttempt &&
      store.conflictAttempts(runId).find(({ attempt }) => attempt === expiredAttempt.attempt);
    if (expiredAttempt && persistedAttempt?.state === 'completed' && persistedAttempt.outcome === 'failed') {
      recordConflictAttempt(
        'failed',
        expiredAttempt.trigger,
        Math.max(0, (now() - expiredAttempt.createdAt) / 1000),
      );
    }
    return true;
  }

  async function ensureOwnedBeforeWrite(
    run: RunRecord,
    signal: AbortSignal | undefined,
    requireFresh = false,
  ): Promise<'owned' | 'stepped_down' | 'unverified'> {
    const current = store.run(run.id);
    if (!current || current.syncMode === 'mirrored') return 'stepped_down';
    if (!state.verifyOwnershipBeforeWrite) return 'owned';
    signal?.throwIfAborted();
    let result: 'owned' | 'stepped_down' | 'unverified';
    try {
      result = requireFresh
        ? await state.verifyOwnershipBeforeWrite(current, signal, true)
        : await state.verifyOwnershipBeforeWrite(current, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      return requireFresh ? 'unverified' : 'owned';
    }
    if (result === 'stepped_down') return 'stepped_down';
    if (result === 'unverified') return 'unverified';
    const after = store.run(run.id);
    return after && after.syncMode !== 'mirrored' ? 'owned' : 'stepped_down';
  }

  return {
    isOwnershipCurrent,
    schedule,
    captureFingerprint,
    notifyIfChanged,
    context,
    end,
    remediationRound,
    retireSession,
    endStopping,
    unconfirmed,
    accessLost,
    settled,
    open,
    openForMerge,
    resumeAfterGate,
    offer,
    recover,
    expireConflict,
    ensureOwnedBeforeWrite,
    isVisualEvidenceSession,
  };
}
