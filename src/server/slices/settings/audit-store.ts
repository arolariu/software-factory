import type SQLite from 'better-sqlite3';
import type { CustomizationAuditSink } from '../../core/security/customization-audit.js';

/** Creates a synchronous {@link CustomizationAuditSink} writing metadata rows into `management_audit`. */
export function createCustomizationAuditSink(db: SQLite.Database): CustomizationAuditSink {
  const insert = db.prepare(`INSERT INTO management_audit (actor,action,object_type,object_id,object_version,occurred_at)
    VALUES (?,?,?,?,?,?)`);
  return (entry, at) => {
    insert.run(entry.actor, entry.action, entry.objectType, entry.objectId, entry.version ?? null, at);
  };
}
