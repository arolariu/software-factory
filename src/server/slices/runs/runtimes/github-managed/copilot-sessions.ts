import { createHash } from 'node:crypto';
import type { RunStore, SessionPatch } from '../../store/store.js';
import type { ActivityEventInput, ActivityIngestPort } from '../../activity/types.js';
import type { PhaseContext } from '../../phase.js';
import { verifiedSessionUrl } from '../../session-url.js';
import { isVisualEvidenceSession } from '../../states.js';
import type { AgentTask, AgentTaskState, PullInfo, SessionRecord, SessionUsage, RunCostSource } from '../../types.js';
import { pickUsage } from '../../usage.js';
import { captureCost, costObservationMarker } from '../../costs.js';
import { domainOperation } from '../../../../core/telemetry/domain.js';

export type Progress = { kind: 'waiting' } | { kind: 'working' } | { kind: 'agent_waiting'; url: string | null }
  | { kind: 'ended' } | { kind: 'failed'; note: string };

/** A request that no Copilot session takes up within this long of its confirmation gives up. */
export const takeUpMs = 600_000;
// GitHub's clock may run behind ours, so the listing of new tasks reaches this far back before the request's row.
const discoveryWindowMs = 300_000;
// How many of the run's known tasks each look reads again: the most recently observed. A task that GitHub reuses for the pull
// request's sessions is among them, and a new task is listed. Every read costs calls against the requester's hourly budget.
const recentTasks = 3;
const busy = new Set<AgentTaskState>(['queued', 'in_progress']);
// A session waiting for the requester still holds the pull request: a new mention could read as the answer it waits for.
const running = new Set<AgentTaskState>([...busy, 'waiting_for_user']);
const failedStates = new Set<AgentTaskState>(['failed', 'timed_out', 'cancelled']);
const notTakenUp = "Copilot didn't start on the request within 10 minutes";

function boundedKey(raw: string): string {
  if (raw.length <= 256) return raw;
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 24);
  return `${raw.slice(0, 231)}:${hash}`;
}

