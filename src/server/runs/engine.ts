import { randomUUID } from 'node:crypto';
import { ApiFailure } from '../http/problems.js';
import type { RunEffects } from '../persistence/run-effects.js';
import type { RunStore } from '../persistence/run-store.js';
import { createEffectsRunner, describeEffect, retryAfterSeconds } from './effects-runner.js';
import type { Phase, PhaseContext, WorkModeStrategy } from './phase.js';
import { filing } from './phases/filing.js';
import { implementing } from './phases/implementing.js';
import { planning } from './phases/planning.js';
import { reviewing } from './phases/reviewing.js';
import { deriveWorkingState, isTerminal } from './states.js';
import {
  RunAccessLost, runStates, type AccessLostCode, type AgentTaskState, type RunAccess, type RunPorts, type RunRecord, type RunState,
  type WorkMode,
} from './types.js';
import { createWorkMode } from './work-modes.js';

export const pollMs = { active: 10_000, waiting: 20_000, auth: 60_000 } as const;

type PhaseName = 'planning' | 'filing' | 'implementing' | 'reviewing';
const workingStates: readonly RunState[] = ['working', 'waiting_for_merge', 'ready_for_review'];
const liveStates = runStates.filter((state) => !isTerminal(state));
const busyTasks = new Set<AgentTaskState>(['queued', 'in_progress']);
const rejectedGrants = new Set<string>(['AUTH_REQUIRED', 'COPILOT_REAUTH_REQUIRED']);

