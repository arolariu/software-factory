import { recordCircuitBreak, recordLocalToolCall } from '../../../../../core/telemetry/domain.js';
import type { SdkEventNormalizer } from '../../../activity/normalize.js';
import type { RawSdkEvent } from '../../../activity/sdk-catalog.js';
import type { ActivityEventInput, ActivityIngestPort } from '../../../activity/types.js';
import type { RunStore } from '../../../store/store.js';
import type { ActivityKind } from '../../../types.js';
import { redactAndTruncate } from '../../../../../core/security/activity-redact.js';
import { stringifyCompact } from './client-pool.js';
import {
  HEARTBEAT_THROTTLE_MS,
  MAX_DETAIL_CHARS,
  MAX_EXCERPT_CHARS,
  MAX_PAYLOAD_JSON_CHARS,
  MAX_SUMMARY_CHARS,
  NATIVE_PERMISSION_ORCHESTRATOR_ERROR,
  PAYLOAD_TRUNCATION_SUFFIX,
  RESERVED_CONSOLE_ENVELOPE_KEYS,
  TOOL_LABELS,
  UNSAFE_CONSOLE_OBJECT_KEYS,
} from './constants.js';
import type {
  CircuitBreakFailure,
  LocalSdkSession,
  QueuedTurnLaunch,
  SupervisorEventKind,
} from './types.js';

function shrinkFieldToFit(
  payload: Record<string, unknown>,
  key: 'detail' | 'summary',
  maxJsonChars: number,
): void {
  const value = payload[key];
  if (typeof value !== 'string') return;
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    payload[key] =
      mid === 0 ? PAYLOAD_TRUNCATION_SUFFIX : `${value.slice(0, mid)}${PAYLOAD_TRUNCATION_SUFFIX}`;
    if (JSON.stringify(payload).length <= maxJsonChars) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  payload[key] =
    lo === 0 ? PAYLOAD_TRUNCATION_SUFFIX : `${value.slice(0, lo)}${PAYLOAD_TRUNCATION_SUFFIX}`;
}

/**
 * Guarantees serialized `payload_json` satisfies the `run_activity_events` `length(payload_json) <= 16384` CHECK
 * even when control/NUL characters expand 6x under JSON escaping.
 */
export function fitConsolePayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (JSON.stringify(payload).length <= MAX_PAYLOAD_JSON_CHARS) return payload;
  const bounded: Record<string, unknown> = { ...payload, truncated: true };
  if (typeof bounded['detail'] === 'string') {
    if (bounded['originalChars'] === undefined) {
      bounded['originalChars'] = bounded['detail'].length;
    }
    shrinkFieldToFit(bounded, 'detail', MAX_PAYLOAD_JSON_CHARS);
  }
  if (JSON.stringify(bounded).length > MAX_PAYLOAD_JSON_CHARS) {
    delete bounded['detail'];
  }
  if (JSON.stringify(bounded).length > MAX_PAYLOAD_JSON_CHARS) {
    for (const key of Object.keys(bounded)) {
      if (!RESERVED_CONSOLE_ENVELOPE_KEYS.has(key)) delete bounded[key];
    }
    bounded['truncated'] = true;
  }
  if (JSON.stringify(bounded).length > MAX_PAYLOAD_JSON_CHARS) {
    shrinkFieldToFit(bounded, 'summary', MAX_PAYLOAD_JSON_CHARS);
  }
  return bounded;
}

function sanitizeConsoleValue(
  value: unknown,
  redactText: (text: string) => string,
  omitKeys?: ReadonlySet<string>,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeConsoleValue(item, redactText, undefined, seen));
    }
    const sanitized: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      if (UNSAFE_CONSOLE_OBJECT_KEYS.has(key) || omitKeys?.has(key)) continue;
      sanitized[key] = sanitizeConsoleValue(entryValue, redactText, undefined, seen);
    }
    return sanitized;
  } finally {
    seen.delete(value);
  }
}

/** Deep-redacts strings and strips unsafe/reserved envelope keys from extra console metadata. */
export function sanitizeConsoleExtra(
  extra: Record<string, unknown>,
  redactText: (text: string) => string,
): Record<string, unknown> {
  return sanitizeConsoleValue(extra, redactText, RESERVED_CONSOLE_ENVELOPE_KEYS) as Record<
    string,
    unknown
  >;
}

function isRootEvent(event: RawSdkEvent): boolean {
  return !event.agentId && !event.data?.['parentToolCallId'];
}

function isDeltaEvent(type: string): boolean {
  return type.endsWith('_delta') || type.endsWith('.delta');
}

