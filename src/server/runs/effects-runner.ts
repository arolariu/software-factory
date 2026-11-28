import { ApiFailure } from '../http/problems.js';
import type { RunEffects } from '../persistence/run-effects.js';
import type { RunStore } from '../persistence/run-store.js';
import { isHeldRun } from './checks.js';
import { isCopilotLogin } from './evidence.js';
import { marker } from './instructions.js';
import type { PhaseContext } from './phase.js';
import { RunAccessLost, type EffectKind, type EffectRecord, type GitHubPort } from './types.js';

export type EffectResult = { status: 'confirmed'; ref: string } | { status: 'uncertain'; effect: EffectRecord }
  | { status: 'failed'; code: string } | { status: 'deferred'; retryAfter: number };
export interface EffectsRunner {
  perform(ctx: PhaseContext, input: { pieceId: string | null; kind: EffectKind; subject: string }, act: () => Promise<string>):
    Promise<EffectResult>;
  reconcile(ctx: PhaseContext, effect: EffectRecord): Promise<'confirmed' | 'absent' | 'unknown'>;
  settle(ctx: PhaseContext): Promise<EffectRecord[]>;   // returns uncertain effects whose reconciliation was 'unknown'
}
type Named = Pick<EffectRecord, 'kind' | 'subject' | 'pieceId'>;

const reconcileAfterMs = 10_000;
const markerWindowMs = 300_000;
const refusals = new Set<string>(['ACCESS_DENIED', 'NOT_FOUND', 'INVALID_REQUEST', 'CAPABILITY_UNAVAILABLE']);
const rejectedGrants = new Set<string>(['AUTH_REQUIRED', 'COPILOT_REAUTH_REQUIRED']);
const pieceSubject = /^(?:issue|sub|dep|findings|mention|assign|unassign):([^:]+)/;
const doneLabels: Record<EffectKind, string> = {
  create_session: 'Started a session', resume_session: 'Resumed a session', create_issue: 'Created an issue',
  link_sub_issue: 'Linked a sub-issue', add_dependency: 'Added a dependency', post_comment: 'Posted a comment',
  assign_copilot: 'Assigned Copilot', unassign_copilot: 'Unassigned Copilot', approve_workflow_run: 'Approved a workflow run',
};
const actions: Record<EffectKind, string> = {
  create_session: 'create session', resume_session: 'resume session', create_issue: 'create issue',
  link_sub_issue: 'link sub-issue', add_dependency: 'add dependency', post_comment: 'post comment',
  assign_copilot: 'assign Copilot', unassign_copilot: 'unassign Copilot', approve_workflow_run: 'approve workflow run',
};

// An effect on the whole run has no piece of its own, but its subject may still name the piece it concerns.
const pieceOf = ({ subject, pieceId }: Named) => pieceId ?? pieceSubject.exec(subject)?.[1] ?? null;
const unknownRecord = (): never => { throw new Error('The effect names a record the run does not have.'); };
const known = <T>(value: T | null | undefined): T => value ?? unknownRecord();
const copilotAssigned = async (github: GitHubPort, issueNumber: number) =>
  (await github.issue(issueNumber))?.assigneeLogins.some((login) => isCopilotLogin(login)) === true;

export function describeEffect(effect: Named): string {
  const piece = pieceOf(effect);
  return piece === null ? actions[effect.kind] : `${actions[effect.kind]} for piece ${piece}`;
}

export function refusal(effect: Named, code: string): string {
  return `Refused: ${describeEffect(effect)} (${code})`;
}

export function retryAfterSeconds(failure: ApiFailure): number {
  return failure.retryAfter ?? 60;
}

// The ref of a confirmed effect, or null when the phase ends its tick. A deferred effect reschedules the run.
export function proceed(ctx: PhaseContext, result: EffectResult): string | null {
  if (result.status === 'deferred') ctx.store.schedule(ctx.run.id, ctx.now() + result.retryAfter * 1_000);
  return result.status === 'confirmed' ? result.ref : null;
}