/** Projects GitHub Copilot agent task state transitions and usage into unified activity events. */
export function emitGithubTaskObservations(input: {
  ingest: ActivityIngestPort;
  row: SessionRecord;
  task: AgentTask;
  sessionUrl: string | null;
  resolvedModel: string | undefined;
  measured: { source: RunCostSource; usage: SessionUsage } | null;
  costEligible: boolean;
  pull?: PullInfo | null;
  occurredAt: number;
  store?: Pick<RunStore, 'countActivityEventsBySessionEvent'>;
  previousSessionId?: string | null;
  previousProviderState?: AgentTaskState | null;
}): void {
  const {
    ingest,
    row,
    task,
    sessionUrl,
    resolvedModel,
    measured,
    costEligible,
    pull,
    occurredAt,
    store,
    previousSessionId = row.sessionId,
    previousProviderState = row.providerState,
  } = input;
  const events: ActivityEventInput[] = [];

  const isFailed = failedStates.has(task.state);
  const isWaiting = task.state === 'waiting_for_user';
  const stateLevel = isFailed ? 1 : isWaiting ? 2 : 3;
  const stateCategory = isFailed ? 'error' : 'lifecycle';
  const stateStatus =
    task.state === 'cancelled'
      ? 'cancelled'
      : isFailed
        ? 'failed'
        : busy.has(task.state)
          ? 'running'
          : isWaiting
            ? 'info'
            : 'succeeded';

  const taskEventId = boundedKey(`github:task:${task.id}`);
  const priorTransitions = store ? store.countActivityEventsBySessionEvent(row.runId, row.id, taskEventId) : 0;
  const stateChanged =
    priorTransitions === 0 ||
    previousSessionId !== task.id ||
    previousProviderState !== task.state;

  if (stateChanged) {
    const stateVersion = store
      ? boundedKey(`github:task_state:${row.id}:${task.id}:t${priorTransitions + 1}:${task.state}`)
      : boundedKey(`github:task_state:${row.id}:${task.id}:${task.state}`);
    events.push({
      runId: row.runId,
      pieceId: row.pieceId,
      sessionRowId: row.id,
      runtimeSource: 'github_managed',
      eventId: taskEventId,
      sourceVersion: stateVersion,
      sdkType: 'github.task_state',
      category: stateCategory,
      level: stateLevel,
      status: stateStatus,
      title: `GitHub task ${task.state.replace(/_/g, ' ')}`,
      payload: {
        taskId: task.id,
        state: task.state,
        ...(sessionUrl !== null && { sessionUrl }),
        updatedAt: task.updatedAt,
      },
      occurredAt,
    });
  }

  if (resolvedModel !== undefined) {
    events.push({
      runId: row.runId,
      pieceId: row.pieceId,
      sessionRowId: row.id,
      runtimeSource: 'github_managed',
      eventId: boundedKey(`github:model:${task.id}`),
      sourceVersion: boundedKey(`github:model_resolved:${row.id}:${task.id}:${resolvedModel}`),
      sdkType: 'github.model_resolved',
      category: 'lifecycle',
      level: 3,
      status: 'info',
      title: `Model resolved: ${resolvedModel}`.slice(0, 300),
      payload: {
        taskId: task.id,
        model: resolvedModel,
        role: row.role,
      },
      occurredAt,
    });
  }

  if (measured && costEligible) {
    const creditsKey = measured.usage.aiCredits === null ? 'null' : String(measured.usage.aiCredits);
    const reqsKey = measured.usage.premiumRequests === null ? 'null' : String(measured.usage.premiumRequests);
    events.push({
      runId: row.runId,
      pieceId: row.pieceId,
      sessionRowId: row.id,
      runtimeSource: 'github_managed',
      eventId: boundedKey(`github:usage:${task.id}`),
      sourceVersion: boundedKey(`github:usage_observed:${row.id}:${task.id}:${creditsKey}:${reqsKey}`),
      sdkType: 'github.usage_observed',
      category: 'usage',
      level: 4,
      status: 'info',
      title: 'GitHub task usage observed',
      payload: {
        taskId: task.id,
        source: measured.source,
        aiCredits: measured.usage.aiCredits,
        premiumRequests: measured.usage.premiumRequests,
      },
      occurredAt,
    });
  }

  if (typeof task.error === 'string' && task.error.trim().length > 0) {
    const errHash = createHash('sha256').update(task.error).digest('hex').slice(0, 16);
    events.push({
      runId: row.runId,
      pieceId: row.pieceId,
      sessionRowId: row.id,
      runtimeSource: 'github_managed',
      eventId: boundedKey(`github:error:${task.id}`),
      sourceVersion: boundedKey(`github:task_error:${row.id}:${task.id}:${errHash}`),
      sdkType: 'github.task_error',
      category: 'error',
      level: 1,
      status: 'failed',
      title: `GitHub task error: ${task.error.trim()}`.slice(0, 300),
      payload: {
        taskId: task.id,
        state: task.state,
        message: task.error,
      },
      occurredAt,
    });
  }

  for (const pullNumber of task.pullNumbers) {
    events.push({
      runId: row.runId,
      pieceId: row.pieceId,
      sessionRowId: row.id,
      runtimeSource: 'github_managed',
      eventId: boundedKey(`github:artifact:${task.id}:pr:${pullNumber}`),
      sourceVersion: boundedKey(`github:artifact_linked:${row.id}:${task.id}:pr:${pullNumber}`),
      sdkType: 'github.artifact_linked',
      category: 'lifecycle',
      level: 3,
      status: 'info',
      title: `Linked pull request #${pullNumber}`,
      payload: {
        taskId: task.id,
        pullNumber,
        ...(pull && pullNumber === pull.number ? { pullUrl: pull.url, headSha: pull.headSha } : {}),
      },
      occurredAt,
    });
  }

  ingest.recordMany(events);
}

/** A reused task's terminal state does not establish a new turn unless this row observed it working. */
export function taskTakenUp(store: RunStore, row: SessionRecord, task: Pick<AgentTask, 'id' | 'state'>): boolean {
  const reused = store.sessions(row.runId).some((other) => other.id !== row.id && other.sessionId === task.id);
  return !reused || busy.has(task.state) || (row.sessionId === task.id && row.readMarker !== null);
}
export { taskTakenUp as costTaskTakenUp };

