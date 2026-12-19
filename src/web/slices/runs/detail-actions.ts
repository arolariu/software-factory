import { PortalReadError } from '../../shell/http/client.js';
import { trackAction } from '../../shell/telemetry/actions.js';
import {
  answerRunQuestion,
  decidePlan,
  mergeRun,
  refreshRun,
  runAction,
  stopRemoteRun,
  stopRun,
} from './api.js';
import { isRunTerminal, type RunDetail } from './control-room-client.js';
import { mergeReasonText, reasonText } from './labels.js';
import type { Piece } from './model.js';
import type { CollisionGuard } from './stop-review.js';
import type { MergeRunDto } from '../../../shared/slices/runs/schemas.js';
import { RUN_GUIDANCE_MAX_LENGTH } from '../../../shared/slices/runs/constants.js';

const RUN_COMMAND_NOTICE = {
  retry_planning: 'Retrying planning.',
  recheck: 'Rechecking GitHub status.',
  retry_visual_evidence: 'Requesting Copilot to add visual evidence.',
} as const;

export class RunReviewError extends DOMException {
  constructor(message: string) { super(message, 'AbortError'); }
}

type Target =
  | { action: 'approve' | 'reject' | 'requestChanges'; revision: number }
  | { action: 'retryPlanning' | 'recheck' | 'retryVisualEvidence'; itemId: string }
  | { action: 'retryPiece' | 'retryReview' | 'skipPiece'; pieceId: string }
  | { action: 'stop' };

// Compare the reviewed subject, not the object replaced by a successful poll.
function targetKey(detail: RunDetail, target: Target) {
  const { run, meta, pendingItems, plan } = detail;
  const owner = detail.ownership ?? run.ownership;
  if (owner?.syncMode === 'mirrored' || isRunTerminal(run.state) || run.state === 'stopping') return;
  const key = [run.runId, run.workItemKey, run.workMode, meta?.connectionId, meta?.repoId, owner?.deviceId, owner?.epoch,
    owner?.syncMode, detail.pull?.number];
  if ('pieceId' in target) {
    const piece = detail.pieces.find(({ id }) => id === target.pieceId);
    if (!piece?.actions[target.action]?.available) return;
    const type = target.action === 'retryReview' ? 'retry_review' : 'retry_piece';
    const item = pendingItems?.find((entry) => entry.pieceId === piece.id && entry.type === type);
    key.push(plan?.revision, piece.id, piece.ordinal, piece.round, piece.state, piece.blocker, piece.pr?.headSha, item?.id, item?.since);
  } else {
    if (!detail.actions[target.action]?.available) return;
    if ('revision' in target) {
      if (plan?.revision !== target.revision || !pendingItems?.some((item) => item.type === 'plan_approval')) return;
      key.push(plan.revision, plan.documents?.headSha);
    } else if ('itemId' in target) {
      const item = pendingItems?.find(({ id }) => id === target.itemId);
      if (!item || item.type !== (target.action === 'retryPlanning' ? 'retry_planning' : 'recheck')) return;
      key.push(item.id, item.since, item.pieceId, detail.attention?.code, plan?.revision);
    }
  }
  return JSON.stringify(key);
}

export function sameRunTarget(before: RunDetail, after: RunDetail, target: Target) {
  const key = targetKey(before, target);
  return key !== undefined && key === targetKey(after, target);
}

/** Mutable conflict-retry idempotency tracker across uncertain network failures. */
export interface ConflictRetryPending {
  requestId: string;
  guidance: string;
  uncertain: boolean;
}

/** Reactive bridge hooks supplied by `RunDetailPage.svelte` to {@link createRunDetailActions}. */
export interface RunDetailActionsHost {
  readonly runId: string;
  readonly signal: AbortSignal;
  getCurrentDetail(): RunDetail | null;
  getCurrentAccess(): object | undefined;
  getBinding(detail: RunDetail): object;
  getFeedback(): string;
  clearFeedback(): void;
  getRetryPlanningGuidance(): string;
  clearRetryPlanningGuidance(): void;
  getRetryVisualGuidance(): string;
  clearRetryVisualGuidance(): void;
  getPieceGuidance(pieceId: string): string;
  clearPieceGuidance(pieceId: string): void;
  getReviewGuidance(pieceId: string): string;
  clearReviewGuidance(pieceId: string): void;
  clearQuestionAnswer(questionId: string): void;
  getConflictPending(): ConflictRetryPending | null;
  setConflictPending(next: ConflictRetryPending | null): void;
  setConflictSnapshot(snapshot: RunDetail | null): void;
  getConfirmMerge(): Omit<MergeRunDto, 'requestId'>;
  send<T>(
    work: () => Promise<T>,
    okMessage: string | ((result: T) => string),
    describeError?: (code: string) => string,
  ): Promise<void>;
}

