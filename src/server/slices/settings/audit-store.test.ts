import SQLite from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../../core/persistence/migrations.js';
import { createCustomizationAuditSink, recordAudit } from './audit-store.js';

describe('settings/audit-store', () => {
  it('records metadata-only customization audit rows in management_audit', () => {
    const db = new SQLite(':memory:');
    try {
      migrate(db);
      const sink = createCustomizationAuditSink(db);
      sink({ actor: 'owner', action: 'SECRET_SET', objectType: 'mcp_server', objectId: 'm1' }, 5);
      recordAudit(
        db,
        { actor: 'owner', action: 'SKILL_VERSION_ADDED', objectType: 'skill', objectId: 's1', version: 2 },
        6,
      );
      expect(
        db
          .prepare('SELECT actor,action,object_type,object_id,object_version,occurred_at FROM management_audit ORDER BY id')
          .all(),
      ).toEqual([
        {
          actor: 'owner',
          action: 'SECRET_SET',
          object_type: 'mcp_server',
          object_id: 'm1',
          object_version: null,
          occurred_at: 5,
        },
        {
          actor: 'owner',
          action: 'SKILL_VERSION_ADDED',
          object_type: 'skill',
          object_id: 's1',
          object_version: 2,
          occurred_at: 6,
        },
      ]);
    } finally {
      db.close();
    }
  });
});
