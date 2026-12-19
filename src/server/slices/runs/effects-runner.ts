import { ApiFailure } from '../../core/http/problems.js';
import type { RunEffects } from './store/run-effects.js';
import type { RunStore } from './store/store.js';
import { domainOperation, domainSyncOperation, recordEffectOutcome } from '../../core/telemetry/domain.js';
import { isHeldRun } from './checks.js';
import { isCopilotLogin } from './evidence.js';
import { marker } from './instructions/shared-instructions.js';
import type { PhaseContext } from './phase.js';
import {
  RunAccessLost, terminalRunStates, type AccessLostCode, type CopilotReviewObservation, type EffectKind, type EffectRecord,
  type GitHubPort, type RunState,
} from './types.js';

export type EffectResult = { status: 'confirmed'; ref: string } | { status: 'uncertain'; effect: EffectRecord }
  | { status: 'failed'; code: string } | { status: 'deferred'; retryAfter: number };
export interface EffectsRunner {
  // Throws RunStopping, without acting, once the run is stopping or has ended.
  perform(ctx: PhaseContext, input: { pieceId: string | null; kind: EffectKind; subject: string }, act: () => Promise<string>):
    Promise<EffectResult>;
  reconcile(ctx: PhaseContext, effect: EffectRecord): Promise<'confirmed' | 'absent' | 'unknown'>;
  settle(ctx: PhaseContext): Promise<EffectRecord[]>;   // returns uncertain effects whose reconciliation was 'unknown'
  // Concludes an effect whose outcome stayed unknown too long as failed (PROVIDER_ERROR), so nothing waits on it any more.
  abandon(effect: EffectRecord): void;
  // When the effect was confirmed, or null while it isn't. A confirmed effect never changes again.
  confirmedAt(ctx: PhaseContext, kind: EffectKind, subject: string): number | null;
  // Whether the effect may have acted: it is in flight or uncertain, or was confirmed or failed. An effect only reserved never
  // acted: it wasn't begun yet, was deferred, or was released once proven absent.
  attempted(ctx: PhaseContext, kind: EffectKind, subject: string): boolean;
  hasUncertainWrite(runId: string): boolean;
}
type Named = Pick<EffectRecord, 'kind' | 'subject' | 'pieceId'>;

/** A Stop stops new work, even in the middle of a tick: the effect keeps its reservation, and the engine ends the tick quietly. */
export class RunStopping extends Error {
  constructor() {
    super('The run is stopping.');
  }
}

/** An unresolved effect waits this long after its last update before reconciliation looks it up. */
export const reconcileDelayMs = 10_000;
/** An effect proven absent after this many attempts whose outcome went uncertain fails instead of being retried. */
export const maxUncertainAttempts = 3;
/** Maximum wait (`30` minutes) before abandoning a pending native Copilot code review. */
export const copilotReviewWaitMs = 1_800_000;
const haltedStates = new Set<RunState>([...terminalRunStates, 'stopping']);
// A marker search reaches this far back before the effect's reservation, for clock skew between the factory and GitHub.
const markerWindowMs = 300_000;
const refusals = new Set<string>(['ACCESS_DENIED', 'NOT_FOUND', 'INVALID_REQUEST', 'CAPABILITY_UNAVAILABLE']);
const rejectedGrants = new Set<string>(['AUTH_REQUIRED', 'COPILOT_REAUTH_REQUIRED']);
// A read refused like this means the run's grants no longer act for its requester.
const readAccessLosses: Partial<Record<ApiFailure['code'], AccessLostCode>> = {
  AUTH_REQUIRED: 'REAUTH_REQUIRED', COPILOT_REAUTH_REQUIRED: 'REAUTH_REQUIRED', ACCESS_DENIED: 'ACCESS_LOST',
  ACCESS_UNVERIFIED: 'ACCOUNT_CHANGED',
};
// These subjects name the piece they concern. A piece's mentions and assignments carry its pieceId instead.
const pieceSubject = /^(?:issue|sub|dep|findings):([^:]+)/;
const doneLabels: Record<EffectKind, string> = {
  create_session: 'Started a session', resume_session: 'Resumed a session', create_issue: 'Created an issue',
  link_sub_issue: 'Linked a sub-issue', add_dependency: 'Added a dependency', post_comment: 'Posted a comment',
  assign_copilot: 'Assigned Copilot', unassign_copilot: 'Unassigned Copilot', approve_workflow_run: 'Approved a workflow run',
  request_copilot_review: 'Scheduled a Copilot code review',
  mark_ready: 'Marked the pull request ready for review', merge_pull: 'Merged the pull request',
  push_branch: 'Pushed the run branch', create_pull: 'Opened the pull request',
  update_pull_body: 'Updated the pull request description',
};
const actions: Record<EffectKind, string> = {
  create_session: 'create session', resume_session: 'resume session', create_issue: 'create issue',
  link_sub_issue: 'link sub-issue', add_dependency: 'add dependency', post_comment: 'post comment',
  assign_copilot: 'assign Copilot', unassign_copilot: 'unassign Copilot', approve_workflow_run: 'approve workflow run',
  request_copilot_review: 'request a Copilot code review',
  mark_ready: 'mark the pull request ready for review', merge_pull: 'merge the pull request',
  push_branch: 'push the run branch', create_pull: 'open the pull request',
  update_pull_body: 'update the pull request description',
};

