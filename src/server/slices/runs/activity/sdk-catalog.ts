import { createHash } from 'node:crypto';
import type { ActivityCategory, ActivityStatus } from '../../../../shared/slices/runs/constants.js';
import {
  INCOMPLETE_SENSITIVE_TAIL_PATTERNS,
  MAX_EVENT_ID_CHARS,
  MAX_SEEN_COALESCED_ORIGINS,
  MAX_SHELL_OUTPUT_CHUNKS_PER_TOOL,
  MAX_STREAM_CARRY_CHARS,
  SHELL_OUTPUT_FLUSH_CHARS,
  SHELL_OUTPUT_FLUSH_MS,
  SHELL_OUTPUT_MAX_HOLD_MS,
} from './constants.js';
import { redactAndTruncate, redactSecrets } from '../../../core/security/activity-redact.js';
import type { ActivityEventInput, ActivityLevel } from './types.js';

/** Raw untrusted Copilot SDK `SessionEvent` envelope passed into the normalizer. */
export interface RawSdkEvent {
  id?: string | undefined;
  parentId?: string | null | undefined;
  timestamp?: string | undefined;
  agentId?: string | undefined;
  ephemeral?: boolean | undefined;
  type: string;
  data?: Record<string, unknown> | undefined;
}

/** Static classification rule for a known Copilot SDK `SessionEvent` variant. */
export interface SdkEventRule {
  readonly level: ActivityLevel;
  readonly category: ActivityCategory;
  readonly status: ActivityStatus;
  readonly drop?: true;
  readonly coalesce?: true;
}

/**
 * Complete classification of all 158 `SessionEvent` variants in `@github/copilot-sdk@1.0.34`
 * matching spec §5.1 and §5.2 verbatim.
 */
