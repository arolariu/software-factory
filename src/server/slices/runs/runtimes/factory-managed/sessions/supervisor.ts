import { context, type Context } from '@opentelemetry/api';
import { observeLocalSessions } from '../../../../../core/telemetry/domain.js';
import { logEvent, type LogLevel } from '../../../../../core/telemetry/logger.js';
import type { ActivityEventInput } from '../../../activity/types.js';
import { resolvePhaseAgent } from '../agent-binding.js';
import { createDefaultLocalClient } from './client-pool.js';
import {
  DEFAULT_LOCAL_STALL_TIMEOUT_MS,
  DEFAULT_LOCAL_TURN_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_LOCAL_SESSIONS,
  DEFAULT_MAX_CONSECUTIVE_PERMISSION_DENIALS,
  DEFAULT_MAX_CONSECUTIVE_TOOL_FAILURES,
  DEFAULT_MAX_EVENTS_PER_TURN,
  DEFAULT_MAX_TRANSIENT_RETRIES,
  DEFAULT_RETRY_BACKOFF_MS,
  defaultLocalStallTimeoutMs,
  defaultLocalTurnTimeoutMs,
  defaultMaxConcurrentLocalSessions,
  defaultMaxConsecutivePermissionDenials,
  defaultMaxConsecutiveToolFailures,
  defaultMaxEventsPerTurn,
  defaultMaxTransientRetries,
  defaultRetryBackoffMs,
  METRICS_TIMEOUT_MS,
} from './constants.js';
import { fitConsolePayload, sanitizeConsoleExtra } from './event-bridge.js';
import { appendStatusHistory, executeSupervisedTurn } from './turn-runner.js';
import type {
  LocalClientFactory,
  LocalSdkClient,
  LocalSdkClientOptions,
  LocalSdkEvent,
  LocalSdkSession,
  LocalSdkSessionConfig,
  LocalSessionSupervisor,
  LocalSessionSupervisorOptions,
  LocalTurnLaunch,
  QueuedTurnLaunch,
  RunningTurn,
} from './types.js';

export {
  createDefaultLocalClient,
  DEFAULT_LOCAL_STALL_TIMEOUT_MS,
  DEFAULT_LOCAL_TURN_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_LOCAL_SESSIONS,
  DEFAULT_MAX_CONSECUTIVE_PERMISSION_DENIALS,
  DEFAULT_MAX_CONSECUTIVE_TOOL_FAILURES,
  DEFAULT_MAX_EVENTS_PER_TURN,
  DEFAULT_MAX_TRANSIENT_RETRIES,
  DEFAULT_RETRY_BACKOFF_MS,
  defaultLocalStallTimeoutMs,
  defaultLocalTurnTimeoutMs,
  defaultMaxConcurrentLocalSessions,
  defaultMaxConsecutivePermissionDenials,
  defaultMaxConsecutiveToolFailures,
  defaultMaxEventsPerTurn,
  defaultMaxTransientRetries,
  defaultRetryBackoffMs,
  fitConsolePayload,
  sanitizeConsoleExtra,
  type LocalClientFactory,
  type LocalSdkClient,
  type LocalSdkClientOptions,
  type LocalSdkEvent,
  type LocalSdkSession,
  type LocalSdkSessionConfig,
  type LocalSessionSupervisor,
  type LocalSessionSupervisorOptions,
  type LocalTurnLaunch,
};

/**
 * Creates the factory-managed local Copilot SDK session supervisor enforcing bounded concurrency,
 * single active turn per run, restart recovery, and graceful abort.
 */