// An effect on the whole run has no piece of its own, but its subject may still name the piece it concerns.
const pieceOf = ({ subject, pieceId }: Named) => pieceId ?? pieceSubject.exec(subject)?.[1] ?? null;
const unknownRecord = (): never => { throw new Error('The effect names a record the run does not have.'); };
const known = <T>(value: T | null | undefined): T => value ?? unknownRecord();
const copilotAssigned = async (github: GitHubPort, issueNumber: number) =>
  (await github.issue(issueNumber))?.assigneeLogins.some((login) => isCopilotLogin(login)) === true;

/** Formats a human-readable action description for a ledger effect. */
export function describeEffect(effect: Named): string {
  const piece = pieceOf(effect);
  return piece === null ? actions[effect.kind] : `${actions[effect.kind]} for piece ${piece}`;
}

/** Builds the deterministic idempotency subject for requesting a Copilot PR review. */
export const copilotReviewSubject = (pullNumber: number, headSha: string) =>
  `copilot-review:${pullNumber}:${headSha}`;

/** Formats an activity note describing a refused provider effect. */
export function refusal(effect: Named, code: string): string {
  return `Refused: ${describeEffect(effect)} (${code})`;
}

/** Extracts the `Retry-After` delay in seconds from `failure` (defaulting to `60`). */
export function retryAfterSeconds(failure: ApiFailure): number {
  return failure.retryAfter ?? 60;
}

/** The access loss a refused read means, if any: a rejected token, a lost repository grant, or another Copilot account. */
export function lostAccess(error: unknown): AccessLostCode | null {
  return error instanceof ApiFailure ? readAccessLosses[error.code] ?? null : null;
}

/** The ref of a confirmed effect, or null when the phase ends its tick. A deferred effect reschedules the run. */
export function proceed(ctx: PhaseContext, result: EffectResult): string | null {
  if (result.status === 'deferred') ctx.store.schedule(ctx.run.id, ctx.now() + result.retryAfter * 1_000);
  return result.status === 'confirmed' ? result.ref : null;
}

type IncompleteReview = Extract<CopilotReviewObservation, { status: 'incomplete' }>;

// A completed review can first surface during reconciliation. Preserve the reference without inventing a finding count.
export function recordIncompleteReview(ctx: PhaseContext, pieceId: string, observed: IncompleteReview): void {
  const { run, store } = ctx;
  const round = store.rounds(run.id, pieceId).at(-1);
  if (round?.state !== 'posted' || round.apiReviewHeadSha !== observed.headSha || round.apiReviewFindingCount !== null) return;
  const ref = round.apiReviewProviderRef;
  if (ref && ref !== 'pending' && ref !== observed.providerRef) return;
  store.updateRound(run.id, pieceId, round.attempt, {
    apiReviewStatus: 'completed', apiReviewProviderRef: observed.providerRef,
    apiReviewCompletedAt: round.apiReviewCompletedAt ?? ctx.now(), apiReviewReason: observed.reason,
  });
}