export const SDK_EVENT_CLASSIFICATIONS: Readonly<Record<string, SdkEventRule>> = {
  // --- Dropped per-token streaming deltas (§5.2) ---
  'assistant.message_delta': { level: 5, category: 'message', status: 'running', drop: true },
  'assistant.reasoning_delta': { level: 5, category: 'reasoning', status: 'running', drop: true },
  'assistant.tool_call_delta': { level: 5, category: 'tool', status: 'running', drop: true },
  'assistant.streaming_delta': { level: 5, category: 'message', status: 'running', drop: true },

  // --- Level 1: error ---
  'session.error': { level: 1, category: 'error', status: 'failed' },
  abort: { level: 1, category: 'error', status: 'cancelled' },
  'model.call_failure': { level: 1, category: 'error', status: 'failed' },
  'subagent.failed': { level: 1, category: 'subagent', status: 'failed' },

  // --- Level 2: warn ---
  'session.warning': { level: 2, category: 'context', status: 'info' },
  'session.truncation': { level: 2, category: 'context', status: 'info' },
  'session.session_limits_changed': { level: 2, category: 'context', status: 'info' },
  'session_limits_exhausted.requested': { level: 2, category: 'context', status: 'running' },
  'session_limits_exhausted.completed': { level: 2, category: 'context', status: 'info' },
  'session.mcp_server_needs_reconnect': { level: 2, category: 'mcp', status: 'info' },
  'session.mcp_server_removed': { level: 2, category: 'mcp', status: 'info' },
  'permission.messageAuthorizationDegraded': { level: 2, category: 'permission', status: 'info' },
  'session.permission_recovery': { level: 2, category: 'permission', status: 'info' },
  'session.auto_tier_switch_failed': { level: 2, category: 'lifecycle', status: 'failed' },

  // --- Level 3: info ---
  'session.start': { level: 3, category: 'lifecycle', status: 'running' },
  'session.resume': { level: 3, category: 'lifecycle', status: 'running' },
  'session.task_complete': { level: 3, category: 'lifecycle', status: 'succeeded' },
  'session.shutdown': { level: 3, category: 'lifecycle', status: 'info' },
  'session.model_change': { level: 3, category: 'lifecycle', status: 'info' },
  'session.mode_changed': { level: 3, category: 'lifecycle', status: 'info' },
  'session.plan_changed': { level: 3, category: 'lifecycle', status: 'info' },
  'session.todos_changed': { level: 3, category: 'lifecycle', status: 'info' },
  'session.workspace_file_changed': { level: 3, category: 'lifecycle', status: 'info' },
  'workflow.run_started': { level: 3, category: 'lifecycle', status: 'running' },
  'workflow.run_settled': { level: 3, category: 'lifecycle', status: 'succeeded' },

  'tool.execution_start': { level: 3, category: 'tool', status: 'running' },
  'tool.execution_complete': { level: 3, category: 'tool', status: 'succeeded' },
  'tool.user_requested': { level: 3, category: 'tool', status: 'running' },

  'subagent.started': { level: 3, category: 'subagent', status: 'running' },
  'subagent.completed': { level: 3, category: 'subagent', status: 'succeeded' },
  'subagent.selected': { level: 3, category: 'subagent', status: 'info' },

  'session.skills_loaded': { level: 3, category: 'skill', status: 'info' },
  'skill.invoked': { level: 3, category: 'skill', status: 'info' },

  'assistant.turn_start': { level: 3, category: 'message', status: 'running' },
  'assistant.turn_end': { level: 3, category: 'message', status: 'succeeded' },
  'assistant.message': { level: 3, category: 'message', status: 'info' },
  'assistant.intent': { level: 3, category: 'message', status: 'info' },
  'user.message': { level: 3, category: 'message', status: 'info' },
  'user_input.requested': { level: 3, category: 'message', status: 'running' },
  'user_input.completed': { level: 3, category: 'message', status: 'succeeded' },

  'permission.requested': { level: 3, category: 'permission', status: 'running' },
  'permission.completed': { level: 3, category: 'permission', status: 'succeeded' },

  'session.mcp_servers_loaded': { level: 3, category: 'mcp', status: 'info' },
  'session.mcp_server_status_changed': { level: 3, category: 'mcp', status: 'info' },
  'mcp_app.tool_call_complete': { level: 3, category: 'mcp', status: 'succeeded' },

  // --- Level 4: debug ---
  'assistant.reasoning': { level: 4, category: 'reasoning', status: 'info' },

  'assistant.usage': { level: 4, category: 'usage', status: 'info' },
  'session.usage_info': { level: 4, category: 'usage', status: 'info' },
  'session.usage_checkpoint': { level: 4, category: 'usage', status: 'info' },

  'session.compaction_start': { level: 4, category: 'context', status: 'running' },
  'session.compaction_summarized': { level: 4, category: 'context', status: 'info' },
  'session.compaction_complete': { level: 4, category: 'context', status: 'succeeded' },
  'session.info': { level: 4, category: 'context', status: 'info' },
  'instruction.update': { level: 4, category: 'context', status: 'info' },
  'system.notification': { level: 4, category: 'context', status: 'info' },

  'hook.start': { level: 4, category: 'hook', status: 'running' },
  'hook.end': { level: 4, category: 'hook', status: 'succeeded' },

  'tool.execution_progress': { level: 4, category: 'tool', status: 'running' },
  'tool_search.activated': { level: 4, category: 'tool', status: 'info' },
  'external_tool.requested': { level: 4, category: 'tool', status: 'running' },
  'external_tool.completed': { level: 4, category: 'tool', status: 'succeeded' },
  'command.queued': { level: 4, category: 'tool', status: 'running' },
  'command.execute': { level: 4, category: 'tool', status: 'running' },
  'command.completed': { level: 4, category: 'tool', status: 'succeeded' },

  'subagent.configured': { level: 4, category: 'subagent', status: 'info' },
  'subagent.deselected': { level: 4, category: 'subagent', status: 'info' },

  'session.mcp_server_tools_loaded': { level: 4, category: 'mcp', status: 'info' },
  'mcp.oauth_required': { level: 4, category: 'mcp', status: 'info' },
  'mcp.oauth_completed': { level: 4, category: 'mcp', status: 'succeeded' },
  'mcp.oauth_recovery_completed': { level: 4, category: 'mcp', status: 'succeeded' },
  'mcp.headers_refresh_required': { level: 4, category: 'mcp', status: 'info' },
  'mcp.headers_refresh_completed': { level: 4, category: 'mcp', status: 'succeeded' },
  'mcp.tools.list_changed': { level: 4, category: 'mcp', status: 'info' },
  'mcp.resources.list_changed': { level: 4, category: 'mcp', status: 'info' },
  'mcp.prompts.list_changed': { level: 4, category: 'mcp', status: 'info' },

  'session.tools_updated': { level: 4, category: 'lifecycle', status: 'info' },
  'session.custom_agents_updated': { level: 4, category: 'lifecycle', status: 'info' },
  'session.extensions_loaded': { level: 4, category: 'lifecycle', status: 'info' },
  'session.background_tasks_changed': { level: 4, category: 'lifecycle', status: 'info' },
  'session.completion_receipt': { level: 4, category: 'lifecycle', status: 'info' },
  'session.model_deselected': { level: 4, category: 'lifecycle', status: 'info' },
  'model.call_finished': { level: 4, category: 'lifecycle', status: 'succeeded' },
  'elicitation.requested': { level: 4, category: 'lifecycle', status: 'running' },
  'elicitation.completed': { level: 4, category: 'lifecycle', status: 'succeeded' },
  'sampling.requested': { level: 4, category: 'lifecycle', status: 'running' },
  'sampling.completed': { level: 4, category: 'lifecycle', status: 'succeeded' },
  'exit_plan_mode.requested': { level: 4, category: 'lifecycle', status: 'running' },
  'exit_plan_mode.completed': { level: 4, category: 'lifecycle', status: 'succeeded' },
  'human_response.recorded': { level: 4, category: 'lifecycle', status: 'info' },
  'capabilities.changed': { level: 4, category: 'lifecycle', status: 'info' },
  'commands.changed': { level: 4, category: 'lifecycle', status: 'info' },

  // --- Level 5: trace ---
  'tool.shell_output': { level: 5, category: 'tool', status: 'running', coalesce: true },
  'tool.execution_partial_result': {
    level: 5,
    category: 'tool',
    status: 'running',
    coalesce: true,
  },
  'assistant.server_tool_progress': { level: 5, category: 'tool', status: 'running' },
  'assistant.message_start': { level: 5, category: 'message', status: 'running' },
  'hook.progress': { level: 5, category: 'hook', status: 'running' },

  'permission.carriedForward': { level: 5, category: 'permission', status: 'info' },
  'permission.messageAuthorization': { level: 5, category: 'permission', status: 'info' },
  'permission.messageAuthorizationRead': { level: 5, category: 'permission', status: 'info' },
  'permission.assentDetected': { level: 5, category: 'permission', status: 'info' },
  'permission.contextualAuthorization': { level: 5, category: 'permission', status: 'info' },
  'session.permissions_changed': { level: 5, category: 'permission', status: 'info' },

  'session.quota_observation': { level: 5, category: 'context', status: 'info' },
  'session.context_changed': { level: 5, category: 'context', status: 'info' },
  'session.context_cleared': { level: 5, category: 'context', status: 'info' },
  'session.handoff': { level: 5, category: 'context', status: 'info' },
  'session.snapshot_rewind': { level: 5, category: 'context', status: 'info' },
  'session.binary_asset': { level: 5, category: 'context', status: 'info' },
  'session.indexed_search': { level: 5, category: 'context', status: 'info' },
  'pending_messages.modified': { level: 5, category: 'context', status: 'info' },
  'system.message': { level: 5, category: 'context', status: 'info' },
  'ide.connection_changed': { level: 5, category: 'context', status: 'info' },
  'ide.selection_changed': { level: 5, category: 'context', status: 'info' },
  'ide.add_file_reference': { level: 5, category: 'context', status: 'info' },
  'ide.elicitation_complete': { level: 5, category: 'context', status: 'info' },
  'session.extensions.attachments_pushed': { level: 5, category: 'context', status: 'info' },

  'session.idle': { level: 5, category: 'lifecycle', status: 'info' },
  'assistant.idle': { level: 5, category: 'lifecycle', status: 'info' },
  'auto_mode_switch.requested': { level: 5, category: 'lifecycle', status: 'running' },
  'auto_mode_switch.completed': { level: 5, category: 'lifecycle', status: 'succeeded' },
  'auto_mode_recovery_consent.requested': { level: 5, category: 'lifecycle', status: 'running' },
  'auto_mode_recovery_consent.completed': { level: 5, category: 'lifecycle', status: 'succeeded' },
  'auto_mode_recovery.outcome': { level: 5, category: 'lifecycle', status: 'info' },
  'session.auto_mode_resolved': { level: 5, category: 'lifecycle', status: 'info' },
  'session.auto_tier_recommendation': { level: 5, category: 'lifecycle', status: 'info' },
  'session.mode_notice_delivered': { level: 5, category: 'lifecycle', status: 'info' },
  'session.title_changed': { level: 5, category: 'lifecycle', status: 'info' },
  'session.remote_steerable_changed': { level: 5, category: 'lifecycle', status: 'info' },
  'session.journal_link': { level: 5, category: 'lifecycle', status: 'info' },
  'session.custom_notification': { level: 5, category: 'lifecycle', status: 'info' },
  'session.schedule_created': { level: 5, category: 'lifecycle', status: 'info' },
  'session.schedule_cancelled': { level: 5, category: 'lifecycle', status: 'cancelled' },
  'session.schedule_rearmed': { level: 5, category: 'lifecycle', status: 'info' },
  'session.autopilot_stopped': { level: 5, category: 'lifecycle', status: 'info' },
  'session.autopilot_objective_changed': { level: 5, category: 'lifecycle', status: 'info' },
  'session.managed_plugin_progress': { level: 5, category: 'lifecycle', status: 'running' },
  'session.managed_settings_resolved': { level: 5, category: 'lifecycle', status: 'info' },
  'session.managed_settings_enforced': { level: 5, category: 'lifecycle', status: 'info' },
  'session.fusion_route_started': { level: 5, category: 'lifecycle', status: 'running' },
  'session.fusion_route_failed': { level: 5, category: 'lifecycle', status: 'failed' },
  'session.fusion_resolved': { level: 5, category: 'lifecycle', status: 'info' },
  'session.fusion_completed': { level: 5, category: 'lifecycle', status: 'succeeded' },
  'assistant.fusion_phase_started': { level: 5, category: 'lifecycle', status: 'running' },
  'assistant.fusion_phase_activity': { level: 5, category: 'lifecycle', status: 'running' },
  'assistant.fusion_phase_completed': { level: 5, category: 'lifecycle', status: 'succeeded' },
  'assistant.fusion_phase_failed': { level: 5, category: 'lifecycle', status: 'failed' },
  'workflow.run_updated': { level: 5, category: 'lifecycle', status: 'running' },
  'session.canvas.opened': { level: 5, category: 'lifecycle', status: 'info' },
  'session.canvas.registry_changed': { level: 5, category: 'lifecycle', status: 'info' },
  'session.canvas.closed': { level: 5, category: 'lifecycle', status: 'info' },
  'session.canvas.unavailable': { level: 5, category: 'lifecycle', status: 'info' },
  'session.canvas.recorded': { level: 5, category: 'lifecycle', status: 'info' },
  'session.canvas.removed': { level: 5, category: 'lifecycle', status: 'info' },
  'ui.ephemeral_query': { level: 5, category: 'lifecycle', status: 'info' },
};

