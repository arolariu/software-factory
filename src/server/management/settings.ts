import type SQLite from 'better-sqlite3';
import type { InstanceSettings, UpdateInstanceSettings } from '../../shared/api/management-schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';

export interface TeamRunSettings { mode: 'off' | 'factory_managed' | 'all'; repositories: ReadonlySet<string> }

export function createManagementSettings(db: SQLite.Database, githubClientId: string, copilotEnabled = false) {
  const readRow = db.prepare<[], { version: number; repository_enabled: number; team_runs: TeamRunSettings['mode'] }>(
    'SELECT version,repository_enabled,team_runs FROM management_settings WHERE singleton=1',
  );
  // Each save replaces every row, so rowid order is the order the owner entered.
  const readRepositories = db.prepare<[], string>('SELECT provider_repo_id FROM team_run_repositories ORDER BY rowid').pluck();
  function state(): InstanceSettings {
    const stored = readRow.get();
    return {
      version: stored?.version ?? 0,
      repositoryEnabled: stored?.repository_enabled !== 0,
      githubClientId,
      ...(copilotEnabled ? { copilotEnabled: true as const } : {}),
      teamRuns: stored?.team_runs ?? 'off',
      teamRunRepositories: readRepositories.all(),
    };
  }
  function authorize(requester: Requester): void {
    const owner = db.prepare(`SELECT 1 FROM management_owner o JOIN identities i
      ON i.provider=o.provider AND i.issuer='portal:'||o.host AND i.subject=o.subject
      JOIN delegated_grants g ON g.identity_id=i.id AND g.purpose='portal' AND
        g.registration_binding=o.registration_id AND g.revoked_at IS NULL
      WHERE i.user_id=?`).get(requester.id);
    if (!owner) throw new ApiFailure('ACCESS_DENIED');
  }
  return {
    repositoryAllowed: () => state().repositoryEnabled,
    teamRuns(): TeamRunSettings {
      const { teamRuns: mode, teamRunRepositories } = state();
      return { mode, repositories: new Set(teamRunRepositories) };
    },
    read(requester: Requester) {
      authorize(requester);
      return state();
    },
    update(requester: Requester, input: UpdateInstanceSettings): InstanceSettings {
      return db.transaction(() => {
        authorize(requester);
        const current = state();
        if (current.version !== input.version) throw new ApiFailure('SETTINGS_CHANGED');
        db.prepare(`INSERT INTO management_settings (singleton,version,repository_enabled,team_runs) VALUES (1,?,?,?)
          ON CONFLICT(singleton) DO UPDATE SET version=excluded.version,repository_enabled=excluded.repository_enabled,
            team_runs=excluded.team_runs`)
          .run(input.version + 1, input.repositoryEnabled ? 1 : 0, input.teamRuns ?? current.teamRuns);
        if (input.teamRunRepositories) {
          db.prepare('DELETE FROM team_run_repositories').run();
          const allowRepository = db.prepare('INSERT INTO team_run_repositories (provider_repo_id) VALUES (?)');
          for (const id of input.teamRunRepositories) allowRepository.run(id);
        }
        const audit = db.prepare('INSERT INTO management_audit (actor,action,occurred_at) VALUES (?,?,?)');
        const at = Date.now();
        audit.run(requester.id, 'REPOSITORY_POLICY_UPDATED', at);
        if (input.teamRuns || input.teamRunRepositories) audit.run(requester.id, 'TEAM_RUNS_UPDATED', at);
        return state();
      }).immediate();
    },
  };
}

export type ManagementSettings = ReturnType<typeof createManagementSettings>;