// Return the provider reference (and any evidence hold) or null when proven absent. Anything else throws.
async function lookup(ctx: PhaseContext, effect: EffectRecord): Promise<string | IncompleteReview | null> {
  const { run, store, ports: { github, tasks, sessions } } = ctx;
  const [prefix, first, second] = effect.subject.split(':') as [string, string, string];
  const piece = (pieceId: string) => known(store.pieces(run.id).find((candidate) => candidate.pieceId === pieceId));
  const sessionId = () => known(known(store.sessions(run.id).find(({ id }) => id === first)).sessionId);
  const tag = () => marker(run.id, effect.subject);
  switch (effect.kind) {
    case 'create_session': {
      const id = sessionId();
      return (await tasks.task(id)) === null ? null : id;
    }
    case 'resume_session': {
      if (!sessions) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return (await sessions.readTurn({ sessionId: sessionId(), turnId: second }, ctx.signal)).status === 'missing' ? null : second;
    }
    case 'create_issue': {
      const found = await github.findIssueByMarker(tag(), effect.reservedAt - markerWindowMs, run.requesterLogin);
      return found && `${found.id}#${found.number}`;
    }
    case 'link_sub_issue': {
      const child = known(piece(first).issueId);
      return (await github.subIssueIds(run.parentIssueNumber)).includes(child) ? child : null;
    }
    case 'add_dependency': {
      const prerequisite = known(piece(second).issueId);
      return (await github.blockedByIds(known(piece(first).issueNumber))).includes(prerequisite) ? prerequisite : null;
    }
    case 'post_comment': {
      // A GitHub-managed run posts every comment on its pull request.
      const target = run.pull?.number ?? (prefix === 'comment' ? run.parentIssueNumber : known(piece(first).prNumber));
      return (await github.findCommentByMarker(target, tag(), effect.reservedAt - markerWindowMs))?.id ?? null;
    }
    case 'assign_copilot':
      return await copilotAssigned(github, run.parentIssueNumber) ? 'copilot' : null;
    case 'unassign_copilot':
      return await copilotAssigned(github, run.parentIssueNumber) ? null : 'unassigned';
    case 'approve_workflow_run':
      return (await github.workflowRuns(second)).some((candidate) => candidate.id === first && isHeldRun(candidate)) ? null : first;
    case 'request_copilot_review': {
      const pullNumber = Number(first);
      if (!Number.isSafeInteger(pullNumber) || pullNumber < 1 || prefix !== 'copilot-review' || !second) {
        throw new ApiFailure('PROVIDER_ERROR');
      }
      const observed = await github.observeCopilotReview({ pullNumber, headSha: second, providerRef: effect.providerRef });
      if (observed.status === 'completed' || observed.status === 'pending') return observed.providerRef ?? 'pending';
      if (observed.status === 'incomplete') return observed;
      if (observed.status === 'absent') return null;
      if (observed.status === 'retry') {
        throw new ApiFailure(observed.reason, observed.retryAfter);
      }
      throw new ApiFailure('PROVIDER_ERROR');
    }
    case 'mark_ready':
      return (await github.pull(Number(first)))?.draft === false ? 'ready' : null;
    case 'merge_pull':
      return (await github.pull(Number(first)))?.merged === true ? 'merged' : null;
    case 'push_branch': {
      const parts = effect.subject.split(':');
      const [pushPrefix, branchName, commitSha] = parts;
      if (parts.length !== 3 || pushPrefix !== 'push' || !branchName || !commitSha) {
        throw new ApiFailure('PROVIDER_ERROR');
      }
      const remote = await github.branch(branchName);
      if (remote === null) return null;
      if (remote.sha === commitSha) return commitSha;
      const ancestry = await github.compareAncestry(commitSha, remote.sha);
      if (ancestry === 'ahead' || ancestry === 'identical') return commitSha;
      if (ancestry === 'behind' || ancestry === 'diverged') return null;
      if (typeof github.hasCommit === 'function') {
        const exists = await github.hasCommit(commitSha);
        if (!exists) return null;
      }
      throw new ApiFailure('PROVIDER_ERROR');
    }
    case 'create_pull': {
      const parts = effect.subject.split(':');
      const [pullPrefix, branchName] = parts;
      if (parts.length !== 2 || pullPrefix !== 'pull' || !branchName) {
        throw new ApiFailure('PROVIDER_ERROR');
      }
      const found = await github.findPullByHead({ head: branchName, base: run.defaultBranch });
      return found ? String(found.number) : null;
    }
    case 'update_pull_body': {
      const parts = effect.subject.split(':');
      const [bodyPrefix, rawPullNumber, contentHash] = parts;
      const pullNumber = Number(rawPullNumber);
      if (parts.length !== 3 || bodyPrefix !== 'pull-body' || !Number.isSafeInteger(pullNumber) || pullNumber < 1 || !contentHash) {
        throw new ApiFailure('PROVIDER_ERROR');
      }
      const found = await github.pull(pullNumber);
      return found?.body?.includes(tag()) ? contentHash : null;
    }
  }
}

