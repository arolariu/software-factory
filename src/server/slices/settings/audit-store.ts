import type SQLite from 'better-sqlite3';
import type {
  AuditEntry,
  CustomizationAuditSink,
} from '../../core/security/customization-audit.js';

/** Inserts a metadata-only customization audit row into `management_audit` at epoch millisecond `at`. */
export function recordAudit(db: SQLite.Database, entry: AuditEntry, at: number): void {
  db.prepare(
    `INSERT INTO management_audit (actor,action,object_type,object_id,object_version,occurred_at)
    VALUES (?,?,?,?,?,?)`,
  ).run(entry.actor, entry.action, entry.objectType, entry.objectId, entry.version ?? null, at);
}

/** Creates a synchronous {@link CustomizationAuditSink} writing metadata rows into `management_audit`. */
export function createCustomizationAuditSink(db: SQLite.Database): CustomizationAuditSink {
  return (entry, at) => recordAudit(db, entry, at);
}
