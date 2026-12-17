import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { ApiDto } from '../../shared/api/schemas.js';
import {
  RUN_SNAPSHOT_MAX_ACTIVITY,
  type RunBranchSnapshot,
} from '../../shared/slices/artifacts/branch-metadata.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../core/http/problems.js';
import type { FactoryInstanceIdentity } from '../slices/settings/types.js';
import type { RunEffects } from '../slices/runs/store/run-effects.js';
import type { Receipt, RequestKind, RunStore, RunTakeoverIntent } from '../slices/runs/store/store.js';
import type { FileCommitProvenanceReason } from '../slices/artifacts/module.js';
import type { ActivityIngestPort } from '../slices/runs/activity/types.js';
import type { RunCapabilities } from '../slices/runs/capabilities.js';
import { neutralizeGitHubText } from '../slices/runs/instructions/shared-instructions.js';
import { compactRunBranchSnapshot } from '../slices/runs/snapshot-codec.js';
import {
  deriveWorkingState, isTerminal, isVisualEvidenceSession, pieceActions, runActions, visualEvidencePrefix, visualEvidenceSubjectPrefix,
  type Availability,
} from '../slices/runs/states.js';
import { runLimits, runStates, type PieceRecord, type RunRecord, type RunState } from '../slices/runs/types.js';
import { recordSessionFinished, recordSessionStarted } from '../core/telemetry/domain.js';

export interface RemoteRunSnapshot {
  snapshot: RunBranchSnapshot;
  blobSha: string;
  headSha: string;
}

export interface RunTakeoverPort {
  readRemoteSnapshot(requester: Requester, run: RunRecord): Promise<RemoteRunSnapshot | null>;
  inspectProvenance(
    requester: Requester,
    run: RunRecord,
    commitSha: string,
  ): Promise<{ verified: boolean; reason: FileCommitProvenanceReason }>;
  commitSnapshot(
    requester: Requester,
    run: RunRecord,
    input: {
      snapshot: RunBranchSnapshot;
      bytes: Buffer;
      commitMessage: string;
      expectedHeadSha: string;
    },
  ): Promise<{ commitSha: string; blobSha: string }>;
  validateAccount(
    requester: Requester,
    run: RunRecord,
    copilotAccountId: string,
    intent: 'resume' | 'stop',
  ): { connectionGeneration: number };
  hydrateRemote(requester: Requester, run: RunRecord, remote: RemoteRunSnapshot): void;
  recordCommitted(
    run: RunRecord,
    input: { commitSha: string; blobSha: string; stateChanged: boolean },
  ): void;
}

const LIVE_HEARTBEAT_WINDOW_MS = 5 * 60_000;
const PROVENANCE_REASON_CODES: Record<FileCommitProvenanceReason, string | null> = {
  verified_owner: null,
  unsigned_commit: 'UNSIGNED_COMMIT',
  different_author: 'DIFFERENT_AUTHOR',
  not_found: 'NOT_FOUND',
  provider_error: 'PROVIDER_ERROR',
};
const RESUMABLE_STATES = new Set<RunState>([
  'planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge',
  'resolving_conflicts', 'ready_for_review', 'stopping',
]);

function clipUtf16(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let clipped = '';
  for (const ch of text) {
    if (clipped.length + ch.length > maxLength) break;
    clipped += ch;
  }
  return clipped;
}

function sanitizeNullableNonEmpty(raw: string | null | undefined, maxLength: number): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = clipUtf16(neutralizeGitHubText(raw.replace(/\0/g, '')), maxLength);
  return cleaned.trim().length === 0 ? null : cleaned;
}

function encodeTakeoverSnapshot(
  candidate: RunBranchSnapshot,
  expected: { repositoryId: string; runId: string },
): { snapshot: RunBranchSnapshot; bytes: Buffer } {
  try {
    return compactRunBranchSnapshot(candidate, expected);
  } catch {
    throw new ApiFailure('INTERNAL_ERROR');
  }
}

