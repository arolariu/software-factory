import { createHmac, randomUUID } from 'node:crypto';
import type { ApiDto } from '../../shared/api/schemas.js';
import {
  parseRunBranchSnapshot,
  RUN_SNAPSHOT_MAX_ACTIVITY,
  RUN_SNAPSHOT_MAX_BYTES,
  type RunBranchSnapshot,
} from '../../shared/branch-metadata.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { FactoryInstanceIdentity } from '../management/instance.js';
import type { RunEffects } from '../persistence/run-effects.js';
import type { Receipt, RequestKind, RunStore } from '../persistence/run-store.js';
import type { FileCommitProvenanceReason } from '../repositories/artifact-github.js';
import type { RunCapabilities } from './capabilities.js';
import { neutralizeGitHubText } from './instructions.js';
import {
  isTerminal, isVisualEvidenceSession, pieceActions, runActions, visualEvidencePrefix, visualEvidenceSubjectPrefix,
  type Availability,
} from './states.js';
import { runStates, type PieceRecord, type RunRecord, type RunState } from './types.js';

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
  const serialize = (snap: RunBranchSnapshot) => Buffer.from(`${JSON.stringify(snap, null, 2)}\n`, 'utf8');
  let snapshot = candidate;
  let bytes = serialize(snapshot);
  if (bytes.length > RUN_SNAPSHOT_MAX_BYTES && snapshot.activity.length > 0) {
    let trimmed = [...snapshot.activity];
    while (trimmed.length > 0 && bytes.length > RUN_SNAPSHOT_MAX_BYTES) {
      trimmed = trimmed.slice(Math.max(1, Math.ceil(trimmed.length / 4)));
      snapshot = { ...snapshot, activity: trimmed };
      bytes = serialize(snapshot);
    }
  }
  const verified = parseRunBranchSnapshot(bytes.toString('utf8'), {
    provider: 'github',
    repositoryId: expected.repositoryId,
    runId: expected.runId,
  });
  if (!verified || bytes.length > RUN_SNAPSHOT_MAX_BYTES) {
    throw new ApiFailure('INTERNAL_ERROR');
  }
  return { snapshot: verified, bytes };
}

const nonterminal = runStates.filter((state) => !isTerminal(state));
// A closed piece starts over as a new attempt: its pull request, review rounds and checks no longer apply, and the replacement's
// effects get subjects of their own rather than resuming whatever the previous attempt left uncertain.
const reopened = (piece: PieceRecord) => ({
  prNumber: null, prUrl: null, headSha: null, headRef: null, roundsUsed: 0, openFindings: null, checks: null, checksPassed: null,
  checksTotal: null, checksWaitStartedAt: null, attempts: piece.attempts + 1,
});
const accepted = ({ runId }: Receipt): ApiDto<'runAccepted'> => ({ runId, state: 'planning' });
// An approved plan's pieces are filed as sub-issues, except in a GitHub-managed run, which implements them in its pull request.
const approved = ({ workMode }: RunRecord) => workMode === 'github_managed' ? 'working' : 'filing';
// The engine parks a run once every remaining piece needs the requester. Acting on a piece lets the engine look again, and the
// engine parks the run again if it is still stuck.
const parked = (run: RunRecord) => run.state === 'needs_attention' && run.attentionCode === 'PIECES_BLOCKED';

function ensure(availability: Availability): void {
  if (!availability.available) throw new ApiFailure(availability.reasonCode === 'SESSION_ACTIVE' ? 'PIECE_BUSY' : 'ACTION_UNAVAILABLE');
}