/**
 * The effect that makes a request: the planner's assignment to the parent issue, or a comment on the run's pull request. Its
 * confirmation starts the request's take-up limit.
 */
export function requestEffect(subject: string): { kind: 'assign_copilot' | 'post_comment'; subject: string } {
  return { kind: subject.startsWith('assign:') ? 'assign_copilot' : 'post_comment', subject };
}

// The run's recorded tasks, most recently observed first (a row never observed counts from its creation), at most recentTasks.
function recentTaskIds(rows: readonly SessionRecord[]): string[] {
  const seenAt = (row: SessionRecord) => row.observedAt ?? row.createdAt;
  const recorded = rows.filter(({ workMode, sessionId }) => workMode === 'github_managed' && sessionId !== null)
    .sort((a, b) => seenAt(b) - seenAt(a));
  return [...new Set(recorded.map(({ sessionId }) => sessionId as string))].slice(0, recentTasks);
}

// The tasks that may hold a session on the pull request: the run's recent tasks, read again, and the requester's tasks listed
// since `since`. Each counts once, as its latest read, and only when it is the requester's task on the run's pull request.
async function candidates(ctx: PhaseContext, since: number, pull: PullInfo): Promise<AgentTask[]> {
  const { run, store, ports: { tasks } } = ctx;
  const reads: AgentTask[] = [];
  for (const id of recentTaskIds(store.sessions(run.id))) {
    const task = await tasks.task(id);
    if (task !== null) reads.push(task);
  }
  reads.push(...await tasks.tasksSince(run.requesterGithubId, since - discoveryWindowMs));
  const latest = new Map<string, AgentTask>();
  for (const task of reads) {
    const kept = latest.get(task.id);
    if (kept === undefined || task.updatedAt > kept.updatedAt ||
      (task.updatedAt === kept.updatedAt && task.hasSessionDetail === true && kept.hasSessionDetail !== true)) {
      latest.set(task.id, task);
    }
  }
  return [...latest.values()]
    .filter(({ creatorId, pullNumbers }) => creatorId === run.requesterGithubId && pullNumbers.includes(pull.number));
}

// The task that took the request up: the running task last updated, when one runs; otherwise the row's own task, once the row
// has seen it working and it has changed since the row was reserved; otherwise the task last updated of those that changed
// since then. A late update of an older task so never takes over from the request's session once it was seen working.
function takenUp(tasks: readonly AgentTask[], row: SessionRecord, since: number): AgentTask | null {
  const latest = (among: readonly AgentTask[]) => [...among].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
  const changed = tasks.filter(({ updatedAt }) => updatedAt > since);
  const own = row.readMarker === null ? undefined : changed.find(({ id }) => id === row.sessionId);
  return latest(tasks.filter(({ state }) => busy.has(state))) ?? own ?? latest(changed);
}

/**
 * Follows the Copilot session that an active row's request started; the row's pending turn names the request. GitHub may run
 * the session in a task the run already knows, or report it as a new task; either way the session is the task's activity on
 * the run's pull request since the row was reserved, and the row records that task. The take-up limit counts from the
 * request's confirmation. A task that GitHub reports finished ends the session once the session was seen working or the head
 * moved. Until then the finished state may be the previous session's, so it counts only once the take-up limit has passed.
 */
export async function progressOf(ctx: PhaseContext, row: SessionRecord, pull: PullInfo): Promise<Progress> {
  const progress = await domainOperation('run.session', {
    'run.id': ctx.run.id,
    'run.phase': ctx.run.state,
    'run.mode': ctx.run.workMode,
    'session.role': row.role,
  }, () => observeProgress(ctx, row, pull),
    (result) => result.kind === 'failed', false);
  return progress;
}