/** Correlation ID prefixes grouped by request/response SDK event pairs. */
export const REQUEST_PREFIX_BY_EVENT: Readonly<Record<string, string>> = {
  'permission.requested': 'perm',
  'permission.completed': 'perm',
  'external_tool.requested': 'external_tool',
  'external_tool.completed': 'external_tool',
  'command.queued': 'command',
  'command.execute': 'command',
  'command.completed': 'command',
  'user_input.requested': 'user_input',
  'user_input.completed': 'user_input',
  'elicitation.requested': 'elicitation',
  'elicitation.completed': 'elicitation',
  'sampling.requested': 'sampling',
  'sampling.completed': 'sampling',
};

/** Finds the start index of an incomplete trailing credential or PEM block in streaming output, or `null` when clean. */
export function findIncompleteSensitiveSpanStart(text: string): number | null {
  const beginIdx = text.lastIndexOf('-----BEGIN ');
  if (beginIdx !== -1 && text.indexOf('-----END ', beginIdx) === -1) {
    return beginIdx;
  }
  const lineStart = text.lastIndexOf('\n') + 1;
  const tail = text.slice(lineStart);
  if (tail.length === 0) return null;

  let earliest: number | null = null;
  for (const pattern of INCOMPLETE_SENSITIVE_TAIL_PATTERNS) {
    const match = pattern.exec(tail);
    if (match !== null) {
      const idx = lineStart + match.index;
      if (earliest === null || idx < earliest) earliest = idx;
    }
  }
  return earliest;
}