export function createRunCommands(deps: {
  store: RunStore; effects: RunEffects; capabilities: RunCapabilities;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified'; requestKey: Uint8Array;
  instance?: { get(): FactoryInstanceIdentity };
  takeover?: RunTakeoverPort;
  onRunChanged?: (runId: string, change: { urgent: boolean; initial?: boolean; stateChanged?: boolean; versionBumped?: boolean }) => void;
  newId?: () => string; now?: () => number;
}) {
  const { store, effects, capabilities, requestKey, newId = randomUUID, now = Date.now } = deps;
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
    if (applied) deps.onRunChanged?.(runId, { urgent: true, stateChanged, versionBumped });
    return outcome;
  }

  function deactivatePlanner(runId: string): void {
    const planner = store.activeSession(runId, 'planner', null);
    if (planner) store.updateSession(planner.id, { active: false });
  }

  function recheck(run: RunRecord, pieces: readonly PieceRecord[]): void {
    for (const effect of effects.unsettled(run.id)) if (effect.state === 'failed') effects.release(effect.id);
    for (const piece of pieces) if (piece.blocker === 'effect_uncertain') store.updatePiece(run.id, piece.pieceId, { blocker: null });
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
    const attempt = store.addConflictAttempt({
      runId: run.id, trigger: 'owner', guidance: trimmed, mergerModel: run.merger.model,
      expectedBaseSha: stage.expectedBaseSha, expectedHeadSha: stage.expectedHeadSha,
    });
    store.resetConflictStage(run.id, stage.expectedHeadSha, false);
    store.updateConflictStage(run.id, { attempts: 0 });
    store.transition(run.id, ['needs_attention'], 'resolving_conflicts', { attentionCode: null, attentionNote: null });
    store.addActivity(run.id, 'note',
      `Conflict resolution retry ${attempt.attempt} requested${trimmed ? ' with owner guidance' : ''}`);
  }

  function retryVisualEvidence(run: RunRecord): void {
    const pull = run.pull!;
    const unresolved = effects.unsettled(run.id).some(({ subject, state }) =>
      subject.startsWith(visualEvidencePrefix) && (state === 'in_flight' || state === 'uncertain'));
    if (unresolved) throw new ApiFailure('ACTION_UNAVAILABLE');
    const prefix = visualEvidenceSubjectPrefix(pull.number);
    const nextAttempt = effects.countByPrefix(run.id, 'post_comment', prefix) + 1;
    store.addSession({
      runId: run.id, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'auto',
      reasoningEffort: null, sessionId: null, headSha: pull.headSha, pendingTurnId: `${prefix}${nextAttempt}`,
    });
    store.addActivity(run.id, 'note', `Requested Copilot visual-evidence retry ${nextAttempt}`);
  }

  function retryPiece(run: RunRecord, piece: PieceRecord, pieces: readonly PieceRecord[], guidance?: string): void {
    const trimmed = guidance?.trim();
    const retryGuidance = trimmed ? trimmed : null;
    if (retryGuidance !== null) store.addActivity(run.id, 'note', 'Retry requested with additional context', piece.pieceId);
    // A GitHub-managed piece is implemented again in the run's pull request: the pieces phase asks Copilot to implement a pending
    // piece, under its next attempt.
    if (run.workMode === 'github_managed') {
      store.updatePiece(run.id, piece.pieceId, { state: 'pending', blocker: null, retryGuidance });
      return;
    }
    const closed = piece.state === 'closed';
    // A closed pull request stays in the piece's history once the piece starts over on a replacement.
    if (closed && piece.prNumber !== null && piece.prUrl !== null) {
      store.appendClosedPr(run.id, piece.pieceId, { number: piece.prNumber, url: piece.prUrl });
    }
    // Whatever the previous attempt left in flight or uncertain served the closed pull request, so its outcome no longer
    // matters. Left unsettled, it would be looked up on a pull request the piece no longer has, and block the replacement.
    if (closed) {
      for (const effect of effects.unsettled(run.id)) {
        if (effect.pieceId === piece.pieceId && effect.state !== 'failed') effects.abandon(effect.id, 'PROVIDER_ERROR');
      }
    }
    store.updatePiece(run.id, piece.pieceId, { state: 'filed', blocker: null, retryGuidance, ...(closed && reopened(piece)) });
    for (const dependent of pieces) {
      if (dependent.blocker === 'prerequisite_closed' && dependent.dependsOn.includes(piece.pieceId)) {
        store.updatePiece(run.id, dependent.pieceId, { blocker: null });
      }
    }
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
        createdRunId = runId;
        return store.recordRequest(requester.id, input.startRequestId, 'start', signed, runId);
      });
      if (createdRunId !== null) deps.onRunChanged?.(createdRunId, { urgent: true, initial: true, stateChanged: true });
      return accepted(outcome);
    },
    decide(requester: Requester, runId: string, input: ApiDto<'planDecision'>): ApiDto<'operationAccepted'> {
      return command(requester, runId, 'plan_decision', input, (run) => {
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
        store.transition(runId, ['awaiting_approval'], input.decision === 'approve' ? approved(run) : 'rejected');
      });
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
            retryVisualEvidence(run);
            return;
          }
          if (input.action === 'recheck') {
            ensure(actions.recheck);
            recheck(run, pieces);
            return;
          }
          ensure(actions.retryPlanning);
          // A planner waiting for the requester still accepts input, so it goes on; any other planner is replaced.
          if (run.attentionCode === 'PLANNER_WAITING') {
            store.transition(runId, ['needs_attention'], 'planning', { attentionCode: null, attentionNote: null });
            return;
          }
          deactivatePlanner(runId);
          store.transition(runId, ['needs_attention'], 'planning', { attentionCode: null, attentionNote: null, planCorrectionUsed: false });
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
          store.updatePiece(runId, piece.pieceId, { blocker: null });
        } else if (input.action === 'skip_piece') {
          ensure(actions.skipPiece);
          skipPiece(run, piece, pieces);
        } else {
          ensure(actions.retryPiece);
          retryPiece(run, piece, pieces, input.guidance);
        }
        if (parked(run)) store.resume(runId);
      });
    },
    // A stop carries no request ID, so each one is a new request with its own operation.
    stop(requester: Requester, runId: string): ApiDto<'operationAccepted'> {
      const outcome = store.atomic(() => {
        const run = owned(requester, runId);
        if (run.syncMode === 'mirrored') throw new ApiFailure('RUN_MIRRORED');
        if (!store.transition(runId, nonterminal, 'stopping')) throw new ApiFailure('ACTION_UNAVAILABLE');
        store.schedule(runId, now());
        const { operationId } = store.recordRequest(requester.id, `stop:${newId()}`, 'stop', fingerprint('stop', runId, {}), runId);
        return { operationId };
      });
      deps.onRunChanged?.(runId, { urgent: true, stateChanged: true, versionBumped: true });
      return outcome;
    },
    async takeoverPreview(requester: Requester, runId: string): Promise<ApiDto<'takeoverPreview'>> {
      const run = owned(requester, runId);
      if (run.syncMode !== 'mirrored' || isTerminal(run.state) || !deps.takeover) {
        throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      }
      const remote = await deps.takeover.readRemoteSnapshot(requester, run);
      if (!remote) throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      const localInstance = deps.instance?.get();
      const remoteState = remote.snapshot.status.state as RunState;
      if (
        isTerminal(remoteState)
        || (localInstance !== undefined && remote.snapshot.ownership.deviceId === localInstance.instanceId)
      ) {
        throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      }
      const provenance = await deps.takeover.inspectProvenance(requester, run);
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
      const signed = fingerprint('takeover', runId, {
        expectedEpoch: input.expectedEpoch,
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
      const remote = await takeoverPort.readRemoteSnapshot(requester, initial);
      if (!remote) throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      const localInstance = deps.instance.get();
      const remoteState = remote.snapshot.status.state as RunState;
      if (
        isTerminal(remoteState)
        || remote.snapshot.ownership.epoch !== input.expectedEpoch
        || remote.snapshot.ownership.deviceId === localInstance.instanceId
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
        pieces: clearGuidance
          ? remote.snapshot.pieces.map((piece) => ({ ...piece, retryGuidance: null }))
          : remote.snapshot.pieces,
        sessions: remote.snapshot.config.workMode === 'factory_managed'
          ? remote.snapshot.sessions.map((session) => (
            session.workMode === 'factory_managed' && session.active
              ? { ...session, active: false, updatedAt: isoNow }
              : session
          ))
          : remote.snapshot.sessions,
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
      const commitMessage = intent === 'stop'
        ? `Stop run ${initial.id} from ${localInstance.deviceLabel} (epoch ${nextEpoch})`
        : `Take over run ${initial.id} on ${localInstance.deviceLabel} (epoch ${nextEpoch})`;
      const committed = await takeoverPort.commitSnapshot(requester, initial, {
        snapshot: encoded.snapshot,
        bytes: encoded.bytes,
        commitMessage,
        expectedHeadSha: remote.headSha,
      });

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
