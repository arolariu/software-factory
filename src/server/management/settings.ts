import type SQLite from 'better-sqlite3';
import type { InstanceSettings, UpdateInstanceSettings } from '../../shared/api/management-schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import { assertInstanceOwner } from './owner.js';

export interface TeamRunSettings { mode: 'off' | 'factory_managed' | 'all' }

export function createManagementSettings(db: SQLite.Database, githubClientId: string, copilotEnabled = false) {
  const readRow = db.prepare<[], { version: number; repository_enabled: number; team_runs: TeamRunSettings['mode'] }>(
    'SELECT version,repository_enabled,team_runs FROM management_settings WHERE singleton=1',
  );
  function state(): InstanceSettings {
    const stored = readRow.get();
    return {
      version: stored?.version ?? 0,
      repositoryEnabled: stored?.repository_enabled !== 0,
      githubClientId,
      ...(copilotEnabled ? { copilotEnabled: true as const } : {}),
      teamRuns: stored?.team_runs ?? 'all',
    };
  }
  return {
    repositoryAllowed: () => state().repositoryEnabled,
    teamRuns: (): TeamRunSettings => ({ mode: state().teamRuns }),
    read(requester: Requester) {
      assertInstanceOwner(db, requester);
      return state();
    },
    update(requester: Requester, input: UpdateInstanceSettings): InstanceSettings {
      return db.transaction(() => {
        assertInstanceOwner(db, requester);
        const current = state();
        if (current.version !== input.version) throw new ApiFailure('SETTINGS_CHANGED');
        db.prepare(`INSERT INTO management_settings (singleton,version,repository_enabled,team_runs) VALUES (1,?,?,?)
          ON CONFLICT(singleton) DO UPDATE SET version=excluded.version,repository_enabled=excluded.repository_enabled,
            team_runs=excluded.team_runs`)
          .run(input.version + 1, input.repositoryEnabled ? 1 : 0, input.teamRuns ?? current.teamRuns);
        const audit = db.prepare('INSERT INTO management_audit (actor,action,occurred_at) VALUES (?,?,?)');
        const at = Date.now();
        audit.run(requester.id, 'REPOSITORY_POLICY_UPDATED', at);
        if (input.teamRuns) audit.run(requester.id, 'TEAM_RUNS_UPDATED', at);
        return state();
      }).immediate();
    },
  };
}

export type ManagementSettings = ReturnType<typeof createManagementSettings>;
