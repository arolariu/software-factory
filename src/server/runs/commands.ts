import { createHmac, randomUUID } from 'node:crypto';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { RunEffects } from '../persistence/run-effects.js';
import type { Receipt, RequestKind, RunStore } from '../persistence/run-store.js';
import type { RunCapabilities } from './capabilities.js';
import {
  isTerminal, isVisualEvidenceSession, pieceActions, runActions, visualEvidencePrefix, visualEvidenceSubjectPrefix,
  type Availability,
} from './states.js';
import { runStates, type PieceRecord, type RunRecord } from './types.js';

type AdditionalPassAction = Extract<ApiDto<'runAction'>, { action: 'additional_pass' }>;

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
  newId?: () => string; now?: () => number;
}) {
  const { store, effects, capabilities, requestKey, newId = randomUUID, now = Date.now } = deps;
  const fingerprint = (kind: RequestKind, target: string, input: unknown) => {
    if (kind === 'action' && typeof input === 'object' && input !== null &&
      'action' in input && input.action === 'additional_pass') {
      const { action, requestId, prompt, expectedHeadSha } = input as AdditionalPassAction;
      input = { action, requestId, prompt, expectedHeadSha };
    }
    return createHmac('sha256', requestKey).update(JSON.stringify([kind, target, input])).digest('hex');
  };

  // A run is visible only to its requester, and only while their access to its connection isn't denied.
  function owned(requester: Requester, runId: string): RunRecord {
    const run = store.run(runId);
    if (!run || run.requesterId !== requester.id || deps.access(run.connectionId, requester) === 'denied') {
      throw new ApiFailure('NOT_FOUND');
    }
    return run;
  }

  function passReceipt(requester: Requester, runId: string, input: AdditionalPassAction) {
    owned(requester, runId);
    const receipt = store.receipt(requester.id, input.requestId, 'action', fingerprint('action', runId, input));
    return receipt && { operationId: receipt.operationId };
  }

  function checkPass(requester: Requester, run: RunRecord, input: AdditionalPassAction) {
    if (typeof input.prompt !== 'string' || !input.prompt.trim() || Array.from(input.prompt).length > 4000 ||
      input.prompt.includes('\0') || typeof input.expectedHeadSha !== 'string' || !input.expectedHeadSha ||
      Array.from(input.expectedHeadSha).length > 200 || input.expectedHeadSha.includes('\0') ||
      typeof input.requestId !== 'string' || !input.requestId || Array.from(input.requestId).length > 200 ||
      input.requestId.includes('\0')) throw new ApiFailure('INVALID_REQUEST');
    const mergeActive = effects.unsettled(run.id).some(({ kind, state }) =>
      (kind === 'mark_ready' || kind === 'merge_pull') && (state === 'in_flight' || state === 'uncertain'));
    const actions = runActions({
      run, revisions: store.revisions(run.id), pieces: store.pieces(run.id),
      additionalPassActive: store.activeAdditionalPass(run.id) !== undefined,
      mergeActive,
    });
    ensure(actions.additionalPass);
    if (!capabilities.offered(requester, run.connectionId, run.workMode)) throw new ApiFailure('ACTION_UNAVAILABLE');
    if (run.pull?.headSha !== input.expectedHeadSha) throw new ApiFailure('PULL_HEAD_CHANGED');
  }

  // Replays the request's receipt, or applies it, schedules the run now and records a receipt, all in one transaction.
  function command(requester: Requester, runId: string, kind: 'plan_decision' | 'action', input: { requestId: string },
    apply: (run: RunRecord) => void): ApiDto<'operationAccepted'> {
    return store.atomic(() => {
      const run = owned(requester, runId);
      const signed = fingerprint(kind, runId, input);
      const receipt = store.receipt(requester.id, input.requestId, kind, signed);
      if (receipt) return { operationId: receipt.operationId };
      apply(run);
      store.schedule(runId, now());
      return { operationId: store.recordRequest(requester.id, input.requestId, kind, signed, runId).operationId };
    });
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
    prepareAdditionalPass(requester: Requester, runId: string, input: AdditionalPassAction) {
      return store.atomic(() => {
        const receipt = passReceipt(requester, runId, input);
        if (receipt) return { receipt };
        const run = owned(requester, runId);
        checkPass(requester, run, input);
        return { run };
      });
    },
    admitAdditionalPass(requester: Requester, runId: string, input: AdditionalPassAction, pullNumber: number) {
      return command(requester, runId, 'action', input, (run) => {
        checkPass(requester, run, input);
        if (run.pull?.number !== pullNumber) throw new ApiFailure('ACTION_UNAVAILABLE');
        store.addAdditionalPass({
          runId, requestId: input.requestId, prompt: input.prompt, pullNumber, expectedHeadSha: input.expectedHeadSha,
        });
      });
    },
    async start(requester: Requester, connectionId: string, input: ApiDto<'startRun'>): Promise<ApiDto<'runAccepted'>> {
      const signed = fingerprint('start', connectionId, input);
      const receipt = store.receipt(requester.id, input.startRequestId, 'start', signed);
      if (receipt) return accepted(receipt);
      const run = await capabilities.admit(requester, connectionId, input);
      // A duplicate of this request may have been admitted meanwhile; it then holds the receipt.
      return accepted(store.atomic(() => store.receipt(requester.id, input.startRequestId, 'start', signed) ??
        store.recordRequest(requester.id, input.startRequestId, 'start', signed, store.createRun(run))));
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
        const feedback = input.decision === 'request_changes' ? input.feedback : null;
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
      if (input.action === 'additional_pass') throw new ApiFailure('ACTION_UNAVAILABLE');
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
      return store.atomic(() => {
        owned(requester, runId);
        if (!store.transition(runId, nonterminal, 'stopping')) throw new ApiFailure('ACTION_UNAVAILABLE');
        store.schedule(runId, now());
        const { operationId } = store.recordRequest(requester.id, `stop:${newId()}`, 'stop', fingerprint('stop', runId, {}), runId);
        return { operationId };
      });
    },
  };
}