async function observeProgress(ctx: PhaseContext, row: SessionRecord, pull: PullInfo): Promise<Progress> {
  const since = row.sessionId === null && row.observedAt !== null && row.pieceId &&
      ctx.store.reviewControl(row.runId, row.pieceId)?.decision?.claimedSessionId === row.id
    ? row.observedAt : row.createdAt;
  const request = requestEffect(row.pendingTurnId as string);
  const requestedAt = ctx.effects.confirmedAt(ctx, request.kind, request.subject) ?? since;
  const lapsed = ctx.now() - requestedAt >= takeUpMs;
  const observationMarker = costObservationMarker(ctx.store, row.runId, ctx.now());
  const selected = takenUp(await candidates(ctx, since, pull), row, since);
  if (selected === null) return lapsed ? { kind: 'failed', note: notTakenUp } : { kind: 'waiting' };
  const task = selected.hasSessionDetail === false ? (await ctx.ports.tasks.task(selected.id)) ?? selected : selected;
  const sessionUrl = verifiedSessionUrl(ctx.run, { sessionId: task.id, sessionUrl: task.url });
  const measured = pickUsage(task.usage, null);
  const conflictResolver = row.role === 'resolver' && !isVisualEvidenceSession(row);
  const configuredModel = row.role === 'planner' ? ctx.run.planner.model
    : row.role === 'implementer' ? ctx.run.implementer.model
      : conflictResolver ? ctx.run.merger.model
        : row.role === 'resolver' ? 'auto' : ctx.run.reviewer.model;
  const providerPicked = (ctx.run.workMode === 'github_managed' && row.role !== 'planner') || configuredModel === 'auto';
  const resolvedModel = providerPicked && task.model ? task.model : undefined;
  const switchedTask = row.sessionId !== null && row.sessionId !== task.id;
  const costEligible = taskTakenUp(ctx.store, row, task);
  const usagePatch = measured && costEligible
    ? { usageSource: measured.source, usage: measured.usage }
    : (switchedTask || !costEligible ? { usageSource: null, usage: null } : {});
  const record = (patch: SessionPatch) => {
    ctx.store.atomic(() => {
      const current = ctx.store.sessions(row.runId).find((s) => s.id === row.id) ?? row;
      ctx.store.updateSession(row.id, {
        sessionId: task.id, sessionUrl, providerState: task.state, observedAt: ctx.now(),
        ...(resolvedModel !== undefined && { model: resolvedModel }),
        ...(providerPicked && resolvedModel !== undefined && { modelSource: 'provider' as const }),
        ...(conflictResolver && switchedTask && resolvedModel === undefined &&
          { model: ctx.run.merger.model, modelSource: 'configured' as const }),
        ...(!conflictResolver && providerPicked && switchedTask && resolvedModel === undefined && row.modelSource === 'provider' &&
          { modelSource: 'configured' as const }),
        ...usagePatch, ...patch,
      });
      if (measured && costEligible) {
        captureCost(ctx.store, row, measured.source, task.id, measured.usage, observationMarker);
      }
      if (ctx.activityIngest) {
        emitGithubTaskObservations({
          ingest: ctx.activityIngest,
          row,
          task,
          sessionUrl,
          resolvedModel,
          measured,
          costEligible,
          pull,
          occurredAt: ctx.now(),
          store: ctx.store,
          previousSessionId: current.sessionId,
          previousProviderState: current.providerState,
        });
      }
    });
  };
  if (busy.has(task.state)) {
    record({ readMarker: task.updatedAt });
    return { kind: 'working' };
  }
  if (task.state === 'waiting_for_user') {
    record({});
    return { kind: 'agent_waiting', url: sessionUrl };
  }
  if (failedStates.has(task.state)) {
    record({});
    return { kind: 'failed', note: task.error ?? `Copilot's session ended as ${task.state}` };
  }
  const ended = row.readMarker !== null || pull.headSha !== row.headSha || lapsed;
  record(ended ? { turnEndedAt: row.turnEndedAt ?? ctx.now() } : {});
  return ended ? { kind: 'ended' } : { kind: 'working' };
}

/**
 * A Copilot session that runs on the pull request, or waits there for the requester; one waiting is preferred, since the
 * requester must act on it. It looks among the tasks that progressOf would read for a request reserved with the run's latest
 * row, or reserved now when the run has none.
 */
export async function runningSession(ctx: PhaseContext, pull: PullInfo): Promise<AgentTask | null> {
  const latest = ctx.store.sessions(ctx.run.id).findLast(({ workMode }) => workMode === 'github_managed');
  const sessions = (await candidates(ctx, latest?.createdAt ?? ctx.now(), pull)).filter(({ state }) => running.has(state));
  return sessions.find(({ state }) => state === 'waiting_for_user') ?? sessions[0] ?? null;
}
