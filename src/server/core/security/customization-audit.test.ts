import SQLite from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../../persistence/migrations.js';
import { recordAudit, runCapabilityOp } from './customization-audit.js';

describe('customization-audit', () => {
  it('records the object and version in management_audit without any secret value', () => {
    const db = new SQLite(':memory:');
    try {
      migrate(db);
      recordAudit(db, { actor: 'owner', action: 'SECRET_SET', objectType: 'mcp_server', objectId: 'm1' }, 5);
      recordAudit(db, { actor: 'owner', action: 'SKILL_VERSION_ADDED', objectType: 'skill', objectId: 's1', version: 2 }, 6);
      expect(db.prepare('SELECT actor,action,object_type,object_id,object_version,occurred_at FROM management_audit ORDER BY id').all())
        .toEqual([
          { actor: 'owner', action: 'SECRET_SET', object_type: 'mcp_server', object_id: 'm1', object_version: null, occurred_at: 5 },
          { actor: 'owner', action: 'SKILL_VERSION_ADDED', object_type: 'skill', object_id: 's1', object_version: 2, occurred_at: 6 },
        ]);
    } finally {
      db.close();
    }
  });

  it('wraps synchronous capability operations across all capability kinds and rethrows failures', () => {
    expect(runCapabilityOp('skill', 'create', () => 's1', 's1')).toBe('s1');
    expect(runCapabilityOp('agent', 'create', () => 'a1', 'a1')).toBe('a1');
    expect(runCapabilityOp('plugin', 'create', () => 'p1', 'p1')).toBe('p1');
    expect(runCapabilityOp('mcp', 'create', () => 'm1', 'm1')).toBe('m1');
    expect(runCapabilityOp('loadout', 'save', () => 'l1', 'l1')).toBe('l1');
    expect(runCapabilityOp('skill', 'list', () => 3)).toBe(3);

    expect(() =>
      runCapabilityOp('plugin', 'delete', () => {
        throw new Error('plugin in use');
      }, 'p1'),
    ).toThrow('plugin in use');
  });
});