/**
 * Builds OpenTelemetry-instrumented command handlers for `RunDetailPage`, preserving
 * `StackContextManager` parent span propagation (`(ctx) => ...`) across every `await`.
 */
export function createRunDetailActions(host: RunDetailActionsHost) {
  const { runId } = host;

  function guard(target: Target) {
    const before = host.getCurrentDetail(), access = host.getCurrentAccess();
    const binding = before && host.getBinding(before);
    const check = () => {
      const current = host.getCurrentDetail();
      if (host.signal.aborted || !before || !current || current.run.runId !== runId || !access ||
          access !== host.getCurrentAccess() || binding !== host.getBinding(current) || !sameRunTarget(before, current, target)) {
        throw new RunReviewError('The action was not sent. Refresh and review the current run and access.');
      }
    };
    check();
    return check;
  }

  function approvePlan(revision: number): void {
    void host.send(
      () =>
        trackAction(
          'ui.action.run.plan_decision',
          { 'ui.component': 'RunDetailPage', 'run.id': runId, 'operation.name': 'approve' },
          (ctx) =>
            decidePlan(
              runId,
              { requestId: crypto.randomUUID(), revision, decision: 'approve' },
              host.signal,
              ctx,
              guard({ action: 'approve', revision }),
            ),
        ),
      'Plan approved. Software Factory will start piece 1.',
    );
  }

  function rejectPlan(revision: number): void {
    void host.send(
      () =>
        trackAction(
          'ui.action.run.plan_decision',
          { 'ui.component': 'RunDetailPage', 'run.id': runId, 'operation.name': 'reject' },
          (ctx) =>
            decidePlan(
              runId,
              { requestId: crypto.randomUUID(), revision, decision: 'reject' },
              host.signal,
              ctx,
              guard({ action: 'reject', revision }),
            ),
        ),
      'Plan rejected. The pull request was left untouched.',
    );
  }

  function submitChanges(event: SubmitEvent, revision: number): void {
    event.preventDefault();
    const trimmed = host.getFeedback().trim();
    if (!trimmed) return;
    void host.send(
      () =>
        trackAction(
          'ui.action.run.plan_decision',
          { 'ui.component': 'RunDetailPage', 'run.id': runId, 'operation.name': 'request_changes' },
          (ctx) =>
            decidePlan(
              runId,
              {
                requestId: crypto.randomUUID(),
                revision,
                decision: 'request_changes',
                feedback: trimmed,
              },
              host.signal,
              ctx,
              guard({ action: 'requestChanges', revision }),
            ),
        ),
      () => {
        host.clearFeedback();
        return 'Changes requested. Copilot will revise the plan in the pull request.';
      },
    );
  }

  function runCommand(action: keyof typeof RUN_COMMAND_NOTICE, itemId: string, rawGuidance?: string): void {
    const attrs = { 'ui.component': 'RunDetailPage', 'run.id': runId, 'operation.name': action };
    if (action === 'retry_planning' || action === 'retry_visual_evidence') {
      const fallback =
        action === 'retry_planning'
          ? host.getRetryPlanningGuidance()
          : host.getRetryVisualGuidance();
      const guidance = (rawGuidance ?? fallback).trim();
      const body = guidance
        ? { requestId: crypto.randomUUID(), action, guidance }
        : { requestId: crypto.randomUUID(), action };
      void host.send(
        () =>
          trackAction('ui.action.run.action', attrs, (ctx) =>
            runAction(runId, body, host.signal, ctx, guard({
              action: action === 'retry_planning' ? 'retryPlanning' : 'retryVisualEvidence', itemId,
            })),
          ),
        () => {
          if (action === 'retry_planning') host.clearRetryPlanningGuidance();
          else host.clearRetryVisualGuidance();
          return guidance
            ? action === 'retry_planning'
              ? 'Retrying planning with your guidance.'
              : 'Requesting Copilot to add visual evidence with your guidance.'
            : RUN_COMMAND_NOTICE[action];
        },
      );
      return;
    }
    void host.send(
      () =>
        trackAction('ui.action.run.action', attrs, (ctx) =>
          runAction(runId, { requestId: crypto.randomUUID(), action }, host.signal, ctx, guard({ action: 'recheck', itemId })),
        ),
      host.getCurrentDetail()?.localGit ? 'Rechecking local run.' : RUN_COMMAND_NOTICE[action],
    );
  }

  function retryConflicts(guidance: string, accepted: () => void): void {
    const request = host.getConflictPending() ?? {
      requestId: crypto.randomUUID(),
      guidance,
      uncertain: false,
    };
    host.setConflictPending(request);
    void host.send(
      () =>
        trackAction(
          'ui.action.run.conflict_recovery',
          { 'ui.component': 'RunDetailPage', 'run.id': runId },
          async (ctx) => {
            try {
              return await runAction(
                runId,
                {
                  requestId: request.requestId,
                  action: 'retry_conflicts',
                  ...(request.guidance ? { guidance: request.guidance } : {}),
                },
                host.signal,
                ctx,
                () => {
                  const current = host.getCurrentDetail();
                  if (host.signal.aborted || !current || current.run.runId !== runId || host.getConflictPending()?.requestId !== request.requestId ||
                      (current.ownership ?? current.run.ownership)?.syncMode === 'mirrored' ||
                      (!request.uncertain && (!current.actions.retryConflicts?.available || current.run.state !== 'needs_attention' ||
                        !current.attention?.code.startsWith('CONFLICT_') || !current.pull))) {
                    throw new RunReviewError('The conflict attempt or access changed. Instructions were not sent. Review the current run.');
                  }
                },
              );
            } catch (error) {
              if (host.getConflictPending()?.requestId !== request.requestId) throw error;
              if (error instanceof RunReviewError) {
                if (!request.uncertain) host.setConflictPending(null);
                throw error;
              }
              if (
                !request.uncertain &&
                error instanceof PortalReadError &&
                error.status >= 400 &&
                error.status < 500 &&
                error.status !== 408 &&
                error.status !== 429
              ) {
                host.setConflictPending(null);
              } else {
                host.setConflictPending({ ...request, uncertain: true });
              }
              throw error;
            }
          },
        ),
      () => {
        if (host.getConflictPending()?.requestId !== request.requestId) return 'The conflict attempt changed. Review the current run.';
        host.setConflictPending(null);
        host.setConflictSnapshot(host.getCurrentDetail());
        accepted();
        return 'Re-launching conflict resolution.';
      },
    );
  }

  function pieceCommand(
    action: 'retry_piece' | 'retry_review' | 'skip_piece',
    piece: Piece,
    rawGuidance?: string,
  ): void {
    const attrs = {
      'ui.component': 'RunDetailPage',
      'run.id': runId,
      'piece.id': piece.id,
      'operation.name': action,
    };
    if (action === 'retry_piece') {
      const guidance = (rawGuidance ?? host.getPieceGuidance(piece.id)).trim();
      const body = guidance
        ? { requestId: crypto.randomUUID(), action, pieceId: piece.id, guidance }
        : { requestId: crypto.randomUUID(), action, pieceId: piece.id };
      void host.send(
        () =>
          trackAction('ui.action.run.action', attrs, (ctx) =>
            runAction(runId, body, host.signal, ctx, guard({ action: 'retryPiece', pieceId: piece.id })),
          ),
        () => {
          host.clearPieceGuidance(piece.id);
          return guidance
            ? `Retrying piece ${piece.ordinal} with your guidance.`
            : `Retrying piece ${piece.ordinal}.`;
        },
      );
      return;
    }
    if (action === 'skip_piece') {
      void host.send(
        () =>
          trackAction('ui.action.run.action', attrs, (ctx) =>
            runAction(
              runId,
              { requestId: crypto.randomUUID(), action, pieceId: piece.id },
              host.signal,
              ctx,
              guard({ action: 'skipPiece', pieceId: piece.id }),
            ),
          ),
        () => {
          host.clearPieceGuidance(piece.id);
          host.clearReviewGuidance(piece.id);
          return `Skipped piece ${piece.ordinal}. Software Factory will move the run forward.`;
        },
      );
      return;
    }
    const guidance = (rawGuidance ?? host.getReviewGuidance(piece.id)).trim();
    const body = guidance
      ? { requestId: crypto.randomUUID(), action, pieceId: piece.id, guidance }
      : { requestId: crypto.randomUUID(), action, pieceId: piece.id };
    void host.send(
      () =>
        trackAction('ui.action.run.action', attrs, (ctx) =>
          runAction(runId, body, host.signal, ctx, guard({ action: 'retryReview', pieceId: piece.id })),
        ),
      () => {
        host.clearReviewGuidance(piece.id);
        return guidance
          ? `Retrying review of piece ${piece.ordinal} with your guidance.`
          : `Retrying review of piece ${piece.ordinal}.`;
      },
    );
  }

  function confirmStop(): void {
    void host.send(
      () =>
        trackAction(
          'ui.action.run.stop',
          { 'ui.component': 'RunDetailPage', 'run.id': runId },
          (ctx) => stopRun(runId, host.signal, ctx, guard({ action: 'stop' })),
        ),
      'Stopping the run.',
    );
  }

  let answering = false;
  function submitQuestionAnswer(questionId: string, rawAnswer: string): void {
    const trimmed = rawAnswer.trim();
    const current = () => {
      const detail = host.getCurrentDetail();
      if (host.signal.aborted || detail?.run.runId !== runId || (detail.ownership ?? detail.run.ownership)?.syncMode === 'mirrored') return;
      return detail.byocQuestions?.find((q) => q.id === questionId && q.state === 'open');
    };
    const question = current();
    if (answering || !question || !trimmed || rawAnswer.length > RUN_GUIDANCE_MAX_LENGTH) return;
    answering = true;
    void host.send(
      () =>
        trackAction(
          'ui.action.run.answer_question',
          { 'ui.component': 'RunDetailPage', 'run.id': runId, 'question.id': questionId },
          (ctx) => answerRunQuestion(runId, questionId, trimmed, host.signal, ctx, () => {
            const latest = current();
            if (!latest || latest.leaseId !== question.leaseId || latest.sessionRowId !== question.sessionRowId) {
              throw new DOMException('Question changed', 'AbortError');
            }
          }),
        ),
      () => {
        host.clearQuestionAnswer(questionId);
        return 'Answer sent to BYOC runner.';
      },
    ).finally(() => { answering = false; });
  }

  function stopCollisionLocal(localRunId: string, beforeDispatch: CollisionGuard) {
    return host.send(
      () =>
        trackAction(
          'ui.action.run.stop',
          {
            'ui.component': 'RunDetailPage',
            'run.id': localRunId,
            'operation.name': 'stop_local',
          },
          (ctx) => stopRun(localRunId, host.signal, ctx, beforeDispatch),
        ),
      'Stopping local run.',
    );
  }

  function stopCollisionRemote(remoteRunId: string, beforeDispatch: CollisionGuard) {
    return host.send(
      () =>
        trackAction(
          'ui.action.run.stop',
          {
            'ui.component': 'RunDetailPage',
            'run.id': remoteRunId,
            'operation.name': 'stop_remote',
          },
          (ctx) => stopRemoteRun(remoteRunId, host.signal, ctx, beforeDispatch),
        ),
      'Stopping remote run.',
    );
  }

  function checkGitHubNow(): void {
    void host.send(
      () =>
        trackAction(
          'ui.action.run.refresh',
          { 'ui.component': 'RunDetailPage', 'run.id': runId },
          (ctx) => refreshRun(runId, host.signal, ctx),
        ),
      host.getCurrentDetail()?.localGit ? 'Refreshed local run.' : 'Checked GitHub status.',
    );
  }

  function confirmMerge(beforeDispatch: () => void): void {
    const input = host.getConfirmMerge();
    void host.send(
      () =>
        trackAction(
          'ui.action.run.merge',
          { 'ui.component': 'RunDetailPage', 'run.id': runId, 'operation.name': input.method },
          (ctx) =>
            mergeRun(
              runId,
              { requestId: crypto.randomUUID(), ...input },
              host.signal,
              ctx,
              beforeDispatch,
            ),
        ),
      (detail) =>
        detail.run.state === 'completed'
          ? 'Pull request merged.'
          : input.expectedBaseSha
            ? 'The merge is unconfirmed. Recheck the local target before retrying.'
            : 'Merge outcome could not be confirmed yet. Use Recheck to verify on GitHub.',
      mergeReasonText,
      );
  }

  return {
    approvePlan,
    rejectPlan,
    submitChanges,
    runCommand,
    retryConflicts,
    pieceCommand,
    confirmStop,
    submitQuestionAnswer,
    stopCollisionLocal,
    stopCollisionRemote,
    checkGitHubNow,
    confirmMerge,
    describeDefaultError: reasonText,
  };
}
