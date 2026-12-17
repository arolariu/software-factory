import type { OperationAcceptedDto } from '../../../../shared/slices/repositories/schemas.js';
import type { PlanDecisionDto, RunActionDto } from '../../../../shared/slices/runs/schemas.js';
import type { Requester } from '../../../../shared/core/types.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { recordSessionFinished, recordSessionStarted } from '../../../core/telemetry/domain.js';
import type { ActivityIngestPort } from '../activity/types.js';
import {
  deriveWorkingState,
  isVisualEvidenceSession,
  pieceActions,
  runActions,
  visualEvidencePrefix,
  visualEvidenceSubjectPrefix,
  type Availability,
} from '../states.js';
import type { RunEffects } from '../store/run-effects.js';
import type { RequestKind, RunStore } from '../store/store.js';
import { runLimits, type PieceRecord, type RunRecord } from '../types.js';
import {
  CONFLICT_MENTION_PREFIX,
  MAX_PLANNING_FEEDBACK_CHARS,
  NONTERMINAL_RUN_STATES,
} from './constants.js';

/** Dependencies required to construct `decide`, `act`, and `stop` command handlers. */
export interface DecisionsAndActionsDeps {
  readonly store: RunStore;
  readonly effects: RunEffects;
  owned(requester: Requester, runId: string): RunRecord;
  fingerprint(kind: RequestKind, target: string, input: unknown): string;
  readonly activityIngest?: ActivityIngestPort | undefined;
  readonly onRejected?: ((runId: string) => void) | undefined;
  readonly onStopByoc?: ((runId: string) => void) | undefined;
  readonly selectOnlineRunner?: ((requester: Requester, preferredRunnerId: string | null) => string | null) | undefined;
  readonly onRunChanged?:
    | ((
        runId: string,
        change: { urgent: boolean; initial?: boolean; stateChanged?: boolean; versionBumped?: boolean },
      ) => void)
    | undefined;
  newId(): string;
  now(): number;
}

const approved = () => 'working' as const;
const parked = (run: RunRecord) =>
  run.state === 'needs_attention' &&
  (run.attentionCode === 'PIECES_BLOCKED' || run.attentionCode === 'LOCAL_SESSION_TRANSFERRED');

function ensure(availability: Availability): void {
  if (!availability.available) {
    throw new ApiFailure(availability.reasonCode === 'SESSION_ACTIVE' ? 'PIECE_BUSY' : 'ACTION_UNAVAILABLE');
  }
}

function combinePlanningFeedback(
  existing: string | null,
  newest: string,
  maxChars = MAX_PLANNING_FEEDBACK_CHARS,
): string {
  if (existing === null) return newest.slice(0, maxChars);
  const sep = '\n\n';
  if (existing.length + sep.length + newest.length <= maxChars) {
    return `${existing}${sep}${newest}`;
  }
  const budgetForExisting = maxChars - sep.length - newest.length;
  if (budgetForExisting <= 1) {
    return newest.slice(0, maxChars);
  }
  const trimmedExisting = existing.slice(0, budgetForExisting - 1).trimEnd();
  return trimmedExisting ? `${trimmedExisting}…${sep}${newest}` : newest.slice(0, maxChars);
}

/**
 * Builds transactional `decide` (approve/request_changes/reject), `act` (retry/recheck/skip),
 * and `stop` command handlers for owned runs.
 */
