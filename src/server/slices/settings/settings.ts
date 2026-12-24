import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { DEFAULT_FACTORY_MANAGED_CONCURRENT } from '../../../shared/slices/settings/constants.js';
import type {
  InstanceSettings,
  UpdateInstanceSettings,
} from '../../../shared/slices/settings/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createFactoryInstanceStore } from './instance.js';
import { createOwnerAssertion } from './owner.js';
import type { ManagementSettingsOptions, TeamRunSettings } from './types.js';

export type { ManagementSettingsOptions, TeamRunSettings };

/**
 * Creates the optimistic-concurrency store over `management_settings`, `factory_instance`,
 * and `management_audit` for owner-configurable instance policies.
 */
export function createManagementSettings(
  db: SQLite.Database,
  githubClientId: string,
  copilotEnabled = false,
  options?: ManagementSettingsOptions,
) {
  const assertOwner = createOwnerAssertion(db);
  const instance = createFactoryInstanceStore(db);
  const readRow = db.prepare<
    [],
    {
      version: number;
      repository_enabled: number;
      team_runs: TeamRunSettings['mode'];
      visual_evidence_enabled: number;
      factory_managed_max_concurrent: number;
    }
  >(
    'SELECT version,repository_enabled,team_runs,visual_evidence_enabled,factory_managed_max_concurrent FROM management_settings WHERE singleton=1',
  );
  function state(): InstanceSettings {
    const stored = readRow.get();
    const identity = instance.get();
    return {
      version: stored?.version ?? 0,
      repositoryEnabled: stored?.repository_enabled !== 0,
      githubClientId,
      ...(copilotEnabled ? { copilotEnabled: true as const } : {}),
      teamRuns: stored?.team_runs ?? 'all',
      visualEvidenceEnabled: stored?.visual_evidence_enabled === 1,
      factoryManagedMaxConcurrent:
        stored?.factory_managed_max_concurrent ?? DEFAULT_FACTORY_MANAGED_CONCURRENT,
      instanceId: identity.instanceId,
      deviceLabel: identity.deviceLabel,
    };
  }
  const saveSettings = db.prepare(`INSERT INTO management_settings (singleton,version,repository_enabled,team_runs,visual_evidence_enabled,factory_managed_max_concurrent)
    VALUES (1,?,?,?,?,?)
    ON CONFLICT(singleton) DO UPDATE SET version=excluded.version,repository_enabled=excluded.repository_enabled,
      team_runs=excluded.team_runs,visual_evidence_enabled=excluded.visual_evidence_enabled,
      factory_managed_max_concurrent=excluded.factory_managed_max_concurrent`);
  const insertAudit = db.prepare('INSERT INTO management_audit (actor,action,occurred_at) VALUES (?,?,?)');

  return {
    repositoryAllowed: () => state().repositoryEnabled,
    teamRuns: (): TeamRunSettings => {
      const current = state();
      return {
        mode: current.teamRuns,
        visualEvidenceEnabled: current.visualEvidenceEnabled,
        factoryManagedMaxConcurrent: current.factoryManagedMaxConcurrent!,
      };
    },
    read(requester: Requester) {
      assertOwner(requester);
      return state();
    },
    update(requester: Requester, input: UpdateInstanceSettings): InstanceSettings {
      return db
        .transaction(() => {
          assertOwner(requester);
          const current = state();
          if (current.version !== input.version) throw new ApiFailure('SETTINGS_CHANGED');
          if (input.deviceLabel !== undefined) instance.setDeviceLabel(input.deviceLabel);
          const nextVisual = input.visualEvidenceEnabled ?? current.visualEvidenceEnabled;
          const nextMaxConcurrent =
            input.factoryManagedMaxConcurrent ?? current.factoryManagedMaxConcurrent!;
          saveSettings.run(
            input.version + 1,
            input.repositoryEnabled ? 1 : 0,
            input.teamRuns ?? current.teamRuns,
            nextVisual ? 1 : 0,
            nextMaxConcurrent,
          );
          const at = Date.now();
          insertAudit.run(requester.id, 'REPOSITORY_POLICY_UPDATED', at);
          if (input.teamRuns) insertAudit.run(requester.id, 'TEAM_RUNS_UPDATED', at);
          if (input.visualEvidenceEnabled !== undefined) {
            insertAudit.run(requester.id, 'VISUAL_EVIDENCE_UPDATED', at);
          }
          if (input.factoryManagedMaxConcurrent !== undefined) {
            insertAudit.run(requester.id, 'LOCAL_CONCURRENCY_UPDATED', at);
          }
          if (input.deviceLabel !== undefined) {
            insertAudit.run(requester.id, 'DEVICE_LABEL_UPDATED', at);
          }
          if (input.visualEvidenceEnabled === false) {
            options?.onVisualEvidenceDisabled?.(at);
          }
          return state();
        })
        .immediate();
    },
  };
}

/** Return type of {@link createManagementSettings}. */
export type ManagementSettings = ReturnType<typeof createManagementSettings>;
