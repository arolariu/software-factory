import type SQLite from 'better-sqlite3';
import type { InstanceSettings, UpdateInstanceSettings } from '../../shared/api/management-schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import { assertInstanceOwner } from './owner.js';

export function createManagementSettings(db: SQLite.Database, githubClientId: string, copilotEnabled = false) {
  const readRow = db.prepare<[], { version: number; repository_enabled: number }>(
    'SELECT version,repository_enabled FROM management_settings WHERE singleton=1',
  );
  function state(): InstanceSettings {
    const stored = readRow.get();
    return {
      version: stored?.version ?? 0,
      repositoryEnabled: stored?.repository_enabled !== 0,
      githubClientId,
      ...(copilotEnabled ? { copilotEnabled: true as const } : {}),
    };
  }
  return {
    repositoryAllowed: () => state().repositoryEnabled,
    read(requester: Requester) {
      assertInstanceOwner(db, requester);
      return state();
    },
    update(requester: Requester, input: UpdateInstanceSettings): InstanceSettings {
      return db.transaction(() => {
        assertInstanceOwner(db, requester);
        if (state().version !== input.version) throw new ApiFailure('SETTINGS_CHANGED');
        db.prepare(`INSERT INTO management_settings VALUES (1,?,?)
          ON CONFLICT(singleton) DO UPDATE SET version=excluded.version,repository_enabled=excluded.repository_enabled`)
          .run(input.version + 1, input.repositoryEnabled ? 1 : 0);
        db.prepare('INSERT INTO management_audit (actor,action,occurred_at) VALUES (?,?,?)')
          .run(requester.id, 'REPOSITORY_POLICY_UPDATED', Date.now());
        return state();
      }).immediate();
    },
  };
}

export type ManagementSettings = ReturnType<typeof createManagementSettings>;