export function createDecisionsAndActionsCommands(deps: DecisionsAndActionsDeps) {
  const { store, effects, owned, fingerprint, activityIngest, onRejected, newId, now } = deps;

  function command(
    requester: Requester,
    runId: string,
    kind: 'plan_decision' | 'action',
    input: { requestId: string },
    apply: (run: RunRecord) => void,
  ): OperationAcceptedDto {
    let applied = false;
    let stateChanged = false;
    let versionBumped = false;
    const outcome = store.atomic(() => {
      const run = owned(requester, runId);
      if (run.syncMode === 'mirrored') throw new ApiFailure('RUN_MIRRORED');
      const signed = fingerprint(kind, runId, input);
      const receipt = store.receipt(requester.id, input.requestId, kind, signed);
      if (receipt) return { operationId: receipt.operationId };
      const beforeState = run.state;
      const beforeVersion = run.snapshotVersion;
      apply(run);
      applied = true;
      const after = store.run(runId);
      stateChanged = after?.state !== beforeState;
      versionBumped = after?.snapshotVersion !== beforeVersion;
      store.schedule(runId, now());
      return { operationId: store.recordRequest(requester.id, input.requestId, kind, signed, runId).operationId };
    });
    if (applied) {
      deps.onRunChanged?.(runId, { urgent: true, stateChanged, versionBumped });
    }
    return outcome;
  }

  function deactivatePlanner(runId: string): void {
    const planner = store.activeSession(runId, 'planner', null);
    if (!planner) return;
    store.updateSession(planner.id, { active: false });
    const run = store.run(runId);
    if (!run || run.workMode !== 'github_managed') return;
    const state = planner.providerState;
    const outcome =
      planner.turnEndedAt !== null || state === 'completed' || state === 'idle'
        ? 'success'
        : state === 'failed' || state === 'timed_out'
          ? 'failure'
          : 'cancelled';
    queueMicrotask(() => {
      const persisted = store.sessions(runId).find(({ id }) => id === planner.id);
      if (persisted && !persisted.active) recordSessionFinished(planner.role, outcome, run.workMode);
    });
  }

  function recheck(requester: Requester, run: RunRecord, pieces: readonly PieceRecord[]): void {
    for (const effect of effects.unsettled(run.id)) {
      if (effect.state === 'failed') effects.release(effect.id);
    }
    for (const piece of pieces) {
      if (piece.blocker === 'effect_uncertain') store.updatePiece(run.id, piece.pieceId, { blocker: null });
    }
    if (run.workMode === 'byoc' && run.state === 'needs_recovery' && run.attentionCode === 'RUNNER_LOST') {
      if (deps.selectOnlineRunner) {
        const chosenRunner = deps.selectOnlineRunner(requester, run.runnerId ?? null);
        if (!chosenRunner) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        if (chosenRunner !== run.runnerId) {
          store.updateRunnerId(run.id, chosenRunner);
          store.addActivity(run.id, 'note', 'Rebound run to an available runner');
        }
      }
      for (const session of store.sessions(run.id).filter(({ active }) => active)) {
        store.updateSession(session.id, { active: false, pendingTurnId: null });
      }
      if (run.resumeState === 'working') {
        for (const piece of pieces) {
          if (piece.state === 'implementing') {
            store.updatePiece(run.id, piece.pieceId, {
              state: 'pending',
              blocker: null,
              attempts: Math.max(0, piece.attempts - 1),
            });
          } else if (piece.state === 'revising') {
            const latestRound = store.rounds(run.id, piece.pieceId).at(-1);
            const resetFollowedUp = latestRound?.state === 'followed_up';
            if (resetFollowedUp) {
              store.updateRound(run.id, piece.pieceId, latestRound.attempt, {
                state: 'posted',
                counted: false,
              });
            }
            store.updatePiece(run.id, piece.pieceId, {
              state: 'in_review',
              blocker: null,
              ...(resetFollowedUp && { roundsUsed: Math.max(0, piece.roundsUsed - 1) }),
            });
          } else if (piece.state === 'in_review') {
            for (const round of store.rounds(run.id, piece.pieceId)) {
              if (round.state === 'reviewing') {
                store.updateRound(run.id, piece.pieceId, round.attempt, { state: 'discarded' });
              }
            }
            if (piece.blocker !== null) {
              store.updatePiece(run.id, piece.pieceId, { blocker: null });
            }
          }
        }
      } else if (run.resumeState === 'resolving_conflicts') {
        let interruptedRunning = 0;
        for (const attempt of store.conflictAttempts(run.id)) {
          if (attempt.state === 'running') {
            interruptedRunning += 1;
            if (attempt.trigger === 'owner') {
              store.updateConflictAttempt(run.id, attempt.attempt, {
                state: 'requested',
                outcome: null,
                problemCode: null,
                problemNote: null,
              });
            } else {
              store.updateConflictAttempt(run.id, attempt.attempt, {
                state: 'completed',
                outcome: 'failed',
                problemCode: 'RUNNER_LOST',
                problemNote: 'Paired runner lost while conflict resolution was active.',
              });
            }
          }
        }
        const stage = store.conflictStage(run.id);
        const at = now();
        if (stage) {
          const patch: { attempts?: number; deadlineAt?: number } = {};
          if (interruptedRunning > 0) {
            patch.attempts = Math.max(0, stage.attempts - interruptedRunning);
          }
          if (stage.deadlineAt <= at) {
            patch.deadlineAt = Math.max(stage.startedAt, at + runLimits.conflictStageMs);
          }
          if (patch.attempts !== undefined || patch.deadlineAt !== undefined) {
            store.updateConflictStage(run.id, patch);
          }
        }
      }
      store.resume(run.id);
      return;
    }
    if (
      run.state === 'needs_attention' &&
      (run.attentionCode?.startsWith('CONFLICT_') === true ||
        (run.attentionCode === 'PULL_HEAD_INVALID' && run.pull !== null))
    ) {
      const stageHead = store.conflictStage(run.id)?.expectedHeadSha;
      const runHead = run.pull?.headSha;
      const validHead = [stageHead, runHead].find(
        (head): head is string => typeof head === 'string' && head.length >= 1 && head.length <= 200,
      );
      const stage = store.conflictStage(run.id);
      const outstandingResolver = store.activeSession(run.id, 'resolver', null);
      if (validHead !== undefined) {
        store.resetConflictStage(run.id, validHead, true);
        if (outstandingResolver && stage?.expectedBaseSha !== null && stage?.expectedBaseSha !== undefined) {
          store.updateConflictStage(run.id, { expectedBaseSha: stage.expectedBaseSha });
        }
      }
      store.transition(run.id, ['needs_attention'], 'resolving_conflicts', {
        attentionCode: null,
        attentionNote: null,
      });
      store.addActivity(run.id, 'state', 'Conflict resolution recheck');
      return;
    }
    if (run.state === 'needs_attention' && run.attentionCode === 'LOCAL_SESSION_TRANSFERRED') {
      if (run.resumeState === 'awaiting_approval' || run.resumeState === 'filing') {
        store.resume(run.id);
        return;
      }
      if (
        pieces.length > 0 &&
        (run.resumeState === 'working' ||
          run.resumeState === 'waiting_for_merge' ||
          run.resumeState === 'ready_for_review')
      ) {
        const derived = deriveWorkingState(pieces);
        if (derived === 'needs_attention') {
          store.transition(run.id, ['needs_attention'], 'needs_attention', {
            attentionCode: 'PIECES_BLOCKED',
            attentionNote: null,
          });
        } else {
          store.transition(run.id, ['needs_attention'], derived, {
            attentionCode: null,
            attentionNote: null,
          });
        }
        return;
      }
      if (run.resumeState !== null) {
        store.resume(run.id);
        return;
      }
      if (pieces.length > 0) {
        const derived = deriveWorkingState(pieces);
        if (derived === 'needs_attention') {
          store.transition(run.id, ['needs_attention'], 'needs_attention', {
            attentionCode: 'PIECES_BLOCKED',
            attentionNote: null,
          });
        } else {
          store.transition(run.id, ['needs_attention'], derived, {
            attentionCode: null,
            attentionNote: null,
          });
        }
      }
      return;
    }
    if (run.state === 'needs_attention' && run.attentionCode === 'WORKSPACE_ERROR') {
      if (run.resumeState !== null) {
        store.resume(run.id);
      } else if (pieces.length > 0) {
        const derived = deriveWorkingState(pieces);
        store.transition(run.id, ['needs_attention'], derived, {
          attentionCode: derived === 'needs_attention' ? 'PIECES_BLOCKED' : null,
          attentionNote: null,
        });
      }
      store.addActivity(run.id, 'state', 'Workspace recheck requested');
      return;
    }
    if (run.state === 'needs_recovery' || parked(run)) store.resume(run.id);
  }

  function retryConflicts(run: RunRecord, guidance?: string): void {
    const stage = store.conflictStage(run.id);
    const pull = run.pull;
    if (!stage || !pull) throw new ApiFailure('ACTION_UNAVAILABLE');
    const resolver = store.activeSession(run.id, 'resolver', null);
    if (resolver) throw new ApiFailure('PIECE_BUSY');
    const unresolved = effects.unsettled(run.id).some(
      ({ subject, state }) =>
        subject.startsWith(CONFLICT_MENTION_PREFIX) && (state === 'in_flight' || state === 'uncertain'),
    );
    if (unresolved) throw new ApiFailure('ACTION_UNAVAILABLE');
    for (const effect of effects.unsettled(run.id)) {
      if (effect.subject.startsWith(CONFLICT_MENTION_PREFIX) && effect.state === 'failed') {
        effects.release(effect.id);
      }
    }
    const trimmed = guidance?.trim() || null;
    const mergerModel =
      (run.workMode === 'factory_managed' || run.workMode === 'byoc') && run.merger.model === 'auto'
        ? run.implementer.model
        : run.merger.model;
    const attempt = store.addConflictAttempt({
      runId: run.id,
      trigger: 'owner',
      guidance: trimmed,
      mergerModel,
      expectedBaseSha: stage.expectedBaseSha,
      expectedHeadSha: stage.expectedHeadSha,
    });
    store.resetConflictStage(run.id, stage.expectedHeadSha, false);
    store.updateConflictStage(run.id, { attempts: 0 });
    store.transition(run.id, ['needs_attention'], 'resolving_conflicts', {
      attentionCode: null,
      attentionNote: null,
    });
    store.addActivity(
      run.id,
      'note',
      `Conflict resolution retry ${attempt.attempt} requested${trimmed ? ' with owner guidance' : ''}`,
    );
  }

  function retryVisualEvidence(run: RunRecord, guidance?: string): void {
    const pull = run.pull!;
    const unresolved = effects.unsettled(run.id).some(
      ({ subject, state }) =>
        subject.startsWith(visualEvidencePrefix) && (state === 'in_flight' || state === 'uncertain'),
    );
    if (unresolved) throw new ApiFailure('ACTION_UNAVAILABLE');
    const trimmed = guidance?.trim() || null;
    if (trimmed !== null && run.workMode !== 'factory_managed') {
      throw new ApiFailure('INVALID_REQUEST');
    }
    const prefix = visualEvidenceSubjectPrefix(pull.number);
    const nextAttempt =
      run.workMode === 'factory_managed'
        ? store
            .sessions(run.id)
            .filter(
              (session) =>
                session.role === 'resolver' &&
                session.pieceId === null &&
                (store.localTurn(session.id)?.passKind === 'fix_visual_evidence' ||
                  (session.pendingTurnId?.startsWith(visualEvidencePrefix) ?? false)),
            ).length + 1
        : effects.countByPrefix(run.id, 'post_comment', prefix) + 1;
    if (run.workMode === 'factory_managed') {
      store.transition(run.id, ['needs_attention'], 'needs_attention', { pendingFeedback: trimmed });
    }
    const session = store.addSession({
      runId: run.id,
      pieceId: null,
      role: 'resolver',
      workMode: run.workMode,
      model: run.workMode === 'factory_managed' ? run.implementer.model : 'auto',
      reasoningEffort: run.workMode === 'factory_managed' ? run.implementer.reasoningEffort : null,
      sessionId: null,
      headSha: pull.headSha,
      pendingTurnId: `${prefix}${nextAttempt}`,
    });
    if (run.workMode === 'github_managed') {
      queueMicrotask(() => {
        const persisted = store.sessions(run.id).find(({ id }) => id === session.id);
        if (persisted?.active) recordSessionStarted(session.role, run.workMode);
      });
    }
    store.addActivity(
      run.id,
      'note',
      `Requested Copilot visual-evidence retry ${nextAttempt}${trimmed ? ' with additional context' : ''}`,
    );
  }

  function retryPiece(run: RunRecord, piece: PieceRecord, guidance?: string): void {
    const trimmed = guidance?.trim();
    const retryGuidance = trimmed ? trimmed : null;
    if (retryGuidance !== null) {
      store.addActivity(run.id, 'note', 'Retry requested with additional context', piece.pieceId);
    }
    store.updatePiece(run.id, piece.pieceId, { state: 'pending', blocker: null, retryGuidance });
  }

  function skipPiece(run: RunRecord, piece: PieceRecord, pieces: readonly PieceRecord[]): void {
    for (const effect of effects.unsettled(run.id)) {
      if (effect.pieceId === piece.pieceId && effect.state !== 'failed') {
        effects.abandon(effect.id, 'PROVIDER_ERROR');
      }
    }
    store.updatePiece(run.id, piece.pieceId, {
      state: 'skipped',
      blocker: null,
      retryGuidance: null,
      checksWaitStartedAt: null,
    });
    for (const dependent of pieces) {
      if (dependent.blocker === 'prerequisite_closed' && dependent.dependsOn.includes(piece.pieceId)) {
        store.updatePiece(run.id, dependent.pieceId, { blocker: null });
      }
    }
    store.addActivity(run.id, 'state', `Piece ${piece.ordinal} skipped`, piece.pieceId);
  }

  return {
    decide(requester: Requester, runId: string, input: PlanDecisionDto): OperationAcceptedDto {
      let rejected = false;
      const result = command(requester, runId, 'plan_decision', input, (run) => {
        if (run.state !== 'awaiting_approval') throw new ApiFailure('PLAN_DECISION_CLOSED');
        const revisions = store.revisions(runId);
        const latest = revisions.at(-1);
        if (latest?.revision !== input.revision) throw new ApiFailure('PLAN_REVISION_CHANGED');
        const actions = runActions({ run, revisions, pieces: store.pieces(runId) });
        const decision = {
          approve: actions.approve,
          request_changes: actions.requestChanges,
          reject: actions.reject,
        }[input.decision];
        if (!decision.available) throw new ApiFailure('PLAN_DECISION_CLOSED');
        const feedback = input.decision === 'request_changes' ? input.feedback.trim() : null;
        if (feedback === '') throw new ApiFailure('INVALID_REQUEST');
        store.decideRevision(runId, latest.revision, input.decision, feedback);
        if (input.decision === 'request_changes') {
          store.transition(runId, ['awaiting_approval'], 'planning', { pendingFeedback: feedback });
          return;
        }
        if (input.decision === 'approve') store.createPieces(runId, latest.plan);
        deactivatePlanner(runId);
        store.transition(runId, ['awaiting_approval'], input.decision === 'approve' ? approved() : 'rejected');
        if (input.decision === 'reject') {
          const ws = store.workspace(runId);
          if (ws && ws.state !== 'cleaned') {
            store.updateWorkspace(runId, { state: 'retained', retainUntil: now() });
          }
          if (activityIngest) {
            activityIngest.finalize(runId, 'rejected', now());
          } else {
            store.markActivityFinalized(runId, now());
          }
          rejected = true;
        }
      });
      if (rejected) {
        onRejected?.(runId);
      }
      return result;
    },
    act(requester: Requester, runId: string, input: RunActionDto): OperationAcceptedDto {
      return command(requester, runId, 'action', input, (run) => {
        const pieces = store.pieces(runId);
        if (!('pieceId' in input)) {
          const resolver = store.activeSession(runId, 'resolver', null);
          const actions = runActions({
            run,
            revisions: store.revisions(runId),
            pieces,
            resolverActive: resolver !== undefined,
            visualFixActive: resolver !== undefined && isVisualEvidenceSession(resolver),
          });
          if (input.action === 'retry_conflicts') {
            ensure(actions.retryConflicts);
            retryConflicts(run, 'guidance' in input ? input.guidance : undefined);
            return;
          }
          if (input.action === 'retry_visual_evidence') {
            ensure(actions.retryVisualEvidence);
            retryVisualEvidence(run, 'guidance' in input ? input.guidance : undefined);
            return;
          }
          if (input.action === 'recheck') {
            ensure(actions.recheck);
            recheck(requester, run, pieces);
            return;
          }
          ensure(actions.retryPlanning);
          const trimmedPlanningGuidance = ('guidance' in input ? input.guidance : undefined)?.trim() || null;
          if (trimmedPlanningGuidance !== null && run.workMode !== 'factory_managed') {
            throw new ApiFailure('INVALID_REQUEST');
          }
          const existingFeedback = run.pendingFeedback?.trim() || null;
          const nextPendingFeedback =
            trimmedPlanningGuidance !== null
              ? combinePlanningFeedback(existingFeedback, trimmedPlanningGuidance)
              : undefined;
          if (run.attentionCode === 'PLANNER_WAITING') {
            store.transition(runId, ['needs_attention'], 'planning', {
              attentionCode: null,
              attentionNote: null,
              ...(nextPendingFeedback !== undefined && { pendingFeedback: nextPendingFeedback }),
            });
            if (trimmedPlanningGuidance !== null) {
              store.addActivity(runId, 'note', 'Planning retry requested with additional context');
            }
            return;
          }
          deactivatePlanner(runId);
          store.transition(runId, ['needs_attention'], 'planning', {
            attentionCode: null,
            attentionNote: null,
            planCorrectionUsed: false,
            ...(nextPendingFeedback !== undefined && { pendingFeedback: nextPendingFeedback }),
          });
          if (trimmedPlanningGuidance !== null) {
            store.addActivity(runId, 'note', 'Planning retry requested with additional context');
          }
          return;
        }
        const piece = pieces.find(({ pieceId }) => pieceId === input.pieceId);
        if (!piece) throw new ApiFailure('ACTION_UNAVAILABLE');
        const actions = pieceActions({
          run,
          piece,
          implementerActive: store.activeSession(runId, 'implementer', piece.pieceId) !== undefined,
          reviewerActive: store.activeSession(runId, 'reviewer', piece.pieceId) !== undefined,
        });
        if (input.action === 'retry_review') {
          ensure(actions.retryReview);
          const trimmedReviewGuidance = ('guidance' in input ? input.guidance : undefined)?.trim() || null;
          if (trimmedReviewGuidance !== null && run.workMode !== 'factory_managed') {
            throw new ApiFailure('INVALID_REQUEST');
          }
          store.updatePiece(runId, piece.pieceId, { blocker: null, retryGuidance: trimmedReviewGuidance });
          if (trimmedReviewGuidance !== null) {
            store.addActivity(runId, 'note', 'Review retry requested with additional context', piece.pieceId);
          }
        } else if (input.action === 'skip_piece') {
          ensure(actions.skipPiece);
          skipPiece(run, piece, pieces);
        } else {
          ensure(actions.retryPiece);
          retryPiece(run, piece, 'guidance' in input ? input.guidance : undefined);
        }
        if (parked(run)) store.resume(runId);
      });
    },
    stop(requester: Requester, runId: string): OperationAcceptedDto {
      let stoppedByoc = false;
      const outcome = store.atomic(() => {
        const run = owned(requester, runId);
        if (run.syncMode === 'mirrored') throw new ApiFailure('RUN_MIRRORED');
        if (!store.transition(runId, NONTERMINAL_RUN_STATES, 'stopping')) {
          throw new ApiFailure('ACTION_UNAVAILABLE');
        }
        stoppedByoc = run.workMode === 'byoc';
        store.schedule(runId, now());
        const { operationId } = store.recordRequest(
          requester.id,
          `stop:${newId()}`,
          'stop',
          fingerprint('stop', runId, {}),
          runId,
        );
        return { operationId };
      });
      if (stoppedByoc) deps.onStopByoc?.(runId);
      deps.onRunChanged?.(runId, { urgent: true, stateChanged: true, versionBumped: true });
      return outcome;
    },
  };
}
