import type SQLite from 'better-sqlite3';
import {
  MAX_AUDIT_ERROR_CODE_LENGTH,
  MAX_AUDIT_SERVER_ID_LENGTH,
  MAX_AUDIT_TOOL_NAME_LENGTH,
} from '../constants.js';
import type {
  ByocLeaseRole,
  ToolAuditEntry,
  ToolAuditOutcome,
  ToolAuditSink,
} from '../types.js';

/** Persistence store for `byoc_tool_audit` owned by `runners` and exposed as a {@link ToolAuditSink} port (ADR 0021). */
export interface ToolAuditStore extends ToolAuditSink {
  /** Persists a clamped, strictly metadata-only MCP tool audit entry into `byoc_tool_audit`. */
  record(entry: ToolAuditEntry): void;
  /** Alias for {@link record} used by lease/run callers. */
  recordToolAudit(entry: ToolAuditEntry): void;
  /** Lists persisted metadata-only tool audit entries for `runId` ordered chronologically. */
  listToolAuditForRun(runId: string): ToolAuditEntry[];
}

interface ToolAuditRow {
  id: string;
  run_id: string;
  session_row_id: string;
  role: ByocLeaseRole;
  server_id: string;
  tool_name: string;
  outcome: ToolAuditOutcome;
  error_code: string | null;
  duration_ms: number;
  request_bytes: number;
  response_bytes: number;
  occurred_at: number;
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

/** Normalizes and clamps a {@link ToolAuditEntry} before inserting into the `STRICT` `byoc_tool_audit` table. */
export function normalizeToolAuditEntry(input: ToolAuditEntry): ToolAuditEntry {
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

function mapToolAudit(row: ToolAuditRow): ToolAuditEntry {
  return {
    id: row.id,
    runId: row.run_id,
    sessionRowId: row.session_row_id,
    role: row.role,
    serverId: row.server_id,
    toolName: row.tool_name,
    outcome: row.outcome,
    errorCode: row.error_code,
    durationMs: row.duration_ms,
    requestBytes: row.request_bytes,
    responseBytes: row.response_bytes,
    occurredAt: row.occurred_at,
  };
}

/** Creates the `byoc_tool_audit` persistence store and {@link ToolAuditSink} port owned by `runners`. */
export function createToolAuditStore(db: SQLite.Database): ToolAuditStore {
  const insertToolAudit = db.prepare<
    [
      string,
      string,
      string,
      ByocLeaseRole,
      string,
      string,
      ToolAuditOutcome,
      string | null,
      number,
      number,
      number,
      number,
    ]
  >(`
    INSERT INTO byoc_tool_audit (
      id, run_id, session_row_id, role, server_id, tool_name,
      outcome, error_code, duration_ms, request_bytes, response_bytes, occurred_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const selectToolAuditByRun = db.prepare<[string], ToolAuditRow>(
    'SELECT * FROM byoc_tool_audit WHERE run_id = ? ORDER BY occurred_at ASC, id ASC',
  );

  function record(entry: ToolAuditEntry): void {
    const normalized = normalizeToolAuditEntry(entry);
    insertToolAudit.run(
      normalized.id,
      normalized.runId,
      normalized.sessionRowId,
      normalized.role,
      normalized.serverId,
      normalized.toolName,
      normalized.outcome,
      normalized.errorCode,
      normalized.durationMs,
      normalized.requestBytes,
      normalized.responseBytes,
      normalized.occurredAt,
    );
  }

  return {
    record,
    recordToolAudit: record,
    listToolAuditForRun(runId: string): ToolAuditEntry[] {
      return selectToolAuditByRun.all(runId).map(mapToolAudit);
    },
  };
}