/**
 * Every external effect is reserved, marked in flight, and confirmed by its provider ref. An effect whose outcome is
 * uncertain is never acted on again until reconciliation proves it present or absent, or it is abandoned as failed.
 */
export function createEffectsRunner(deps: { effects: RunEffects; store: RunStore; now: () => number }): EffectsRunner {
  const { effects, store, now } = deps;
  // A stop or ownership step-down can land while a phase awaits an earlier effect, so the run is read afresh before each provider call.
  const isSteppedDown = (ctx: PhaseContext) => {
    const live = store.run(ctx.run.id);
    return !live || live.syncMode === 'mirrored' || live.ownershipEpoch !== ctx.run.ownershipEpoch;
  };
  const halted = (runId: string) => {
    const live = store.run(runId);
    return !live || haltedStates.has(live.state);
  };

  function confirmed(ctx: PhaseContext, effect: EffectRecord, ref: string) {
    if (isSteppedDown(ctx)) return;
    domainSyncOperation(
      'effect.confirm',
      {
        'run.id': ctx.run.id,
        'effect.kind': effect.kind,
        'effect.state': 'confirmed',
        ...(effect.pieceId !== null ? { 'piece.id': effect.pieceId } : {}),
      },
      () => {
        effects.confirm(effect.id, ref);
        store.addActivity(ctx.run.id, 'effect', doneLabels[effect.kind], pieceOf(effect));
      },
    );
    recordEffectOutcome(effect.kind, 'confirmed');
  }

  // A piece blocked only on uncertain effects is free again once none of its effects is left unresolved.
  function unblock(runId: string, pieceId: string) {
    if (effects.unsettled(runId).some((other) => other.pieceId === pieceId && other.state !== 'failed')) return;
    if (store.pieces(runId).find((piece) => piece.pieceId === pieceId)?.blocker === 'effect_uncertain') {
      store.updatePiece(runId, pieceId, { blocker: null });
    }
  }

  function outcome(effect: EffectRecord, error: unknown): EffectResult {
    const failure = error instanceof ApiFailure ? error : new ApiFailure('PROVIDER_ERROR');
    if (refusals.has(failure.code) || (effect.kind === 'merge_pull' &&
      ['LOCAL_GIT_CHECKED_OUT', 'PULL_HEAD_CHANGED', 'RUN_STATE_CHANGED', 'ACTION_UNAVAILABLE'].includes(failure.code))) {
      effects.fail(effect.id, failure.code);
      recordEffectOutcome(effect.kind, 'failed');
      return { status: 'failed', code: failure.code };
    }
    if (failure.code === 'RATE_LIMITED') {
      effects.defer(effect.id);
      recordEffectOutcome(effect.kind, 'deferred');
      return { status: 'deferred', retryAfter: retryAfterSeconds(failure) };
    }
    if (rejectedGrants.has(failure.code)) {
      effects.defer(effect.id);
      recordEffectOutcome(effect.kind, 'deferred');
      throw new RunAccessLost('REAUTH_REQUIRED');
    }
    // A resume checks the Copilot login before it sends anything; a start may also refuse after creating its session.
    if (failure.code === 'ACCESS_UNVERIFIED' && effect.kind === 'resume_session') {
      effects.defer(effect.id);
      recordEffectOutcome(effect.kind, 'deferred');
      throw new RunAccessLost('ACCOUNT_CHANGED');
    }
    // Aborts, timeouts and lost responses leave the outcome unknown.
    effects.uncertain(effect.id, failure.code);
    recordEffectOutcome(effect.kind, 'uncertain');
    return { status: 'uncertain', effect: effects.find(effect.runId, effect.kind, effect.subject) as EffectRecord };
  }

  // An effect proven absent is released for another attempt, until its uncertain attempts reach the cap: it then fails, as
  // an abandoned effect does, and its phase takes the refused path.
  async function reconcile(ctx: PhaseContext, effect: EffectRecord): Promise<'confirmed' | 'absent' | 'unknown'> {
    if (isSteppedDown(ctx)) throw new RunStopping();
    if (effect.kind === 'request_copilot_review' && now() - effect.reservedAt >= copilotReviewWaitMs) {
      store.atomic(() => {
        if (isSteppedDown(ctx)) throw new RunStopping();
        effects.abandon(effect.id, 'PROVIDER_ERROR');
        if (effect.pieceId !== null) unblock(ctx.run.id, effect.pieceId);
      });
      recordEffectOutcome(effect.kind, 'abandoned');
      return 'absent';
    }
    let ref: Awaited<ReturnType<typeof lookup>>;
    try {
      ref = await lookup(ctx, effect);
    } catch (error) {
      if (isSteppedDown(ctx)) throw new RunStopping();
      // The worker is shutting down, so the lookup proves nothing: the engine ends the tick quietly.
      if (ctx.signal?.aborted) throw error;
      const lost = lostAccess(error);
      if (lost) throw new RunAccessLost(lost);
      if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') {
        if (effect.kind !== 'request_copilot_review') throw error;
        const remaining = Math.max(0, Math.ceil(
          (effect.reservedAt + copilotReviewWaitMs - now()) / 1_000,
        ));
        throw new ApiFailure('RATE_LIMITED', Math.min(retryAfterSeconds(error), remaining));
      }
      return 'unknown';
    }
    let abandoned = false;
    store.atomic(() => {
      if (isSteppedDown(ctx)) throw new RunStopping();
      if (ref !== null) {
        if (typeof ref !== 'string' && effect.pieceId !== null) recordIncompleteReview(ctx, effect.pieceId, ref);
        confirmed(ctx, effect, typeof ref === 'string' ? ref : ref.providerRef);
      } else if (effect.attempts >= maxUncertainAttempts) {
        effects.abandon(effect.id, 'PROVIDER_ERROR');
        abandoned = true;
      } else effects.release(effect.id);
      if (effect.pieceId !== null) unblock(ctx.run.id, effect.pieceId);
    });
    if (abandoned) recordEffectOutcome(effect.kind, 'abandoned');
    return ref === null ? 'absent' : 'confirmed';
  }

  return {
    async perform(ctx, input, act) {
      if (isSteppedDown(ctx) || ctx.signal?.aborted) throw new RunStopping();
      const baseAttrs = {
        'run.id': ctx.run.id,
        'effect.kind': input.kind,
        ...(input.pieceId !== null ? { 'piece.id': input.pieceId } : {}),
      };
      const effect = domainSyncOperation(
        'effect.reserve',
        baseAttrs,
        () => effects.reserve({ ...input, runId: ctx.run.id, generation: ctx.run.connectionGeneration }),
      );
      if (effect.state === 'confirmed') return { status: 'confirmed', ref: effect.providerRef as string };
      if (effect.state === 'failed') return { status: 'failed', code: effect.problemCode as string };
      if (effect.state === 'reserved' && (halted(ctx.run.id) || isSteppedDown(ctx) || ctx.signal?.aborted)) {
        throw new RunStopping();
      }
      const begun = effect.state === 'reserved' ? effects.begin(effect.id) : undefined;
      if (!begun) return { status: 'uncertain', effect };
      if (isSteppedDown(ctx) || ctx.signal?.aborted) {
        effects.defer(begun.id);
        throw new RunStopping();
      }
      return domainOperation(
        'effect.perform',
        baseAttrs,
        async () => {
          let ref: string;
          try {
            ref = await act();
          } catch (error) {
            if (isSteppedDown(ctx)) throw new RunStopping();
            return outcome(begun, error);
          }
          confirmed(ctx, begun, ref);
          return { status: 'confirmed' as const, ref };
        },
        (result) => (result.status === 'uncertain' ? 'uncertain' : result.status === 'failed'),
        false,
      );
    },
    reconcile,
    async settle(ctx) {
      const unknown: EffectRecord[] = [];
      for (const effect of effects.unsettled(ctx.run.id)) {
        if (isSteppedDown(ctx)) throw new RunStopping();
        if (effect.state === 'failed' || now() - effect.updatedAt < reconcileDelayMs) continue;
        if (await reconcile(ctx, effect) === 'unknown') {
          recordEffectOutcome(effect.kind, 'needs_recovery');
          unknown.push(effect);
        }
      }
      return unknown;
    },
    abandon(effect) {
      effects.abandon(effect.id, 'PROVIDER_ERROR');
      recordEffectOutcome(effect.kind, 'abandoned');
    },
    confirmedAt(ctx, kind, subject) {
      const effect = effects.find(ctx.run.id, kind, subject);
      return effect?.state === 'confirmed' ? effect.updatedAt : null;
    },
    attempted(ctx, kind, subject) {
      const state = effects.find(ctx.run.id, kind, subject)?.state;
      return state !== undefined && state !== 'reserved';
    },
    hasUncertainWrite(runId) {
      return effects.unsettled(runId).some(({ state }) => state === 'in_flight' || state === 'uncertain');
    },
  };
}
