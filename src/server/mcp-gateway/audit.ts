import type { ToolCallOutcome } from '../byoc/protocol.js';
import type { RunLoadoutRole } from '../capabilities/run-loadouts.js';

export type ToolAuditOutcome = 'ok' | 'refused' | 'error' | 'timeout';

export interface ToolAuditEntry {
  id: string;
  runId: string;
  sessionRowId: string;
  role: RunLoadoutRole;
  serverId: string;
  toolName: string;
  outcome: ToolAuditOutcome;
  errorCode: string | null;
  durationMs: number;
  requestBytes: number;
  responseBytes: number;
  occurredAt: number;
}

export interface ToolAuditSink {
  record(entry: ToolAuditEntry): void;
}

export type BuildToolAuditInput = ToolAuditEntry;

const MAX_SERVER_ID_LEN = 128;
const MAX_TOOL_NAME_LEN = 256;
const MAX_ERROR_CODE_LEN = 80;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]+/g;

export function toAuditOutcome(wireOutcome: ToolCallOutcome, errorCode?: string): ToolAuditOutcome {
  if (wireOutcome === 'ok') return 'ok';
  if (wireOutcome === 'refused') return 'refused';
  if (wireOutcome === 'failed' && errorCode === 'CALL_TIMEOUT') return 'timeout';
  return 'error';
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function scrubSecrets(text: string, secretValues: readonly string[]): string {
  if (text.length === 0 || secretValues.length === 0) return text;
  const unique = [...new Set(secretValues.filter((value) => value.length > 0))]
    .sort((a, b) => b.length - a.length);
  if (unique.length === 0) return text;
  const pattern = new RegExp(unique.map(escapeRegExp).join('|'), 'g');
  return text.replace(pattern, '[secret]');
}

export function sanitizeErrorMessage(text: string, secretValues: readonly string[], maxLength = 512): string {
  const scrubbed = scrubSecrets(text, secretValues).replace(CONTROL_CHARS, ' ').trim();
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

export function buildToolAuditEntry(input: BuildToolAuditInput): ToolAuditEntry {
  const trimmedCode = input.errorCode === null ? '' : input.errorCode.trim();
  return {
    id: input.id,
    runId: input.runId,
    sessionRowId: input.sessionRowId,
    role: input.role,
    serverId: clampNonEmpty(input.serverId, MAX_SERVER_ID_LEN),
    toolName: clampNonEmpty(input.toolName, MAX_TOOL_NAME_LEN),
    outcome: input.outcome,
    errorCode: trimmedCode.length === 0 ? null : trimmedCode.slice(0, MAX_ERROR_CODE_LEN),
    durationMs: clampNonNegInt(input.durationMs),
    requestBytes: clampNonNegInt(input.requestBytes),
    responseBytes: clampNonNegInt(input.responseBytes),
    occurredAt: clampNonNegInt(input.occurredAt),
  };
}

export function recordToolAudit(sink: ToolAuditSink | undefined, input: BuildToolAuditInput): ToolAuditEntry {
  const entry = buildToolAuditEntry(input);
  sink?.record(entry);
  return entry;
}
