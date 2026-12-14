import { createHash } from 'node:crypto';
import {
  MAX_ACTIVITY_PAYLOAD_JSON_CHARS,
  fitActivityPayload,
  maxConsoleInlineChars,
  redactAndTruncate,
  redactSecrets,
} from './redact.js';
import type {
  ActivityCategory,
  ActivityEventInput,
  ActivityLevel,
  ActivityStatus,
} from './types.js';

export const SHELL_OUTPUT_FLUSH_MS = 500;
const SHELL_OUTPUT_MAX_HOLD_MS = 5_000;
export const SHELL_OUTPUT_FLUSH_CHARS = 4_000;
export const MAX_SHELL_OUTPUT_CHUNKS_PER_TOOL = 20;
const MAX_STREAM_CARRY_CHARS = 256;

const INCOMPLETE_SENSITIVE_TAIL_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s;,({])(?:export\s+)?(?:[A-Za-z0-9_.-]{0,64}(?:api[_-]?key|secret(?:[_-]?key)?|password|passwd|passphrase|private[_-]?key|token|signing[_-]?key|credentials?))\s*=\s*(?:["'][^"'\r\n]*|[^\s"'`,;)}\]\\]*)$/i,
  /(?:\\?["'])?\b(?:Authorization|x-api-key|api-key|x-auth-token|x-access-token|proxy-authorization|set-cookie|cookie)(?:\\?["'])?\s*:\s*[^\r\n]*$/i,
  /(?:\\?")(?:[a-z0-9_-]{0,64}(?:password|passwd|passphrase|secret|secret[_-]?key|api[_-]?key|private[_-]?key|token)|pwd|signing[_-]?key|client[_-]?assertion|credentials?|set[_-]?cookie|cookie|authorization)(?:\\?")\s*:\s*(?:\\?")?(?:\\.|[^"\r\n\\])*$/i,
  /[?&](?:token|access_token|refresh_token|oauth_token|auth_token|id_token|client_secret|key|api_key|apikey|secret|password|passwd|passphrase|private_key|sig|signature|auth|credential)=[^&\s\r\n]*$/i,
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s@:?#]+:[^/\s@\r\n]*$/i,
  /\b(?:gh[pousr]_[A-Za-z0-9_]*|github_pat_[A-Za-z0-9_]*|eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*){0,2})$/,
];

function findIncompleteSensitiveSpanStart(text: string): number | null {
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

const MAX_EVENT_ID_CHARS = 256;
const MAX_SDK_TYPE_CHARS = 128;
const MAX_TITLE_CHARS = 300;
const SUMMARY_MAX_CHARS = 240;

export interface RawSdkEvent {
  id?: string | undefined;
  parentId?: string | null | undefined;
  timestamp?: string | undefined;
  agentId?: string | undefined;
  ephemeral?: boolean | undefined;
  type: string;
  data?: Record<string, unknown> | undefined;
}

export interface SdkEventRule {
  readonly level: ActivityLevel;
  readonly category: ActivityCategory;
  readonly status: ActivityStatus;
  readonly drop?: true;
  readonly coalesce?: true;
}

export interface SdkEventNormalizerOptions {
  runId: string;
  sessionRowId: string;
  pieceId: string | null;
  runtimeSource: 'factory_managed' | 'byoc';
  knownSecrets?: (() => readonly string[]) | undefined;
  now?: (() => number) | undefined;
}

const MAX_SEEN_COALESCED_ORIGINS = 10_000;

export interface SdkEventNormalizer {
  ingest(event: RawSdkEvent): ActivityEventInput[];
  flush(): ActivityEventInput[];
  flushExpired(atMs?: number): ActivityEventInput[];
  nextFlushDelayMs(atMs?: number): number | null;
  isDuplicateCoalesced(event: RawSdkEvent): boolean;
}

// Complete classification of all 158 SessionEvent variants in @github/copilot-sdk@1.0.34
// matching spec §5.1 and §5.2 verbatim.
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

const REQUEST_PREFIX_BY_EVENT: Readonly<Record<string, string>> = {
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

interface ExtractedFields {
  level: ActivityLevel;
  status: ActivityStatus;
  title: string;
  payload: Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const filtered = value.filter((item): item is string => typeof item === 'string');
  return filtered.length > 0 ? filtered : undefined;
}

function clampString(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

function parseTimestamp(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function redactBounded(
  text: string,
  maxChars: number,
  secrets: readonly string[] | undefined,
): { text: string; truncated: boolean; originalChars?: number } {
  return redactAndTruncate(text, secrets ? { maxChars, knownSecrets: secrets } : { maxChars });
}

function summarizeText(
  text: string,
  maxChars: number,
  secrets: readonly string[] | undefined,
): string {
  const source = text.trim().split(/\r?\n/, 1)[0] ?? '';
  return redactBounded(source, maxChars, secrets).text;
}

function summarizeValue(
  value: unknown,
  secrets: readonly string[] | undefined,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    return redactBounded(value, maxConsoleInlineChars, secrets).text;
  }
  const safe = fitActivityPayload({ v: value }, Number.MAX_SAFE_INTEGER, secrets);
  const serialized = JSON.stringify(safe['v']);
  return serialized === undefined
    ? undefined
    : redactBounded(serialized, maxConsoleInlineChars, secrets).text;
}

function pickScalars(
  data: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const val = data[key];
    if (
      typeof val === 'string' ||
      typeof val === 'boolean' ||
      (typeof val === 'number' && Number.isFinite(val))
    ) {
      out[key] = val;
    }
  }
  return out;
}

function extractSafeScalars(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(data)) {
    if (
      typeof val === 'string' ||
      typeof val === 'boolean' ||
      (typeof val === 'number' && Number.isFinite(val))
    ) {
      out[key] = val;
    }
  }
  return out;
}

function extractErrorMessage(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (isPlainRecord(value)) return asString(value['message']);
  return undefined;
}

function formatDefaultTitle(sdkType: string, suffix?: string): string {
  const cleanSuffix = suffix?.trim();
  return cleanSuffix ? `${sdkType} · ${cleanSuffix}` : sdkType;
}

export function createSdkEventNormalizer(options: SdkEventNormalizerOptions): SdkEventNormalizer {
  const now = options.now ?? (() => Date.now());
  const subagentToolCallIds = new Set<string>();
  const activeSubagentByAgentId = new Map<string, string>();
  const toolNameByCallId = new Map<string, string>();
  const toolStartedAtByCallId = new Map<string, number>();
  const toolParentByCallId = new Map<string, string>();
  const shellBuffers = new Map<string, ShellOutputBuffer>();
  const shellChunkCounts = new Map<string, number>();
  const shellStreamCarry = new Map<string, string>();
  const seenCoalescedOrigins = new Set<string>();
  let fallbackCounter = 0;

  function redactStreamingShellText(
    ctxKey: string,
    emitText: string,
    secrets: readonly string[] | undefined,
  ): { text: string; truncated: boolean; originalChars?: number } {
    const carry = shellStreamCarry.get(ctxKey) ?? '';
    let redacted: string;
    if (carry.length > 0) {
      const combined = redactSecrets(carry + emitText, secrets);
      const redactedCarry = redactSecrets(carry, secrets);
      if (combined.startsWith(redactedCarry)) {
        redacted = combined.slice(redactedCarry.length);
      } else {
        redacted = combined;
      }
    } else {
      redacted = redactSecrets(emitText, secrets);
    }

    const carryCandidate =
      carry.length > 0 && !emitText.includes('\n') ? carry + emitText : emitText;
    const tailStart = findIncompleteSensitiveSpanStart(carryCandidate);
    if (tailStart !== null) {
      shellStreamCarry.set(ctxKey, carryCandidate.slice(tailStart).slice(-MAX_STREAM_CARRY_CHARS));
    } else {
      shellStreamCarry.delete(ctxKey);
    }

    return redactAndTruncate(redacted, {
      maxChars: SHELL_OUTPUT_FLUSH_CHARS,
      ...(secrets ? { knownSecrets: secrets } : {}),
    });
  }

  function coalescedOriginKey(
    sdkType: string,
    event: RawSdkEvent,
    data: Record<string, unknown>,
  ): { toolCallId: string; rawOriginId: string | undefined; seenKey: string | null } {
    const toolCallId = asString(data['toolCallId']) ?? asString(event.id) ?? 'unknown';
    const rawOriginId =
      asString(event.id) ??
      (typeof data['sequence'] === 'number' && Number.isFinite(data['sequence'])
        ? `seq:${data['sequence']}`
        : undefined);
    return {
      toolCallId,
      rawOriginId,
      seenKey: rawOriginId !== undefined ? `${toolCallId}\0${sdkType}\0${rawOriginId}` : null,
    };
  }

  function recordSeenCoalescedOrigin(seenKey: string): void {
    seenCoalescedOrigins.add(seenKey);
    if (seenCoalescedOrigins.size > MAX_SEEN_COALESCED_ORIGINS) {
      const oldest = seenCoalescedOrigins.values().next().value as string | undefined;
      if (oldest !== undefined) seenCoalescedOrigins.delete(oldest);
    }
  }

  function getSecrets(): readonly string[] | undefined {
    return options.knownSecrets?.();
  }

  function makeFallbackEventId(sdkType: string, timestamp: string | undefined): string {
    fallbackCounter += 1;
    const digest = createHash('sha256')
      .update(`${options.sessionRowId}:${sdkType}:${timestamp ?? ''}:${fallbackCounter}`)
      .digest('hex')
      .slice(0, 24);
    return `sdk:${digest}`;
  }

  function deriveEventId(type: string, event: RawSdkEvent, data: Record<string, unknown>): string {
    const toolCallId = asString(data['toolCallId']);
    if (
      toolCallId &&
      (type === 'tool.execution_start' ||
        type === 'tool.execution_progress' ||
        type === 'tool.execution_complete' ||
        type === 'tool.user_requested' ||
        type === 'tool.shell_output' ||
        type === 'tool.execution_partial_result')
    ) {
      return clampString(`tool:${toolCallId}`, MAX_EVENT_ID_CHARS);
    }
    if (
      toolCallId &&
      (type === 'subagent.started' ||
        type === 'subagent.completed' ||
        type === 'subagent.failed')
    ) {
      return clampString(`subagent:${toolCallId}`, MAX_EVENT_ID_CHARS);
    }
    if (type === 'hook.start' || type === 'hook.progress' || type === 'hook.end') {
      const hookId = asString(data['hookInvocationId']);
      if (hookId) return clampString(`hook:${hookId}`, MAX_EVENT_ID_CHARS);
    }
    if (
      type === 'session.compaction_start' ||
      type === 'session.compaction_summarized' ||
      type === 'session.compaction_complete'
    ) {
      const attemptId = asString(data['compactionAttemptId']) ?? asString(event.id);
      if (attemptId) return clampString(`compaction:${attemptId}`, MAX_EVENT_ID_CHARS);
    }
    const reqPrefix = REQUEST_PREFIX_BY_EVENT[type];
    if (reqPrefix) {
      const reqId = asString(data['requestId']);
      if (reqId) return clampString(`${reqPrefix}:${reqId}`, MAX_EVENT_ID_CHARS);
    }
    if (
      type === 'workflow.run_started' ||
      type === 'workflow.run_updated' ||
      type === 'workflow.run_settled'
    ) {
      const wfId = asString(data['workflowRunId']) ?? asString(data['runId']);
      if (wfId) return clampString(`workflow:${wfId}`, MAX_EVENT_ID_CHARS);
    }
    const rawId = asString(event.id);
    if (rawId) return clampString(`sdk:${rawId}`, MAX_EVENT_ID_CHARS);
    return makeFallbackEventId(type, event.timestamp);
  }

  function resolveParentEventId(
    event: RawSdkEvent,
    data: Record<string, unknown>,
    selfEventId: string,
  ): string | null {
    const parentToolCallId = asString(data['parentToolCallId']);
    if (parentToolCallId) {
      const candidate = clampString(
        subagentToolCallIds.has(parentToolCallId)
          ? `subagent:${parentToolCallId}`
          : `tool:${parentToolCallId}`,
        MAX_EVENT_ID_CHARS,
      );
      return candidate === selfEventId ? null : candidate;
    }

    const agentId = asString(event.agentId);
    if (agentId) {
      const subToolCallId = activeSubagentByAgentId.get(agentId);
      if (subToolCallId) {
        const candidate = clampString(`subagent:${subToolCallId}`, MAX_EVENT_ID_CHARS);
        return candidate === selfEventId ? null : candidate;
      }
    }

    const toolCallId = asString(data['toolCallId']);
    if (toolCallId) {
      const inherited = toolParentByCallId.get(toolCallId);
      if (inherited && inherited !== selfEventId) return inherited;
    }

    return null;
  }

  function boundedVersionKey(raw: string): string {
    if (raw.length <= MAX_EVENT_ID_CHARS) return raw;
    const digest = createHash('sha256').update(raw).digest('hex').slice(0, 24);
    return `${raw.slice(0, MAX_EVENT_ID_CHARS - 25)}:${digest}`;
  }

  function makeDeliverySourceVersion(sdkType: string, rawEventId: string | undefined): string | null {
    const trimmedId = rawEventId?.trim();
    if (!trimmedId) return null;
    return boundedVersionKey(`sdk:${options.sessionRowId}:${sdkType}:${trimmedId}`);
  }

  function buildEvent(params: {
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
  }): ActivityEventInput {
    const trimmedSdkType = params.sdkType.trim();
    const safeSdkType = clampString(trimmedSdkType || 'unknown', MAX_SDK_TYPE_CHARS);
    const redactedTitle = redactSecrets(params.title, params.secrets).trim();
    const safeTitle = clampString(
      redactedTitle || trimmedSdkType || 'Activity event',
      MAX_TITLE_CHARS,
    );
    return {
      runId: options.runId,
      pieceId: options.pieceId,
      sessionRowId: options.sessionRowId,
      runtimeSource: options.runtimeSource,
      eventId: clampString(params.eventId, MAX_EVENT_ID_CHARS),
      ...(params.sourceVersion !== undefined ? { sourceVersion: params.sourceVersion } : {}),
      parentEventId: params.parentEventId,
      sdkType: safeSdkType,
      category: params.category,
      level: params.level,
      status: params.status,
      title: safeTitle,
      payload: fitActivityPayload(params.payload, MAX_ACTIVITY_PAYLOAD_JSON_CHARS, params.secrets),
      occurredAt: params.occurredAt,
    };
  }

  function emitShellBuffer(buf: ShellOutputBuffer, final = true): ActivityEventInput | null {
    const nowMs = now();
    let emitText = buf.text;
    let emitOriginIds = buf.originIds;
    let emitChunkCount = buf.chunkCount;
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

    const prevCount = shellChunkCounts.get(buf.toolCallId) ?? 0;
    const chunkOrdinal = prevCount + 1;
    shellChunkCounts.set(buf.toolCallId, chunkOrdinal);

    const secrets = getSecrets();
    const ctxKey = `${buf.toolCallId}\0${buf.stream ?? ''}`;
    const bounded =
      buf.sdkType === 'tool.shell_output'
        ? redactStreamingShellText(ctxKey, emitText, secrets)
        : redactBounded(emitText, SHELL_OUTPUT_FLUSH_CHARS, secrets);
    const payload: Record<string, unknown> = {
      toolCallId: buf.toolCallId,
      chunkCount: emitChunkCount,
      detail: bounded.text,
    };
    if (buf.stream) payload['stream'] = buf.stream;
    if (bounded.truncated) {
      payload['truncated'] = true;
      payload['originalChars'] = bounded.originalChars;
    }

    const originMaterial =
      emitOriginIds.length > 0
        ? emitOriginIds.join('\0')
        : `${buf.firstAt}\0${buf.occurredAt}\0${emitChunkCount}\0${emitText}`;
    const originDigest = createHash('sha256').update(originMaterial).digest('hex').slice(0, 24);
    const sourceVersion = boundedVersionKey(
      emitOriginIds.length > 0
        ? `sdk:${options.sessionRowId}:shell:${buf.toolCallId}:${buf.sdkType}:${buf.stream ?? 'default'}:${originDigest}`
        : `sdk:${options.sessionRowId}:shell:${buf.toolCallId}:${buf.sdkType}:${buf.stream ?? 'default'}:c${chunkOrdinal}:${originDigest}`,
    );

    return buildEvent({
      eventId: `tool:${buf.toolCallId}`,
      sourceVersion,
      parentEventId: buf.parentEventId,
      sdkType: buf.sdkType,
      category: 'tool',
      level: 5,
      status: 'running',
      title: formatDefaultTitle(buf.sdkType, buf.stream ?? buf.toolCallId),
      payload,
      occurredAt: buf.occurredAt,
      secrets,
    });
  }

  function ingestCoalescedChunk(
    sdkType: string,
    event: RawSdkEvent,
    data: Record<string, unknown>,
    occurredAt: number,
  ): ActivityEventInput[] {
    const rawText =
      sdkType === 'tool.shell_output'
        ? asString(data['text'])
        : asString(data['partialOutput']);
    if (!rawText) return [];

    const { toolCallId, rawOriginId, seenKey } = coalescedOriginKey(sdkType, event, data);
    if (seenKey !== null && seenCoalescedOrigins.has(seenKey)) {
      return [];
    }
    if ((shellChunkCounts.get(toolCallId) ?? 0) >= MAX_SHELL_OUTPUT_CHUNKS_PER_TOOL) {
      return [];
    }
    if (seenKey !== null) {
      recordSeenCoalescedOrigin(seenKey);
    }

    const stream = asString(data['stream']);
    const nowMs = now();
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
      if ((shellChunkCounts.get(toolCallId) ?? 0) >= MAX_SHELL_OUTPUT_CHUNKS_PER_TOOL) {
        return out;
      }
    }

    const parentEventId = resolveParentEventId(event, data, `tool:${toolCallId}`);
    const entry: ShellOutputBuffer = {
      toolCallId,
      sdkType,
      text: rawText,
      chunkCount: 1,
      originIds: rawOriginId ? [rawOriginId] : [],
      firstAt: nowMs,
      occurredAt,
      parentEventId,
      ...(stream ? { stream } : {}),
    };
    shellBuffers.set(toolCallId, entry);

    if (entry.text.length >= SHELL_OUTPUT_FLUSH_CHARS) {
      const emitted = emitShellBuffer(entry, false);
      if (emitted) out.push(emitted);
    }
    return out;
  }

  function extractKnownEvent(
    type: string,
    rule: SdkEventRule,
    data: Record<string, unknown>,
    occurredAt: number,
    secrets: readonly string[] | undefined,
  ): ExtractedFields {
    let level: ActivityLevel = rule.level;
    let status: ActivityStatus = rule.status;
    let title = type;
    let payload: Record<string, unknown>;

    switch (type) {
      case 'session.error': {
        payload = pickScalars(data, [
          'errorType',
          'errorCode',
          'statusCode',
          'providerErrorCode',
          'message',
        ]);
        if (isPlainRecord(data['error'])) {
          const nested = pickScalars(data['error'], ['code', 'message']);
          if (Object.keys(nested).length > 0) payload['error'] = nested;
          if (payload['errorCode'] === undefined && nested['code'] !== undefined) {
            payload['errorCode'] = nested['code'];
          }
          if (payload['message'] === undefined && typeof nested['message'] === 'string') {
            payload['message'] = nested['message'];
          }
        } else if (typeof data['error'] === 'string' && data['error'].trim().length > 0) {
          if (payload['message'] === undefined) payload['message'] = data['error'];
        }
        if (isPlainRecord(data['remediation'])) payload['remediation'] = data['remediation'];
        const errSuffix =
          asString(data['errorType']) ??
          (typeof payload['errorCode'] === 'string' ? payload['errorCode'] : undefined);
        title = formatDefaultTitle('Session error', errSuffix);
        break;
      }
      case 'abort': {
        const reason = asString(data['reason']);
        payload = reason ? { reason } : {};
        title = formatDefaultTitle('Session aborted', reason);
        break;
      }
      case 'model.call_failure': {
        payload = pickScalars(data, [
          'model',
          'source',
          'failureKind',
          'errorType',
          'errorCode',
          'statusCode',
          'durationMs',
        ]);
        const msg = asString(data['errorMessage']);
        if (msg) payload['message'] = msg;
        title = formatDefaultTitle('Model call failed', asString(data['model']));
        break;
      }
      case 'tool.execution_start': {
        const toolCallId = asString(data['toolCallId']);
        const toolName = asString(data['toolName']);
        if (toolCallId && toolName) toolNameByCallId.set(toolCallId, toolName);
        if (toolCallId) toolStartedAtByCallId.set(toolCallId, occurredAt);
        payload = pickScalars(data, [
          'toolName',
          'toolCallId',
          'mcpServerName',
          'mcpToolName',
          'readOnly',
        ]);
        const argSummary = summarizeValue(data['arguments'], secrets);
        if (argSummary) payload['argumentsSummary'] = argSummary;
        title = formatDefaultTitle(
          asString(data['toolTitle']) ?? toolName ?? 'Tool',
          'started',
        );
        break;
      }
      case 'tool.execution_complete': {
        const toolCallId = asString(data['toolCallId']);
        const success = data['success'] !== false;
        const toolName =
          asString(data['toolName']) ?? (toolCallId ? toolNameByCallId.get(toolCallId) : undefined);
        const startedAt = toolCallId ? toolStartedAtByCallId.get(toolCallId) : undefined;
        const durationMs =
          asNumber(data['durationMs']) ??
          (startedAt !== undefined ? Math.max(0, occurredAt - startedAt) : undefined);

        if (toolCallId) {
          toolNameByCallId.delete(toolCallId);
          toolStartedAtByCallId.delete(toolCallId);
          toolParentByCallId.delete(toolCallId);
          shellChunkCounts.delete(toolCallId);
          const prefix = `${toolCallId}\0`;
          for (const key of shellStreamCarry.keys()) {
            if (key.startsWith(prefix)) shellStreamCarry.delete(key);
          }
        }

        if (!success) {
          level = 1;
          status = 'failed';
        }

        payload = {
          ...(toolName ? { toolName } : {}),
          ...(toolCallId ? { toolCallId } : {}),
          success,
          ...pickScalars(data, ['guardRejected', 'sandboxed']),
          ...(durationMs !== undefined ? { durationMs } : {}),
        };

        if (isPlainRecord(data['shellExecution'])) {
          const exitCode = asNumber(data['shellExecution']['exitCode']);
          if (exitCode !== undefined) payload['shellExecution'] = { exitCode };
        }
        if (Array.isArray(data['fileEdits'])) {
          const edits = data['fileEdits']
            .filter(isPlainRecord)
            .slice(0, 50)
            .map((edit) => pickScalars(edit, ['kind', 'path']));
          if (edits.length > 0) payload['fileEdits'] = edits;
        }
        if (isPlainRecord(data['toolUsage'])) payload['toolUsage'] = data['toolUsage'];
        if (isPlainRecord(data['error'])) {
          payload['error'] = pickScalars(data['error'], ['code', 'message']);
        } else if (typeof data['error'] === 'string' && data['error'].trim().length > 0) {
          payload['error'] = redactBounded(data['error'], maxConsoleInlineChars, secrets).text;
        }
        if (isPlainRecord(data['result'])) {
          const content =
            asString(data['result']['content']) ?? asString(data['result']['detailedContent']);
          if (content) {
            payload['resultSummary'] = summarizeText(content, SUMMARY_MAX_CHARS, secrets);
            payload['detail'] = redactBounded(content, maxConsoleInlineChars, secrets).text;
          }
        } else if (typeof data['result'] === 'string' && data['result'].trim().length > 0) {
          payload['resultSummary'] = summarizeText(data['result'], SUMMARY_MAX_CHARS, secrets);
          payload['detail'] = redactBounded(data['result'], maxConsoleInlineChars, secrets).text;
        }
        title = `${toolName ?? 'Tool'} ${success ? 'succeeded' : 'failed'}`;
        break;
      }
      case 'tool.user_requested': {
        payload = pickScalars(data, ['toolName', 'toolCallId']);
        const argSummary = summarizeValue(data['arguments'], secrets);
        if (argSummary) payload['argumentsSummary'] = argSummary;
        title = formatDefaultTitle('Tool requested', asString(data['toolName']));
        break;
      }
      case 'subagent.started': {
        payload = pickScalars(data, [
          'agentName',
          'agentDisplayName',
          'agentDescription',
          'agentType',
          'executionMode',
          'toolCallId',
          'model',
        ]);
        title = formatDefaultTitle(
          'Sub-agent started',
          asString(data['agentDisplayName']) ?? asString(data['agentName']),
        );
        break;
      }
      case 'subagent.completed': {
        const cancelled = asBoolean(data['cancelled']) === true;
        if (cancelled) status = 'cancelled';
        payload = pickScalars(data, [
          'agentName',
          'agentDisplayName',
          'toolCallId',
          'model',
          'cancelled',
          'durationMs',
          'totalTokens',
          'totalToolCalls',
        ]);
        title = formatDefaultTitle(
          cancelled ? 'Sub-agent cancelled' : 'Sub-agent completed',
          asString(data['agentDisplayName']) ?? asString(data['agentName']),
        );
        break;
      }
      case 'subagent.failed': {
        payload = pickScalars(data, [
          'agentName',
          'agentDisplayName',
          'toolCallId',
          'model',
          'durationMs',
          'totalTokens',
          'totalToolCalls',
          'error',
        ]);
        title = formatDefaultTitle(
          'Sub-agent failed',
          asString(data['agentDisplayName']) ?? asString(data['agentName']),
        );
        break;
      }
      case 'subagent.selected': {
        payload = pickScalars(data, ['agentName', 'agentDisplayName']);
        const tools = asStringArray(data['tools']);
        if (tools) payload['tools'] = tools;
        title = formatDefaultTitle(
          'Sub-agent selected',
          asString(data['agentDisplayName']) ?? asString(data['agentName']),
        );
        break;
      }
      case 'session.skills_loaded': {
        const skills = Array.isArray(data['skills'])
          ? data['skills']
              .filter(isPlainRecord)
              .map((skill) => pickScalars(skill, ['name', 'source', 'enabled', 'path']))
          : [];
        payload = { skills, count: skills.length };
        title = `Skills loaded (${skills.length})`;
        break;
      }
      case 'skill.invoked': {
        // Explicitly omit raw `data.content` per spec §5.1 / ADR 0023; record only `contentChars`.
        payload = pickScalars(data, [
          'name',
          'path',
          'pluginName',
          'pluginVersion',
          'source',
          'trigger',
          'invokedAtTurn',
        ]);
        const allowedTools = asStringArray(data['allowedTools']);
        if (allowedTools) payload['allowedTools'] = allowedTools;
        if (typeof data['content'] === 'string') {
          payload['contentChars'] = data['content'].length;
        }
        title = formatDefaultTitle('Skill invoked', asString(data['name']));
        break;
      }
      case 'assistant.message':
      case 'user.message': {
        // Never include `encryptedContent` or `reasoningOpaque`.
        payload = pickScalars(data, ['messageId', 'turnId', 'model', 'phase', 'outputTokens', 'source']);
        if (Array.isArray(data['toolRequests'])) {
          payload['toolRequestCount'] = data['toolRequests'].length;
        }
        const content = asString(data['content']);
        if (content) {
          payload['summary'] = summarizeText(content, SUMMARY_MAX_CHARS, secrets);
          payload['detail'] = redactBounded(content, maxConsoleInlineChars, secrets).text;
        }
        title =
          type === 'assistant.message'
            ? formatDefaultTitle('Assistant message', asString(data['phase']))
            : 'User message';
        break;
      }
      case 'assistant.reasoning': {
        // Never include `encryptedContent` or `reasoningOpaque`.
        payload = pickScalars(data, ['reasoningId', 'turnId', 'model']);
        const content = asString(data['content']);
        if (content) {
          payload['chars'] = content.length;
          payload['detail'] = redactBounded(content, maxConsoleInlineChars, secrets).text;
        }
        title = 'Assistant reasoning';
        break;
      }
      case 'assistant.usage':
      case 'session.usage_info':
      case 'session.usage_checkpoint': {
        payload = pickScalars(data, [
          'model',
          'inputTokens',
          'outputTokens',
          'cacheReadTokens',
          'cacheWriteTokens',
          'reasoningTokens',
          'cost',
          'duration',
          'finishReason',
          'currentTokens',
          'tokenLimit',
          'messagesLength',
          'totalNanoAiu',
        ]);
        title = formatDefaultTitle(type, asString(data['model']));
        break;
      }
      case 'permission.requested': {
        const permReq = isPlainRecord(data['permissionRequest']) ? data['permissionRequest'] : {};
        const permissionKind = asString(permReq['kind']) ?? asString(data['permissionKind']);
        const toolCallId = asString(data['toolCallId']) ?? asString(permReq['toolCallId']);
        payload = {
          ...pickScalars(data, ['requestId', 'resolvedByHook', 'recoveryEpisodeId']),
          ...(toolCallId ? { toolCallId } : {}),
          ...(permissionKind ? { permissionKind } : {}),
        };
        title = formatDefaultTitle('Permission requested', permissionKind);
        break;
      }
      case 'permission.completed': {
        const resultObj = isPlainRecord(data['result']) ? data['result'] : {};
        const decision = asString(resultObj['kind']) ?? asString(data['decision']) ?? 'approved';
        const feedback =
          asString(resultObj['feedback']) ??
          asString(resultObj['message']) ??
          asString(resultObj['reason']) ??
          asString(data['feedback']);
        const isDenied =
          decision.startsWith('denied') || decision === 'rejected' || decision === 'deny';
        const isCancelled = decision === 'cancelled' || decision === 'canceled';
        if (isDenied) {
          level = 1;
          status = 'denied';
        } else if (isCancelled) {
          level = 2;
          status = 'cancelled';
        }
        payload = {
          ...pickScalars(data, ['requestId', 'toolCallId', 'decisionSource', 'permissionKind']),
          decision,
          ...(feedback ? { feedback } : {}),
        };
        title = formatDefaultTitle('Permission', decision);
        break;
      }
      case 'hook.start': {
        payload = pickScalars(data, ['hookInvocationId', 'hookType']);
        const inputSummary = summarizeValue(data['input'], secrets);
        if (inputSummary) payload['inputSummary'] = inputSummary;
        title = formatDefaultTitle('Hook started', asString(data['hookType']));
        break;
      }
      case 'hook.end': {
        const success = data['success'] !== false;
        if (!success) {
          level = 1;
          status = 'failed';
        }
        payload = {
          ...pickScalars(data, ['hookInvocationId', 'hookType']),
          success,
        };
        const outputSummary = summarizeValue(data['output'], secrets);
        if (outputSummary) payload['outputSummary'] = outputSummary;
        const errMsg = extractErrorMessage(data['error']);
        if (errMsg) payload['error'] = errMsg;
        title = formatDefaultTitle(
          `Hook ${success ? 'succeeded' : 'failed'}`,
          asString(data['hookType']),
        );
        break;
      }
      case 'session.compaction_complete': {
        const success = data['success'] !== false;
        if (!success) {
          level = 1;
          status = 'failed';
        }
        payload = {
          ...pickScalars(data, [
            'compactionAttemptId',
            'trigger',
            'preCompactionTokens',
            'postCompactionTokens',
            'tokensRemoved',
            'messagesRemoved',
            'failureReason',
            'error',
          ]),
          success,
        };
        title = success ? 'Context compaction completed' : 'Context compaction failed';
        break;
      }
      case 'session.mcp_servers_loaded': {
        const servers = Array.isArray(data['servers'])
          ? data['servers']
              .filter(isPlainRecord)
              .map((srv) => pickScalars(srv, ['name', 'status', 'transport', 'source']))
          : [];
        payload = { servers, count: servers.length };
        title = `MCP servers loaded (${servers.length})`;
        break;
      }
      case 'session.mcp_server_status_changed': {
        const serverStatus = asString(data['status']);
        if (serverStatus === 'failed' || serverStatus === 'error') {
          level = 1;
          status = 'failed';
        }
        payload = pickScalars(data, ['serverName', 'status', 'errorClassification', 'error']);
        title = formatDefaultTitle(
          'MCP server status',
          [asString(data['serverName']), serverStatus].filter(Boolean).join(': ') || undefined,
        );
        break;
      }
      case 'mcp_app.tool_call_complete': {
        const success = data['success'] !== false;
        if (!success) {
          level = 1;
          status = 'failed';
        }
        payload = {
          ...pickScalars(data, ['serverName', 'toolName', 'durationMs']),
          success,
        };
        const errMsg = extractErrorMessage(data['error']);
        if (errMsg) payload['error'] = errMsg;
        title = formatDefaultTitle(
          `MCP tool ${success ? 'succeeded' : 'failed'}`,
          asString(data['toolName']),
        );
        break;
      }
      case 'session.task_complete': {
        if (data['success'] === false) status = 'failed';
        payload = pickScalars(data, ['outcome', 'success', 'reason', 'summary']);
        title = formatDefaultTitle('Task complete', asString(data['outcome']));
        break;
      }
      case 'session.shutdown': {
        payload = pickScalars(data, [
          'shutdownType',
          'currentModel',
          'totalNanoAiu',
          'totalApiDurationMs',
          'errorReason',
        ]);
        if (isPlainRecord(data['codeChanges'])) payload['codeChanges'] = data['codeChanges'];
        title = formatDefaultTitle('Session shutdown', asString(data['shutdownType']));
        break;
      }
      case 'system.message': {
        // Omit raw system/developer prompt `content`; record only metadata and length.
        payload = pickScalars(data, ['name', 'interactionId']);
        if (typeof data['content'] === 'string') {
          payload['contentChars'] = data['content'].length;
        }
        title = formatDefaultTitle('System message', asString(data['name']));
        break;
      }
      case 'session.binary_asset': {
        // Omit raw base64 `data` blob; record only content-addressed metadata.
        payload = pickScalars(data, ['assetId', 'byteLength', 'description']);
        title = formatDefaultTitle(
          'Binary asset',
          asString(data['description']) ?? asString(data['assetId']),
        );
        break;
      }
      default: {
        payload = extractSafeScalars(data);
        const label =
          asString(data['serverName']) ??
          asString(data['toolName']) ??
          asString(data['selectedModel']) ??
          asString(data['newModel']) ??
          asString(data['path']) ??
          asString(data['warningType']) ??
          asString(data['intent']);
        title = formatDefaultTitle(type, label);
        break;
      }
    }

    return { level, status, title, payload };
  }

  return {
    ingest(event: RawSdkEvent): ActivityEventInput[] {
      const secrets = getSecrets();
      let sdkType = 'unknown';
      let occurredAt = now();
      let safeRawId: string | undefined;
      let safeRawTimestamp: string | undefined;

      try {
        if (event === null || typeof event !== 'object') {
          throw new TypeError('Invalid SDK event');
        }
        const rawType = event.type;
        sdkType = typeof rawType === 'string' && rawType.trim().length > 0
          ? rawType.trim()
          : 'unknown';
        const rule = SDK_EVENT_CLASSIFICATIONS[sdkType];
        if (rule?.drop) return [];

        const rawTs = event.timestamp;
        if (typeof rawTs === 'string') safeRawTimestamp = rawTs;
        occurredAt = parseTimestamp(rawTs, occurredAt);

        const rawId = asString(event.id);
        if (rawId) safeRawId = rawId;

        const rawData = event.data;
        const data: Record<string, unknown> = isPlainRecord(rawData) ? rawData : {};

        if (rule?.coalesce) {
          return ingestCoalescedChunk(sdkType, event, data, occurredAt);
        }

        const out: ActivityEventInput[] = [];
        if (sdkType === 'tool.execution_complete') {
          const tcId = asString(data['toolCallId']);
          const pending = tcId ? shellBuffers.get(tcId) : undefined;
          if (pending) {
            const flushed = emitShellBuffer(pending, true);
            if (flushed) out.push(flushed);
          }
        }

        const eventId = deriveEventId(sdkType, event, data);
        const parentEventId = resolveParentEventId(event, data, eventId);

        if (sdkType === 'subagent.started') {
          const tcId = asString(data['toolCallId']);
          if (tcId) {
            subagentToolCallIds.add(tcId);
            const agentId = asString(event.agentId);
            if (agentId) activeSubagentByAgentId.set(agentId, tcId);
          }
        } else if (sdkType === 'subagent.completed' || sdkType === 'subagent.failed') {
          const tcId = asString(data['toolCallId']);
          const agentId = asString(event.agentId);
          if (agentId && tcId && activeSubagentByAgentId.get(agentId) === tcId) {
            activeSubagentByAgentId.delete(agentId);
          }
        } else if (sdkType === 'tool.execution_start' && parentEventId) {
          const tcId = asString(data['toolCallId']);
          if (tcId) toolParentByCallId.set(tcId, parentEventId);
        }

        const deliverySourceVersion = makeDeliverySourceVersion(sdkType, safeRawId);

        if (!rule) {
          const payload: Record<string, unknown> = {
            ...extractSafeScalars(data),
            rawType: sdkType,
            topLevelKeys: Object.keys(data).slice(0, 32),
          };
          out.push(
            buildEvent({
              eventId,
              sourceVersion: deliverySourceVersion,
              parentEventId,
              sdkType,
              category: 'other',
              level: 4,
              status: 'info',
              title: sdkType,
              payload,
              occurredAt,
              secrets,
            }),
          );
          return out;
        }

        const extracted = extractKnownEvent(sdkType, rule, data, occurredAt, secrets);
        out.push(
          buildEvent({
            eventId,
            sourceVersion: deliverySourceVersion,
            parentEventId,
            sdkType,
            category: rule.category,
            level: extracted.level,
            status: extracted.status,
            title: extracted.title,
            payload: extracted.payload,
            occurredAt,
            secrets,
          }),
        );
        return out;
      } catch {
        let fallbackRawId = safeRawId;
        if (fallbackRawId === undefined && event !== null && typeof event === 'object') {
          try {
            fallbackRawId = asString(event.id);
          } catch {
            fallbackRawId = undefined;
          }
        }
        const fallbackId = fallbackRawId
          ? clampString(`sdk:${fallbackRawId}`, MAX_EVENT_ID_CHARS)
          : makeFallbackEventId(sdkType, safeRawTimestamp);
        return [
          buildEvent({
            eventId: fallbackId,
            sourceVersion: makeDeliverySourceVersion(sdkType, fallbackRawId),
            parentEventId: null,
            sdkType,
            category: 'other',
            level: 4,
            status: 'info',
            title: sdkType,
            payload: { rawType: sdkType, normalizationError: true },
            occurredAt,
            secrets,
          }),
        ];
      }
    },

    flush(): ActivityEventInput[] {
      const results: ActivityEventInput[] = [];
      for (const buf of [...shellBuffers.values()]) {
        const emitted = emitShellBuffer(buf, true);
        if (emitted) results.push(emitted);
      }
      return results;
    },

    flushExpired(atMs?: number): ActivityEventInput[] {
      const refNow = atMs ?? now();
      const results: ActivityEventInput[] = [];
      for (const buf of [...shellBuffers.values()]) {
        if (refNow - buf.firstAt >= SHELL_OUTPUT_FLUSH_MS) {
          const emitted = emitShellBuffer(buf, false);
          if (emitted) results.push(emitted);
        }
      }
      return results;
    },

    nextFlushDelayMs(atMs?: number): number | null {
      if (shellBuffers.size === 0) return null;
      const refNow = atMs ?? now();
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

    isDuplicateCoalesced(event: RawSdkEvent): boolean {
      const sdkType = typeof event.type === 'string' ? event.type.trim() : '';
      if (sdkType !== 'tool.shell_output' && sdkType !== 'tool.execution_partial_result') {
        return false;
      }
      const data = isPlainRecord(event.data) ? event.data : {};
      const { seenKey } = coalescedOriginKey(sdkType, event, data);
      return seenKey !== null && seenCoalescedOrigins.has(seenKey);
    },
  };
}
