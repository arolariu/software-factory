import type { ActivityStatus } from '../../../../shared/slices/runs/constants.js';
import { MAX_FILE_EDITS_PER_TOOL, SUMMARY_MAX_CHARS } from './constants.js';
import { fitActivityPayload, MAX_CONSOLE_INLINE_CHARS, redactAndTruncate } from '../../../core/security/activity-redact.js';
import type { SdkEventRule } from './sdk-catalog.js';
import type { ActivityLevel } from './types.js';

/** Extracted level, status, title, and structured payload for a normalized SDK event. */
export interface ExtractedFields {
  level: ActivityLevel;
  status: ActivityStatus;
  title: string;
  payload: Record<string, unknown>;
}

/** Per-session mutable tool correlation maps updated across `tool.execution_start` and `tool.execution_complete`. */
export interface ToolCallTracker {
  readonly toolNameByCallId: Map<string, string>;
  readonly toolStartedAtByCallId: Map<string, number>;
  readonly toolParentByCallId: Map<string, string>;
  readonly shellChunkCounts: Map<string, number>;
  readonly shellStreamCarry: Map<string, string>;
}

/** Returns `true` when `value` is a non-null, non-array object literal/record. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Returns `value` when it is a non-empty string, otherwise `undefined`. */
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Returns `value` when it is a finite number, otherwise `undefined`. */
export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Returns `value` when it is a boolean, otherwise `undefined`. */
export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** Extracts string items from an array, returning `undefined` when empty or non-array. */
export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const filtered = value.filter((item): item is string => typeof item === 'string');
  return filtered.length > 0 ? filtered : undefined;
}

/** Truncates `value` to at most `maxChars` UTF-16 code units. */
export function clampString(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

/** Parses an ISO-8601 timestamp string or returns `fallbackMs` when absent/invalid. */
export function parseTimestamp(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

/** Redacts secrets and truncates `text` to `maxChars`. */
export function redactBounded(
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
    return redactBounded(value, MAX_CONSOLE_INLINE_CHARS, secrets).text;
  }
  const safe = fitActivityPayload({ v: value }, Number.MAX_SAFE_INTEGER, secrets);
  const serialized = JSON.stringify(safe['v']);
  return serialized === undefined
    ? undefined
    : redactBounded(serialized, MAX_CONSOLE_INLINE_CHARS, secrets).text;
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

/** Copies top-level scalar (`string`, `boolean`, finite `number`) entries from `data`. */
export function extractSafeScalars(data: Record<string, unknown>): Record<string, unknown> {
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

/** Formats a default human-readable event title with an optional middle-dot suffix. */
export function formatDefaultTitle(sdkType: string, suffix?: string): string {
  const cleanSuffix = suffix?.trim();
  return cleanSuffix ? `${sdkType} · ${cleanSuffix}` : sdkType;
}

/** Extracts structured payload, dynamic severity/status overrides, and title for a known Copilot SDK event. */
export function extractKnownSdkEvent(
  type: string,
  rule: SdkEventRule,
  data: Record<string, unknown>,
  occurredAt: number,
  secrets: readonly string[] | undefined,
  tracker: ToolCallTracker,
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
      if (toolCallId && toolName) tracker.toolNameByCallId.set(toolCallId, toolName);
      if (toolCallId) tracker.toolStartedAtByCallId.set(toolCallId, occurredAt);
      payload = pickScalars(data, [
        'toolName',
        'toolCallId',
        'mcpServerName',
        'mcpToolName',
        'readOnly',
      ]);
      const argSummary = summarizeValue(data['arguments'], secrets);
      if (argSummary) payload['argumentsSummary'] = argSummary;
      title = formatDefaultTitle(asString(data['toolTitle']) ?? toolName ?? 'Tool', 'started');
      break;
    }
    case 'tool.execution_complete': {
      const toolCallId = asString(data['toolCallId']);
      const success = data['success'] !== false;
      const toolName =
        asString(data['toolName']) ??
        (toolCallId ? tracker.toolNameByCallId.get(toolCallId) : undefined);
      const startedAt = toolCallId ? tracker.toolStartedAtByCallId.get(toolCallId) : undefined;
      const durationMs =
        asNumber(data['durationMs']) ??
        (startedAt !== undefined ? Math.max(0, occurredAt - startedAt) : undefined);

      if (toolCallId) {
        tracker.toolNameByCallId.delete(toolCallId);
        tracker.toolStartedAtByCallId.delete(toolCallId);
        tracker.toolParentByCallId.delete(toolCallId);
        tracker.shellChunkCounts.delete(toolCallId);
        const prefix = `${toolCallId}\0`;
        for (const key of tracker.shellStreamCarry.keys()) {
          if (key.startsWith(prefix)) tracker.shellStreamCarry.delete(key);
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
          .slice(0, MAX_FILE_EDITS_PER_TOOL)
          .map((edit) => pickScalars(edit, ['kind', 'path']));
        if (edits.length > 0) payload['fileEdits'] = edits;
      }
      if (isPlainRecord(data['toolUsage'])) payload['toolUsage'] = data['toolUsage'];
      if (isPlainRecord(data['error'])) {
        payload['error'] = pickScalars(data['error'], ['code', 'message']);
      } else if (typeof data['error'] === 'string' && data['error'].trim().length > 0) {
        payload['error'] = redactBounded(data['error'], MAX_CONSOLE_INLINE_CHARS, secrets).text;
      }
      if (isPlainRecord(data['result'])) {
        const content =
          asString(data['result']['content']) ?? asString(data['result']['detailedContent']);
        if (content) {
          payload['resultSummary'] = summarizeText(content, SUMMARY_MAX_CHARS, secrets);
          payload['detail'] = redactBounded(content, MAX_CONSOLE_INLINE_CHARS, secrets).text;
        }
      } else if (typeof data['result'] === 'string' && data['result'].trim().length > 0) {
        payload['resultSummary'] = summarizeText(data['result'], SUMMARY_MAX_CHARS, secrets);
        payload['detail'] = redactBounded(data['result'], MAX_CONSOLE_INLINE_CHARS, secrets).text;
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
      payload = pickScalars(data, ['messageId', 'turnId', 'model', 'phase', 'outputTokens', 'source']);
      if (Array.isArray(data['toolRequests'])) {
        payload['toolRequestCount'] = data['toolRequests'].length;
      }
      const content = asString(data['content']);
      if (content) {
        payload['summary'] = summarizeText(content, SUMMARY_MAX_CHARS, secrets);
        payload['detail'] = redactBounded(content, MAX_CONSOLE_INLINE_CHARS, secrets).text;
      }
      title =
        type === 'assistant.message'
          ? formatDefaultTitle('Assistant message', asString(data['phase']))
          : 'User message';
      break;
    }
    case 'assistant.reasoning': {
      payload = pickScalars(data, ['reasoningId', 'turnId', 'model']);
      const content = asString(data['content']);
      if (content) {
        payload['chars'] = content.length;
        payload['detail'] = redactBounded(content, MAX_CONSOLE_INLINE_CHARS, secrets).text;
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
      payload = pickScalars(data, ['name', 'interactionId']);
      if (typeof data['content'] === 'string') {
        payload['contentChars'] = data['content'].length;
      }
      title = formatDefaultTitle('System message', asString(data['name']));
      break;
    }
    case 'session.binary_asset': {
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