export function createLocalSessionSupervisor(
  deps: LocalSessionSupervisorOptions,
): LocalSessionSupervisor {
  const {
    store,
    createClient = createDefaultLocalClient,
    activityIngest,
    maxConcurrent = DEFAULT_MAX_CONCURRENT_LOCAL_SESSIONS,
    turnTimeoutMs = DEFAULT_LOCAL_TURN_TIMEOUT_MS,
    stallTimeoutMs = DEFAULT_LOCAL_STALL_TIMEOUT_MS,
    metricsTimeoutMs = METRICS_TIMEOUT_MS,
    maxTransientRetries = DEFAULT_MAX_TRANSIENT_RETRIES,
    retryBackoffMs = DEFAULT_RETRY_BACKOFF_MS,
    maxConsecutiveToolFailures = DEFAULT_MAX_CONSECUTIVE_TOOL_FAILURES,
    maxConsecutivePermissionDenials = DEFAULT_MAX_CONSECUTIVE_PERMISSION_DENIALS,
    maxEventsPerTurn = DEFAULT_MAX_EVENTS_PER_TURN,
    platform = process.platform,
    log,
    now = Date.now,
  } = deps;

  const currentConcurrencyLimit = (): number =>
    Math.max(1, typeof maxConcurrent === 'function' ? maxConcurrent() : maxConcurrent);
  const timeoutLimitMs = Math.max(1, turnTimeoutMs);
  const stallLimitMs = Math.max(1, stallTimeoutMs);
  const metricsLimitMs = Math.max(1, metricsTimeoutMs);
  const maxRetries = Math.max(0, maxTransientRetries);
  const maxToolFailures = Math.max(1, maxConsecutiveToolFailures);
  const maxPermissionDenials = Math.max(1, maxConsecutivePermissionDenials);
  const maxEventsLimit = Math.max(1, maxEventsPerTurn);

  const running = new Map<string, RunningTurn>();
  const runningByRun = new Map<string, string>();
  const queue: Array<{ input: QueuedTurnLaunch; parentContext: Context }> = [];
  const queuedIds = new Set<string>();
  let stopObservingSessions: (() => void) | null = null;

  function syncSessionObserver(): void {
    const active = queue.length > 0 || running.size > 0;
    if (active && !stopObservingSessions) {
      stopObservingSessions = observeLocalSessions(() => ({
        queued: queue.length,
        active: running.size,
      }));
    } else if (!active && stopObservingSessions) {
      stopObservingSessions();
      stopObservingSessions = null;
    }
  }

  function emitLog(entry: Record<string, unknown>): void {
    const rawEvent = typeof entry['event'] === 'string' ? entry['event'] : 'local_session.event';
    const eventCode = rawEvent.replaceAll('.', '_').toUpperCase();
    const level: LogLevel =
      rawEvent === 'local_session.failed'
        ? 'error'
        : rawEvent === 'local_session.retrying'
          ? 'warn'
          : 'info';
    logEvent(level, eventCode, {
      ...(typeof entry['runId'] === 'string' ? { 'run.id': entry['runId'] } : {}),
      ...(typeof entry['sessionRowId'] === 'string' ? { 'session.row_id': entry['sessionRowId'] } : {}),
      ...(typeof entry['passKind'] === 'string' ? { 'run.pass_kind': entry['passKind'] } : {}),
      ...(typeof entry['model'] === 'string' ? { 'session.model': entry['model'] } : {}),
      ...(typeof entry['attempt'] === 'number' ? { 'session.attempt': entry['attempt'] } : {}),
      ...(typeof entry['retryCount'] === 'number' ? { 'session.retry_count': entry['retryCount'] } : {}),
      ...(typeof entry['failureCategory'] === 'string'
        ? { 'session.failure_category': entry['failureCategory'] }
        : {}),
      ...(typeof entry['errorCode'] === 'string' ? { 'error.code': entry['errorCode'] } : {}),
      ...(typeof entry['durationMs'] === 'number' ? { duration_ms: entry['durationMs'] } : {}),
    });
    if (!log) return;
    try {
      log(entry);
    } catch {
      // Never let structured logger errors disrupt session lifecycle.
    }
  }

  function isLive(sessionRowId: string): boolean {
    return running.has(sessionRowId) || queuedIds.has(sessionRowId);
  }

  function safeRecordSupervisorActivity(
    ingest: NonNullable<typeof activityIngest>,
    event: ActivityEventInput,
  ): void {
    try {
      ingest.record(event);
    } catch {
      // Never let activity event persistence crash supervisor transitions.
    }
  }

  function markQueuedAborted(item: LocalTurnLaunch): void {
    const at = now();
    store.atomic(() => {
      if (!store.run(item.runId) || !store.localTurn(item.sessionRowId)) return;
      const history = appendStatusHistory(
        store,
        item.sessionRowId,
        'aborted',
        at,
        'Aborted while queued',
      );
      store.updateLocalTurn(item.sessionRowId, {
        status: 'aborted',
        endedAt: at,
        heartbeatAt: at,
        statusHistory: history,
      });
      store.updateSession(item.sessionRowId, {
        providerState: 'cancelled',
        active: false,
        observedAt: at,
        turnEndedAt: at,
      });
      if (activityIngest) {
        safeRecordSupervisorActivity(activityIngest, {
          runId: item.runId,
          pieceId: item.pieceId,
          sessionRowId: item.sessionRowId,
          runtimeSource: 'factory_managed',
          eventId: `supervisor:status:${item.sessionRowId}:queued-aborted`,
          sdkType: 'supervisor.status',
          category: 'lifecycle',
          level: 3,
          status: 'cancelled',
          title: 'Session aborted while queued.',
          payload: { status: 'aborted', summary: 'Session aborted while queued.' },
          occurredAt: at,
        });
      } else {
        store.appendLocalSessionEvent({
          runId: item.runId,
          sessionRowId: item.sessionRowId,
          kind: 'status',
          payload: { status: 'aborted', summary: 'Session aborted while queued.' },
          occurredAt: at,
        });
      }
    });
  }

  function startTurn(input: QueuedTurnLaunch, parentContext: Context): void {
    const outerController = new AbortController();
    const entry: RunningTurn = {
      runId: input.runId,
      sessionRowId: input.sessionRowId,
      controller: outerController,
      aborted: false,
      timedOut: false,
      session: null,
      client: null,
      done: Promise.resolve(),
    };

    running.set(input.sessionRowId, entry);
    runningByRun.set(input.runId, input.sessionRowId);
    syncSessionObserver();

    entry.done = context.with(parentContext, () =>
      executeSupervisedTurn({
        input,
        entry,
        store,
        createClient,
        activityIngest,
        timeoutLimitMs,
        stallLimitMs,
        metricsLimitMs,
        maxRetries,
        retryBackoffMs,
        maxToolFailures,
        maxPermissionDenials,
        maxEventsLimit,
        platform,
        now,
        emitLog,
        onSettled: () => {
          running.delete(input.sessionRowId);
          runningByRun.delete(input.runId);
          pump();
          syncSessionObserver();
          store.schedule(input.runId, now());
        },
      }),
    );
  }

  function pump(): void {
    while (running.size < currentConcurrencyLimit()) {
      const nextIndex = queue.findIndex((item) => !runningByRun.has(item.input.runId));
      if (nextIndex < 0) break;
      const [next] = queue.splice(nextIndex, 1);
      queuedIds.delete(next!.input.sessionRowId);
      startTurn(next!.input, next!.parentContext);
    }
    syncSessionObserver();
  }

  function enqueue(input: LocalTurnLaunch): void {
    if (isLive(input.sessionRowId)) return;
    const parentContext = context.active();
    const phaseAgent = input.agent ?? resolvePhaseAgent(input.passKind);
    const agentScriptNames = phaseAgent.scripts.map((script) => script.name);
    store.atomic(() => {
      store.updateSession(input.sessionRowId, {
        providerState: 'queued',
        observedAt: now(),
      });
      store.updateLocalTurn(input.sessionRowId, {
        agentPackage: phaseAgent.packageName,
        agentName: phaseAgent.agentName,
        agentSkills: [...phaseAgent.skills],
        agentScripts: agentScriptNames,
      });
    });
    queue.push({ input: { ...input, agent: phaseAgent }, parentContext });
    queuedIds.add(input.sessionRowId);
    syncSessionObserver();
    pump();
  }

  async function abortForRun(runId: string): Promise<void> {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i]!.input.runId !== runId) continue;
      const [removed] = queue.splice(i, 1);
      queuedIds.delete(removed!.input.sessionRowId);
      markQueuedAborted(removed!.input);
    }
    syncSessionObserver();

    const activeId = runningByRun.get(runId);
    const entry = activeId ? running.get(activeId) : undefined;
    if (!entry) return;
    entry.aborted = true;
    entry.controller.abort(new DOMException('Local Copilot session aborted.', 'AbortError'));
    await entry.done;
    syncSessionObserver();
  }

  async function abortAll(): Promise<void> {
    const removed = queue.splice(0, queue.length);
    queuedIds.clear();
    for (const item of removed) {
      markQueuedAborted(item.input);
    }

    const entries = [...running.values()];
    for (const entry of entries) {
      entry.aborted = true;
      entry.controller.abort(new DOMException('Local Copilot session aborted.', 'AbortError'));
    }
    await Promise.allSettled(entries.map((entry) => entry.done));
    syncSessionObserver();
  }

  function recoverInterrupted(): number {
    return store.atomic(() => {
      const at = now();
      let count = 0;
      for (const turn of store.activeLocalTurns()) {
        if (store.run(turn.runId)?.workMode !== 'factory_managed') continue;
        if (isLive(turn.sessionRowId)) continue;
        const history = appendStatusHistory(
          store,
          turn.sessionRowId,
          'failed',
          at,
          'LOCAL_SESSION_INTERRUPTED',
        );
        store.updateLocalTurn(turn.sessionRowId, {
          status: 'failed',
          failureCategory: 'interrupted',
          errorCode: 'LOCAL_SESSION_INTERRUPTED',
          errorNote: 'Local session was interrupted by a server restart.',
          endedAt: at,
          heartbeatAt: at,
          statusHistory: history,
        });
        store.updateSession(turn.sessionRowId, {
          active: false,
          providerState: 'failed',
          observedAt: at,
          turnEndedAt: at,
        });
        if (activityIngest) {
          const sessRow = store.sessions(turn.runId).find((s) => s.id === turn.sessionRowId);
          safeRecordSupervisorActivity(activityIngest, {
            runId: turn.runId,
            pieceId: sessRow?.pieceId ?? null,
            sessionRowId: turn.sessionRowId,
            runtimeSource: 'factory_managed',
            eventId: `supervisor:interrupted:${turn.sessionRowId}`,
            sourceVersion: `supervisor:interrupted:${turn.sessionRowId}`,
            sdkType: 'supervisor.error',
            category: 'error',
            level: 1,
            status: 'failed',
            title: 'Local session was interrupted by a server restart.',
            payload: {
              failureCategory: 'interrupted',
              errorCode: 'LOCAL_SESSION_INTERRUPTED',
              summary: 'Local session was interrupted by a server restart.',
            },
            occurredAt: at,
          });
        } else {
          store.appendLocalSessionEvent({
            runId: turn.runId,
            sessionRowId: turn.sessionRowId,
            kind: 'error',
            payload: {
              failureCategory: 'interrupted',
              errorCode: 'LOCAL_SESSION_INTERRUPTED',
              summary: 'Local session was interrupted by a server restart.',
            },
            occurredAt: at,
          });
        }
        count += 1;
      }
      return count;
    });
  }

  return {
    enqueue,
    isLive,
    abortForRun,
    abortAll,
    recoverInterrupted,
  };
}