const nonterminal = runStates.filter((state) => !isTerminal(state));
const accepted = ({ runId }: Receipt): ApiDto<'runAccepted'> => ({ runId, state: 'planning' });
// Both GitHub-managed and factory-managed runs implement approved pieces directly on their single draft PR.
const approved = () => 'working' as const;
// The engine parks a run once every remaining piece needs the requester. Acting on a piece lets the engine look again, and the
// engine parks the run again if it is still stuck.
const parked = (run: RunRecord) => run.state === 'needs_attention'
  && (run.attentionCode === 'PIECES_BLOCKED' || run.attentionCode === 'LOCAL_SESSION_TRANSFERRED');

function ensure(availability: Availability): void {
  if (!availability.available) throw new ApiFailure(availability.reasonCode === 'SESSION_ACTIVE' ? 'PIECE_BUSY' : 'ACTION_UNAVAILABLE');
}

export function createRunCommands(deps: {
  store: RunStore; effects: RunEffects; capabilities: RunCapabilities;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified'; requestKey: Uint8Array;
  activityIngest?: ActivityIngestPort;
  onRejected?: (runId: string) => void;
  pinLoadout?: (requester: Requester, runId: string) => void;
  onStopByoc?: (runId: string) => void;
  selectOnlineRunner?: (requester: Requester, preferredRunnerId: string | null) => string | null;
  instance?: { get(): FactoryInstanceIdentity };
  takeover?: RunTakeoverPort;
  onRunChanged?: (runId: string, change: { urgent: boolean; initial?: boolean; stateChanged?: boolean; versionBumped?: boolean }) => void;
  newId?: () => string; now?: () => number;
}) {
  const { store, effects, capabilities, requestKey, activityIngest, onRejected, newId = randomUUID, now = Date.now } = deps;
  const fingerprint = (kind: RequestKind, target: string, input: unknown) =>
    createHmac('sha256', requestKey).update(JSON.stringify([kind, target, input])).digest('hex');

  // A run is visible only to its requester, and only while their access to its connection isn't denied.
  function owned(requester: Requester, runId: string): RunRecord {
    const run = store.run(runId);
    if (!run || run.requesterId !== requester.id || deps.access(run.connectionId, requester) === 'denied') {
      throw new ApiFailure('NOT_FOUND');
    }
    return run;
  }

  // Replays the request's receipt, or applies it, schedules the run now and records a receipt, all in one transaction.
  function command(requester: Requester, runId: string, kind: 'plan_decision' | 'action', input: { requestId: string },
    apply: (run: RunRecord) => void): ApiDto<'operationAccepted'> {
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
    const outcome = planner.turnEndedAt !== null || state === 'completed' || state === 'idle'
      ? 'success'
      : state === 'failed' || state === 'timed_out' ? 'failure' : 'cancelled';
    queueMicrotask(() => {
      const persisted = store.sessions(runId).find(({ id }) => id === planner.id);
      if (persisted && !persisted.active) recordSessionFinished(planner.role, outcome, run.workMode);
    });
  }

  function recheck(requester: Requester, run: RunRecord, pieces: readonly PieceRecord[]): void {
    for (const effect of effects.unsettled(run.id)) if (effect.state === 'failed') effects.release(effect.id);
    for (const piece of pieces) if (piece.blocker === 'effect_uncertain') store.updatePiece(run.id, piece.pieceId, { blocker: null });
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
    if (run.state === 'needs_attention' &&
      (run.attentionCode?.startsWith('CONFLICT_') === true || (run.attentionCode === 'PULL_HEAD_INVALID' && run.pull !== null))) {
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
      store.transition(run.id, ['needs_attention'], 'resolving_conflicts', { attentionCode: null, attentionNote: null });
      store.addActivity(run.id, 'state', 'Conflict resolution recheck');
      return;
    }
    if (run.state === 'needs_attention' && run.attentionCode === 'LOCAL_SESSION_TRANSFERRED') {
      if (run.resumeState === 'awaiting_approval' || run.resumeState === 'filing') {
        store.resume(run.id);
        return;
      }
      if (
        pieces.length > 0
        && (run.resumeState === 'working' || run.resumeState === 'waiting_for_merge' || run.resumeState === 'ready_for_review')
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
    const unresolved = effects.unsettled(run.id).some(({ subject, state }) =>
      subject.startsWith('mention:resolve-conflicts:') && (state === 'in_flight' || state === 'uncertain'));
    if (unresolved) throw new ApiFailure('ACTION_UNAVAILABLE');
    for (const effect of effects.unsettled(run.id)) {
      if (effect.subject.startsWith('mention:resolve-conflicts:') && effect.state === 'failed') {
        effects.release(effect.id);
      }
    }
    const trimmed = guidance?.trim() || null;
    const mergerModel = (run.workMode === 'factory_managed' || run.workMode === 'byoc') && run.merger.model === 'auto'
      ? run.implementer.model
      : run.merger.model;
    const attempt = store.addConflictAttempt({
      runId: run.id, trigger: 'owner', guidance: trimmed, mergerModel,
      expectedBaseSha: stage.expectedBaseSha, expectedHeadSha: stage.expectedHeadSha,
    });
    store.resetConflictStage(run.id, stage.expectedHeadSha, false);
    store.updateConflictStage(run.id, { attempts: 0 });
    store.transition(run.id, ['needs_attention'], 'resolving_conflicts', { attentionCode: null, attentionNote: null });
    store.addActivity(run.id, 'note',
      `Conflict resolution retry ${attempt.attempt} requested${trimmed ? ' with owner guidance' : ''}`);
  }

  function combinePlanningFeedback(existing: string | null, newest: string, maxChars = 4_000): string {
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

  function retryVisualEvidence(run: RunRecord, guidance?: string): void {
    const pull = run.pull!;
    const unresolved = effects.unsettled(run.id).some(({ subject, state }) =>
      subject.startsWith(visualEvidencePrefix) && (state === 'in_flight' || state === 'uncertain'));
    if (unresolved) throw new ApiFailure('ACTION_UNAVAILABLE');
    const trimmed = guidance?.trim() || null;
    if (trimmed !== null && run.workMode !== 'factory_managed') {
      throw new ApiFailure('INVALID_REQUEST');
    }
    const prefix = visualEvidenceSubjectPrefix(pull.number);
    const nextAttempt = run.workMode === 'factory_managed'
      ? store.sessions(run.id).filter((session) =>
        session.role === 'resolver' && session.pieceId === null
        && (store.localTurn(session.id)?.passKind === 'fix_visual_evidence'
          || (session.pendingTurnId?.startsWith(visualEvidencePrefix) ?? false)),
      ).length + 1
      : effects.countByPrefix(run.id, 'post_comment', prefix) + 1;
    if (run.workMode === 'factory_managed') {
      store.transition(run.id, ['needs_attention'], 'needs_attention', { pendingFeedback: trimmed });
    }
    const session = store.addSession({
      runId: run.id, pieceId: null, role: 'resolver', workMode: run.workMode,
      model: run.workMode === 'factory_managed' ? run.implementer.model : 'auto',
      reasoningEffort: run.workMode === 'factory_managed' ? run.implementer.reasoningEffort : null,
      sessionId: null, headSha: pull.headSha, pendingTurnId: `${prefix}${nextAttempt}`,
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
    if (retryGuidance !== null) store.addActivity(run.id, 'note', 'Retry requested with additional context', piece.pieceId);
    store.updatePiece(run.id, piece.pieceId, { state: 'pending', blocker: null, retryGuidance });
  }

  function skipPiece(run: RunRecord, piece: PieceRecord, pieces: readonly PieceRecord[]): void {
    for (const effect of effects.unsettled(run.id)) {
      if (effect.pieceId === piece.pieceId && effect.state !== 'failed') effects.abandon(effect.id, 'PROVIDER_ERROR');
    }
    store.updatePiece(run.id, piece.pieceId, { state: 'skipped', blocker: null, retryGuidance: null, checksWaitStartedAt: null });
    for (const dependent of pieces) {
      if (dependent.blocker === 'prerequisite_closed' && dependent.dependsOn.includes(piece.pieceId)) {
        store.updatePiece(run.id, dependent.pieceId, { blocker: null });
      }
    }
    store.addActivity(run.id, 'state', `Piece ${piece.ordinal} skipped`, piece.pieceId);
  }

  function reconcilePendingTakeover(
    takeoverPort: RunTakeoverPort,
    requester: Requester,
    run: RunRecord,
    localInstance: FactoryInstanceIdentity,
    remote: RemoteRunSnapshot,
    intent: RunTakeoverIntent,
    extraReceipt?: { requesterId: string; requestId: string; fingerprint: string },
  ): void {
    let applied = false;
    store.atomic(() => {
      const current = store.run(run.id);
      if (current?.syncMode === 'mirrored') {
        takeoverPort.hydrateRemote(requester, run, remote);
        const afterHydrate = store.run(run.id);
        if (afterHydrate?.syncMode === 'mirrored') {
          if (afterHydrate.ownershipEpoch === intent.targetEpoch) {
            store.claimTakeover(run.id, {
              ownerDeviceId: localInstance.instanceId,
              ownerDeviceName: localInstance.deviceLabel,
              expectedEpoch: intent.expectedEpoch,
              ownershipEpoch: intent.targetEpoch,
              snapshotVersion: remote.snapshot.snapshotVersion,
              copilotAccountId: intent.copilotAccountId,
              connectionGeneration: intent.connectionGeneration,
              remoteBlobSha: remote.blobSha,
              intent: intent.intent,
              clearGuidance: intent.clearGuidance,
              factoryManagedTransfer: intent.factoryManagedTransfer,
              reconciled: true,
            });
          } else if (afterHydrate.ownershipEpoch === intent.expectedEpoch) {
            store.claimTakeover(run.id, {
              ownerDeviceId: localInstance.instanceId,
              ownerDeviceName: localInstance.deviceLabel,
              expectedEpoch: intent.expectedEpoch,
              ownershipEpoch: intent.targetEpoch,
              snapshotVersion: remote.snapshot.snapshotVersion,
              copilotAccountId: intent.copilotAccountId,
              connectionGeneration: intent.connectionGeneration,
              remoteBlobSha: remote.blobSha,
              intent: intent.intent,
              clearGuidance: intent.clearGuidance,
              factoryManagedTransfer: intent.factoryManagedTransfer,
            });
          }
        }
        applied = true;
      } else if (current?.syncMode === 'owned') {
        store.deleteTakeoverIntent(run.id);
        applied = true;
      }
      if (!store.receipt(intent.requesterId, intent.requestId, 'takeover', intent.fingerprint)) {
        store.recordRequest(intent.requesterId, intent.requestId, 'takeover', intent.fingerprint, run.id);
      }
      if (
        extraReceipt
        && !store.receipt(extraReceipt.requesterId, extraReceipt.requestId, 'takeover', extraReceipt.fingerprint)
      ) {
        store.recordRequest(extraReceipt.requesterId, extraReceipt.requestId, 'takeover', extraReceipt.fingerprint, run.id);
      }
    });
    if (applied) {
      takeoverPort.recordCommitted(run, {
        commitSha: remote.headSha,
        blobSha: remote.blobSha,
        stateChanged: intent.intent === 'stop' || intent.factoryManagedTransfer,
      });
    }
  }

  return {
    async start(requester: Requester, connectionId: string, input: ApiDto<'startRun'>): Promise<ApiDto<'runAccepted'>> {
      const signed = fingerprint('start', connectionId, input);
      const receipt = store.receipt(requester.id, input.startRequestId, 'start', signed);
      if (receipt) return accepted(receipt);
      const run = await capabilities.admit(requester, connectionId, input);
      const localInstance = deps.instance?.get();
      let createdRunId: string | null = null;
      // A duplicate of this request may have been admitted meanwhile; it then holds the receipt.
      const outcome = store.atomic(() => {
        const existing = store.receipt(requester.id, input.startRequestId, 'start', signed);
        if (existing) return existing;
        if (store.activeRunForIssue(run.repoId, run.workItemKey)) throw new ApiFailure('RUN_ALREADY_ACTIVE');
        const runId = store.createRun({
          ...run,
          ...(localInstance && {
            ownerDeviceId: localInstance.instanceId,
            ownerDeviceName: localInstance.deviceLabel,
          }),
        });
        if (run.workMode === 'byoc') deps.pinLoadout?.(requester, runId);
        createdRunId = runId;
        return store.recordRequest(requester.id, input.startRequestId, 'start', signed, runId);
      });
      if (createdRunId !== null) deps.onRunChanged?.(createdRunId, { urgent: true, initial: true, stateChanged: true });
      return accepted(outcome);
    },
    decide(requester: Requester, runId: string, input: ApiDto<'planDecision'>): ApiDto<'operationAccepted'> {
      let rejected = false;
      const result = command(requester, runId, 'plan_decision', input, (run) => {
        if (run.state !== 'awaiting_approval') throw new ApiFailure('PLAN_DECISION_CLOSED');
        const revisions = store.revisions(runId);
        const latest = revisions.at(-1);
        if (latest?.revision !== input.revision) throw new ApiFailure('PLAN_REVISION_CHANGED');
        const actions = runActions({ run, revisions, pieces: store.pieces(runId) });
        const decision = { approve: actions.approve, request_changes: actions.requestChanges, reject: actions.reject }[input.decision];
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
    act(requester: Requester, runId: string, input: ApiDto<'runAction'>): ApiDto<'operationAccepted'> {
      return command(requester, runId, 'action', input, (run) => {
        const pieces = store.pieces(runId);
        if (!('pieceId' in input)) {
          const resolver = store.activeSession(runId, 'resolver', null);
          const actions = runActions({
            run, revisions: store.revisions(runId), pieces,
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
          const nextPendingFeedback = trimmedPlanningGuidance !== null
            ? combinePlanningFeedback(existingFeedback, trimmedPlanningGuidance)
            : undefined;
          // A planner waiting for the requester still accepts input, so it goes on; any other planner is replaced.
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
          run, piece,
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
    // A stop carries no request ID, so each one is a new request with its own operation.
    stop(requester: Requester, runId: string): ApiDto<'operationAccepted'> {
      let stoppedByoc = false;
      const outcome = store.atomic(() => {
        const run = owned(requester, runId);
        if (run.syncMode === 'mirrored') throw new ApiFailure('RUN_MIRRORED');
        if (!store.transition(runId, nonterminal, 'stopping')) throw new ApiFailure('ACTION_UNAVAILABLE');
        stoppedByoc = run.workMode === 'byoc';
        store.schedule(runId, now());
        const { operationId } = store.recordRequest(requester.id, `stop:${newId()}`, 'stop', fingerprint('stop', runId, {}), runId);
        return { operationId };
      });
      if (stoppedByoc) deps.onStopByoc?.(runId);
      deps.onRunChanged?.(runId, { urgent: true, stateChanged: true, versionBumped: true });
      return outcome;
    },
    async takeoverPreview(requester: Requester, runId: string): Promise<ApiDto<'takeoverPreview'>> {
      const run = owned(requester, runId);
      if (run.syncMode !== 'mirrored' || isTerminal(run.state) || !deps.takeover) {
        throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      }
      const existingIntent = store.getTakeoverIntent(runId);
      const remote = await deps.takeover.readRemoteSnapshot(requester, run);
      if (!remote) throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      const localInstance = deps.instance?.get();
      if (
        existingIntent
        && localInstance !== undefined
        && remote.snapshot.ownership.deviceId === localInstance.instanceId
        && remote.snapshot.ownership.epoch === existingIntent.targetEpoch
        && remote.blobSha === existingIntent.targetBlobSha
      ) {
        reconcilePendingTakeover(deps.takeover, requester, run, localInstance, remote, existingIntent);
        throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      }
      const remoteState = remote.snapshot.status.state as RunState;
      if (
        isTerminal(remoteState)
        || (localInstance !== undefined && remote.snapshot.ownership.deviceId === localInstance.instanceId)
      ) {
        throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      }
      const provenance = await deps.takeover.inspectProvenance(requester, run, remote.headSha);
      const lastHeartbeatMs = Date.parse(remote.snapshot.ownership.lastHeartbeatAt);
      const liveDeviceWarning = Number.isFinite(lastHeartbeatMs) && (now() - lastHeartbeatMs) < LIVE_HEARTBEAT_WINDOW_MS;
      const pieceRetryGuidance = remote.snapshot.pieces
        .flatMap((piece) => {
          const guidance = sanitizeNullableNonEmpty(piece.retryGuidance, 4_000);
          if (guidance === null) return [];
          const title = sanitizeNullableNonEmpty(piece.title, 120) ?? piece.pieceId;
          return [{ pieceId: piece.pieceId, title, guidance }];
        })
        .slice(0, 20);
      let conflictGuidance: string | null = null;
      for (let i = remote.snapshot.conflictAttempts.length - 1; i >= 0; i -= 1) {
        const cleaned = sanitizeNullableNonEmpty(remote.snapshot.conflictAttempts[i]!.guidance, 4_000);
        if (cleaned !== null) {
          conflictGuidance = cleaned;
          break;
        }
      }
      return {
        runId: remote.snapshot.runId,
        state: remoteState,
        workMode: remote.snapshot.config.workMode as RunRecord['workMode'],
        ownerDeviceName: sanitizeNullableNonEmpty(remote.snapshot.ownership.deviceName, 64),
        epoch: remote.snapshot.ownership.epoch,
        snapshotBlobSha: remote.blobSha,
        lastSnapshotAt: remote.snapshot.ownership.lastHeartbeatAt,
        liveDeviceWarning,
        provenanceVerified: provenance.verified,
        provenanceReason: provenance.verified ? null : (PROVENANCE_REASON_CODES[provenance.reason] ?? 'COMMIT_UNVERIFIED'),
        models: {
          planner: remote.snapshot.config.planner.model,
          implementer: remote.snapshot.config.implementer.model,
          reviewer: remote.snapshot.config.reviewer.model,
          merger: remote.snapshot.config.merger.model,
        },
        customInstructions: sanitizeNullableNonEmpty(remote.snapshot.config.customInstructions, 4_000),
        pendingFeedback: sanitizeNullableNonEmpty(remote.snapshot.status.pendingFeedback, 4_000),
        pieceRetryGuidance,
        conflictGuidance,
      };
    },
    async takeover(requester: Requester, runId: string, input: ApiDto<'takeoverRun'>): Promise<void> {
      const intent: 'resume' | 'stop' = input.intent === 'stop' ? 'stop' : 'resume';
      const clearGuidance = input.clearGuidance === true;
      if (intent === 'resume' && !input.expectedBlobSha) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      const signed = fingerprint('takeover', runId, {
        expectedEpoch: input.expectedEpoch,
        expectedBlobSha: input.expectedBlobSha ?? null,
        copilotAccountId: input.copilotAccountId,
        intent,
        clearGuidance,
      });
      const initial = owned(requester, runId);
      if (store.receipt(requester.id, input.requestId, 'takeover', signed)) return;
      if (initial.syncMode !== 'mirrored' || isTerminal(initial.state) || !deps.takeover || !deps.instance) {
        throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      }
      const takeoverPort = deps.takeover;
      const { connectionGeneration } = takeoverPort.validateAccount(requester, initial, input.copilotAccountId, intent);
      if (intent === 'resume') {
        const colliding = store.collidingActiveRun(initial.repoId, initial.workItemKey, initial.id);
        if (colliding && colliding.syncMode === 'owned') {
          throw new ApiFailure('RUN_ALREADY_ACTIVE');
        }
      }
      const existingIntent = store.getTakeoverIntent(runId);
      const remote = await takeoverPort.readRemoteSnapshot(requester, initial);
      if (!remote) throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      if (store.receipt(requester.id, input.requestId, 'takeover', signed)) return;
      const localInstance = deps.instance.get();
      if (existingIntent) {
        const matchesPending = remote.snapshot.ownership.deviceId === localInstance.instanceId
          && remote.snapshot.ownership.epoch === existingIntent.targetEpoch
          && remote.blobSha === existingIntent.targetBlobSha;
        if (matchesPending) {
          if (input.requestId === existingIntent.requestId && signed !== existingIntent.fingerprint) {
            throw new ApiFailure('REQUEST_ID_REUSED');
          }
          const sameTakeover = input.expectedEpoch === existingIntent.expectedEpoch
            && (input.expectedBlobSha ?? null) === existingIntent.expectedBlobSha
            && intent === existingIntent.intent
            && clearGuidance === existingIntent.clearGuidance
            && input.copilotAccountId === existingIntent.copilotAccountId;
          reconcilePendingTakeover(
            takeoverPort,
            requester,
            initial,
            localInstance,
            remote,
            existingIntent,
            sameTakeover && input.requestId !== existingIntent.requestId
              ? { requesterId: requester.id, requestId: input.requestId, fingerprint: signed }
              : undefined,
          );
          if (sameTakeover) return;
          throw new ApiFailure('RUN_STATE_CHANGED');
        }
        if (remote.snapshot.ownership.epoch >= existingIntent.targetEpoch) {
          store.deleteTakeoverIntent(runId);
          takeoverPort.hydrateRemote(requester, initial, remote);
          throw new ApiFailure('RUN_STATE_CHANGED');
        }
      }
      const remoteState = remote.snapshot.status.state as RunState;
      if (
        isTerminal(remoteState)
        || remote.snapshot.ownership.epoch !== input.expectedEpoch
        || remote.snapshot.ownership.deviceId === localInstance.instanceId
        || (input.expectedBlobSha !== undefined && remote.blobSha !== input.expectedBlobSha)
      ) {
        takeoverPort.hydrateRemote(requester, initial, remote);
        throw new ApiFailure('RUN_STATE_CHANGED');
      }

      const at = now();
      const isoNow = new Date(at).toISOString();
      const nextEpoch = input.expectedEpoch + 1;
      const nextSnapshotVersion = remote.snapshot.snapshotVersion + 1;
      const factoryManagedTransfer = intent === 'resume' && remote.snapshot.config.workMode === 'factory_managed';
      const nextStatus: RunBranchSnapshot['status'] = {
        ...remote.snapshot.status,
        pendingFeedback: clearGuidance ? null : remote.snapshot.status.pendingFeedback,
        ...(intent === 'stop'
          ? { state: 'stopping' as const, resumeState: null }
          : factoryManagedTransfer
            ? {
              state: 'needs_attention' as const,
              attentionCode: 'LOCAL_SESSION_TRANSFERRED',
              attentionNote: null,
              resumeState: RESUMABLE_STATES.has(remoteState)
                ? remoteState
                : remote.snapshot.status.resumeState,
            }
            : {}),
      };

      const deactivatedImplementerPieces = new Set<string>();
      const deactivatedReviewerPieces = new Set<string>();
      if (factoryManagedTransfer) {
        for (const session of remote.snapshot.sessions) {
          if (session.workMode === 'factory_managed' && session.active && session.pieceId !== null) {
            if (session.role === 'implementer') deactivatedImplementerPieces.add(session.pieceId);
            else if (session.role === 'reviewer') deactivatedReviewerPieces.add(session.pieceId);
          }
        }
      }

      const nextSessions = remote.snapshot.config.workMode === 'factory_managed'
        ? remote.snapshot.sessions.map((session) => (
          session.workMode === 'factory_managed' && session.active
            ? { ...session, active: false, updatedAt: isoNow }
            : session
        ))
        : remote.snapshot.sessions;

      const remainingActiveImplementer = new Set(
        nextSessions.filter((s) => s.active && s.role === 'implementer' && s.pieceId !== null).map((s) => s.pieceId!),
      );
      const remainingActiveReviewer = new Set(
        nextSessions.filter((s) => s.active && s.role === 'reviewer' && s.pieceId !== null).map((s) => s.pieceId!),
      );

      const nextPieces = remote.snapshot.pieces.map((piece) => {
        let nextBlocker = piece.blocker;
        let blockerChanged = false;
        if (factoryManagedTransfer && (piece.blocker === null || piece.blocker === 'agent_waiting')) {
          if (piece.state === 'in_review' && (deactivatedReviewerPieces.has(piece.pieceId) || !remainingActiveReviewer.has(piece.pieceId))) {
            nextBlocker = 'reviewer_failed';
            blockerChanged = true;
          } else if (
            (piece.state === 'implementing' || piece.state === 'revising')
            && (deactivatedImplementerPieces.has(piece.pieceId) || !remainingActiveImplementer.has(piece.pieceId))
          ) {
            nextBlocker = 'implementer_failed';
            blockerChanged = true;
          } else if (deactivatedImplementerPieces.has(piece.pieceId)) {
            nextBlocker = 'implementer_failed';
            blockerChanged = true;
          } else if (deactivatedReviewerPieces.has(piece.pieceId)) {
            nextBlocker = 'reviewer_failed';
            blockerChanged = true;
          }
        }
        return {
          ...piece,
          ...(clearGuidance && { retryGuidance: null }),
          ...(blockerChanged && { blocker: nextBlocker, updatedAt: isoNow }),
        };
      });

      const nextActivity: RunBranchSnapshot['activity'] = [
        ...remote.snapshot.activity,
        {
          pieceId: null,
          kind: 'note',
          label: clipUtf16(`Taken over by ${localInstance.deviceLabel} (epoch ${nextEpoch})`, 200),
          occurredAt: isoNow,
        },
      ].slice(-RUN_SNAPSHOT_MAX_ACTIVITY);

      const candidateSnapshot: RunBranchSnapshot = {
        ...remote.snapshot,
        ownership: {
          deviceId: clipUtf16(localInstance.instanceId, 128),
          deviceName: clipUtf16(localInstance.deviceLabel, 64),
          epoch: nextEpoch,
          claimedAt: isoNow,
          lastHeartbeatAt: isoNow,
        },
        snapshotVersion: nextSnapshotVersion,
        updatedAt: isoNow,
        config: {
          ...remote.snapshot.config,
          customInstructions: clearGuidance ? null : remote.snapshot.config.customInstructions,
        },
        status: nextStatus,
        pieces: nextPieces,
        sessions: nextSessions,
        conflictAttempts: clearGuidance
          ? remote.snapshot.conflictAttempts.map((attempt) => ({ ...attempt, guidance: null }))
          : remote.snapshot.conflictAttempts,
        effects: remote.snapshot.effects.map((effect) => (
          effect.state === 'in_flight'
            ? { ...effect, state: 'uncertain' as const, updatedAt: isoNow }
            : effect
        )),
        activity: nextActivity,
      };

      const encoded = encodeTakeoverSnapshot(candidateSnapshot, {
        repositoryId: initial.providerRepoId,
        runId: initial.id,
      });
      const targetBlobSha = createHash('sha1')
        .update(`blob ${encoded.bytes.length}\0`)
        .update(encoded.bytes)
        .digest('hex');
      const savedIntent = store.saveTakeoverIntent({
        runId,
        requesterId: requester.id,
        requestId: input.requestId,
        fingerprint: signed,
        expectedEpoch: input.expectedEpoch,
        targetEpoch: nextEpoch,
        expectedBlobSha: input.expectedBlobSha ?? null,
        targetBlobSha,
        copilotAccountId: input.copilotAccountId,
        connectionGeneration,
        intent,
        clearGuidance,
        factoryManagedTransfer,
      });

      const commitMessage = intent === 'stop'
        ? `Stop run ${initial.id} from ${localInstance.deviceLabel} (epoch ${nextEpoch})`
        : `Take over run ${initial.id} on ${localInstance.deviceLabel} (epoch ${nextEpoch})`;
      let committed: { commitSha: string; blobSha: string };
      try {
        committed = await takeoverPort.commitSnapshot(requester, initial, {
          snapshot: encoded.snapshot,
          bytes: encoded.bytes,
          commitMessage,
          expectedHeadSha: remote.headSha,
        });
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'RUN_STATE_CHANGED') {
          const afterError = await takeoverPort.readRemoteSnapshot(requester, initial).catch(() => null);
          if (
            afterError
            && afterError.snapshot.ownership.deviceId === localInstance.instanceId
            && afterError.snapshot.ownership.epoch === nextEpoch
            && afterError.blobSha === targetBlobSha
          ) {
            reconcilePendingTakeover(takeoverPort, requester, initial, localInstance, afterError, savedIntent);
            return;
          }
          if (afterError) {
            store.deleteTakeoverIntent(runId);
          }
        }
        throw error;
      }

      let applied = false;
      store.atomic(() => {
        if (store.receipt(requester.id, input.requestId, 'takeover', signed)) return;
        takeoverPort.hydrateRemote(requester, initial, remote);
        store.claimTakeover(runId, {
          ownerDeviceId: localInstance.instanceId,
          ownerDeviceName: localInstance.deviceLabel,
          expectedEpoch: input.expectedEpoch,
          ownershipEpoch: nextEpoch,
          snapshotVersion: nextSnapshotVersion,
          copilotAccountId: input.copilotAccountId,
          connectionGeneration,
          remoteBlobSha: committed.blobSha,
          intent,
          clearGuidance,
          factoryManagedTransfer,
        });
        store.recordRequest(requester.id, input.requestId, 'takeover', signed, runId);
        applied = true;
      });

      if (applied) {
        takeoverPort.recordCommitted(initial, {
          commitSha: committed.commitSha,
          blobSha: committed.blobSha,
          stateChanged: intent === 'stop' || factoryManagedTransfer,
        });
      }
    },
  };
}