// Looks the effect up on the provider: its ref when present, null when proven absent. Anything else throws.
async function lookup(ctx: PhaseContext, effect: EffectRecord): Promise<string | null> {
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
    case 'resume_session':
      return (await sessions.readTurn({ sessionId: sessionId(), turnId: second }, ctx.signal)).status === 'missing' ? null : second;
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
      const target = prefix === 'comment' ? run.parentIssueNumber : known(piece(first).prNumber);
      return (await github.findCommentByMarker(target, tag()))?.id ?? null;
    }
    case 'assign_copilot':
      return await copilotAssigned(github, known(piece(first).issueNumber)) ? 'copilot' : null;
    case 'unassign_copilot':
      return await copilotAssigned(github, known(piece(first).issueNumber)) ? null : 'unassigned';
    case 'approve_workflow_run':
      return (await github.workflowRuns(second)).some((candidate) => candidate.id === first && isHeldRun(candidate)) ? null : first;
  }
}

// Every external effect is reserved, marked in flight, and confirmed by its provider ref. An effect whose outcome is
// uncertain is never acted on again until reconciliation proves it present or absent.
export function createEffectsRunner(deps: { effects: RunEffects; store: RunStore; now: () => number }): EffectsRunner {
  const { effects, store, now } = deps;

  function confirmed(ctx: PhaseContext, effect: EffectRecord, ref: string) {
    effects.confirm(effect.id, ref);
    store.addActivity(ctx.run.id, 'effect', doneLabels[effect.kind], pieceOf(effect));
  }

  function outcome(effect: EffectRecord, error: unknown): EffectResult {
    const failure = error instanceof ApiFailure ? error : new ApiFailure('PROVIDER_ERROR');
    if (refusals.has(failure.code)) {
      effects.fail(effect.id, failure.code);
      return { status: 'failed', code: failure.code };
    }
    if (failure.code === 'RATE_LIMITED') {
      effects.release(effect.id);
      return { status: 'deferred', retryAfter: retryAfterSeconds(failure) };
    }
    if (rejectedGrants.has(failure.code)) {
      effects.release(effect.id);
      throw new RunAccessLost('REAUTH_REQUIRED');
    }
    // Aborts, timeouts and lost responses leave the outcome unknown.
    effects.uncertain(effect.id, failure.code);
    return { status: 'uncertain', effect: effects.find(effect.runId, effect.kind, effect.subject) as EffectRecord };
  }

  async function reconcile(ctx: PhaseContext, effect: EffectRecord): Promise<'confirmed' | 'absent' | 'unknown'> {
    let ref: string | null;
    try {
      ref = await lookup(ctx, effect);
    } catch (error) {
      if (error instanceof ApiFailure && rejectedGrants.has(error.code)) throw new RunAccessLost('REAUTH_REQUIRED');
      if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') throw error;
      return 'unknown';
    }
    if (ref === null) {
      effects.release(effect.id);
      return 'absent';
    }
    confirmed(ctx, effect, ref);
    return 'confirmed';
  }

  return {
    async perform(ctx, input, act) {
      const effect = effects.reserve({ ...input, runId: ctx.run.id, generation: ctx.run.connectionGeneration });
      if (effect.state === 'confirmed') return { status: 'confirmed', ref: effect.providerRef as string };
      if (effect.state === 'failed') return { status: 'failed', code: effect.problemCode as string };
      const begun = effect.state === 'reserved' ? effects.begin(effect.id) : undefined;
      if (!begun) return { status: 'uncertain', effect };
      let ref: string;
      try {
        ref = await act();
      } catch (error) {
        return outcome(begun, error);
      }
      confirmed(ctx, begun, ref);
      return { status: 'confirmed', ref };
    },
    reconcile,
    async settle(ctx) {
      const unknown: EffectRecord[] = [];
      for (const effect of effects.unsettled(ctx.run.id)) {
        if (effect.state === 'failed' || now() - effect.updatedAt < reconcileAfterMs) continue;
        if (await reconcile(ctx, effect) === 'unknown') unknown.push(effect);
      }
      return unknown;
    },
  };
}