/** Derives a stable correlation `eventId` (`tool:*`, `subagent:*`, `hook:*`, `perm:*`, etc.) for an SDK event. */
export function deriveSdkEventId(
  type: string,
  event: RawSdkEvent,
  data: Record<string, unknown>,
  makeFallback: (sdkType: string, timestamp: string | undefined) => string,
): string {
  const asNonEmpty = (v: unknown): string | undefined =>
    typeof v === 'string' && v.length > 0 ? v : undefined;
  const clamp = (v: string): string => (v.length <= MAX_EVENT_ID_CHARS ? v : v.slice(0, MAX_EVENT_ID_CHARS));

  const toolCallId = asNonEmpty(data['toolCallId']);
  if (
    toolCallId &&
    (type === 'tool.execution_start' ||
      type === 'tool.execution_progress' ||
      type === 'tool.execution_complete' ||
      type === 'tool.user_requested' ||
      type === 'tool.shell_output' ||
      type === 'tool.execution_partial_result')
  ) {
    return clamp(`tool:${toolCallId}`);
  }
  if (
    toolCallId &&
    (type === 'subagent.started' || type === 'subagent.completed' || type === 'subagent.failed')
  ) {
    return clamp(`subagent:${toolCallId}`);
  }
  if (type === 'hook.start' || type === 'hook.progress' || type === 'hook.end') {
    const hookId = asNonEmpty(data['hookInvocationId']);
    if (hookId) return clamp(`hook:${hookId}`);
  }
  if (
    type === 'session.compaction_start' ||
    type === 'session.compaction_summarized' ||
    type === 'session.compaction_complete'
  ) {
    const attemptId = asNonEmpty(data['compactionAttemptId']) ?? asNonEmpty(event.id);
    if (attemptId) return clamp(`compaction:${attemptId}`);
  }
  const reqPrefix = REQUEST_PREFIX_BY_EVENT[type];
  if (reqPrefix) {
    const reqId = asNonEmpty(data['requestId']);
    if (reqId) return clamp(`${reqPrefix}:${reqId}`);
  }
  if (
    type === 'workflow.run_started' ||
    type === 'workflow.run_updated' ||
    type === 'workflow.run_settled'
  ) {
    const wfId = asNonEmpty(data['workflowRunId']) ?? asNonEmpty(data['runId']);
    if (wfId) return clamp(`workflow:${wfId}`);
  }
  const rawId = asNonEmpty(event.id);
  if (rawId) return clamp(`sdk:${rawId}`);
  return makeFallback(type, event.timestamp);
}