// Advances one due run per call, never overlapping. Every provider call runs with the requester's own grants, as opened by
// `access` for the run's connection generation, and every external effect goes through the effect ledger.
export function createRunEngine(deps: {
  store: RunStore; effects: RunEffects; access: RunAccess; workModes?: (mode: WorkMode) => WorkModeStrategy;
  now?: () => number; newId?: () => string; phases?: Partial<Record<PhaseName, Phase>>;
}): { runNext(signal?: AbortSignal): Promise<void>; recoverInterrupted(): void } {
  const { store, effects, access, workModes = createWorkMode, now = Date.now, newId = randomUUID } = deps;
  const phases = { planning, filing, implementing, reviewing, ...deps.phases };
  const runner = createEffectsRunner({ effects, store, now });
  const phaseFor: Partial<Record<RunState, Phase>> = {
    planning: phases.planning, filing: phases.filing, working: work, waiting_for_merge: work, ready_for_review: work,
  };
  let running: Promise<void> | undefined;

  const context = (run: RunRecord, ports: RunPorts, signal: AbortSignal | undefined): PhaseContext =>
    ({ run, ports, store, effects: runner, workMode: workModes(run.workMode), now, newId, signal });

  function end(runId: string, to: 'failed' | 'stopped', code: string) {
    store.transition(runId, liveStates, to, { attentionCode: code, attentionNote: null });
  }

  // A stopping run whose sessions can't be observed any more stops at once; the sessions finish on their own. Returns
  // false when the run isn't stopping.
  function abandon(runId: string): boolean {
    return store.atomic(() => {
      if (!store.transition(runId, ['stopping'], 'stopped', { attentionCode: null, attentionNote: null })) return false;
      for (const { id } of store.sessions(runId).filter(({ active }) => active)) store.updateSession(id, { active: false });
      return true;
    });
  }

  function accessLost(runId: string, code: AccessLostCode) {
    // Removing the connection stops the run; its issues and pull requests stay as they are.
    if (code === 'CONNECTION_REMOVED') return end(runId, 'stopped', 'CONNECTION_REMOVED');
    // The requester has already stopped the run, so it never waits for a reconnect.
    if (code !== 'GENERATION_ADVANCED' && abandon(runId)) return;
    if (code === 'TARGET_GONE') return end(runId, 'failed', 'REPOSITORY_GONE');
    store.block(runId, 'needs_auth', code);
    store.schedule(runId, now() + pollMs.auth);
  }

  // An uncertain effect that can't be reconciled blocks its piece, or the whole run when the effect belongs to the run.
  // A stopping run makes no new effects, so settling it is best effort and never blocks it. Returns false once the run is
  // blocked.
  async function settled(ctx: PhaseContext): Promise<boolean> {
    const unknown = await runner.settle(ctx);
    if (ctx.run.state === 'stopping') return true;
    for (const { pieceId } of unknown) {
      if (pieceId !== null) store.updatePiece(ctx.run.id, pieceId, { blocker: 'effect_uncertain' });
    }
    const blocking = unknown.find(({ pieceId }) => pieceId === null);
    if (blocking) store.block(ctx.run.id, 'needs_recovery', 'EFFECT_UNCERTAIN', `Couldn't confirm: ${describeEffect(blocking)}`);
    return blocking === undefined;
  }

  // After a verified reconnect, the effects made under the old generation are reconciled with the new grants first. The
  // run moves to the new generation only once none of them is left in flight or uncertain, unless it is stopping and so
  // makes no new effects.
  async function open(run: RunRecord, signal: AbortSignal | undefined): Promise<PhaseContext | undefined> {
    try {
      return context(run, await access.open(run, signal), signal);
    } catch (error) {
      const generation = error instanceof RunAccessLost && error.code === 'GENERATION_ADVANCED' ? error.generation : null;
      if (generation === null) throw error;
      const reopened = { ...run, connectionGeneration: generation };
      const ctx = context(reopened, await access.open(reopened, signal), signal);
      if (!(await settled(ctx))) return undefined;
      if (run.state !== 'stopping' && effects.unsettled(run.id).some(({ state }) => state !== 'failed')) return undefined;
      store.advanceGeneration(run.id, generation);
      return ctx;
    }
  }

  async function work(ctx: PhaseContext) {
    await phases.implementing(ctx);
    await phases.reviewing(ctx);
    const next = deriveWorkingState(store.pieces(ctx.run.id));
    const patch = next === 'needs_attention' ? { attentionCode: 'PIECES_BLOCKED', attentionNote: null } : {};
    store.transition(ctx.run.id, workingStates, next, patch);
  }

  // Stopping never closes issues or pull requests: the run waits until no session is queued or in progress. A run stopped
  // from a blocked state keeps no attention code.
  async function stop(ctx: PhaseContext) {
    const { run, ports } = ctx;
    for (const session of store.sessions(run.id).filter(({ active }) => active)) {
      const task = session.sessionId === null ? null : await ports.tasks.task(session.sessionId);
      if (!task || !busyTasks.has(task.state)) store.updateSession(session.id, { active: false });
    }
    if (store.sessions(run.id).every(({ active }) => !active)) {
      store.transition(run.id, ['stopping'], 'stopped', { attentionCode: null, attentionNote: null });
    }
  }

  async function dispatch(ctx: PhaseContext) {
    const { run, ports } = ctx;
    if (run.state === 'stopping') return stop(ctx);
    const phase = phaseFor[run.state];
    if (!phase) return;
    if (!(await ports.github.issue(run.parentIssueNumber))) return end(run.id, 'failed', 'ISSUE_GONE');
    await phase(ctx);
  }

  function recover(runId: string, error: unknown, signal: AbortSignal | undefined) {
    if (error instanceof RunAccessLost) return accessLost(runId, error.code);
    if (error instanceof ApiFailure && rejectedGrants.has(error.code)) return accessLost(runId, 'REAUTH_REQUIRED');
    if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') {
      return store.schedule(runId, now() + retryAfterSeconds(error) * 1_000);
    }
    if (signal?.aborted) return;
    console.error('Team run worker failed.');
    store.schedule(runId, now() + pollMs.waiting);
  }

  async function advance(signal: AbortSignal | undefined) {
    const at = now();
    const due = store.nextDue(at);
    if (!due) return;
    store.schedule(due.id, at + pollMs.active);
    try {
      const opened = await open(due, signal);
      if (!opened) return;
      if (due.state === 'needs_auth') store.resume(due.id);
      const ctx = { ...opened, run: store.run(due.id) as RunRecord };
      if (await settled(ctx)) await dispatch(ctx);
    } catch (error) {
      recover(due.id, error, signal);
    }
  }

  return {
    runNext(signal?: AbortSignal) {
      running ??= advance(signal).finally(() => { running = undefined; });
      return running;
    },
    recoverInterrupted() {
      effects.recoverInterrupted();
    },
  };
}
