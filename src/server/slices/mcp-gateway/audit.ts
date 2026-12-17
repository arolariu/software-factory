import {
  MAX_AUDIT_ERROR_CODE_LENGTH,
  MAX_AUDIT_SERVER_ID_LENGTH,
  MAX_AUDIT_TOOL_NAME_LENGTH,
  type ToolAuditEntry,
  type ToolAuditOutcome,
  type ToolAuditSink,
  type ToolCallOutcome,
} from '../runners/types.js';
import {
  AUDIT_CONTROL_CHARS_PATTERN,
  DEFAULT_SANITIZED_ERROR_MAX_LENGTH,
  SECRET_REDACTED_TOKEN,
} from './constants.js';

export type { ToolAuditEntry, ToolAuditOutcome, ToolAuditSink };

/** Input accepted by {@link buildToolAuditEntry} and {@link recordToolAudit}. */
export type BuildToolAuditInput = ToolAuditEntry;

/** Maps a wire `ToolCallOutcome` + optional `errorCode` to its persisted `ToolAuditOutcome` classification. */
export function toAuditOutcome(wireOutcome: ToolCallOutcome, errorCode?: string): ToolAuditOutcome {
  if (wireOutcome === 'ok') return 'ok';
  if (wireOutcome === 'refused') return 'refused';
  if (wireOutcome === 'failed' && errorCode === 'CALL_TIMEOUT') return 'timeout';
  return 'error';
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Scrubs every occurrence of resolved `secretValues` from `text` (longest-first) using `[secret]`. */
export function scrubSecrets(text: string, secretValues: readonly string[]): string {
  if (text.length === 0 || secretValues.length === 0) return text;
  const unique = [...new Set(secretValues.filter((value) => value.length > 0))]
    .sort((a, b) => b.length - a.length);
  if (unique.length === 0) return text;
  const pattern = new RegExp(unique.map(escapeRegExp).join('|'), 'g');
  return text.replace(pattern, SECRET_REDACTED_TOKEN);
}

/** Scrubs resolved secrets, strips control characters, and caps `text` to `maxLength` characters. */
export function sanitizeErrorMessage(
  text: string,
  secretValues: readonly string[],
  maxLength = DEFAULT_SANITIZED_ERROR_MAX_LENGTH,
): string {
  const scrubbed = scrubSecrets(text, secretValues).replace(AUDIT_CONTROL_CHARS_PATTERN, ' ').trim();
  return scrubbed.length <= maxLength ? scrubbed : scrubbed.slice(0, maxLength);
}

function clampNonEmpty(value: string, maxLen: number): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return 'unknown';
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

function clampNonNegInt(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

/** Constructs a strictly metadata-only {@link ToolAuditEntry} with clamped string lengths and non-negative integer metrics. */
export function buildToolAuditEntry(input: BuildToolAuditInput): ToolAuditEntry {
  const trimmedCode = input.errorCode === null ? '' : input.errorCode.trim();
  return {
    id: input.id,
    runId: input.runId,
    sessionRowId: input.sessionRowId,
    role: input.role,
    serverId: clampNonEmpty(input.serverId, MAX_AUDIT_SERVER_ID_LENGTH),
    toolName: clampNonEmpty(input.toolName, MAX_AUDIT_TOOL_NAME_LENGTH),
    outcome: input.outcome,
    errorCode: trimmedCode.length === 0 ? null : trimmedCode.slice(0, MAX_AUDIT_ERROR_CODE_LENGTH),
    durationMs: clampNonNegInt(input.durationMs),
    requestBytes: clampNonNegInt(input.requestBytes),
    responseBytes: clampNonNegInt(input.responseBytes),
    occurredAt: clampNonNegInt(input.occurredAt),
  };
}

/** Formats a metadata-only {@link ToolAuditEntry} and forwards it to the injected `runners` {@link ToolAuditSink} port. */
export function recordToolAudit(sink: ToolAuditSink | undefined, input: BuildToolAuditInput): ToolAuditEntry {
  const entry = buildToolAuditEntry(input);
  sink?.record(entry);
  return entry;
}