/** Callback signature used by the shell coalescer to construct an {@link ActivityEventInput}. */
export type BuildNormalizedEventFn = (params: {
  eventId: string;
  sourceVersion?: string | null | undefined;
  parentEventId: string | null;
  sdkType: string;
  category: ActivityCategory;
  level: ActivityLevel;
  status: ActivityStatus;
  title: string;
  payload: Record<string, unknown>;
  occurredAt: number;
  secrets: readonly string[] | undefined;
}) => ActivityEventInput;

interface ShellOutputBuffer {
  toolCallId: string;
  sdkType: string;
  stream?: string;
  text: string;
  chunkCount: number;
  originIds: string[];
  firstAt: number;
  occurredAt: number;
  parentEventId: string | null;
}

/** Creates the per-session streaming shell-output and partial-result coalescer. */
export function createShellOutputCoalescer(deps: {
  sessionRowId: string;
  now: () => number;
  getSecrets: () => readonly string[] | undefined;
  shellChunkCounts: Map<string, number>;
  shellStreamCarry: Map<string, string>;
  resolveParentEventId: (
    event: RawSdkEvent,
    data: Record<string, unknown>,
    selfEventId: string,
  ) => string | null;
  boundedVersionKey: (raw: string) => string;
  buildEvent: BuildNormalizedEventFn;
}) {
  const shellBuffers = new Map<string, ShellOutputBuffer>();
  const seenCoalescedOrigins = new Set<string>();

  const nonEmpty = (v: unknown): string | undefined =>
    typeof v === 'string' && v.length > 0 ? v : undefined;

  function redactStreamingShellText(
    ctxKey: string,
    emitText: string,
    secrets: readonly string[] | undefined,
  ): { text: string; truncated: boolean; originalChars?: number } {
    const carry = deps.shellStreamCarry.get(ctxKey) ?? '';
    let redacted: string;
    if (carry.length > 0) {
      const combined = redactSecrets(carry + emitText, secrets);
      const redactedCarry = redactSecrets(carry, secrets);
      redacted = combined.startsWith(redactedCarry)
        ? combined.slice(redactedCarry.length)
        : combined;
    } else {
      redacted = redactSecrets(emitText, secrets);
    }
    const carryCandidate =
      carry.length > 0 && !emitText.includes('\n') ? carry + emitText : emitText;
    const tailStart = findIncompleteSensitiveSpanStart(carryCandidate);
    if (tailStart !== null) {
      deps.shellStreamCarry.set(
        ctxKey,
        carryCandidate.slice(tailStart).slice(-MAX_STREAM_CARRY_CHARS),
      );
    } else {
      deps.shellStreamCarry.delete(ctxKey);
    }
    return redactAndTruncate(redacted, {
      maxChars: SHELL_OUTPUT_FLUSH_CHARS,
      ...(secrets ? { knownSecrets: secrets } : {}),
    });
  }

  function coalescedOriginKey(sdkType: string, event: RawSdkEvent, data: Record<string, unknown>) {
    const toolCallId = nonEmpty(data['toolCallId']) ?? nonEmpty(event.id) ?? 'unknown';
    const rawOriginId =
      nonEmpty(event.id) ??
      (typeof data['sequence'] === 'number' && Number.isFinite(data['sequence'])
        ? `seq:${data['sequence']}`
        : undefined);
    return {
      toolCallId,
      rawOriginId,
      seenKey: rawOriginId !== undefined ? `${toolCallId}\0${sdkType}\0${rawOriginId}` : null,
    };
  }

  function emitShellBuffer(buf: ShellOutputBuffer, final = true): ActivityEventInput | null {
    const nowMs = deps.now();
    let emitText = buf.text;
    let emitOriginIds = buf.originIds;
    const emitChunkCount = buf.chunkCount;
    let retainedTail: string | null = null;

    if (!final && buf.sdkType === 'tool.shell_output') {
      const spanStart = findIncompleteSensitiveSpanStart(buf.text);
      if (spanStart !== null) {
        const heldChars = buf.text.length - spanStart;
        const withinHoldWindow = nowMs - buf.firstAt < SHELL_OUTPUT_MAX_HOLD_MS;
        if (spanStart === 0 && withinHoldWindow && buf.text.length < SHELL_OUTPUT_FLUSH_CHARS) {
          return null;
        }
        if (spanStart > 0 && heldChars < SHELL_OUTPUT_FLUSH_CHARS) {
          emitText = buf.text.slice(0, spanStart);
          retainedTail = buf.text.slice(spanStart);
          emitOriginIds = buf.originIds.map((id) => `${id}:head`);
        }
      }
    }

    if (retainedTail !== null) {
      buf.text = retainedTail;
      buf.chunkCount = 1;
      buf.firstAt = nowMs;
      buf.originIds = buf.originIds.slice(-1);
    } else {
      shellBuffers.delete(buf.toolCallId);
    }

    const chunkOrdinal = (deps.shellChunkCounts.get(buf.toolCallId) ?? 0) + 1;
    deps.shellChunkCounts.set(buf.toolCallId, chunkOrdinal);

    const secrets = deps.getSecrets();
    const ctxKey = `${buf.toolCallId}\0${buf.stream ?? ''}`;
    const bounded =
      buf.sdkType === 'tool.shell_output'
        ? redactStreamingShellText(ctxKey, emitText, secrets)
        : redactAndTruncate(emitText, {
            maxChars: SHELL_OUTPUT_FLUSH_CHARS,
            ...(secrets ? { knownSecrets: secrets } : {}),
          });
    const payload: Record<string, unknown> = {
      toolCallId: buf.toolCallId,
      chunkCount: emitChunkCount,
      detail: bounded.text,
      ...(buf.stream ? { stream: buf.stream } : {}),
      ...(bounded.truncated ? { truncated: true, originalChars: bounded.originalChars } : {}),
    };

    const originMaterial =
      emitOriginIds.length > 0
        ? emitOriginIds.join('\0')
        : `${buf.firstAt}\0${buf.occurredAt}\0${emitChunkCount}\0${emitText}`;
    const originDigest = createHash('sha256').update(originMaterial).digest('hex').slice(0, 24);
    const sourceVersion = deps.boundedVersionKey(
      emitOriginIds.length > 0
        ? `sdk:${deps.sessionRowId}:shell:${buf.toolCallId}:${buf.sdkType}:${buf.stream ?? 'default'}:${originDigest}`
        : `sdk:${deps.sessionRowId}:shell:${buf.toolCallId}:${buf.sdkType}:${buf.stream ?? 'default'}:c${chunkOrdinal}:${originDigest}`,
    );
    const suffix = (buf.stream ?? buf.toolCallId).trim();

    return deps.buildEvent({
      eventId: `tool:${buf.toolCallId}`,
      sourceVersion,
      parentEventId: buf.parentEventId,
      sdkType: buf.sdkType,
      category: 'tool',
      level: 5,
      status: 'running',
      title: suffix ? `${buf.sdkType} · ${suffix}` : buf.sdkType,
      payload,
      occurredAt: buf.occurredAt,
      secrets,
    });
  }

  return {
    ingestChunk(
      sdkType: string,
      event: RawSdkEvent,
      data: Record<string, unknown>,
      occurredAt: number,
    ): ActivityEventInput[] {
      const rawText =
        sdkType === 'tool.shell_output' ? nonEmpty(data['text']) : nonEmpty(data['partialOutput']);
      if (!rawText) return [];

      const { toolCallId, rawOriginId, seenKey } = coalescedOriginKey(sdkType, event, data);
      if (seenKey !== null && seenCoalescedOrigins.has(seenKey)) return [];
      if ((deps.shellChunkCounts.get(toolCallId) ?? 0) >= MAX_SHELL_OUTPUT_CHUNKS_PER_TOOL) {
        return [];
      }
      if (seenKey !== null) {
        seenCoalescedOrigins.add(seenKey);
        if (seenCoalescedOrigins.size > MAX_SEEN_COALESCED_ORIGINS) {
          const oldest = seenCoalescedOrigins.values().next().value as string | undefined;
          if (oldest !== undefined) seenCoalescedOrigins.delete(oldest);
        }
      }

      const stream = nonEmpty(data['stream']);
      const nowMs = deps.now();
      const out: ActivityEventInput[] = [];
      const existing = shellBuffers.get(toolCallId);
      if (existing) {
        if (existing.sdkType === sdkType && existing.stream === stream) {
          existing.text =
            sdkType === 'tool.execution_partial_result' ? rawText : existing.text + rawText;
          existing.chunkCount += 1;
          if (rawOriginId) existing.originIds.push(rawOriginId);
          existing.occurredAt = occurredAt;
          if (
            nowMs - existing.firstAt >= SHELL_OUTPUT_FLUSH_MS ||
            existing.text.length >= SHELL_OUTPUT_FLUSH_CHARS
          ) {
            const emitted = emitShellBuffer(existing, false);
            return emitted ? [emitted] : [];
          }
          return [];
        }
        const switched = emitShellBuffer(existing, true);
        if (switched) out.push(switched);
        if ((deps.shellChunkCounts.get(toolCallId) ?? 0) >= MAX_SHELL_OUTPUT_CHUNKS_PER_TOOL) {
          return out;
        }
      }

      const entry: ShellOutputBuffer = {
        toolCallId,
        sdkType,
        text: rawText,
        chunkCount: 1,
        originIds: rawOriginId ? [rawOriginId] : [],
        firstAt: nowMs,
        occurredAt,
        parentEventId: deps.resolveParentEventId(event, data, `tool:${toolCallId}`),
        ...(stream ? { stream } : {}),
      };
      shellBuffers.set(toolCallId, entry);

      if (entry.text.length >= SHELL_OUTPUT_FLUSH_CHARS) {
        const emitted = emitShellBuffer(entry, false);
        if (emitted) out.push(emitted);
      }
      return out;
    },
    flushForToolCall(toolCallId: string): ActivityEventInput | null {
      const pending = shellBuffers.get(toolCallId);
      return pending ? emitShellBuffer(pending, true) : null;
    },
    flushAll(): ActivityEventInput[] {
      const results: ActivityEventInput[] = [];
      for (const buf of [...shellBuffers.values()]) {
        const emitted = emitShellBuffer(buf, true);
        if (emitted) results.push(emitted);
      }
      return results;
    },
    flushExpired(refNow: number): ActivityEventInput[] {
      const results: ActivityEventInput[] = [];
      for (const buf of [...shellBuffers.values()]) {
        if (refNow - buf.firstAt >= SHELL_OUTPUT_FLUSH_MS) {
          const emitted = emitShellBuffer(buf, false);
          if (emitted) results.push(emitted);
        }
      }
      return results;
    },
    nextFlushDelayMs(refNow: number): number | null {
      if (shellBuffers.size === 0) return null;
      let minDelay = Number.POSITIVE_INFINITY;
      for (const buf of shellBuffers.values()) {
        const isHeldSensitive =
          buf.sdkType === 'tool.shell_output' &&
          findIncompleteSensitiveSpanStart(buf.text) === 0 &&
          buf.text.length < SHELL_OUTPUT_FLUSH_CHARS;
        const targetMs = isHeldSensitive ? SHELL_OUTPUT_MAX_HOLD_MS : SHELL_OUTPUT_FLUSH_MS;
        const remaining = Math.max(0, targetMs - (refNow - buf.firstAt));
        if (remaining < minDelay) minDelay = remaining;
      }
      return Number.isFinite(minDelay) ? minDelay : null;
    },
    isDuplicate(sdkType: string, event: RawSdkEvent, data: Record<string, unknown>): boolean {
      const { seenKey } = coalescedOriginKey(sdkType, event, data);
      return seenKey !== null && seenCoalescedOrigins.has(seenKey);
    },
  };
}