function isConcludingAssistantMessage(event: RawSdkEvent): boolean {
  const toolRequests = event.data?.['toolRequests'];
  if (Array.isArray(toolRequests) && toolRequests.length > 0) return false;
  const chunkCount = event.data?.['chunkCount'];
  const chunkIndex = event.data?.['chunkIndex'];
  if (
    typeof chunkCount === 'number' &&
    typeof chunkIndex === 'number' &&
    chunkIndex < chunkCount - 1
  ) {
    return false;
  }
  return true;
}

function mapToolLabel(toolName: string): string {
  return TOOL_LABELS.find(([pattern]) => pattern.test(toolName))?.[1] ?? 'Used a tool';
}

function extractToolErrorInfo(error: unknown): { code: string | null; message: string } {
  if (!error) return { code: null, message: '' };
  if (typeof error === 'object') {
    const rec = error as { code?: unknown; message?: unknown };
    return {
      code: typeof rec.code === 'string' ? rec.code : null,
      message: typeof rec.message === 'string' ? rec.message : stringifyCompact(error),
    };
  }
  return { code: null, message: stringifyCompact(error) };
}

/** Creates the per-turn supervisor activity bridge with secret redaction and bounded payloads. */
export function createTurnConsoleBridge(deps: {
  input: QueuedTurnLaunch;
  activityIngest: ActivityIngestPort;
  knownSecrets: readonly string[];
  now: () => number;
}) {
  const { input, activityIngest, knownSecrets, now } = deps;
  let supervisorEventSeq = 0;

  const safeRedact = (text: string, maxChars: number): string =>
    redactAndTruncate(text, { maxChars, knownSecrets }).text;

  /** Returns whether the event was stored: a full session tier or a failed write drops it. */
  const safeRecordActivity = (event: ActivityEventInput): boolean => {
    try {
      return activityIngest.record(event) !== null;
    } catch {
      // Never let activity event persistence crash the SDK session emitter.
      return false;
    }
  };

  const safeRecordActivityMany = (events: readonly ActivityEventInput[]): void => {
    if (events.length === 0) return;
    try {
      activityIngest.recordMany(events);
    } catch {
      // Never let activity event persistence crash the SDK session emitter.
    }
  };

  const buildConsolePayload = (
    summary: string,
    opts?: {
      toolName?: string | null;
      toolCallId?: string | null;
      detail?: string | null;
      extra?: Record<string, unknown>;
    },
  ): Record<string, unknown> => {
    const sanitizedExtra = opts?.extra
      ? sanitizeConsoleExtra(opts.extra, (text) => safeRedact(text, MAX_DETAIL_CHARS))
      : {};
    const payload: Record<string, unknown> = {
      ...sanitizedExtra,
      summary: safeRedact(summary, MAX_SUMMARY_CHARS),
      ...(opts?.toolName ? { toolName: opts.toolName } : {}),
      ...(opts?.toolCallId ? { toolCallId: opts.toolCallId } : {}),
    };
    if (opts?.detail) {
      const detailRes = redactAndTruncate(opts.detail, {
        maxChars: MAX_DETAIL_CHARS,
        knownSecrets,
      });
      payload['detail'] = detailRes.text;
      if (detailRes.truncated) {
        payload['truncated'] = true;
        payload['originalChars'] = detailRes.originalChars;
      }
    }
    return fitConsolePayload(payload);
  };

  const recordSupervisorActivity = (
    kind: SupervisorEventKind,
    summary: string,
    opts?: {
      toolName?: string | null;
      toolCallId?: string | null;
      detail?: string | null;
      extra?: Record<string, unknown>;
      at?: number;
    },
  ): void => {
    supervisorEventSeq += 1;
    const at = opts?.at ?? now();
    const payload = buildConsolePayload(summary, opts);
    const redactedSummary =
      typeof payload['summary'] === 'string'
        ? payload['summary']
        : safeRedact(summary, MAX_SUMMARY_CHARS);
    const eventIdBase = `supervisor:${input.sessionRowId}:${kind}:${supervisorEventSeq}`;
    if (kind === 'prompt') {
      safeRecordActivity({
        runId: input.runId, pieceId: input.pieceId, sessionRowId: input.sessionRowId,
        runtimeSource: 'factory_managed', eventId: eventIdBase, sdkType: 'supervisor.prompt',
        category: 'message', level: 3, status: 'info',
        title: redactedSummary.slice(0, 300) || 'Prompt submitted', payload, occurredAt: at,
      });
    } else if (kind === 'permission') {
      const decision = opts?.extra?.['decision'];
      const rejected = decision === 'reject';
      const deferred = decision === 'no-result';
      safeRecordActivity({
        runId: input.runId, pieceId: input.pieceId, sessionRowId: input.sessionRowId,
        runtimeSource: 'factory_managed',
        eventId: opts?.toolCallId ? `perm:guard:${opts.toolCallId}` : eventIdBase,
        sdkType: 'permission.guard', category: 'permission', level: rejected ? 1 : 3,
        status: rejected ? 'denied' : deferred ? 'info' : 'succeeded',
        title: redactedSummary.slice(0, 300) || 'Permission decision',
        payload: { ...payload, decisionSource: 'local_guard' }, occurredAt: at,
      });
    } else if (kind === 'retry') {
      safeRecordActivity({
        runId: input.runId, pieceId: input.pieceId, sessionRowId: input.sessionRowId,
        runtimeSource: 'factory_managed', eventId: eventIdBase, sdkType: 'supervisor.retry',
        category: 'lifecycle', level: 2, status: 'running',
        title: redactedSummary.slice(0, 300) || 'Retrying local session', payload, occurredAt: at,
      });
    } else if (kind === 'usage') {
      safeRecordActivity({
        runId: input.runId, pieceId: input.pieceId, sessionRowId: input.sessionRowId,
        runtimeSource: 'factory_managed', eventId: eventIdBase, sdkType: 'supervisor.usage',
        category: 'usage', level: 4, status: 'info',
        title: redactedSummary.slice(0, 300) || 'Recorded SDK usage metrics.', payload, occurredAt: at,
      });
    } else if (kind === 'error') {
      safeRecordActivity({
        runId: input.runId, pieceId: input.pieceId, sessionRowId: input.sessionRowId,
        runtimeSource: 'factory_managed', eventId: eventIdBase, sdkType: 'supervisor.error',
        category: 'error', level: 1, status: 'failed',
        title: redactedSummary.slice(0, 300) || 'Local session error', payload, occurredAt: at,
      });
    } else {
      const lower = summary.toLowerCase();
      const status = lower.includes('completed')
        ? 'succeeded'
        : lower.includes('aborted')
          ? 'cancelled'
          : lower.includes('starting')
            ? 'running'
            : 'info';
      safeRecordActivity({
        runId: input.runId, pieceId: input.pieceId, sessionRowId: input.sessionRowId,
        runtimeSource: 'factory_managed', eventId: eventIdBase, sdkType: 'supervisor.status',
        category: 'lifecycle', level: 3, status,
        title: redactedSummary.slice(0, 300) || 'Session status', payload, occurredAt: at,
      });
    }
  };

  const nextSupervisorSeq = (): number => {
    supervisorEventSeq += 1;
    return supervisorEventSeq;
  };

  return {
    safeRedact,
    safeRecordActivity,
    safeRecordActivityMany,
    buildConsolePayload,
    recordSupervisorActivity,
    nextSupervisorSeq,
  };
}

