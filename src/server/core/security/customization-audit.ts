import type SQLite from 'better-sqlite3';
import { domainSyncOperation, recordCapabilityOperation } from '../../telemetry/domain.js';

/** Machine-readable customization mutation action recorded in `management_audit`. */
export type AuditAction =
  | 'SKILL_CREATED'
  | 'SKILL_VERSION_ADDED'
  | 'SKILL_DUPLICATED'
  | 'SKILL_ARCHIVED'
  | 'SKILL_RESTORED'
  | 'SKILL_DELETED'
  | 'AGENT_CREATED'
  | 'AGENT_VERSION_ADDED'
  | 'AGENT_DUPLICATED'
  | 'AGENT_DELETED'
  | 'BUILT_IN_SEEDED'
  | 'SERVER_CREATED'
  | 'SERVER_VERSION_ADDED'
  | 'SERVER_IMPORTED'
  | 'SERVER_ARCHIVED'
  | 'SERVER_RESTORED'
  | 'SERVER_DELETED'
  | 'PLUGIN_CREATED'
  | 'PLUGIN_VERSION_ADDED'
  | 'PLUGIN_ARCHIVED'
  | 'PLUGIN_RESTORED'
  | 'PLUGIN_DELETED'
  | 'SECRET_SET'
  | 'SECRET_CONFIRMED'
  | 'SECRET_DELETED'
  | 'LISTING_RECORDED'
  | 'LISTING_ACCEPTED'
  | 'DEFAULT_LOADOUTS_UPDATED';

/** Customization entity category stored in `management_audit.object_type`. */
export type AuditObjectType = 'skill' | 'agent' | 'mcp_server' | 'plugin' | 'default_loadouts';

/** Telemetry capability kind emitted on `capability.operation` spans and counters. */
export type CapabilityOperationKind = 'skill' | 'agent' | 'mcp' | 'plugin' | 'loadout';

/** Secret-free metadata row appended to `management_audit` inside customization store transactions. */
export interface AuditEntry {
  actor: string;
  action: AuditAction;
  objectType: AuditObjectType;
  objectId: string;
  version?: number | null;
}

/** Inserts a metadata-only customization audit row into `management_audit` at epoch millisecond `at`. */
export function recordAudit(db: SQLite.Database, entry: AuditEntry, at: number): void {
  db.prepare(
    `INSERT INTO management_audit (actor,action,object_type,object_id,object_version,occurred_at)
    VALUES (?,?,?,?,?,?)`,
  ).run(entry.actor, entry.action, entry.objectType, entry.objectId, entry.version ?? null, at);
}

/** Executes a synchronous customization operation inside a `capability.operation` span and records outcome metrics. */
export function runCapabilityOp<T>(
  kind: CapabilityOperationKind,
  action: string,
  work: () => T,
  id?: string,
): T {
  const idAttr =
    id === undefined
      ? {}
      : kind === 'agent'
        ? { 'agent.id': id }
        : kind === 'skill'
          ? { 'skill.id': id }
          : kind === 'plugin'
            ? { 'plugin.id': id }
            : kind === 'mcp'
              ? { 'mcp.id': id }
              : {};
  try {
    const result = domainSyncOperation(
      'capability.operation',
      { 'capability.kind': kind, 'capability.action': action, ...idAttr },
      work,
      false,
    );
    recordCapabilityOperation(kind, action, 'success');
    return result;
  } catch (error) {
    recordCapabilityOperation(kind, action, 'failure');
    throw error;
  }
}