/** Subscribes to live Copilot SDK `SessionEvent`s, driving normalizer ingestion, stall resets, and tool circuit breakers. */
export function attachSdkSessionObserver(deps: {
  session: LocalSdkSession;
  input: QueuedTurnLaunch;
  store: RunStore;
  normalizer: SdkEventNormalizer;
  scheduleShellFlush: () => void;
  resetStallTimer: () => void;
  addSessionEvent: (name: string, attrs?: Record<string, unknown>) => void;
  bridge: ReturnType<typeof createTurnConsoleBridge>;
  guardRejectedToolCallIds: ReadonlySet<string>;
  maxToolFailures: number;
  attemptController: AbortController;
  now: () => number;
  counters: {
    getTotalToolCalls: () => number;
    incrementTotalToolCalls: () => void;
    getTotalFailedTools: () => number;
    incrementTotalFailedTools: () => void;
    getLastOutputExcerpt: () => string | null;
    setLastOutputExcerpt: (excerpt: string) => void;
    getCircuitBreak: () => CircuitBreakFailure | null;
    setCircuitBreak: (failure: CircuitBreakFailure) => void;
  };
}) {
  const {
    session, input, store, normalizer, scheduleShellFlush, resetStallTimer,
    addSessionEvent, bridge, guardRejectedToolCallIds, maxToolFailures, attemptController, now, counters,
  } = deps;

  let consecutiveToolFailures = 0;
  let lastHeartbeatAt = now();
  let lastActivityKey: string | null = null;
  let turnStartedRecorded = false;
  let turnEndedRecorded = false;

  const unsubscribe = session.on((event) => {
    try {
      resetStallTimer();
      const data = event.data ?? {};
      const toolName = typeof data['toolName'] === 'string' ? data['toolName'] : null;
      const toolCallId = typeof data['toolCallId'] === 'string' ? data['toolCallId'] : null;

      let guardRejectedForEvent = false;
      if (event.type === 'tool.execution_complete' && data['success'] !== true) {
        const errInfo = extractToolErrorInfo(data['error']);
        guardRejectedForEvent =
          (toolCallId !== null && guardRejectedToolCallIds.has(toolCallId)) ||
          errInfo.code === 'denied';
      }

      const eventForNormalizer =
        guardRejectedForEvent && data['guardRejected'] === undefined
          ? { ...event, data: { ...data, guardRejected: true } }
          : event;
      bridge.safeRecordActivityMany(normalizer.ingest(eventForNormalizer));
      scheduleShellFlush();

      if (isDeltaEvent(event.type)) return;

      let nextActivity: { kind: ActivityKind; label: string } | null = null;
      if (event.type === 'tool.execution_start' && toolName !== null) {
        counters.incrementTotalToolCalls();
        addSessionEvent('tool.start', { 'session.tool_name': toolName });
        nextActivity = { kind: 'tool', label: mapToolLabel(toolName) };
      } else if (event.type === 'tool.execution_complete') {
        const succeeded = data['success'] === true;
        const errInfo = extractToolErrorInfo(data['error']);
        const label = toolName ?? 'tool';
        addSessionEvent('tool.complete', {
          'session.tool_name': label,
          'session.tool_success': succeeded,
        });
        recordLocalToolCall(label, succeeded);
        if (succeeded) {
          consecutiveToolFailures = 0;
        } else {
          if (!guardRejectedForEvent) {
            counters.incrementTotalFailedTools();
            consecutiveToolFailures += 1;
            const isNativeOrchestratorError = NATIVE_PERMISSION_ORCHESTRATOR_ERROR.test(
              errInfo.message,
            );
            if (
              (isNativeOrchestratorError || consecutiveToolFailures >= maxToolFailures) &&
              !counters.getCircuitBreak()
            ) {
              const failure: CircuitBreakFailure = {
                category: 'tool_error',
                code: isNativeOrchestratorError
                  ? 'LOCAL_PERMISSION_ORCHESTRATOR_ERROR'
                  : 'LOCAL_TOOL_ERROR_LOOP',
                note: isNativeOrchestratorError
                  ? 'Local Copilot session hit a native tool permission orchestrator error.'
                  : 'Local Copilot session exceeded consecutive tool failures.',
                detail: errInfo.message
                  ? bridge.safeRedact(errInfo.message, MAX_DETAIL_CHARS)
                  : null,
              };
              counters.setCircuitBreak(failure);
              addSessionEvent('circuit_break', {
                'session.failure_category': failure.category,
                'error.code': failure.code,
              });
              recordCircuitBreak(failure.category, failure.code);
              attemptController.abort(new Error(failure.note));
            }
          }
        }
      } else if (isRootEvent(event)) {
        if (event.type === 'assistant.turn_start' && !turnStartedRecorded) {
          turnStartedRecorded = true;
          nextActivity = { kind: 'turn_started', label: 'Turn started' };
        } else if (event.type === 'assistant.message') {
          const content = typeof data['content'] === 'string' ? data['content'].trim() : '';
          if (content.length > 0) {
            counters.setLastOutputExcerpt(bridge.safeRedact(content, MAX_EXCERPT_CHARS));
          }
          if (!turnEndedRecorded && isConcludingAssistantMessage(event)) {
            turnEndedRecorded = true;
            nextActivity = { kind: 'turn_ended', label: 'Turn ended' };
          }
        }
      }

      const activityKey = nextActivity ? `${nextActivity.kind}:${nextActivity.label}` : null;
      const shouldRecordActivity = activityKey !== null && activityKey !== lastActivityKey;
      const at = now();
      const shouldHeartbeat =
        shouldRecordActivity || at - lastHeartbeatAt >= HEARTBEAT_THROTTLE_MS;
      if (!shouldHeartbeat) return;

      lastHeartbeatAt = at;
      if (shouldRecordActivity && activityKey !== null) lastActivityKey = activityKey;
      const excerpt = counters.getLastOutputExcerpt();
      store.atomic(() => {
        store.updateLocalTurn(input.sessionRowId, {
          heartbeatAt: at,
          toolCallCount: counters.getTotalToolCalls(),
          failedToolCount: counters.getTotalFailedTools(),
          ...(excerpt !== null && { lastOutputExcerpt: excerpt }),
        });
        store.updateSession(input.sessionRowId, { observedAt: at });
        if (shouldRecordActivity && nextActivity !== null) {
          store.addActivity(input.runId, nextActivity.kind, nextActivity.label, input.pieceId);
        }
      });
    } catch {
      // Never let event observer errors crash the SDK session emitter.
    }
  });

  return {
    unsubscribe,
    ensureTurnEndedRecorded(): void {
      if (!turnEndedRecorded) {
        turnEndedRecorded = true;
        const endKey = 'turn_ended:Turn ended';
        if (lastActivityKey !== endKey) {
          lastActivityKey = endKey;
          store.addActivity(input.runId, 'turn_ended', 'Turn ended', input.pieceId);
        }
      }
    },
  };
}
